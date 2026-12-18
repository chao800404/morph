import {
  CloudflareReadError,
  CloudflareWriteError,
  readCloudflareList,
  type CloudflareTransport,
} from "@/lib/core-deploy/cloudflare-api";

/**
 * The Cloudflare API calls site-binding provisioning makes, in the deployment's
 * own account, and nothing else: no delete and no update. Everything that
 * resolves or provisions a site binding takes this port, so tests use fakes
 * and only `createSiteResourceCloudflareApi` ever talks to Cloudflare.
 *
 * Every read is validated before it is believed; a lookup that cannot be shown
 * complete or well-formed throws (`CloudflareReadError`), and the callers turn
 * a throw into a refusal. `null` means the API answered "not there".
 */
export type SiteD1Database = Readonly<{ id: string; name: string }>;
export type SiteKvNamespace = Readonly<{ id: string; title: string }>;
export type SiteR2Bucket = Readonly<{ name: string }>;
export type EmailSendingDomainState = "enabled" | "not-onboarded";

export type SiteResourceCloudflareApi = Readonly<{
  getD1(id: string): Promise<SiteD1Database | null>;
  findD1ByName(name: string): Promise<SiteD1Database | null>;
  createD1(name: string): Promise<SiteD1Database>;
  listD1(): Promise<readonly SiteD1Database[]>;
  getKv(id: string): Promise<SiteKvNamespace | null>;
  findKvByTitle(title: string): Promise<SiteKvNamespace | null>;
  createKv(title: string): Promise<SiteKvNamespace>;
  listKv(): Promise<readonly SiteKvNamespace[]>;
  getR2(name: string): Promise<SiteR2Bucket | null>;
  createR2(name: string): Promise<SiteR2Bucket>;
  listR2(): Promise<readonly SiteR2Bucket[]>;
  /** Whether Email Sending is enabled for `domain` in this account. Throws when it cannot tell. */
  emailSendingDomainState(domain: string): Promise<EmailSendingDomainState>;
}>;

type Envelope = { success?: unknown; result?: unknown; errors?: Array<{ code?: number; message?: string }> };

async function call(
  transport: CloudflareTransport,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; envelope: Envelope | null }> {
  const doFetch = transport.fetch ?? fetch;
  const response = await doFetch(`${transport.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${transport.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  try {
    return { status: response.status, envelope: JSON.parse(text) as Envelope };
  } catch {
    return { status: response.status, envelope: null };
  }
}

function describe(envelope: Envelope | null, status: number): string {
  const first = envelope?.errors?.[0];
  return first ? `${first.code ?? "?"} ${first.message ?? ""}`.trim() : `HTTP ${status}`;
}

async function getOne(transport: CloudflareTransport, label: string, path: string): Promise<unknown | null> {
  let answer: Awaited<ReturnType<typeof call>>;
  try {
    answer = await call(transport, "GET", path);
  } catch (error) {
    throw new CloudflareReadError(`${label}: request failed (${error instanceof Error ? error.message : String(error)})`);
  }
  if (answer.status === 404) return null;
  if (answer.status !== 200 || answer.envelope?.success !== true || !answer.envelope.result || typeof answer.envelope.result !== "object") {
    throw new CloudflareReadError(`${label}: unreadable answer (${describe(answer.envelope, answer.status)})`);
  }
  return answer.envelope.result;
}

async function create(transport: CloudflareTransport, label: string, path: string, body: unknown): Promise<unknown> {
  let answer: Awaited<ReturnType<typeof call>>;
  try {
    answer = await call(transport, "POST", path, body);
  } catch (error) {
    throw new CloudflareWriteError(`${label}: request failed (${error instanceof Error ? error.message : String(error)})`, true, null);
  }
  const { status, envelope } = answer;
  if (status >= 200 && status < 300 && envelope?.success === true && envelope.result && typeof envelope.result === "object") {
    return envelope.result;
  }
  throw new CloudflareWriteError(`${label}: refused (${describe(envelope, status)})`, envelope === null || status >= 500, status);
}

function str(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function toD1(entry: unknown, label: string): SiteD1Database {
  const raw = (entry ?? {}) as Record<string, unknown>;
  if (!str(raw.uuid) || !str(raw.name)) throw new CloudflareReadError(`${label}: a database lacks uuid or name`);
  return { id: raw.uuid, name: raw.name };
}

function toKv(entry: unknown, label: string): SiteKvNamespace {
  const raw = (entry ?? {}) as Record<string, unknown>;
  if (!str(raw.id) || !str(raw.title)) throw new CloudflareReadError(`${label}: a namespace lacks id or title`);
  return { id: raw.id, title: raw.title };
}

function toR2(entry: unknown, label: string): SiteR2Bucket {
  const raw = (entry ?? {}) as Record<string, unknown>;
  if (!str(raw.name)) throw new CloudflareReadError(`${label}: a bucket lacks its name`);
  return { name: raw.name };
}

const enc = encodeURIComponent;

/** `mail.example.com` → `mail.example.com`, `example.com` (never a bare TLD). */
function zoneCandidates(domain: string): string[] {
  const labels = domain.split(".");
  const out: string[] = [];
  for (let index = 0; index <= labels.length - 2; index += 1) out.push(labels.slice(index).join("."));
  return out;
}

function subdomainCovers(entryName: string, domain: string): boolean {
  const name = entryName.toLowerCase();
  if (name === domain) return true;
  if (!name.startsWith("*.")) return false;
  const base = name.slice(2);
  if (!domain.endsWith(`.${base}`)) return false;
  // A leftmost wildcard covers one more label.
  return !domain.slice(0, -(base.length + 1)).includes(".");
}

export function createSiteResourceCloudflareApi(transport: CloudflareTransport): SiteResourceCloudflareApi {
  const account = `/accounts/${enc(transport.accountId)}`;
  const listD1 = async () =>
    (
      await readCloudflareList(transport, "D1 databases", `${account}/d1/database`, {
        paged: true,
        perPage: 1000,
        key: (entry) => `uuid ${String((entry as { uuid?: unknown } | null)?.uuid)}`,
      })
    ).map((entry) => toD1(entry, "D1 databases"));
  const listKv = async () =>
    (
      await readCloudflareList(transport, "KV namespaces", `${account}/storage/kv/namespaces`, {
        paged: true,
        perPage: 1000,
      })
    ).map((entry) => toKv(entry, "KV namespaces"));

  return {
    async getD1(id) {
      const result = await getOne(transport, "D1 database", `${account}/d1/database/${enc(id)}`);
      return result === null ? null : toD1(result, "D1 database");
    },
    async findD1ByName(name) {
      const matches = (await listD1()).filter((database) => database.name === name);
      if (matches.length > 1) throw new CloudflareReadError(`D1 databases: ${matches.length} databases are named ${name}`);
      return matches[0] ?? null;
    },
    async createD1(name) {
      return toD1(await create(transport, "Create D1 database", `${account}/d1/database`, { name }), "Create D1 database");
    },
    listD1,
    async getKv(id) {
      const result = await getOne(transport, "KV namespace", `${account}/storage/kv/namespaces/${enc(id)}`);
      return result === null ? null : toKv(result, "KV namespace");
    },
    async findKvByTitle(title) {
      const matches = (await listKv()).filter((namespace) => namespace.title === title);
      if (matches.length > 1) throw new CloudflareReadError(`KV namespaces: ${matches.length} namespaces are titled ${title}`);
      return matches[0] ?? null;
    },
    async createKv(title) {
      return toKv(await create(transport, "Create KV namespace", `${account}/storage/kv/namespaces`, { title }), "Create KV namespace");
    },
    listKv,
    async getR2(name) {
      const result = await getOne(transport, "R2 bucket", `${account}/r2/buckets/${enc(name)}`);
      return result === null ? null : toR2(result, "R2 bucket");
    },
    async createR2(name) {
      return toR2(await create(transport, "Create R2 bucket", `${account}/r2/buckets`, { name }), "Create R2 bucket");
    },
    async listR2() {
      let answer: Awaited<ReturnType<typeof call>>;
      try {
        answer = await call(transport, "GET", `${account}/r2/buckets?per_page=1000`);
      } catch (error) {
        throw new CloudflareReadError(`R2 buckets: request failed (${error instanceof Error ? error.message : String(error)})`);
      }
      const result = answer.envelope?.result as { buckets?: unknown } | undefined;
      if (answer.status !== 200 || answer.envelope?.success !== true || !Array.isArray(result?.buckets)) {
        throw new CloudflareReadError(`R2 buckets: unreadable answer (${describe(answer.envelope, answer.status)})`);
      }
      const cursor = (answer.envelope as { result_info?: { cursor?: unknown } }).result_info?.cursor;
      if (typeof cursor === "string" && cursor !== "") {
        throw new CloudflareReadError("R2 buckets: more than one page; the list cannot be shown complete");
      }
      return result.buckets.map((entry) => toR2(entry, "R2 buckets"));
    },
    async emailSendingDomainState(domain) {
      const wanted = domain.trim().toLowerCase();
      let zoneId: string | null = null;
      for (const candidate of zoneCandidates(wanted)) {
        const zones = await readCloudflareList(
          transport,
          "Zones",
          `/zones?name=${enc(candidate)}&account.id=${enc(transport.accountId)}`,
          { paged: true, perPage: 50 },
        );
        const match = zones.find((zone) => (zone as { name?: unknown } | null)?.name === candidate);
        if (match) {
          const id = (match as { id?: unknown }).id;
          if (!str(id)) throw new CloudflareReadError(`Zones: zone ${candidate} lacks its id`);
          zoneId = id;
          break;
        }
      }
      if (!zoneId) return "not-onboarded";
      const subdomains = await readCloudflareList(
        transport,
        "Email Sending subdomains",
        `/zones/${enc(zoneId)}/email/sending/subdomains`,
        { paged: false },
      );
      for (const entry of subdomains) {
        const raw = (entry ?? {}) as Record<string, unknown>;
        if (!str(raw.name) || typeof raw.enabled !== "boolean") {
          throw new CloudflareReadError("Email Sending subdomains: an entry lacks name or enabled");
        }
        if (raw.enabled && subdomainCovers(raw.name, wanted)) return "enabled";
      }
      return "not-onboarded";
    },
  };
}
