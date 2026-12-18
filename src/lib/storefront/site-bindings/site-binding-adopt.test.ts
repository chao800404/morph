import { beforeEach, describe, expect, it } from "vitest";
import { adoptSiteResource, type AdoptSiteResourceDeps, type AdoptSiteResourceInput } from "./site-binding-adopt";
import { STATIC_PRODUCTION_SELF_RESOURCES } from "./morph-self-resources";
import { CORE_SELF, CORE_SELF_RAW, FakeCloudflareAccount, FakeSiteBindingStore } from "./site-binding.test-support";

let store: FakeSiteBindingStore;
let cloudflare: FakeCloudflareAccount;

function deps(overrides: Partial<AdoptSiteResourceDeps> = {}): AdoptSiteResourceDeps {
  return {
    store,
    cloudflare,
    selfResources: CORE_SELF_RAW,
    now: () => "2026-12-17T00:00:00.000Z",
    newId: () => "row-1",
    ...overrides,
  };
}

function adopt(overrides: Partial<AdoptSiteResourceInput>): AdoptSiteResourceInput {
  return {
    storefrontId: "sf-1",
    environment: "publish",
    bindingName: "AUTH_DB",
    type: "d1",
    identifier: "shouzhuo-site-auth",
    actorId: "admin-1",
    ...overrides,
  };
}

beforeEach(() => {
  store = new FakeSiteBindingStore();
  cloudflare = new FakeCloudflareAccount();
});

describe("adoptSiteResource: deny list", () => {
  const listed: Array<["d1" | "r2" | "kv", string]> = [
    ...STATIC_PRODUCTION_SELF_RESOURCES.d1Names.map((name) => ["d1", name] as ["d1", string]),
    ...STATIC_PRODUCTION_SELF_RESOURCES.r2Names.map((name) => ["r2", name] as ["r2", string]),
    ...STATIC_PRODUCTION_SELF_RESOURCES.workerNames.map((name) => ["r2", name] as ["r2", string]),
    ["d1", CORE_SELF.d1Ids[0]!],
    ["d1", CORE_SELF.d1Names[0]!],
    ["kv", CORE_SELF.kvIds[0]!],
    ["r2", CORE_SELF.r2Names[0]!],
  ];

  it.each(listed)("refuses adopting %s %s without asking Cloudflare", async (type, identifier) => {
    cloudflare.d1.push({ id: identifier, name: identifier });
    cloudflare.r2.push({ name: identifier });
    cloudflare.kv.push({ id: identifier, title: identifier });
    const result = await adoptSiteResource(adopt({ type, identifier }), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    expect(cloudflare.calls).toEqual([]);
    expect(store.rows).toEqual([]);
  });

  it("refuses a resource typed by id whose live name is Morph's", async () => {
    const id = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    cloudflare.d1.push({ id, name: "morph-d1-global" });
    const result = await adoptSiteResource(adopt({ identifier: id }), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    expect(store.rows).toEqual([]);
  });

  it("refuses a KV whose live title is Core's", async () => {
    cloudflare.kv.push({ id: "kv-123", title: "morph-stg-d1" });
    const result = await adoptSiteResource(adopt({ type: "kv", identifier: "kv-123" }), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });

  it("refuses when the self list is missing", async () => {
    cloudflare.d1.push({ id: "x", name: "shouzhuo-site-auth" });
    const result = await adoptSiteResource(adopt({}), deps({ selfResources: undefined }));
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    expect(cloudflare.calls).toEqual([]);
  });

  it("refuses when the Cloudflare lookup fails", async () => {
    cloudflare.fail.findD1ByName = new Error("HTTP 500");
    const result = await adoptSiteResource(adopt({}), deps());
    expect(result).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
    expect(store.rows).toEqual([]);
  });
});

describe("adoptSiteResource", () => {
  it("maps an existing D1 by name, recorded as adopted by the admin", async () => {
    cloudflare.d1.push({ id: "d1-shouzhuo", name: "shouzhuo-site-auth" });
    const result = await adoptSiteResource(adopt({}), deps());
    expect(result).toEqual({ ok: true, resourceId: "d1-shouzhuo", resourceName: "shouzhuo-site-auth" });
    expect(store.rows).toMatchObject([
      { bindingName: "AUTH_DB", type: "d1", resourceId: "d1-shouzhuo", createdByMorph: false, createdBy: "admin-1" },
    ]);
  });

  it("maps an R2 bucket by name and a KV by id", async () => {
    cloudflare.r2.push({ name: "shouzhuo-site-assets" });
    cloudflare.kv.push({ id: "f27b3d13da664bde96e2a9b15e2dd0c5", title: "shouzhuo-usage" });
    expect(await adoptSiteResource(adopt({ bindingName: "UPLOADS", type: "r2", identifier: "shouzhuo-site-assets" }), deps())).toMatchObject({ ok: true });
    expect(
      await adoptSiteResource(adopt({ bindingName: "USAGE", type: "kv", identifier: "f27b3d13da664bde96e2a9b15e2dd0c5" }), deps({ newId: () => "row-2" })),
    ).toMatchObject({ ok: true, resourceName: "shouzhuo-usage" });
  });

  it("answers NOT_FOUND for a resource the account lacks", async () => {
    expect(await adoptSiteResource(adopt({}), deps())).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("refuses a binding already mapped, and a resource mapped to another binding", async () => {
    cloudflare.d1.push({ id: "d1-a", name: "site-a" });
    await adoptSiteResource(adopt({ identifier: "site-a" }), deps());
    expect(await adoptSiteResource(adopt({ identifier: "site-a" }), deps())).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(await adoptSiteResource(adopt({ bindingName: "OTHER", identifier: "site-a" }), deps())).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
  });

  it("refuses reserved and malformed binding names", async () => {
    expect(await adoptSiteResource(adopt({ bindingName: "MORPH_DB" }), deps())).toMatchObject({ code: "SITE_BINDING_INVALID" });
    expect(await adoptSiteResource(adopt({ bindingName: "x y" }), deps())).toMatchObject({ code: "SITE_BINDING_INVALID" });
  });

  it("is unavailable without Cloudflare credentials", async () => {
    expect(await adoptSiteResource(adopt({}), deps({ cloudflare: null }))).toMatchObject({ code: "NOT_CONFIGURED" });
  });
});
