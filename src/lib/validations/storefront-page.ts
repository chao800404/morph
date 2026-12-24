import { handleSchema, typedHandleSchema } from "@/lib/validations/product";
import { metadataInputSchema } from "@/lib/validations/product";
import { z } from "zod";
import {
  storefrontConcreteRenderPolicySchema,
  storefrontPageRenderPolicySchema,
} from "./storefront-render-policy";

export const storefrontPageStatusSchema = z.enum([
  "draft",
  "published",
  "archived",
]);

/** The rule a Document's stored section id is held to. */
export const storefrontPageSectionIdSchema = z.string().trim().min(1).max(100);

export const storefrontPageDocumentSchema = z.object({
  version: z.literal(1),
  handle: handleSchema.optional(),
  renderPolicy: storefrontPageRenderPolicySchema.optional(),
  websiteRenderPolicy: storefrontConcreteRenderPolicySchema.optional(),
  sections: z
    .array(
      z.object({
        id: storefrontPageSectionIdSchema,
        type: z.string().trim().min(1).max(100),
        componentRef: z.string().trim().min(1).max(160).optional().nullable(),
        // Declared, because this schema is not `.strict()` and zod drops what
        // it does not know: an undeclared name would round-trip to nothing,
        // silently and without an error to notice.
        name: z.string().trim().min(1).max(100).optional(),
        enabled: z.boolean().default(true),
        props: z.record(z.string(), z.json()),
      }),
    )
    .max(100),
});

export const listStorefrontPagesInputSchema = z.object({
  query: z.string().trim().max(200).nullish(),
  sortBy: z.enum(["title", "createdAt", "updatedAt"]).default("updatedAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(100).default(20),
});

export const getStorefrontPageInputSchema = z.object({ id: z.uuid() });

/** A page of the active Theme, named by its address. */
export const getStorefrontThemePageContentInputSchema = z.object({
  path: z.string().trim().min(1).max(512).startsWith("/"),
});

export const createStorefrontPageInputSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(200),
  handle: typedHandleSchema.optional(),
  publish: z.boolean().default(false),
});

/**
 * Every Page draft write names the draft revision `version` its caller read
 * (the Page detail's `version`); a write against any other draft is refused
 * as `PAGE_DRAFT_CONFLICT` (`page-write-errors.ts`).
 */
const expectedDraftVersionSchema = z.number().int().min(1);

export const updateStorefrontPageInputSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1).max(200),
  handle: handleSchema,
  document: storefrontPageDocumentSchema,
  publish: z.boolean().default(false),
  expectedDraftVersion: expectedDraftVersionSchema,
});

export const updateStorefrontPageMetadataInputSchema = z.object({
  id: z.uuid(),
  metadata: metadataInputSchema,
  expectedDraftVersion: expectedDraftVersionSchema,
});

export const listStorefrontPageRevisionsInputSchema = z.object({
  id: z.uuid(),
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(100).default(20),
});

export const restoreStorefrontPageRevisionInputSchema = z.object({
  id: z.uuid(),
  revisionId: z.uuid(),
  expectedDraftVersion: expectedDraftVersionSchema,
});
