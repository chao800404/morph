import { fail, failure, ok, paginationOf, parseInput } from "@/lib/db/server-result";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { listStorefrontPageRows } from "@/lib/storefront/service/storefront-page-list";
import { readStorefrontPageContent } from "@/lib/storefront/service/storefront-page-content";
import {
  parseSectionSourceRefusal,
  SECTION_HIDE_UNSUPPORTED,
} from "@/lib/storefront/theme-write-errors";
import {
  PAGE_DRAFT_CONFLICT,
  PAGE_DRAFT_CONFLICT_MESSAGE,
  PAGE_DRAFT_VERSION_MISMATCH,
} from "@/lib/storefront/page-write-errors";

/**
 * A Page draft write refused because the draft moved since the caller read
 * it (`page-write-errors.ts`), as its structured answer; null otherwise.
 */
function pageDraftConflictAnswer(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return message.includes(PAGE_DRAFT_VERSION_MISMATCH)
    ? fail(PAGE_DRAFT_CONFLICT_MESSAGE, { error: PAGE_DRAFT_CONFLICT })
    : null;
}
import {
  createStorefrontPageInputSchema,
  getStorefrontPageInputSchema,
  getStorefrontThemePageContentInputSchema,
  listStorefrontPageRevisionsInputSchema,
  listStorefrontPagesInputSchema,
  updateStorefrontPageInputSchema,
  updateStorefrontPageMetadataInputSchema,
  restoreStorefrontPageRevisionInputSchema,
} from "@/lib/validations/storefront-page";
import { toHandle } from "@/lib/validations/product";
import { createServerFn } from "@tanstack/react-start";
import {
  commerceAdminMiddleware,
  commerceReadMiddleware,
} from "../middleware/auth.middleware";

export const listStorefrontPages = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(listStorefrontPagesInputSchema, data ?? {}))
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const page = await listStorefrontPageRows(data);
      return ok("Pages fetched", {
        pages: page.pages,
        pagination: paginationOf(page.total, data.page, data.limit),
      });
    } catch (error) {
      return failure(
        "List storefront pages error",
        error,
        "LIST_FAILED",
        "Failed to fetch pages",
      );
    }
  });

/** The content form of one page of the active Theme (`readStorefrontPageContent`). */
export const getStorefrontThemePageContent = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(getStorefrontThemePageContentInputSchema, data),
  )
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const content = await readStorefrontPageContent(input.data.path);
      return content
        ? ok("Page content fetched", content)
        : fail("Page not found", { error: "NOT_FOUND" });
    } catch (error) {
      return failure(
        "Get storefront theme page content error",
        error,
        "GET_FAILED",
        "Failed to fetch this page's content",
      );
    }
  });

export const getStorefrontPage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(getStorefrontPageInputSchema, data))
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Storefront not found", { error: "NOT_FOUND" });
      const page = await storefrontPageDal.findDetail(data.id, storefront.id);
      return page
        ? ok("Page fetched", page)
        : fail("Page not found", { error: "NOT_FOUND" });
    } catch (error) {
      return failure(
        "Get storefront page error",
        error,
        "GET_FAILED",
        "Failed to fetch page",
      );
    }
  });

export const createStorefrontPage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(createStorefrontPageInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Create an online storefront before adding pages", {
          error: "NOT_FOUND",
        });
      const parsedHandle = toHandle(data.handle, data.title);
      if (!parsedHandle.success)
        return fail("Enter a valid page handle", {
          errors: {
            handle: parsedHandle.error.issues.map((issue) => issue.message),
          },
        });
      if (
        await storefrontPageDal.handleExists(storefront.id, parsedHandle.data)
      )
        return fail("This page URL is already in use", {
          errors: { handle: ["Choose a unique handle"] },
        });
      const id = crypto.randomUUID();
      await storefrontPageDal.create({
        id,
        storefrontId: storefront.id,
        title: data.title,
        handle: parsedHandle.data,
        publish: data.publish,
        createdBy: context.user.id,
      });
      return ok("Page created", { id });
    } catch (error) {
      return failure(
        "Create storefront page error",
        error,
        "CREATE_FAILED",
        "Failed to create page",
      );
    }
  });

export const updateStorefrontPage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(updateStorefrontPageInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Storefront not found", { error: "NOT_FOUND" });
      const existing = await storefrontPageDal.findDetail(
        data.id,
        storefront.id,
      );
      if (!existing) return fail("Page not found", { error: "NOT_FOUND" });
      if (
        await storefrontPageDal.handleExists(
          storefront.id,
          data.handle,
          data.id,
        )
      )
        return fail("This page URL is already in use", {
          errors: { handle: ["Choose a unique handle"] },
        });
      const version = await storefrontPageDal.update({
        ...data,
        storefrontId: storefront.id,
        hasPublishedVersion: Boolean(existing.publishedRevisionId),
        createdBy: context.user.id,
      });
      return ok(data.publish ? "Page published" : "Draft saved", {
        id: data.id,
        version,
      });
    } catch (error) {
      const conflict = pageDraftConflictAnswer(error);
      if (conflict) return conflict;
      // M3 Hide: a Page section cannot be hidden yet. Answered in the
      // section-source refusal form (M2 C7), reason under `errors.reason`.
      const refusal = parseSectionSourceRefusal(
        error instanceof Error ? error.message : "",
      );
      if (refusal?.code === SECTION_HIDE_UNSUPPORTED) {
        return fail(refusal.text || "Morph cannot hide this section yet.", {
          error: SECTION_HIDE_UNSUPPORTED,
          ...(refusal.reason ? { errors: { reason: [refusal.reason] } } : {}),
        });
      }
      return failure(
        "Update storefront page error",
        error,
        "UPDATE_FAILED",
        "Failed to update page",
      );
    }
  });

export const updateStorefrontPageMetadata = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(updateStorefrontPageMetadataInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Storefront not found", { error: "NOT_FOUND" });
      const page = await storefrontPageDal.findDetail(data.id, storefront.id);
      if (!page) return fail("Page not found", { error: "NOT_FOUND" });
      const updated = await storefrontPageDal.updateMetadata(
        data.id,
        storefront.id,
        data.metadata,
        data.expectedDraftVersion,
      );
      return updated
        ? ok("Page metadata updated", { id: data.id })
        : fail("Page not found", { error: "NOT_FOUND" });
    } catch (error) {
      const conflict = pageDraftConflictAnswer(error);
      if (conflict) return conflict;
      return failure(
        "Update storefront page metadata error",
        error,
        "UPDATE_FAILED",
        "Failed to update page metadata",
      );
    }
  });

export const listStorefrontPageRevisions = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(listStorefrontPageRevisionsInputSchema, data))
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Storefront not found", { error: "NOT_FOUND" });
      const result = await storefrontPageDal.listRevisions(
        data.id,
        storefront.id,
        data.page,
        data.limit,
      );
      if (!result) return fail("Page not found", { error: "NOT_FOUND" });
      return ok("Page revisions fetched", {
        revisions: result.revisions,
        pagination: paginationOf(result.total, data.page, data.limit),
      });
    } catch (error) {
      return failure(
        "List storefront page revisions error",
        error,
        "LIST_FAILED",
        "Failed to fetch page revisions",
      );
    }
  });

export const restoreStorefrontPageRevision = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(restoreStorefrontPageRevisionInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront)
        return fail("Storefront not found", { error: "NOT_FOUND" });
      const restored = await storefrontPageDal.restoreRevision({
        ...data,
        storefrontId: storefront.id,
        createdBy: context.user.id,
      });
      return restored
        ? ok("Revision restored as a new draft", restored)
        : fail("Page revision not found", { error: "NOT_FOUND" });
    } catch (error) {
      const conflict = pageDraftConflictAnswer(error);
      if (conflict) return conflict;
      return failure(
        "Restore storefront page revision error",
        error,
        "RESTORE_FAILED",
        "Failed to restore page revision",
      );
    }
  });
