import type { JsonValue } from "@/db/json";
import type { StorefrontCollectionItemStatus } from "@/db/storefront.schema";
import type { ThemeContentFieldDefinition } from "../theme-content-capabilities";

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

/**
 * What Design shows on an Astro page for its collection and JSON sources
 * (collections v1 PR 3; `storefrontCollectionService.designEntry`).
 */
export type CollectionDesignEntryDTO = {
  status: "read";
  /** The Theme source generation everything here was read at. */
  sourceGeneration: number;
  routeFile: string;
  /** JSON files of the Theme's `src/` the page shows values of. */
  jsonFiles: string[];
  /** Why a collection or JSON value on the page can only be edited in Code. */
  codeOnly: string[];
  /** Why the page's entry is not offered; null when there is nothing to say. */
  entryNotice: string | null;
  entry: {
    collection: string;
    label: string;
    /** The slug at this address. */
    slug: string;
    writable: boolean;
    readOnlyReason: string | null;
    /** The declared fields the page provably shows, in declared order. */
    fields: { key: string; definition: ThemeContentFieldDefinition }[];
    /** Null when no item of the collection has this slug. */
    item: {
      id: string;
      /** The draft revision's `version`: what a write names (OCC). */
      version: number;
      status: StorefrontCollectionItemStatus;
      siteState: CollectionItemSiteState;
      /** The draft values of `fields`. */
      data: CollectionItemData;
    } | null;
  } | null;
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
