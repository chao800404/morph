// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLLECTION_DECLARATION_CHANGED,
  COLLECTION_FIELD_UNPROVEN,
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_SCHEMA_GENERATION_MISMATCH,
  COLLECTION_SOURCE_GENERATION_MISMATCH,
  COLLECTION_SOURCE_STALE,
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
  restoreItem: vi.fn(),
  purgeItem: vi.fn(),
  deleteRemovedCollection: vi.fn(),
  designEntry: vi.fn(),
  updateItemFields: vi.fn(),
  publishState: vi.fn(),
  warm: vi.fn(),
  readRouteCollectionEntry: vi.fn(),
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
vi.mock("./storefront-theme-preview-sync.server", () => ({
  scheduleWarmPreviewContent: spies.warm,
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: spies.activeStorefront },
}));
vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  storefrontThemeDal: {
    readRouteCollectionEntry: spies.readRouteCollectionEntry,
  },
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
const THEME = "55555555-5555-4555-8555-555555555555";
const DESIGN_ROUTE = {
  themeId: THEME,
  routePath: "/works/a",
  expectedSourceGeneration: 3,
} as const;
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
/** Design's own read of a page: the editor's, so administrator-only. */
const designReads = {
  readCollectionEntryForDesign: DESIGN_ROUTE,
  readCollectionPublishState: { themeId: THEME },
} as const;
const writes = {
  updateCollectionItemFields: {
    ...DESIGN_ROUTE,
    fields: { title: "A2" },
    expectedDraftVersion: 1,
  },
  createCollectionItem: { collection: "cases", slug: "a", data: {} },
  saveCollectionItem: {
    id: ITEM,
    slug: "a",
    data: {},
    expectedDraftVersion: 1,
  },
  unpublishCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
  deleteCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
  restoreCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
  purgeCollectionItem: { id: ITEM, expectedDraftVersion: 1 },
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
  spies.restoreItem.mockResolvedValue({
    id: ITEM,
    status: "draft",
    version: 1,
  });
  spies.purgeItem.mockResolvedValue({ id: ITEM });
  spies.deleteRemovedCollection.mockResolvedValue({ key: "cases" });
  spies.designEntry.mockResolvedValue({
    status: "read",
    sourceGeneration: 3,
    routeFile: "src/pages/works/[slug].astro",
    jsonFiles: [],
    codeOnly: [],
    entryNotice: null,
    entry: null,
  });
  spies.updateItemFields.mockResolvedValue({ id: ITEM, version: 2 });
  spies.publishState.mockResolvedValue({
    pending: true,
    fingerprint: "f1",
    draftFingerprint: "d1",
  });
  spies.warm.mockReset();
});

describe("authorization", () => {
  it("covers every exported server function", () => {
    expect(Object.keys(fns).sort()).toEqual(
      [
        ...Object.keys(reads),
        ...Object.keys(designReads),
        ...Object.keys(writes),
      ].sort(),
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

  it.each(Object.entries({ ...designReads, ...writes }))(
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
        spies.restoreItem,
        spies.purgeItem,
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
    ["restoreCollectionItem", { id: ITEM }],
    ["restoreCollectionItem", { id: ITEM, expectedDraftVersion: 1, slug: "" }],
    ["purgeCollectionItem", { id: "not-an-id", expectedDraftVersion: 1 }],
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

  it("lists the trash only when asked for it", async () => {
    await call(fns.listCollectionItems, { collection: "cases" });
    expect(spies.listItems.mock.calls[0]?.[1]).toMatchObject({
      trashed: false,
    });
    await call(fns.listCollectionItems, { collection: "cases", trashed: true });
    expect(spies.listItems.mock.calls[1]?.[1]).toMatchObject({ trashed: true });
  });

  it("restores as the session's user, with the slug only when one was chosen", async () => {
    await call(fns.restoreCollectionItem, {
      ...writes.restoreCollectionItem,
      createdBy: "someone-else",
    });
    expect(spies.restoreItem).toHaveBeenCalledWith("storefront-1", {
      id: ITEM,
      expectedDraftVersion: 1,
      createdBy: "session-user",
    });
    await call(fns.restoreCollectionItem, {
      ...writes.restoreCollectionItem,
      slug: "a-2",
    });
    expect(spies.restoreItem.mock.calls[1]?.[1]).toMatchObject({ slug: "a-2" });
    await call(fns.purgeCollectionItem, writes.purgeCollectionItem);
    expect(spies.purgeItem).toHaveBeenCalledWith("storefront-1", {
      id: ITEM,
      expectedDraftVersion: 1,
    });
  });

  it("answers a restore whose slug was taken with its own code, and a stale one as a conflict", async () => {
    spies.restoreItem.mockRejectedValue(
      new CollectionRefusal(COLLECTION_ITEM_RESTORE_SLUG_TAKEN, "taken", {
        slug: ["choose another"],
      }),
    );
    await expect(
      call(fns.restoreCollectionItem, writes.restoreCollectionItem),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
      errors: { slug: ["choose another"] },
    });
    for (const [fn, spy] of [
      [fns.restoreCollectionItem, spies.restoreItem],
      [fns.purgeCollectionItem, spies.purgeItem],
    ] as const) {
      spy.mockRejectedValue(
        new CollectionWriteError(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH, "x"),
      );
      await expect(
        call(fn, writes.restoreCollectionItem),
      ).resolves.toMatchObject({
        success: false,
        error: COLLECTION_ITEM_CONFLICT,
      });
    }
  });

  it("keeps any other failure generic", async () => {
    spies.saveItem.mockRejectedValue(new Error("D1 is down"));
    await expect(
      call(fns.saveCollectionItem, writes.saveCollectionItem),
    ).resolves.toMatchObject({ success: false, error: "UPDATE_FAILED" });
  });
});

describe("an admin write and the author's running Live Preview", () => {
  const adminWrites = [
    "createCollectionItem",
    "saveCollectionItem",
    "unpublishCollectionItem",
    "deleteCollectionItem",
    "restoreCollectionItem",
    "purgeCollectionItem",
  ] as const;

  it.each(adminWrites)(
    "%s asks for the preview's content to be warmed, for the session's user",
    async (name) => {
      const answer = await call(fns[name], writes[name]);
      expect(answer).toMatchObject({ success: true });
      expect(spies.warm).toHaveBeenCalledTimes(1);
      expect(spies.warm).toHaveBeenCalledWith({
        storefrontId: "storefront-1",
        userId: "session-user",
      });
    },
  );

  it.each(adminWrites)(
    "%s answers exactly as before when the warm fails",
    async (name) => {
      const before = await call(fns[name], writes[name]);
      spies.warm.mockImplementation(() => {
        throw new Error("preview is down");
      });
      await expect(call(fns[name], writes[name])).resolves.toEqual(before);
    },
  );

  it("is not asked for by a write that was refused, nor by a read", async () => {
    spies.saveItem.mockRejectedValue(
      new CollectionRefusal("COLLECTION_READ_ONLY", "唯讀"),
    );
    await call(fns.saveCollectionItem, writes.saveCollectionItem);
    await call(fns.listCollectionItems, reads.listCollectionItems);
    await call(fns.getCollectionItem, reads.getCollectionItem);
    await call(fns.readCollectionPublishState, { themeId: THEME });
    expect(spies.warm).not.toHaveBeenCalled();
  });

  it("is not asked for by Design's own write: the editor syncs its preview itself", async () => {
    await call(
      fns.updateCollectionItemFields,
      writes.updateCollectionItemFields,
    );
    expect(spies.warm).not.toHaveBeenCalled();
  });
});

describe("what the next site publish would change of the collections", () => {
  it("is read for the session's storefront and the Theme named", async () => {
    await expect(
      call(fns.readCollectionPublishState, { themeId: THEME }),
    ).resolves.toMatchObject({
      success: true,
      data: { pending: true, fingerprint: "f1", draftFingerprint: "d1" },
    });
    expect(spies.publishState).toHaveBeenCalledWith("storefront-1", THEME);
  });

  it("answers not found for a Theme the storefront does not have", async () => {
    spies.publishState.mockResolvedValue(null);
    await expect(
      call(fns.readCollectionPublishState, { themeId: THEME }),
    ).resolves.toMatchObject({ success: false, error: "NOT_FOUND" });
  });

  it("refuses an input that names no Theme before reading anything", async () => {
    await expect(
      call(fns.readCollectionPublishState, { themeId: "nope" }),
    ).resolves.toMatchObject({ success: false });
    expect(spies.publishState).not.toHaveBeenCalled();
  });
});

describe("the Design read and write of one entry", () => {
  it("reads the page through the Theme DAL, for the session's storefront", async () => {
    const answer = await call(fns.readCollectionEntryForDesign, DESIGN_ROUTE);
    expect(answer).toMatchObject({ success: true });
    expect(spies.designEntry).toHaveBeenCalledWith(
      "storefront-1",
      DESIGN_ROUTE,
      { readRoute: expect.any(Function) },
    );
    const { readRoute } = spies.designEntry.mock.calls[0]![2] as {
      readRoute: (input: unknown) => unknown;
    };
    readRoute({ storefrontId: "storefront-1", ...DESIGN_ROUTE });
    expect(spies.readRouteCollectionEntry).toHaveBeenCalledWith({
      storefrontId: "storefront-1",
      ...DESIGN_ROUTE,
    });
  });

  it.each([
    [{ status: "not-found" }, "NOT_FOUND"],
    [
      { status: "unsupported", reason: "not an Astro page" },
      "COLLECTION_ENTRY_UNAVAILABLE",
    ],
    [{ status: "stale", sourceGeneration: 4 }, COLLECTION_SOURCE_STALE],
    [
      { status: "unconfirmable", reason: "parser-busy", detail: "busy" },
      "COLLECTION_ENTRY_UNCONFIRMED",
    ],
  ])(
    "answers a reading that is not one as a failure: %j",
    async (reading, error) => {
      spies.designEntry.mockResolvedValue(reading);
      await expect(
        call(fns.readCollectionEntryForDesign, DESIGN_ROUTE),
      ).resolves.toMatchObject({ success: false, error });
    },
  );

  it("the write names the page, never a collection, an item or an actor", async () => {
    const answer = await call(fns.updateCollectionItemFields, {
      ...writes.updateCollectionItemFields,
      collection: "other",
      id: ITEM,
      slug: "b",
      createdBy: "someone-else",
    });
    expect(answer).toMatchObject({ success: true, data: { version: 2 } });
    expect(spies.updateItemFields).toHaveBeenCalledWith(
      "storefront-1",
      {
        ...DESIGN_ROUTE,
        fields: { title: "A2" },
        expectedDraftVersion: 1,
        createdBy: "session-user",
      },
      { readRoute: expect.any(Function) },
    );
  });

  it.each([
    ["no field", { fields: {} }],
    ["a draft version below 1", { expectedDraftVersion: 0 }],
    ["a generation below 1", { expectedSourceGeneration: 0 }],
    ["a Theme that is no id", { themeId: "theme" }],
    ["a route that is no path", { routePath: "works/a" }],
  ])("refuses %s before any read", async (_name, change) => {
    const answer = await call(fns.updateCollectionItemFields, {
      ...writes.updateCollectionItemFields,
      ...change,
    });
    expect(answer.success).toBe(false);
    expect(spies.activeStorefront).not.toHaveBeenCalled();
    expect(spies.updateItemFields).not.toHaveBeenCalled();
  });

  it("answers its refusals with their codes, and a stale draft as a conflict", async () => {
    spies.updateItemFields.mockRejectedValue(
      new CollectionRefusal(COLLECTION_FIELD_UNPROVEN, "Not proven", {
        summary: ["no"],
      }),
    );
    await expect(
      call(fns.updateCollectionItemFields, writes.updateCollectionItemFields),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_FIELD_UNPROVEN,
      errors: { summary: ["no"] },
    });
    spies.updateItemFields.mockRejectedValue(
      new CollectionWriteError(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH, "x"),
    );
    await expect(
      call(fns.updateCollectionItemFields, writes.updateCollectionItemFields),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_ITEM_CONFLICT,
    });
    // The Theme moved inside the batch: the page has to be read again.
    spies.updateItemFields.mockRejectedValue(
      new CollectionWriteError(COLLECTION_SOURCE_GENERATION_MISMATCH, "x"),
    );
    await expect(
      call(fns.updateCollectionItemFields, writes.updateCollectionItemFields),
    ).resolves.toMatchObject({
      success: false,
      error: COLLECTION_DECLARATION_CHANGED,
    });
  });
});
