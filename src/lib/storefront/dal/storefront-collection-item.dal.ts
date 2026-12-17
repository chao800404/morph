import { getDb } from "@/db";
import type { JsonValue } from "@/db/json";
import {
  storefrontCollectionItemRevisions,
  storefrontCollectionItems,
  storefrontCollections,
  storefrontContentPublicationItems,
  storefrontReleases,
  storefronts,
  storefrontThemes,
  type StorefrontCollectionItemStatus,
} from "@/db/storefront.schema";
import { batchGuard } from "@/lib/db/batch-guard";
import { runGuardedBatch } from "@/lib/db/guarded-batch";
import { likeContains } from "@/lib/db/like-query";
import { firstOrNull } from "@/lib/db/single-row";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  max,
  ne,
  sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_SCHEMA_GENERATION_MISMATCH,
  COLLECTION_SOURCE_GENERATION_MISMATCH,
  CollectionWriteError,
} from "../collections/collection-write-errors";
import {
  collectionItemSiteState,
  type CollectionItemData,
  type CollectionItemRevisionRef,
  type StorefrontCollectionItemDTO,
  type StorefrontCollectionItemSummaryDTO,
  type StorefrontCollectionRowDTO,
} from "../dto/storefront-collection.dto";

type Db = Awaited<ReturnType<typeof getDb>>;
type CollectionRow = typeof storefrontCollections.$inferSelect;

/**
 * The `item_type` a publication records a collection item under (design B2).
 * PR 1 only reads it, to tell what the live site serves; sealing items into
 * a publication arrives with the read and publish path.
 */
export const COLLECTION_ITEM_PUBLICATION_ITEM_TYPE = "collection_item";

const ITEM_VERSION_UNIQUE =
  "storefront_collection_item_revisions.item_id, storefront_collection_item_revisions.version";
const ITEM_SLUG_UNIQUE =
  "storefront_collection_items.collection_id, storefront_collection_items.slug_key";
const COLLECTION_KEY_UNIQUE =
  "storefront_collections.storefront_id, storefront_collections.key";

/**
 * What an item write was judged against, and so what its batch re-checks
 * (design B1, guards 2 and 3): the collection's accepted declaration at
 * `expectedSchemaGeneration`, and the active Theme at the source generation
 * the declaration was read at.
 *
 * `accept` is set when the declaration read is a compatible change of the
 * accepted one: the same batch moves the accepted state on, by CAS.
 */
export type CollectionWriteBasis = Readonly<{
  storefrontId: string;
  themeId: string;
  expectedSourceGeneration: number;
  collectionId: string;
  expectedSchemaGeneration: number;
  accept?: Readonly<{ schema: JsonValue }>;
}>;

/**
 * Guard 1: the item's draft is still the revision `version` the caller read,
 * and the item is still where the write takes it from: in the trash
 * (`trashed`, status `archived`) for a restore or a purge, out of it for
 * every other write. A delete or a restore that landed in between moves no
 * draft version, so the version alone would let the write through.
 */
function itemDraftGuard(
  db: Db,
  args: {
    id: string;
    storefrontId: string;
    expectedDraftVersion: number;
    trashed: boolean;
  },
) {
  return batchGuard(
    db,
    sql`EXISTS ${db
      .select({ one: sql`1` })
      .from(storefrontCollectionItems)
      .innerJoin(
        storefrontCollectionItemRevisions,
        and(
          eq(
            storefrontCollectionItemRevisions.id,
            storefrontCollectionItems.draftRevisionId,
          ),
          eq(
            storefrontCollectionItemRevisions.itemId,
            storefrontCollectionItems.id,
          ),
        ),
      )
      .where(
        and(
          eq(storefrontCollectionItems.id, args.id),
          eq(storefrontCollectionItems.storefrontId, args.storefrontId),
          isNull(storefrontCollectionItems.deletedAt),
          args.trashed
            ? eq(storefrontCollectionItems.status, "archived")
            : ne(storefrontCollectionItems.status, "archived"),
          eq(
            storefrontCollectionItemRevisions.version,
            args.expectedDraftVersion,
          ),
        ),
      )}`,
  );
}

/** Guard 2: the collection's accepted state is the one the write was judged on. */
function schemaGenerationGuard(
  db: Db,
  basis: Pick<
    CollectionWriteBasis,
    "storefrontId" | "collectionId" | "expectedSchemaGeneration"
  >,
) {
  return batchGuard(
    db,
    sql`EXISTS ${db
      .select({ one: sql`1` })
      .from(storefrontCollections)
      .where(
        and(
          eq(storefrontCollections.id, basis.collectionId),
          eq(storefrontCollections.storefrontId, basis.storefrontId),
          eq(
            storefrontCollections.schemaGeneration,
            basis.expectedSchemaGeneration,
          ),
          isNull(storefrontCollections.deletedAt),
        ),
      )}`,
  );
}

/**
 * Guard 3: the storefront's active Theme is still the one the declaration
 * was read from, at the same `source_generation`. Without it a declaration
 * changed between the read and the write would let a value through under
 * the declaration it no longer is.
 */
function sourceGenerationGuard(
  db: Db,
  basis: Pick<
    CollectionWriteBasis,
    "storefrontId" | "themeId" | "expectedSourceGeneration"
  >,
) {
  return batchGuard(
    db,
    sql`EXISTS ${db
      .select({ one: sql`1` })
      .from(storefrontThemes)
      .innerJoin(
        storefronts,
        and(
          eq(storefronts.id, storefrontThemes.storefrontId),
          eq(storefronts.activeThemeId, storefrontThemes.id),
        ),
      )
      .where(
        and(
          eq(storefrontThemes.id, basis.themeId),
          eq(storefrontThemes.storefrontId, basis.storefrontId),
          eq(storefrontThemes.sourceGeneration, basis.expectedSourceGeneration),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )}`,
  );
}

/**
 * Guard 3 for a judgement made with no active Theme: the storefront still
 * has none. An active Theme of its own that is not deleted is what
 * `sourceGenerationGuard` accepts; this is its complement.
 */
function noActiveThemeGuard(db: Db, storefrontId: string) {
  return batchGuard(
    db,
    sql`NOT EXISTS ${db
      .select({ one: sql`1` })
      .from(storefrontThemes)
      .innerJoin(
        storefronts,
        and(
          eq(storefronts.id, storefrontThemes.storefrontId),
          eq(storefronts.activeThemeId, storefrontThemes.id),
        ),
      )
      .where(
        and(
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )}`,
  );
}

/** The accepted declaration moving on, in the write's own batch, by CAS. */
function acceptStatements(
  db: Db,
  basis: CollectionWriteBasis,
  now: string,
): BatchItem<"sqlite">[] {
  if (!basis.accept) return [];
  return [
    db
      .update(storefrontCollections)
      .set({
        acceptedSchema: basis.accept.schema,
        acceptedSourceGeneration: basis.expectedSourceGeneration,
        schemaGeneration: basis.expectedSchemaGeneration + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(storefrontCollections.id, basis.collectionId),
          eq(storefrontCollections.storefrontId, basis.storefrontId),
          eq(
            storefrontCollections.schemaGeneration,
            basis.expectedSchemaGeneration,
          ),
          isNull(storefrontCollections.deletedAt),
        ),
      ),
  ];
}

const draftConflict = () =>
  new CollectionWriteError(
    COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    "The collection item draft was modified concurrently.",
  );

/**
 * Which guard refused. All three fail alike inside the batch, so the state
 * is read again to name the cause; a state that moved once more in between
 * can only turn one conflict into another, never into a write.
 */
async function guardRefusal(
  db: Db,
  basis: CollectionWriteBasis,
): Promise<CollectionWriteError> {
  const theme = firstOrNull(
    await db
      .select({ sourceGeneration: storefrontThemes.sourceGeneration })
      .from(storefrontThemes)
      .innerJoin(
        storefronts,
        and(
          eq(storefronts.id, storefrontThemes.storefrontId),
          eq(storefronts.activeThemeId, storefrontThemes.id),
        ),
      )
      .where(
        and(
          eq(storefrontThemes.id, basis.themeId),
          eq(storefrontThemes.storefrontId, basis.storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )
      .limit(1),
  );
  if (!theme || theme.sourceGeneration !== basis.expectedSourceGeneration) {
    return new CollectionWriteError(
      COLLECTION_SOURCE_GENERATION_MISMATCH,
      "The Theme source changed since the collection declaration was read.",
    );
  }
  const collection = firstOrNull(
    await db
      .select({ schemaGeneration: storefrontCollections.schemaGeneration })
      .from(storefrontCollections)
      .where(
        and(
          eq(storefrontCollections.id, basis.collectionId),
          eq(storefrontCollections.storefrontId, basis.storefrontId),
          isNull(storefrontCollections.deletedAt),
        ),
      )
      .limit(1),
  );
  if (
    !collection ||
    collection.schemaGeneration !== basis.expectedSchemaGeneration
  ) {
    return new CollectionWriteError(
      COLLECTION_SCHEMA_GENERATION_MISMATCH,
      "The collection's accepted declaration changed concurrently.",
    );
  }
  return draftConflict();
}

function runItemBatch(
  db: Db,
  basis: CollectionWriteBasis,
  statements: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
) {
  return runGuardedBatch(db, statements, {
    uniqueConstraints: [ITEM_VERSION_UNIQUE, ITEM_SLUG_UNIQUE],
    onRefusal: (refusal) => {
      if (refusal === ITEM_SLUG_UNIQUE) {
        return new CollectionWriteError(
          COLLECTION_ITEM_SLUG_TAKEN,
          "Another item of this collection already uses this slug.",
        );
      }
      if (refusal === ITEM_VERSION_UNIQUE) return draftConflict();
      return guardRefusal(db, basis);
    },
  });
}

const toCollectionRow = (row: CollectionRow): StorefrontCollectionRowDTO => ({
  id: row.id,
  key: row.key,
  acceptedSchema: row.acceptedSchema,
  acceptedSourceGeneration: row.acceptedSourceGeneration,
  schemaGeneration: row.schemaGeneration,
});

const draftRevision = alias(storefrontCollectionItemRevisions, "item_draft");
const publishedRevision = alias(
  storefrontCollectionItemRevisions,
  "item_published",
);

const itemSelection = {
  id: storefrontCollectionItems.id,
  collectionId: storefrontCollectionItems.collectionId,
  slug: storefrontCollectionItems.slug,
  status: storefrontCollectionItems.status,
  draftRevisionId: storefrontCollectionItems.draftRevisionId,
  createdAt: storefrontCollectionItems.createdAt,
  updatedAt: storefrontCollectionItems.updatedAt,
  version: draftRevision.version,
  data: draftRevision.data,
  publishedId: publishedRevision.id,
  publishedVersion: publishedRevision.version,
  publishedSlug: publishedRevision.slug,
  publishedRemoved: publishedRevision.removed,
};

type ItemSelection = {
  id: string;
  collectionId: string;
  slug: string;
  status: StorefrontCollectionItemStatus;
  draftRevisionId: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  data: CollectionItemData;
  publishedId: string | null;
  publishedVersion: number | null;
  publishedSlug: string | null;
  publishedRemoved: boolean | null;
};

function toSummary(
  row: ItemSelection,
  live: CollectionItemRevisionRef | null,
): StorefrontCollectionItemSummaryDTO {
  const published: CollectionItemRevisionRef | null =
    row.publishedId !== null &&
    row.publishedVersion !== null &&
    row.publishedSlug !== null
      ? {
          id: row.publishedId,
          version: row.publishedVersion,
          slug: row.publishedSlug,
          removed: Boolean(row.publishedRemoved),
        }
      : null;
  return {
    id: row.id,
    slug: row.slug,
    status: row.status,
    version: row.version,
    data: row.data,
    published,
    live,
    siteState: collectionItemSiteState(published, live),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function itemsQuery(db: Db) {
  return db
    .select(itemSelection)
    .from(storefrontCollectionItems)
    .innerJoin(
      draftRevision,
      and(
        eq(draftRevision.id, storefrontCollectionItems.draftRevisionId),
        eq(draftRevision.itemId, storefrontCollectionItems.id),
      ),
    )
    .leftJoin(
      publishedRevision,
      and(
        eq(publishedRevision.id, storefrontCollectionItems.publishedRevisionId),
        eq(publishedRevision.itemId, storefrontCollectionItems.id),
      ),
    );
}

/**
 * The revision the storefront's active release serves for each of `itemIds`:
 * what visitors see, which the row's own `published_revision_id` is not
 * (that is only what the next site publish will ship). Absent for an item no
 * active release pins.
 */
async function liveRevisions(
  db: Db,
  storefrontId: string,
  itemIds: readonly string[],
): Promise<Map<string, CollectionItemRevisionRef>> {
  const live = new Map<string, CollectionItemRevisionRef>();
  // D1 caps bound parameters per statement.
  for (let start = 0; start < itemIds.length; start += 50) {
    const rows = await db
      .select({
        itemId: storefrontContentPublicationItems.contentId,
        id: storefrontCollectionItemRevisions.id,
        version: storefrontCollectionItemRevisions.version,
        slug: storefrontCollectionItemRevisions.slug,
        removed: storefrontCollectionItemRevisions.removed,
      })
      .from(storefronts)
      .innerJoin(
        storefrontReleases,
        and(
          eq(storefrontReleases.id, storefronts.activeReleaseId),
          eq(storefrontReleases.storefrontId, storefronts.id),
        ),
      )
      .innerJoin(
        storefrontContentPublicationItems,
        eq(
          storefrontContentPublicationItems.publicationId,
          storefrontReleases.contentPublicationId,
        ),
      )
      .innerJoin(
        storefrontCollectionItemRevisions,
        and(
          eq(
            storefrontCollectionItemRevisions.id,
            storefrontContentPublicationItems.revisionId,
          ),
          eq(
            storefrontCollectionItemRevisions.itemId,
            storefrontContentPublicationItems.contentId,
          ),
        ),
      )
      .where(
        and(
          eq(storefronts.id, storefrontId),
          isNull(storefronts.deletedAt),
          isNull(storefrontReleases.deletedAt),
          isNull(storefrontContentPublicationItems.deletedAt),
          sql`${storefrontContentPublicationItems.itemType} = ${COLLECTION_ITEM_PUBLICATION_ITEM_TYPE}`,
          inArray(
            storefrontContentPublicationItems.contentId,
            itemIds.slice(start, start + 50),
          ),
        ),
      );
    for (const row of rows) {
      live.set(row.itemId, {
        id: row.id,
        version: row.version,
        slug: row.slug,
        removed: row.removed,
      });
    }
  }
  return live;
}

async function nextVersion(db: Db, itemId: string): Promise<number> {
  const row = firstOrNull(
    await db
      .select({ value: max(storefrontCollectionItemRevisions.version) })
      .from(storefrontCollectionItemRevisions)
      .where(eq(storefrontCollectionItemRevisions.itemId, itemId)),
  );
  return Number(row?.value ?? 0) + 1;
}

const itemOwned = (id: string, storefrontId: string) =>
  and(
    eq(storefrontCollectionItems.id, id),
    eq(storefrontCollectionItems.storefrontId, storefrontId),
    isNull(storefrontCollectionItems.deletedAt),
  );

export const storefrontCollectionItemDal = {
  async listCollections(
    storefrontId: string,
  ): Promise<StorefrontCollectionRowDTO[]> {
    const db = await getDb();
    const rows = await db
      .select()
      .from(storefrontCollections)
      .where(
        and(
          eq(storefrontCollections.storefrontId, storefrontId),
          isNull(storefrontCollections.deletedAt),
        ),
      )
      .orderBy(asc(storefrontCollections.key));
    return rows.map(toCollectionRow);
  },

  async findCollectionByKey(
    storefrontId: string,
    key: string,
  ): Promise<StorefrontCollectionRowDTO | null> {
    const db = await getDb();
    const row = firstOrNull(
      await db
        .select()
        .from(storefrontCollections)
        .where(
          and(
            eq(storefrontCollections.storefrontId, storefrontId),
            eq(storefrontCollections.key, key),
            isNull(storefrontCollections.deletedAt),
          ),
        )
        .limit(1),
    );
    return row ? toCollectionRow(row) : null;
  },

  /**
   * The collection's row, created on its first write with the declaration
   * read as its accepted one. Creating it is guarded by the Theme
   * `source_generation` that declaration was read at; a row another writer
   * made first is answered as it is, to be judged like any existing one.
   */
  async ensureCollection(data: {
    storefrontId: string;
    themeId: string;
    key: string;
    schema: JsonValue;
    expectedSourceGeneration: number;
  }): Promise<StorefrontCollectionRowDTO> {
    const existing = await this.findCollectionByKey(
      data.storefrontId,
      data.key,
    );
    if (existing) return existing;
    const db = await getDb();
    const now = new Date().toISOString();
    try {
      await runGuardedBatch(
        db,
        [
          sourceGenerationGuard(db, data),
          db.insert(storefrontCollections).values({
            id: crypto.randomUUID(),
            storefrontId: data.storefrontId,
            key: data.key,
            acceptedSchema: data.schema,
            acceptedSourceGeneration: data.expectedSourceGeneration,
            schemaGeneration: 1,
            createdAt: now,
            updatedAt: now,
          }),
        ],
        {
          uniqueConstraints: [COLLECTION_KEY_UNIQUE],
          onRefusal: (refusal) =>
            refusal === "guard"
              ? new CollectionWriteError(
                  COLLECTION_SOURCE_GENERATION_MISMATCH,
                  "The Theme source changed since the collection declaration was read.",
                )
              : new Error(COLLECTION_KEY_UNIQUE),
        },
      );
    } catch (error) {
      if (!(
        error instanceof Error && error.message === COLLECTION_KEY_UNIQUE
      )) {
        throw error;
      }
    }
    const created = await this.findCollectionByKey(data.storefrontId, data.key);
    if (!created) {
      throw new Error(
        "COLLECTION_ROW_MISSING: the collection row was not created.",
      );
    }
    return created;
  },

  async listItems(options: {
    storefrontId: string;
    collectionId: string;
    /** The trash (deleted items) instead of the collection's list. */
    trashed?: boolean;
    query?: string | null;
    sortBy: "slug" | "createdAt" | "updatedAt";
    sortOrder: "asc" | "desc";
    page: number;
    limit: number;
  }): Promise<{ items: StorefrontCollectionItemSummaryDTO[]; total: number }> {
    const db = await getDb();
    const conditions: SQL[] = [
      eq(storefrontCollectionItems.storefrontId, options.storefrontId),
      eq(storefrontCollectionItems.collectionId, options.collectionId),
      isNull(storefrontCollectionItems.deletedAt),
      options.trashed
        ? eq(storefrontCollectionItems.status, "archived")
        : ne(storefrontCollectionItems.status, "archived"),
    ];
    if (options.query?.trim()) {
      conditions.push(
        likeContains(storefrontCollectionItems.slug, options.query.trim()),
      );
    }
    const condition = and(...conditions);
    const column = {
      slug: storefrontCollectionItems.slugKey,
      createdAt: storefrontCollectionItems.createdAt,
      updatedAt: storefrontCollectionItems.updatedAt,
    }[options.sortBy];
    const direction = options.sortOrder === "asc" ? asc : desc;
    const [counts, rows] = await Promise.all([
      db
        .select({ value: count() })
        .from(storefrontCollectionItems)
        .where(condition),
      itemsQuery(db)
        .where(condition)
        // The id settles equal sort values, so a page never depends on the
        // order the database happened to return rows in.
        .orderBy(direction(column), asc(storefrontCollectionItems.id))
        .limit(options.limit)
        .offset((options.page - 1) * options.limit),
    ]);
    const live = await liveRevisions(
      db,
      options.storefrontId,
      rows.map((row) => row.id),
    );
    return {
      items: rows.map((row) => toSummary(row, live.get(row.id) ?? null)),
      total: Number(counts[0]?.value ?? 0),
    };
  },

  /** One item of this storefront with its draft; null when it is not. */
  async findItem(
    id: string,
    storefrontId: string,
  ): Promise<StorefrontCollectionItemDTO | null> {
    const db = await getDb();
    const row = firstOrNull(
      await itemsQuery(db).where(itemOwned(id, storefrontId)).limit(1),
    );
    if (!row) return null;
    const collection = firstOrNull(
      await db
        .select({ key: storefrontCollections.key })
        .from(storefrontCollections)
        .where(
          and(
            eq(storefrontCollections.id, row.collectionId),
            eq(storefrontCollections.storefrontId, storefrontId),
            isNull(storefrontCollections.deletedAt),
          ),
        )
        .limit(1),
    );
    if (!collection) return null;
    const live = await liveRevisions(db, storefrontId, [row.id]);
    const summary = toSummary(row, live.get(row.id) ?? null);
    return {
      ...summary,
      collectionId: row.collectionId,
      collectionKey: collection.key,
      hasUnpublishedChanges:
        summary.published !== null &&
        !summary.published.removed &&
        summary.published.id !== row.draftRevisionId,
    };
  },

  /**
   * The other item of the collection that holds `slugKey`, if any. An item
   * in the trash holds none: its slug was freed when it was deleted, which
   * is also what the unique index says.
   */
  async slugKeyTaken(
    collectionId: string,
    slugKey: string,
    excludeId?: string,
  ): Promise<{ id: string; status: StorefrontCollectionItemStatus } | null> {
    const db = await getDb();
    const row = firstOrNull(
      await db
        .select({
          id: storefrontCollectionItems.id,
          status: storefrontCollectionItems.status,
        })
        .from(storefrontCollectionItems)
        .where(
          and(
            eq(storefrontCollectionItems.collectionId, collectionId),
            eq(storefrontCollectionItems.slugKey, slugKey),
            isNull(storefrontCollectionItems.deletedAt),
            ne(storefrontCollectionItems.status, "archived"),
            ...(excludeId ? [ne(storefrontCollectionItems.id, excludeId)] : []),
          ),
        )
        .limit(1),
    );
    return row ?? null;
  },

  /**
   * The field values "in use" in a collection (design B3): every item's
   * current draft and current published revision, and the revisions the
   * active release pins. History beyond those is not read.
   *
   * An item in the trash (`archived`) counts: a restore brings its draft
   * back as it is, so a declaration its values do not fit must not be
   * accepted while it can still be restored. A purged item
   * (`deleted_at`) cannot come back and is not counted.
   */
  async listRevisionDataInUse(
    storefrontId: string,
    collectionId: string,
  ): Promise<Array<{ itemId: string; data: CollectionItemData }>> {
    const db = await getDb();
    const owned = and(
      eq(storefrontCollectionItems.storefrontId, storefrontId),
      eq(storefrontCollectionItems.collectionId, collectionId),
      isNull(storefrontCollectionItems.deletedAt),
    );
    const selection = {
      itemId: storefrontCollectionItems.id,
      data: storefrontCollectionItemRevisions.data,
    };
    const [drafts, published, pinned] = await Promise.all([
      db
        .select(selection)
        .from(storefrontCollectionItems)
        .innerJoin(
          storefrontCollectionItemRevisions,
          eq(
            storefrontCollectionItemRevisions.id,
            storefrontCollectionItems.draftRevisionId,
          ),
        )
        .where(owned),
      db
        .select(selection)
        .from(storefrontCollectionItems)
        .innerJoin(
          storefrontCollectionItemRevisions,
          eq(
            storefrontCollectionItemRevisions.id,
            storefrontCollectionItems.publishedRevisionId,
          ),
        )
        .where(owned),
      db
        .select(selection)
        .from(storefronts)
        .innerJoin(
          storefrontReleases,
          and(
            eq(storefrontReleases.id, storefronts.activeReleaseId),
            eq(storefrontReleases.storefrontId, storefronts.id),
          ),
        )
        .innerJoin(
          storefrontContentPublicationItems,
          eq(
            storefrontContentPublicationItems.publicationId,
            storefrontReleases.contentPublicationId,
          ),
        )
        .innerJoin(
          storefrontCollectionItems,
          eq(
            storefrontCollectionItems.id,
            storefrontContentPublicationItems.contentId,
          ),
        )
        .innerJoin(
          storefrontCollectionItemRevisions,
          and(
            eq(
              storefrontCollectionItemRevisions.id,
              storefrontContentPublicationItems.revisionId,
            ),
            eq(
              storefrontCollectionItemRevisions.itemId,
              storefrontCollectionItems.id,
            ),
          ),
        )
        .where(
          and(
            eq(storefronts.id, storefrontId),
            isNull(storefronts.deletedAt),
            isNull(storefrontReleases.deletedAt),
            isNull(storefrontContentPublicationItems.deletedAt),
            sql`${storefrontContentPublicationItems.itemType} = ${COLLECTION_ITEM_PUBLICATION_ITEM_TYPE}`,
            owned,
          ),
        ),
    ]);
    return [...drafts, ...published, ...pinned];
  },

  /**
   * A new item with its first revision. `publish` marks that revision as
   * published in the same write. One batch behind the declaration guards;
   * the `slug_key` unique index refuses a slug another item holds.
   */
  async createItem(data: {
    id: string;
    basis: CollectionWriteBasis;
    slug: string;
    slugKey: string;
    data: CollectionItemData;
    publish: boolean;
    createdBy: string;
  }): Promise<{ id: string; version: number }> {
    const db = await getDb();
    const revisionId = crypto.randomUUID();
    const now = new Date().toISOString();
    await runItemBatch(db, data.basis, [
      sourceGenerationGuard(db, data.basis),
      schemaGenerationGuard(db, data.basis),
      db.insert(storefrontCollectionItems).values({
        id: data.id,
        storefrontId: data.basis.storefrontId,
        collectionId: data.basis.collectionId,
        slug: data.slug,
        slugKey: data.slugKey,
        status: data.publish ? "published" : "draft",
        draftRevisionId: revisionId,
        publishedRevisionId: data.publish ? revisionId : null,
        createdBy: data.createdBy,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(storefrontCollectionItemRevisions).values({
        id: revisionId,
        itemId: data.id,
        version: 1,
        slug: data.slug,
        data: data.data,
        removed: false,
        createdBy: data.createdBy,
        createdAt: now,
        publishedAt: data.publish ? now : null,
      }),
      ...acceptStatements(db, data.basis, now),
    ]);
    return { id: data.id, version: 1 };
  },

  /**
   * A new draft revision of an item, optionally marked as published.
   *
   * Like every Page draft write: the caller names the draft `version` it
   * read; it is compared here and again inside the batch. The other two
   * guards are the declaration's (`CollectionWriteBasis`). Null when the
   * item is not this storefront's collection's.
   */
  async saveItem(data: {
    id: string;
    basis: CollectionWriteBasis;
    slug: string;
    slugKey: string;
    data: CollectionItemData;
    publish: boolean;
    expectedDraftVersion: number;
    createdBy: string;
  }): Promise<{ version: number } | null> {
    const current = await this.findItem(data.id, data.basis.storefrontId);
    if (!current || current.collectionId !== data.basis.collectionId) {
      return null;
    }
    if (current.version !== data.expectedDraftVersion) throw draftConflict();
    const db = await getDb();
    const revisionId = crypto.randomUUID();
    const version = await nextVersion(db, data.id);
    const now = new Date().toISOString();
    await runItemBatch(db, data.basis, [
      itemDraftGuard(db, {
        id: data.id,
        storefrontId: data.basis.storefrontId,
        expectedDraftVersion: data.expectedDraftVersion,
        trashed: false,
      }),
      sourceGenerationGuard(db, data.basis),
      schemaGenerationGuard(db, data.basis),
      db.insert(storefrontCollectionItemRevisions).values({
        id: revisionId,
        itemId: data.id,
        version,
        slug: data.slug,
        data: data.data,
        removed: false,
        createdBy: data.createdBy,
        createdAt: now,
        publishedAt: data.publish ? now : null,
      }),
      db
        .update(storefrontCollectionItems)
        .set({
          slug: data.slug,
          slugKey: data.slugKey,
          status: data.publish ? "published" : current.status,
          draftRevisionId: revisionId,
          publishedRevisionId: data.publish ? revisionId : undefined,
          updatedAt: now,
        })
        .where(itemOwned(data.id, data.basis.storefrontId)),
      ...acceptStatements(db, data.basis, now),
    ]);
    return { version };
  },

  /**
   * Unpublish: a tombstone revision (`removed`, the slug it had, no data)
   * that the row's published pointer moves to (design B2). Clearing the
   * pointer instead would be read back as "carry what is live" and the item
   * would never leave the site. A new tombstone is written every time: after
   * a rollback an earlier one no longer takes the item down.
   *
   * `archive` is deletion: the same tombstone when the item was ever marked
   * as published, and the row set to `archived`, which is the trash. Nothing
   * is removed, and the slug is free at once: neither the unique index nor
   * `slugKeyTaken` counts an archived row. `restoreItem` and `purgeItem`
   * take it out of the trash.
   *
   * The draft is not moved. Null when the item is not this storefront's
   * collection's; `not-published` when there is nothing to unpublish.
   */
  async unpublishItem(data: {
    id: string;
    basis: CollectionWriteBasis;
    archive: boolean;
    expectedDraftVersion: number;
    createdBy: string;
  }): Promise<
    | null
    | { kind: "not-published" }
    | { kind: "unpublished" | "archived"; tombstoneVersion: number | null }
  > {
    const current = await this.findItem(data.id, data.basis.storefrontId);
    if (!current || current.collectionId !== data.basis.collectionId) {
      return null;
    }
    if (current.version !== data.expectedDraftVersion) throw draftConflict();
    const everMarked = current.published !== null;
    if (!everMarked && !data.archive) return { kind: "not-published" };
    const db = await getDb();
    const now = new Date().toISOString();
    const tombstoneId = everMarked ? crypto.randomUUID() : null;
    const tombstoneVersion = everMarked ? await nextVersion(db, data.id) : null;
    await runItemBatch(db, data.basis, [
      itemDraftGuard(db, {
        id: data.id,
        storefrontId: data.basis.storefrontId,
        expectedDraftVersion: data.expectedDraftVersion,
        trashed: false,
      }),
      sourceGenerationGuard(db, data.basis),
      schemaGenerationGuard(db, data.basis),
      ...(tombstoneId !== null && tombstoneVersion !== null
        ? [
            db.insert(storefrontCollectionItemRevisions).values({
              id: tombstoneId,
              itemId: data.id,
              version: tombstoneVersion,
              slug: current.published?.slug ?? current.slug,
              data: {},
              removed: true,
              createdBy: data.createdBy,
              createdAt: now,
              publishedAt: now,
            }),
          ]
        : []),
      db
        .update(storefrontCollectionItems)
        .set({
          status: data.archive ? "archived" : "unpublished",
          publishedRevisionId: tombstoneId ?? undefined,
          updatedAt: now,
        })
        .where(itemOwned(data.id, data.basis.storefrontId)),
      ...acceptStatements(db, data.basis, now),
    ]);
    return {
      kind: data.archive ? "archived" : "unpublished",
      tombstoneVersion,
    };
  },

  /**
   * Takes an item out of the trash, as it was deleted: its draft, and its
   * published mark where the delete left it. That is a tombstone for an item
   * that was ever marked as published (`unpublished`), so a restore puts
   * nothing back on the site by itself; the author publishes it again.
   *
   * The slug it had may have been taken since. The unique index refuses the
   * batch then (`COLLECTION_ITEM_SLUG_TAKEN`) and nothing is renamed for the
   * author: `slug` is the new one they chose, frozen in a new draft revision
   * like any rename.
   *
   * Null when the item is not this storefront's collection's.
   */
  async restoreItem(data: {
    id: string;
    basis: CollectionWriteBasis;
    expectedDraftVersion: number;
    slug?: { slug: string; slugKey: string };
    createdBy: string;
  }): Promise<{
    status: Extract<StorefrontCollectionItemStatus, "draft" | "unpublished">;
    version: number;
  } | null> {
    const current = await this.findItem(data.id, data.basis.storefrontId);
    if (!current || current.collectionId !== data.basis.collectionId) {
      return null;
    }
    if (current.version !== data.expectedDraftVersion) throw draftConflict();
    const db = await getDb();
    const now = new Date().toISOString();
    const renamed =
      data.slug && data.slug.slug !== current.slug ? data.slug : null;
    const revisionId = renamed ? crypto.randomUUID() : null;
    const version = renamed ? await nextVersion(db, data.id) : current.version;
    const status = current.published ? "unpublished" : "draft";
    await runItemBatch(db, data.basis, [
      itemDraftGuard(db, {
        id: data.id,
        storefrontId: data.basis.storefrontId,
        expectedDraftVersion: data.expectedDraftVersion,
        trashed: true,
      }),
      sourceGenerationGuard(db, data.basis),
      schemaGenerationGuard(db, data.basis),
      ...(renamed && revisionId
        ? [
            db.insert(storefrontCollectionItemRevisions).values({
              id: revisionId,
              itemId: data.id,
              version,
              slug: renamed.slug,
              data: current.data,
              removed: false,
              createdBy: data.createdBy,
              createdAt: now,
              publishedAt: null,
            }),
          ]
        : []),
      db
        .update(storefrontCollectionItems)
        .set({
          status,
          ...(renamed && revisionId
            ? {
                slug: renamed.slug,
                slugKey: renamed.slugKey,
                draftRevisionId: revisionId,
              }
            : {}),
          updatedAt: now,
        })
        .where(itemOwned(data.id, data.basis.storefrontId)),
      ...acceptStatements(db, data.basis, now),
    ]);
    return { status, version };
  },

  /**
   * Deletes an item in the trash for good: no list, no read and no write of
   * the admin reaches it again, and the next site publish carries nothing of
   * it (`resolveForTheme` leaves out a deleted row, as it does a deleted
   * Page's).
   *
   * The row and its revisions stay stored, behind `deleted_at`. A release
   * that sealed one of them still reads it, so rolling back to that release
   * serves the site as it was; the admin's data is not brought back by a
   * rollback.
   *
   * Null when the item is not this storefront's collection's.
   */
  async purgeItem(data: {
    id: string;
    basis: CollectionWriteBasis;
    expectedDraftVersion: number;
  }): Promise<true | null> {
    const current = await this.findItem(data.id, data.basis.storefrontId);
    if (!current || current.collectionId !== data.basis.collectionId) {
      return null;
    }
    if (current.version !== data.expectedDraftVersion) throw draftConflict();
    const db = await getDb();
    const now = new Date().toISOString();
    await runItemBatch(db, data.basis, [
      itemDraftGuard(db, {
        id: data.id,
        storefrontId: data.basis.storefrontId,
        expectedDraftVersion: data.expectedDraftVersion,
        trashed: true,
      }),
      sourceGenerationGuard(db, data.basis),
      schemaGenerationGuard(db, data.basis),
      db
        .update(storefrontCollectionItems)
        .set({ deletedAt: now, updatedAt: now })
        .where(itemOwned(data.id, data.basis.storefrontId)),
      ...acceptStatements(db, data.basis, now),
    ]);
    return true;
  },

  /**
   * Soft-deletes a collection the Theme no longer declares, with its items
   * (design B4 rule 3).
   *
   * "No longer declares" was judged from the active Theme's workspace at one
   * `source_generation`, and that is what the batch re-checks, like every
   * other write here (design B1, guard 3): the same Theme is still the
   * active one at that generation, so its declaration file is the one that
   * was read and the collection is still undeclared. `theme` is null when
   * it was judged with no active Theme; the batch then requires there still
   * to be none. Without this a declaration restored between the judgement
   * and the batch would lose a collection the Theme declares.
   *
   * Also by CAS on the collection's `schema_generation`. False when either
   * moved or the row is not this storefront's; nothing is written then.
   */
  async softDeleteCollection(data: {
    storefrontId: string;
    collectionId: string;
    expectedSchemaGeneration: number;
    theme: { themeId: string; expectedSourceGeneration: number } | null;
  }): Promise<boolean> {
    const db = await getDb();
    const now = new Date().toISOString();
    try {
      await runGuardedBatch(
        db,
        [
          data.theme
            ? sourceGenerationGuard(db, {
                storefrontId: data.storefrontId,
                themeId: data.theme.themeId,
                expectedSourceGeneration: data.theme.expectedSourceGeneration,
              })
            : noActiveThemeGuard(db, data.storefrontId),
          schemaGenerationGuard(db, data),
          db
            .update(storefrontCollectionItems)
            .set({ deletedAt: now, updatedAt: now })
            .where(
              and(
                eq(storefrontCollectionItems.collectionId, data.collectionId),
                eq(storefrontCollectionItems.storefrontId, data.storefrontId),
                isNull(storefrontCollectionItems.deletedAt),
              ),
            ),
          db
            .update(storefrontCollections)
            .set({
              deletedAt: now,
              updatedAt: now,
              schemaGeneration: data.expectedSchemaGeneration + 1,
            })
            .where(
              and(
                eq(storefrontCollections.id, data.collectionId),
                eq(storefrontCollections.storefrontId, data.storefrontId),
                eq(
                  storefrontCollections.schemaGeneration,
                  data.expectedSchemaGeneration,
                ),
                isNull(storefrontCollections.deletedAt),
              ),
            ),
        ],
        { uniqueConstraints: [], onRefusal: () => new Error("REFUSED") },
      );
    } catch (error) {
      if (error instanceof Error && error.message === "REFUSED") return false;
      throw error;
    }
    return true;
  },
};
