import {
  fail,
  failure,
  ok,
  paginationOf,
  parseInput,
} from "@/lib/db/server-result";
import {
  COLLECTION_DECLARATION_CHANGED,
  COLLECTION_DECLARATION_CHANGED_MESSAGE,
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_CONFLICT_MESSAGE,
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_NOT_FOUND,
  COLLECTION_SOURCE_STALE,
  COLLECTION_SOURCE_STALE_MESSAGE,
  collectionWriteErrorCode,
} from "@/lib/storefront/collections/collection-write-errors";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";
import {
  CollectionRefusal,
  storefrontCollectionService,
  type CollectionDesignPorts,
} from "@/lib/storefront/service/storefront-collection.service";
import {
  collectionItemActionInputSchema,
  createCollectionItemInputSchema,
  deleteCollectionInputSchema,
  getCollectionItemInputSchema,
  listCollectionItemsInputSchema,
  readCollectionEntryForDesignInputSchema,
  readCollectionPublishStateInputSchema,
  restoreCollectionItemInputSchema,
  saveCollectionItemInputSchema,
  updateCollectionItemFieldsInputSchema,
} from "@/lib/validations/storefront-collection";
import { createServerFn } from "@tanstack/react-start";
import {
  commerceAdminMiddleware,
  commerceReadMiddleware,
} from "../middleware/auth.middleware";

/**
 * Content collections in the admin (collections v1, PR 1).
 *
 * Reads are `commerceReadMiddleware`, writes `commerceAdminMiddleware`, as
 * Pages are. Input is parsed with `parseInput`, never in a throwing
 * validator; the actor is the session's user. Which declaration is read,
 * and what a collection can do under it, is the service's rule (B4).
 *
 * Every message a person reads is Traditional Chinese; the `error` codes
 * are English and are what callers branch on.
 */

/** A refusal or a refused batch, as the failure the admin renders. */
function answer(scope: string, error: unknown, code: string, fallback: string) {
  if (error instanceof CollectionRefusal) {
    return fail(error.message, {
      error: error.code,
      ...(error.errors ? { errors: error.errors } : {}),
    });
  }
  const conflict = collectionWriteErrorCode(error);
  if (conflict === COLLECTION_ITEM_DRAFT_VERSION_MISMATCH) {
    return fail(COLLECTION_ITEM_CONFLICT_MESSAGE, {
      error: COLLECTION_ITEM_CONFLICT,
    });
  }
  if (conflict === COLLECTION_ITEM_SLUG_TAKEN) {
    return fail("Another item in this collection already uses this slug.", {
      error: COLLECTION_ITEM_SLUG_TAKEN,
      errors: {
        slug: ["Enter a slug no other item in this collection uses."],
      },
    });
  }
  if (conflict) {
    return fail(COLLECTION_DECLARATION_CHANGED_MESSAGE, {
      error: COLLECTION_DECLARATION_CHANGED,
    });
  }
  return failure(scope, error, code, fallback);
}

/**
 * After an admin write: asks for the author's running Live Preview to read
 * the saved drafts (preview-content-warm.ts). The editor is in another tab
 * and cannot sync them itself until it is looked at again. Best-effort: the
 * write is already committed and answered as it was, whatever this does;
 * the work itself runs after the response. Design's own write does not ask:
 * its editor syncs the preview it is showing.
 */
async function warmLivePreview(
  storefrontId: string,
  userId: string,
): Promise<void> {
  try {
    const { scheduleWarmPreviewContent } =
      await import("./storefront-theme-preview-sync.server");
    scheduleWarmPreviewContent({ storefrontId, userId });
  } catch (error) {
    console.warn(
      "Warm Live Preview after collection write error",
      error instanceof Error ? error.message : String(error),
    );
  }
}

const noStorefront = () =>
  fail("Create the online store first.", { error: "NOT_FOUND" });

/** The collections the sidebar and the chooser list, with their state. */
export const listContentCollections = createServerFn({ method: "POST" })
  .middleware([commerceReadMiddleware])
  .handler(async () => {
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) {
        return ok("Collections loaded", {
          storefrontId: null,
          themeId: null,
          file: "absent" as const,
          fileError: null,
          collections: [],
        });
      }
      const overview = await storefrontCollectionService.overview(
        storefront.id,
      );
      return ok("Collections loaded", {
        storefrontId: storefront.id,
        themeId: overview.themeId,
        file: overview.file,
        fileError: overview.fileError,
        collections: overview.entries.map((entry) => ({
          key: entry.key,
          label: entry.label,
          state: entry.state.kind,
        })),
      });
    } catch (error) {
      return failure(
        "List content collections error",
        error,
        "LIST_FAILED",
        "Could not load the collections",
      );
    }
  });

export const listCollectionItems = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(listCollectionItemsInputSchema, data),
  )
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const data = input.data;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const listed = await storefrontCollectionService.listItems(
        storefront.id,
        data,
      );
      if (!listed.entry) {
        return fail("This collection was not found.", {
          error: COLLECTION_NOT_FOUND,
        });
      }
      return ok("Items loaded", {
        storefrontId: storefront.id,
        themeId: listed.overview.themeId,
        collection: listed.entry,
        items: listed.items,
        pagination: paginationOf(listed.total, data.page, data.limit),
      });
    } catch (error) {
      return failure(
        "List collection items error",
        error,
        "LIST_FAILED",
        "Could not load the items",
      );
    }
  });

export const getCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(getCollectionItemInputSchema, data))
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const found = await storefrontCollectionService.getItem(
        storefront.id,
        input.data.id,
      );
      return found
        ? ok("Items loaded", {
            storefrontId: storefront.id,
            themeId: found.overview.themeId,
            collection: found.entry,
            item: found.item,
          })
        : fail("This item was not found.", { error: "NOT_FOUND" });
    } catch (error) {
      return failure(
        "Get collection item error",
        error,
        "GET_FAILED",
        "Could not load the items",
      );
    }
  });

export const createCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(createCollectionItemInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const created = await storefrontCollectionService.createItem(
        storefront.id,
        { ...input.data, createdBy: context.user.id },
      );
      await warmLivePreview(storefront.id, context.user.id);
      return ok(
        input.data.publish ? "Marked to publish" : "Draft saved",
        created,
      );
    } catch (error) {
      return answer(
        "Create collection item error",
        error,
        "CREATE_FAILED",
        "Could not add the item",
      );
    }
  });

export const saveCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(saveCollectionItemInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const saved = await storefrontCollectionService.saveItem(storefront.id, {
        ...input.data,
        createdBy: context.user.id,
      });
      await warmLivePreview(storefront.id, context.user.id);
      return ok(
        input.data.publish ? "Marked to publish" : "Draft saved",
        saved,
      );
    } catch (error) {
      return answer(
        "Save collection item error",
        error,
        "UPDATE_FAILED",
        "Could not save the item",
      );
    }
  });

export const unpublishCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(collectionItemActionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const result = await storefrontCollectionService.unpublishItem(
        storefront.id,
        { ...input.data, archive: false, createdBy: context.user.id },
      );
      await warmLivePreview(storefront.id, context.user.id);
      return ok("Marked to unpublish", result);
    } catch (error) {
      return answer(
        "Unpublish collection item error",
        error,
        "UPDATE_FAILED",
        "Could not unpublish the item",
      );
    }
  });

export const deleteCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(collectionItemActionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const result = await storefrontCollectionService.unpublishItem(
        storefront.id,
        { ...input.data, archive: true, createdBy: context.user.id },
      );
      await warmLivePreview(storefront.id, context.user.id);
      return ok("Item moved to the trash", result);
    } catch (error) {
      return answer(
        "Delete collection item error",
        error,
        "DELETE_FAILED",
        "Could not delete the item",
      );
    }
  });

/**
 * Takes an item out of the trash. A slug taken meanwhile is answered as
 * `COLLECTION_ITEM_RESTORE_SLUG_TAKEN`; the admin sends the restore again
 * with the slug they chose.
 */
export const restoreCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(restoreCollectionItemInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const result = await storefrontCollectionService.restoreItem(
        storefront.id,
        { ...input.data, createdBy: context.user.id },
      );
      await warmLivePreview(storefront.id, context.user.id);
      return ok("Item restored", result);
    } catch (error) {
      return answer(
        "Restore collection item error",
        error,
        "UPDATE_FAILED",
        "Could not restore the item",
      );
    }
  });

/** Deletes an item in the trash for good. */
export const purgeCollectionItem = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(collectionItemActionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const result = await storefrontCollectionService.purgeItem(
        storefront.id,
        input.data,
      );
      await warmLivePreview(storefront.id, context.user.id);
      return ok("Item deleted permanently", result);
    } catch (error) {
      return answer(
        "Purge collection item error",
        error,
        "DELETE_FAILED",
        "Could not delete the item permanently",
      );
    }
  });

export const deleteRemovedContentCollection = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(deleteCollectionInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const result = await storefrontCollectionService.deleteRemovedCollection(
        storefront.id,
        input.data,
      );
      return ok("Collection deleted", result);
    } catch (error) {
      return answer(
        "Delete content collection error",
        error,
        "DELETE_FAILED",
        "Could not delete the collection",
      );
    }
  });

/**
 * Where the Design read and write read a page: the Theme DAL's reading of
 * the saved source, behind its own ownership check.
 */
const designPorts: CollectionDesignPorts = {
  readRoute: (input) => storefrontThemeDal.readRouteCollectionEntry(input),
};

/**
 * What Design shows on an Astro page for its collection entry and its JSON
 * sources (collections v1 PR 3). The editor's read, so behind the same
 * administrator check as the editor's other reads of the Theme source. A
 * hint only: `updateCollectionItemFields` reads the page again.
 */
export const readCollectionEntryForDesign = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(readCollectionEntryForDesignInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const read = await storefrontCollectionService.designEntry(
        storefront.id,
        input.data,
        designPorts,
      );
      switch (read.status) {
        case "read":
          return ok("Page content sources loaded", read);
        case "not-found":
          return fail("This Theme was not found.", { error: "NOT_FOUND" });
        case "stale":
          return fail(COLLECTION_SOURCE_STALE_MESSAGE, {
            error: COLLECTION_SOURCE_STALE,
          });
        case "unconfirmable":
          return fail(
            "This page's source cannot be confirmed now. Try again.",
            {
              error: "COLLECTION_ENTRY_UNCONFIRMED",
            },
          );
        case "unsupported":
          return fail(read.reason, { error: "COLLECTION_ENTRY_UNAVAILABLE" });
      }
    } catch (error) {
      return failure(
        "Read collection entry for Design error",
        error,
        "GET_FAILED",
        "Could not read where this page's content comes from",
      );
    }
  });

/**
 * Whether the next site publish would change the collection items visitors
 * get (an item published, edited, unpublished or deleted in the admin since
 * the live release). The editor's read, behind the same administrator check
 * as its other reads; it lights Publish, and the publish judges for itself.
 */
export const readCollectionPublishState = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(readCollectionPublishStateInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const state = await storefrontCollectionService.publishState(
        storefront.id,
        input.data.themeId,
      );
      if (!state)
        return fail("This Theme was not found.", { error: "NOT_FOUND" });
      return ok("Collection publish state loaded", state);
    } catch (error) {
      return failure(
        "Read collection publish state error",
        error,
        "GET_FAILED",
        "Could not load the collection publish state",
      );
    }
  });

/**
 * The Design write of one collection entry's fields (collections v1 design
 * §1 B1). The input names the page, never a collection or an item: the
 * service reads the page's saved source again and takes both from it. A
 * refusal is answered as one; nothing is written to the page's Document.
 */
export const updateCollectionItemFields = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(updateCollectionItemFieldsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const saved = await storefrontCollectionService.updateItemFields(
        storefront.id,
        { ...input.data, createdBy: context.user.id },
        designPorts,
      );
      return ok("Draft saved", saved);
    } catch (error) {
      return answer(
        "Update collection item fields error",
        error,
        "UPDATE_FAILED",
        "Could not save this item",
      );
    }
  });
