// @vitest-environment node
/**
 * Collection item writes on the real D1 engine (Miniflare) with every
 * migration applied (collections v1 design, B1 to B3).
 *
 * Every write is one batch behind three guards: the item's draft `version`,
 * the collection's `schema_generation`, and the active Theme's
 * `source_generation`. A refused write leaves every row as it was.
 */
import { randomUUID } from "node:crypto";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { normalizeCollectionSlug } from "../collections/collection-slug";
import {
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_SCHEMA_GENERATION_MISMATCH,
  COLLECTION_SOURCE_GENERATION_MISMATCH,
} from "../collections/collection-write-errors";
import {
  COLLECTION_ITEM_PUBLICATION_ITEM_TYPE,
  storefrontCollectionItemDal as dal,
  type CollectionWriteBasis,
} from "./storefront-collection-item.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";
const SCHEMA = {
  key: "cases",
  label: "案例",
  fields: { title: { type: "text" } },
};

beforeAll(async () => {
  harness = await openMigratedD1("storefront-collection-item");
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
const all = async <T>(sql: string, ...args: unknown[]) =>
  (
    await harness.d1
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;

let storefrontId = "";
let themeId = "";
let basis: CollectionWriteBasis;

async function seedStorefront() {
  const id = randomUUID();
  const theme = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?4, ?4)`,
    id,
    `channel-${id}`,
    theme,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 7, ?3, ?3)`,
    theme,
    id,
    NOW,
  );
  return { id, theme };
}

beforeEach(async () => {
  const seeded = await seedStorefront();
  storefrontId = seeded.id;
  themeId = seeded.theme;
  const collection = await dal.ensureCollection({
    storefrontId,
    themeId,
    key: "cases",
    schema: SCHEMA,
    expectedSourceGeneration: 7,
  });
  basis = {
    storefrontId,
    themeId,
    expectedSourceGeneration: 7,
    collectionId: collection.id,
    expectedSchemaGeneration: collection.schemaGeneration,
  };
});

/** Every row these writes touch. */
async function state() {
  return {
    collection: await first(
      `SELECT accepted_schema, accepted_source_generation, schema_generation, deleted_at
         FROM storefront_collections WHERE id = ?1`,
      basis.collectionId,
    ),
    items: await all(
      `SELECT id, slug, slug_key, status, draft_revision_id, published_revision_id, updated_at, deleted_at
         FROM storefront_collection_items WHERE collection_id = ?1 ORDER BY id`,
      basis.collectionId,
    ),
    revisions: await all(
      `SELECT r.id, r.item_id, r.version, r.slug, r.data, r.removed, r.published_at
         FROM storefront_collection_item_revisions r
         JOIN storefront_collection_items i ON i.id = r.item_id
        WHERE i.collection_id = ?1 ORDER BY r.item_id, r.version`,
      basis.collectionId,
    ),
  };
}

const create = (
  slug: string,
  overrides: Partial<Parameters<typeof dal.createItem>[0]> = {},
) => {
  const normalized = normalizeCollectionSlug(slug);
  if (!normalized.ok) throw new Error(`bad slug in test: ${slug}`);
  return dal.createItem({
    id: randomUUID(),
    basis,
    slug: normalized.slug,
    slugKey: normalized.slugKey,
    data: { title: slug },
    publish: false,
    createdBy: "merchant",
    ...overrides,
  });
};

const save = (
  id: string,
  overrides: Partial<Parameters<typeof dal.saveItem>[0]> = {},
) =>
  dal.saveItem({
    id,
    basis,
    slug: "a",
    slugKey: "a",
    data: { title: "Changed" },
    publish: false,
    expectedDraftVersion: 1,
    createdBy: "merchant",
    ...overrides,
  });

/** Runs `between` after the write read its state, right before its batch. */
async function withWriteBetween(
  between: () => Promise<void>,
  write: () => Promise<unknown>,
) {
  const database = env.DATABASE;
  const holder = env as unknown as { DATABASE: D1Database };
  let ran = false;
  holder.DATABASE = new Proxy(database, {
    get(target, key, receiver) {
      if (key !== "batch") return Reflect.get(target, key, receiver);
      return async (statements: D1PreparedStatement[]) => {
        if (!ran) {
          ran = true;
          holder.DATABASE = database;
          try {
            await between();
          } finally {
            holder.DATABASE = receiver as D1Database;
          }
        }
        return target.batch(statements);
      };
    },
  });
  try {
    return await write();
  } finally {
    holder.DATABASE = database;
  }
}

describe("ensureCollection", () => {
  it("creates the row once, with the declaration as its accepted one", async () => {
    expect((await state()).collection).toMatchObject({
      accepted_schema: JSON.stringify(SCHEMA),
      accepted_source_generation: 7,
      schema_generation: 1,
    });
    const again = await dal.ensureCollection({
      storefrontId,
      themeId,
      key: "cases",
      schema: { other: true },
      expectedSourceGeneration: 7,
    });
    expect(again.id).toBe(basis.collectionId);
    expect(again.acceptedSchema).toEqual(SCHEMA);
  });

  it("refuses to create a row for a declaration read at another source generation", async () => {
    await expect(
      dal.ensureCollection({
        storefrontId,
        themeId,
        key: "news",
        schema: SCHEMA,
        expectedSourceGeneration: 6,
      }),
    ).rejects.toThrow(COLLECTION_SOURCE_GENERATION_MISMATCH);
    expect(await dal.findCollectionByKey(storefrontId, "news")).toBeNull();
  });
});

describe("createItem", () => {
  it("creates a draft with its first revision", async () => {
    const { id } = await create("a");
    const item = await dal.findItem(id, storefrontId);
    expect(item).toMatchObject({
      slug: "a",
      status: "draft",
      version: 1,
      data: { title: "a" },
      published: null,
      live: null,
      siteState: "draft",
      collectionKey: "cases",
    });
  });

  it("keeps a Chinese slug and stores it NFC, however it was typed", async () => {
    const { id } = await create("案例二");
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      slug: "案例二",
    });
    // The same text decomposed is the same slug: refused as a duplicate.
    const composed = await create("cafe\u0301");
    await expect(create("caf\u00e9")).rejects.toThrow(
      COLLECTION_ITEM_SLUG_TAKEN,
    );
    const stored = await first<{ slug: string; slug_key: string }>(
      "SELECT slug, slug_key FROM storefront_collection_items WHERE id = ?1",
      composed.id,
    );
    expect(stored).toEqual({ slug: "caf\u00e9", slug_key: "caf\u00e9" });
  });

  it("refuses a slug another item holds, comparing by slug_key, and writes nothing", async () => {
    await create("Case-A");
    const before = await state();
    await expect(create("case-a")).rejects.toThrow(COLLECTION_ITEM_SLUG_TAKEN);
    await expect(create("CASE-A")).rejects.toThrow(COLLECTION_ITEM_SLUG_TAKEN);
    expect(await state()).toEqual(before);
    // Its own slug space: another collection may use the same slug.
    const other = await dal.ensureCollection({
      storefrontId,
      themeId,
      key: "news",
      schema: SCHEMA,
      expectedSourceGeneration: 7,
    });
    await expect(
      create("case-a", {
        basis: {
          ...basis,
          collectionId: other.id,
          expectedSchemaGeneration: other.schemaGeneration,
        },
      }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it("refuses when the Theme source moved since the declaration was read", async () => {
    await run(
      "UPDATE storefront_themes SET source_generation = 8 WHERE id = ?1",
      themeId,
    );
    const before = await state();
    await expect(create("a")).rejects.toThrow(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses when the collection's accepted declaration moved", async () => {
    await run(
      "UPDATE storefront_collections SET schema_generation = 2 WHERE id = ?1",
      basis.collectionId,
    );
    const before = await state();
    await expect(create("a")).rejects.toThrow(
      COLLECTION_SCHEMA_GENERATION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses when the Theme is no longer the storefront's active one", async () => {
    await run(
      "UPDATE storefronts SET active_theme_id = NULL WHERE id = ?1",
      storefrontId,
    );
    await expect(create("a")).rejects.toThrow(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
    );
  });
});

describe("saveItem", () => {
  it("saves against the draft it read, and the next save continues from it", async () => {
    const { id } = await create("a");
    expect(await save(id)).toEqual({ version: 2 });
    expect(
      await save(id, { data: { title: "Again" }, expectedDraftVersion: 2 }),
    ).toEqual({ version: 3 });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      version: 3,
      data: { title: "Again" },
      status: "draft",
    });
  });

  it("refuses a stale tab's save and writes nothing (OCC)", async () => {
    const { id } = await create("a");
    await save(id);
    const before = await state();
    await expect(save(id, { data: { title: "Stale" } })).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses a save another save landed under, inside the batch", async () => {
    const { id } = await create("a");
    await expect(
      withWriteBetween(
        async () => {
          await save(id, { data: { title: "Winner" } });
        },
        () => save(id, { data: { title: "Loser" } }),
      ),
    ).rejects.toThrow(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH);
    const item = await dal.findItem(id, storefrontId);
    expect(item).toMatchObject({ version: 2, data: { title: "Winner" } });
    expect((await state()).revisions).toHaveLength(2);
  });

  it("refuses a save the Theme source moved under, inside the batch", async () => {
    const { id } = await create("a");
    const before = await state();
    await expect(
      withWriteBetween(
        async () => {
          await run(
            "UPDATE storefront_themes SET source_generation = source_generation + 1 WHERE id = ?1",
            themeId,
          );
        },
        () => save(id),
      ),
    ).rejects.toThrow(COLLECTION_SOURCE_GENERATION_MISMATCH);
    expect(await state()).toEqual(before);
  });

  it("refuses a save the accepted declaration moved under, inside the batch", async () => {
    const { id } = await create("a");
    await expect(
      withWriteBetween(
        async () => {
          await run(
            "UPDATE storefront_collections SET schema_generation = schema_generation + 1 WHERE id = ?1",
            basis.collectionId,
          );
        },
        () => save(id),
      ),
    ).rejects.toThrow(COLLECTION_SCHEMA_GENERATION_MISMATCH);
    expect(await dal.findItem(id, storefrontId)).toMatchObject({ version: 1 });
  });

  it("moves the accepted declaration on in the same batch, by CAS", async () => {
    const { id } = await create("a");
    const next = {
      ...SCHEMA,
      fields: { ...SCHEMA.fields, more: { type: "url" } },
    };
    await save(id, { basis: { ...basis, accept: { schema: next } } });
    expect((await state()).collection).toMatchObject({
      accepted_schema: JSON.stringify(next),
      accepted_source_generation: 7,
      schema_generation: 2,
    });
    // A second writer that judged against generation 1 is refused, and the
    // accepted declaration stays the first writer's.
    await expect(
      save(id, {
        expectedDraftVersion: 2,
        basis: { ...basis, accept: { schema: { stale: true } } },
      }),
    ).rejects.toThrow(COLLECTION_SCHEMA_GENERATION_MISMATCH);
    expect((await state()).collection).toMatchObject({
      accepted_schema: JSON.stringify(next),
      schema_generation: 2,
    });
  });

  it("does not accept a declaration when the item write is refused", async () => {
    const { id } = await create("a");
    await save(id);
    await expect(
      save(id, { basis: { ...basis, accept: { schema: { never: true } } } }),
    ).rejects.toThrow(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH);
    expect((await state()).collection).toMatchObject({
      accepted_schema: JSON.stringify(SCHEMA),
      schema_generation: 1,
    });
  });

  it("marks the new revision as published, and a later draft save keeps that mark", async () => {
    const { id } = await create("a");
    await save(id, { publish: true });
    const published = await dal.findItem(id, storefrontId);
    expect(published).toMatchObject({
      status: "published",
      version: 2,
      published: { version: 2, removed: false },
      siteState: "pending-publish",
      hasUnpublishedChanges: false,
    });
    await save(id, { data: { title: "Draft only" }, expectedDraftVersion: 2 });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      status: "published",
      version: 3,
      published: { version: 2 },
      hasUnpublishedChanges: true,
    });
  });

  it("freezes the slug in each revision, so a rename does not reach an older one", async () => {
    const { id } = await create("a", { publish: true });
    await save(id, { slug: "b", slugKey: "b" });
    const revisions = (await state()).revisions as Array<{
      version: number;
      slug: string;
    }>;
    expect(revisions.map((r) => [r.version, r.slug])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      slug: "b",
      published: { slug: "a" },
    });
  });

  it("refuses renaming onto another item's slug and writes nothing", async () => {
    await create("b");
    const { id } = await create("a");
    const before = await state();
    await expect(save(id, { slug: "B", slugKey: "b" })).rejects.toThrow(
      COLLECTION_ITEM_SLUG_TAKEN,
    );
    expect(await state()).toEqual(before);
  });

  it("answers null for an item of another storefront and writes nothing", async () => {
    const { id } = await create("a");
    const other = await seedStorefront();
    const otherCollection = await dal.ensureCollection({
      storefrontId: other.id,
      themeId: other.theme,
      key: "cases",
      schema: SCHEMA,
      expectedSourceGeneration: 7,
    });
    const before = await state();
    expect(await dal.findItem(id, other.id)).toBeNull();
    expect(
      await save(id, {
        basis: {
          storefrontId: other.id,
          themeId: other.theme,
          expectedSourceGeneration: 7,
          collectionId: otherCollection.id,
          expectedSchemaGeneration: 1,
        },
      }),
    ).toBeNull();
    // Nor through this storefront with another collection of its own.
    const news = await dal.ensureCollection({
      storefrontId,
      themeId,
      key: "news",
      schema: SCHEMA,
      expectedSourceGeneration: 7,
    });
    expect(
      await save(id, {
        basis: { ...basis, collectionId: news.id, expectedSchemaGeneration: 1 },
      }),
    ).toBeNull();
    expect(await state()).toEqual(before);
  });
});

describe("unpublishItem", () => {
  const unpublish = (
    id: string,
    overrides: Partial<Parameters<typeof dal.unpublishItem>[0]> = {},
  ) =>
    dal.unpublishItem({
      id,
      basis,
      archive: false,
      expectedDraftVersion: 1,
      createdBy: "merchant",
      ...overrides,
    });

  it("writes a tombstone revision and points the published pointer at it", async () => {
    const { id } = await create("a", { publish: true });
    expect(await unpublish(id)).toEqual({
      kind: "unpublished",
      tombstoneVersion: 2,
    });
    const after = await state();
    const [original, tombstone] = after.revisions as Array<{
      id: string;
      version: number;
      slug: string;
      data: string;
      removed: number;
    }>;
    expect(tombstone).toMatchObject({
      version: 2,
      slug: "a",
      data: "{}",
      removed: 1,
    });
    // The pointer is the tombstone, never null: null would be carried
    // forward as "what is live" and the item would stay on the site.
    expect(after.items[0]).toMatchObject({
      status: "unpublished",
      published_revision_id: tombstone!.id,
      draft_revision_id: original!.id,
    });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      version: 1,
      data: { title: "a" },
      published: { removed: true, version: 2 },
      siteState: "unpublished",
    });
  });

  it("writes a new tombstone each time, and a save continues past it", async () => {
    const { id } = await create("a", { publish: true });
    await unpublish(id);
    expect(await unpublish(id)).toEqual({
      kind: "unpublished",
      tombstoneVersion: 3,
    });
    // The draft is still version 1; the next revision is 4.
    expect(await save(id, { publish: true })).toEqual({ version: 4 });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      status: "published",
      published: { version: 4, removed: false },
    });
  });

  it("has nothing to unpublish for an item never marked as published", async () => {
    const { id } = await create("a");
    const before = await state();
    expect(await unpublish(id)).toEqual({ kind: "not-published" });
    expect(await state()).toEqual(before);
  });

  it("refuses a stale draft version and writes nothing", async () => {
    const { id } = await create("a", { publish: true });
    await save(id);
    const before = await state();
    await expect(unpublish(id)).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("is refused by the declaration guards like any other write", async () => {
    const { id } = await create("a", { publish: true });
    await run(
      "UPDATE storefront_themes SET source_generation = 9 WHERE id = ?1",
      themeId,
    );
    const before = await state();
    await expect(unpublish(id)).rejects.toThrow(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("archives with a tombstone when published, without one when not", async () => {
    const published = await create("a", { publish: true });
    const draft = await create("b");
    expect(await unpublish(published.id, { archive: true })).toEqual({
      kind: "archived",
      tombstoneVersion: 2,
    });
    expect(await unpublish(draft.id, { archive: true })).toEqual({
      kind: "archived",
      tombstoneVersion: null,
    });
    const after = await state();
    expect(
      after.items.map((item) => (item as { status: string }).status),
    ).toEqual(["archived", "archived"]);
    // Nothing is deleted, and archived items leave the list.
    expect(
      after.items.every(
        (item) => (item as { deleted_at: null }).deleted_at === null,
      ),
    ).toBe(true);
    expect(
      (
        await dal.listItems({
          storefrontId,
          collectionId: basis.collectionId,
          sortBy: "slug",
          sortOrder: "asc",
          page: 1,
          limit: 20,
        })
      ).total,
    ).toBe(0);
  });
});

describe("the trash", () => {
  const trash = (id: string, expectedDraftVersion = 1) =>
    dal.unpublishItem({
      id,
      basis,
      archive: true,
      expectedDraftVersion,
      createdBy: "merchant",
    });
  const restore = (
    id: string,
    overrides: Partial<Parameters<typeof dal.restoreItem>[0]> = {},
  ) =>
    dal.restoreItem({
      id,
      basis,
      expectedDraftVersion: 1,
      createdBy: "merchant",
      ...overrides,
    });
  const purge = (
    id: string,
    overrides: Partial<Parameters<typeof dal.purgeItem>[0]> = {},
  ) => dal.purgeItem({ id, basis, expectedDraftVersion: 1, ...overrides });
  const list = (trashed: boolean) =>
    dal.listItems({
      storefrontId,
      collectionId: basis.collectionId,
      trashed,
      sortBy: "slug",
      sortOrder: "asc",
      page: 1,
      limit: 20,
    });

  it("lists a deleted item in the trash only", async () => {
    const kept = await create("kept");
    const gone = await create("gone");
    await trash(gone.id);
    expect((await list(false)).items.map((item) => item.id)).toEqual([kept.id]);
    const trashed = await list(true);
    expect(trashed.total).toBe(1);
    expect(trashed.items.map((item) => item.id)).toEqual([gone.id]);
  });

  it("frees the slug when the item is deleted: a new item takes it", async () => {
    const old = await create("a");
    await trash(old.id);
    expect(await dal.slugKeyTaken(basis.collectionId, "a")).toBeNull();
    const fresh = await create("a");
    expect(fresh.id).not.toBe(old.id);
    expect((await list(false)).items.map((item) => item.id)).toEqual([
      fresh.id,
    ]);
    // A rename onto the freed slug is as free as a new item.
    const other = await create("b");
    await trash(fresh.id);
    expect(await save(other.id, { slug: "a", slugKey: "a" })).toEqual({
      version: 2,
    });
  });

  it("restores a never-published item as a draft, with its slug and draft", async () => {
    const { id } = await create("a");
    await trash(id);
    expect(await restore(id)).toEqual({ status: "draft", version: 1 });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      slug: "a",
      status: "draft",
      version: 1,
      data: { title: "a" },
    });
    expect((await list(true)).total).toBe(0);
  });

  it("restores a published item as unpublished: the tombstone stays the mark", async () => {
    const { id } = await create("a", { publish: true });
    await trash(id);
    expect(await restore(id)).toEqual({ status: "unpublished", version: 1 });
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      status: "unpublished",
      published: { removed: true, version: 2 },
    });
  });

  it("refuses a restore onto a slug taken meanwhile, and writes nothing", async () => {
    const old = await create("a");
    await trash(old.id);
    await create("a");
    const before = await state();
    await expect(restore(old.id)).rejects.toThrow(COLLECTION_ITEM_SLUG_TAKEN);
    expect(await state()).toEqual(before);
  });

  it("restores under a new slug, frozen in a new draft revision", async () => {
    const old = await create("a");
    await trash(old.id);
    await create("a");
    expect(
      await restore(old.id, { slug: { slug: "A2", slugKey: "a2" } }),
    ).toEqual({ status: "draft", version: 2 });
    expect(await dal.findItem(old.id, storefrontId)).toMatchObject({
      slug: "A2",
      status: "draft",
      version: 2,
      data: { title: "a" },
    });
    const revisions = (await state()).revisions.filter(
      (revision) => (revision as { item_id: string }).item_id === old.id,
    );
    expect(
      revisions.map((revision) => (revision as { slug: string }).slug),
    ).toEqual(["a", "A2"]);
  });

  it("refuses to restore or purge an item that is not in the trash", async () => {
    const { id } = await create("a");
    const before = await state();
    await expect(restore(id)).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    await expect(purge(id)).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses a stale restore and a stale purge (OCC), and the declaration guards hold", async () => {
    const { id } = await create("a");
    await trash(id);
    const before = await state();
    await expect(restore(id, { expectedDraftVersion: 9 })).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    await expect(purge(id, { expectedDraftVersion: 9 })).rejects.toThrow(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    await run(
      "UPDATE storefront_themes SET source_generation = 9 WHERE id = ?1",
      themeId,
    );
    await expect(restore(id)).rejects.toThrow(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
    );
    await expect(purge(id)).rejects.toThrow(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
    );
    await run(
      "UPDATE storefront_themes SET source_generation = 7 WHERE id = ?1",
      themeId,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses a purge a restore landed under, inside the batch", async () => {
    const { id } = await create("a");
    await trash(id);
    await expect(
      withWriteBetween(
        async () => void (await restore(id)),
        () => purge(id),
      ),
    ).rejects.toThrow(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH);
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      status: "draft",
    });
  });

  it("refuses a save a delete landed under, inside the batch", async () => {
    const { id } = await create("a");
    await expect(
      withWriteBetween(
        async () => void (await trash(id)),
        () => save(id, { publish: true }),
      ),
    ).rejects.toThrow(COLLECTION_ITEM_DRAFT_VERSION_MISMATCH);
    expect(await dal.findItem(id, storefrontId)).toMatchObject({
      status: "archived",
      version: 1,
    });
  });

  it("purges for good: gone from the admin, its revisions kept for the releases that sealed them", async () => {
    const { id } = await create("a", { publish: true });
    await trash(id);
    expect(await purge(id)).toBe(true);
    expect(await dal.findItem(id, storefrontId)).toBeNull();
    expect((await list(true)).total).toBe(0);
    expect((await list(false)).total).toBe(0);
    const after = await state();
    expect(after.items).toHaveLength(1);
    expect(
      (after.items[0] as { deleted_at: string | null }).deleted_at,
    ).not.toBeNull();
    // The published revision and the tombstone are still there to be read.
    expect(after.revisions).toHaveLength(2);
    // Neither write reaches it again.
    await expect(restore(id)).resolves.toBeNull();
    await expect(purge(id)).resolves.toBeNull();
  });
});

describe("what the live site serves", () => {
  async function releaseServing(revisionIds: Record<string, string>) {
    const publicationId = randomUUID();
    const revisionId = randomUUID();
    const buildId = randomUUID();
    const releaseId = randomUUID();
    await run(
      "INSERT INTO storefront_content_publications (id, storefront_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
      publicationId,
      storefrontId,
      NOW,
    );
    for (const [itemId, revision] of Object.entries(revisionIds)) {
      await run(
        `INSERT INTO storefront_content_publication_items
           (id, publication_id, item_type, content_id, revision_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
        randomUUID(),
        publicationId,
        COLLECTION_ITEM_PUBLICATION_ITEM_TYPE,
        itemId,
        revision,
        NOW,
      );
    }
    await run(
      `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, snapshot, created_at, updated_at)
       VALUES (?1, ?2, ?3, 1, '{}', ?4, ?4)`,
      revisionId,
      storefrontId,
      themeId,
      NOW,
    );
    await run(
      `INSERT INTO storefront_theme_builds
         (id, storefront_id, theme_id, source_revision_id, status, input_hash, compiler_id, compiler_version,
          artifact_prefix, manifest_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'succeeded', 'hash', 'compiler', '1', 'prefix', '{}', ?5, ?5)`,
      buildId,
      storefrontId,
      themeId,
      revisionId,
      NOW,
    );
    await run(
      `INSERT INTO storefront_releases
         (id, storefront_id, theme_id, source_revision_id, theme_build_id, content_publication_id, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'available', ?7, ?7)`,
      releaseId,
      storefrontId,
      themeId,
      revisionId,
      buildId,
      publicationId,
      NOW,
    );
    await run(
      "UPDATE storefronts SET active_release_id = ?1 WHERE id = ?2",
      releaseId,
      storefrontId,
    );
  }

  const revisionIdOf = async (itemId: string, version: number) =>
    (await first<{ id: string }>(
      "SELECT id FROM storefront_collection_item_revisions WHERE item_id = ?1 AND version = ?2",
      itemId,
      version,
    ))!.id;

  it("tells marked-as-published from live, by the active release", async () => {
    const a = await create("a", { publish: true });
    const b = await create("b", { publish: true });
    const c = await create("c");
    await releaseServing({ [a.id]: await revisionIdOf(a.id, 1) });

    expect(await dal.findItem(a.id, storefrontId)).toMatchObject({
      siteState: "live",
      live: { version: 1, slug: "a" },
    });
    expect(await dal.findItem(b.id, storefrontId)).toMatchObject({
      siteState: "pending-publish",
      live: null,
    });
    expect(await dal.findItem(c.id, storefrontId)).toMatchObject({
      siteState: "draft",
    });

    // A newer revision marked as published is not live until a site publish.
    await save(a.id, { publish: true });
    expect(await dal.findItem(a.id, storefrontId)).toMatchObject({
      siteState: "pending-publish",
      published: { version: 2 },
      live: { version: 1 },
    });

    // Unpublished while the release still serves it.
    await dal.unpublishItem({
      id: a.id,
      basis,
      archive: false,
      expectedDraftVersion: 2,
      createdBy: "merchant",
    });
    expect(await dal.findItem(a.id, storefrontId)).toMatchObject({
      siteState: "pending-unpublish",
      live: { version: 1, removed: false },
    });

    const listed = await dal.listItems({
      storefrontId,
      collectionId: basis.collectionId,
      sortBy: "slug",
      sortOrder: "asc",
      page: 1,
      limit: 20,
    });
    expect(listed.items.map((item) => [item.slug, item.siteState])).toEqual([
      ["a", "pending-unpublish"],
      ["b", "pending-publish"],
      ["c", "draft"],
    ]);
  });

  it("counts what the active release pins as in use", async () => {
    const a = await create("a", { publish: true, data: { title: "live" } });
    await releaseServing({ [a.id]: await revisionIdOf(a.id, 1) });
    await save(a.id, { data: {}, publish: true });
    // Draft and published are now empty; the release still pins `title`.
    const inUse = await dal.listRevisionDataInUse(
      storefrontId,
      basis.collectionId,
    );
    expect(inUse.filter((entry) => entry.data.title === "live")).toHaveLength(
      1,
    );
  });
});

describe("listItems", () => {
  it("searches by slug, sorts with a stable tie-breaker, and pages", async () => {
    for (const slug of ["b", "a", "案例二", "c"]) await create(slug);
    const list = (
      overrides: Partial<Parameters<typeof dal.listItems>[0]> = {},
    ) =>
      dal.listItems({
        storefrontId,
        collectionId: basis.collectionId,
        sortBy: "slug",
        sortOrder: "asc",
        page: 1,
        limit: 2,
        ...overrides,
      });
    const firstPage = await list();
    expect(firstPage.total).toBe(4);
    expect(firstPage.items.map((item) => item.slug)).toEqual(["a", "b"]);
    expect((await list({ page: 2 })).items.map((item) => item.slug)).toEqual([
      "c",
      "案例二",
    ]);
    expect(
      (await list({ query: "案例" })).items.map((item) => item.slug),
    ).toEqual(["案例二"]);
    // Equal sort values: the id decides, the same way every time.
    await run(
      "UPDATE storefront_collection_items SET updated_at = ?1 WHERE collection_id = ?2",
      NOW,
      basis.collectionId,
    );
    const byUpdated = await list({ sortBy: "updatedAt", limit: 20 });
    const ids = byUpdated.items.map((item) => item.id);
    expect(ids).toEqual([...ids].sort());
  });
});

describe("softDeleteCollection", () => {
  it("soft-deletes the collection and its items, by CAS", async () => {
    await create("a");
    expect(
      await dal.softDeleteCollection({
        storefrontId,
        collectionId: basis.collectionId,
        expectedSchemaGeneration: 5,
        theme: { themeId, expectedSourceGeneration: 7 },
      }),
    ).toBe(false);
    expect(await dal.findCollectionByKey(storefrontId, "cases")).not.toBeNull();
    expect(
      await dal.softDeleteCollection({
        storefrontId,
        collectionId: basis.collectionId,
        expectedSchemaGeneration: 1,
        theme: { themeId, expectedSourceGeneration: 7 },
      }),
    ).toBe(true);
    expect(await dal.findCollectionByKey(storefrontId, "cases")).toBeNull();
    const after = await state();
    expect(
      (after.items[0] as { deleted_at: string | null }).deleted_at,
    ).not.toBeNull();
    // The key is free again, for an empty collection.
    const again = await dal.ensureCollection({
      storefrontId,
      themeId,
      key: "cases",
      schema: SCHEMA,
      expectedSourceGeneration: 7,
    });
    expect(again.id).not.toBe(basis.collectionId);
  });

  it("refuses when the Theme source moved since the collection was judged undeclared, and writes nothing", async () => {
    await create("a");
    const before = await state();
    const remove = (
      theme: { themeId: string; expectedSourceGeneration: number } | null,
    ) =>
      dal.softDeleteCollection({
        storefrontId,
        collectionId: basis.collectionId,
        expectedSchemaGeneration: 1,
        theme,
      });
    // A Code save since: the declaration may be back.
    await run(
      "UPDATE storefront_themes SET source_generation = 8 WHERE id = ?1",
      themeId,
    );
    expect(await remove({ themeId, expectedSourceGeneration: 7 })).toBe(false);
    // Judged with no active Theme, while one is active.
    expect(await remove(null)).toBe(false);
    // Another Theme became the active one.
    const other = randomUUID();
    await run(
      `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
       VALUES (?1, ?2, 'Other', 8, ?3, ?3)`,
      other,
      storefrontId,
      NOW,
    );
    await run(
      "UPDATE storefronts SET active_theme_id = ?2 WHERE id = ?1",
      storefrontId,
      other,
    );
    expect(await remove({ themeId, expectedSourceGeneration: 8 })).toBe(false);
    expect(await state()).toEqual(before);
    expect(await remove({ themeId: other, expectedSourceGeneration: 8 })).toBe(
      true,
    );
  });
});
