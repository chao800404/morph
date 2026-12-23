import { z } from "zod";

import { isCollectionKey } from "@/lib/storefront/collections/collection-declaration";
import { utf8ByteLength } from "@/lib/storefront/collections/collection-slug";

/** A collection's key as the Theme declares it (`cases`). */
export const collectionKeySchema = z
  .string()
  .refine(isCollectionKey, { message: "This collection was not found." });

/**
 * The slug as typed. Its rule (NFC, characters, byte length) is applied by
 * the service, which answers the reason as a field error; here it is only
 * bounded so an oversized input is refused before any work.
 */
const slugInputSchema = z.string().min(1, "Enter a slug.").max(1_024);

export const MAX_COLLECTION_ITEM_DATA_BYTES = 512 * 1024;

/**
 * Field values by field key. `null` unsets a field. What each value must be
 * is the declaration's to say, checked by the service against the Theme's
 * current declaration.
 *
 * The limit is in bytes of the JSON as UTF-8, which is what is stored: a
 * string's `length` counts UTF-16 units, and would let CJK text through at
 * three times the size.
 */
const itemDataSchema = z
  .record(z.string().max(64), z.json())
  .refine(
    (data) =>
      utf8ByteLength(JSON.stringify(data)) <= MAX_COLLECTION_ITEM_DATA_BYTES,
    { message: "This item's content is too large to save." },
  );

/** Every item write names the draft revision `version` its caller read. */
const expectedDraftVersionSchema = z.number().int().min(1);

export const listCollectionItemsInputSchema = z.object({
  collection: collectionKeySchema,
  /** The collection's trash (deleted items) instead of its list. */
  trashed: z.boolean().default(false),
  query: z.string().trim().max(200).nullish(),
  sortBy: z.enum(["slug", "createdAt", "updatedAt"]).default("updatedAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(100).default(20),
});

export const getCollectionItemInputSchema = z.object({ id: z.uuid() });

export const createCollectionItemInputSchema = z.object({
  collection: collectionKeySchema,
  slug: slugInputSchema,
  data: itemDataSchema,
  publish: z.boolean().default(false),
});

export const saveCollectionItemInputSchema = z.object({
  id: z.uuid(),
  slug: slugInputSchema,
  data: itemDataSchema,
  publish: z.boolean().default(false),
  expectedDraftVersion: expectedDraftVersionSchema,
  /**
   * The author saw the old and new URL and confirmed. Required to change
   * the slug of an item that is marked as published or live.
   */
  confirmSlugChange: z.boolean().default(false),
});

export const collectionItemActionInputSchema = z.object({
  id: z.uuid(),
  expectedDraftVersion: expectedDraftVersionSchema,
});

/**
 * Takes an item out of the trash. `slug` is sent only after the server
 * answered that the item's own slug was taken meanwhile: the one the admin
 * typed for it.
 */
export const restoreCollectionItemInputSchema =
  collectionItemActionInputSchema.extend({ slug: slugInputSchema.optional() });

export const deleteCollectionInputSchema = z.object({
  collection: collectionKeySchema,
  /** The collection's name typed again, as the confirmation. */
  confirmation: z.string().max(64),
});

/**
 * One page of a Theme as Design names it (collections v1 PR 3): the Theme,
 * the concrete address the preview shows (`/works/a`) and the source
 * generation the editor holds. Which collection and which item that is, is
 * the page's source to say; no input names them.
 */
const designRouteInputSchema = z.object({
  themeId: z.uuid(),
  routePath: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((path) => path.startsWith("/") && !path.startsWith("//"), {
      message: "This is not a page URL.",
    }),
  expectedSourceGeneration: z.number().int().min(1),
});

export const readCollectionEntryForDesignInputSchema = designRouteInputSchema;

/** The Theme whose next site publish is asked about. */
export const readCollectionPublishStateInputSchema = z.object({
  themeId: z.uuid(),
});

export const updateCollectionItemFieldsInputSchema =
  designRouteInputSchema.extend({
    fields: itemDataSchema.refine((data) => Object.keys(data).length > 0, {
      message: "Send at least one field.",
    }),
    expectedDraftVersion: expectedDraftVersionSchema,
  });
