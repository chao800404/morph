// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createInventoryApi, readCloudflareList } from "./cloudflare-api";
import type { DeployTarget } from "./deploy-target";
import { compareInventory, readInventory, reconcile, type Verdict } from "./inventory";
import type { PlatformManifest } from "./platform-manifest";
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
  type MockState,
} from "./test-support/mock-cloudflare-api";

const TARGET: DeployTarget = {
  accountId: ACCOUNT,
  workerName: WORKER,
  environment: "production",
  d1Databases: { DATABASE: D1_ID },
  kvNamespaces: {},
  r2Buckets: {},
};
const MANIFEST: PlatformManifest = {
  zoneId: ZONE,
  customDomains: ["admin.example.com"],
  routes: [{ pattern: "*.preview.example.com/*" }],
  previewNamespace: "preview.example.com",
};

const apis: MockApi[] = [];
/** The generic reader on a paginated endpoint (the two Workers lists are not). */
const pagedList = (api: MockApi) =>
  readCloudflareList({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT }, "Paged list", `/accounts/${ACCOUNT}/workers/domains`, {
    paged: true,
  }) as Promise<Array<{ hostname: string }>>;
afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
});

/**
 * A healthy account: the platform domain and Route, and two storefronts'
 * domains. Since the preview Route also needs its wildcard DNS record (the
 * inventory reports a missing one, preview-namespace.test.ts), the healthy
 * zone has a proxied `*.preview.example.com`.
 */
function healthyState(): MockState {
  const admin = domain("admin.example.com");
  const shopA = domain("shop-a.example.com");
  const shopB = domain("shop-b.example.com");
  return baseState({
    domains: [admin, shopA, shopB, domain("other.example.com", { service: "someone-else" })],
    routes: {
      [ZONE]: [
        { id: "route-preview", pattern: "*.preview.example.com/*", script: WORKER },
        { id: "route-foreign", pattern: "blog.example.com/*", script: "blog-worker" },
      ],
    },
    dns: { [ZONE]: [{ id: "dns-preview", type: "AAAA", name: "*.preview.example.com", content: "100::", proxied: true }] },
    d1: {
      [D1_ID]: [
        row("shop-a.example.com", shopA.id),
        // A second storefront: Settings only shows the oldest, the inventory covers both.
        { ...row("shop-b.example.com", shopB.id), storefront_id: "00000000-0000-4000-8000-000000000003" },
        row("pending.example.com", null, "pending"),
      ],
    },
  });
}

async function verdictFor(
  state: MockState,
  options: { mode?: "strict" | "bootstrap"; mutate?: (api: MockApi) => void; maxReads?: number } = {},
): Promise<{ verdict: Verdict; api: MockApi }> {
  const api = await startMockCloudflareApi(state);
  apis.push(api);
  options.mutate?.(api);
  const client = createInventoryApi({ baseUrl: api.baseUrl, token: "inventory-token", accountId: ACCOUNT });
  const verdict = await reconcile({
    read: () => readInventory(client, TARGET, MANIFEST),
    compare: (snapshot) => compareInventory({ snapshot, target: TARGET, manifest: MANIFEST, mode: options.mode ?? "strict" }),
    delayMs: 0,
    maxReads: options.maxReads ?? 4,
    sleep: async () => {},
  });
  return { verdict, api };
}

const kinds = (verdict: Verdict) =>
  verdict.status === "drift" ? verdict.drift.map((d) => d.kind) : [];

describe("the binding inventory", () => {
  it("matches exact identities, and only reads", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const { verdict, api } = await verdictFor(state);
    expect(verdict.status).toBe("ok");
    expect(verdict.reads).toBe(1);
    expect(api.writes()).toEqual([]);
    for (const request of api.requests) expect(request.authorization).toBe("Bearer inventory-token");
    // The D1 query covers every undeleted storefront, joined to storefronts.
    const d1 = api.requests.find((r) => r.path.endsWith("/query"))!;
    expect(JSON.parse(d1.body).sql).toMatch(/JOIN storefronts s .* s\.deleted_at IS NULL/);
    // Custom Domains and Routes are read unfiltered.
    expect(api.requests.find((r) => r.path.endsWith("/workers/domains"))!.query.toString()).toBe("");
  });

  it("re-reads a pending row (a connect in progress) once, and reports it without failing", async () => {
    const { verdict } = await verdictFor(healthyState());
    expect(verdict.status).toBe("ok");
    expect(verdict.reads).toBe(2);
    if (verdict.status === "ok") {
      expect(verdict.diagnostics).toEqual([
        expect.stringMatching(/^pending storefront domain pending\.example\.com/),
        expect.stringMatching(/^1 pending row\(s\) unchanged across 2 paired read\(s\)/),
      ]);
    }
  });

  it("reads again when a new pending row appears on the second read", async () => {
    const state = healthyState();
    const { verdict } = await verdictFor(state, {
      mutate: (api) => {
        let reads = 0;
        api.beforeAnswer.push((request, s) => {
          if (request.path.endsWith("/query") && ++reads === 2) s.d1[D1_ID]!.push(row("second.example.com", null, "pending"));
        });
      },
    });
    expect(verdict.status).toBe("ok");
    expect(verdict.reads).toBe(3);
  });

  it("is transient when a pending row first appears on the last allowed read", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const { verdict } = await verdictFor(state, {
      maxReads: 2,
      mutate: (api) => {
        let reads = 0;
        api.beforeAnswer.push((request, s) => {
          // Read 1 finds drift (shop-b unbound); read 2 rebinds it and a connect starts.
          if (request.path.endsWith("/query") && ++reads === 2) s.d1[D1_ID]!.push(row("late.example.com", null, "pending"));
        });
        const shopB = api.state.domains.find((d) => d.hostname === "shop-b.example.com")!;
        api.state.domains = api.state.domains.filter((d) => d !== shopB);
        let domainReads = 0;
        api.beforeAnswer.push((request, s) => {
          if (request.path.endsWith("/workers/domains") && ++domainReads === 2) s.domains.push(shopB);
        });
      },
    });
    expect(verdict.status).toBe("transient");
  });

  it("is unavailable when a page carries more entries than its per_page", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          const result = page === 1 ? state.domains.slice(0, 1) : state.domains.slice(1);
          return {
            status: 200,
            body: { success: true, errors: [], result, result_info: { page, per_page: 1, total_pages: 2, count: result.length, total_count: state.domains.length } },
          };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/more than per_page/);
  });

  it("is unavailable when the first page carries more entries than its per_page", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? {
                status: 200,
                body: { success: true, errors: [], result: state.domains, result_info: { page: 1, per_page: 1, total_pages: 1, count: state.domains.length, total_count: state.domains.length } },
              }
            : undefined,
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/page 1 carries .* more than per_page 1/);
  });

  it("is unavailable when a page's count disagrees with its entries", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/zones/${ZONE}/workers/routes`
            ? { status: 200, body: { success: true, errors: [], result: state.routes[ZONE], result_info: { count: 99 } } }
            : undefined,
      ],
    });
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    await expect(client.listZoneRoutes(ZONE)).rejects.toThrow(/says 99 entries|only part of the list/);
  });

  it("compares a pending row that activates between the paired reads", async () => {
    const state = healthyState();
    const { verdict } = await verdictFor(state, {
      mutate: (api) => {
        let reads = 0;
        api.beforeAnswer.push((request, s) => {
          if (request.path.endsWith("/query") && ++reads === 2) {
            // Activated in D1 with an id, but the attach left no binding: drift.
            s.d1[D1_ID] = s.d1[D1_ID]!.map((r) => (r.status === "pending" ? { ...r, status: "active", cloudflare_domain_id: "lost" } : r));
          }
        });
      },
    });
    expect(verdict.status).toBe("drift");
    expect(kinds(verdict)).toEqual(["storefront-domain-missing"]);
  });

  it("reports a storefront domain inside the preview namespace", async () => {
    // A preview host's label (pv-…): since only pv-/bp-/SDK labels are
    // preview hosts, the former `t1.preview.example.com` is an ordinary
    // storefront host now (platform-hostnames.ts, isPreviewHostname).
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const hidden = domain("pv-t1.preview.example.com");
    state.domains.push(hidden);
    state.d1[D1_ID]!.push(row("pv-t1.preview.example.com", hidden.id));
    const { verdict } = await verdictFor(state);
    expect(kinds(verdict)).toEqual(["storefront-domain-in-preview-namespace"]);
  });

  it("reports a storefront domain that is active in D1 and not bound as drift, after a paired re-read", async () => {
    const state = healthyState();
    state.domains = state.domains.filter((d) => d.hostname !== "shop-b.example.com");
    const { verdict } = await verdictFor(state);
    expect(verdict.status).toBe("drift");
    expect(verdict.reads).toBe(2);
    expect(kinds(verdict)).toEqual(["storefront-domain-missing"]);
  });

  it("reports a binding whose id differs from its D1 row, and one bound to another Worker", async () => {
    const state = healthyState();
    state.domains = state.domains.map((d) =>
      d.hostname === "shop-a.example.com" ? { ...d, id: "re-created-by-hand" } : d.hostname === "shop-b.example.com" ? { ...d, service: "morph" } : d,
    );
    const { verdict } = await verdictFor(state);
    expect(kinds(verdict).sort()).toEqual(["storefront-domain-id-mismatch", "storefront-domain-wrong-owner"]);
  });

  it("reports platform bindings that are missing, foreign, or unknown to the config", async () => {
    const state = healthyState();
    state.domains = [
      ...state.domains.filter((d) => d.hostname !== "admin.example.com"),
      domain("admin.example.com", { service: "morph" }),
      domain("leftover.example.com"),
    ];
    state.routes[ZONE] = [{ id: "route-x", pattern: "*.old-preview.example.com/*", script: WORKER }];
    const { verdict } = await verdictFor(state);
    expect(kinds(verdict).sort()).toEqual([
      "platform-domain-wrong-owner",
      "platform-route-missing",
      "unknown-domain",
      "unknown-route",
    ]);
  });

  it("tolerates missing platform bindings in bootstrap mode, and nothing else", async () => {
    const state = healthyState();
    state.domains = state.domains.filter((d) => d.hostname !== "admin.example.com" && d.hostname !== "shop-a.example.com");
    state.routes[ZONE] = [];
    const { verdict } = await verdictFor(state, { mode: "bootstrap" });
    expect(kinds(verdict)).toEqual(["storefront-domain-missing"]);
    if (verdict.status === "drift") {
      expect(verdict.tolerated.map((d) => d.kind).sort()).toEqual(["platform-domain-missing", "platform-route-missing"]);
    }
  });

  it("reports a connect that completes between reads as ok, not drift", async () => {
    const state = healthyState();
    const late = domain("late.example.com");
    // Read 1: D1 already active, API not yet bound (the connect's attach in flight).
    state.d1[D1_ID]!.push(row("late.example.com", late.id));
    const { verdict } = await verdictFor(state, {
      mutate: (api) => {
        let reads = 0;
        api.beforeAnswer.push((request, s) => {
          if (request.path.endsWith("/workers/domains") && request.method === "GET" && ++reads === 2) s.domains.push(late);
        });
      },
    });
    expect(verdict.status).toBe("ok");
    expect(verdict.reads).toBe(2);
  });

  it("reports a binding still moving after the bounded reads as transient", async () => {
    const state = healthyState();
    let flip = 0;
    const { verdict } = await verdictFor(state, {
      maxReads: 3,
      mutate: (api) => {
        api.beforeAnswer.push((request, s) => {
          if (request.path.endsWith("/workers/domains") && request.method === "GET") {
            flip += 1;
            const hostname = flip % 2 === 1 ? "a-moving.example.com" : "b-moving.example.com";
            s.domains = [...s.domains.filter((d) => !d.hostname.endsWith("-moving.example.com")), domain(hostname)];
          }
        });
      },
    });
    expect(verdict.status).toBe("transient");
    expect(verdict.reads).toBe(3);
  });

  it.each([
    ["a 500 from the Custom Domains list", { method: "GET", path: `/accounts/${ACCOUNT}/workers/domains`, times: 9, status: 500 }],
    ["a 403 from D1", { method: "POST", path: `/accounts/${ACCOUNT}/d1/database/`, times: 9, status: 403 }],
    ["success:false with HTTP 200", { method: "GET", path: `/zones/${ZONE}/workers/routes`, times: 9, status: 200, body: { success: false, errors: [{ code: 10000, message: "x" }], result: null } }],
    ["an answer that is not JSON", { method: "GET", path: `/zones/${ZONE}`, times: 9, status: 200, body: "<html>" }],
  ])("is unavailable, never empty, on %s", async (_label, fault) => {
    const { verdict } = await verdictFor(healthyState(), { mutate: (api) => api.faults.push(fault) });
    expect(verdict.status).toBe("unavailable");
  });

  it("is unavailable when a list cannot be shown complete", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? { status: 200, body: { success: true, errors: [], result: state.domains, result_info: { total_count: state.domains.length + 1 } } }
            : undefined,
      ],
    });
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    await expect(client.listWorkerDomains()).rejects.toThrow(/incomplete list|repeats entries|only part of the list/);
  });

  it("follows every page a paged answer announces", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          const slice = state.domains.slice((page - 1) * 2, page * 2);
          return {
            status: 200,
            body: { success: true, errors: [], result: slice, result_info: { page, per_page: 2, total_pages: 2, total_count: state.domains.length } },
          };
        },
      ],
    });
    apis.push(api);
    expect((await pagedList(api)).map((d) => d.hostname)).toEqual(state.domains.map((d) => d.hostname));
  });

  it("compares the post-deploy read with the pre-deploy read by identity, not by count", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    // Same number of bindings, but the platform domain was re-created with a new id.
    state.domains = state.domains.map((d) => (d.hostname === "admin.example.com" ? { ...d, id: "new-id" } : d));
    const after = await readInventory(client, TARGET, MANIFEST);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toEqual(["platform-domain-changed"]);
  });

  it("reports a storefront row whose id and binding both changed during the deploy", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    // Each read alone is consistent (D1 and the API agree); only the pair shows the change.
    state.domains = state.domains.map((d) => (d.hostname === "shop-a.example.com" ? { ...d, id: "rebound" } : d));
    state.d1[D1_ID] = state.d1[D1_ID]!.map((r) => (r.hostname === "shop-a.example.com" ? { ...r, cloudflare_domain_id: "rebound" } : r));
    const after = await readInventory(client, TARGET, MANIFEST);
    expect(compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict" }).discrepancies).toEqual([]);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toEqual(["storefront-domain-changed"]);
  });

  it("is unavailable when the pages of a list contradict each other", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          // Page 1 says 3 entries over 2 pages; page 2 says 2 entries. Two arrive.
          return {
            status: 200,
            body: {
              success: true,
              errors: [],
              result: state.domains.slice(page - 1, page),
              result_info: { page, per_page: 1, total_pages: 2, total_count: page === 1 ? 3 : 2 },
            },
          };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/describes another list/);
  });
});

describe("round 5: completeness without totals, and the post-check by identity", () => {
  const pagedWithoutTotals = (pages: (state: MockState) => Array<unknown[]>) =>
    (state: MockState) => (request: import("./test-support/mock-cloudflare-api").RecordedRequest) => {
      if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
      const page = Number(request.query.get("page") ?? "1");
      const all = pages(state);
      const result = all[page - 1] ?? [];
      return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 2, count: result.length } } };
    };

  it("does not accept a paged list without totals, even when its pages end on a short one", async () => {
    // Earlier rounds read on until a short page; a list that never states its
    // total cannot show what it left out, so it is unavailable at page 1.
    const state = healthyState();
    const handler = pagedWithoutTotals((s) => [s.domains.slice(0, 2), s.domains.slice(2, 4), s.domains.slice(4)]);
    const api = await startMockCloudflareApi(state, { handlers: [handler(state)] });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/states no total_count/);
    expect(api.requests.filter((r) => r.path.endsWith("/workers/domains")).length).toBe(1);
  });

  it("is unavailable when an endpoint repeats a page instead of advancing", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          const result = state.domains.slice(0, 2);
          return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 2, count: 2, total_count: 6 } } };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/repeats id/);
  });

  it("catches a storefront binding that vanished during the deploy together with its D1 row", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    // The deploy removed shop-a; Settings then got a 404 and soft-deleted the row.
    state.domains = state.domains.filter((d) => d.hostname !== "shop-a.example.com");
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.hostname !== "shop-a.example.com");
    const after = await readInventory(client, TARGET, MANIFEST);
    expect(compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict" }).discrepancies).toEqual([]);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toEqual(["binding-removed"]);
  });

  it("reports a binding added during the deploy", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    const added = domain("new.example.com");
    state.domains.push(added);
    state.d1[D1_ID]!.push(row("new.example.com", added.id));
    const after = await readInventory(client, TARGET, MANIFEST);
    const result = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(result.discrepancies).toEqual([]);
    expect(result.diagnostics.some((line) => line.startsWith("added during the deploy: new.example.com"))).toBe(true);
  });
});

describe("round 6: the Workers lists are unpaginated; paging rules elsewhere; owner identity", () => {
  it("reads an unpaginated list (no result_info) of any size in one request", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains` || request.path === `/zones/${ZONE}/workers/routes`
            ? { status: 200, body: { success: true, errors: [], messages: [], result: request.path.includes("routes") ? state.routes[ZONE] : state.domains } }
            : undefined,
      ],
    });
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    expect((await client.listWorkerDomains()).length).toBe(state.domains.length);
    expect((await client.listZoneRoutes(ZONE)).length).toBe(state.routes[ZONE]!.length);
    const lists = api.requests.filter((r) => r.path.endsWith("/workers/domains") || r.path.endsWith("/workers/routes"));
    expect(lists.map((r) => r.query.toString())).toEqual(["", ""]);
  });

  it("is unavailable when an unpaginated answer says it is only part of the list", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? { status: 200, body: { success: true, errors: [], result: state.domains, result_info: { page: 1, total_pages: 2 } } }
            : undefined,
      ],
    });
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    await expect(client.listWorkerDomains()).rejects.toThrow(/unpaginated/);
  });

  it("reads every stated page; an early empty page is unavailable", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          const result = page === 1 ? state.domains.slice(0, 2) : [];
          return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 2, total_pages: 3, total_count: 6 } } };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/empty before/);
  });

  it.each([
    ["no total_count", { page: 1, per_page: 20, total_pages: 1 }, /states no total_count/],
    ["a negative total_count", { page: 1, per_page: 20, total_pages: 1, total_count: -1 }, /states no total_count/],
    ["a negative total_pages", { page: 1, per_page: 20, total_pages: -1, total_count: 4 }, /total_pages -1/],
    ["a fractional total_pages", { page: 1, per_page: 20, total_pages: 0.5, total_count: 4 }, /total_pages 0\.5/],
    ["total_pages 0 with entries", { page: 1, per_page: 20, total_pages: 0, total_count: 4 }, /total_pages 0/],
  ])("paged: a list with %s is unavailable", async (_label, info, message) => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? { status: 200, body: { success: true, errors: [], result: state.domains.slice(0, 4), result_info: info } }
            : undefined,
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(message);
  });

  it.each([
    ["a cursor", { cursor: "eyJuZXh0Ijoy" }, /signals more data \(cursor/],
    ["cursors", { cursors: { after: "abc" } }, /signals more data \(cursors/],
    ["a next_cursor", { next_cursor: "abc" }, /signals more data \(next_cursor/],
    ["a next link", { next: "/zones?page=2" }, /signals more data \(next /],
    ["has_more", { has_more: true }, /signals more data \(has_more true/],
    ["page 2 for a page-1 request", { page: 2 }, /answered page 2/],
    ["a page given as a string", { page: "1" }, /answered page "1"/],
    ["a count given as a string", { count: "4" }, /says "4" entries/],
    ["per_page 0", { per_page: 0 }, /states per_page 0/],
  ])("paged: a single, otherwise complete page with %s is unavailable", async (_label, extra, message) => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? {
                status: 200,
                body: {
                  success: true,
                  errors: [],
                  result: state.domains.slice(0, 4),
                  result_info: { page: 1, per_page: 20, count: 4, total_count: 4, total_pages: 1, ...extra },
                },
              }
            : undefined,
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(message);
  });

  it("paged: empty cursor fields beside complete offset totals are accepted", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? {
                status: 200,
                body: {
                  success: true,
                  errors: [],
                  result: state.domains.slice(0, 4),
                  result_info: { page: 1, per_page: 20, count: 4, total_count: 4, total_pages: 1, cursor: "", cursors: {}, has_more: false },
                },
              }
            : undefined,
      ],
    });
    apis.push(api);
    expect(await pagedList(api)).toHaveLength(4);
  });

  it("paged: an id repeated on a later page is unavailable, whatever else changed with it", async () => {
    const state = healthyState();
    const first = state.domains[0]!;
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          const result = page === 1 ? [first] : [{ ...first, modified_on: "later" }];
          return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 1, total_pages: 2, total_count: 2 } } };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(new RegExp(`repeats id ${first.id}`));
  });

  it("is unavailable when a later page repeats some entries of an earlier one", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) => {
          if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
          const page = Number(request.query.get("page") ?? "1");
          // A list that shifted while it was read: page 2 starts with page 1's last entry.
          const result = page === 1 ? state.domains.slice(0, 2) : state.domains.slice(1, 3);
          return { status: 200, body: { success: true, errors: [], result, result_info: { page, per_page: 2, total_pages: 2, total_count: 4 } } };
        },
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/repeats/);
  });

  it.each([
    ["soft-deleted", (s: MockState) => { s.d1[D1_ID] = s.d1[D1_ID]!.filter((r) => r.hostname !== "shop-a.example.com"); }],
    ["pending", (s: MockState) => { s.d1[D1_ID] = s.d1[D1_ID]!.map((r) => (r.hostname === "shop-a.example.com" ? { ...r, status: "pending" } : r)); }],
    ["failed", (s: MockState) => { s.d1[D1_ID] = s.d1[D1_ID]!.map((r) => (r.hostname === "shop-a.example.com" ? { ...r, status: "failed" } : r)); }],
  ])("catches a binding reassigned to another Worker during the deploy while its D1 row is %s", async (_label, mutateRow) => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    // Same id, moved in place to another Worker.
    state.domains = state.domains.map((d) => (d.hostname === "shop-a.example.com" ? { ...d, service: "other-worker" } : d));
    mutateRow(state);
    const after = await readInventory(client, TARGET, MANIFEST);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toContain("binding-reassigned");
  });

  it("catches a Route of this Worker reassigned to another script during the deploy", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    state.routes[ZONE]!.push({ id: "route-extra", pattern: "extra.example.com/*", script: WORKER });
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const before = await readInventory(client, TARGET, MANIFEST);
    state.routes[ZONE] = state.routes[ZONE]!.map((r) => (r.id === "route-extra" ? { ...r, script: "other" } : r));
    const after = await readInventory(client, TARGET, MANIFEST);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toContain("binding-reassigned");
  });
});

describe("round 7: enabled state, and strict paging edges", () => {
  it("reports a Custom Domain of this Worker that is disabled as drift", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    state.domains = state.domains.map((d) => (d.hostname === "shop-a.example.com" ? { ...d, enabled: false, previews_enabled: true } : d));
    const { verdict } = await verdictFor(state);
    expect(verdict.status).toBe("drift");
    expect(kinds(verdict)).toEqual(["custom-domain-disabled"]);
  });

  it("reports a Custom Domain that went disabled during the deploy, compared by identity", async () => {
    const state = healthyState();
    state.d1[D1_ID] = state.d1[D1_ID]!.filter((r) => r.status !== "pending");
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    state.domains = state.domains.map((d) => ({ ...d, enabled: true }));
    const before = await readInventory(client, TARGET, MANIFEST);
    state.domains = state.domains.map((d) => (d.hostname === "admin.example.com" ? { ...d, enabled: false } : d));
    const after = await readInventory(client, TARGET, MANIFEST);
    const { discrepancies } = compareInventory({ snapshot: after, target: TARGET, manifest: MANIFEST, mode: "strict", baseline: before });
    expect(discrepancies.map((d) => d.kind)).toContain("custom-domain-disabled");
  });

  const pagedHandler = (pages: (state: MockState) => Array<{ result: unknown[]; info: Record<string, unknown> }>, state: MockState) =>
    (request: import("./test-support/mock-cloudflare-api").RecordedRequest) => {
      if (request.path !== `/accounts/${ACCOUNT}/workers/domains`) return undefined;
      const page = Number(request.query.get("page") ?? "1");
      const answer = pages(state)[page - 1] ?? { result: [], info: { page } };
      return { status: 200, body: { success: true, errors: [], result: answer.result, result_info: answer.info } };
    };

  it("paged: an empty final page before the stated totals are reached is unavailable", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        pagedHandler((s) => [
          { result: s.domains.slice(0, 2), info: { page: 1, per_page: 2, total_pages: 3, total_count: 6 } },
          { result: s.domains.slice(2, 4), info: { page: 2, per_page: 2, total_pages: 3, total_count: 6 } },
          { result: [], info: { page: 3, per_page: 2, total_pages: 3, total_count: 6 } },
        ], state),
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/empty/);
  });

  it("paged: a short page before the last stated page is unavailable", async () => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        pagedHandler((s) => [
          { result: s.domains.slice(0, 1), info: { page: 1, per_page: 2, total_pages: 2, total_count: 3 } },
          { result: s.domains.slice(1, 3), info: { page: 2, per_page: 2, total_pages: 2, total_count: 3 } },
        ], state),
      ],
    });
    apis.push(api);
    await expect(pagedList(api)).rejects.toThrow(/short/);
  });

  it.each([
    ["a cursor", { cursor: "abc" }],
    ["cursors", { cursors: { after: "abc" } }],
    ["a later page", { page: 2 }],
    ["a full page with no total", { page: 1, per_page: 4, count: 4 }],
  ])("unpaged: a result_info with %s suggests more data and is unavailable", async (_label, info) => {
    const state = healthyState();
    const api = await startMockCloudflareApi(state, {
      handlers: [
        (request) =>
          request.path === `/accounts/${ACCOUNT}/workers/domains`
            ? { status: 200, body: { success: true, errors: [], result: state.domains, result_info: info } }
            : undefined,
      ],
    });
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    await expect(client.listWorkerDomains()).rejects.toThrow(/only part of the list|more data/);
  });
});

describe("the account's zone list", () => {
  it("reads one page of up to 50, filtered to the account, and refuses an entry of another account", async () => {
    const state = healthyState();
    state.zones.push(
      { id: "a0000000000000000000000000000001", name: "Example.NET" },
      { id: "a0000000000000000000000000000002", name: "example.org" },
      { id: "a0000000000000000000000000000003", name: "elsewhere.example", accountId: "ffffffffffffffffffffffffffffffff" },
    );
    const api = await startMockCloudflareApi(state);
    apis.push(api);
    const client = createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT });
    const zones = await client.listAccountZones();
    expect(zones.map((z) => z.name).sort()).toEqual(["example.com", "example.net", "example.org"]);
    const reads = api.requests.filter((r) => r.path === "/zones");
    expect(reads).toHaveLength(1);
    expect(reads[0]!.query.get("account.id")).toBe(ACCOUNT);
    expect(reads[0]!.query.get("per_page")).toBe("50");
    expect(api.writes()).toEqual([]);

    // Split over pages, the list is refused at page 1.
    state.forcePerPage = { zones: 2 };
    await expect(client.listAccountZones()).rejects.toThrow(/3 entries do not fit in one page/);
    expect(api.requests.filter((r) => r.path === "/zones" && r.query.get("page") !== null)).toEqual([]);
    state.forcePerPage = undefined;

    // A list that ignored the filter proves nothing about this account.
    api.faults.push({
      method: "GET",
      path: /^\/zones$/,
      times: 1,
      status: 200,
      body: {
        success: true,
        errors: [],
        result: [{ id: "a0000000000000000000000000000003", name: "elsewhere.example", account: { id: "ffffffffffffffffffffffffffffffff" } }],
        result_info: { page: 1, per_page: 20, count: 1, total_count: 1, total_pages: 1 },
      },
    });
    await expect(client.listAccountZones()).rejects.toThrow(/of account ffffffffffffffffffffffffffffffff/);
  });
});
