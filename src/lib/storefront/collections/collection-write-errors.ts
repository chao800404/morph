/**
 * Codes a collection item write can come back with.
 *
 * Every item write is one D1 batch behind three guards (collections v1
 * design, B1): the item's draft is still the revision `version` the caller
 * read, the collection's accepted declaration is still the
 * `schema_generation` the server judged against, and the Theme is still at
 * the `source_generation` the server read the declaration at. Any of them
 * failing refuses the whole batch; nothing is overwritten.
 *
 * As with Page writes (`page-write-errors.ts`), the DAL raises the cause
 * inside its error message, the only part of an error that survives an RPC
 * hop, and the server function answers a stable code.
 *
 * Codes are English and stable. What a person reads (the `_MESSAGE`s here,
 * and every refusal the service and the server functions answer) is
 * Traditional Chinese, like the admin that shows it.
 */

/** DAL: the item's draft is not the revision the caller read. */
export const COLLECTION_ITEM_DRAFT_VERSION_MISMATCH =
  "CONFLICT_COLLECTION_ITEM_DRAFT_VERSION_MISMATCH";
/** DAL: the collection's accepted declaration moved since it was judged. */
export const COLLECTION_SCHEMA_GENERATION_MISMATCH =
  "CONFLICT_COLLECTION_SCHEMA_GENERATION_MISMATCH";
/** DAL: the Theme source moved since the declaration was read. */
export const COLLECTION_SOURCE_GENERATION_MISMATCH =
  "CONFLICT_COLLECTION_SOURCE_GENERATION_MISMATCH";
/** DAL: another item of the collection holds the slug (by `slug_key`). */
export const COLLECTION_ITEM_SLUG_TAKEN = "COLLECTION_ITEM_SLUG_TAKEN";

/** Answer: the item changed elsewhere; the latest is loaded, save again. */
export const COLLECTION_ITEM_CONFLICT = "COLLECTION_ITEM_CONFLICT";
export const COLLECTION_ITEM_CONFLICT_MESSAGE =
  "This item changed elsewhere. The latest version is loaded; save again to apply your changes.";
/** Answer: the declaration moved under the write; nothing was saved. */
export const COLLECTION_DECLARATION_CHANGED = "COLLECTION_DECLARATION_CHANGED";
export const COLLECTION_DECLARATION_CHANGED_MESSAGE =
  "The Theme's collection declaration changed while saving, so nothing was saved. Check the form and save again.";
/** Answer: the collection cannot be written now; see the reason. */
export const COLLECTION_READ_ONLY = "COLLECTION_READ_ONLY";
export const COLLECTION_NOT_FOUND = "COLLECTION_NOT_FOUND";
/** Answer: the item is published and its slug changes; confirm first. */
export const COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED =
  "COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED";
/** Answer: the item is in the trash; it is restored before it is edited. */
export const COLLECTION_ITEM_ARCHIVED = "COLLECTION_ITEM_ARCHIVED";
/** Answer: a restore or a permanent delete of an item not in the trash. */
export const COLLECTION_ITEM_NOT_TRASHED = "COLLECTION_ITEM_NOT_TRASHED";
/**
 * Answer: the slug of the item being restored was taken while it was in the
 * trash. Nothing was restored and nothing is renamed for the author: the
 * restore is sent again with the slug they choose.
 */
export const COLLECTION_ITEM_RESTORE_SLUG_TAKEN =
  "COLLECTION_ITEM_RESTORE_SLUG_TAKEN";
export const COLLECTION_ITEM_NOT_PUBLISHED = "COLLECTION_ITEM_NOT_PUBLISHED";

/**
 * Design write of one entry (PR 3): the page's saved source does not prove
 * one entry of one collection at this address. Never answered by writing
 * the page's own Document instead.
 */
export const COLLECTION_ENTRY_UNPROVEN = "COLLECTION_ENTRY_UNPROVEN";
/** Design write: the page does not prove it shows a field that was sent. */
export const COLLECTION_FIELD_UNPROVEN = "COLLECTION_FIELD_UNPROVEN";
/** Design write: collections are declared by the storefront's active Theme. */
export const COLLECTION_THEME_NOT_ACTIVE = "COLLECTION_THEME_NOT_ACTIVE";
/** Design write: the Theme source is not at the generation the editor read. */
export const COLLECTION_SOURCE_STALE = "COLLECTION_SOURCE_STALE";
export const COLLECTION_SOURCE_STALE_MESSAGE =
  "The Theme source changed after this page was read, so nothing was saved. The page is read again.";

export class CollectionWriteError extends Error {
  constructor(
    readonly code:
      | typeof COLLECTION_ITEM_DRAFT_VERSION_MISMATCH
      | typeof COLLECTION_SCHEMA_GENERATION_MISMATCH
      | typeof COLLECTION_SOURCE_GENERATION_MISMATCH
      | typeof COLLECTION_ITEM_SLUG_TAKEN,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "CollectionWriteError";
  }
}

/** The DAL code a failure carries in its message, or null. */
export function collectionWriteErrorCode(
  error: unknown,
): CollectionWriteError["code"] | null {
  const message = error instanceof Error ? error.message : "";
  return (
    (
      [
        COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
        COLLECTION_SCHEMA_GENERATION_MISMATCH,
        COLLECTION_SOURCE_GENERATION_MISMATCH,
        COLLECTION_ITEM_SLUG_TAKEN,
      ] as const
    ).find((code) => message.includes(code)) ?? null
  );
}
