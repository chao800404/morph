import { beforeEach, describe, expect, it } from "vitest";
import {
  checkResolvedSiteBindingsAllowed,
  RATELIMIT_NAMESPACE_FIRST,
  resolveSiteBindings,
  type ResolveSiteBindingsInput,
  type SiteBindingResolverDeps,
} from "./site-binding-resolver";
import type { DeclaredSiteBinding } from "./site-binding-types";
import {
  CORE_SELF,
  CORE_SELF_RAW,
  FakeCloudflareAccount,
  FakeSiteBindingStore,
} from "./site-binding.test-support";
import { serializeMorphSelfResources } from "./morph-self-resources";
import type { SiteBindingRecord } from "./site-binding-store";

const STOREFRONT = "3f6c2a9e-1b7d-4c8e-9a0b-5d4e3f2a1b0c";
const SEGMENT = "3f6c2a9e1b7d";

/** 守拙's cloudflare.config.ts env, as admission reduces it (ids, bucket name, namespace dropped). */
const SHOUZHUO: DeclaredSiteBinding[] = [
  { name: "UPLOADS", type: "r2" },
  { name: "USAGE", type: "kv" },
  { name: "AUTH_DB", type: "d1", migrationsDir: "migrations" },
  { name: "EMAIL", type: "send_email", allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"], destinationAddress: null },
  { name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 },
];
/** What 守拙's config hard-codes, none of which may ever be bound. */
const THEME_IDS = ["shouzhuo-site-assets", "f27b3d13da664bde96e2a9b15e2dd0c5", "770e9aea-5b9d-4bc0-9641-5273cfe04ab8", "1001"];

let store: FakeSiteBindingStore;
let cloudflare: FakeCloudflareAccount;
let ids = 0;

function deps(overrides: Partial<SiteBindingResolverDeps> = {}): SiteBindingResolverDeps {
  return {
    store,
    cloudflare,
    selfResources: CORE_SELF_RAW,
    now: () => "2026-12-17T00:00:00.000Z",
    newId: () => `row-${++ids}`,
    ...overrides,
  };
}

function input(bindings: readonly DeclaredSiteBinding[], provision = true): ResolveSiteBindingsInput {
  return { storefrontId: STOREFRONT, environment: "publish", declaration: { bindings }, provision };
}

function row(overrides: Partial<SiteBindingRecord> & Pick<SiteBindingRecord, "bindingName" | "type" | "resourceId">): SiteBindingRecord {
  return {
    id: `seed-${overrides.bindingName}`,
    storefrontId: STOREFRONT,
    environment: "publish",
    resourceName: null,
    createdByMorph: true,
    createdBy: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  store = new FakeSiteBindingStore();
  cloudflare = new FakeCloudflareAccount();
  cloudflare.emailDomains.add("mail.showtrue.com.tw");
  ids = 0;
});

describe("resolveSiteBindings: 守拙", () => {
  it("provisions Morph-named resources and binds none of the Theme's own ids", async () => {
    const result = await resolveSiteBindings(input(SHOUZHUO), deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bindings.map((binding) => binding.name)).toEqual(["UPLOADS", "USAGE", "AUTH_DB", "EMAIL", "AI_RATE_LIMIT"]);
    expect(result.bindings).toEqual([
      { name: "UPLOADS", type: "r2", bucketName: `morph-site-${SEGMENT}-publish-uploads` },
      { name: "USAGE", type: "kv", namespaceId: expect.any(String) },
      { name: "AUTH_DB", type: "d1", databaseId: expect.any(String), databaseName: `morph-site-${SEGMENT}-publish-auth-db` },
      { name: "EMAIL", type: "send_email", allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"], destinationAddress: null },
      { name: "AI_RATE_LIMIT", type: "ratelimit", namespaceId: expect.any(String), limit: 30, period: 60 },
    ]);
    const text = JSON.stringify(result);
    for (const themeId of THEME_IDS) expect(text).not.toContain(`"${themeId}"`);
    expect(cloudflare.creates.sort()).toEqual([
      `createD1 morph-site-${SEGMENT}-publish-auth-db`,
      `createKv morph-site-${SEGMENT}-publish-usage`,
      `createR2 morph-site-${SEGMENT}-publish-uploads`,
    ]);
    // The table is the allow list: plan bindings equal its rows.
    expect(store.rows.map((r) => [r.bindingName, r.type, r.createdByMorph]).sort()).toEqual([
      ["AI_RATE_LIMIT", "ratelimit", true],
      ["AUTH_DB", "d1", true],
      ["UPLOADS", "r2", true],
      ["USAGE", "kv", true],
    ]);
    for (const binding of result.bindings) {
      if (binding.type === "d1") expect(store.rows.find((r) => r.bindingName === binding.name)?.resourceId).toBe(binding.databaseId);
      if (binding.type === "kv") expect(store.rows.find((r) => r.bindingName === binding.name)?.resourceId).toBe(binding.namespaceId);
    }
  });

  it("allocates a ratelimit namespace in Morph's range, never the Theme's 1001 nor Core's or another storefront's", async () => {
    // Core's list holds 900001 (CORE_SELF); another storefront holds 900002.
    store.rows.push(row({ storefrontId: "other-storefront-0000", bindingName: "LIMIT", type: "ratelimit", resourceId: "900002" }));
    const result = await resolveSiteBindings(input(SHOUZHUO), deps());
    if (!result.ok) throw new Error(result.message);
    const limit = result.bindings.find((binding) => binding.type === "ratelimit");
    expect(limit).toMatchObject({ namespaceId: "900003" });
    expect(CORE_SELF.ratelimitNamespaceIds).toContain(String(RATELIMIT_NAMESPACE_FIRST));
  });

  it("creates nothing on the second publish and binds the same resources", async () => {
    const first = await resolveSiteBindings(input(SHOUZHUO), deps());
    const createsAfterFirst = cloudflare.creates.length;
    const second = await resolveSiteBindings(input(SHOUZHUO), deps());
    expect(second).toEqual({ ...first, provisioned: [] });
    expect(cloudflare.creates.length).toBe(createsAfterFirst);
  });

  it("reuses a resource an earlier, interrupted publish created under the deterministic name", async () => {
    cloudflare.d1.push({ id: "d1-left-0000-4000-8000-000000000000", name: `morph-site-${SEGMENT}-publish-auth-db` });
    const result = await resolveSiteBindings(input([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: true, provisioned: [{ bindingName: "AUTH_DB", created: false }] });
    expect(cloudflare.creates).toEqual([]);
  });

  it("binds nothing and needs no self list when nothing is declared", async () => {
    const result = await resolveSiteBindings(input([]), deps({ selfResources: undefined }));
    expect(result).toEqual({ ok: true, bindings: [], provisioned: [] });
  });
});

describe("resolveSiteBindings: declaration rules", () => {
  it("refuses a sixth KV before creating anything", async () => {
    const six = Array.from({ length: 6 }, (_, index) => ({ name: `KV_${index}`, type: "kv" as const }));
    const result = await resolveSiteBindings(input(six), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_INVALID", bindingName: "KV_5" });
    expect(cloudflare.calls).toEqual([]);
    expect(store.rows).toEqual([]);
  });

  it("accepts five of a type", async () => {
    const five = Array.from({ length: 5 }, (_, index) => ({ name: `KV_${index}`, type: "kv" as const }));
    expect((await resolveSiteBindings(input(five), deps())).ok).toBe(true);
  });

  it.each([
    [{ name: "L", type: "ratelimit", limit: 30, period: 30 }, /period must be 10 or 60/],
    [{ name: "L", type: "ratelimit", limit: 0, period: 60 }, /positive integer/],
    [{ name: "L", type: "ratelimit", limit: 1.5, period: 10 }, /positive integer/],
    [{ name: "E", type: "send_email", allowedSenderAddresses: [], destinationAddress: null }, /unrestricted sender/],
    [{ name: "E", type: "send_email", allowedSenderAddresses: ["not-an-address"], destinationAddress: null }, /not an e-mail/],
    [{ name: "MORPH_DB", type: "d1", migrationsDir: null }, /reserved/],
    [{ name: "bad-name", type: "kv" }, /not a valid identifier/],
    [{ name: "Q", type: "queues" }, /type Morph does not bind/],
  ] as const)("refuses %j", async (binding, message) => {
    const result = await resolveSiteBindings(input([binding as unknown as DeclaredSiteBinding]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_INVALID" });
    if (!result.ok) expect(result.message).toMatch(message);
    expect(cloudflare.calls).toEqual([]);
  });

  it("refuses a binding declared twice", async () => {
    const result = await resolveSiteBindings(input([{ name: "A", type: "kv" }, { name: "A", type: "r2" }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_INVALID" });
  });

  it("refuses a binding whose declared type no longer matches its mapping", async () => {
    store.rows.push(row({ bindingName: "DATA", type: "kv", resourceId: "kv-existing", resourceName: `morph-site-${SEGMENT}-publish-data` }));
    const result = await resolveSiteBindings(input([{ name: "DATA", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_UNMAPPED", bindingName: "DATA" });
  });

  it("refuses an unmapped binding when only checking", async () => {
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }], false), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_UNMAPPED" });
    expect(cloudflare.creates).toEqual([]);
  });
});

describe("resolveSiteBindings: send_email", () => {
  const email = (addresses: string[], destination: string | null = null): DeclaredSiteBinding => ({
    name: "EMAIL",
    type: "send_email",
    allowedSenderAddresses: addresses,
    destinationAddress: destination,
  });

  it("passes when every sender domain is onboarded", async () => {
    const result = await resolveSiteBindings(input([email(["noreply@mail.showtrue.com.tw"])]), deps());
    expect(result.ok).toBe(true);
  });

  it("refuses a domain not onboarded, naming it and the dashboard step, and provisions nothing", async () => {
    const result = await resolveSiteBindings(
      input([{ name: "USAGE", type: "kv" }, email(["noreply@mail.showtrue.com.tw", "hi@other.example"])]),
      deps(),
    );
    expect(result).toMatchObject({ ok: false, code: "SITE_EMAIL_DOMAIN_NOT_ONBOARDED", bindingName: "EMAIL" });
    if (!result.ok) {
      expect(result.message).toContain("other.example");
      expect(result.message).toMatch(/Email Sending/);
    }
    expect(cloudflare.creates).toEqual([]);
  });

  it("checks the destination address's domain too", async () => {
    const result = await resolveSiteBindings(input([email(["noreply@mail.showtrue.com.tw"], "owner@elsewhere.example")]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_EMAIL_DOMAIN_NOT_ONBOARDED" });
  });

  it("refuses when the Cloudflare lookup fails (fail closed)", async () => {
    cloudflare.fail.emailSendingDomainState = new Error("HTTP 500");
    const result = await resolveSiteBindings(input([email(["noreply@mail.showtrue.com.tw"])]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_EMAIL_DOMAIN_NOT_ONBOARDED" });
  });

  it("refuses when this deployment has no Cloudflare client", async () => {
    const result = await resolveSiteBindings(input([email(["noreply@mail.showtrue.com.tw"])]), deps({ cloudflare: null }));
    expect(result).toMatchObject({ ok: false, code: "SITE_EMAIL_DOMAIN_NOT_ONBOARDED" });
  });
});

describe("resolveSiteBindings: deny list (fail closed)", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["unparseable", "{not json"],
    ["unknown format", JSON.stringify({ v: 2 })],
    ["empty lists", serializeMorphSelfResources({ ...CORE_SELF, d1Ids: [], workerNames: [] })],
  ])("refuses every deploy with bindings when MORPH_SELF_RESOURCES is %s", async (_label, raw) => {
    for (const binding of SHOUZHUO) {
      const result = await resolveSiteBindings(input([binding]), deps({ selfResources: raw }));
      expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    }
    expect(cloudflare.calls).toEqual([]);
    expect(store.rows).toEqual([]);
  });

  it("refuses a row edited in D1 to point at Core's D1 id", async () => {
    store.rows.push(row({ bindingName: "AUTH_DB", type: "d1", resourceId: CORE_SELF.d1Ids[0]!, resourceName: `morph-site-${SEGMENT}-publish-auth-db` }));
    const result = await resolveSiteBindings(input([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED", bindingName: "AUTH_DB" });
  });

  it.each([
    ["d1", "morph-d1-global"],
    ["d1", "cms"],
    ["d1", "cloudflare-cms-auth-db"],
    ["d1", "better-auth-cloudflare-d1"],
    ["r2", "morph-r2-global"],
    ["r2", "cloudflare-cms-auth-files"],
    ["r2", "cloudflare-cms-upload"],
    ["r2", "morph"],
    ["r2", "cloudflare-cms-auth"],
    ["r2", "morph-stg-m1"],
  ] as const)("refuses an existing %s row naming production resource %s", async (type, name) => {
    store.rows.push(row({ bindingName: "DATA", type, resourceId: type === "r2" ? name : "some-id", resourceName: name, createdByMorph: false }));
    cloudflare.d1.push({ id: "some-id", name });
    cloudflare.r2.push({ name });
    const declared: DeclaredSiteBinding = type === "d1" ? { name: "DATA", type, migrationsDir: null } : { name: "DATA", type };
    const result = await resolveSiteBindings(input([declared]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses a mapped D1 whose id now answers with another name", async () => {
    store.rows.push(row({ bindingName: "AUTH_DB", type: "d1", resourceId: "d1-x", resourceName: `morph-site-${SEGMENT}-publish-auth-db` }));
    cloudflare.d1.push({ id: "d1-x", name: "renamed-db" });
    const result = await resolveSiteBindings(input([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses a mapped KV whose live title is Core's resource name", async () => {
    store.rows.push(row({ bindingName: "USAGE", type: "kv", resourceId: "kv-x", resourceName: "kv-x-title", createdByMorph: false }));
    cloudflare.kv.push({ id: "kv-x", title: "morph-stg-r2" });
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses a Morph-created row whose name is not a Morph site name", async () => {
    store.rows.push(row({ bindingName: "USAGE", type: "kv", resourceId: "kv-y", resourceName: "shouzhuo-usage" }));
    cloudflare.kv.push({ id: "kv-y", title: "shouzhuo-usage" });
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses when Cloudflare cannot confirm a mapped resource", async () => {
    store.rows.push(row({ bindingName: "AUTH_DB", type: "d1", resourceId: "d1-x", resourceName: `morph-site-${SEGMENT}-publish-auth-db` }));
    cloudflare.fail.getD1 = new Error("HTTP 502");
    const result = await resolveSiteBindings(input([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses a ratelimit row edited to Core's namespace id", async () => {
    store.rows.push(row({ bindingName: "AI_RATE_LIMIT", type: "ratelimit", resourceId: "900001" }));
    const result = await resolveSiteBindings(input([{ name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses to provision a name that is on Core's list, creating nothing", async () => {
    const generated = `morph-site-${SEGMENT}-publish-uploads`;
    const self = serializeMorphSelfResources({ ...CORE_SELF, r2Names: [...CORE_SELF.r2Names, generated] });
    const result = await resolveSiteBindings(input([{ name: "UPLOADS", type: "r2" }]), deps({ selfResources: self }));
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    expect(cloudflare.creates).toEqual([]);
  });
});

describe("resolveSiteBindings: provisioning failures", () => {
  it("refuses SITE_BINDING_UNMAPPED and records nothing when a create fails", async () => {
    cloudflare.fail.createD1 = new Error("10000 Authentication error");
    const result = await resolveSiteBindings(input([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_UNMAPPED", bindingName: "AUTH_DB" });
    expect(store.rows).toEqual([]);
  });

  it("refuses when the existence lookup before a create fails", async () => {
    cloudflare.fail.findKvByTitle = new Error("unreadable answer");
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }]), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_UNMAPPED" });
    expect(cloudflare.creates).toEqual([]);
  });

  it("refuses when Cloudflare is not configured and something must be provisioned", async () => {
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }]), deps({ cloudflare: null }));
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_UNMAPPED" });
  });

  it("binds the winner's row when a concurrent publish maps the binding first", async () => {
    const winnerName = `morph-site-${SEGMENT}-publish-usage`;
    cloudflare.kv.push({ id: "kv-winner", title: winnerName });
    store.raceOnBinding = {
      name: "USAGE",
      winner: row({ bindingName: "USAGE", type: "kv", resourceId: "kv-winner", resourceName: winnerName }),
    };
    const result = await resolveSiteBindings(input([{ name: "USAGE", type: "kv" }]), deps());
    expect(result).toMatchObject({ ok: true, bindings: [{ name: "USAGE", type: "kv", namespaceId: "kv-winner" }] });
  });
});

describe("checkResolvedSiteBindingsAllowed (plan layer)", () => {
  it("refuses a resolved D1 bound to Core's database id", () => {
    expect(
      checkResolvedSiteBindingsAllowed(
        [{ name: "AUTH_DB", type: "d1", databaseId: CORE_SELF.d1Ids[0]!, databaseName: "innocent" }],
        CORE_SELF_RAW,
      ),
    ).toMatchObject({ code: "SITE_BINDING_DENIED" });
  });

  it("refuses production names from the static list even when the generated list omits them", () => {
    expect(
      checkResolvedSiteBindingsAllowed([{ name: "UPLOADS", type: "r2", bucketName: "morph-r2-global" }], CORE_SELF_RAW),
    ).toMatchObject({ code: "SITE_BINDING_DENIED" });
  });

  it("refuses everything but email when the self list is missing", () => {
    expect(checkResolvedSiteBindingsAllowed([{ name: "USAGE", type: "kv", namespaceId: "x" }], undefined)).toMatchObject({
      code: "SITE_BINDING_DENIED",
    });
    expect(
      checkResolvedSiteBindingsAllowed(
        [{ name: "EMAIL", type: "send_email", allowedSenderAddresses: ["a@b.example"], destinationAddress: null }],
        undefined,
      ),
    ).toBeNull();
  });

  it("allows Morph-provisioned site resources", () => {
    expect(
      checkResolvedSiteBindingsAllowed(
        [
          { name: "UPLOADS", type: "r2", bucketName: `morph-site-${SEGMENT}-publish-uploads` },
          { name: "AI_RATE_LIMIT", type: "ratelimit", namespaceId: "900002", limit: 30, period: 60 },
        ],
        CORE_SELF_RAW,
      ),
    ).toBeNull();
  });
});

it("keeps Astro Wrangler resources separate across storefronts and reuses each store on rollback", async () => {
  const { astroWranglerSiteBindings } = await import("../theme-framework/cloudflare-native-build");
  const declaration = astroWranglerSiteBindings([{
    path: "wrangler.json",
    content: JSON.stringify({
      compatibility_date: "2026-09-01",
      d1_databases: [{ binding: "DB", database_id: "customer-db" }],
      kv_namespaces: [{ binding: "CACHE", id: "customer-kv" }],
      r2_buckets: [{ binding: "OBJECTS", bucket_name: "customer-objects" }],
      secrets: { required: ["SITE_TOKEN"] },
    }),
  }])!;
  const resolve = (storefrontId: string, provision: boolean) =>
    resolveSiteBindings({ ...input(declaration.bindings, provision), storefrontId }, deps());
  const a = await resolve(STOREFRONT, true);
  const b = await resolve("87654321-abc0-4321-accd-000000000000", true);
  if (!a.ok || !b.ok) throw new Error("Expected local resources");
  expect(a.bindings).toHaveLength(3);
  expect(b.bindings).toHaveLength(3);
  expect(JSON.stringify([a, b])).not.toContain("customer-");
  for (const binding of a.bindings) expect(b.bindings).not.toContainEqual(binding);
  expect(await resolve(STOREFRONT, false)).toMatchObject({ ok: true, bindings: a.bindings });
  expect(cloudflare.creates).toHaveLength(6);
});
