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
  WORKER,
  ZONE,
  baseState,
  domain,
  row,
  startMockCloudflareApi,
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

async function start(state: MockState) {
  const api = await startMockCloudflareApi(state);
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
    // Every page of the zone's DNS list, unfiltered.
    const dns = api.requests.filter((r) => r.path === `/zones/${ZONE}/dns_records`);
    expect(dns.length).toBeGreaterThan(1);
    expect(dns[0]!.query.toString()).toBe("");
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
      if (request.method === "GET" && request.path.endsWith("/dns_records") && request.query.get("page") === null && ++reads === 2) {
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
      if (request.method === "GET" && request.path.endsWith("/dns_records") && request.query.get("page") === null && ++reads === 2) {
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
    // A DNS-only CNAME is answered by this zone's DNS as it is (the staging
    // zone has one: `_domainconnect` -> GoDaddy). Cloudflare runs a Worker
    // Route only for proxied traffic, and a record whose target lives outside
    // this zone is never proxied by it, so the wildcard Route cannot capture
    // it. Only a target inside this zone can make a DNS-only CNAME proxied
    // through this zone (Cloudflare follows an in-zone CNAME to a proxied
    // record).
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
 * Cloudflare proxies a request when any hostname on a CNAME chain is proxied,
 * across zones of the same account
 * (https://developers.cloudflare.com/dns/proxy-status/#mix-proxied-and-unproxied):
 * a DNS-only `shop.example.com` CNAME to a proxied `origin.example.net` in the
 * same account is proxied, so the wildcard Route `*.example.com/*` captures
 * it. A target in no zone of this account (another account answers 1014; a
 * zone elsewhere is not on Cloudflare at all) is not proxied here.
 *
 * Every case asserts the strict verdict before the Route exists (the missing
 * Route plus exactly the expected captures) and after it exists (exactly the
 * captures, or clean), so an unavailable or transient verdict cannot pass.
 */
describe("the wildcard capture check across zones of the same account", () => {
  const NET = { id: "a0000000000000000000000000000001", name: "example.net" };
  const ORG = { id: "a0000000000000000000000000000002", name: "example.org" };
  const NOTEX = { id: "a0000000000000000000000000000003", name: "notexample.com" };
  const SUBNET = { id: "a0000000000000000000000000000004", name: "sub.example.net" };
  const CAPTURE = "wildcard-captures-proxied-record";

  const cname = (id: string, name: string, content: string, proxied = false): MockDnsRecord => ({ id, type: "CNAME", name, content, proxied });
  const aRecord = (id: string, name: string, proxied: boolean): MockDnsRecord => ({ id, type: "A", name, content: "192.0.2.10", proxied });

  type OtherZone = { zone: { id: string; name: string; accountId?: string }; records: MockDnsRecord[] };
  function account(route: boolean, platformDns: MockDnsRecord[], others: OtherZone[] = []): MockState {
    const state = clientZone({ route, extraDns: platformDns });
    for (const { zone, records } of others) {
      state.zones.push(zone);
      state.dns![zone.id] = records;
    }
    return state;
  }

  const captureKey = (id: string, name: string) => `${CAPTURE}|${PATTERN}|${id}|${name}`;

  /** Strict verdict before and after the Route exists, with nothing vacuous. */
  async function expectStrict(build: (route: boolean) => MockState, captured: Array<[id: string, name: string]>) {
    const keys = captured.map(([id, name]) => captureKey(id, name));
    const before = (await verdictFor(build(false))).verdict;
    expect(before.status, JSON.stringify(before)).toBe("drift");
    expect(driftKeys(before)).toEqual([...keys, `platform-route-missing|${PATTERN}`].sort());
    expect(transientKeys(before)).toEqual([]);
    const after = (await verdictFor(build(true))).verdict;
    if (keys.length === 0) {
      expect(after.status, JSON.stringify(after)).toBe("ok");
    } else {
      expect(after.status, JSON.stringify(after)).toBe("drift");
      expect(driftKeys(after)).toEqual([...keys].sort());
      expect(transientKeys(after)).toEqual([]);
    }
  }

  async function ensure(state: MockState) {
    const { api, inventory, bootstrap } = await start(state);
    const result = await ensurePlatformBindings({ target: TARGET, manifest: MANIFEST, read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES), api: bootstrap });
    return { api, result };
  }

  it("takes a DNS-only CNAME to a proxied record in another zone of the account as captured", async () => {
    const build = (route: boolean) =>
      account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, true)] }]);
    await expectStrict(build, [["dns-shop", `shop.${APEX}`]]);
    const { api, result } = await ensure(build(false));
    expect(result.status).toBe("refused");
    expect(result.steps.find((s) => s.kind === "route")!.detail).toMatch(/shop\.example\.com/);
    expect(api.writes()).toEqual([]);
    // The other zone was read as a whole list, by its own id, and only read.
    expect(api.requests.some((r) => r.method === "GET" && r.path === `/zones/${NET.id}/dns_records`)).toBe(true);
    const zoneList = api.requests.find((r) => r.path === "/zones");
    expect(zoneList?.query.get("account.id")).toBe(ACCOUNT);
  });

  it("does not take a DNS-only CNAME to a DNS-only A record in another zone of the account as captured", async () => {
    const build = (route: boolean) =>
      account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, false)] }]);
    await expectStrict(build, []);
    const { api, result } = await ensure(build(false));
    expect(result.status).toBe("complete");
    expect(result.steps.find((s) => s.kind === "route")).toMatchObject({ outcome: "created" });
    expect((await verdictFor(api.state)).verdict.status).toBe("ok");
  });

  it("follows a two-hop chain from this zone into another zone of the account", async () => {
    // shop -> hop (DNS-only, in zone) -> origin.example.net (proxied).
    await expectStrict(
      (route) =>
        account(
          route,
          [cname("dns-shop", `shop.${APEX}`, `hop.${APEX}`), cname("dns-hop", `hop.${APEX}`, `origin.${NET.name}`)],
          [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, true)] }],
        ),
      [
        ["dns-hop", `hop.${APEX}`],
        ["dns-shop", `shop.${APEX}`],
      ],
    );
  });

  it("follows a chain through two other zones of the account and stops at a DNS-only end", async () => {
    // shop -> edge.example.net (DNS-only CNAME) -> end.example.org (DNS-only A): not captured.
    await expectStrict(
      (route) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `edge.${NET.name}`)], [
          { zone: NET, records: [cname("net-edge", `edge.${NET.name}`, `end.${ORG.name}`)] },
          { zone: ORG, records: [aRecord("org-end", `end.${ORG.name}`, false)] },
        ]),
      [],
    );
    // The same chain ending at a proxied record two zones away: captured.
    await expectStrict(
      (route) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `edge.${NET.name}`)], [
          { zone: NET, records: [cname("net-edge", `edge.${NET.name}`, `end.${ORG.name}`)] },
          { zone: ORG, records: [aRecord("org-end", `end.${ORG.name}`, true)] },
        ]),
      [["dns-shop", `shop.${APEX}`]],
    );
  });

  it("matches the longest zone suffix in the account", async () => {
    // sub.example.net is its own zone; the record lives there, not in example.net.
    await expectStrict(
      (route) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `x.${SUBNET.name}`)], [
          { zone: NET, records: [] },
          { zone: SUBNET, records: [aRecord("sub-x", `x.${SUBNET.name}`, true)] },
        ]),
      [["dns-shop", `shop.${APEX}`]],
    );
  });

  it("fails closed on a cross-zone cycle and on a cross-zone target with no record", async () => {
    await expectStrict(
      (route) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `loop.${NET.name}`)], [{ zone: NET, records: [cname("net-loop", `loop.${NET.name}`, `shop.${APEX}`)] }]),
      [["dns-shop", `shop.${APEX}`]],
    );
    await expectStrict(
      (route) => account(route, [cname("dns-shop", `shop.${APEX}`, `gone.${NET.name}`)], [{ zone: NET, records: [] }]),
      [["dns-shop", `shop.${APEX}`]],
    );
  });

  it("fails closed past the depth limit across zones", async () => {
    // 20 hops alternating between the zones, ending at a DNS-only A: too deep to show.
    const platform: MockDnsRecord[] = [cname("dns-shop", `shop.${APEX}`, `h1.${NET.name}`)];
    const net: MockDnsRecord[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const here = i % 2 === 1 ? NET.name : APEX;
      const next = i === 20 ? `end.${NET.name}` : `h${i + 1}.${i % 2 === 1 ? APEX : NET.name}`;
      (here === APEX ? platform : net).push(cname(`h${i}`, `h${i}.${here}`, next));
    }
    net.push(aRecord("net-end", `end.${NET.name}`, false));
    const verdict = (await verdictFor(account(true, platform, [{ zone: NET, records: net }]))).verdict;
    expect(verdict.status).toBe("drift");
    expect(driftKeys(verdict)).toContain(captureKey("dns-shop", `shop.${APEX}`));
  });

  it("does not take the staging _domainconnect CNAME to GoDaddy as captured", async () => {
    await expectStrict(
      (route) =>
        account(
          route,
          [cname("dns-domainconnect", `_domainconnect.${APEX}`, "_domainconnect.gd.domaincontrol.com")],
          [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, true)] }],
        ),
      [],
    );
  });

  it("does not follow a target into a zone the token sees in another account", async () => {
    await expectStrict(
      (route) =>
        account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [
          { zone: { ...NET, accountId: "ffffffffffffffffffffffffffffffff" }, records: [aRecord("net-origin", `origin.${NET.name}`, true)] },
        ]),
      [],
    );
  });

  describe("zone boundaries", () => {
    it("treats a trailing dot as the same name, in this zone and in another", async () => {
      // In zone, no record: fail closed, as before.
      await expectStrict((route) => account(route, [cname("dns-d", `dangling.${APEX}`, `gone.${APEX}.`)]), [["dns-d", `dangling.${APEX}`]]);
      // Another zone, proxied, written with a trailing dot and in capitals.
      await expectStrict(
        (route) => account(route, [cname("dns-shop", `shop.${APEX}`, "Origin.Example.NET.")], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, true)] }]),
        [["dns-shop", `shop.${APEX}`]],
      );
    });

    it("does not take a lookalike suffix for this zone", async () => {
      // app.notexample.com is not in example.com: no zone of the account, not captured
      // (and not a dangling in-zone target either).
      await expectStrict((route) => account(route, [cname("dns-shop", `shop.${APEX}`, `app.${NOTEX.name}`)]), []);
      // When notexample.com is a zone of the account, its records decide.
      await expectStrict(
        (route) => account(route, [cname("dns-shop", `shop.${APEX}`, `app.${NOTEX.name}`)], [{ zone: NOTEX, records: [aRecord("notex-app", `app.${NOTEX.name}`, true)] }]),
        [["dns-shop", `shop.${APEX}`]],
      );
    });
  });

  describe("fails closed when the other zones cannot be read", () => {
    const shopToNet = (route: boolean) =>
      account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, false)] }]);

    async function unavailable(state: MockState, fault: (api: MockApi) => void) {
      const { api, inventory } = await start(state);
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

    it("is unavailable when the account's zone list cannot be read, before and after the Route exists", async () => {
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
        expect(reason).toMatch(/Zone → Zone → Read and Zone → DNS → Read on all zones/);
      }
      // ensurePlatformBindings writes nothing on that read.
      const { api, inventory, bootstrap } = await start(shopToNet(false));
      api.faults.push({ method: "GET", path: /^\/zones$/, times: 99, status: 403 });
      await expect(
        ensurePlatformBindings({ target: TARGET, manifest: MANIFEST, read: () => readInventory(inventory, TARGET, MANIFEST, undefined, ALL_ZONES), api: bootstrap }),
      ).rejects.toThrow(/all zones/);
      expect(api.writes()).toEqual([]);
    });

    it("is unavailable when the other zone's DNS records cannot be read", async () => {
      const reason = await unavailable(shopToNet(true), (api) =>
        api.faults.push({ method: "GET", path: new RegExp(`^/zones/${NET.id}/dns_records$`), times: 99, status: 403 }),
      );
      expect(reason).toMatch(new RegExp(NET.id));
      expect(reason).toMatch(/Zone → DNS → Read on all zones/);
    });

    it("is unavailable when the zone list does not show this zone (a token narrowed to other zones)", async () => {
      const reason = await unavailable(shopToNet(true), (api) =>
        api.faults.push({
          method: "GET",
          path: /^\/zones$/,
          times: 99,
          status: 200,
          body: {
            success: true,
            errors: [],
            result: [{ id: NET.id, name: NET.name, account: { id: ACCOUNT } }],
            result_info: { page: 1, per_page: 20, count: 1, total_count: 1, total_pages: 1 },
          },
        }),
      );
      expect(reason).toMatch(/cannot see every zone/);
      expect(reason).toMatch(new RegExp(ZONE));
    });

    it("is unavailable when the zone list does not show a zone that holds one of the account's Custom Domains", async () => {
      const state = shopToNet(true);
      // A Custom Domain of another Worker in a zone the token cannot list.
      state.domains.push(domain(`shop.${ORG.name}`, { service: "other-worker", zone_id: ORG.id, zone_name: ORG.name }));
      const reason = await unavailable(state, () => {});
      expect(reason).toMatch(/cannot see every zone/);
      expect(reason).toMatch(new RegExp(ORG.id));
    });
  });

  it("reads no other zone when no DNS-only CNAME under the Route leaves this zone", async () => {
    const { api, verdict } = await verdictFor(clientZone());
    expect(verdict.status).toBe("ok");
    expect(api.requests.some((r) => r.path === "/zones")).toBe(false);
  });

  /**
   * Without MORPH_INVENTORY_TOKEN_ALL_ZONES=1 nothing says the zone list is
   * complete, so a chain that leaves the zone is never followed: the read is
   * unavailable, even for a target no zone of the account could hold.
   */
  describe("without the operator's all-zones statement", () => {
    async function readWithoutFlag(state: MockState) {
      const { api, inventory, bootstrap } = await start(state);
      const verdict = await reconcile({
        read: () => readInventory(inventory, TARGET, MANIFEST),
        compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: "strict" }),
        delayMs: 0,
        sleep: async () => {},
      });
      return { api, inventory, bootstrap, verdict };
    }

    const domainConnect = (route: boolean) =>
      account(route, [cname("dns-domainconnect", `_domainconnect.${APEX}`, "_domainconnect.gd.domaincontrol.com")]);
    const crossZoneProxied = (route: boolean) =>
      account(route, [cname("dns-shop", `shop.${APEX}`, `origin.${NET.name}`)], [{ zone: NET, records: [aRecord("net-origin", `origin.${NET.name}`, true)] }]);

    it.each([
      ["the staging _domainconnect shape", domainConnect],
      ["a cross-zone proxied target", crossZoneProxied],
    ])("is unavailable for %s, before and after the Route exists, and reads no zone list", async (_label, build) => {
      for (const route of [false, true]) {
        const { api, verdict } = await readWithoutFlag(build(route));
        expect(verdict.status, JSON.stringify(verdict)).toBe("unavailable");
        if (verdict.status === "unavailable") {
          expect(verdict.reason).toMatch(/MORPH_INVENTORY_TOKEN_ALL_ZONES is not 1/);
          expect(verdict.reason).toMatch(/Zone → Zone → Read and Zone → DNS → Read on all zones of the account, then set MORPH_INVENTORY_TOKEN_ALL_ZONES=1/);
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

    it("with the flag, the same shapes give the current results", async () => {
      await expectStrict(domainConnect, []);
      await expectStrict(crossZoneProxied, [["dns-shop", `shop.${APEX}`]]);
    });
  });
});
