// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CORE_SELF_RAW,
  FakeCloudflareAccount,
  FakeSiteBindingStore,
} from "@/lib/storefront/site-bindings/site-binding.test-support";

/**
 * Settings > Site resources through its own server functions: every one is
 * admin-only, adopt runs the deny lock, and nothing returns more than the
 * mapping (no credential, no self list).
 */

const middleware = vi.hoisted(() => ({ admin: { name: "commerce-admin" }, read: { name: "commerce-read" } }));
const state = vi.hoisted(() => ({ deps: null as unknown }));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: { data: unknown; context: { user: { id: string } } }) => unknown;
  function builder(validator: Validator = (data) => data, middlewares: unknown[] = []) {
    return {
      validator: (next: Validator) => builder(next, middlewares),
      middleware: (next: unknown[]) => builder(validator, next),
      handler: (handler: Handler) =>
        Object.assign(
          ({ data }: { data?: unknown } = {}) => handler({ data: validator(data), context: { user: { id: "admin-1" } } }),
          { middlewares },
        ),
    };
  }
  return { createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: middleware.admin,
  commerceReadMiddleware: middleware.read,
}));
vi.mock("@/lib/storefront/dal/storefront-domain.dal", () => ({
  storefrontDomainDal: { activeStorefront: async () => ({ id: "sf-1" }) },
}));
vi.mock("@/lib/storefront/site-bindings/site-binding.server", () => ({
  serverSiteBindingDeps: () => state.deps,
}));

const serverFns = await import("./storefront-site-bindings.serverFn");

let store: FakeSiteBindingStore;
let cloudflare: FakeCloudflareAccount;

beforeEach(() => {
  store = new FakeSiteBindingStore();
  cloudflare = new FakeCloudflareAccount();
  state.deps = {
    store,
    cloudflare,
    selfResources: CORE_SELF_RAW,
    now: () => "2026-12-17T00:00:00.000Z",
    newId: () => "row-1",
  };
});

describe("site resources server functions", () => {
  it("are all admin-only", () => {
    for (const fn of [serverFns.listSiteBindings, serverFns.adoptSiteBinding, serverFns.removeSiteBinding, serverFns.listAdoptableSiteResources]) {
      expect((fn as unknown as { middlewares: unknown[] }).middlewares).toEqual([middleware.admin]);
    }
  });

  it("adopts, lists and removes a mapping, keeping the resource", async () => {
    cloudflare.d1.push({ id: "d1-site", name: "shouzhuo-site-auth" });
    const adopted = await serverFns.adoptSiteBinding({ data: { bindingName: "AUTH_DB", type: "d1", identifier: "shouzhuo-site-auth" } });
    expect(adopted).toMatchObject({ success: true });
    const listed = await serverFns.listSiteBindings();
    expect(listed).toMatchObject({
      success: true,
      data: { bindings: [{ bindingName: "AUTH_DB", resourceId: "d1-site", createdByMorph: false }] },
    });
    expect(Object.keys((listed as { data: { bindings: object[] } }).data.bindings[0]!).sort()).toEqual(
      ["bindingName", "createdAt", "createdByMorph", "environment", "id", "resourceId", "resourceName", "type", "updatedAt"],
    );
    expect(await serverFns.removeSiteBinding({ data: { id: "row-1" } })).toMatchObject({ success: true });
    expect(cloudflare.d1).toHaveLength(1);
  });

  it("refuses adopting Morph's own database with the deny code", async () => {
    const result = await serverFns.adoptSiteBinding({ data: { bindingName: "AUTH_DB", type: "d1", identifier: "morph-d1-global" } });
    expect(result).toMatchObject({ success: false, error: "SITE_BINDING_DENIED" });
    expect(store.rows).toEqual([]);
  });

  it("rejects malformed input without throwing", async () => {
    expect(await serverFns.adoptSiteBinding({ data: { bindingName: "x y", type: "queues", identifier: "" } })).toMatchObject({ success: false });
  });

  it("lists adoptable resources without Morph's own or already-mapped ones", async () => {
    cloudflare.d1.push({ id: "a", name: "morph-d1-global" }, { id: "b", name: "shouzhuo-site-auth" }, { id: "c", name: "mapped" });
    store.rows.push({
      id: "r",
      storefrontId: "sf-1",
      environment: "publish",
      bindingName: "X",
      type: "d1",
      resourceId: "c",
      resourceName: "mapped",
      createdByMorph: false,
      createdBy: null,
      createdAt: "",
      updatedAt: "",
    });
    const result = await serverFns.listAdoptableSiteResources({ data: { type: "d1" } });
    expect(result).toMatchObject({ success: true, data: { resources: [{ id: "b", name: "shouzhuo-site-auth" }] } });
  });
});
