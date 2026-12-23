import {
  resolvePublishedThemeMediaUrl,
  resolveThemeMediaInSlotValues,
  type ThemeMediaUrlResolver,
} from "@/lib/storefront/theme-media";
import type { CollectionsDeclarationResult } from "./collection-declaration";
import { normalizeCollectionSlug } from "./collection-slug";
import type {
  StorefrontCollectionEntry,
  StorefrontCollectionsContent,
} from "./collection-read";

/**
 * From stored collection item revisions to what a Theme reads (collections
 * v1 design, B2 "投影").
 *
 * One function, `projectCollectionEntries`, for every place that turns item
 * revisions into readable entries: sealing a build's content, the publish
 * check that compares a build's seal with the release being made (W8), Core's
 * request-time answer, and the Live Preview's draft answer. Each passes the
 * declaration of the source it answers for: a build's and a release's is the
 * build's source revision, never the workspace; the Live Preview's is the
 * workspace draft.
 */

/** One item revision a publication (or a draft read) selected. */
export type CollectionEntrySource = Readonly<{
  itemId: string;
  revisionId: string;
  /** The collection's declaration key. */
  collection: string;
  /** The slug frozen in the revision. */
  slug: string;
  /** A tombstone: the revision an unpublish wrote. */
  removed: boolean;
  data: Readonly<Record<string, unknown>>;
  /** When the item (not the revision) was created: the list order. */
  createdAt: string;
}>;

/** The most published entries one collection may hold in a site publish. */
export const COLLECTION_PUBLISHED_ITEM_LIMIT = 100;
/** The most the projected collection data of one site publish may weigh. */
export const COLLECTION_SEALED_DATA_MAX_BYTES = 5 * 1024 * 1024;

export const COLLECTION_PUBLISHED_LIMIT_EXCEEDED =
  "COLLECTION_PUBLISHED_LIMIT_EXCEEDED";
export const COLLECTION_SEALED_DATA_TOO_LARGE =
  "COLLECTION_SEALED_DATA_TOO_LARGE";
export const COLLECTION_PUBLISH_SLUG_DUPLICATE =
  "COLLECTION_PUBLISH_SLUG_DUPLICATE";

/**
 * The entries a reader sees: every selected revision but the tombstones.
 * The one place `removed` is judged; no reader tests it for itself.
 */
export function publishedCollectionEntries<
  T extends Readonly<{ removed: boolean }>,
>(entries: readonly T[]): T[] {
  return entries.filter((entry) => !entry.removed);
}

/** Code point order: the same on every runtime, whatever its locale. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * A collection's one order (design §10 decision 3): when the item was
 * created, then its slug. Slugs are unique within a collection, so the order
 * never depends on the order the database returned rows in.
 */
export function compareCollectionEntries(
  left: Pick<CollectionEntrySource, "createdAt" | "slug">,
  right: Pick<CollectionEntrySource, "createdAt" | "slug">,
): number {
  return (
    compareText(left.createdAt, right.createdAt) ||
    compareText(left.slug, right.slug)
  );
}

/**
 * Each validly declared collection's entries, as a Theme reads them.
 *
 * - A key for every valid declared collection, `[]` when it has no entry. A
 *   collection the declaration does not (validly) declare has no key, so a
 *   read of it is refused, and its stored items are left out.
 * - Tombstones are left out (`publishedCollectionEntries`).
 * - `data` keeps only the declared fields, in the declaration's order (and a
 *   list's rows only their declared members, in theirs), so a
 *   value written under a newer declaration never reaches a build of an
 *   older source, and two projections of the same revisions are equal byte
 *   for byte.
 * - Media values become the address the reader can load, as in page content
 *   (`resolveUrl`; a published site's by default).
 */
export function projectCollectionEntries(
  entries: readonly CollectionEntrySource[],
  declaration: CollectionsDeclarationResult,
  resolveUrl: ThemeMediaUrlResolver = resolvePublishedThemeMediaUrl,
): StorefrontCollectionsContent {
  const projected: Record<string, StorefrontCollectionEntry[]> = {};
  for (const [key, selected] of Object.entries(
    selectDeclaredCollectionData(entries, declaration),
  )) {
    projected[key] = selected.map((entry) => ({
      slug: entry.slug,
      data: resolveThemeMediaInSlotValues(entry.data, resolveUrl),
    }));
  }
  return projected;
}

/**
 * The projection before media is resolved: each validly declared
 * collection's visible entries, in list order, with the stored values of
 * their declared fields (a media value still names its asset). What
 * `projectCollectionEntries` resolves, and what a reader that needs the
 * assets themselves reads (visitor media authorisation), so the two can
 * never disagree about which values are published.
 */
export function selectDeclaredCollectionData(
  entries: readonly CollectionEntrySource[],
  declaration: CollectionsDeclarationResult,
): Record<string, { slug: string; data: Record<string, unknown> }[]> {
  const projected: Record<
    string,
    { slug: string; data: Record<string, unknown> }[]
  > = {};
  const visible = publishedCollectionEntries(entries);
  for (const declared of declaration.collections) {
    if (declared.status !== "valid") continue;
    const fields = Object.keys(declared.declaration.fields);
    // A list's rows keep their declared members only, as an entry keeps its
    // declared fields: a member written under a newer declaration never
    // reaches a build of an older source.
    const rowFields = new Map<string, readonly string[]>();
    for (const [field, definition] of Object.entries(
      declared.declaration.fields,
    )) {
      if (definition.type === "array" && definition.fields) {
        rowFields.set(field, Object.keys(definition.fields));
      }
    }
    projected[declared.key] = visible
      .filter((entry) => entry.collection === declared.key)
      .sort(compareCollectionEntries)
      .map((entry) => {
        const data: Record<string, unknown> = {};
        for (const field of fields) {
          if (
            Object.prototype.hasOwnProperty.call(entry.data, field) &&
            entry.data[field] !== undefined
          ) {
            const value = entry.data[field];
            const members = rowFields.get(field);
            data[field] =
              members && Array.isArray(value)
                ? value.map((row: unknown) => {
                    if (!row || typeof row !== "object" || Array.isArray(row)) {
                      return row;
                    }
                    const kept: Record<string, unknown> = {};
                    for (const member of members) {
                      if (
                        Object.prototype.hasOwnProperty.call(row, member) &&
                        (row as Record<string, unknown>)[member] !== undefined
                      ) {
                        kept[member] = (row as Record<string, unknown>)[member];
                      }
                    }
                    return kept;
                  })
                : value;
          }
        }
        return { slug: entry.slug, data };
      });
  }
  return projected;
}

/**
 * Refuses collection data a site publish may not carry (design §10 decision
 * 5): more than `COLLECTION_PUBLISHED_ITEM_LIMIT` published entries in one
 * collection, or more projected data than `COLLECTION_SEALED_DATA_MAX_BYTES`.
 * Thrown before anything is sealed or released, so nothing is published in
 * part.
 *
 * Nor may it carry two published entries of one collection under the same
 * slug key: one address would have two answers. The admin keeps slugs
 * unique among the items it lists, but an item in the trash gives its slug
 * up, and a rollback can put that item back on the site while another one
 * holds the slug. Refused, never resolved here: which of the two stays is
 * the author's to say.
 */
export function assertCollectionPublishLimits(
  collections: StorefrontCollectionsContent,
): void {
  for (const [key, entries] of Object.entries(collections)) {
    const slugs = new Map<string, string>();
    for (const entry of entries) {
      const normalized = normalizeCollectionSlug(entry.slug);
      const slugKey = normalized.ok ? normalized.slugKey : entry.slug;
      const first = slugs.get(slugKey);
      if (first !== undefined) {
        throw new Error(
          `${COLLECTION_PUBLISH_SLUG_DUPLICATE}: Collection "${key}" has two items to publish with the same slug "${first}". One of them may be in the trash and live again after a rollback. Rename one, or unpublish one (restore an item in the trash first, then unpublish or delete it), and publish again. Nothing was published.`,
        );
      }
      slugs.set(slugKey, entry.slug);
    }
    if (entries.length > COLLECTION_PUBLISHED_ITEM_LIMIT) {
      throw new Error(
        `${COLLECTION_PUBLISHED_LIMIT_EXCEEDED}: Collection "${key}" has ${entries.length} published items; one site publish takes at most ${COLLECTION_PUBLISHED_ITEM_LIMIT} per collection. Unpublish some items first. Nothing was published.`,
      );
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(collections)).length;
  if (bytes > COLLECTION_SEALED_DATA_MAX_BYTES) {
    throw new Error(
      `${COLLECTION_SEALED_DATA_TOO_LARGE}: The published collection data is ${bytes} bytes; one site publish takes at most ${COLLECTION_SEALED_DATA_MAX_BYTES} bytes. Nothing was published.`,
    );
  }
}

/**
 * The collection part of what a build's seal and a publish compare (W8) and
 * of a build's `inputHash`: the projected entries, collections in key order.
 * Entry order is the list order, which the build read too.
 */
export function serializeThemeBuildCollections(
  collections: StorefrontCollectionsContent | undefined,
): string {
  const source = collections ?? {};
  return JSON.stringify(
    Object.keys(source)
      .sort(compareText)
      .map((key) => [key, source[key]]),
  );
}
