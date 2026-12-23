// @vitest-environment node
/**
 * Which declaration the admin reads, and what a collection can do under it
 * (collections v1 design, B3 and B4), on the real D1 engine (Miniflare):
 * the workspace draft of `src/morph/collections.ts`, judged against the
 * declaration last accepted for the collection.
 */
import { randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import {
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_NOT_TRASHED,
  COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
  COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_READ_ONLY,
} from "../collections/collection-write-errors";
import { storefrontCollectionItemDal as dal } from "../dal/storefront-collection-item.dal";
import {
  CollectionRefusal,
  storefrontCollectionService as service,
} from "./storefront-collection.service";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-collection-service");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();
const first = <T>(sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .first<T>();

let storefrontId = "";
let themeId = "";

beforeEach(async () => {
  storefrontId = randomUUID();
  themeId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?4, ?4)`,
    storefrontId,
    `channel-${storefrontId}`,
    themeId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 1, ?3, ?3)`,
    themeId,
    storefrontId,
    NOW,
  );
});

/** Saves the workspace draft of the declaration, as a Code save would. */
async function declare(source: string | null) {
  await run(
    "DELETE FROM storefront_theme_files WHERE theme_id = ?1 AND path = ?2",
    themeId,
    COLLECTIONS_DECLARATION_PATH,
  );
  if (source !== null) {
    await run(
      `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      randomUUID(),
      storefrontId,
      themeId,
      COLLECTIONS_DECLARATION_PATH,
      source,
      NOW,
    );
  }
  await run(
    "UPDATE storefront_themes SET source_generation = source_generation + 1 WHERE id = ?1",
    themeId,
  );
}

const fields = (extra = "") => `
  title: { type: "text", label: "標題" },
  cover: { type: "image", label: "封面" },
  summary: { type: "textarea", label: "摘要" },
  ${extra}`;
const CASES = (extra = "") =>
  `cases: { label: "案例", path: "/works/[slug]", fields: {${fields(extra)}} },`;
const file = (...collections: string[]) =>
  `export const collections = {\n${collections.join("\n")}\n};\n`;

const create = (
  slug: string,
  data: Record<string, unknown> = { title: slug },
  publish = false,
) =>
  service.createItem(storefrontId, {
    collection: "cases",
    slug,
    data: data as never,
    publish,
    createdBy: "merchant",
  });

const states = async () =>
  Object.fromEntries(
    (await service.overview(storefrontId)).entries.map((entry) => [
      entry.key,
      entry.state.kind,
    ]),
  );

async function refusal(action: Promise<unknown>): Promise<CollectionRefusal> {
  try {
    await action;
  } catch (error) {
    if (error instanceof CollectionRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("the declaration the admin reads (B4)", () => {
  it("lists nothing for a Theme without the file, and for a storefront without a Theme", async () => {
    expect(await service.overview(storefrontId)).toMatchObject({
      file: "absent",
      entries: [],
      themeId,
    });
    await run(
      "UPDATE storefronts SET active_theme_id = NULL WHERE id = ?1",
      storefrontId,
    );
    expect(await service.overview(storefrontId)).toMatchObject({
      file: "absent",
      entries: [],
      themeId: null,
    });
  });

  it("reads the workspace draft: an unpublished field is there at once", async () => {
    await declare(file(CASES()));
    await create("a");
    await declare(file(CASES(`year: { type: "number", label: "年份" },`)));
    const overview = await service.overview(storefrontId);
    expect(overview.entries).toMatchObject([
      { key: "cases", label: "案例", state: { kind: "ready" }, stored: true },
    ]);
    expect(Object.keys(overview.entries[0]!.declaration!.fields)).toContain(
      "year",
    );
    // And it can be written, which accepts the new declaration.
    await create("b", { title: "b", year: 2026 });
    expect(
      await first(
        "SELECT schema_generation, accepted_source_generation FROM storefront_collections WHERE storefront_id = ?1",
        storefrontId,
      ),
    ).toEqual({ schema_generation: 2, accepted_source_generation: 3 });
  });

  it("isolates a collection declared wrongly; the others stay usable", async () => {
    await declare(
      file(
        CASES(),
        `news: { label: "News", fields: { body: { type: "richtext" } } },`,
      ),
    );
    expect(await states()).toEqual({ cases: "ready", news: "invalid" });
    await expect(create("a")).resolves.toMatchObject({ version: 1 });
    const refused = await refusal(
      service.createItem(storefrontId, {
        collection: "news",
        slug: "n",
        data: {},
        publish: false,
        createdBy: "merchant",
      }),
    );
    expect(refused.code).toBe(COLLECTION_READ_ONLY);
  });

  it("falls back to the collections the database knows when the file cannot be parsed", async () => {
    await declare(file(CASES()));
    const { id } = await create("a");
    await declare(`export const collections = {\n  cases: {\n`);
    const overview = await service.overview(storefrontId);
    expect(overview.file).toBe("invalid");
    expect(overview.fileError).toMatchObject({ line: expect.any(Number) });
    expect(overview.entries).toMatchObject([
      {
        key: "cases",
        label: "案例",
        state: { kind: "file-invalid" },
        stored: true,
      },
    ]);
    // Still readable, with the fields last accepted; not writable.
    const listed = await service.listItems(storefrontId, {
      collection: "cases",
      sortBy: "slug",
      sortOrder: "asc",
      page: 1,
      limit: 20,
    });
    expect(listed.items.map((item) => item.slug)).toEqual(["a"]);
    expect(Object.keys(listed.entry!.declaration!.fields)).toEqual([
      "title",
      "cover",
      "summary",
    ]);
    const refused = await refusal(
      service.saveItem(storefrontId, {
        id,
        slug: "a",
        data: { title: "x" },
        publish: false,
        expectedDraftVersion: 1,
        confirmSlugChange: false,
        createdBy: "merchant",
      }),
    );
    expect(refused.code).toBe(COLLECTION_READ_ONLY);
  });

  it("keeps a collection the Theme removed, read-only, and brings it back when declared again", async () => {
    await declare(file(CASES()));
    await create("a");
    await declare(file());
    expect(await states()).toEqual({ cases: "removed" });
    expect((await refusal(create("b"))).code).toBe(COLLECTION_READ_ONLY);
    await declare(file(CASES()));
    expect(await states()).toEqual({ cases: "ready" });
    await expect(create("b")).resolves.toMatchObject({ version: 1 });
  });

  it("deletes a removed collection only by its typed name", async () => {
    await declare(file(CASES()));
    await create("a");
    expect(
      (
        await refusal(
          service.deleteRemovedCollection(storefrontId, {
            collection: "cases",
            confirmation: "cases",
          }),
        )
      ).code,
    ).toBe(COLLECTION_READ_ONLY);
    await declare(file());
    expect(
      (
        await refusal(
          service.deleteRemovedCollection(storefrontId, {
            collection: "cases",
            confirmation: "case",
          }),
        )
      ).code,
    ).toBe("CONFIRMATION_MISMATCH");
    await expect(
      service.deleteRemovedCollection(storefrontId, {
        collection: "cases",
        confirmation: "cases",
      }),
    ).resolves.toEqual({ key: "cases" });
    expect(await states()).toEqual({});
  });

  it("refuses the delete when the Theme declares the collection again before the delete lands", async () => {
    await declare(file(CASES()));
    const { id } = await create("a");
    await declare(file());
    // Between the service judging "removed" and its batch, a Code save
    // brings the declaration back.
    const original = dal.softDeleteCollection.bind(dal);
    const raced = vi
      .spyOn(dal, "softDeleteCollection")
      .mockImplementationOnce(async (args) => {
        await declare(file(CASES()));
        return original(args);
      });
    try {
      const refused = await refusal(
        service.deleteRemovedCollection(storefrontId, {
          collection: "cases",
          confirmation: "cases",
        }),
      );
      expect(refused.code).toBe("COLLECTION_CHANGED");
    } finally {
      raced.mockRestore();
    }
    expect(await states()).toEqual({ cases: "ready" });
    expect((await service.getItem(storefrontId, id))?.item.slug).toBe("a");
  });

  it("deletes a removed collection of a storefront whose Theme was taken away, and refuses once a Theme is active again", async () => {
    await declare(file(CASES()));
    await create("a");
    await run(
      "UPDATE storefronts SET active_theme_id = NULL WHERE id = ?1",
      storefrontId,
    );
    expect(await states()).toEqual({ cases: "removed" });
    const original = dal.softDeleteCollection.bind(dal);
    const raced = vi
      .spyOn(dal, "softDeleteCollection")
      .mockImplementationOnce(async (args) => {
        await run(
          "UPDATE storefronts SET active_theme_id = ?2 WHERE id = ?1",
          storefrontId,
          themeId,
        );
        return original(args);
      });
    try {
      const refused = await refusal(
        service.deleteRemovedCollection(storefrontId, {
          collection: "cases",
          confirmation: "cases",
        }),
      );
      expect(refused.code).toBe("COLLECTION_CHANGED");
    } finally {
      raced.mockRestore();
    }
    expect(await states()).toEqual({ cases: "ready" });
    await run(
      "UPDATE storefronts SET active_theme_id = NULL WHERE id = ?1",
      storefrontId,
    );
    await expect(
      service.deleteRemovedCollection(storefrontId, {
        collection: "cases",
        confirmation: "cases",
      }),
    ).resolves.toEqual({ key: "cases" });
  });
});

describe("a declaration change against the accepted one (B3)", () => {
  it("makes the collection read-only when a field in use is removed, and names it", async () => {
    await declare(file(CASES()));
    await create("a", { title: "A", summary: "S" });
    await declare(
      file(
        `cases: { label: "案例", fields: { title: { type: "text" }, cover: { type: "image" } } },`,
      ),
    );
    const overview = await service.overview(storefrontId);
    expect(overview.entries[0]).toMatchObject({
      state: { kind: "breaking" },
      // Drawn with the fields last accepted, so nothing stored is hidden.
      declaration: { fields: { summary: { type: "textarea" } } },
    });
    const state = overview.entries[0]!.state;
    expect(state.kind === "breaking" ? state.problems.join(" ") : "").toContain(
      'Field "summary" was removed or renamed',
    );
    expect((await refusal(create("b"))).code).toBe(COLLECTION_READ_ONLY);
    // Changing the declaration back restores it.
    await declare(file(CASES()));
    expect(await states()).toEqual({ cases: "ready" });
  });

  it("accepts removing a field nothing in use holds", async () => {
    await declare(file(CASES()));
    await create("a", { title: "A" });
    await declare(
      file(
        `cases: { label: "案例", fields: { title: { type: "text" }, cover: { type: "image" } } },`,
      ),
    );
    expect(await states()).toEqual({ cases: "ready" });
  });

  it("refuses a type change", async () => {
    await declare(file(CASES()));
    await create("a");
    await declare(
      file(
        `cases: { label: "案例", fields: { title: { type: "number" }, cover: { type: "image" }, summary: { type: "textarea" } } },`,
      ),
    );
    expect(await states()).toEqual({ cases: "breaking" });
  });

  // A type change is refused whatever is in use; removal is the change that
  // depends on what is counted.
  it("refuses removing a field an item in the trash holds, and accepts it once the item is purged", async () => {
    await declare(file(CASES()));
    const { id } = await create("a", { title: "A", summary: "S" });
    await create("b", { title: "B" });
    await service.unpublishItem(storefrontId, {
      id,
      archive: true,
      expectedDraftVersion: 1,
      createdBy: "merchant",
    });
    const withoutSummary = file(
      `cases: { label: "案例", fields: { title: { type: "text" }, cover: { type: "image" } } },`,
    );
    // Only the trashed item holds `summary`: a restore would bring it back.
    await declare(withoutSummary);
    const overview = await service.overview(storefrontId);
    const state = overview.entries[0]!.state;
    expect(state.kind === "breaking" ? state.problems.join(" ") : "").toContain(
      'Field "summary" was removed or renamed',
    );

    // A collection that cannot be written is not purged in, so back first.
    await declare(file(CASES()));
    await expect(
      service.purgeItem(storefrontId, { id, expectedDraftVersion: 1 }),
    ).resolves.toEqual({ id });
    await declare(withoutSummary);
    expect(await states()).toEqual({ cases: "ready" });
  });
});

describe("what the next site publish would change, for a Theme", () => {
  it("answers nothing for a Theme the storefront does not have", async () => {
    await declare(file(CASES()));
    expect(await service.publishState(storefrontId, themeId)).toMatchObject({
      pending: false,
    });
    expect(await service.publishState(storefrontId, randomUUID())).toBeNull();
    expect(await service.publishState(randomUUID(), themeId)).toBeNull();
  });
});

describe("item writes", () => {
  beforeEach(async () => {
    await declare(
      file(CASES(`year: { type: "number", label: "年份", min: 2000 },`)),
    );
  });

  it("creates two items, one with a Chinese slug, and lists them", async () => {
    await create("a", { title: "A" });
    await create("案例二", { title: "二" }, true);
    const listed = await service.listItems(storefrontId, {
      collection: "cases",
      sortBy: "slug",
      sortOrder: "asc",
      page: 1,
      limit: 20,
    });
    expect(
      listed.items.map((item) => [item.slug, item.status, item.siteState]),
    ).toEqual([
      ["a", "draft", "draft"],
      ["案例二", "published", "pending-publish"],
    ]);
  });

  it("refuses a field the Theme does not declare", async () => {
    const refused = await refusal(create("a", { title: "A", secret: "x" }));
    expect(refused).toMatchObject({
      code: "INVALID_FIELD",
      errors: { secret: [expect.any(String)] },
    });
  });

  it("refuses a value its field does not accept, naming the field", async () => {
    expect(await refusal(create("a", { title: 5 }))).toMatchObject({
      code: "INVALID_FIELD",
      errors: { title: [expect.any(String)] },
    });
    expect(await refusal(create("a", { year: 1999 }))).toMatchObject({
      errors: { year: [expect.any(String)] },
    });
  });

  it("refuses a bad slug and a duplicate slug as field errors", async () => {
    expect(await refusal(create("a b"))).toMatchObject({
      code: "INVALID_SLUG",
      errors: { slug: [expect.any(String)] },
    });
    await create("Case-A");
    expect(await refusal(create("case-a"))).toMatchObject({
      code: COLLECTION_ITEM_SLUG_TAKEN,
      errors: { slug: [expect.any(String)] },
    });
  });

  it("does not judge a stored value again when its limits change, only a changed one", async () => {
    const { id } = await create("a", { title: "A", year: 2001 });
    await declare(
      file(CASES(`year: { type: "number", label: "年份", min: 2020 },`)),
    );
    // 2001 is below the new minimum, and stays: only the title is written.
    await expect(
      service.saveItem(storefrontId, {
        id,
        slug: "a",
        data: { title: "B", year: 2001 },
        publish: false,
        expectedDraftVersion: 1,
        confirmSlugChange: false,
        createdBy: "merchant",
      }),
    ).resolves.toMatchObject({ version: 2 });
    // Writing the field itself is judged by the new limit.
    expect(
      await refusal(
        service.saveItem(storefrontId, {
          id,
          slug: "a",
          data: { year: 2002 },
          publish: false,
          expectedDraftVersion: 2,
          confirmSlugChange: false,
          createdBy: "merchant",
        }),
      ),
    ).toMatchObject({ errors: { year: [expect.any(String)] } });
  });

  it("keeps the fields a save does not send, and unsets one sent as null", async () => {
    const { id } = await create("a", { title: "A", summary: "S", year: 2001 });
    await service.saveItem(storefrontId, {
      id,
      slug: "a",
      data: { summary: null, title: "B" } as never,
      publish: false,
      expectedDraftVersion: 1,
      confirmSlugChange: false,
      createdBy: "merchant",
    });
    expect((await service.getItem(storefrontId, id))?.item.data).toEqual({
      title: "B",
      year: 2001,
    });
  });

  it("changes the slug of a draft freely, and of a published item only when confirmed", async () => {
    const draft = await create("draft");
    await expect(
      service.saveItem(storefrontId, {
        id: draft.id,
        slug: "draft-2",
        data: {},
        publish: false,
        expectedDraftVersion: 1,
        confirmSlugChange: false,
        createdBy: "merchant",
      }),
    ).resolves.toMatchObject({ version: 2 });

    const published = await create("a", { title: "A" }, true);
    const rename = (confirmSlugChange: boolean) =>
      service.saveItem(storefrontId, {
        id: published.id,
        slug: "案例二",
        data: {},
        publish: false,
        expectedDraftVersion: 1,
        confirmSlugChange,
        createdBy: "merchant",
      });
    expect(await refusal(rename(false))).toMatchObject({
      code: COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
      errors: { oldUrl: ["/works/a"], newUrl: ["/works/案例二"] },
    });
    expect(
      (await service.getItem(storefrontId, published.id))?.item,
    ).toMatchObject({
      slug: "a",
      version: 1,
    });
    await expect(rename(true)).resolves.toMatchObject({ version: 2 });
    expect(
      (await service.getItem(storefrontId, published.id))?.item,
    ).toMatchObject({
      slug: "案例二",
      // The revision marked as published still has the old slug.
      published: { slug: "a" },
    });
  });

  it("unpublishes, deletes, and refuses to edit a deleted item", async () => {
    const { id } = await create("a", { title: "A" }, true);
    await expect(
      service.unpublishItem(storefrontId, {
        id,
        archive: false,
        expectedDraftVersion: 1,
        createdBy: "merchant",
      }),
    ).resolves.toEqual({ id, kind: "unpublished" });
    expect((await service.getItem(storefrontId, id))?.item).toMatchObject({
      status: "unpublished",
      siteState: "unpublished",
    });
    await service.unpublishItem(storefrontId, {
      id,
      archive: true,
      expectedDraftVersion: 1,
      createdBy: "merchant",
    });
    expect(
      (
        await refusal(
          service.saveItem(storefrontId, {
            id,
            slug: "a",
            data: {},
            publish: true,
            expectedDraftVersion: 1,
            confirmSlugChange: false,
            createdBy: "merchant",
          }),
        )
      ).code,
    ).toBe("COLLECTION_ITEM_ARCHIVED");
  });

  const trash = (id: string, expectedDraftVersion = 1) =>
    service.unpublishItem(storefrontId, {
      id,
      archive: true,
      expectedDraftVersion,
      createdBy: "merchant",
    });
  const restore = (id: string, slug?: string, expectedDraftVersion = 1) =>
    service.restoreItem(storefrontId, {
      id,
      expectedDraftVersion,
      ...(slug === undefined ? {} : { slug }),
      createdBy: "merchant",
    });
  const purge = (id: string, expectedDraftVersion = 1) =>
    service.purgeItem(storefrontId, { id, expectedDraftVersion });
  const listed = async (trashed: boolean) =>
    (
      await service.listItems(storefrontId, {
        collection: "cases",
        trashed,
        sortBy: "slug",
        sortOrder: "asc",
        page: 1,
        limit: 20,
      })
    ).items.map((item) => item.slug);

  it("moves a deleted item to the trash, frees its slug, and restores it", async () => {
    const { id } = await create("a", { title: "A" });
    await trash(id);
    expect(await listed(false)).toEqual([]);
    expect(await listed(true)).toEqual(["a"]);

    await expect(restore(id)).resolves.toEqual({
      id,
      status: "draft",
      version: 1,
    });
    expect(await listed(false)).toEqual(["a"]);
    expect(await listed(true)).toEqual([]);
    // Out of the trash it is edited like any item.
    await expect(
      service.saveItem(storefrontId, {
        id,
        slug: "a",
        data: { title: "B" },
        publish: false,
        expectedDraftVersion: 1,
        confirmSlugChange: false,
        createdBy: "merchant",
      }),
    ).resolves.toMatchObject({ version: 2 });
  });

  it("asks for a new slug when the old one was taken meanwhile, and never renames by itself", async () => {
    const old = await create("Case-A", { title: "OLD" });
    await trash(old.id);
    // The slug is free at once.
    const fresh = await create("case-a", { title: "NEW" });

    const taken = await refusal(restore(old.id));
    expect(taken.code).toBe(COLLECTION_ITEM_RESTORE_SLUG_TAKEN);
    expect(taken.errors?.slug?.[0]).toEqual(expect.any(String));
    expect(await listed(true)).toEqual(["Case-A"]);

    // The slug the admin chose is judged like any slug, and may be taken too.
    expect((await refusal(restore(old.id, "a b"))).code).toBe("INVALID_SLUG");
    expect((await refusal(restore(old.id, "CASE-a"))).code).toBe(
      COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
    );

    await expect(restore(old.id, "case-a-2")).resolves.toEqual({
      id: old.id,
      status: "draft",
      version: 2,
    });
    expect(await listed(false)).toEqual(["case-a", "case-a-2"]);
    expect((await service.getItem(storefrontId, old.id))?.item).toMatchObject({
      slug: "case-a-2",
      data: { title: "OLD" },
    });
    expect((await service.getItem(storefrontId, fresh.id))?.item).toMatchObject(
      { slug: "case-a", data: { title: "NEW" } },
    );
  });

  it("restores and purges only what is in the trash, against the draft it read", async () => {
    const { id } = await create("a");
    expect((await refusal(restore(id))).code).toBe(COLLECTION_ITEM_NOT_TRASHED);
    expect((await refusal(purge(id))).code).toBe(COLLECTION_ITEM_NOT_TRASHED);
    await trash(id);
    await expect(restore(id, undefined, 7)).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    await expect(purge(id, 7)).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect(await listed(true)).toEqual(["a"]);
  });

  it("purges a trashed item for good", async () => {
    const { id } = await create("a");
    await trash(id);
    await expect(purge(id)).resolves.toEqual({ id });
    expect(await listed(true)).toEqual([]);
    expect(await service.getItem(storefrontId, id)).toBeNull();
    expect((await refusal(restore(id))).code).toBe("NOT_FOUND");
    expect((await refusal(purge(id))).code).toBe("NOT_FOUND");
  });

  it("does not restore or purge in a collection that cannot be written", async () => {
    const { id } = await create("a");
    await trash(id);
    await declare(file());
    expect((await refusal(restore(id))).code).toBe(COLLECTION_READ_ONLY);
    expect((await refusal(purge(id))).code).toBe(COLLECTION_READ_ONLY);
  });

  it("answers not found for an item of another storefront", async () => {
    const { id } = await create("a");
    expect(await service.getItem(randomUUID(), id)).toBeNull();
    expect(
      (
        await refusal(
          service.saveItem(randomUUID(), {
            id,
            slug: "a",
            data: {},
            publish: false,
            expectedDraftVersion: 1,
            confirmSlugChange: false,
            createdBy: "intruder",
          }),
        )
      ).code,
    ).toBe("NOT_FOUND");
  });
});
