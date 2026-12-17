/**
 * The collection reads of `/_morph/content`, beside the page reads
 * (`storefront-content-read.ts`; collections v1 design §3).
 *
 * Wire format (the SDK's `morph.collections.list(name)` and
 * `morph.collections.get(name, slug)`):
 *
 * - `?collection=cases`: every entry of the collection, in its one order.
 *   Answered `{ collection: "cases", entries: [{ slug, data }, …] }`.
 * - `?collection=cases&entry=<slug>`: one entry by its slug. Answered
 *   `{ collection: "cases", entry: { slug, data } }`, or `entry: null` when
 *   the collection holds no such entry.
 *
 * The echoed `collection` is the version marker, as `scope` is for the scoped
 * page reads: an answerer from before collection reads ignores the parameter
 * and answers the content of `/`, which the SDK refuses (`invalid_response`)
 * rather than read as an empty collection.
 *
 * A collection the source does not declare is refused, never answered empty:
 * an empty list is what a declared collection with no entry answers.
 *
 * Every function here is self-contained, using nothing outside itself (no
 * inner functions either), so the content servers that run outside Core (the
 * preview's dev server, a build's content servers) embed it by source
 * (`toString`) and answer exactly as Core does.
 */

export type StorefrontCollectionRead = Readonly<{
  collection: string;
  /** Present for a read of one entry: its slug, NFC. */
  entry?: string;
}>;

/** One entry as a Theme reads it: its slug and its declared field values. */
export type StorefrontCollectionEntry = Readonly<{
  slug: string;
  data: Readonly<Record<string, unknown>>;
}>;

/** Each declared collection's entries, in the order a list answers them. */
export type StorefrontCollectionsContent = Readonly<
  Record<string, readonly StorefrontCollectionEntry[]>
>;

/**
 * What a content read's query asks of a collection: `null` when it is not a
 * collection read (no `collection` parameter), the read, or `"invalid"` for a
 * collection read that cannot be answered.
 *
 * One `collection`, a declaration key; no page parameter beside it (`path`,
 * `scope`, `layout`), so one request is never two reads; at most one `entry`,
 * a slug of 1 to 255 UTF-8 bytes, compared in NFC as it is stored.
 */
export function storefrontCollectionRead(
  params: URLSearchParams,
): StorefrontCollectionRead | "invalid" | null {
  const collections = params.getAll("collection");
  if (collections.length === 0) {
    return params.has("entry") ? "invalid" : null;
  }
  if (collections.length !== 1) return "invalid";
  const collection = collections[0];
  if (
    typeof collection !== "string" ||
    !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(collection)
  ) {
    return "invalid";
  }
  if (params.has("path") || params.has("scope") || params.has("layout")) {
    return "invalid";
  }
  const entries = params.getAll("entry");
  if (entries.length === 0) return { collection };
  if (entries.length !== 1) return "invalid";
  const entry = entries[0].normalize("NFC");
  if (entry.length === 0 || new TextEncoder().encode(entry).length > 255) {
    return "invalid";
  }
  return { collection, entry };
}

/**
 * What a source's collections answer for one read: the answer body, or why
 * the read is refused. Every answerer (a build's content servers, the Live
 * Preview's, Core) answers through this one function.
 *
 * `source.collections` holds a key for every collection the source declares,
 * with `[]` for one that has no entry. `refusedAll` refuses every read (a
 * build with no sealed content); absent `collections` is a source that holds
 * no collection data at all.
 */
export function answerCollectionRead(
  source: Readonly<{
    collections?: StorefrontCollectionsContent;
    refusedAll?: string;
  }>,
  read: StorefrontCollectionRead,
): { body: Record<string, unknown> } | { refused: string } {
  if (source.refusedAll) return { refused: source.refusedAll };
  const collections = source.collections;
  if (!collections || typeof collections !== "object") {
    return {
      refused:
        "COLLECTIONS_NOT_AVAILABLE: this content source holds no collection data",
    };
  }
  if (
    !Object.prototype.hasOwnProperty.call(collections, read.collection) ||
    !Array.isArray(collections[read.collection])
  ) {
    return {
      refused:
        "COLLECTION_NOT_DECLARED: the source this content was read for declares no such collection (src/morph/collections.ts)",
    };
  }
  const entries = collections[read.collection];
  if (read.entry === undefined) {
    return { body: { collection: read.collection, entries } };
  }
  let found = null;
  for (const entry of entries) {
    if (entry && entry.slug === read.entry) {
      found = entry;
      break;
    }
  }
  return { body: { collection: read.collection, entry: found } };
}

/** How a refused collection read is named in a build's refused-read record. */
export function collectionReadRecordPath(
  read: StorefrontCollectionRead | "invalid",
): string {
  return read === "invalid"
    ? "(invalid collection read)"
    : "collection:" + read.collection;
}

/** The refusal body Core's endpoints send for an unusable collection read. */
export const STOREFRONT_COLLECTION_INVALID_READ = "Invalid collection read.";
