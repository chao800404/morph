import { getDb } from "@/db";
import {
  storefrontCollectionItemRevisions,
  storefrontCollectionItems,
  storefrontCollections,
} from "@/db/storefront.schema";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { CollectionEntrySource } from "../collections/collection-projection";

/**
 * The draft side of collection reads: what a Live Preview shows (collections
 * v1 design, B2 "Live Preview 讀草稿").
 *
 * Nothing here is read by a build, a publish or a published site: those read
 * a publication's sealed revisions (`storefrontContentPublicationDal`), and
 * have no branch that falls back to a draft.
 */
export const storefrontCollectionDraftDal = {
  /**
   * The current draft revision of every item that is not archived, in the
   * storefront's collections that are not deleted: published or not, and an
   * unpublished item's draft too (its tombstone is its published revision,
   * never its draft).
   */
  async listDraftEntries(
    storefrontId: string,
  ): Promise<CollectionEntrySource[]> {
    const db = await getDb();
    const rows = await db
      .select({
        itemId: storefrontCollectionItems.id,
        revisionId: storefrontCollectionItemRevisions.id,
        collection: storefrontCollections.key,
        slug: storefrontCollectionItemRevisions.slug,
        removed: storefrontCollectionItemRevisions.removed,
        data: storefrontCollectionItemRevisions.data,
        createdAt: storefrontCollectionItems.createdAt,
      })
      .from(storefrontCollectionItems)
      .innerJoin(
        storefrontCollections,
        and(
          eq(storefrontCollections.id, storefrontCollectionItems.collectionId),
          eq(storefrontCollections.storefrontId, storefrontId),
          isNull(storefrontCollections.deletedAt),
        ),
      )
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
          eq(storefrontCollectionItems.storefrontId, storefrontId),
          isNull(storefrontCollectionItems.deletedAt),
          ne(storefrontCollectionItems.status, "archived"),
        ),
      );
    return rows.map((row) => ({
      itemId: row.itemId,
      revisionId: row.revisionId,
      collection: row.collection,
      slug: row.slug,
      removed: Boolean(row.removed),
      data: row.data,
      createdAt: row.createdAt,
    }));
  },
};
