// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createBootstrapApi, createInventoryApi } from "./cloudflare-api";
import type { DeployTarget } from "./deploy-target";
import { ensurePlatformBindings } from "./ensure-platform-bindings";
import { compareInventory, readInventory, reconcile, type Verdict } from "./inventory";
import { platformManifest, type PlatformManifest } from "./platform-manifest";
import {
  ACCOUNT,
  D1_ID,
  MOCK_DNS_PER_PAGE,
  WORKER,
  ZONE,
  baseState,
  domain,
  row,
  startMockCloudflareApi,
  type CustomHandler,
  type MockApi,
  type MockDnsRecord,
  type MockState,
} from "./test-support/mock-cloudflare-api";

/**
 * The preview namespace at the client's zone apex (THEME_PREVIEW_HOSTNAME =
 * the zone): the wildcard Route `*.<zone>/*` and the wildcard DNS record
 * `*.<zone>` in CLOUDFLARE_ZONE_ID, next to the client's own storefront
 * Custom Domains and the CMS at `admin-stg.<zone>` (the one-domain layout).
 * Covers the capture check and the create-only DNS record.
 */

const APEX = "example.com"; // the mock zone's name
const PATTERN = `*.${APEX}/*`;
const WILDCARD = `*.${APEX}`;

const TARGET: DeployTarget = {
  accountId: ACCOUNT,
  workerName: WORKER,
  environment: "production",
  d1Databases: { DATABASE: D1_ID },
  kvNamespaces: {},
  r2Buckets: {},
};

function manifestOf(vars: Record<string, unknown>): PlatformManifest {
  const parsed = platformManifest(vars);
  if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
  return parsed.value;
}

const VARS = {
  PUBLIC_URL: `https://admin-stg.${APEX}`,
  CLOUDFLARE_ZONE_ID: ZONE,
  THEME_PREVIEW_HOSTNAME: APEX,
};
// One domain: the CMS is a Custom Domain in the client's own zone, under the
// preview namespace, beside the storefront.
const MANIFEST: PlatformManifest = manifestOf(VARS);
/** MORPH_INVENTORY_TOKEN_ALL_ZONES=1; the cases without it are in their own describe below. */
const ALL_ZONES = { tokenCoversAllZones: true } as const;

const proxiedWildcard = (overrides: Partial<MockDnsRecord> = {}): MockDnsRecord => ({
  id: "dns-wildcard",
  type: "AAAA",
  name: WILDCARD,
  content: "100::",
  proxied: true,
  ...overrides,
});

/** The staging shape: stg (storefront) and admin-stg (the CMS) proxied and bound; www, apex and mail DNS-only. */
function clientZone(options: { route?: boolean; wildcard?: MockDnsRecord[]; extraDns?: MockDnsRecord[] } = {}): MockState {
  const stg = domain(`stg.${APEX}`);
  const adminStg = domain(`admin-stg.${APEX}`);
  return baseState({
    domains: [stg, adminStg],
    routes: { [ZONE]: options.route === false ? [] : [{ id: "route-preview", pattern: PATTERN, script: WORKER }] },
    d1: { [D1_ID]: [row(`stg.${APEX}`, stg.id)] },
    dns: {
      [ZONE]: [
        { id: "dns-apex", type: "A", name: APEX, content: "192.0.2.1", proxied: false },
        { id: "dns-www", type: "CNAME", name: `www.${APEX}`, content: APEX, proxied: false },
        { id: "dns-mx", type: "MX", name: APEX, content: "mail.example.net", proxied: false },
        // Custom Domains create these records themselves, proxied.
        { id: "dns-stg", type: "AAAA", name: `stg.${APEX}`, content: "100::", proxied: true },
        { id: "dns-admin-stg", type: "AAAA", name: `admin-stg.${APEX}`, content: "100::", proxied: true },
        ...(options.extraDns ?? []),
        ...(options.wildcard ?? [proxiedWildcard()]),
      ],
    },
  });
}

const apis: MockApi[] = [];
afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
});

async function start(state: MockState, handlers: CustomHandler[] = []) {
  const api = await startMockCloudflareApi(state, { handlers });
  apis.push(api);
  const inventory = createInventoryApi({ baseUrl: api.baseUrl, token: "inventory-token", accountId: ACCOUNT });
  const bootstrap = createBootstrapApi({ baseUrl: api.baseUrl, token: "bootstrap-token", accountId: ACCOUNT });
  return { api, inventory, bootstrap };
}

async function verdictFor(state: MockState, mode: "strict" | "bootstrap" = "strict") {
  const { api, inventory } = await start(state);
  const verdict = await reconcile({
    read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
    compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode }),
    delayMs: 0,
    sleep: async () => {},
  });
  return { api, verdict };
}

const kinds = (verdict: Verdict) => (verdict.status === "drift" ? verdict.drift.map((d) => d.kind).sort() : []);
/** Stable drift keys; callers assert the status first, so a non-drift verdict cannot pass as "nothing". */
const driftKeys = (verdict: Verdict) => (verdict.status === "drift" ? verdict.drift.map((d) => d.key).sort() : []);
const transientKeys = (verdict: Verdict) =>
  verdict.status === "drift" || verdict.status === "transient" ? verdict.transient.map((d) => d.key).sort() : [];
const dnsWrites = (api: MockApi) => api.writes().filter((r) => r.path.includes("/dns_records"));
const noDnsUpdateOrDelete = (api: MockApi) =>
  expect(api.requests.filter((r) => r.path.includes("/dns_records") && ["PUT", "PATCH", "DELETE"].includes(r.method))).toEqual([]);

describe("the manifest for a preview namespace at the zone apex", () => {
  it("binds the CMS Custom Domain under the namespace and *.<zone>/*", () => {
    expect(MANIFEST.customDomains).toEqual([`admin-stg.${APEX}`]);
    expect(MANIFEST.routes).toEqual([{ pattern: PATTERN }]);
    expect(MANIFEST.previewNamespace).toBe(APEX);
  });

  it.each([
    ["a CMS hostname that is the preview namespace itself", { PUBLIC_URL: `https://${APEX}` }, /also the preview namespace/],
    ["a CMS hostname with a pv- label", { PUBLIC_URL: `https://pv-admin.${APEX}` }, /preview host's label/],
    ["a platform hostname with a bp- label", { MORPH_PLATFORM_HOSTNAMES: `bp-ops.${APEX}` }, /preview host's label/],
  ])("refuses %s", (_label, overrides, message) => {
    const parsed = platformManifest({ ...VARS, ...overrides });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems.join("\n")).toMatch(message);
  });
});

describe("the inventory: wildcard capture and the wildcard DNS record", () => {
  it("passes on the staging shape: only Custom Domains are proxied, www/apex/mail are DNS-only", async () => {
    const { api, verdict } = await verdictFor(clientZone());
    expect(verdict.status).toBe("ok");
    expect(api.writes()).toEqual([]);
    // Every page of the zone's DNS list, unfiltered, asking for the documented
    // maximum page size (the mock answers with smaller pages).
    const dns = api.requests.filter((r) => r.path === `/zones/${ZONE}/dns_records`);
    expect(dns.length).toBeGreaterThan(1);
    expect(dns[0]!.query.toString()).toBe("per_page=5000000");
  });

  it("reports a new proxied record under the wildcard that is not a Custom Domain of this Worker as drift", async () => {
    const { verdict } = await verdictFor(
      clientZone({ extraDns: [{ id: "dns-blog", type: "CNAME", name: `blog.${APEX}`, content: "ghost.example.net", proxied: true }] }),
    );
    expect(kinds(verdict)).toEqual(["wildcard-captures-proxied-record"]);
    if (verdict.status === "drift") expect(verdict.drift[0]!.detail).toMatch(/blog\.example\.com/);
  });

  it("reports a proxied record whose Custom Domain belongs to another Worker, and a deeper proxied wildcard", async () => {
    const state = clientZone({
      extraDns: [
        { id: "dns-shop2", type: "AAAA", name: `shop2.${APEX}`, content: "100::", proxied: true },
        { id: "dns-deep", type: "A", name: `*.eu.${APEX}`, content: "192.0.2.7", proxied: true },
      ],
    });
    state.domains.push(domain(`shop2.${APEX}`, { service: "other-worker" }));
    const { verdict } = await verdictFor(state);
    expect(verdict.status).toBe("drift");
    if (verdict.status === "drift") {
      const captured = verdict.drift.filter((d) => d.kind === "wildcard-captures-proxied-record").map((d) => d.detail).join("\n");
      expect(captured).toMatch(/shop2\.example\.com/);
      expect(captured).toMatch(/\*\.eu\.example\.com/);
    }
  });

  it("does not count DNS-only records, the apex, or the wildcard record itself as captured", async () => {
    const { verdict } = await verdictFor(
      clientZone({ extraDns: [{ id: "dns-mail", type: "A", name: `mail.${APEX}`, content: "192.0.2.5", proxied: false }] }),
    );
    expect(verdict.status).toBe("ok");
  });

  it("reports a missing wildcard record, which only a bootstrap tolerates", async () => {
    expect(kinds((await verdictFor(clientZone({ wildcard: [] }))).verdict)).toEqual(["preview-dns-missing"]);
    const bootstrap = (await verdictFor(clientZone({ wildcard: [], route: false }), "bootstrap")).verdict;
    expect(bootstrap.status).toBe("ok");
    if (bootstrap.status === "ok") {
      expect(bootstrap.tolerated.map((d) => d.kind).sort()).toEqual(["platform-route-missing", "preview-dns-missing"]);
    }
  });

  it.each([
    ["an unproxied AAAA", [proxiedWildcard({ proxied: false })]],
    ["an unproxied CNAME", [proxiedWildcard({ type: "CNAME", content: "elsewhere.example.net", proxied: false })]],
    ["a proxied record beside an unproxied one", [proxiedWildcard(), proxiedWildcard({ id: "dns-w2", type: "A", content: "192.0.2.9", proxied: false })]],
  ])("reports %s at the wildcard name as not proxied, in bootstrap mode too", async (_label, wildcard) => {
    expect(kinds((await verdictFor(clientZone({ wildcard }))).verdict)).toEqual(["preview-dns-not-proxied"]);
    expect(kinds((await verdictFor(clientZone({ wildcard }), "bootstrap")).verdict)).toEqual(["preview-dns-not-proxied"]);
  });

  it.each([
    ["a proxied CNAME to an origin", [proxiedWildcard({ type: "CNAME", content: "origin.example.net" })]],
    ["a proxied A to an origin", [proxiedWildcard({ type: "A", content: "192.0.2.80" })]],
    ["a proxied AAAA to an origin", [proxiedWildcard({ content: "2001:db8::80" })]],
    ["the placeholder beside a proxied origin record", [proxiedWildcard(), proxiedWildcard({ id: "dns-w2", type: "A", content: "192.0.2.80" })]],
  ])("reports %s at the wildcard name as an existing wildcard, in bootstrap mode too", async (_label, wildcard) => {
    // It already serves every unnamed host under the zone; the Route would
    // take those hosts over. Being proxied does not make it Morph's record.
    for (const mode of ["strict", "bootstrap"] as const) {
      const { verdict } = await verdictFor(clientZone({ wildcard }), mode);
      expect(kinds(verdict)).toEqual(["preview-dns-foreign-wildcard"]);
      if (verdict.status === "drift") expect(verdict.drift[0]!.detail).toMatch(/existing wildcard/);
    }
  });

  it("accepts only the placeholder at the wildcard name, however its content is written", async () => {
    expect((await verdictFor(clientZone({ wildcard: [proxiedWildcard({ content: "100::" })] }))).verdict.status).toBe("ok");
    expect((await verdictFor(clientZone({ wildcard: [proxiedWildcard({ type: "aaaa" as never, content: " 100:: " })] }))).verdict.status).toBe("ok");
  });

  it("reports the wildcard record changing during a deploy", async () => {
    const { inventory, api } = await start(clientZone());
    const before = await readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES);
    api.state.dns![ZONE] = api.state.dns![ZONE]!.map((r) => (r.name === WILDCARD ? { ...r, id: "dns-replaced" } : r));
    const after = await readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES);
    const found = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(found.discrepancies.map((d) => d.kind)).toEqual(["preview-dns-changed"]);
  });

  it("is unavailable, never empty, when the DNS list cannot be read", async () => {
    const { api, inventory } = await start(clientZone());
    api.faults.push({ method: "GET", path: `/zones/${ZONE}/dns_records`, times: 99, status: 403 });
    const verdict = await reconcile({
      read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
      compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "bootstrap" }),
      delayMs: 0,
      sleep: async () => {},
    });
    expect(verdict.status).toBe("unavailable");
  });
});

describe("platform:ensure at the zone apex", () => {
  async function setup(state: MockState) {
    const { api, inventory, bootstrap } = await start(state);
    const run = () =>
      ensurePlatformBindings({ target: TARGET, manifest: MANIFEST, read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES), api: bootstrap });
    return { api, run };
  }

  it("creates the Route, then a proxied wildcard AAAA 100::, and touches no other record", async () => {
    const { api, run } = await setup(clientZone({ route: false, wildcard: [] }));
    const result = await run();
    expect(result.status).toBe("complete");
    expect(result.steps.map((s) => `${s.kind}:${s.subject}:${s.outcome}`)).toEqual([
      // The CMS Custom Domain under the namespace is already bound.
      `custom-domain:admin-stg.${APEX}:present`,
      `route:${PATTERN}:created`,
      `dns:${WILDCARD}:created`,
    ]);
    expect(api.writes().map((w) => `${w.method} ${w.path}`)).toEqual([`POST /zones/${ZONE}/workers/routes`, `POST /zones/${ZONE}/dns_records`]);
    expect(JSON.parse(dnsWrites(api)[0]!.body)).toMatchObject({ type: "AAAA", name: WILDCARD, content: "100::", proxied: true });
    expect(dnsWrites(api)[0]!.authorization).toBe("Bearer bootstrap-token");
    noDnsUpdateOrDelete(api);
    // A repeat run writes nothing.
    const before = api.writes().length;
    expect((await run()).steps.every((s) => s.outcome === "present")).toBe(true);
    expect(api.writes()).toHaveLength(before);
  });

  it("refuses the Route with zero writes while a proxied record under it is not a Custom Domain of this Worker", async () => {
    const { api, run } = await setup(
      clientZone({ route: false, wildcard: [], extraDns: [{ id: "dns-blog", type: "A", name: `blog.${APEX}`, content: "192.0.2.3", proxied: true }] }),
    );
    const result = await run();
    expect(result.status).toBe("refused");
    expect(result.steps.find((s) => s.kind === "route")).toMatchObject({ outcome: "refused" });
    expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/blog\.example\.com/);
    expect(api.writes()).toEqual([]);
  });

  it("accepts an existing placeholder at the wildcard name and leaves it as it is", async () => {
    const existing = proxiedWildcard({ id: "dns-by-hand" });
    const { api, run } = await setup(clientZone({ route: false, wildcard: [existing] }));
    const result = await run();
    expect(result.status).toBe("complete");
    expect(result.steps.find((s) => s.kind === "dns")).toMatchObject({ outcome: "present" });
    expect(dnsWrites(api)).toEqual([]);
    expect(api.state.dns![ZONE]!.filter((r) => r.name === WILDCARD)).toEqual([existing]);
    noDnsUpdateOrDelete(api);
  });

  it("refuses the Route and the record, writing nothing, over an existing proxied wildcard to an origin", async () => {
    const existing = proxiedWildcard({ type: "CNAME", content: "origin.example.net" });
    const { api, run } = await setup(clientZone({ route: false, wildcard: [existing] }));
    const result = await run();
    expect(result.status).toBe("refused");
    // The Route is what would take the wildcard's hosts over.
    expect(result.steps.find((s) => s.kind === "route")).toMatchObject({ outcome: "refused" });
    expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/origin\.example\.net/);
    expect(result.steps.find((s) => s.kind === "dns")).toMatchObject({ outcome: "refused" });
    expect(result.steps.find((s) => s.kind === "dns")!.detail).toMatch(/existing wildcard/);
    expect(api.writes()).toEqual([]);
    expect(api.state.dns![ZONE]!.filter((r) => r.name === WILDCARD)).toEqual([existing]);
    noDnsUpdateOrDelete(api);
  });

  it("refuses the record, changing nothing, when the Route exists over an existing proxied wildcard", async () => {
    const existing = proxiedWildcard({ type: "A", content: "192.0.2.80" });
    const { api, run } = await setup(clientZone({ wildcard: [existing] }));
    const result = await run();
    expect(result.status).toBe("refused");
    expect(result.steps.find((s) => s.kind === "dns")).toMatchObject({ outcome: "refused" });
    expect(api.writes()).toEqual([]);
    noDnsUpdateOrDelete(api);
  });

  it("does not create the Route over a proxied wildcard to an origin that appears between the plan and the create", async () => {
    const { api, run } = await setup(clientZone({ route: false, wildcard: [] }));
    let reads = 0;
    api.beforeAnswer.push((request, state) => {
      // A multi-page DNS list is read in two passes (two page-1 requests per
      // inventory read); the third page-1 request starts the second read.
      if (request.method === "GET" && request.path.endsWith("/dns_records") && request.query.get("page") === null && ++reads === 3) {
        state.dns![ZONE]!.push(proxiedWildcard({ id: "dns-late", type: "A", content: "192.0.2.80" }));
      }
    });
    expect((await run()).status).toBe("refused");
    expect(api.writes()).toEqual([]);
  });

  it("refuses an unproxied record at the wildcard name, writing nothing at all", async () => {
    const { api, run } = await setup(clientZone({ route: false, wildcard: [proxiedWildcard({ proxied: false })] }));
    const result = await run();
    expect(result.status).toBe("refused");
    expect(result.steps.find((s) => s.kind === "dns")!.detail).toMatch(/not proxied/);
    expect(result.steps.find((s) => s.kind === "route")).toMatchObject({ outcome: "not-attempted" });
    expect(api.writes()).toEqual([]);
    noDnsUpdateOrDelete(api);
  });

  it("fails on a definite 4xx DNS create, even if a record shows up", async () => {
    const { api, run } = await setup(clientZone({ wildcard: [] }));
    api.faults.push({ method: "POST", path: `/zones/${ZONE}/dns_records`, times: 1, status: 400, applyFirst: true });
    const result = await run();
    expect(result.status).toBe("failed");
    expect(result.steps.find((s) => s.kind === "dns")).toMatchObject({ outcome: "failed" });
    noDnsUpdateOrDelete(api);
  });

  it("resolves an ambiguous DNS create by re-reading, not by retrying", async () => {
    const { api, run } = await setup(clientZone({ wildcard: [] }));
    api.faults.push({ method: "POST", path: `/zones/${ZONE}/dns_records`, times: 1, status: 502, applyFirst: true });
    const result = await run();
    expect(result.status).toBe("complete");
    expect(result.steps.find((s) => s.kind === "dns")).toMatchObject({ outcome: "present" });
    expect(dnsWrites(api)).toHaveLength(1);
  });

  it("does not create the record over an unproxied one that appears between the plan and the create", async () => {
    const { api, run } = await setup(clientZone({ wildcard: [] }));
    let reads = 0;
    api.beforeAnswer.push((request, state) => {
      // Two page-1 requests per inventory read (two passes): the third starts the second read.
      if (request.method === "GET" && request.path.endsWith("/dns_records") && request.query.get("page") === null && ++reads === 3) {
        state.dns![ZONE]!.push(proxiedWildcard({ id: "dns-late", proxied: false }));
      }
    });
    expect((await run()).status).toBe("refused");
    expect(dnsWrites(api)).toEqual([]);
  });

  it("reports drift, deleting nothing, when a proxied record appears under the wildcard as the Route is created", async () => {
    const { api, run } = await setup(clientZone({ route: false }));
    api.beforeAnswer.push((request, state) => {
      if (request.method === "POST" && request.path.endsWith("/workers/routes")) {
        state.dns![ZONE]!.push({ id: "dns-new", type: "A", name: `new.${APEX}`, content: "192.0.2.4", proxied: true });
      }
    });
    const result = await run();
    expect(result.status).toBe("drift");
    expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/new\.example\.com/);
    expect(api.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("does not take an unproxied CNAME under the wildcard to an external target as captured", async () => {
    // A DNS-only CNAME to a target in no zone of this account (the staging
    // zone has one: `_domainconnect` -> GoDaddy) is answered outside the
    // account, so the wildcard Route never runs for it. A target in any zone
    // of the account counts as captured instead (the conservative rule, in
    // its own describe below); this one needs MORPH_INVENTORY_TOKEN_ALL_ZONES=1
    // to be decided at all.
    const state = clientZone({ route: false });
    state.dns![ZONE]!.push({
      id: "dns-ext-cname",
      type: "CNAME",
      name: `ext.${APEX}`,
      content: "app.other-zone.example.net",
      proxied: false,
    });
    // Strict, before the Route exists: the missing Route and nothing else (an
    // unavailable or transient verdict fails here rather than passing empty).
    const before = (await verdictFor(state)).verdict;
    expect(before.status).toBe("drift");
    expect(driftKeys(before)).toEqual([`platform-route-missing|${PATTERN}`]);
    expect(transientKeys(before)).toEqual([]);
    const { api, run } = await setup(state);
    const result = await run();
    expect(result.status).toBe("complete");
    expect(result.steps.find((s) => s.kind === "route")).toMatchObject({ outcome: "created" });
    expect(api.writes().some((w) => w.path === `/zones/${ZONE}/workers/routes`)).toBe(true);
    // Strict, after the Route exists: clean.
    expect((await verdictFor(api.state)).verdict.status).toBe("ok");
  });

  it("still refuses an unproxied CNAME whose target is in this zone but has no record (fail-closed)", async () => {
    const state = clientZone({ route: false });
    state.dns![ZONE]!.push({
      id: "dns-dangling-cname",
      type: "CNAME",
      name: `dangling.${APEX}`,
      content: `gone.${APEX}`,
      proxied: false,
    });
    const { api, run } = await setup(state);
    const result = await run();
    expect(result.status).toBe("refused");
    const detail = result.steps.find((s) => s.kind === "route")!.detail;
    expect(detail).toMatch(/dangling\.example\.com/);
    expect(detail).toMatch(/non-CNAME DNS-only/i);
    expect(api.writes()).toEqual([]);
  });

  it("refuses when an unproxied CNAME under the wildcard resolves via a CNAME chain to an in-zone proxied record", async () => {
    const state = clientZone({ route: false });
    state.dns![ZONE]!.push(
      { id: "dns-target", type: "A", name: `origin.${APEX}`, content: "192.0.2.9", proxied: true },
      { id: "dns-cname", type: "CNAME", name: `alias.${APEX}`, content: `origin.${APEX}`, proxied: false },
    );
    const { api, run } = await setup(state);
    const result = await run();
    expect(result.status).toBe("refused");
    const detail = result.steps.find((s) => s.kind === "route")!.detail;
    expect(detail).toMatch(/alias\.example\.com/);
    expect(detail).toMatch(/non-CNAME DNS-only/i);
    expect(api.writes()).toEqual([]);
    const snapshot = await readInventory(createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT }), TARGET, MANIFEST, undefined, ALL_ZONES);
    const found = compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" });
    const cap = found.discrepancies.find((f) => f.kind === "wildcard-captures-proxied-record" && f.detail.includes("alias.example.com"));
    expect(cap?.detail).toMatch(/non-CNAME DNS-only/i);
  });

  it("refuses when an ancestor proxied wildcard covers the preview namespace", async () => {
    const state = clientZone({ route: false });
    const subHostname = `sub.${APEX}`;
    // *.example.com is already a proxied wildcard in clientZone(); now ensure *.sub.example.com
    state.dns![ZONE]!.push({
      id: "dns-sub-wc",
      type: "AAAA",
      name: `*.${subHostname}`,
      content: "100::",
      proxied: true,
    });
    const subManifest = manifestOf({
      PUBLIC_URL: `https://admin-stg.${APEX}`,
      CLOUDFLARE_ZONE_ID: ZONE,
      THEME_PREVIEW_HOSTNAME: subHostname,
    });
    const { api, inventory, bootstrap } = await start(state);
    const result = await ensurePlatformBindings({
      target: TARGET,
      manifest: subManifest,
      read: () => readInventory(inventory, TARGET, subManifest, undefined, ALL_ZONES),
      api: bootstrap,
    });
    expect(result.status).toBe("refused");
    expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/\*\.example\.com/);
    expect(api.writes()).toEqual([]);
  });
});

/**
 * The conservative rule for DNS-only CNAME chains (one merchant's zones in one
 * account). Cloudflare proxies a request if any hop of a CNAME chain is
 * proxied, across zones of the same account
 * (https://developers.cloudflare.com/dns/proxy-status/#mix-proxied-and-unproxied),
 * and which zone answers a name (a pending child zone, a delegated subdomain)
 * is not decided here. So:
 * - a hop in the platform zone is followed through its records, unless it is
 *   at or under an NS delegation below the apex: captured;
 * - a hop in any other zone of the account (any status) is captured, and that
 *   zone is never read;
 * - a hop in no zone of the account is safe external.
 *
 * Every case asserts the strict verdict before the Route exists (the missing
 * Route plus exactly the expected captures) and after it exists (exactly the
 * captures, or clean), so an unavailable or transient verdict cannot pass.
 */
describe("the wildcard capture check for CNAME chains (conservative rule)", () => {
  const NET = { id: "a0000000000000000000000000000001", name: "example.net" };
  const NOTEX = { id: "a0000000000000000000000000000003", name: "notexample.com" };
  const SUBNET = { id: "a0000000000000000000000000000004", name: "sub.example.net" };
  const ORG = { id: "a0000000000000000000000000000005", name: "example.org" };
  const CAPTURE = "wildcard-captures-proxied-record";

  const cname = (id: string, name: string, content: string, proxied = false): MockDnsRecord => ({ id, type: "CNAME", name, content, proxied });
  const aRecord = (id: string, name: string, proxied: boolean): MockDnsRecord => ({ id, type: "A", name, content: "192.0.2.10", proxied });
  const ns = (id: string, name: string): MockDnsRecord => ({ id, type: "NS", name, content: "ns1.elsewhere.example", proxied: false });

  type OtherZone = { zone: { id: string; name: string; accountId?: string; status?: string }; records?: MockDnsRecord[] };
  function account(route: boolean, platformDns: MockDnsRecord[], others: OtherZone[] = []): MockState {
    const state = clientZone({ route, extraDns: platformDns });
    for (const { zone, records } of others) {
      state.zones.push(zone);
      if (records) state.dns![zone.id] = records;
    }
    return state;
  }

  const captureKey = (id: string, name: string) => `${CAPTURE}|${PATTERN}|${id}|${name}`;
  const captureDetail = (verdict: Verdict, id: string) =>
    verdict.status === "drift" ? (verdict.drift.find((d) => d.kind === CAPTURE && d.key.includes(`|${id}|`))?.detail ?? "") : "";

  /** Strict verdict before and after the Route exists, with nothing vacuous; returns the "after" verdict. */
  async function expectStrict(build: (route: boolean) => MockState, captured: Array<[id: string, name: string]>) {
    const keys = captured.map(([id, name]) => captureKey(id, name));
    const before = (await verdictFor(build(false))).verdict;
    expect(before.status, JSON.stringify(before)).toBe("drift");
    expect(driftKeys(before)).toEqual([...keys, `platform-route-missing|${PATTERN}`].sort());
    expect(transientKeys(before)).toEqual([]);
    const { api, verdict: after } = await verdictFor(build(true));
    if (keys.length === 0) {
      expect(after.status, JSON.stringify(after)).toBe("ok");
    } else {
      expect(after.status, JSON.stringify(after)).toBe("drift");
      expect(driftKeys(after)).toEqual([...keys].sort());
      expect(transientKeys(after)).toEqual([]);
    }
    return { api, after };
  }

  async function ensure(state: MockState) {
    const { api, inventory, bootstrap } = await start(state);
    const result = await ensurePlatformBindings({
      target: TARGET,
      manifest: MANIFEST,
      read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
      api: bootstrap,
    });
    return { api, result };
  }

  describe("a hop into another zone of the account", () => {
    it("counts as captured even when the record there is a DNS-only A, and that zone is never read", async () => {
      const build = (route: boolean) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, false)] }]);
      const { api, after } = await expectStrict(build, [["dns-shop", `shop.${APEX}`]]);
      expect(captureDetail(after, "dns-shop")).toMatch(/reaches origin\.example\.net, in zone example\.net .* of this account/);
      expect(api.requests.some((r) => r.path.startsWith(`/zones/${NET.id}`))).toBe(false);
      const zoneList = api.requests.find((r) => r.path === "/zones");
      expect(zoneList?.query.get("account.id")).toBe(ACCOUNT);
      expect(zoneList?.query.get("status")).toBeNull();

      const { api: ensureApi, result } = await ensure(build(false));
      expect(result.status).toBe("refused");
      expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/shop\.example\.com .*in zone example\.net/);
      expect(ensureApi.writes()).toEqual([]);
      expect(ensureApi.requests.some((r) => r.path.startsWith(`/zones/${NET.id}`))).toBe(false);
    });

    it("counts a pending zone of the account, and a pending child beside its active parent", async () => {
      await expectStrict(
        (route) => account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${SUBNET.name}`)], [{ zone: { ...SUBNET, status: "pending" } }]),
        [["dns-shop", `shop.${APEX}`]],
      );
      await expectStrict(
        (route) =>
          account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${SUBNET.name}`)], [{ zone: NET }, { zone: { ...SUBNET, status: "pending" } }]),
        [["dns-shop", `shop.${APEX}`]],
      );
    });

    it("is reached through an in-zone hop", async () => {
      // shop -> hop (DNS-only, in zone) -> origin.example.net: both captured.
      await expectStrict(
        (route) => account(route, [cname("dns-shop", `shop.${APEX}`, `hop.${APEX}`), cname("dns-hop", `hop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET }]),
        [
          ["dns-hop", `hop.${APEX}`],
          ["dns-shop", `shop.${APEX}`],
        ],
      );
    });

    it("matches a trailing dot and capitals", async () => {
      await expectStrict((route) => account(route, [cname("dns-shop", `shop.${APEX}`, "Origin.Example.NET.")], [{ zone: NET }]), [["dns-shop", `shop.${APEX}`]]);
    });

    it("matches a zone name exactly, not a lookalike suffix", async () => {
      // notexample.com is not example.com, and not in the account: safe external.
      await expectStrict((route) => account(route, [cname("dns-shop", `shop.${APEX}`, `app.${NOTEX.name}`)], [{ zone: NET }]), []);
      // As a zone of the account, it counts.
      await expectStrict((route) => account(route, [cname("dns-shop", `shop.${APEX}`, `app.${NOTEX.name}`)], [{ zone: NOTEX }]), [["dns-shop", `shop.${APEX}`]]);
    });

    it("counts a target equal to another account zone's apex", async () => {
      const { after } = await expectStrict((route) => account(route, [cname("dns-shop", `shop.${APEX}`, `${NET.name}.`)], [{ zone: NET }]), [["dns-shop", `shop.${APEX}`]]);
      expect(captureDetail(after, "dns-shop")).toMatch(/reaches example\.net, in zone example\.net/);
    });

    it("finds the matching zone on page 2 of the zone list", async () => {
      // Zones listed: example.com, example.net | example.org (MOCK_ZONES_PER_PAGE = 2).
      const { api } = await expectStrict(
        (route) => account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${ORG.name}`)], [{ zone: NET }, { zone: ORG }]),
        [["dns-shop", `shop.${APEX}`]],
      );
      expect(api.requests.some((r) => r.path === "/zones" && r.query.get("page") === "2")).toBe(true);
    });
  });

  describe("a hop in no zone of the account", () => {
    it("keeps the staging _domainconnect CNAME to GoDaddy not captured", async () => {
      await expectStrict(
        (route) => account(route, [cname("dns-domainconnect", `_domainconnect.${APEX}`, "_domainconnect.gd.domaincontrol.com")], [{ zone: NET }, { zone: ORG }]),
        [],
      );
    });

    it("does not count a zone the token sees in another account", async () => {
      await expectStrict(
        (route) =>
          account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: { ...NET, accountId: "ffffffffffffffffffffffffffffffff" } }]),
        [],
      );
    });
  });

  describe("within the platform zone", () => {
    const apexNs = [ns("dns-apex-ns1", APEX), ns("dns-apex-ns2", APEX)];

    it("counts a hop at or under an NS delegation below the apex as captured, over a shadowed parent record", async () => {
      const build = (route: boolean) =>
        account(route, [
          ...apexNs,
          ns("dns-sub-ns", `sub.${APEX}`),
          // A stale parent record the delegation shadows.
          aRecord("dns-stale", `origin.sub.${APEX}`, false),
          cname("dns-shop", `shop.${APEX}`, `origin.sub.${APEX}`),
          cname("dns-shop2", `shop2.${APEX}`, `sub.${APEX}`),
          // The apex's own NS records are no cut: this chain stays clear.
          cname("dns-www2", `www2.${APEX}`, `www.${APEX}`),
        ]);
      const { after } = await expectStrict(build, [
        ["dns-shop", `shop.${APEX}`],
        ["dns-shop2", `shop2.${APEX}`],
      ]);
      expect(captureDetail(after, "dns-shop")).toMatch(/NS delegation sub\.example\.com/);
    });

    it("decides an NS cut without the zone list, and without the flag", async () => {
      const state = account(true, [...apexNs, ns("dns-sub-ns", `sub.${APEX}`), cname("dns-shop", `shop.${APEX}`, `origin.sub.${APEX}`)]);
      const { api, inventory } = await start(state);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      expect(verdict.status).toBe("drift");
      expect(driftKeys(verdict)).toEqual([captureKey("dns-shop", `shop.${APEX}`)]);
      expect(api.requests.some((r) => r.path === "/zones")).toBe(false);
    });

    it("does not take an NS record below the hop as a cut", async () => {
      await expectStrict(
        (route) =>
          account(route, [
            ...apexNs,
            ns("dns-deep-ns", `deep.origin.${APEX}`),
            aRecord("dns-origin", `origin.${APEX}`, false),
            cname("dns-shop", `shop.${APEX}`, `origin.${APEX}`),
          ]),
        [],
      );
    });

    it("fails closed on a cycle and on a missing target with a trailing dot", async () => {
      await expectStrict(
        (route) => account(route, [cname("dns-a", `a.${APEX}`, `b.${APEX}`), cname("dns-b", `b.${APEX}`, `a.${APEX}.`)]),
        [
          ["dns-a", `a.${APEX}`],
          ["dns-b", `b.${APEX}`],
        ],
      );
      await expectStrict((route) => account(route, [cname("dns-d", `dangling.${APEX}`, `gone.${APEX}.`)]), [["dns-d", `dangling.${APEX}`]]);
    });

    /** shop -> h1 -> ... -> h(hops-1) -> end (DNS-only A): `hops` CNAME hops. */
    const chainOf = (hops: number) => (route: boolean) => {
      const records: MockDnsRecord[] = [cname("dns-shop", `shop.${APEX}`, hops === 1 ? `end.${APEX}` : `h1.${APEX}`)];
      for (let i = 1; i < hops; i += 1) records.push(cname(`h${i}`, `h${i}.${APEX}`, i === hops - 1 ? `end.${APEX}` : `h${i + 1}.${APEX}`));
      records.push(aRecord("dns-end", `end.${APEX}`, false));
      return account(route, records);
    };

    it("reads a chain of exactly 16 hops to its end, and refuses 17", async () => {
      await expectStrict(chainOf(16), []);
      // At 17 only the head is too long; h1's chain is 16 hops.
      await expectStrict(chainOf(17), [["dns-shop", `shop.${APEX}`]]);
    });
  });

  describe("fails closed when the account's zones cannot be shown", () => {
    const shopToNet = (route: boolean) => account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET }]);
    const zoneEntry = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, status: "active", account: { id: ACCOUNT }, ...extra });
    /** A /zones answer, page by page. */
    const zonePages =
      (pages: unknown[][], info: Record<string, unknown>): CustomHandler =>
      (request) => {
        if (request.method !== "GET" || request.path !== "/zones") return undefined;
        const page = Number(request.query.get("page") ?? 1);
        const result = pages[page - 1] ?? [];
        return { status: 200, body: { success: true, errors: [], result, result_info: { page, count: result.length, ...info } } };
      };

    async function unavailable(state: MockState, fault: (api: MockApi) => void, handlers: CustomHandler[] = []) {
      const { api, inventory } = await start(state, handlers);
      fault(api);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
      return verdict.status === "unavailable" ? verdict.reason : "";
    }

    it("is unavailable when the zone list cannot be read, before and after the Route exists, and ensure writes nothing", async () => {
      for (const route of [false, true]) {
        const reason = await unavailable(shopToNet(route), (api) =>
          api.faults.push({
            method: "GET",
            path: /^\/zones$/,
            times: 99,
            status: 403,
            body: { success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }], result: null },
          }),
        );
        expect(reason).toMatch(/shop\.example\.com/);
        expect(reason).toMatch(/Zone → Zone → Read on all zones of the account/);
      }
      const { api, inventory, bootstrap } = await start(shopToNet(false));
      api.faults.push({ method: "GET", path: /^\/zones$/, times: 99, status: 403 });
      await expect(
        ensurePlatformBindings({
          target: TARGET,
          manifest: MANIFEST,
          read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
          api: bootstrap,
        }),
      ).rejects.toThrow(/all zones/);
      expect(api.writes()).toEqual([]);
    });

    it("is unavailable when the list does not show this zone, even with the flag (a token narrowed to other zones)", async () => {
      const reason = await unavailable(shopToNet(true), () => {}, [
        zonePages([[zoneEntry(NET.id, NET.name)]], { per_page: 20, total_count: 1, total_pages: 1 }),
      ]);
      expect(reason).toMatch(/cannot see every zone/);
      expect(reason).toMatch(new RegExp(ZONE));
    });

    it("is unavailable when the list does not show a zone that holds one of the account's Custom Domains", async () => {
      const state = shopToNet(true);
      state.domains.push(domain(`shop.${ORG.name}`, { service: "other-worker", zone_id: ORG.id, zone_name: ORG.name }));
      const reason = await unavailable(state, () => {});
      expect(reason).toMatch(/cannot see every zone/);
      expect(reason).toMatch(new RegExp(ORG.id));
    });

    const shifted = [[zoneEntry(ZONE, APEX, { modified_on: "2026-12-01T00:00:00Z" })], [zoneEntry(ZONE, APEX, { modified_on: "2026-12-01T00:00:01Z" })]];
    it.each([
      ["a zone repeated on page 2 with a changed modified_on", shifted, { per_page: 1, total_count: 2, total_pages: 2 }, /repeats zone .*shifted/],
      // Agy's shapes: the repeat would otherwise collapse onto the stated total.
      ["a zone repeated on page 2 against a total of 1", shifted, { per_page: 1, total_count: 1, total_pages: 2 }, /repeats zone|more than total_count/],
      ["a zone repeated on page 2 without total_count", shifted, { per_page: 1, total_pages: 2 }, /states no total_count/],
      ["a zone repeated with other content", [[zoneEntry(ZONE, APEX)], [zoneEntry(ZONE, "other.example")]], { per_page: 1, total_count: 2, total_pages: 2 }, /repeats zone/],
      ["a list without total_count", [[zoneEntry(ZONE, APEX), zoneEntry(NET.id, NET.name)]], { per_page: 20, total_pages: 1 }, /states no total_count/],
      ["a negative total_pages", [[zoneEntry(ZONE, APEX), zoneEntry(NET.id, NET.name)]], { per_page: 20, total_count: 2, total_pages: -1 }, /total_pages -1/],
      ["a fractional total_pages", [[zoneEntry(ZONE, APEX), zoneEntry(NET.id, NET.name)]], { per_page: 20, total_count: 2, total_pages: 1.5 }, /total_pages 1\.5/],
      ["entries with total_pages 0", [[zoneEntry(ZONE, APEX), zoneEntry(NET.id, NET.name)]], { per_page: 20, total_count: 2, total_pages: 0 }, /total_pages 0/],
    ])("is unavailable on %s", async (_label, pages, info, message) => {
      const reason = await unavailable(shopToNet(true), () => {}, [zonePages(pages, info)]);
      expect(reason).toMatch(message);
    });

    it("is unavailable on a 403 for page 2 of the zone list", async () => {
      const handler: CustomHandler = (request) => {
        if (request.method !== "GET" || request.path !== "/zones") return undefined;
        const page = Number(request.query.get("page") ?? 1);
        if (page === 2) return { status: 403, body: { success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }], result: null } };
        const result = [zoneEntry(ZONE, APEX)];
        return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 1, count: 1, total_count: 2, total_pages: 2 } } };
      };
      const { api, inventory } = await start(shopToNet(true), [handler]);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
      if (verdict.status === "unavailable") expect(verdict.reason).toMatch(/9109/);
      expect(api.requests.some((r) => r.path === "/zones" && r.query.get("page") === "2")).toBe(true);
    });

    it("is unavailable on a DNS record repeated across pages of the platform zone's list", async () => {
      // A stale record copied onto page 2 with a new timestamp stands in for an
      // NS delegation that shifted out of the list: never accepted.
      // Without the NS record, shop -> a stale DNS-only A would read as clear.
      const state = account(true, [
        ns("dns-sub-ns", `sub.${APEX}`),
        aRecord("dns-stale-sub", `origin.sub.${APEX}`, false),
        cname("dns-shop", `shop.${APEX}`, `origin.sub.${APEX}`),
      ]);
      const records = state.dns![ZONE]!;
      const stale = { id: "dns-apex", type: "A", name: APEX, content: "192.0.2.1", proxied: false };
      const shiftedDns: CustomHandler = (request) => {
        if (request.method !== "GET" || request.path !== `/zones/${ZONE}/dns_records`) return undefined;
        const page = Number(request.query.get("page") ?? 1);
        // The NS record is left out; the apex record appears twice.
        const listed = [
          { ...stale, modified_on: "2026-12-01T00:00:00Z" },
          ...records.filter((r) => r.id !== "dns-apex" && r.id !== "dns-sub-ns"),
          { ...stale, modified_on: "2026-12-01T00:00:01Z" },
        ];
        const perPage = 2;
        const result = listed.slice((page - 1) * perPage, page * perPage);
        return {
          status: 200,
          body: {
            success: true,
            errors: [],
            result,
            result_info: { page, per_page: perPage, count: result.length, total_count: listed.length, total_pages: Math.ceil(listed.length / perPage) },
          },
        };
      };
      const { api, inventory } = await start(state, [shiftedDns]);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
      if (verdict.status === "unavailable") expect(verdict.reason).toMatch(/DNS records .* repeats record dns-apex/);
      expect(api.writes()).toEqual([]);
    });
  });

  it("reads no zone list when no DNS-only CNAME under the Route leaves this zone", async () => {
    const { api, verdict } = await verdictFor(clientZone());
    expect(verdict.status).toBe("ok");
    expect(api.requests.some((r) => r.path === "/zones")).toBe(false);
  });

  /**
   * Without MORPH_INVENTORY_TOKEN_ALL_ZONES=1 nothing says the zone list is
   * complete, so a chain that leaves the zone is never decided: the read is
   * unavailable, even for a target no zone of the account could hold.
   */
  describe("without the operator's all-zones statement", () => {
    async function readWithoutFlag(state: MockState, tokenCoversAllZones?: boolean) {
      const { api, inventory, bootstrap } = await start(state);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST, undefined, tokenCoversAllZones === undefined ? {} : { tokenCoversAllZones }),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      return { api, inventory, bootstrap, verdict };
    }

    const domainConnect = (route: boolean) =>
      account(route, [cname("dns-domainconnect", `_domainconnect.${APEX}`, "_domainconnect.gd.domaincontrol.com")]);
    const sameAccount = (route: boolean) => account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET }]);

    it.each([
      ["the staging _domainconnect shape", domainConnect, undefined],
      ["the staging _domainconnect shape, flag explicitly off", domainConnect, false],
      ["a same-account target", sameAccount, undefined],
    ])("is unavailable for %s, before and after the Route exists, and reads no zone list", async (_label, build, flag) => {
      for (const route of [false, true]) {
        const { api, verdict } = await readWithoutFlag(build(route), flag);
        expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
        if (verdict.status === "unavailable") {
          expect(verdict.reason).toMatch(/MORPH_INVENTORY_TOKEN_ALL_ZONES is not 1/);
          expect(verdict.reason).toMatch(/Zone → Zone → Read on all zones of the account, then set MORPH_INVENTORY_TOKEN_ALL_ZONES=1/);
        }
        expect(api.requests.some((r) => r.path === "/zones")).toBe(false);
      }
    });

    it("lets platform:ensure write nothing", async () => {
      const { api, inventory, bootstrap } = await start(domainConnect(false));
      await expect(
        ensurePlatformBindings({ target: TARGET, manifest: MANIFEST, read: () => readInventory(inventory, TARGET, MANIFEST), api: bootstrap }),
      ).rejects.toThrow(/MORPH_INVENTORY_TOKEN_ALL_ZONES/);
      expect(api.writes()).toEqual([]);
    });

    it("changes nothing when no chain leaves the zone", async () => {
      const { api, verdict } = await readWithoutFlag(clientZone());
      expect(verdict.status).toBe("ok");
      expect(api.requests.some((r) => r.path === "/zones")).toBe(false);
    });

    it("with the flag, the same shapes give the conservative results", async () => {
      await expectStrict(domainConnect, []);
      await expectStrict(sameAccount, [["dns-shop", `shop.${APEX}`]]);
    });
  });
});

/**
 * Offset pagination is not a snapshot. A record deleted on a page already
 * read shifts the next one back onto that page, and a record added later
 * keeps every id unique and the total unchanged: the shifted record is never
 * seen. A list that spans pages is therefore read twice, and the two reads
 * must match; one page is a single, atomic answer and is read once.
 */
describe("paged lists that span pages are read twice", () => {
  const client = (api: MockApi) => createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
  const pageOneRequests = (api: MockApi, path: string) => api.requests.filter((r) => r.path === path && r.query.get("page") === null);

  it("is unavailable when a delete on a page already read and a later add hide an NS delegation", async () => {
    // Pages of 2: [apex, www] [mx, stg] [admin-stg, stale] [ns, shop] [wildcard].
    const state = clientZone({
      route: true,
      extraDns: [
        { id: "dns-stale-sub", type: "A", name: `origin.sub.${APEX}`, content: "192.0.2.1", proxied: false },
        { id: "dns-sub-ns", type: "NS", name: `sub.${APEX}`, content: "ns1.elsewhere.example", proxied: false },
        { id: "dns-shop", type: "CNAME", name: `shop.${APEX}`, content: `origin.sub.${APEX}`, proxied: false },
      ],
    });
    const { api, inventory } = await start(state);
    let shifted = false;
    api.beforeAnswer.push((request, s) => {
      // Before page 4 of the first pass: www (page 1, already read) goes, and a
      // record is added at the end. The NS record moves from page 4 to page
      // 3, which was already read, so this pass never sees it.
      if (!shifted && request.path === `/zones/${ZONE}/dns_records` && request.query.get("page") === "4") {
        shifted = true;
        const records = s.dns![ZONE]!;
        records.splice(records.findIndex((r) => r.id === "dns-www"), 1);
        records.push({ id: "dns-late-txt", type: "TXT", name: `late.${APEX}`, content: "v=late", proxied: false });
      }
    });
    const verdict = await reconcile({
      read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES),
      compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
      delayMs: 0,
      sleep: async () => {},
    });
    expect(shifted).toBe(true);
    expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
    if (verdict.status === "unavailable") {
      expect(verdict.reason).toMatch(/the list changed during the read .*retry/);
      expect(verdict.reason).toMatch(/only in the first read: record dns-www@/);
      expect(verdict.reason).toMatch(/only in the second: record dns-sub-ns@/);
    }
    expect(api.writes()).toEqual([]);
  });

  it("is unavailable when an entry's modified_on differs between the two passes", async () => {
    const state = clientZone();
    const { api } = await start(state);
    let pageOnes = 0;
    api.beforeAnswer.push((request, s) => {
      if (request.path === `/zones/${ZONE}/dns_records` && request.query.get("page") === null && ++pageOnes === 2) {
        s.dns![ZONE] = s.dns![ZONE]!.map((r) => (r.id === "dns-apex" ? { ...r, modified_on: "2026-12-01T00:00:01Z" } as MockDnsRecord : r));
      }
    });
    await expect(client(api).listDnsRecords(ZONE)).rejects.toThrow(/changed during the read .*record dns-apex@2026-12-01T00:00:01Z/);
  });

  it("accepts a stable multi-page list, after actually reading it twice", async () => {
    const state = clientZone();
    const { api } = await start(state);
    const records = await client(api).listDnsRecords(ZONE);
    expect(records.map((r) => r.id).sort()).toEqual(state.dns![ZONE]!.map((r) => r.id).sort());
    const path = `/zones/${ZONE}/dns_records`;
    expect(pageOneRequests(api, path)).toHaveLength(2);
    const pages = Math.ceil(state.dns![ZONE]!.length / MOCK_DNS_PER_PAGE);
    expect(api.requests.filter((r) => r.path === path)).toHaveLength(2 * pages);
    // Every request asks for the documented maximum page size.
    expect(api.requests.filter((r) => r.path === path).every((r) => r.query.get("per_page") !== null)).toBe(true);
    expect(pageOneRequests(api, path)[0]!.query.get("per_page")).toBe("5000000");
  });

  it("reads a single-page list once", async () => {
    const state = clientZone();
    state.zones.push({ id: "a0000000000000000000000000000001", name: "example.net" });
    state.dns![ZONE] = state.dns![ZONE]!.slice(0, MOCK_DNS_PER_PAGE);
    const { api } = await start(state);
    expect(await client(api).listAccountZones()).toHaveLength(2);
    expect(api.requests.filter((r) => r.path === "/zones")).toHaveLength(1);
    expect(api.requests.find((r) => r.path === "/zones")!.query.get("per_page")).toBe("50");
    expect(await client(api).listDnsRecords(ZONE)).toHaveLength(MOCK_DNS_PER_PAGE);
    expect(api.requests.filter((r) => r.path === `/zones/${ZONE}/dns_records`)).toHaveLength(1);
  });
});
