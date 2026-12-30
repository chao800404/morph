import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import { PUBLISH_MAPPED_ROUTE_REMOVED } from "@/lib/storefront/service/mapped-route-publish-check";
import {
  COLLECTION_PUBLISH_SLUG_DUPLICATE,
  COLLECTION_PUBLISHED_LIMIT_EXCEEDED,
  COLLECTION_SEALED_DATA_TOO_LARGE,
} from "@/lib/storefront/collections/collection-projection";
import { astroThemesEnabled } from "@/lib/storefront/service/astro-themes-enabled";
import { createServerThemePreviewServer } from "@/lib/storefront/service/theme-preview-server.factory";
import { deriveThemePreviewSessionId } from "@/lib/storefront/service/theme-preview-session-id";
import { expectedPreviewAccessOrigin } from "@/server/preview-access-sandbox";
import { verifyStaticAstroRelease } from "@/lib/storefront/service/astro-static-release";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import {
  SECTION_SOURCE_UNCONFIRMED,
  SELECTION_SOURCE_CONFLICT,
  SELECTION_SOURCE_CONFLICT_MESSAGE,
  TEMPLATE_DRAFT_CONFLICT,
  TEMPLATE_DRAFT_GENERATION_MISMATCH,
  THEME_FRAMEWORK_UNAVAILABLE,
  parseSectionSourceRefusal,
} from "@/lib/storefront/theme-write-errors";
import { parseRejectedContentField } from "@/lib/storefront/theme-content-capabilities";
import {
  PUBLISH_HIDDEN_SECTION_UNSUPPORTED,
  PUBLISH_HIDE_REBUILD_REQUIRED,
  PublishHiddenSectionsError,
} from "@/lib/storefront/content/section-hide-check";
import {
  PUBLISH_SCOPE_CHANGED,
  storefrontThemeDal,
} from "@/lib/storefront/dal/storefront-theme.dal";
import {
  failingPagesMessage,
  PUBLISH_PAGES_FAILING,
  type FailingPage,
} from "@/lib/storefront/publish-failing-pages";
import {
  checkFirstReleasePages,
  checkUnreleasedPages,
} from "./publish-page-check.server";
import { queueReleasePreviewCapture } from "./queue-release-preview-capture";
import {
  storefrontDal,
  type StarterUpgradeIncompleteError,
} from "@/lib/storefront/dal/storefront.dal";
import {
  publishStorefrontThemeTemplateInputSchema,
  prepareInitialStorefrontThemeTemplateDraftInputSchema,
  reorderStorefrontThemeSectionsInputSchema,
  storefrontThemeEditorInputSchema,
  renameStorefrontThemeSectionInputSchema,
  updateStorefrontThemeSectionPropsInputSchema,
  ensureStorefrontThemeRouteTemplateInputSchema,
  readStorefrontAstroElementsInputSchema,
  readStorefrontThemeRouteBindingsInputSchema,
  promoteStorefrontThemeTextInputSchema,
  updateStorefrontThemeRenderPolicyInputSchema,
  reviewStorefrontStarterUpgradeInputSchema,
  applyStorefrontStarterUpgradeInputSchema,
} from "@/lib/validations/storefront-theme";
import { promoteTextToField } from "@/lib/storefront/service/text-promotion-write";
import { createServerFn } from "@tanstack/react-start";
import { env as cloudflareEnv, waitUntil } from "cloudflare:workers";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import {
  deployWithRecovery,
  assertProductionCompatibilityFlags,
  recordDeploymentOrWarn,
  stageReleaseArtifact,
  type ReleaseDeploymentOutcome,
} from "@/lib/storefront/service/storefront-release-reconciler";
import { describeReleaseDeploymentFailure } from "@/lib/storefront/service/release-deployment-failure";
import {
  DEPLOYMENT_LEASE_BUSY_MESSAGE,
  DeploymentLeaseLostError,
  withDeploymentLease,
} from "@/lib/storefront/service/deployment-lease";
import { assertPublishPublicFiles } from "@/lib/storefront/service/publish-public-files-check";
import { withPublishTimings } from "@/lib/storefront/service/publish-timings";
import {
  themeRevisionStore,
  themeSourceStore,
} from "@/lib/storefront/storage/theme-storage.server";
import {
  canSkipThemeWorkerDeployment,
  THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
} from "@/lib/storefront/service/theme-worker-deployment-state";
import { createServerThemeWorkerDeployer } from "@/lib/storefront/service/theme-worker-deployer.factory";
import { deployerUploadsPlan } from "@/lib/storefront/service/theme-worker-deployer.types";
import { siteSecretsAllowSkip } from "@/lib/storefront/service/site-secret-deployment.server";
import { createPublishSiteMigrationStep } from "@/lib/storefront/site-bindings/publish-site-migration-step";
import { serverReleaseSiteBindingPorts } from "@/lib/storefront/site-bindings/site-binding.server";
import { createSiteMigrationRunnerFactory } from "@/lib/storefront/site-bindings/site-migration-runner.factory";
import { storefrontSiteMigrationRunDal } from "@/lib/storefront/dal/storefront-site-migration-run.dal";
import {
  siteMigrationFailureDetails,
  type SiteMigrationRefusal,
} from "@/lib/storefront/site-bindings/site-d1-migrations";
import { getRequest } from "@tanstack/react-start/server";
import { isUntrustedFetchSiteRequest } from "@/server/admin-fetch-metadata";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { deploymentThemePreviewRuntime } from "@/lib/storefront/theme-preview-runtime";
import {
  parseEditorPanelTab,
  parseEditorPanelWidths,
} from "./editor-panel-cookies";

export const getStorefrontThemeEditor = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(storefrontThemeEditorInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context: authContext }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const request = getRequest();
      const cookieHeader = request?.headers?.get("cookie");
      const panelWidths = parseEditorPanelWidths(cookieHeader);
      const panelTab = parseEditorPanelTab(cookieHeader);
      const editorOrigin = request
        ? new URL(request.url).origin
        : process.env.PUBLIC_URL || "http://localhost:3000";
      // The product catalog is no longer installed or updated here: like a
      // Starter upgrade, it waits for its author's review.
      const starterState = await storefrontDal.readEditorStarterContext({
        storefrontId: data.storefrontId,
        themeId: data.themeId,
        createdBy: authContext.user.id,
        allowProvision: !isUntrustedFetchSiteRequest(request),
      });
      const context =
        starterState.sourceFiles !== undefined
          ? await storefrontThemeDal.findEditorContext(
              data.storefrontId,
              data.themeId,
              { sourceFiles: starterState.sourceFiles },
            )
          : await storefrontThemeDal.findEditorContext(
              data.storefrontId,
              data.themeId,
            );
      if (!context) {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      const starterUpgrade = starterState.starterUpgrade;
      // Where this author's preview will be framed, so its frame can sign in
      // while the preview starts (early-preview-sign-in.ts).
      const previewOrigin = expectedPreviewAccessOrigin(
        editorOrigin,
        await deriveThemePreviewSessionId({
          storefrontId: data.storefrontId,
          themeId: data.themeId,
          userId: authContext.user.id,
        }),
        createServerThemePreviewServer(
          cloudflareEnv as unknown as Record<string, unknown>,
        ),
      );
      return ok("Storefront theme editor fetched", {
        ...context,
        starterUpgrade,
        panelWidths,
        panelTab,
        // What a Theme recording no runtime is previewed with, read as
        // startThemePreviewServer reads it.
        previewRuntimeDefault: deploymentThemePreviewRuntime(
          (cloudflareEnv as unknown as Record<string, unknown>)
            .MORPH_THEME_PREVIEW_RUNTIME,
        ),
        // Whether this deployment lets a site be recorded as Astro, for
        // the editor to offer it; `setThemeFramework` decides again.
        astroThemesAvailable: astroThemesEnabled(
          cloudflareEnv as unknown as Record<string, unknown>,
        ),
        previewChannel: {
          editorOrigin,
          sessionId: crypto.randomUUID(),
          ...(previewOrigin ? { previewOrigin } : {}),
        },
      });
    } catch (error) {
      return failure(
        "Get storefront theme editor error",
        error,
        "GET_FAILED",
        "Failed to fetch storefront theme editor",
      );
    }
  });

/**
 * The binding view of one page of an Astro Theme (M2 C3): which component
 * instances Core confirms render which Document sections and fields, read
 * from the saved source at the generation the editor holds. Read-only; it
 * grants no write: a section write reads the source again and checks every
 * step itself. Behind the same administrator check as the editor read.
 */
export const readThemeRouteBindings = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(readStorefrontThemeRouteBindingsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.readRouteBindings(input.data);
      if (result.status === "not-found") {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      if (result.status === "unsupported") {
        return fail(result.reason, { error: "ROUTE_BINDINGS_UNAVAILABLE" });
      }
      return ok("Route bindings read", result.view);
    } catch (error) {
      return failure(
        "Read theme route bindings error",
        error,
        "GET_FAILED",
        "Failed to read this page's bindings",
      );
    }
  });

/**
 * The plain elements of one `.astro` source the editor holds, for editing one
 * in place (`astro-element-source.ts`). Read-only, behind the same
 * administrator check: the changed file is saved, and checked, like any other.
 */
export const readThemeAstroElements = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(readStorefrontAstroElementsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.readAstroElements(input.data);
      if (result.status === "not-found") {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      if (result.status === "refused") {
        return fail(result.reason, {
          error: result.temporary
            ? "ASTRO_PARSER_UNAVAILABLE"
            : "ASTRO_ELEMENTS_UNAVAILABLE",
        });
      }
      return ok("Astro elements read", {
        elements: result.elements,
        uses: result.uses,
      });
    } catch (error) {
      return failure(
        "Read Astro elements error",
        error,
        "GET_FAILED",
        "Failed to read this file's elements",
      );
    }
  });

/**
 * What a Starter upgrade would do to this Theme: every file it would write,
 * with its text before and after, and every Starter file it leaves as it is,
 * with why. Writes nothing.
 */
export const reviewStorefrontStarterUpgrade = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(reviewStorefrontStarterUpgradeInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const data = input.data;
    try {
      const result = await storefrontDal.reviewStarterUpgrade(data);
      if (!result) {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      if (result.unavailable) {
        return fail(result.unavailable, {
          error: "THEME_FRAMEWORK_UNAVAILABLE",
        });
      }
      const { review, catalog, ...status } = result;
      return ok("Starter upgrade reviewed", {
        ...status,
        starter: {
          applies: review.applies,
          digest: review.digest,
          changes: review.changes,
          kept: review.kept,
          // The Starter's new pages, added only if the author selects them:
          // the review with them selected, under its own digest.
          optional: review.optional
            ? {
                paths: review.optional.paths,
                pages: review.optional.pages,
                digest: review.optional.digest,
                changes: review.optional.changes,
                kept: review.optional.kept,
              }
            : null,
        },
        catalog: {
          applies: catalog.applies,
          kind: catalog.kind,
          digest: catalog.digest,
          changes: catalog.changes,
          kept: catalog.kept,
        },
      });
    } catch (error) {
      return failure(
        "Review starter upgrade error",
        error,
        "STARTER_UPGRADE_REVIEW_FAILED",
        "Failed to review the Starter upgrade",
      );
    }
  });

const STARTER_UPGRADE_RECORD_INCOMPLETE_MESSAGE =
  "The Starter files were applied, but this Theme's Starter version was not recorded, so the upgrade is not finished. Review the upgrade again to finish it: files already applied are not written again, and anything you changed since is kept.";

/**
 * The upgrade's file batch committed and the step after it (the version
 * record) did not (`StarterUpgradeIncompleteError` with `filesSaved`).
 * Recognised by its name and shape so this module needs only its type.
 */
function starterUpgradeFilesLandedWithoutRecord(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "StarterUpgradeIncompleteError" &&
    (error as Partial<StarterUpgradeIncompleteError>).outcome?.filesSaved ===
      true
  );
}

/**
 * Applies the Starter upgrade the author reviewed. Refused, with nothing
 * written, when the workspace or the plan is no longer the one reviewed.
 * When the files were saved but the version record was not, answered as
 * `STARTER_UPGRADE_RECORD_INCOMPLETE`: the review then shows only the version
 * left to record, and applying it again writes no file twice.
 */
export const applyStorefrontStarterUpgrade = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(applyStorefrontStarterUpgradeInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context: authContext }) => {
    if (!input.success) return input;
    const data = input.data;
    try {
      const result = await storefrontDal.applyReviewedStarterUpgrade({
        ...data,
        createdBy: authContext.user.id,
      });
      if (result.status === "framework-unavailable") {
        return fail(result.reason, { error: "THEME_FRAMEWORK_UNAVAILABLE" });
      }
      // The review lists the files (`startPreview.paths`); the refusal only
      // has to say that nothing was applied, and why.
      if (result.status === "start-preview-required") {
        return fail(result.reason, {
          error: "STARTER_UPGRADE_START_PREVIEW_REQUIRED",
        });
      }
      if (result.status === "stale") {
        return fail(
          "The Theme changed since this upgrade was reviewed, so nothing was applied. Review it again.",
          { error: "STARTER_UPGRADE_STALE" },
        );
      }
      if (result.status === "not-applicable") {
        return fail(
          "What was reviewed no longer applies to this Theme, so nothing was applied. Review it again.",
          { error: "STARTER_UPGRADE_NOT_APPLICABLE" },
        );
      }
      return ok("Starter upgrade applied", result);
    } catch (error) {
      if (starterUpgradeFilesLandedWithoutRecord(error)) {
        console.error("Apply starter upgrade incomplete:", error);
        return fail(STARTER_UPGRADE_RECORD_INCOMPLETE_MESSAGE, {
          error: "STARTER_UPGRADE_RECORD_INCOMPLETE",
        });
      }
      return failure(
        "Apply starter upgrade error",
        error,
        "STARTER_UPGRADE_FAILED",
        "Failed to apply the Starter upgrade",
      );
    }
  });

export const reorderStorefrontThemeSections = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(reorderStorefrontThemeSectionsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      const result = await storefrontThemeDal.reorderSections({
        ...data,
        createdBy: context.user.id,
      });
      return result
        ? ok("Theme sections reordered", result)
        : fail("Theme template or section order not found", {
            error: "NOT_FOUND",
          });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      // The document moved since this tab last saw it; see
      // `updateStorefrontThemeSectionProps`.
      if (message.includes(TEMPLATE_DRAFT_GENERATION_MISMATCH)) {
        return fail("Template draft was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      return failure(
        "Reorder storefront theme sections error",
        error,
        "UPDATE_FAILED",
        "Failed to reorder theme sections",
      );
    }
  });

export const renameStorefrontThemeSection = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(renameStorefrontThemeSectionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.renameSection({
        ...input.data,
        createdBy: context.user.id,
      });
      return result
        ? ok("Section renamed", result)
        : fail("Theme template or section not found", { error: "NOT_FOUND" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      // The document moved since this tab last saw it; see
      // `updateStorefrontThemeSectionProps`.
      if (message.includes(TEMPLATE_DRAFT_GENERATION_MISMATCH)) {
        return fail("Template draft was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      return failure(
        "Rename storefront theme section error",
        error,
        "UPDATE_FAILED",
        "Failed to rename the section",
      );
    }
  });

/** Saves a versioned draft only; production settings remain release-scoped. */
export const updateStorefrontThemeRenderPolicy = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(updateStorefrontThemeRenderPolicyInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.updateRenderPolicy({
        ...input.data,
        createdBy: context.user.id,
      });
      return result
        ? ok("Rendering policy draft saved", result)
        : fail("Theme template not found", { error: "NOT_FOUND" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes(TEMPLATE_DRAFT_GENERATION_MISMATCH)) {
        return fail("Template draft was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      if (message.startsWith(`${THEME_FRAMEWORK_UNAVAILABLE}: `)) {
        return fail(message.slice(THEME_FRAMEWORK_UNAVAILABLE.length + 2), {
          error: THEME_FRAMEWORK_UNAVAILABLE,
        });
      }
      if (message.startsWith("RENDER_POLICY_SCOPE_MISMATCH:")) {
        return fail("The rendering policy does not belong to this document.", {
          error: "RENDER_POLICY_SCOPE_MISMATCH",
        });
      }
      return failure(
        "Update rendering policy error",
        error,
        "UPDATE_FAILED",
        "Failed to save rendering policy draft",
      );
    }
  });

/**
 * The document a static source route owns, created the first time the editor
 * writes to it. Idempotent, so a retry or a second editor gets the same one.
 */
export const ensureStorefrontThemeRouteTemplate = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(ensureStorefrontThemeRouteTemplateInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.ensureRouteTemplate(input.data);
      // Whether this call created the document is passed on: the editor
      // writes with no copy of it only onto one it created itself.
      return result.ok
        ? ok("Route document ready", {
            ...result.template,
            createdByThisCall: result.createdByThisCall,
          })
        : fail(result.reason, { error: "ROUTE_TEMPLATE_UNAVAILABLE" });
    } catch (error) {
      return failure(
        "Ensure storefront theme route template error",
        error,
        "UPDATE_FAILED",
        "Failed to prepare this page's content document",
      );
    }
  });

export const updateStorefrontThemeSectionProps = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(updateStorefrontThemeSectionPropsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      const result = await storefrontThemeDal.updateSectionProps({
        ...data,
        createdBy: context.user.id,
      });
      return result
        ? ok("Theme section props updated", result)
        : fail("Theme template or section not found", {
            error: "NOT_FOUND",
          });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      // The document moved since this tab last saw it. Said as the code the
      // editor rebases on; as a plain failure, "Try again" would resend the
      // same stale generation and be refused the same way every time.
      if (message.includes(SELECTION_SOURCE_CONFLICT)) {
        return fail(SELECTION_SOURCE_CONFLICT_MESSAGE, { error: SELECTION_SOURCE_CONFLICT });
      }
      if (message.includes(TEMPLATE_DRAFT_GENERATION_MISMATCH)) {
        return fail("Template draft was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      // `SECTION_SOURCE_UNCONFIRMABLE` (retryable) or
      // `SECTION_SOURCE_UNCONFIRMED`, with the plan's reason code where the
      // DAL gives one (M2 C7). Start's refusals carry none and answer as
      // before. `SECTION_HIDE_UNSUPPORTED` (M3 Hide) answers the same way:
      // a hide the source cannot carry out, refused before anything was
      // written, always with its reason; retrying is refused the same way.
      const refusal = parseSectionSourceRefusal(message);
      if (refusal) {
        return fail(
          refusal.text ||
            "This section cannot be confirmed in the current Theme source.",
          {
            error: refusal.code,
            ...(refusal.reason ? { errors: { reason: [refusal.reason] } } : {}),
          },
        );
      }
      if (message.includes(SECTION_SOURCE_UNCONFIRMED)) {
        return fail(
          message.slice(
            message.indexOf(SECTION_SOURCE_UNCONFIRMED) +
              SECTION_SOURCE_UNCONFIRMED.length +
              2,
          ) || "This section cannot be confirmed in the current Theme source.",
          { error: SECTION_SOURCE_UNCONFIRMED },
        );
      }
      const rejected = parseRejectedContentField(message);
      if (rejected) {
        // The thrown error names the field — down to `items.0.title` for a row
        // — and why it was refused. Dropping either left the editor saying only
        // that something did not match, with no way to tell which of a dozen
        // controls to look at, let alone what to change about it.
        const detail = rejected.reason
          ? ` (${rejected.reason.replace(/-/g, " ")})`
          : "";
        return fail(
          `"${rejected.fieldKey}" does not match the Theme field declaration${detail}.`,
          {
            error: "INVALID_CONTENT_FIELD",
            errors: {
              [rejected.fieldKey]: [
                rejected.reason ?? "Does not match the declared field.",
              ],
            },
          },
        );
      }
      return failure(
        "Update storefront theme section props error",
        error,
        "UPDATE_FAILED",
        "Failed to update section props",
      );
    }
  });

/**
 * Makes fixed text in a component editable, storing this page's value for it.
 *
 * A refusal comes back with its reason — a conflict, text that cannot be a
 * field, or a shared component whose reach the author has not confirmed, with
 * the list to confirm — so the editor can say which, rather than "failed".
 */
export const promoteStorefrontThemeText = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(promoteStorefrontThemeTextInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const result = await promoteTextToField({
        ...input.data,
        createdBy: context.user.id,
      });
      if (result.ok) return ok("Text is now an editable field", result);
      if (result.error === "CONFLICT" && result.conflict === "source-generation") {
        return fail(SELECTION_SOURCE_CONFLICT_MESSAGE, { error: SELECTION_SOURCE_CONFLICT });
      }
      return fail(result.message, {
        error: result.error,
        errors:
          result.error === "SHARED_IMPACT_UNCONFIRMED"
            ? { impact: [...result.impact] }
            : result.error === "NOT_PROMOTABLE"
              ? { reason: [result.reason] }
              : result.error === "CONFLICT"
                ? { conflict: [result.conflict] }
                : undefined,
      });
    } catch (error) {
      return failure(
        "Promote storefront theme text error",
        error,
        "UPDATE_FAILED",
        "Failed to make this text editable",
      );
    }
  });

/** Prepare initial or explicitly identified existing drafts through the CAS writer. */
export const prepareInitialStorefrontThemeTemplateDraft = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(prepareInitialStorefrontThemeTemplateDraftInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const result = await storefrontThemeDal.prepareInitialTemplateDraft({
        ...input.data,
        createdBy: context.user.id,
      });
      return result
        ? ok("Initial template draft ready", result)
        : fail("Template not found", { error: "NOT_FOUND" });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes(TEMPLATE_DRAFT_GENERATION_MISMATCH)
      ) {
        return fail("Template draft or source was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      return failure(
        "Prepare initial template draft error",
        error,
        "UPDATE_FAILED",
        "Failed to prepare the initial content draft",
      );
    }
  });

type FailedPublishDeployment = Readonly<{
  success: false;
  message?: string;
  reason?: unknown;
  detail?: unknown;
  siteMigration?: SiteMigrationRefusal;
  deploymentDrift?: boolean;
  nothingSwitched?: boolean;
  failingPages?: readonly FailingPage[];
}>;

/** Thrown out of a publish's `stage`: nothing was written to D1. */
class PublishStageRefused extends Error {
  constructor(readonly outcome: FailedPublishDeployment) {
    super(outcome.message ?? "The Theme Worker could not be made ready.");
    this.name = "PublishStageRefused";
  }
}

/**
 * What the author is told when the release's Worker could not be made ready
 * (`nothingSwitched`) or could not be activated after the switch.
 */
function publishDeploymentFailure(deployed: FailedPublishDeployment) {
  if (deployed.failingPages && !deployed.deploymentDrift) {
    console.warn("Publish refused, pages failing:", deployed.failingPages);
    return fail(failingPagesMessage(deployed.failingPages), {
      error: PUBLISH_PAGES_FAILING,
      details: { kind: "publish-failing-pages", pages: deployed.failingPages },
    });
  }
  const siteMigrationRefusal = deployed.siteMigration;
  if (siteMigrationRefusal) {
    // Said with the file and D1 error, or with the statements that need the
    // owner's confirmation. The live release is as it was.
    console.error(
      `Publish site migration refused: ${siteMigrationRefusal.code}`,
      siteMigrationRefusal.file ?? "",
    );
    return fail(siteMigrationRefusal.message, {
      error: siteMigrationRefusal.code,
      reason: siteMigrationRefusal.code,
      details: siteMigrationFailureDetails(siteMigrationRefusal),
    });
  }
  // The specific reason (a plan rule or the deployer's) travels with the
  // failure, so the editor can say why rather than "retry", and it is
  // logged: the response used to be the only trace, and it carried no reason.
  const described = describeReleaseDeploymentFailure(deployed);
  console.error(
    `Publish deployment failed: ${described.error}/${described.reason}:`,
    deployed.message,
  );
  return fail(described.message, {
    error: described.error,
    reason: described.reason,
    // A plan rule's own sentence names the file and setting to change (the
    // planner's messages carry no secret values).
    ...(deployed.reason === "PLAN_REJECTED" &&
    typeof deployed.message === "string"
      ? { detail: deployed.message }
      : {}),
  });
}

export const publishStorefrontThemeTemplate = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(publishStorefrontThemeTemplateInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const { confirmDestructiveSiteMigrations, allowFailingPages, ...data } =
      input.data;
    try {
      // The lease covers the whole sequence, not just the deploy.
      //
      // `publishTemplate` moves `active_release_id` before anything is sent to
      // the Worker. Taking the lease afterwards meant a publish that lost the
      // race had already changed the pointer and then reported BUSY, leaving
      // the storefront naming release B while the Worker still ran A — the
      // exact drift the lease exists to prevent, reached through the door it
      // was not guarding.
      const owner = `publish:${crypto.randomUUID()}`;
      const held = await withDeploymentLease({
        storefrontId: data.storefrontId,
        owner,
        ports: {
          acquire: (leaseArgs) =>
            storefrontReleaseDal.acquireDeploymentLease(leaseArgs),
          beginSwitch: (leaseArgs) =>
            storefrontReleaseDal.beginDeploymentSwitch(leaseArgs),
          release: (leaseArgs) =>
            storefrontReleaseDal.releaseDeploymentLease(leaseArgs),
          keepAlive: (work) => waitUntil(work),
        },
        operation: (lease) => withPublishTimings(data, async (timings) => {
          // Decides what a deployment record means here: a skip needs the
          // current deployment policy unless the deployer is the local
          // operator-managed one, which uploads nothing either way. Every
          // other kind is held to it, an unavailable deployer included: with
          // its binding or credentials missing it can upload nothing, so a
          // publish must not report success by skipping an upload it needed.
          const deployer = createServerThemeWorkerDeployer();
          const deploymentPolicyRequired = deployer.kind !== "operator-managed";
          // Set by `stage` below, for a release a Worker serves.
          const staged: {
            skipped?: true;
            activate?: () => Promise<ReleaseDeploymentOutcome>;
          } = {};
          const result = await timings.phase("publishTemplate", () => storefrontThemeDal.publishTemplate({
            ...data,
            beforeSwitch: () => lease.beginSwitch(),
            // The Worker is uploaded, and the site's own migrations applied,
            // while D1 still names the release that is live: the switch and
            // the activation then follow each other at once, and a refusal
            // here has nothing to undo.
            stage: (target) => timings.phase("stage", async () => {
              // A publish that only changed content reuses the build that is already
              // live, so redeploying uploads bytes the Worker already serves — a
              // container start and a wrangler run for a text edit. Skipped only when
              // a previous deployment of exactly this build is recorded as having
              // succeeded; every uncertain case still deploys.
              //
              // Site secrets are part of what the Worker runs: a value set,
              // replaced or cleared since the live deploy reaches the Worker
              // only through a deploy, so a publish while one the build
              // declares is stale deploys instead of skipping. Only an
              // uploading deployer injects secrets, so only it is asked.
              if (
                canSkipThemeWorkerDeployment({
                  deployedThemeBuildId: target.previousDeployed.themeBuildId,
                  deployedPolicyVersion: target.previousDeployed.policyVersion,
                  releaseThemeBuildId: target.themeBuildId,
                  deploymentPolicyRequired,
                }) &&
                (!deploymentPolicyRequired ||
                  (await siteSecretsAllowSkip({
                    storefrontId: data.storefrontId,
                    themeBuildId: target.themeBuildId,
                    deployed: target.previousDeployed.siteSecretVersions,
                  })))
              ) {
                staged.skipped = true;
                return;
              }
              const sitePorts = serverReleaseSiteBindingPorts();
              const siteMigrations = createPublishSiteMigrationStep({
                // The D1 target is the one the approved plan binds
                // (resolved below, before planning).
                readRevisionFiles: async (sourceRevisionId, needed) =>
                  (
                    await themeRevisionStore.materializeRevision(
                      data.storefrontId,
                      data.themeId,
                      sourceRevisionId,
                      needed,
                    )
                  ).snapshot.map((file) => ({
                    path: file.path,
                    content:
                  file.encoding === "binary" || file.encoding === "utf8-blob"
                    ? null
                    : file.content,
                  })),
                createRunner: createSiteMigrationRunnerFactory(
                  cloudflareEnv as unknown as Record<string, unknown>,
                ),
                ledger: storefrontSiteMigrationRunDal,
                confirmation: confirmDestructiveSiteMigrations
                  ? {
                      token: confirmDestructiveSiteMigrations,
                      confirmedBy: context.user.id,
                    }
                  : null,
              });
              const outcome = await stageReleaseArtifact({
                release: {
                  id: target.releaseId,
                  storefrontId: data.storefrontId,
                  themeId: data.themeId,
                  sourceRevisionId: target.sourceRevisionId,
                  themeBuildId: target.themeBuildId,
                  contentPublicationId: target.contentPublicationId,
                },
                deployer,
                r2Bucket: (cloudflareEnv as unknown as { R2_BUCKET?: unknown })
                  .R2_BUCKET as never,
                ports: {
                  getBuild: (buildId) =>
                    storefrontThemeBuildDal.getBuildById(buildId),
                  // The site's own resources: resolved (and provisioned
                  // the first time) before planning, then held against
                  // Morph's own resources by the plan.
                  ...sitePorts,
                  resolveSiteBindings: (args) =>
                    timings.phase("siteBindings", () =>
                      sitePorts.resolveSiteBindings(args),
                    ),
                },
                // The site's own D1 migrations, before the switch. Only
                // publish runs them; a rollback never does.
                siteMigrations: (step) =>
                  timings.phase("siteMigrations", () => siteMigrations(step)),
                ...(allowFailingPages
                  ? {}
                  : {
                      checkPages: (trial) =>
                        timings.phase("pageCheck", () =>
                          checkUnreleasedPages({
                            storefrontId: data.storefrontId,
                            release: { ...target, themeId: data.themeId },
                            headers: trial.headers,
                            proofPath: trial.proofPath,
                          }),
                        ),
                    }),
                lease,
              });
              if (!outcome.success) throw new PublishStageRefused(outcome);
              staged.activate = outcome.activate;
            }),
            createdBy: context.user.id,
            deploymentPolicyRequired,
            verifySourceRevision: (sourceRevisionId) =>
              timings.phase("publicFiles", () => assertPublishPublicFiles(
                {
                  getRevision: (revisionId) =>
                    themeRevisionStore.getRevision(
                      data.storefrontId,
                      data.themeId,
                      revisionId,
                    ),
                  readBlob: (digest) => themeSourceStore.readBinaryFile(digest),
                  hasBlob: async (digest) =>
                    (await themeSourceStore.missingBinaryDigests([digest]))
                      .length === 0,
                },
                sourceRevisionId,
              )),
            // Under the lease, before activation: a build the production
            // deployment would refuse never becomes the active release.
            staticPublish: {
              owner,
              verify: (input) =>
                verifyStaticAstroRelease({
                  ...input,
                  enabled: astroThemesEnabled(
                    cloudflareEnv as unknown as Record<string, unknown>,
                  ),
                  bucket: (cloudflareEnv as unknown as { R2_BUCKET?: unknown })
                    .R2_BUCKET as never,
                }),
            },
            verifyProductionBuild: (build) =>
              timings.phase("verifyBuild", () => assertProductionCompatibilityFlags({
                r2Bucket: (cloudflareEnv as unknown as { R2_BUCKET?: unknown })
                  .R2_BUCKET as never,
                artifactPrefix: build.artifactPrefix,
                build: {
                  id: build.themeBuildId,
                  artifactPrefix: build.artifactPrefix,
                  storefrontId: build.storefrontId,
                  themeId: build.themeId,
                  sourceRevisionId: build.sourceRevisionId,
                  compilerId: build.compilerId,
                  status: build.status,
                  contentPublicationId: build.contentPublicationId,
                  contentDependency: build.contentDependency,
                  manifestJson: build.manifestJson,
                },
              })),
            // The page subdomains a release must keep serving; read under
            // the lease, by the domain settings' own query.
            listMappedDomainRoutes: () =>
              storefrontDomainDal.listRouteMappings(data.storefrontId),
            readSourceRevisionFiles: async (sourceRevisionId) =>
              (
                await themeRevisionStore.materializeRevision(
                  data.storefrontId,
                  data.themeId,
                  sourceRevisionId,
                )
              ).snapshot.map((file) => ({
                path: file.path,
                content:
                  file.encoding === "binary" || file.encoding === "utf8-blob"
                    ? null
                    : file.content,
              })),
          }));
          timings.themeBuildId = result?.themeBuildId ?? null;
          timings.releaseId = result?.releaseId ?? null;
          if (!result) {
            return fail("Theme template or draft revision not found", {
              error: "NOT_FOUND",
            });
          }

          if (result.unchanged) {
            return ok("Theme is already published", result);
          }

          if (result.staticSite) {
            // No Worker upload. Do not mint an interactive preview capability
            // for background capture: it would revoke the editor's session.
            return ok("Theme published", {
              ...result,
              previewCapture: "skipped" as const,
            });
          }

          // D1 activation is written atomically by publishTemplate, but the Theme
          // Worker is separate state. Let the version staged above serve now,
          // and report a failure explicitly: silently returning success would leave
          // the storefront serving the previous build while the dashboard reports
          // the new release as live.
          //
          // Concurrent publishes cannot race here — `expectedReleaseGeneration`
          // already rejects the second one before it reaches this point.
          if (result.releaseId) {
            if (staged.skipped) {
              // Carried forward: the Worker already runs this build, under
              // the policy and with the secret versions the previous record
              // names.
              const skippedReleaseId = result.releaseId;
              timings.skippedDeployment = true;
              const bookkeepingWarning = await recordDeploymentOrWarn(
                () =>
                  storefrontReleaseDal.recordDeployedThemeBuild({
                    storefrontId: data.storefrontId,
                    releaseId: skippedReleaseId,
                    themeBuildId: result.themeBuildId,
                    deploymentPolicyApplied:
                      result.previousDeployedPolicyVersion ===
                      THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
                    siteSecretVersions:
                      result.previousDeployedSiteSecretVersions ?? null,
                  }),
                {
                  storefrontId: data.storefrontId,
                  releaseId: skippedReleaseId,
                  themeBuildId: result.themeBuildId,
                },
              );
              await queueReleasePreviewCapture(
                data.storefrontId,
                result.releaseId,
              );
              return ok("Theme published", {
                ...result,
                ...(bookkeepingWarning ? { bookkeepingWarning } : {}),
              });
            }

            const releaseId = result.releaseId;
            const deployed = await timings.phase("deployment", () => deployWithRecovery({
              restore: () =>
                storefrontThemeDal.restoreFailedPublish({
                  storefrontId: data.storefrontId,
                  themeId: data.themeId,
                  templateId: data.templateId,
                  releaseId,
                  releaseGeneration: result.releaseGeneration,
                  previousActiveReleaseId: result.previousActiveReleaseId,
                  previousPublishedRevisionId:
                    result.previousPublishedRevisionId,
                  previousPublishedSourceRevisionId:
                    result.previousPublishedSourceRevisionId,
                  previousShell: result.previousShell,
                }),
              deploy: async (): Promise<ReleaseDeploymentOutcome> => {
                if (!staged.activate) {
                  return {
                    success: false,
                    reason: "DEPLOY_FAILED",
                    message: "No Theme Worker was made ready for this release.",
                  };
                }
                const activated = await staged.activate();
                // A first release has no live site beside which to try it, and
                // no visitor to keep from it: its pages are opened now, and
                // the site goes back to unpublished when they fail.
                if (
                  !activated.success ||
                  allowFailingPages ||
                  result.previousActiveReleaseId
                ) {
                  return activated;
                }
                const refused = await timings.phase("pageCheck", () =>
                  checkFirstReleasePages({
                    storefrontId: data.storefrontId,
                    releaseId,
                  }),
                );
                return refused
                  ? { success: false, reason: "PAGES_FAILING", ...refused }
                  : activated;
              },
            }));
            if (!deployed.success) return publishDeploymentFailure(deployed);

            // Recorded only now, so a failed deploy above leaves no trace that
            // would let the next publish skip a deployment that never landed.
            // The build id always (the release went live); the policy only
            // for a deployer that uploaded (deployerUploadsPlan). The release
            // is live by now, so a failed write is a warning, not a failure.
            const bookkeepingWarning = await recordDeploymentOrWarn(
              () =>
                storefrontReleaseDal.recordDeployedThemeBuild({
                  storefrontId: data.storefrontId,
                  releaseId,
                  themeBuildId: result.themeBuildId,
                  deploymentPolicyApplied: deployerUploadsPlan(deployer),
                  siteSecretVersions: deployed.siteSecretVersions ?? null,
                }),
              {
                storefrontId: data.storefrontId,
                releaseId,
                themeBuildId: result.themeBuildId,
              },
            );
            await queueReleasePreviewCapture(
              data.storefrontId,
              result.releaseId,
            );
            return ok("Theme published", {
              ...result,
              ...(bookkeepingWarning ? { bookkeepingWarning } : {}),
            });
          }

          return ok("Theme published", result);
        }),
      });

      if (!held.acquired) {
        // Nothing was written: the pointer only moves inside the lease.
        return fail(DEPLOYMENT_LEASE_BUSY_MESSAGE, {
          error: "RELEASE_DEPLOYMENT_BUSY",
        });
      }
      return held.value;
    } catch (error) {
      if (error instanceof PublishStageRefused) {
        return publishDeploymentFailure({ ...error.outcome, nothingSwitched: true });
      }
      if (error instanceof DeploymentLeaseLostError) {
        return fail(error.message, { error: "RELEASE_DEPLOYMENT_BUSY" });
      }
      const message =
        error instanceof Error ? error.message : "Failed to publish theme";
      if (message.includes("RELEASE_GENERATION_CONFLICT")) {
        return fail(
          "Another release was published. Refresh the latest release before publishing again.",
          { error: "RELEASE_GENERATION_CONFLICT" },
        );
      }
      if (message.includes(`${PUBLISH_SCOPE_CHANGED}:`)) {
        return fail(
          "The shared layout changed after you opened Publish. Nothing was published; open Publish again to review what will go live.",
          { error: PUBLISH_SCOPE_CHANGED },
        );
      }
      if (message.includes(TEMPLATE_DRAFT_CONFLICT)) {
        return fail("Template draft was modified concurrently.", {
          error: TEMPLATE_DRAFT_CONFLICT,
        });
      }
      if (message.includes("PUBLISH_PUBLIC_FILE_REFUSED")) {
        // Says which files and why: the author has to change them, and a
        // rebuild alone would not help.
        return fail(
          `These public/ files cannot be published: ${message.slice(message.indexOf("PUBLISH_PUBLIC_FILE_REFUSED:") + "PUBLISH_PUBLIC_FILE_REFUSED:".length).trim()}`,
          { error: "PUBLISH_PUBLIC_FILE_REFUSED" },
        );
      }
      // M3 Hide: said with the sections and reasons, because the author has
      // to show them again, change the code, or ask for the rebuild; the
      // live site is unchanged either way.
      for (const code of [
        PUBLISH_HIDDEN_SECTION_UNSUPPORTED,
        PUBLISH_HIDE_REBUILD_REQUIRED,
      ]) {
        if (message.includes(`${code}:`)) {
          return fail(
            message.slice(message.indexOf(`${code}:`) + code.length + 1).trim(),
            {
              error: code,
              // M3 stage 1: which documents and sections, as data, so the
              // editor can offer "Show again" on each. Additive: the message
              // and code are as before.
              ...(error instanceof PublishHiddenSectionsError
                ? { details: error.details }
                : {}),
            },
          );
        }
      }
      // Render plan v2 step 1: a native Start build refused before anything
      // was written. Said with the file and the path it would be served at,
      // or why the proof is missing: the author has to change the Theme or
      // rebuild it; the live site is unchanged.
      // A build whose Worker config sets global_fetch_private_origin,
      // refused before activation (assertProductionCompatibilityFlags): the
      // sentence names the flag and the file; the live site is unchanged.
      if (message.includes("CONFLICTING_COMPATIBILITY_FLAG:")) {
        return fail(
          message.slice(message.indexOf("CONFLICTING_COMPATIBILITY_FLAG:")).trim(),
          {
            error: "PUBLISH_BUILD_REFUSED",
            reason: "CONFLICTING_COMPATIBILITY_FLAG",
          },
        );
      }
      for (const code of [
        "NATIVE_PROOF_MISSING",
        "NATIVE_HTML_ASSET_UNAVAILABLE",
      ] as const) {
        if (message.includes(`${code}:`)) {
          return fail(message.slice(message.indexOf(`${code}:`)).trim(), {
            error: "PUBLISH_NATIVE_BUILD_REFUSED",
            reason: code,
          });
        }
      }
      // A route Document whose page the sealed source does not have, or one
      // moved after the build was made: said as it is, since the way out
      // (restore the page, open another, or build again) is in the message.
      // The same for a page a subdomain serves that the release would take
      // away: the message names the route and its hostname.
      // Nor is a refusal for the collection items this release would
      // carry: two of them under one slug, or more than a publish may hold.
      // The sentence names the collection and the way out.
      for (const code of [
        "PUBLISH_ROUTE_MISSING",
        "PUBLISH_ROUTE_MOVED",
        PUBLISH_MAPPED_ROUTE_REMOVED,
        COLLECTION_PUBLISH_SLUG_DUPLICATE,
        COLLECTION_PUBLISHED_LIMIT_EXCEEDED,
        COLLECTION_SEALED_DATA_TOO_LARGE,
      ]) {
        if (message.includes(`${code}:`)) {
          return fail(
            message.slice(message.indexOf(`${code}:`) + code.length + 1).trim(),
            { error: code },
          );
        }
      }
      if (message.includes("PUBLISH_BUILD_CONTENT_MISMATCH")) {
        return fail(
          "The build uses a different content version. Rebuild for the selected content before publishing; the existing release is unchanged.",
          { error: "PUBLISH_BUILD_CONTENT_MISMATCH" },
        );
      }
      if (message.includes("PUBLISH_RENDER_POLICY_NOT_READY")) {
        return fail(
          "This rendering mode is not ready for publication. The existing release is unchanged.",
          { error: "PUBLISH_RENDER_POLICY_NOT_READY" },
        );
      }
      // A succeeded build made before the current build guard: said as
      // such, since the author has a build and needs to know why it is not
      // enough (theme-worker-guard-version.ts).
      if (message.includes("PUBLISH_BUILD_GUARD_STALE")) {
        return fail(
          "Build Preview again: this build predates the current build guard. The existing release is unchanged.",
          { error: "PUBLISH_BUILD_GUARD_STALE" },
        );
      }
      // A succeeded build made on an earlier Start toolchain: the same,
      // said for its own reason (theme-toolchains.ts).
      if (message.includes("PUBLISH_BUILD_TOOLCHAIN_STALE")) {
        return fail(
          "Build Preview again: this build was made with an earlier toolchain that has since had a security update. The existing release is unchanged.",
          { error: "PUBLISH_BUILD_TOOLCHAIN_STALE" },
        );
      }
      if (
        message.includes("PUBLISH_BUILD_NOT_FOUND") ||
        message.includes("PUBLISH_BUILD_NOT_READY") ||
        message.includes("PUBLISH_BUILD_MISMATCH")
      ) {
        return fail(
          "Publish requires a succeeded Build Preview bound to the selected source revision.",
          { error: "PUBLISH_BUILD_NOT_READY" },
        );
      }
      return failure(
        "Publish storefront theme template error",
        error,
        "UPDATE_FAILED",
        "Failed to publish theme",
      );
    }
  });
