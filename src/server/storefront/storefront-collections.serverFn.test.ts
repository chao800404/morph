// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLLECTION_DECLARATION_CHANGED,
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_SCHEMA_GENERATION_MISMATCH,
  COLLECTION_SOURCE_GENERATION_MISMATCH,
  CollectionWriteError,
} from "@/lib/storefront/collections/collection-write-errors";

/**
 * The content collection server functions: which authorization each one
 * declares, that the actor is the session's user, that input is refused
 * before any read, and how a refused write is answered. The DAL's own
 * guards are pinned on real D1 in
 * `storefront-collection-item.integration.test.ts`.
 *
 * `createServerFn` is replaced with a stand-in that runs the validator, the
 * declared middleware (the real role check, over a stubbed session), then
 * the handler.
 */

const spies = vi.hoisted(() => ({
  activeStorefront: vi.fn(),
  overview: vi.fn(),
  listItems: vi.fn(),
  getItem: vi.fn(),
  createItem: vi.fn(),
  saveItem: vi.fn(),
  unpublishItem: vi.fn(),
  deleteRemovedCollection: vi.fn(),
  role: { current: "admin" as string | null },
}));

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Validator = (data: unknown) => unknown;
  type Middleware = { allowed: readonly string[] };
  type Handler = (args: { data: unknown; context: object }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middleware: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middleware),
      middleware: (next: readonly Middleware[]) => builder(validator, next),
      handler: (handler: Handler) =>
        Object.assign(
          async ({ data }: { data: unknown }) => {
            const role = spies.role.current;
            if (middleware.length === 0) throw new Error("NO_MIDDLEWARE");
            if (!role) throw new Error("AUTH_REQUIRED");
            for (const entry of middleware) {
              if (!entry.allowed.includes(role)) throw new Error("FORBIDDEN");
            }
            return handler({
              data: validator(data),
              context: { user: { id: "session-user", role } },
            });
          },
          { middleware },
        ),
    };
  }
  return { ...actual, createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: { allowed: ["admin"] },
  commerceReadMiddleware: { allowed: ["admin", "user"] },
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: spies.activeStorefront },
}));
vi.mock(
  "@/lib/storefront/service/storefront-collection.service",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/lib/storefront/service/storefront-collection.service")
      >();
    return {
      CollectionRefusal: actual.CollectionRefusal,
      storefrontCollectionService: spies,
    };
  },
);

const fns = await import("./storefront-collections.serverFn");
const { CollectionRefusal } =
  await import("@/lib/storefront/service/storefront-collection.service");

const ITEM = "44444444-4444-4444-8444-444444444444";
type Result = {
  success: boolean;
  error?: string;
  message: string;
  errors?: Record<string, string[]>;
};
const call = (fn: unknown, data?: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const reads = {
  listContentCollections: undefined,
  listCollectionItems: { collection: "cases" },
  getCollectionItem: { id: ITEM },
} as const;
const writes = {
  createCollectionItem: { collection: "cases", slug: "a", data: {} },
  saveCollectionItem: {
    id: ITEM,
    slug: "a",
    data: {},
    expectedDraftVersion: 1,
  },
  unpublishCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
  deleteCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
  deleteRemovedContentCollection: {
    collection: "cases",
    confirmation: "cases",
  },
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  spies.role.current = "admin";
  spies.activeStorefront.mockResolvedValue({ id: "storefront-1" });
  spies.overview.mockResolvedValue({
    themeId: "theme-1",
    file: "valid",
    fileError: null,
    entries: [],
  });
  spies.listItems.mockResolvedValue({
    overview: { themeId: "theme-1" },
    entry: { key: "cases" },
    items: [],
    total: 0,
  });
  spies.getItem.mockResolvedValue(null);
  spies.createItem.mockResolvedValue({ id: ITEM, version: 1 });
  spies.saveItem.mockResolvedValue({ id: ITEM, version: 2 });
  spies.unpublishItem.mockResolvedValue({ id: ITEM, kind: "unpublished" });
  spies.deleteRemovedCollection.mockResolvedValue({ key: "cases" });
});

describe("authorization", () => {
  it("covers every exported server function", () => {
    expect(Object.keys(fns).sort()).toEqual(
      [...Object.keys(reads), ...Object.keys(writes)].sort(),
    );
  });

  it.each(Object.entries(reads))(
    "%s is a commerce read",
    async (name, input) => {
      const fn = (fns as Record<string, unknown>)[name];
      expect((fn as { middleware: unknown[] }).middleware).toEqual([
        { allowed: ["admin", "user"] },
      ]);
      spies.role.current = "user";
      await expect(call(fn, input)).resolves.toBeDefined();
      spies.role.current = null;
      await expect(call(fn, input)).rejects.toThrow("AUTH_REQUIRED");
      spies.role.current = "customer";
      await expect(call(fn, input)).rejects.toThrow("FORBIDDEN");
    },
  );

  it.each(Object.entries(writes))(
    "%s is administrator-only and touches nothing otherwise",
    async (name, input) => {
      const fn = (fns as Record<string, unknown>)[name];
      expect((fn as { middleware: unknown[] }).middleware).toEqual([
        { allowed: ["admin"] },
      ]);
      for (const role of ["user", null]) {
        spies.role.current = role;
        await expect(call(fn, input)).rejects.toThrow(
          role ? "FORBIDDEN" : "AUTH_REQUIRED",
        );
      }
      for (const spy of [
        spies.activeStorefront,
        spies.createItem,
        spies.saveItem,
        spies.unpublishItem,
        spies.deleteRemovedCollection,
      ]) {
        expect(spy).not.toHaveBeenCalled();
      }
      spies.role.current = "admin";
      await expect(call(fn, input)).resolves.toMatchObject({ success: true });
    },
  );

  it("takes the actor from the session, never from the input", async () => {
    await call(fns.createCollectionItem, {
      ...writes.createCollectionItem,
      createdBy: "someone-else",
    });
    expect(spies.createItem).toHaveBeenCalledWith(
      "storefront-1",
      expect.objectContaining({ createdBy: "session-user" }),
    );
    await call(fns.saveCollectionItem, writes.saveCollectionItem);
    expect(spies.saveItem.mock.calls[0]?.[1]).toMatchObject({
      createdBy: "session-user",
      expectedDraftVersion: 1,
      confirmSlugChange: false,
    });
  });
});

describe("input", () => {
  it.each([
    ["saveCollectionItem", { id: ITEM, slug: "a", data: {} }],
    ["unpublishCollectionItem", { id: ITEM }],
    ["deleteCollectionItem", { id: ITEM, expectedDraftVersion: 0 }],
    ["createCollectionItem", { collection: "bad key", slug: "a", data: {} }],
    ["listCollectionItems", { collection: "" }],
  ])(
    "%s refuses bad input as a failure, before any read",
    async (name, input) => {
      const result = await call((fns as Record<string, unknown>)[name], input);
      expect(result.success).toBe(false);
      expect(spies.activeStorefront).not.toHaveBeenCalled();
    },
  );
});

describe("answers", () => {
  it("answers an unknown collection as not found, not as an error page", async () => {
    spies.listItems.mockResolvedValue({
      overview: { themeId: "theme-1" },
      entry: null,
      items: [],
      total: 0,
    });
    await expect(
      call(fns.listCollectionItems, { collection: "gone" }),
    ).resolves.toMatchObject({ success: false, error: "COLLECTION_NOT_FOUND" });
  });

  it("answers a stale draft as a conflict", async () => {
    spies.saveItem.mockRejectedValue(
      new CollectionWriteError(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH, "x"),
    );
    await expect(
      call(fns.saveCollectionItem, writes.saveCollectionItem),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_ITEM_CONFLICT,
    });
  });

  it.each([
    COLLECTION_SCHEMA_GENERATION_MISMATCH,
    COLLECTION_SOURCE_GENERATION_MISMATCH,
  ] as const)("answers %s as a changed declaration", async (code) => {
    spies.saveItem.mockRejectedValue(new CollectionWriteError(code, "x"));
    await expect(
      call(fns.saveCollectionItem, writes.saveCollectionItem),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_DECLARATION_CHANGED,
    });
  });

  it("answers a slug the unique index refused as a field error", async () => {
    spies.createItem.mockRejectedValue(
      new CollectionWriteError(COLLECTION_ITEM_SLUG_TAKEN, "x"),
    );
    await expect(
      call(fns.createCollectionItem, writes.createCollectionItem),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_ITEM_SLUG_TAKEN,
      errors: { slug: [expect.any(String)] },
    });
  });

  it("answers a service refusal with its code and field errors", async () => {
    spies.saveItem.mockRejectedValue(
      new CollectionRefusal("INVALID_FIELD", "Bad value", { title: ["no"] }),
    );
    await expect(
      call(fns.saveCollectionItem, writes.saveCollectionItem),
    ).resolves.toMatchObject({
      success: false,
      error: "INVALID_FIELD",
      message: "Bad value",
      errors: { title: ["no"] },
    });
  });

  it("keeps any other failure generic", async () => {
    spies.saveItem.mockRejectedValue(new Error("D1 is down"));
    await expect(
      call(fns.saveCollectionItem, writes.saveCollectionItem),
    ).resolves.toMatchObject({ success: false, error: "UPDATE_FAILED" });
  });
});
