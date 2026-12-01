import {
  CloudflareReadError,
  type DnsRecord,
  type InventoryApi,
  type WorkerDomain,
  type Zone,
  type ZoneRoute,
} from "./cloudflare-api";
import { isPreviewReservedHostname } from "../storefront/service/platform-hostnames";
import type { DeployTarget } from "./deploy-target";
import {
  isInZone,
  previewDnsNames,
  routeMatchesHostname,
  routePatternHostname,
  type PlatformManifest,
} from "./platform-manifest";

/**
 * The Worker's hostname bindings, read before and after a Core deploy and
 * compared by exact identity (design 2, "Inventory before and after").
 *
 * Under option B the deploy writes no binding, so this is a check, not a
 * protection: it shows that what was bound before is bound after, to the same
 * Worker, with the same ids — and refuses a deploy it cannot show that for.
 *
 * What is read, in one "paired read":
 * - D1 `storefront_domains` for every undeleted storefront (not only the
 *   oldest, which is what Settings shows): active rows are what must be bound,
 *   pending and failed rows are reported;
 * - every Custom Domain in the account, unfiltered, so a hostname bound to
 *   another Worker is visible rather than filtered out;
 * - every Workers Route in the platform zone, unfiltered, for the same reason;
 * - the zone itself, to check that each platform hostname belongs to it;
 * - when a preview Route is expected, every DNS record in the zone
 *   (unfiltered, every page): the wildcard record `*.<namespace>` must exist
 *   and be Morph's own placeholder (proxied `AAAA 100::`), and no other
 *   proxied record under the namespace may be left for the wildcard Route to
 *   capture;
 * - when a DNS-only CNAME chain under a preview Route leaves the zone, every
 *   zone of the account and every DNS record of each other zone the chain
 *   enters: Cloudflare proxies the request if any hop of the chain is
 *   proxied, in any zone of the same account.
 *
 * There is no count rule. A count can hide a dropped binding behind a new
 * one; every expectation is a hostname or pattern with its identity.
 */

export const STOREFRONT_DOMAIN_ROWS_SQL = [
  "SELECT d.id AS id, d.storefront_id AS storefront_id, d.hostname AS hostname,",
  "d.status AS status, d.cloudflare_domain_id AS cloudflare_domain_id, d.updated_at AS updated_at",
  "FROM storefront_domains d JOIN storefronts s ON s.id = d.storefront_id",
  "WHERE d.deleted_at IS NULL AND s.deleted_at IS NULL",
  "ORDER BY d.hostname, d.id",
].join(" ");

export type StorefrontDomainRow = Readonly<{
  id: string;
  storefrontId: string;
  hostname: string;
  status: string;
  cloudflareDomainId: string | null;
  updatedAt: string | null;
}>;

export type InventorySnapshot = Readonly<{
  readAt: string;
  accountId: string;
  zone: Zone;
  storefrontDomains: readonly StorefrontDomainRow[];
  customDomains: readonly WorkerDomain[];
  zoneRoutes: readonly ZoneRoute[];
  /** Every DNS record in the zone; read only when the manifest names a preview Route. */
  zoneDnsRecords?: readonly DnsRecord[];
  /**
   * Every zone of the account, read only when a DNS-only CNAME chain under a
   * preview Route leaves the platform zone (see `isEffectivelyProxied`).
   */
  accountZones?: readonly Zone[];
  /** Zone id to every DNS record of another zone of the account such a chain enters. */
  otherZoneDnsRecords?: Readonly<Record<string, readonly DnsRecord[]>>;
}>;

/**
 * The wildcard record `platform:ensure` creates for a preview namespace: a
 * proxied AAAA to the discard prefix. It names no origin; it exists only so
 * that the names resolve to Cloudflare, where the wildcard Route answers.
 */
export const PREVIEW_DNS_RECORD = { type: "AAAA", content: "100::" } as const;

/**
 * Whether a record at the wildcard name is that placeholder, whoever made it.
 *
 * Anything else there is an existing wildcard with a meaning of its own: a
 * proxied record to an origin is already serving every unnamed host under the
 * zone, and the preview Route would take all of those hosts over the moment
 * it exists. That is never accepted as "the record is already there".
 */
export function isPreviewPlaceholderRecord(record: DnsRecord): boolean {
  return (
    record.proxied &&
    record.type.toUpperCase() === PREVIEW_DNS_RECORD.type &&
    record.content.trim().toLowerCase() === PREVIEW_DNS_RECORD.content
  );
}

/** The records named exactly `name` (lowercased, as read). */
export function dnsRecordsNamed(snapshot: InventorySnapshot, name: string): readonly DnsRecord[] {
  const wanted = name.toLowerCase();
  return (snapshot.zoneDnsRecords ?? []).filter((record) => record.name === wanted);
}

/** The DNS a CNAME chain is followed through: the platform zone's records and what was read of the account's other zones. */
export type DnsChainView = Readonly<{
  /** The platform zone's name. */
  zone: string;
  records: readonly DnsRecord[];
  accountZones?: readonly Zone[];
  otherZoneDnsRecords?: Readonly<Record<string, readonly DnsRecord[]>>;
}>;

/** A chain's answer, or the read it still needs before it can answer. */
type ChainAnswer =
  | Readonly<{ proxied: boolean }>
  | Readonly<{ need: "account-zones" }>
  | Readonly<{ need: "zone-dns"; zone: Zone }>;

/** The longest CNAME chain followed; a longer one is taken as proxied. */
const MAX_CNAME_HOPS = 16;

const hostnameOf = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");
const isUnder = (name: string, zoneName: string) => name === zoneName || name.endsWith(`.${zoneName}`);

/** The zone of the account a hostname belongs to: the longest suffix match. */
function accountZoneOf(hostname: string, zones: readonly Zone[]): Zone | null {
  let best: Zone | null = null;
  for (const zone of zones) {
    const name = hostnameOf(zone.name);
    if (isUnder(hostname, name) && (!best || name.length > hostnameOf(best.name).length)) best = zone;
  }
  return best;
}

function followCnameChain(record: DnsRecord, view: DnsChainView): ChainAnswer {
  if (record.proxied) return { proxied: true };
  if (record.type.toUpperCase() !== "CNAME") return { proxied: false };
  const zoneName = hostnameOf(view.zone);
  const visited = new Set<string>([hostnameOf(record.name)]);
  let target = hostnameOf(record.content);
  for (let depth = 0; depth < MAX_CNAME_HOPS && target; depth += 1) {
    if (visited.has(target)) return { proxied: true };
    visited.add(target);
    let records: readonly DnsRecord[];
    if (!zoneName || isUnder(target, zoneName)) {
      records = view.records;
    } else {
      // Outside the platform zone: another zone of the same account keeps the
      // chain going (Cloudflare proxies the request if any hop is proxied); a
      // hostname in no zone of the account is answered elsewhere (another
      // account refuses it with 1014), so this zone's Route never runs for it.
      if (!view.accountZones) return { need: "account-zones" };
      const owner = accountZoneOf(target, view.accountZones);
      if (!owner) return { proxied: false };
      const read = view.otherZoneDnsRecords?.[owner.id];
      if (!read) return { need: "zone-dns", zone: owner };
      records = read;
    }
    const next = records.filter((r) => hostnameOf(r.name) === target);
    // A target in a zone of the account with no record: Cloudflare's answer
    // for it cannot be read from the list (a wildcard may answer, the record
    // may be mid-change), so fail closed.
    if (next.length === 0) return { proxied: true };
    if (next.some((r) => r.proxied)) return { proxied: true };
    const cname = next.find((r) => r.type.toUpperCase() === "CNAME");
    if (!cname) return { proxied: false };
    target = hostnameOf(cname.content);
  }
  return { proxied: true };
}

/** The chain view of a snapshot. */
export function dnsChainView(snapshot: InventorySnapshot): DnsChainView {
  return {
    zone: snapshot.zone.name,
    records: snapshot.zoneDnsRecords ?? [],
    ...(snapshot.accountZones ? { accountZones: snapshot.accountZones } : {}),
    ...(snapshot.otherZoneDnsRecords ? { otherZoneDnsRecords: snapshot.otherZoneDnsRecords } : {}),
  };
}

/**
 * Whether a DNS record is proxied, directly or through its CNAME chain.
 *
 * Cloudflare proxies a request if any hostname on a CNAME chain is proxied,
 * across zones of the same account
 * (https://developers.cloudflare.com/dns/proxy-status/#mix-proxied-and-unproxied).
 * So a DNS-only CNAME is followed:
 * - to a target in the platform zone, through the zone's own records;
 * - to a target in another zone of the account (the longest suffix match
 *   against the account's zones), through that zone's records;
 * - to a target in no zone of the account, nowhere: it is answered by DNS
 *   outside the account (the staging zone's `_domainconnect` -> GoDaddy) or
 *   refused (1014, another account), and this zone's Route never runs for it.
 *
 * Fail-closed: a target with no record in a zone of the account, a cycle, a
 * chain longer than the hop limit, and a chain that needs a zone that was not
 * read (`readInventory` reads every one it needs, or the read fails) all count
 * as proxied.
 */
export function isEffectivelyProxied(record: DnsRecord, view: DnsChainView): boolean {
  const answer = followCnameChain(record, view);
  return "proxied" in answer ? answer.proxied : true;
}

/** The wildcard names strictly above `base` and within `zone`, nearest first. */
function ancestorWildcardNames(base: string, zone: string): string[] {
  if (!base || base === zone || !base.endsWith(`.${zone}`)) return [];
  const ancestors: string[] = [];
  let cursor = base;
  while (cursor.includes(".") && cursor !== zone) {
    cursor = cursor.slice(cursor.indexOf(".") + 1);
    ancestors.push(`*.${cursor}`);
    if (cursor === zone) break;
  }
  return ancestors;
}

/**
 * Proxied wildcard records strictly above `base` (within the zone) whose
 * traffic a deeper `*.<base>/*` Route would inherit and capture.
 */
export function ancestorProxiedWildcards(
  pattern: string,
  snapshot: InventorySnapshot,
): DnsRecord[] {
  const ancestors = ancestorWildcardNames(routePatternHostname(pattern).toLowerCase(), snapshot.zone.name.toLowerCase());
  if (ancestors.length === 0) return [];
  const view = dnsChainView(snapshot);
  return (snapshot.zoneDnsRecords ?? []).filter(
    (record) => ancestors.includes(record.name.toLowerCase()) && isEffectivelyProxied(record, view),
  );
}

/** Whether a record's name is one `capturedProxiedRecords` considers for `pattern`. */
function isCaptureCandidate(pattern: string, zone: string, name: string): boolean {
  const base = routePatternHostname(pattern).toLowerCase();
  const lower = name.toLowerCase();
  if (lower !== `*.${base}` && lower.endsWith(`.${base}`)) return true;
  return ancestorWildcardNames(base, zone.toLowerCase()).includes(lower);
}

/**
 * Proxied records a wildcard Route would capture: strictly under the Route's
 * host (a Route `*.<ns>/*` never matches `<ns>` itself), other than the
 * wildcard record `*.<ns>`, and not a Custom Domain `isOurs` accepts (a
 * Custom Domain takes precedence over a Route). A DNS-only record is captured
 * only when its CNAME chain is proxied (`isEffectivelyProxied`): Routes run
 * only on proxied traffic.
 */
export function capturedProxiedRecords(
  pattern: string,
  snapshot: InventorySnapshot,
  isOurs: (domain: WorkerDomain) => boolean,
): DnsRecord[] {
  const base = routePatternHostname(pattern);
  const wildcard = `*.${base}`;
  const view = dnsChainView(snapshot);
  const direct = (snapshot.zoneDnsRecords ?? []).filter(
    (record) =>
      isEffectivelyProxied(record, view) &&
      record.name !== wildcard &&
      record.name.endsWith(`.${base}`) &&
      routeMatchesHostname(pattern, record.name.replace(/^\*\./, "x.")) &&
      !snapshot.customDomains.some((domain) => domain.hostname === record.name && isOurs(domain)),
  );
  const ancestors = ancestorProxiedWildcards(pattern, snapshot);
  return [...direct, ...ancestors];
}

export type InventoryReadOptions = Readonly<{
  /**
   * The operator has stated (`MORPH_INVENTORY_TOKEN_ALL_ZONES=1`) that the
   * inventory token reads every zone of the account. Without it a CNAME chain
   * that leaves the platform zone is not followed and the read is unavailable:
   * the zone list cannot show that it is complete.
   */
  tokenCoversAllZones?: boolean;
}>;

/** The token scope following a chain out of the platform zone needs (DEPLOY.md). */
const OTHER_ZONES_SCOPE =
  "following it needs Zone → Zone → Read and Zone → DNS → Read on all zones of the account for the inventory token (MORPH_INVENTORY_API_TOKEN), and MORPH_INVENTORY_TOKEN_ALL_ZONES=1 to say so";

/**
 * The account's zones, checked against the zones known to exist: the platform
 * zone and every zone that holds a Custom Domain of the account. A token
 * granted zones one by one lists only those, and a chain into a zone it
 * cannot see would read as "in no zone of the account", so a list that is
 * shown short is unavailable, never "nothing there".
 */
async function readAccountZones(
  api: InventoryApi,
  platform: Zone,
  customDomains: readonly WorkerDomain[],
  via: DnsRecord,
): Promise<Zone[]> {
  let zones: Zone[];
  try {
    zones = await api.listAccountZones();
  } catch (error) {
    throw new CloudflareReadError(
      `${error instanceof Error ? error.message : String(error)}. ${via.name} is a DNS-only CNAME under the preview Route whose chain leaves zone ${platform.name} (to ${hostnameOf(via.content)}); ${OTHER_ZONES_SCOPE}`,
    );
  }
  const listed = new Set(zones.map((zone) => zone.id));
  const missing = [...new Set([platform.id, ...customDomains.map((domain) => domain.zoneId)])].filter((id) => !listed.has(id));
  if (missing.length > 0) {
    throw new CloudflareReadError(
      `Zones: the inventory token cannot see every zone of the account (the list lacks ${missing.join(", ")}, which hold the platform zone or a Custom Domain), so a CNAME chain leaving zone ${platform.name} (${via.name}) cannot be followed; ${OTHER_ZONES_SCOPE}`,
    );
  }
  return zones;
}

/**
 * Reads what the DNS-only CNAME chains under the preview Routes need beyond
 * the platform zone: the account's zones, and the records of each other zone
 * a chain enters. Nothing is read when no chain leaves the zone.
 */
async function readChainZones(
  api: InventoryApi,
  zone: Zone,
  records: readonly DnsRecord[],
  customDomains: readonly WorkerDomain[],
  manifest: PlatformManifest,
  tokenCoversAllZones: boolean,
): Promise<Pick<InventorySnapshot, "accountZones" | "otherZoneDnsRecords">> {
  const candidates = records.filter(
    (record) =>
      !record.proxied &&
      record.type.toUpperCase() === "CNAME" &&
      manifest.routes.some(({ pattern }) => isCaptureCandidate(pattern, zone.name, record.name)),
  );
  let accountZones: Zone[] | undefined;
  const otherZoneDnsRecords: Record<string, readonly DnsRecord[]> = {};
  // Each round reads one thing not read before (the zone list once, each zone
  // once), so the rounds end; a chain still short of data counts as proxied.
  for (;;) {
    const view: DnsChainView = { zone: zone.name, records, ...(accountZones ? { accountZones } : {}), otherZoneDnsRecords };
    let need: { answer: Exclude<ChainAnswer, { proxied: boolean }>; via: DnsRecord } | null = null;
    for (const record of candidates) {
      const answer = followCnameChain(record, view);
      if (!("proxied" in answer)) {
        need = { answer, via: record };
        break;
      }
    }
    if (!need) break;
    if (need.answer.need === "account-zones") {
      // The zone list cannot show that it is complete; only the operator's
      // statement about the token's scope lets a chain leave the zone.
      if (!tokenCoversAllZones) {
        throw new CloudflareReadError(
          `${need.via.name} is a DNS-only CNAME under the preview Route whose chain leaves zone ${zone.name} (to ${hostnameOf(need.via.content)}), and MORPH_INVENTORY_TOKEN_ALL_ZONES is not 1, so whether the wildcard Route captures it cannot be shown. Grant the inventory token (MORPH_INVENTORY_API_TOKEN) Zone → Zone → Read and Zone → DNS → Read on all zones of the account, then set MORPH_INVENTORY_TOKEN_ALL_ZONES=1 (DEPLOY.md).`,
        );
      }
      accountZones = await readAccountZones(api, zone, customDomains, need.via);
    } else {
      const other = need.answer.zone;
      try {
        otherZoneDnsRecords[other.id] = await api.listDnsRecords(other.id);
      } catch (error) {
        throw new CloudflareReadError(
          `${error instanceof Error ? error.message : String(error)}. ${need.via.name} is a DNS-only CNAME under the preview Route whose chain enters zone ${other.name} (${other.id}); ${OTHER_ZONES_SCOPE}`,
        );
      }
    }
  }
  return accountZones ? { accountZones, otherZoneDnsRecords } : {};
}

function toRow(raw: Record<string, unknown>): StorefrontDomainRow {
  const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : null);
  const id = text("id");
  const storefrontId = text("storefront_id");
  const hostname = text("hostname");
  const status = text("status");
  if (!id || !storefrontId || !hostname || !status) {
    throw new CloudflareReadError(`D1: a storefront_domains row lacks id, storefront_id, hostname or status (${JSON.stringify(raw)})`);
  }
  return {
    id,
    storefrontId,
    hostname: hostname.toLowerCase(),
    status,
    cloudflareDomainId: text("cloudflare_domain_id"),
    updatedAt: text("updated_at"),
  };
}

export async function readInventory(
  api: InventoryApi,
  target: DeployTarget,
  manifest: PlatformManifest,
  now: () => Date = () => new Date(),
  options: InventoryReadOptions = {},
): Promise<InventorySnapshot> {
  const zone = await api.getZone(manifest.zoneId);
  const databaseId = target.d1Databases.DATABASE!;
  const rows = (await api.queryD1(databaseId, STOREFRONT_DOMAIN_ROWS_SQL)).map(toRow);
  const customDomains = await api.listWorkerDomains();
  const zoneRoutes = await api.listZoneRoutes(manifest.zoneId);
  const zoneDnsRecords = previewDnsNames(manifest).length > 0 ? await api.listDnsRecords(manifest.zoneId) : undefined;
  const chainZones = zoneDnsRecords
    ? await readChainZones(api, zone, zoneDnsRecords, customDomains, manifest, options.tokenCoversAllZones === true)
    : {};
  return {
    readAt: now().toISOString(),
    accountId: target.accountId,
    zone,
    storefrontDomains: rows,
    customDomains,
    zoneRoutes,
    ...(zoneDnsRecords ? { zoneDnsRecords } : {}),
    ...chainZones,
  };
}

export type DiscrepancyKind =
  | "platform-hostname-outside-zone"
  | "platform-domain-missing"
  | "platform-domain-wrong-owner"
  | "platform-domain-storefront-row"
  | "platform-domain-changed"
  | "storefront-domain-missing"
  | "storefront-domain-wrong-owner"
  | "storefront-domain-id-mismatch"
  | "unknown-domain"
  | "duplicate-domain"
  | "platform-route-missing"
  | "platform-route-wrong-owner"
  | "platform-route-changed"
  | "unknown-route"
  | "storefront-domain-in-preview-namespace"
  | "storefront-domain-changed"
  | "storefront-domain-pending"
  | "binding-removed"
  | "binding-reassigned"
  | "custom-domain-disabled"
  | "preview-dns-missing"
  | "preview-dns-not-proxied"
  | "preview-dns-foreign-wildcard"
  | "preview-dns-changed"
  | "wildcard-captures-proxied-record";

export type Discrepancy = Readonly<{
  kind: DiscrepancyKind;
  /** Kind plus the exact identities involved; equal keys are the same finding. */
  key: string;
  detail: string;
}>;

export type CompareMode = "strict" | "bootstrap";

/** Kinds a bootstrap deploy expects, because platform:ensure has not run yet. */
const BOOTSTRAP_TOLERATED: ReadonlySet<DiscrepancyKind> = new Set([
  "platform-domain-missing",
  "platform-route-missing",
  "preview-dns-missing",
]);

function dnsIdentity(record: DnsRecord): string {
  return `${record.id}:${record.type}:${record.content}:proxied=${record.proxied}`;
}

function identity(domain: WorkerDomain): string {
  return `${domain.hostname} id=${domain.id} service=${domain.service} environment=${domain.environment} zone=${domain.zoneId} enabled=${domain.enabled ?? "?"} previews=${domain.previewsEnabled ?? "?"}`;
}

export function compareInventory(input: {
  snapshot: InventorySnapshot;
  target: DeployTarget;
  manifest: PlatformManifest;
  mode: CompareMode;
  /** The pre-deploy snapshot, for the post-deploy check. */
  baseline?: InventorySnapshot;
}): {
  discrepancies: Discrepancy[];
  tolerated: Discrepancy[];
  diagnostics: string[];
  /** Pending rows: a connect in progress, which a single read must not settle. */
  pending: string[];
} {
  const { snapshot, target, manifest } = input;
  const found: Discrepancy[] = [];
  const diagnostics: string[] = [];
  const add = (kind: DiscrepancyKind, subject: string, detail: string) =>
    found.push({ kind, key: `${kind}|${subject}`, detail });

  const ours = (domain: WorkerDomain) =>
    domain.service === target.workerName &&
    domain.environment === target.environment &&
    domain.zoneId === manifest.zoneId;

  const byHostname = new Map<string, WorkerDomain[]>();
  for (const domain of snapshot.customDomains) {
    byHostname.set(domain.hostname, [...(byHostname.get(domain.hostname) ?? []), domain]);
  }
  for (const [hostname, domains] of byHostname) {
    if (domains.length > 1) {
      add("duplicate-domain", `${hostname}|${domains.map((d) => d.id).sort().join(",")}`, `${hostname} has ${domains.length} Custom Domain entries: ${domains.map(identity).join("; ")}`);
    }
  }
  const rowsByHostname = new Map<string, StorefrontDomainRow[]>();
  for (const row of snapshot.storefrontDomains) {
    rowsByHostname.set(row.hostname, [...(rowsByHostname.get(row.hostname) ?? []), row]);
  }

  // Platform Custom Domains.
  const platform = new Set(manifest.customDomains);
  for (const hostname of manifest.customDomains) {
    if (!isInZone(hostname, snapshot.zone.name)) {
      add("platform-hostname-outside-zone", hostname, `${hostname} is not in zone ${snapshot.zone.name} (${snapshot.zone.id})`);
    }
    const rows = rowsByHostname.get(hostname);
    if (rows) {
      add("platform-domain-storefront-row", `${hostname}|${rows.map((r) => r.id).join(",")}`, `${hostname} is a platform hostname and also a storefront domain row (${rows.map((r) => `${r.id} ${r.status}`).join(", ")})`);
    }
    const bound = byHostname.get(hostname) ?? [];
    if (bound.length === 0) {
      add("platform-domain-missing", hostname, `${hostname} has no Custom Domain`);
    } else {
      for (const domain of bound) {
        if (!ours(domain)) {
          add("platform-domain-wrong-owner", identity(domain), `${hostname} is bound elsewhere: ${identity(domain)}`);
        }
      }
    }
    if (input.baseline) {
      const before = input.baseline.customDomains.filter((d) => d.hostname === hostname).map(identity).sort().join(";");
      const after = bound.map(identity).sort().join(";");
      if (before !== "" && before !== after) {
        add("platform-domain-changed", `${hostname}|${before}|${after}`, `${hostname} changed during the deploy: before ${before}, after ${after || "nothing"}`);
      }
    }
  }

  // Storefront Custom Domains, against every undeleted row.
  const pending: string[] = [];
  const previewEnv = manifest.previewNamespace ? { THEME_PREVIEW_HOSTNAME: manifest.previewNamespace } : {};
  for (const row of snapshot.storefrontDomains) {
    if (platform.has(row.hostname)) continue;
    const bound = byHostname.get(row.hostname) ?? [];
    // Routing answers preview hosts first (pv-/bp- labels and the SDK host
    // under the namespace), so a storefront domain there is not served as
    // the storefront, whatever its binding says. Other hosts under the
    // namespace (stg., www., the apex) are ordinary storefront hosts.
    if (row.status !== "failed" && isPreviewReservedHostname(row.hostname, previewEnv)) {
      add("storefront-domain-in-preview-namespace", `${row.hostname}|${row.id}`, `${row.hostname} (row ${row.id}, ${row.status}) has a preview host's label under the preview namespace ${manifest.previewNamespace ?? "(none)"}; routing treats it as a preview host`);
    }
    if (row.status === "pending") pending.push(`${row.id}|${row.hostname}`);
    if (row.status === "active" && input.baseline) {
      const before = input.baseline.storefrontDomains.find((r) => r.id === row.id && r.status === "active");
      // A binding gone after the deploy is reported once, as missing, below.
      if (before && bound.length > 0) {
        const ids = (s: InventorySnapshot) =>
          s.customDomains.filter((d) => d.hostname === row.hostname).map(identity).sort().join(";");
        const beforeIds = `${before.cloudflareDomainId}|${ids(input.baseline)}`;
        const afterIds = `${row.cloudflareDomainId}|${ids(snapshot)}`;
        if (beforeIds !== afterIds) {
          add("storefront-domain-changed", `${row.id}|${beforeIds}|${afterIds}`, `${row.hostname} (row ${row.id}) changed during the deploy: before ${beforeIds}, after ${afterIds}`);
        }
      }
    }
    if (row.status === "active") {
      if (bound.length === 0) {
        add("storefront-domain-missing", `${row.hostname}|${row.id}|${row.cloudflareDomainId}`, `${row.hostname} is active in D1 (row ${row.id}, Cloudflare id ${row.cloudflareDomainId ?? "none"}) and has no Custom Domain`);
        continue;
      }
      for (const domain of bound) {
        if (!ours(domain)) {
          add("storefront-domain-wrong-owner", `${row.id}|${identity(domain)}`, `${row.hostname} (row ${row.id}) is bound elsewhere: ${identity(domain)}`);
        } else if (domain.id !== row.cloudflareDomainId) {
          add("storefront-domain-id-mismatch", `${row.id}|${row.cloudflareDomainId}|${domain.id}`, `${row.hostname}: D1 row ${row.id} records Cloudflare id ${row.cloudflareDomainId ?? "none"}, the bound Custom Domain is ${domain.id}. Reconcile it through the storefront lifecycle (Settings), not by hand.`);
        }
      }
    } else {
      diagnostics.push(
        `${row.status} storefront domain ${row.hostname} (row ${row.id}, updated ${row.updatedAt ?? "?"}): ${bound.length > 0 ? `bound as ${bound.map(identity).join("; ")}` : "not bound"}`,
      );
    }
  }

  // A Custom Domain of this Worker that is disabled no longer routes to it,
  // whoever it belongs to in D1 or the platform config.
  for (const domain of snapshot.customDomains) {
    if (ours(domain) && domain.enabled === false) {
      add("custom-domain-disabled", identity(domain), `${identity(domain)} is disabled: it no longer routes to this Worker`);
    }
  }

  // Bindings on this Worker that nothing in D1 or the platform config explains.
  for (const domain of snapshot.customDomains) {
    if (domain.service !== target.workerName) continue;
    if (platform.has(domain.hostname)) continue;
    const rows = rowsByHostname.get(domain.hostname) ?? [];
    if (rows.some((row) => row.status === "active" || row.status === "pending")) continue;
    add("unknown-domain", identity(domain), `${identity(domain)} is bound to this Worker, and no active or pending storefront domain or platform hostname names it`);
  }

  // Workers Routes.
  const expectedPatterns = new Set(manifest.routes.map((route) => route.pattern));
  for (const { pattern } of manifest.routes) {
    if (!isInZone(routePatternHostname(pattern), snapshot.zone.name)) {
      add("platform-hostname-outside-zone", pattern, `${pattern} is not in zone ${snapshot.zone.name}`);
    }
    const matches = snapshot.zoneRoutes.filter((route) => route.pattern === pattern);
    if (matches.length === 0) {
      add("platform-route-missing", pattern, `${pattern} has no Workers Route in zone ${snapshot.zone.name}`);
    }
    for (const route of matches) {
      if (route.script !== target.workerName) {
        add("platform-route-wrong-owner", `${pattern}|${route.id}|${route.script}`, `${pattern} (route ${route.id}) runs ${route.script ?? "no Worker"}`);
      }
    }
    if (input.baseline) {
      const ids = (routes: readonly ZoneRoute[]) =>
        routes.filter((route) => route.pattern === pattern).map((route) => `${route.id}:${route.script}`).sort().join(",");
      const before = ids(input.baseline.zoneRoutes);
      const after = ids(snapshot.zoneRoutes);
      if (before !== "" && before !== after) {
        add("platform-route-changed", `${pattern}|${before}|${after}`, `${pattern} changed during the deploy: before ${before}, after ${after || "nothing"}`);
      }
    }
    // The wildcard Route runs this Worker for every proxied host under it
    // that no Custom Domain claims: such a record would be served by Core
    // (as a storefront host) without anyone having connected it. Checked
    // whether or not the Route exists yet, and on every read: a new proxied
    // record under the namespace is drift.
    for (const record of capturedProxiedRecords(pattern, snapshot, ours)) {
      add(
        "wildcard-captures-proxied-record",
        `${pattern}|${record.id}|${record.name}`,
        `${record.name} (${record.type} ${record.content}, ${record.id}) is effectively proxied under ${pattern} and is not a Custom Domain of this Worker: the wildcard Route would capture it. Point it to a non-CNAME DNS-only target (or remove any ancestor proxied wildcard), connect it as a storefront domain, or remove it.`,
      );
    }
  }
  for (const route of snapshot.zoneRoutes) {
    if (route.script === target.workerName && !expectedPatterns.has(route.pattern)) {
      add("unknown-route", `${route.pattern}|${route.id}`, `Route ${route.pattern} (${route.id}) runs this Worker and is not in the platform config`);
    }
  }

  // The preview namespace's wildcard DNS record. Only Morph's placeholder
  // (proxied AAAA 100::) is accepted at the exact name. One that is not
  // proxied sends preview hosts past the Worker; a proxied one to an origin
  // is somebody's existing wildcard, whose hosts the Route would take over.
  // Neither is tolerated by a bootstrap, and neither is ever changed here.
  for (const name of previewDnsNames(manifest)) {
    const present = dnsRecordsNamed(snapshot, name);
    if (present.length === 0) {
      add("preview-dns-missing", name, `${name} has no DNS record in zone ${snapshot.zone.name}; preview hosts do not resolve`);
    }
    for (const record of present) {
      if (!record.proxied) {
        add(
          "preview-dns-not-proxied",
          `${name}|${record.id}`,
          `${name} has a ${record.type} record (${record.id}, ${record.content}) that is not proxied: preview hosts would bypass the Worker. Proxy or remove it by hand; platform:ensure never changes a DNS record.`,
        );
      } else if (!isPreviewPlaceholderRecord(record)) {
        add(
          "preview-dns-foreign-wildcard",
          `${name}|${record.id}`,
          `${name} already has a proxied ${record.type} record (${record.id}) to ${record.content}: an existing wildcard that serves every unnamed host under ${snapshot.zone.name} from that origin. The preview Route would run this Worker for all of those hosts instead. Decide what happens to them, then remove the record or replace it by hand with a proxied ${PREVIEW_DNS_RECORD.type} ${PREVIEW_DNS_RECORD.content}; platform:ensure never changes a DNS record.`,
        );
      }
    }
    if (input.baseline) {
      const ids = (s: InventorySnapshot) => dnsRecordsNamed(s, name).map(dnsIdentity).sort().join(",");
      const before = ids(input.baseline);
      const after = ids(snapshot);
      if (before !== "" && before !== after) {
        add("preview-dns-changed", `${name}|${before}|${after}`, `${name} changed during the deploy: before ${before}, after ${after || "nothing"}`);
      }
    }
  }

  // The post-deploy check also walks the pre-deploy identities: a binding of
  // this Worker that is gone afterwards is drift even when nothing else names
  // it any more (its D1 row soft-deleted after a 404, say). Bindings that
  // appeared during the deploy are reported.
  if (input.baseline) {
    const activeNow = new Set(snapshot.storefrontDomains.filter((r) => r.status === "active").map((r) => r.hostname));
    for (const before of input.baseline.customDomains) {
      if (!ours(before)) continue;
      // Kept only if the binding with that id (or, failing that, for that
      // hostname) still has this Worker's owner identity: service,
      // environment and zone. Presence alone is not kept: another Worker can
      // hold the same id or hostname now.
      const now =
        snapshot.customDomains.find((d) => d.id === before.id) ??
        (byHostname.get(before.hostname) ?? []).find((d) => ours(d)) ??
        (byHostname.get(before.hostname) ?? [])[0];
      if (now && ours(now)) continue;
      // A platform hostname or an active row is reported above (missing,
      // wrong owner); anything else would go unreported without this.
      if (platform.has(before.hostname) || activeNow.has(before.hostname)) continue;
      if (!now) {
        add("binding-removed", identity(before), `${identity(before)} was bound to this Worker before the deploy and is gone after it (a Settings disconnect during the deploy also looks like this)`);
      } else {
        add("binding-reassigned", `${identity(before)}|${identity(now)}`, `${before.hostname} was this Worker's before the deploy (${identity(before)}) and is now ${identity(now)}`);
      }
    }
    for (const before of input.baseline.zoneRoutes) {
      if (before.script !== target.workerName) continue;
      const now =
        snapshot.zoneRoutes.find((r) => r.id === before.id) ??
        snapshot.zoneRoutes.find((r) => r.pattern === before.pattern && r.script === target.workerName) ??
        snapshot.zoneRoutes.find((r) => r.pattern === before.pattern);
      if (now && now.script === target.workerName) continue;
      if (expectedPatterns.has(before.pattern)) continue; // reported above (missing, wrong owner)
      if (!now) {
        add("binding-removed", `route|${before.pattern}|${before.id}`, `Route ${before.pattern} (${before.id}) ran this Worker before the deploy and is gone after it`);
      } else {
        add("binding-reassigned", `route|${before.pattern}|${before.id}|${now.id}|${now.script}`, `Route ${before.pattern} ran this Worker before the deploy and now runs ${now.script ?? "no Worker"} (${now.id})`);
      }
    }
    const beforeDomainIds = new Set(input.baseline.customDomains.map((d) => d.id));
    for (const domain of snapshot.customDomains) {
      if (domain.service === target.workerName && !beforeDomainIds.has(domain.id)) {
        diagnostics.push(`added during the deploy: ${domain.hostname} (${domain.id})`);
      }
    }
    const beforeRouteIds = new Set(input.baseline.zoneRoutes.map((r) => r.id));
    for (const route of snapshot.zoneRoutes) {
      if (route.script === target.workerName && !beforeRouteIds.has(route.id)) {
        diagnostics.push(`added during the deploy: Route ${route.pattern} (${route.id})`);
      }
    }
  }

  const tolerated = input.mode === "bootstrap" ? found.filter((d) => BOOTSTRAP_TOLERATED.has(d.kind)) : [];
  const discrepancies = found.filter((d) => !tolerated.includes(d));
  return { discrepancies, tolerated, diagnostics, pending };
}

export type Verdict =
  | Readonly<{ status: "ok"; snapshot: InventorySnapshot; tolerated: Discrepancy[]; diagnostics: string[]; reads: number }>
  | Readonly<{
      status: "drift";
      snapshot: InventorySnapshot;
      /** Found the same in the last two paired reads. */
      drift: Discrepancy[];
      /** Seen in only one of the last two reads: a connect or disconnect still moving. */
      transient: Discrepancy[];
      tolerated: Discrepancy[];
      diagnostics: string[];
      reads: number;
    }>
  | Readonly<{
      status: "transient";
      snapshot: InventorySnapshot;
      transient: Discrepancy[];
      tolerated: Discrepancy[];
      diagnostics: string[];
      reads: number;
    }>
  | Readonly<{ status: "unavailable"; reason: string; reads: number }>;

/**
 * Paired reads until the answer settles.
 *
 * A discrepancy on one read may be a connect or disconnect in progress
 * (connect writes `pending`, attaches, then activates; disconnect detaches
 * while the row is still `active`), so a first read with discrepancies is
 * always followed by a second. Findings present in both of the last two reads
 * are stable drift; findings in only one are transient. Reading stops when a
 * read is clean, when two consecutive reads agree, or after `maxReads`.
 *
 * A read that fails is `unavailable`, never "nothing found".
 */
export async function reconcile(input: {
  read: () => Promise<InventorySnapshot>;
  compare: (snapshot: InventorySnapshot) => ReturnType<typeof compareInventory>;
  maxReads?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Verdict> {
  const maxReads = Math.max(2, input.maxReads ?? 4);
  const delayMs = input.delayMs ?? 3000;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let previous: Discrepancy[] | null = null;
  let previousPending: string[] | null = null;
  for (let reads = 1; reads <= maxReads; reads += 1) {
    let snapshot: InventorySnapshot;
    try {
      snapshot = await input.read();
    } catch (error) {
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
        reads,
      };
    }
    const { discrepancies, tolerated, diagnostics, pending } = input.compare(snapshot);
    if (discrepancies.length === 0) {
      // A pending row is a connect in progress: its row may activate, or its
      // binding appear, between two reads. One read does not settle it, so a
      // clean first read with pending rows is read once more; rows still
      // pending after that are reported, not compared (an abandoned connect
      // must not block every later deploy).
      // Read again while a pending row is one the previous read did not have:
      // every pending row is seen on two consecutive paired reads.
      const unseen = pending.filter((key) => !(previousPending ?? []).includes(key));
      if (unseen.length > 0) {
        if (reads === maxReads) {
          // A connect that started on the last allowed read is still moving.
          return {
            status: "transient",
            snapshot,
            transient: unseen.map((key) => ({
              kind: "storefront-domain-pending" as const,
              key: `storefront-domain-pending|${key}`,
              detail: `pending storefront domain ${key} first seen on the last paired read`,
            })),
            tolerated,
            diagnostics,
            reads,
          };
        }
        previousPending = pending;
        previous = [];
        await sleep(delayMs);
        continue;
      }
      const stillPending = previousPending ? pending.filter((key) => previousPending!.includes(key)) : pending;
      return {
        status: "ok",
        snapshot,
        tolerated,
        diagnostics: [
          ...diagnostics,
          ...(stillPending.length > 0 ? [`${stillPending.length} pending row(s) unchanged across ${reads} paired read(s): ${stillPending.join(", ")}`] : []),
        ],
        reads,
      };
    }
    // Compared with the immediately preceding read only.
    previousPending = pending;
    if (previous) {
      const before = new Set(previous.map((d) => d.key));
      const now = new Set(discrepancies.map((d) => d.key));
      const stable = discrepancies.filter((d) => before.has(d.key));
      const moving = [
        ...discrepancies.filter((d) => !before.has(d.key)),
        ...previous.filter((d) => !now.has(d.key)),
      ];
      if (moving.length === 0 || reads === maxReads) {
        return stable.length > 0
          ? { status: "drift", snapshot, drift: stable, transient: moving, tolerated, diagnostics, reads }
          : { status: "transient", snapshot, transient: moving, tolerated, diagnostics, reads };
      }
    }
    previous = discrepancies;
    await sleep(delayMs);
  }
  // Unreachable: the loop returns on its last read.
  return { status: "unavailable", reason: "no read completed", reads: maxReads };
}

export function describeVerdict(verdict: Verdict): string[] {
  const lines: string[] = [];
  if (verdict.status === "unavailable") {
    return [`verification unavailable after ${verdict.reads} read(s): ${verdict.reason}`];
  }
  lines.push(`${verdict.status} after ${verdict.reads} paired read(s)`);
  if (verdict.status === "drift") for (const d of verdict.drift) lines.push(`  drift: ${d.detail}`);
  if (verdict.status === "drift" || verdict.status === "transient") {
    for (const d of verdict.transient) lines.push(`  transient: ${d.detail}`);
  }
  for (const d of verdict.tolerated) lines.push(`  bootstrap pending: ${d.detail}`);
  for (const line of verdict.diagnostics) lines.push(`  note: ${line}`);
  return lines;
}

/** The identities a run should record, without anything else from the read. */
export function bindingIdentities(snapshot: InventorySnapshot, workerName: string) {
  return {
    readAt: snapshot.readAt,
    zone: snapshot.zone,
    customDomains: snapshot.customDomains
      .filter((d) => d.service === workerName)
      .map((d) => ({ hostname: d.hostname, id: d.id, environment: d.environment, zoneId: d.zoneId })),
    zoneRoutes: snapshot.zoneRoutes
      .filter((r) => r.script === workerName)
      .map((r) => ({ pattern: r.pattern, id: r.id })),
    // The wildcard records and every proxied record, by identity; DNS-only
    // records are left out of the report.
    ...(snapshot.zoneDnsRecords
      ? {
          proxiedDnsRecords: snapshot.zoneDnsRecords
            .filter((r) => r.proxied || r.name.startsWith("*."))
            .map((r) => ({ name: r.name, id: r.id, type: r.type, content: r.content, proxied: r.proxied })),
        }
      : {}),
    storefrontDomains: snapshot.storefrontDomains.map((r) => ({
      hostname: r.hostname,
      status: r.status,
      rowId: r.id,
      storefrontId: r.storefrontId,
      cloudflareDomainId: r.cloudflareDomainId,
    })),
  };
}
