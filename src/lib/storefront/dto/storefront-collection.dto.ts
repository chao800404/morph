import type { JsonValue } from "@/db/json";
import type { StorefrontCollectionItemStatus } from "@/db/storefront.schema";

export type CollectionItemData = Record<string, JsonValue>;

/** One revision of an item, as far as the admin needs to tell them apart. */
export type CollectionItemRevisionRef = {
  id: string;
  version: number;
  /** The slug frozen in that revision. */
  slug: string;
  /** A tombstone: the revision an unpublish wrote. */
  removed: boolean;
};

/**
 * Where an item stands between the workspace and the live site (design §10
 * decision 1: publishing one item only marks it; it goes live with the next
 * site publish).
 *
 * - `draft`: never marked as published; not on the site.
 * - `pending-publish`: marked as published at a revision the live site does
 *   not serve yet ("已標記為發布，尚未上線").
 * - `live`: the live site serves the revision marked as published.
 * - `pending-unpublish`: marked as unpublished while the live site still
 *   serves it; it leaves with the next site publish.
 * - `unpublished`: marked as unpublished and not on the live site.
 */
export type CollectionItemSiteState =
  "draft" | "pending-publish" | "live" | "pending-unpublish" | "unpublished";

export type StorefrontCollectionItemSummaryDTO = {
  id: string;
  slug: string;
  status: StorefrontCollectionItemStatus;
  /** The draft revision's `version`: what every write names (OCC). */
  version: number;
  /** The draft's field values. */
  data: CollectionItemData;
  /** What the row marks for the next site publish; null when never marked. */
  published: CollectionItemRevisionRef | null;
  /** What the active release serves; null when it serves nothing of it. */
  live: CollectionItemRevisionRef | null;
  siteState: CollectionItemSiteState;
  createdAt: string;
  updatedAt: string;
};

export type StorefrontCollectionItemDTO = StorefrontCollectionItemSummaryDTO & {
  collectionId: string;
  collectionKey: string;
  /** Whether the draft differs from what is marked as published. */
  hasUnpublishedChanges: boolean;
};

export type StorefrontCollectionRowDTO = {
  id: string;
  key: string;
  acceptedSchema: JsonValue;
  acceptedSourceGeneration: number;
  schemaGeneration: number;
};

export function collectionItemSiteState(
  published: CollectionItemRevisionRef | null,
  live: CollectionItemRevisionRef | null,
): CollectionItemSiteState {
  const marked = published && !published.removed ? published : null;
  const served = live && !live.removed ? live : null;
  if (marked) return served?.id === marked.id ? "live" : "pending-publish";
  if (!published) return served ? "live" : "draft";
  return served ? "pending-unpublish" : "unpublished";
}
