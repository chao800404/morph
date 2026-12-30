import { z } from "zod";
import { MAX_RELEASE_NOTE_LENGTH } from "@/lib/storefront/release-note";
import { idSchema } from "./commerce";
import { safeThemeFilePathSchema } from "./storefront-theme-file";
import {
  storefrontConcreteRenderPolicySchema,
  storefrontPageRenderPolicySchema,
} from "./storefront-render-policy";
import { storefrontPageSectionIdSchema } from "./storefront-page";

export const storefrontThemeEditorInputSchema = z.object({
  storefrontId: idSchema("storefront"),
  themeId: idSchema("storefront theme"),
});

export const reviewStorefrontStarterUpgradeInputSchema =
  storefrontThemeEditorInputSchema;

const planDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * The review the author confirmed: its source generation, and the digest of
 * each part they chose to apply, the Starter upgrade, the product catalog or
 * both. The Starter digest is the review's, or the one of the review with the
 * Starter's new pages selected when the author selected them.
 */
export const applyStorefrontStarterUpgradeInputSchema = z
  .object({
    storefrontId: idSchema("storefront"),
    themeId: idSchema("storefront theme"),
    expectedSourceGeneration: z.number().int().min(1),
    starterDigest: planDigestSchema.optional(),
    catalogDigest: planDigestSchema.optional(),
  })
  .refine(
    (input) =>
      input.starterDigest !== undefined || input.catalogDigest !== undefined,
    { message: "Choose the Starter upgrade, the product catalog, or both." },
  );

/** Draft-only. Does not publish, build, or activate a rendering mode. */
export const updateStorefrontThemeRenderPolicyInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    expectedDraftGeneration: z.number().int().min(1),
    expectedSourceGeneration: z.number().int().min(1),
    setting: z.discriminatedUnion("scope", [
      z
        .object({
          scope: z.literal("website"),
          policy: storefrontConcreteRenderPolicySchema,
        })
        .strict(),
      z
        .object({
          scope: z.literal("page"),
          policy: storefrontPageRenderPolicySchema,
        })
        .strict(),
    ]),
  });

/**
 * A section a content write names.
 *
 * A route path (`/...`) is how the editor names the page itself when a
 * field sits outside every section; it is a status, never a place content is
 * stored, so a write naming one is refused here, before any document is read.
 */
export const documentSectionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((sectionId) => !sectionId.startsWith("/"), {
    message: "A page is not a content section.",
  });

export const reorderStorefrontThemeSectionsInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    sectionIds: z.array(documentSectionIdSchema).min(1).max(100),
    expectedDraftGeneration: z.number().int().min(1),
  });

export const publishStorefrontThemeTemplateInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    // Content-only publishes reuse the active release's immutable build.
    sourceRevisionId: z.string().uuid().optional(),
    themeBuildId: z.string().uuid().optional(),
    expectedDraftRevisionId: z.string().uuid(),
    expectedDraftGeneration: z.number().int().min(1),
    expectedReleaseGeneration: z.number().int().min(1),
    /**
     * The shared layout draft the confirmation said this publish also seals,
     * or null for "this page only". A different pending layout is refused.
     */
    expectedSharedLayoutRevisionId: z.string().uuid().nullable().optional(),
    /** What changed, for recognising this release in the history later. */
    note: z.string().trim().max(MAX_RELEASE_NOTE_LENGTH).optional(),
    /**
     * The owner's confirmation of the site migrations that drop or rename
     * data: the token a refused publish (SITE_MIGRATION_CONFIRM_REQUIRED)
     * returned for exactly those files. Confirms nothing else, and nothing
     * after the files change.
     */
    confirmDestructiveSiteMigrations: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    /** The author publishes although pages of the new version fail. */
    allowFailingPages: z.boolean().optional(),
  });

export const prepareInitialStorefrontThemeTemplateDraftInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    expectedDraftGeneration: z.number().int().min(1),
    expectedSourceGeneration: z.number().int().min(1),
    // Omitted retains first-publish behavior. Existing drafts require their
    // exact identity before explicit preparation for a frozen content build.
    expectedDraftRevisionId: z.uuid().optional(),
    retainNormalizedDraft: z.boolean().optional(),
  });

/** Renaming an existing release, for a note written after the fact. */
export const renameStorefrontReleaseInputSchema =
  storefrontThemeEditorInputSchema.extend({
    releaseId: z.string().uuid(),
    note: z.string().trim().max(MAX_RELEASE_NOTE_LENGTH),
  });

export const updateStorefrontThemeSectionPropsInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    sectionId: documentSectionIdSchema,
    props: z
      .record(z.string().trim().min(1).max(100), z.unknown())
      .refine((props) => Object.keys(props).length <= 100, {
        message: "Section props cannot contain more than 100 top-level fields",
      }),
    expectedDraftGeneration: z.number().int().min(1),
    /** Saved workspace generation captured when this visual target was selected. */
    expectedSourceGeneration: z.number().int().min(1),
    /**
     * The route the editor is showing, so the server checks the write against
     * the component that route renders. Only selects among the routes the
     * saved source declares; it never names a file to read.
     */
    routePath: z.string().trim().min(1).max(512).optional(),
    /**
     * Fields whose stored value is removed, so the component's own default
     * renders again. Only declared fields; the server refuses anything else.
     */
    resetProps: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    /**
     * Astro only (M2 P5): the v2 boundary id the selection named, and the
     * sha256 of the clicked component's file it was confirmed against.
     * Claims, verified by Core on the source it writes against; an Astro
     * write without them is refused, a Start write does not use them.
     */
    identity: z.string().trim().min(1).max(160).optional(),
    componentDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  });

/**
 * Turning fixed text in a component into a field, with this page's value.
 *
 * Every name here is checked against what is saved before anything is
 * written: the path must be a file of the Theme, the target an element in it,
 * and the confirmed impact exactly what the server finds the change reaches.
 */
export const promoteStorefrontThemeTextInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    sectionId: documentSectionIdSchema,
    routePath: z.string().trim().min(1).max(512).optional(),
    componentSourcePath: safeThemeFilePathSchema,
    targetKey: z.string().trim().min(1).max(200),
    fieldName: z.string().trim().min(1).max(64),
    value: z.string().max(10_000),
    expectedSourceGeneration: z.number().int().min(1),
    expectedFileVersion: z.number().int().min(1),
    expectedDraftGeneration: z.number().int().min(1),
    confirmedImpact: z.array(z.string().max(1000)).max(200).optional(),
  });

/**
 * Creating (or finding) the document a static source route owns.
 *
 * Names a route, never a file: the server checks it against the routes the
 * saved source declares before anything is created.
 */
export const ensureStorefrontThemeRouteTemplateInputSchema =
  storefrontThemeEditorInputSchema.extend({
    routePath: z.string().trim().min(1).max(512),
  });

/**
 * Reading the binding view of one page of an Astro Theme. Read-only: names a
 * route, never a file, and the generation the editor's workspace holds, so
 * the answer is about that source or says it is stale.
 */
export const readStorefrontThemeRouteBindingsInputSchema =
  storefrontThemeEditorInputSchema.extend({
    routePath: z.string().trim().min(1).max(512),
    expectedSourceGeneration: z.number().int().min(1),
  });

/**
 * Reading the elements of one `.astro` source as the editor holds it, saved or
 * not: the parser runs only on the server. Read-only; the file named is not
 * opened, it only says which language `source` is in. The parser refuses more
 * than its own byte limit; this one keeps a larger body from reaching it.
 */
export const readStorefrontAstroElementsInputSchema =
  storefrontThemeEditorInputSchema.extend({
    path: safeThemeFilePathSchema.refine((path) => path.endsWith(".astro"), {
      message: "Only an .astro file has elements to read here",
    }),
    source: z.string().max(102_400),
  });

/**
 * Renaming one section placement.
 *
 * `null` clears the name and restores the derived one, which is why an empty
 * string is not accepted: "" and "cleared" would be the same request with two
 * spellings, and only one of them would survive a trim.
 */
export const renameStorefrontThemeSectionInputSchema =
  storefrontThemeEditorInputSchema.extend({
    templateId: idSchema("storefront theme template"),
    sectionId: documentSectionIdSchema,
    name: z.string().trim().min(1).max(100).nullable(),
    expectedDraftGeneration: z.number().int().min(1),
  });

/**
 * "Show again" (M3 stage 1): one hidden section of one draft back to shown.
 *
 * A CMS Page is addressed by its id within the active storefront, as every
 * Page write is, and holds its draft revision's `version` (the Page detail's
 * `version`). A template or the shared layout (a template of type `layout`)
 * is addressed by storefront, Theme and template, as every section write is,
 * and holds the template's `draftGeneration`.
 *
 * The section is named by the id it is stored under, so it is held to the
 * rule a Document holds stored ids to (`storefrontPageSectionIdSchema`) and
 * passed on exactly as sent: never trimmed, since `" hero "` and `"hero"`
 * are two stored sections, and a `/promo` id a Document stores is accepted
 * (unlike `documentSectionIdSchema`, which is for a content write naming a
 * section from the editor's selection).
 */
const showAgainSectionIdSchema = z
  .string()
  .refine((id) => storefrontPageSectionIdSchema.safeParse(id).success, {
    message: "Name the section by the id the Document stores.",
  });

export const showStorefrontSectionAgainInputSchema = z.discriminatedUnion(
  "kind",
  [
    z.object({
      kind: z.literal("page"),
      pageId: z.uuid(),
      sectionId: showAgainSectionIdSchema,
      expectedDraftVersion: z.number().int().min(1),
    }),
    storefrontThemeEditorInputSchema.extend({
      kind: z.literal("template"),
      templateId: idSchema("storefront theme template"),
      sectionId: showAgainSectionIdSchema,
      expectedDraftGeneration: z.number().int().min(1),
    }),
  ],
);

export const storefrontThemeEditorSearchSchema = z.object({
  template: z
    .enum(["index", "product", "collection", "page", "blog", "layout"])
    .catch("index"),
  templateId: z.uuid().optional().catch(undefined),
  viewport: z.enum(["desktop", "tablet", "mobile"]).catch("desktop"),
  canvasWidth: z.coerce
    .number()
    .int()
    .min(320)
    .max(1920)
    .optional()
    .catch(undefined),
  section: z.string().trim().max(100).optional().catch(undefined),
  /**
   * Page of the Release history surface.
   *
   * In the URL because the shared pager navigates rather than holding state,
   * and an unlisted key is stripped by this schema — so without it the pager
   * would render and do nothing.
   */
  releasePage: z.coerce.number().int().min(1).optional().catch(undefined),
  /** Public route selected from the source-derived Theme route registry. */
  routePath: z.string().trim().max(200).optional().catch(undefined),
  locale: z.string().trim().max(20).optional().catch(undefined),
});

export const storefrontThemePreviewSearchSchema = z.object({
  templateId: z.uuid(),
  /** Optional source route used when a Theme has more than one page route. */
  routePath: z.string().trim().max(200).optional().catch(undefined),
  viewportHeight: z.coerce.number().int().min(320).max(2160),
  editorOrigin: z.url().refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      value === url.origin
    );
  }),
  previewSession: z.uuid(),
});

export type StorefrontThemeEditorSearch = z.infer<
  typeof storefrontThemeEditorSearchSchema
>;
