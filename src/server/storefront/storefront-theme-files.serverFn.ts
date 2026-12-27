import {
  ROUTE_FILE_TARGETING_UNPROVEN,
  routeFileTargetingRefusal,
} from "@/lib/storefront/editor/route-file-targeting";
import {
  fail,
  failure,
  ok,
  parseInput,
  type ServerFailure,
} from "@/lib/db/server-result";
import { parseHiddenSectionSourceRefusal } from "@/lib/storefront/theme-write-errors";
import {
  resolveThemeRollbackPlan,
  rollbackFileOf,
} from "@/lib/storefront/editor/theme-rollback-plan";
import { buildFileTree } from "@/lib/storefront/dal/storefront-theme-file.dal";
import {
  themeRevisionStore,
  themeSourceStore,
} from "@/lib/storefront/storage/theme-storage.server";
import type { ThemeSourceWriteTiming } from "@/lib/storefront/storage/theme-storage.types";
import {
  designWritesUnavailableReason,
  storefrontThemeDal,
} from "@/lib/storefront/dal/storefront-theme.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import {
  applyThemeManifestMigration,
  readThemeManifestMigrationSnapshot,
} from "@/lib/storefront/dal/storefront-theme-manifest-migration.dal";
import { buildThemeContentShadowReport } from "@/lib/storefront/theme-content-capability-shadow";
import { THEME_CONTENT_MODULE_PATH } from "@/lib/storefront/theme-content-slots";
import {
  buildThemeManifestMigrationPlan,
  LEGACY_THEME_MANIFEST_PATH,
  sourceIndexForLegacyManifestRevision,
  type ThemeManifestMigrationPlan,
} from "@/lib/storefront/theme-manifest-migration";
import {
  createStarterThemeWorkspaceBootstrapPlan,
  starterThemeWorkspaceFiles,
} from "@/lib/storefront/starter-theme-files";
import {
  isPreviewRuntimeStartRequired,
  starterPlanFilesRequiringStartPreview,
  STARTER_START_PREVIEW_REQUIRED_MESSAGE,
} from "@/lib/storefront/starter-upgrade-start-preview";
import {
  planNewThemePage,
  planThemePageDeletion,
} from "@/lib/storefront/compiler/theme-page-scaffold";
import {
  buildThemeRouteRegistry,
  isThemeRouteSourcePath,
  parseThemeRouteSourcePath,
} from "@/lib/storefront/compiler/theme-route-registry";
import {
  applyStarterThemeWorkspaceInputSchema,
  auditThemeContentInputSchema,
  createThemePageInputSchema,
  createThemeRevisionInputSchema,
  deleteThemePageInputSchema,
  deleteThemeFileInputSchema,
  getThemeFileInputSchema,
  initStarterThemeFilesInputSchema,
  listThemeFilesInputSchema,
  listThemeRevisionsInputSchema,
  previewStarterThemeWorkspaceInputSchema,
  previewThemeRollbackInputSchema,
  rollbackThemeRevisionInputSchema,
  saveThemeFileInputSchema,
  saveThemeFilesBatchInputSchema,
  syncAddedPagePreviewInputSchema,
  applyThemeManifestMigrationInputSchema,
  previewThemeManifestMigrationInputSchema,
} from "@/lib/validations/storefront-theme-file";
import { createServerFn } from "@tanstack/react-start";
import {
  isBinaryThemeFile,
  isBlobBackedThemeFile,
  isUtf8BlobThemeFile,
  type StorefrontThemeBinaryFileDTO,
  type StorefrontThemeFileDTO,
  type StorefrontThemeUtf8BlobFileDTO,
  type StorefrontThemeWorkspaceEntryDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { WarmPageAddPreviewSyncResult } from "./storefront-theme-preview-sync.server";
import { planConfirmedPublicUrlRewrite } from "@/lib/storefront/service/public-url-rewrite-batch";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { isEditablePublicTextPath, projectPublicTextFile } from "@/lib/storefront/editor/public-text-file";
import { THEME_PUBLIC_LIMITS } from "@/lib/storefront/theme-public-files";
import { isThemeAuthoringRefusedPath } from "@/lib/storefront/compiler/theme-start-toolchain";
import { env } from "cloudflare:workers";
import { proveAndPatchSourceDefault } from "@/lib/storefront/editor/source-default-control";
import {
  astroModuleReader,
  proveAndPatchAstroSourceDefault,
} from "@/lib/storefront/editor/astro-source-default";
import { astroParserForFiles } from "@/lib/storefront/source-language/astro-parser-client";
import {
  resolveDesignElementOperation,
  DESIGN_ELEMENT_UNSAVED_MESSAGE,
  type DesignElementOperation,
} from "@/lib/storefront/compiler/design-element-operation";
import {
  type DesignStructureRefusal,
  judgeDesignStructureWrite,
} from "@/lib/storefront/compiler/design-structure-guard";

function rejectLegacyManifestDeletion() {
  return fail(
    "The legacy theme manifest cannot be deleted through the generic file API. Run the server-owned migration after its manifest-removal gate passes.",
    { error: "MANIFEST_REMOVAL_REQUIRES_MIGRATION" },
  );
}

/**
 * The platform's own build files (`isThemeAuthoringRefusedPath`) never belong
 * in a Theme workspace: no server flow writes them there, and the editor
 * refuses to create or rename onto them. That refusal is only a convenience;
 * this is the check. Source-only files (vite.config, wrangler, the route tree)
 * are the author's and are not refused.
 *
 * Deleting one stays allowed, under the same session, generation and version
 * checks as any deletion: a workspace that already holds one cannot be built
 * (`PLATFORM_OWNED_THEME_BUILD_PATH`) or have it synced to its Live Preview
 * (`RESERVED_THEME_BUILD_PATH`), and deleting it is the way back. Moving one
 * elsewhere is not needed for that, so it is refused like any other write.
 */
function findAuthoringRefusedPath(paths: Iterable<string>): string | undefined {
  for (const path of paths) {
    if (isThemeAuthoringRefusedPath(path)) return path;
  }
  return undefined;
}

function rejectAuthoringRefusedPath(path: string) {
  return fail(
    `"${path}" is provided by the platform's build and cannot be written. It may only be deleted.`,
    { error: "THEME_PATH_REFUSED" },
  );
}

function sourceGenerationConflict(currentGeneration: number | null) {
  return fail(
    `Remote source changes detected (current generation: ${currentGeneration ?? "unknown"}): the theme working source was updated by another operation.`,
    { error: "SOURCE_GENERATION_CONFLICT" },
  );
}

/**
 * A Design element edit (operation "design-element"): checked here, not in
 * the editor.
 *
 * The edit is recomputed from the stored file of one snapshot of the Theme
 * (`getSourceSnapshot`) with the same `resolveDesignElementOperation` the
 * editor ran, judged against the sections that snapshot renders, and saved
 * only if it equals what was sent. An undo is checked the other way round
 * (`undoDesignElementEdit`): the edit, applied to the sent text, must give
 * the stored file, and is judged on the sent text against the sections
 * rendered now. Either way it is saved with `expectedSourceGeneration` set to
 * the snapshot's generation: anything that landed after the snapshot is
 * refused by the write's own CAS. The operation name only says which check
 * to run; it grants nothing. Every refusal writes nothing.
 */
async function saveDesignElementOperation(
  data: {
    storefrontId: string;
    themeId: string;
    path: string;
    content: string;
    mimeType?: string;
    expectedFileId?: string;
    expectedVersion?: number;
    expectedSourceGeneration: number;
    writeAttemptId?: string;
    createRevision?: boolean;
    revisionMessage?: string;
  },
  operation: DesignElementOperation,
  context: { user?: { id: string } | null },
) {
  try {
    const snapshot = await themeSourceStore.getSourceSnapshot(
      data.storefrontId,
      data.themeId,
    );
    if (!snapshot) {
      return fail("Theme not found or does not belong to storefront.", {
        error: "THEME_NOT_FOUND",
      });
    }
    if (snapshot.sourceGeneration !== data.expectedSourceGeneration) {
      return sourceGenerationConflict(snapshot.sourceGeneration);
    }
    const stored = snapshot.files.find((file) => file.path === data.path);
    if (
      !stored ||
      stored.id !== data.expectedFileId ||
      stored.version !== data.expectedVersion
    ) {
      return fail(
        "Version conflict detected: file was modified by another operation.",
        { error: "FILE_VERSION_CONFLICT" },
      );
    }
    const applied = resolveDesignElementOperation(
      snapshot.files,
      data.path,
      stored.content,
      data.content,
      operation,
    );
    if (applied.status === "refused") {
      return fail(applied.message, { error: applied.error });
    }
    if (applied.status === "unchanged" || applied.code !== data.content) {
      return fail(DESIGN_ELEMENT_UNSAVED_MESSAGE, {
        error: "DESIGN_ELEMENT_CONTENT_MISMATCH",
      });
    }
    const saved = await themeSourceStore.saveFile(
      data.storefrontId,
      data.themeId,
      data.path,
      applied.code,
      data.mimeType ?? stored.mimeType,
      {
        expectedFileId: stored.id,
        expectedVersion: stored.version,
        expectMissing: false,
        expectedSourceGeneration: snapshot.sourceGeneration,
        writeAttemptId: data.writeAttemptId,
        createRevision: data.createRevision,
        revisionMessage: data.revisionMessage,
        createdBy: context.user?.id,
      },
    );
    return ok("Theme file saved", saved);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
    ) {
      return sourceGenerationConflict(
        await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        ),
      );
    }
    if (
      error instanceof Error &&
      error.message.includes("CONFLICT_VERSION_MISMATCH")
    ) {
      return fail(
        "Version conflict detected: file was modified by another operation.",
        { error: "FILE_VERSION_CONFLICT" },
      );
    }
    return failure(
      "Save theme file design-element error",
      error,
      "SAVE_FAILED",
      "Failed to save theme file",
    );
  }
}

/** A structure-guard refusal: nothing was written. */
function designStructureRefused(refusal: DesignStructureRefusal) {
  return fail(refusal.message, { error: refusal.error });
}

/**
 * A Design section structure write to one file (operation
 * "design-structure"): reorder, remove, bind, and their undo, redo and
 * resends. Judged by `judgeDesignStructureWrite` on one snapshot of the
 * Theme (`getSourceSnapshot`), then saved with `expectedSourceGeneration`
 * set to that snapshot's generation: a dependency anyone changes after the
 * check (the loader's module) makes the write's own CAS refuse it. The
 * operation name selects the check; it grants nothing.
 */
async function saveDesignStructureWrite(
  data: {
    storefrontId: string;
    themeId: string;
    path: string;
    content: string;
    mimeType?: string;
    expectedFileId?: string;
    expectedVersion?: number;
    expectMissing?: boolean;
    expectedSourceGeneration: number;
    writeAttemptId?: string;
    createRevision?: boolean;
    revisionMessage?: string;
  },
  context: { user?: { id: string } | null },
) {
  try {
    const snapshot = await themeSourceStore.getSourceSnapshot(
      data.storefrontId,
      data.themeId,
    );
    if (!snapshot) {
      return fail("Theme not found or does not belong to storefront.", {
        error: "THEME_NOT_FOUND",
      });
    }
    if (snapshot.sourceGeneration !== data.expectedSourceGeneration) {
      return sourceGenerationConflict(snapshot.sourceGeneration);
    }
    const refusal = routeFileTargetingRefusal({
      framework: snapshot.framework,
      files: [...snapshot.files, data],
    });
    if (refusal) return fail(refusal, { error: ROUTE_FILE_TARGETING_UNPROVEN });
    const judged = judgeDesignStructureWrite(
      snapshot.files,
      [{ path: data.path, content: data.content }],
      [],
    );
    if (!judged.ok) return designStructureRefused(judged);
    const saved = await themeSourceStore.saveFile(
      data.storefrontId,
      data.themeId,
      data.path,
      data.content,
      data.mimeType,
      {
        expectedFileId: data.expectedFileId,
        expectedVersion: data.expectedVersion,
        expectMissing: data.expectMissing,
        expectedSourceGeneration: snapshot.sourceGeneration,
        writeAttemptId: data.writeAttemptId,
        createRevision: data.createRevision,
        revisionMessage: data.revisionMessage,
        createdBy: context.user?.id,
      },
    );
    return ok("Theme file saved", saved);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
    ) {
      return sourceGenerationConflict(
        await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        ),
      );
    }
    if (
      error instanceof Error &&
      error.message.includes("CONFLICT_VERSION_MISMATCH")
    ) {
      return fail(
        "Version conflict detected: file was modified by another operation.",
        { error: "FILE_VERSION_CONFLICT" },
      );
    }
    return failure(
      "Save theme file design-structure error",
      error,
      "SAVE_FAILED",
      "Failed to save theme file",
    );
  }
}

/**
 * Never return source bytes or mutable document bodies in a migration preview.
 * The plan itself is deliberately richer because the apply path needs it, but
 * the browser only needs the gate, diagnostics and affected identities.
 */
function publicThemeManifestMigrationPlan(plan: ThemeManifestMigrationPlan) {
  return {
    status: plan.status,
    storefrontId: plan.storefrontId,
    themeId: plan.themeId,
    sourceGeneration: plan.sourceGeneration,
    manifestFile: plan.manifestFile,
    sourceFilesBefore: plan.sourceFilesBefore.map((file) => ({
      id: file.id,
      path: file.path,
      version: file.version,
    })),
    sourceFilesAfter: plan.sourceFilesAfter.map((file) => ({
      id: file.id,
      path: file.path,
      version: file.version,
    })),
    sourceIndexAfter: plan.sourceIndexAfter
      ? {
          status: plan.sourceIndexAfter.status,
          key: plan.sourceIndexAfter.key,
          diagnostics: plan.sourceIndexAfter.diagnostics,
        }
      : null,
    documentUpdates: plan.documentUpdates.map((update) => ({
      kind: update.kind,
      id: update.id,
    })),
    historicalLegacyRefs: plan.historicalLegacyRefs,
    warnings: plan.warnings,
    rewriteCount: plan.rewriteCount,
    blockers: plan.blockers,
    report: plan.report,
  };
}

/**
 * The source files (what `listFiles` returns) and the generation they belong
 * to, from one consistent read; null when the Theme is not this storefront's.
 * Two separate reads can straddle a write and pair the files from before it
 * with the generation after it: a plan or a files list carrying that number
 * would be taken as describing a workspace it never saw.
 */
async function readSourceFilesWithGeneration(
  storefrontId: string,
  themeId: string,
): Promise<{
  sourceGeneration: number;
  files: StorefrontThemeFileDTO[];
} | null> {
  const snapshot = await themeSourceStore.getWorkspaceSnapshotWithGeneration(
    storefrontId,
    themeId,
  );
  if (!snapshot) return null;
  const files: StorefrontThemeFileDTO[] = [];
  for (const entry of snapshot.entries) {
    if (!isBlobBackedThemeFile(entry)) files.push(entry);
  }
  return { sourceGeneration: snapshot.sourceGeneration, files };
}

/**
 * D3 Hide (D5): a source write refused for an Astro Theme's hidden section,
 * answered with its own code and the DAL's text (which names the section,
 * its page and the remedy), never as a generic save failure that shows the
 * code in front of the words. Null for any other error.
 */
function hiddenSectionSourceFailure(error: unknown): ServerFailure | null {
  const refusal =
    error instanceof Error
      ? parseHiddenSectionSourceRefusal(error.message)
      : null;
  return refusal ? fail(refusal.text, { error: refusal.code }) : null;
}

export const listStorefrontThemeFiles = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(listThemeFilesInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      // Files and generation come from one consistent read. Two separate
      // reads can straddle a write and return the files from before it
      // labelled with the generation after it; the editor would then take
      // that list over a page it has just added, and drop the page.
      const snapshot = await themeSourceStore.getWorkspaceSnapshotWithGeneration(
        data.storefrontId,
        data.themeId,
      );
      // A Theme that is not this storefront's lists as empty, as it did when
      // the files and the generation were read apart.
      const entries = snapshot?.entries ?? [];
      const sourceGeneration = snapshot?.sourceGeneration;
      // One read of the whole workspace, split by kind, so the two lists
      // and the tree always describe the same moment. `files` stays source
      // only — everything that edits, previews or saves reads it as text —
      // and binary files come as metadata, never bytes.
      const files: StorefrontThemeFileDTO[] = [];
      const binaryFiles: StorefrontThemeBinaryFileDTO[] = [];
      const textBlobFiles: StorefrontThemeUtf8BlobFileDTO[] = [];
      for (const entry of entries) {
        if (isBinaryThemeFile(entry)) binaryFiles.push(entry);
        else if (isUtf8BlobThemeFile(entry)) textBlobFiles.push(entry);
        else files.push(entry);
      }
      const latestPublishedRevision = snapshot
        ? await themeRevisionStore.getLatestPublishedRevision(
            data.storefrontId,
            data.themeId,
            {
              compareWith: new Map(files.map((file) => [file.path, file.content])),
              compareBlobDigests: new Map(
                textBlobFiles.map((file) => [file.path, file.blobDigest]),
              ),
              omitMatchingContent: true,
            },
          )
        : null;
      return ok("Theme files listed", {
        files,
        binaryFiles,
        textBlobFiles,
        tree: buildFileTree(entries),
        sourceGeneration: sourceGeneration ?? 1,
        latestPublishedRevision,
      });
    } catch (error) {
      return failure(
        "List theme files error",
        error,
        "LIST_FAILED",
        "Failed to list theme files",
      );
    }
  });

/**
 * The Theme's source generation alone: whether anything was written since the
 * files a client holds, without sending those files again.
 */
export const getStorefrontThemeSourceGeneration = createServerFn({
  method: "POST",
})
  .validator((data: unknown) => parseInput(listThemeFilesInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      return ok("Theme source generation read", {
        sourceGeneration: await themeSourceStore.getSourceGeneration(
          input.data.storefrontId,
          input.data.themeId,
        ),
      });
    } catch (error) {
      return failure(
        "Read theme source generation error",
        error,
        "SOURCE_GENERATION_READ_FAILED",
        "Failed to read the theme's source generation",
      );
    }
  });

/**
 * Read-only migration evidence for a Theme that still has morph.theme.json.
 *
 * The server owns both inputs: the workspace files and the stored documents.
 * The browser cannot choose a source path or submit a precomputed report.
 */
export const auditStorefrontThemeContent = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(auditThemeContentInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const data = input.data;

    try {
      // The files and the generation are one read: the check below alone
      // cannot pair them, since the files may be read before a write that
      // both generation reads then see.
      const [source, refs] = await Promise.all([
        readSourceFilesWithGeneration(data.storefrontId, data.themeId),
        storefrontThemeDal.listComponentRefsForCapabilityAudit(
          data.storefrontId,
          data.themeId,
        ),
      ]);
      if (!refs || !source) {
        return fail("Theme not found or does not belong to storefront.", {
          error: "THEME_NOT_FOUND",
        });
      }
      const { files, sourceGeneration: sourceGenerationBefore } = source;
      // Refuse to produce a migration report if the workspace moved while
      // the documents were being sampled; otherwise the report could
      // describe a generation that never existed as a whole.
      const sourceGenerationAfter = await themeSourceStore.getSourceGeneration(
        data.storefrontId,
        data.themeId,
      );
      if (sourceGenerationAfter === null) {
        return fail("Theme not found or does not belong to storefront.", {
          error: "THEME_NOT_FOUND",
        });
      }
      if (sourceGenerationAfter !== sourceGenerationBefore) {
        return fail(
          "Theme source changed while the audit was running. Run the audit again.",
          { error: "AUDIT_STALE_SOURCE" },
        );
      }
      const report = buildThemeContentShadowReport({
        files,
        sourceGeneration: sourceGenerationAfter,
        draftRefs: refs.draftRefs,
        historicalRefs: refs.historicalRefs,
      });
      return ok("Theme content capability audit ready", report);
    } catch (error) {
      return failure(
        "Audit theme content capability error",
        error,
        "AUDIT_FAILED",
        "Failed to audit Theme content capabilities",
      );
    }
  });

/**
 * Preview the only supported path for removing morph.theme.json. This is a
 * server-owned plan: the client supplies only the Theme identity, never a
 * source path list, a manifest, or a precomputed migration decision.
 */
export const previewThemeManifestMigration = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(previewThemeManifestMigrationInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const data = input.data;

    try {
      const snapshot = await readThemeManifestMigrationSnapshot(
        data.storefrontId,
        data.themeId,
      );
      if (!snapshot) {
        return fail("Theme not found or does not belong to storefront.", {
          error: "THEME_NOT_FOUND",
        });
      }
      const plan = buildThemeManifestMigrationPlan(snapshot);
      return ok(
        plan.status === "ready"
          ? "Legacy manifest migration is ready"
          : plan.status === "not-needed"
            ? "Theme does not contain a legacy manifest"
            : "Legacy manifest migration is blocked",
        publicThemeManifestMigrationPlan(plan),
      );
    } catch (error) {
      return failure(
        "Preview legacy theme manifest migration error",
        error,
        "MANIFEST_MIGRATION_PREVIEW_FAILED",
        "Failed to prepare the legacy manifest migration",
      );
    }
  });

/**
 * Re-reads and applies a ready plan in the same request. The browser cannot
 * submit a plan or choose files. OCC guards in the D1 batch refuse the write
 * if the Theme, manifest, or any affected document moved after the read.
 */
export const applyThemeManifestMigrationServerFn = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(applyThemeManifestMigrationInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const data = input.data;

    try {
      const snapshot = await readThemeManifestMigrationSnapshot(
        data.storefrontId,
        data.themeId,
      );
      if (!snapshot) {
        return fail("Theme not found or does not belong to storefront.", {
          error: "THEME_NOT_FOUND",
        });
      }

      const plan = buildThemeManifestMigrationPlan(snapshot);
      if (plan.status === "not-needed") {
        return ok("Theme does not contain a legacy manifest", {
          status: plan.status,
          sourceGeneration: plan.sourceGeneration,
        });
      }
      if (plan.status !== "ready") {
        return fail(
          `Legacy manifest migration is blocked: ${plan.blockers.join(" ")}`,
          { error: "MANIFEST_MIGRATION_BLOCKED" },
        );
      }
      if (!plan.sourceIndexAfter) {
        return fail("The migration did not produce a source index.", {
          error: "MANIFEST_MIGRATION_BLOCKED",
        });
      }
      const readyPlan = plan as ThemeManifestMigrationPlan & {
        status: "ready";
      };

      // Blobs are immutable and content-addressed. They are written before
      // the D1 batch so the newly-created source revision can always restore
      // the exact pre-migration workspace, including morph.theme.json.
      // The plan reads source files only. The revision it writes is the way
      // back to this workspace, so binary files go into it as well; one
      // saved after the plan was read moves the source generation, which
      // the migration's own guard then refuses.
      const binaryFiles = (
        await themeSourceStore.getWorkspaceSnapshot(
          data.storefrontId,
          data.themeId,
        )
      ).filter(isBlobBackedThemeFile);
      const sourceManifest =
        await themeSourceStore.prepareSourceRevisionManifest([
          ...readyPlan.sourceFilesBefore,
          ...binaryFiles,
        ]);
      const sourceIndexBefore = sourceIndexForLegacyManifestRevision({
        files: readyPlan.sourceFilesBefore,
        sourceManifest,
      });

      const applied = await applyThemeManifestMigration({
        plan: readyPlan,
        sourceManifest,
        sourceIndexBefore,
        createdBy: context.user.id,
      });
      return ok("Legacy theme manifest migrated", {
        status: "applied" as const,
        sourceGeneration: applied.sourceGeneration,
        rewriteCount: readyPlan.rewriteCount,
        deletedPath: LEGACY_THEME_MANIFEST_PATH,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failure(
        "Apply legacy theme manifest migration error",
        error,
        message.includes("CONFLICT_THEME_MANIFEST_MIGRATION")
          ? "MANIFEST_MIGRATION_CONFLICT"
          : "MANIFEST_MIGRATION_FAILED",
        "Failed to apply the legacy manifest migration",
      );
    }
  });

/**
 * The answer to a Starter write the source store refused because the Theme
 * does not record `start` (`PREVIEW_RUNTIME_START_REQUIRED`): nothing was
 * written and the runtime was not changed.
 */
function starterStartPreviewRequired() {
  return fail(STARTER_START_PREVIEW_REQUIRED_MESSAGE, {
    error: "STARTER_START_PREVIEW_REQUIRED",
  });
}

/**
 * Whether a create puts the current Starter's own file back, byte for byte,
 * and that file needs the full Start preview. The editor's restore command
 * declares itself (`resolveStarterFileRestore`); this is the extra check for
 * a create that does not, such as an older editor's restore or the
 * Starter's bytes pasted into a new file. Such a write is held to the
 * Starter write rule. An author's own file, whatever it imports, is not a
 * Starter write and is not held to it.
 */
function createRestoresStartOnlyStarterFile(write: {
  path: string;
  content: string;
  expectMissing?: boolean;
}): boolean {
  if (!write.expectMissing) return false;
  const restored = starterThemeWorkspaceFiles().some(
    (file) => file.path === write.path && file.content === write.content,
  );
  return (
    restored &&
    starterPlanFilesRequiringStartPreview([
      { path: write.path, content: write.content },
    ]).length > 0
  );
}

/** The bytes a single-file save writes, and the Starter rule it is held to. */
type StarterRuleWrite = {
  content: string;
  mimeType?: string;
  requirePreviewRuntime?: "start";
};

/**
 * A declared restore (`operation: "restore-starter-file"`): the server
 * identifies the restore by the operation, not by the bytes it was sent.
 *
 * The Starter file is resolved here, by path, from the current Starter's
 * workspace files, and only for the content module; the request's `content` is never written. Whether it is
 * held to `start` is judged on that resolved source, so the option-B Starter
 * write rule applies whether or not the request's bytes match it. Only ever
 * a create (`expectMissing`, no file id or version): an author's file at the
 * path, edited or not, is never replaced from here, and the create
 * precondition in the save's batch refuses one that appeared meanwhile.
 */
function resolveStarterFileRestore(write: {
  path: string;
  expectMissing?: boolean;
  expectedFileId?: string;
  expectedVersion?: number;
}):
  | { ok: true; write: StarterRuleWrite }
  | { ok: false; refusal: ServerFailure } {
  if (
    !write.expectMissing ||
    write.expectedFileId !== undefined ||
    write.expectedVersion !== undefined
  ) {
    return {
      ok: false,
      refusal: fail(
        "A Starter file is restored only where the Theme has none; it never replaces a file.",
        { error: "STARTER_RESTORE_CREATE_ONLY" },
      ),
    };
  }
  // Only the content module is restorable: it is the one file the editor's
  // restore command puts back. Any other path is refused, whatever the
  // current Starter holds there.
  const starterFile =
    write.path === THEME_CONTENT_MODULE_PATH
      ? starterThemeWorkspaceFiles().find((file) => file.path === write.path)
      : undefined;
  if (!starterFile) {
    return {
      ok: false,
      refusal: fail(
        `The current Starter has no file at ${write.path} to restore.`,
        { error: "STARTER_FILE_NOT_RESTORABLE" },
      ),
    };
  }
  return {
    ok: true,
    write: {
      content: starterFile.content,
      mimeType: starterFile.mimeType,
      requirePreviewRuntime:
        starterPlanFilesRequiringStartPreview([
          { path: starterFile.path, content: starterFile.content },
        ]).length > 0
          ? "start"
          : undefined,
    },
  };
}

export const initStorefrontStarterTheme = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(initStarterThemeFilesInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const initialised = await themeSourceStore.initStarterTheme(
        data.storefrontId,
        data.themeId,
        context.user?.id,
      );
      // The init does not report the generation it committed, and the editor
      // adopts the one answered here. Read it with the files, in one read, so
      // a write landing after the init is either in both or in neither.
      const source = await readSourceFilesWithGeneration(
        data.storefrontId,
        data.themeId,
      );
      const files = source?.files ?? initialised;
      const tree = buildFileTree(files);
      return ok("Starter theme initialized", {
        files,
        tree,
        sourceGeneration: source?.sourceGeneration ?? 1,
      });
    } catch (error) {
      if (isPreviewRuntimeStartRequired(error)) {
        return starterStartPreviewRequired();
      }
      return failure(
        "Init starter theme error",
        error,
        "INIT_FAILED",
        "Failed to initialize starter theme",
      );
    }
  });

/**
 * Preview the additive Starter Theme bootstrap before mutating the workspace.
 * The plan is always calculated from server files; the browser cannot choose
 * which template files or package versions are written.
 */
export const previewStarterThemeWorkspace = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(previewStarterThemeWorkspaceInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      // The apply is guarded on the generation answered here and plans
      // again from the files it finds, so a plan shown from files older
      // than this generation would be agreed to and then not be the one
      // written: both come from one read.
      const source = await readSourceFilesWithGeneration(
        data.storefrontId,
        data.themeId,
      );
      if (!source) {
        throw new Error("Theme not found or does not belong to storefront");
      }
      const { files, sourceGeneration } = source;

      const plan = createStarterThemeWorkspaceBootstrapPlan(files);
      return ok("Starter theme bootstrap plan ready", {
        sourceGeneration,
        files: plan.files.map((file) => ({
          path: file.path,
          operation: file.expectMissing ? "create" : "update",
        })),
        deletions: plan.deletions.map((file) => ({ path: file.path })),
      });
    } catch (error) {
      return failure(
        "Preview starter theme bootstrap error",
        error,
        "STARTER_BOOTSTRAP_PREVIEW_FAILED",
        "Failed to prepare the starter theme files",
      );
    }
  });

/**
 * Apply the server-calculated Starter Theme bootstrap as one OCC-protected
 * batch. Existing authored files are preserved and all writes/deletions land
 * in the same source revision transaction.
 */
export const applyStarterThemeWorkspace = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(applyStarterThemeWorkspaceInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      // One read: the up-to-date answer hands these files and this
      // generation to the editor, which marks the files saved at it.
      const source = await readSourceFilesWithGeneration(
        data.storefrontId,
        data.themeId,
      );
      if (!source) {
        throw new Error("Theme not found or does not belong to storefront");
      }
      const { files, sourceGeneration } = source;
      const plan = createStarterThemeWorkspaceBootstrapPlan(files);
      if (plan.files.length === 0 && plan.deletions.length === 0) {
        return ok("Starter theme is already up to date", {
          files,
          sourceGeneration,
          changed: false,
        });
      }

      const saved = await themeSourceStore.saveFilesBatch(
        data.storefrontId,
        data.themeId,
        plan.files,
        {
          expectedSourceGeneration: data.expectedSourceGeneration,
          deletions: plan.deletions,
          createRevision: true,
          revisionMessage: "Bootstrap TanStack Start theme workspace",
          createdBy: context.user?.id,
          // The Starter write rule: these are the Starter's own files.
          requirePreviewRuntime:
            starterPlanFilesRequiringStartPreview(plan.files).length > 0
              ? "start"
              : undefined,
        },
      );
      const nextFiles = await themeSourceStore.listFiles(
        data.storefrontId,
        data.themeId,
      );
      return ok("Starter theme workspace bootstrapped", {
        files: nextFiles,
        sourceGeneration: saved.sourceGeneration ?? sourceGeneration + 1,
        changed: true,
      });
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (isPreviewRuntimeStartRequired(error)) {
        return starterStartPreviewRequired();
      }
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        );
        return fail(
          `Remote source changes detected before starter setup (current generation: ${latestGen ?? "unknown"}). Refresh the workspace and try again.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_VERSION_MISMATCH")
      ) {
        return fail(
          "Version conflict detected: the starter workspace changed concurrently.",
          { error: "FILE_VERSION_CONFLICT" },
        );
      }
      return failure(
        "Apply starter theme bootstrap error",
        error,
        "STARTER_BOOTSTRAP_FAILED",
        "Failed to apply the starter theme files",
      );
    }
  });

export const getStorefrontThemeFile = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(getThemeFileInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      if (isEditablePublicTextPath(data.path)) {
        const binary = await themeSourceStore.getBinaryFileByPath(data.storefrontId, data.themeId, data.path);
        if (!binary) return fail("File not found", { error: "NOT_FOUND" });
        if (binary.sizeBytes > THEME_PUBLIC_LIMITS.maxFileBytes) {
          return fail("Public text file is too large", { error: "GET_FAILED" });
        }
        const bytes = await themeSourceStore.readBinaryFile(binary.blobDigest);
        return ok("Theme file loaded", projectPublicTextFile(binary, bytes));
      }
      const file = await themeSourceStore.getFileByPath(
        data.storefrontId,
        data.themeId,
        data.path,
      );
      if (file) return ok("Theme file loaded", file);
      const textBlob = await themeSourceStore.getTextBlobFileByPath?.(
        data.storefrontId,
        data.themeId,
        data.path,
      );
      if (textBlob) {
        const MAX_EDITOR_TEXT_BLOB_READ_BYTES = 10 * 1024 * 1024;
        if (textBlob.sizeBytes > MAX_EDITOR_TEXT_BLOB_READ_BYTES) {
          return fail(
            "Text data file is too large to open inline in the editor.",
            { error: "GET_FAILED" },
          );
        }
        const bytes = await themeSourceStore.readBinaryFile(textBlob.blobDigest);
        if (bytes.byteLength !== textBlob.sizeBytes) {
          return fail("Text data file size does not match its metadata.", {
            error: "GET_FAILED",
          });
        }
        const content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
        return ok("Theme file loaded", {
          id: textBlob.id,
          storefrontId: textBlob.storefrontId,
          themeId: textBlob.themeId,
          path: textBlob.path,
          content,
          mimeType: textBlob.mimeType,
          isEntry: textBlob.isEntry,
          version: textBlob.version,
          createdAt: textBlob.createdAt,
          updatedAt: textBlob.updatedAt,
        });
      }
      return fail("File not found", { error: "NOT_FOUND" });
    } catch (error) {
      return failure(
        "Get theme file error",
        error,
        "GET_FAILED",
        "Failed to load theme file",
      );
    }
  });

export const saveStorefrontThemeFile = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(saveThemeFileInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the editor already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    if (data.path === LEGACY_THEME_MANIFEST_PATH) {
      return rejectLegacyManifestDeletion();
    }
    if (isThemeAuthoringRefusedPath(data.path)) {
      return rejectAuthoringRefusedPath(data.path);
    }
    if (data.operation === "code-default" || data.codeDefault !== undefined) {
      if (
        data.operation !== "code-default" ||
        !data.codeDefault ||
        data.expectMissing ||
        !data.expectedFileId ||
        data.expectedVersion === undefined ||
        (data.codeDefault.componentPath !== undefined &&
          data.codeDefault.componentPath !== data.path)
      ) {
        return fail(
          "Code-default writes require operation 'code-default' paired with a complete codeDefault proof on an existing component file.",
          { error: "SOURCE_DEFAULT_PROOF_REQUIRED" },
        );
      }
      try {
        const [files, currentGen] = await Promise.all([
          themeSourceStore.listFiles(data.storefrontId, data.themeId),
          themeSourceStore.getSourceGeneration(data.storefrontId, data.themeId),
        ]);
        if (currentGen === null) {
          return fail("Theme not found or does not belong to storefront.", {
            error: "THEME_NOT_FOUND",
          });
        }
        if (currentGen !== data.expectedSourceGeneration) {
          return fail(
            `Remote source changes detected (current generation: ${currentGen}): the theme working source was updated by another operation.`,
            { error: "SOURCE_GENERATION_CONFLICT" },
          );
        }
        const currentFile = files.find((file) => file.path === data.path);
        if (
          !currentFile ||
          currentFile.id !== data.expectedFileId ||
          currentFile.version !== data.expectedVersion
        ) {
          return fail(
            "Version conflict detected: file was modified by another operation.",
            { error: "FILE_VERSION_CONFLICT" },
          );
        }
        const genAfterRead = await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        );
        if (genAfterRead !== data.expectedSourceGeneration) {
          return fail(
            `Remote source changes detected (current generation: ${genAfterRead ?? "unknown"}): the theme working source was updated by another operation.`,
            { error: "SOURCE_GENERATION_CONFLICT" },
          );
        }

        // D2 row 31: an `.astro` component's default is proven on the same
        // snapshot by the same rules, read through the `.astro` parser.
        const proof = data.path.endsWith(".astro")
          ? await proveAndPatchAstroSourceDefault({
              files,
              componentSourcePath: data.path,
              fieldKey: data.codeDefault.fieldKey,
              expectedCurrentDefault: data.codeDefault.expectedCurrentDefault,
              value: data.codeDefault.value,
              project: astroModuleReader({
                binding: astroParserForFiles(env, files),
              }),
            })
          : proveAndPatchSourceDefault({
              files,
              componentSourcePath: data.path,
              componentName: data.codeDefault.componentName,
              fieldKey: data.codeDefault.fieldKey,
              expectedCurrentDefault: data.codeDefault.expectedCurrentDefault,
              value: data.codeDefault.value,
            });
        if (proof.status === "refused") {
          return fail(proof.message, { error: proof.error });
        }
        if (proof.noop) {
          return ok(
            "Theme file saved",
            Object.assign(
              { ...currentFile },
              { sourceGeneration: currentGen, noop: true as const },
            ),
          );
        }

        const saved = await themeSourceStore.saveFile(
          data.storefrontId,
          data.themeId,
          data.path,
          proof.nextContent,
          data.mimeType ?? currentFile.mimeType,
          {
            expectedFileId: data.expectedFileId,
            expectedVersion: data.expectedVersion,
            expectMissing: false,
            expectedSourceGeneration: data.expectedSourceGeneration,
            writeAttemptId: data.writeAttemptId,
            createRevision: data.createRevision,
            revisionMessage:
              data.revisionMessage ??
              `Update ${data.codeDefault.fieldKey} default in ${data.path}`,
            createdBy: context.user?.id,
          },
        );
        return ok("Theme file saved", saved);
      } catch (error) {
        const hiddenRefusal = hiddenSectionSourceFailure(error);
        if (hiddenRefusal) return hiddenRefusal;
        if (
          error instanceof Error &&
          error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
        ) {
          const latestGen = await themeSourceStore.getSourceGeneration(
            data.storefrontId,
            data.themeId,
          );
          return fail(
            `Remote source changes detected (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
            { error: "SOURCE_GENERATION_CONFLICT" },
          );
        }
        if (
          error instanceof Error &&
          error.message.includes("CONFLICT_VERSION_MISMATCH")
        ) {
          return fail(
            "Version conflict detected: file was modified by another operation.",
            { error: "FILE_VERSION_CONFLICT" },
          );
        }
        return failure(
          "Save theme file code-default error",
          error,
          "SAVE_FAILED",
          "Failed to save theme file default",
        );
      }
    }
    if (data.operation === "design-element" || data.designElement) {
      if (data.operation !== "design-element" || !data.designElement) {
        return fail(
          "A design-element write needs operation 'design-element' with its operation.",
          { error: "DESIGN_ELEMENT_OPERATION_REQUIRED" },
        );
      }
      return saveDesignElementOperation(data, data.designElement, context);
    }
    if (data.operation === "design-structure") {
      return saveDesignStructureWrite(data, context);
    }
    // What is written. A declared restore writes the Starter file the server
    // resolves for the path; anything else writes the request's bytes, and a
    // create of the Starter's own Start-only bytes is still held to `start`.
    let write: StarterRuleWrite = {
      content: data.content,
      mimeType: data.mimeType,
      requirePreviewRuntime: createRestoresStartOnlyStarterFile(data)
        ? "start"
        : undefined,
    };
    if (data.operation === "restore-starter-file") {
      const restore = resolveStarterFileRestore(data);
      if (!restore.ok) return restore.refusal;
      write = restore.write;
    }
    try {
      const saved = await themeSourceStore.saveFile(
        data.storefrontId,
        data.themeId,
        data.path,
        write.content,
        write.mimeType,
        {
          expectedFileId: data.expectedFileId,
          expectedVersion: data.expectedVersion,
          expectMissing: data.expectMissing,
          expectedSourceGeneration: data.expectedSourceGeneration,
          writeAttemptId: data.writeAttemptId,
          createRevision: data.createRevision,
          revisionMessage: data.revisionMessage,
          createdBy: context.user?.id,
          // A Starter file put back is held to `start` in the save's own
          // batch when that file needs it.
          requirePreviewRuntime: write.requirePreviewRuntime,
        },
      );
      return ok("Theme file saved", saved);
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (isPreviewRuntimeStartRequired(error)) {
        return starterStartPreviewRequired();
      }
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        );
        return fail(
          `Remote source changes detected (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }

      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_VERSION_MISMATCH")
      ) {
        return fail(
          "Version conflict detected: file was modified by another operation.",
          { error: "FILE_VERSION_CONFLICT" },
        );
      }

      return failure(
        "Save theme file error",
        error,
        "SAVE_FAILED",
        "Failed to save theme file",
      );
    }
  });

export const saveStorefrontThemeFilesBatch = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(saveThemeFilesBatchInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the editor already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    if (
      data.deletions?.some(
        (deletion) => deletion.path === LEGACY_THEME_MANIFEST_PATH,
      )
    ) {
      return rejectLegacyManifestDeletion();
    }
    // The whole batch, checked before anything is written. Deletions are
    // not: removing one of these is allowed.
    const refusedPath = findAuthoringRefusedPath([
      ...data.files.map((file) => file.path),
      ...(data.routePathMoves ?? []).flatMap((move) => [
        move.fromSourcePath,
        move.toSourcePath,
      ]),
      ...(data.binaryCopies ?? []).map((copy) => copy.to),
    ]);
    if (refusedPath !== undefined) {
      return rejectAuthoringRefusedPath(refusedPath);
    }
    let expectedSourceGeneration = data.expectedSourceGeneration;
    if (data.operation === "design-structure") {
      // A Design structure batch writes and removes source only; anything
      // else in it is not what the guard judges.
      if (
        data.publicUrlRewrite ||
        (data.routePathMoves?.length ?? 0) > 0 ||
        (data.binaryCopies?.length ?? 0) > 0
      ) {
        return fail(
          "A Design structure write carries source files and deletions only.",
          { error: "DESIGN_STRUCTURE_SHAPE" },
        );
      }
      const snapshot = await themeSourceStore.getSourceSnapshot(
        data.storefrontId,
        data.themeId,
      );
      if (!snapshot) {
        return fail("Theme not found or does not belong to storefront.", {
          error: "THEME_NOT_FOUND",
        });
      }
      if (snapshot.sourceGeneration !== data.expectedSourceGeneration) {
        return sourceGenerationConflict(snapshot.sourceGeneration);
      }
      const refusal = routeFileTargetingRefusal({
        framework: snapshot.framework,
        files: [...snapshot.files, ...data.files],
      });
      if (refusal) return fail(refusal, { error: ROUTE_FILE_TARGETING_UNPROVEN });
      const judged = judgeDesignStructureWrite(
        snapshot.files,
        data.files,
        (data.deletions ?? []).map((deletion) => deletion.path),
      );
      if (!judged.ok) return designStructureRefused(judged);
      // Committed against the generation the check read: whatever lands in
      // between makes the batch's own CAS refuse all of it.
      expectedSourceGeneration = snapshot.sourceGeneration;
    }
    try {
      let files = data.files;
      if (data.publicUrlRewrite) {
        // Planned from the source as saved, not taken from the editor.
        const confirmed = await planConfirmedPublicUrlRewrite(
          themeSourceStore,
          {
            storefrontId: data.storefrontId,
            themeId: data.themeId,
            expectedSourceGeneration: data.expectedSourceGeneration,
            files: data.files,
            deletions: data.deletions ?? [],
            binaryCopies: data.binaryCopies ?? [],
            publicUrlRewrite: data.publicUrlRewrite,
          },
        );
        if (!confirmed.ok) {
          return fail(confirmed.reason, { error: confirmed.error });
        }
        files = confirmed.files;
      }
      const saved = await themeSourceStore.saveFilesBatch(
        data.storefrontId,
        data.themeId,
        files,
        {
          expectedSourceGeneration,
          deletions: data.deletions,
          routePathMoves: data.routePathMoves,
          binaryCopies: data.binaryCopies,
          createRevision: data.createRevision,
          revisionMessage: data.revisionMessage,
          createdBy: context.user?.id,
        },
      );
      return ok("Theme files batch saved", {
        files: saved,
        sourceGeneration: saved.sourceGeneration ?? 1,
      });
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        );
        return fail(
          `Remote source changes detected in batch (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }

      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_VERSION_MISMATCH")
      ) {
        return fail(
          "Version conflict detected in batch: one or more files were modified concurrently.",
          { error: "FILE_VERSION_CONFLICT" },
        );
      }

      if (
        error instanceof Error &&
        error.message.startsWith("THEME_PUBLIC_FILE_REFUSED")
      ) {
        return fail(
          error.message.replace(/^THEME_PUBLIC_FILE_REFUSED:\s*/, ""),
          { error: "THEME_PUBLIC_FILE_REFUSED" },
        );
      }

      if (
        error instanceof Error &&
        (error.message.includes("ROUTE_DOCUMENT_MOVE_UNSUPPORTED") ||
          error.message.includes("ROUTE_DOCUMENT_MOVE_CONFLICT") ||
          error.message.includes("INVALID_ROUTE_DOCUMENT_MOVE"))
      ) {
        return fail(error.message, { error: "ROUTE_DOCUMENT_MOVE_REJECTED" });
      }

      return failure(
        "Save theme files batch error",
        error,
        "SAVE_FAILED",
        "Failed to save theme files batch",
      );
    }
  });

/**
 * Why pages may not be added to or removed from this Theme, or null when
 * they may. A page here is a TanStack Start route file, so a Theme whose
 * record names another framework is refused by its record, read here on the
 * server, before its files are planned as Start's: planned that way, an
 * Astro Theme still holding the Starter's routes would get a TSX page its
 * site never serves. The framework is recorded once and never converted, so
 * reading it apart from the write races nothing.
 */
async function pageWritesUnavailableReason(
  storefrontId: string,
  themeId: string,
): Promise<string | null> {
  return designWritesUnavailableReason(
    await storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId),
  );
}

/**
 * Creates the source file for a page an author asked for.
 *
 * A Theme's routes are read from its files, so this writes one file and the
 * page exists. The address is planned again here rather than trusted from the
 * editor — the editor plans it too, but only to answer the author while they
 * type.
 *
 * The whole route table is rebuilt with the new file included before anything
 * is written. A page that would leave the Theme unable to describe its own
 * routes is refused while refusing still costs nothing.
 *
 * The generation is the caller's, never one read here. A page added against
 * source the author has not seen would be accepted, and the editor would then
 * treat itself as current while still holding the older copy of every other
 * file — the next save of any of them would overwrite work it never showed.
 */
export const createStorefrontThemePage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(createThemePageInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, routePath, expectedSourceGeneration } =
      input.data;

    const totalStartedAt = Date.now();
    const unavailableStartedAt = Date.now();
    const unavailable = await pageWritesUnavailableReason(
      storefrontId,
      themeId,
    );
    const unavailableMs = Date.now() - unavailableStartedAt;
    if (unavailable) {
      return fail(unavailable, { error: "THEME_FRAMEWORK_UNAVAILABLE" });
    }

    // Read for planning, not for the write: the page has to be checked against
    // the theme as it actually is, while the write is still held to what the
    // author was looking at.
    const listStartedAt = Date.now();
    let entries: readonly StorefrontThemeWorkspaceEntryDTO[];
    let snapshotGeneration: number | undefined;
    if (
      typeof themeSourceStore.getWorkspaceSnapshotWithGeneration === "function"
    ) {
      const snapshot = await themeSourceStore.getWorkspaceSnapshotWithGeneration(
        storefrontId,
        themeId,
      );
      entries = snapshot?.entries ?? [];
      snapshotGeneration = snapshot?.sourceGeneration;
    } else {
      entries = await themeSourceStore.getWorkspaceSnapshot(
        storefrontId,
        themeId,
      );
    }
    const listFilesMs = Date.now() - listStartedAt;
    const files = entries.filter(
      (entry): entry is StorefrontThemeFileDTO => !isBlobBackedThemeFile(entry),
    );
    const registryStartedAt = Date.now();
    const plan = planNewThemePage({
      requestedPath: routePath,
      existingPaths: files.map((file) => file.path),
    });
    if (!plan.ok) {
      return fail(plan.reason, { error: "INVALID_PAGE_PATH" });
    }

    const registry = buildThemeRouteRegistry([
      ...files.map((file) => ({ path: file.path, content: file.content })),
      { path: plan.sourcePath, content: plan.content },
    ]);
    const registryMs = Date.now() - registryStartedAt;
    if (!registry.valid) {
      return fail(
        `Adding ${plan.routePath} would leave this theme's routes invalid.`,
        { error: "INVALID_ROUTE_REGISTRY" },
      );
    }

    let sourceGeneration: number | undefined;
    let savedFile: StorefrontThemeFileDTO | undefined;
    let writeTiming: ThemeSourceWriteTiming | undefined;
    const writeStartedAt = Date.now();
    try {
      const saved = await themeSourceStore.saveFile(
        storefrontId,
        themeId,
        plan.sourcePath,
        plan.content,
        "text/tsx",
        {
          expectMissing: true,
          expectedSourceGeneration,
          writeAttemptId: input.data.writeAttemptId,
          createdBy: context.user?.id,
          createRevision: true,
          revisionMessage: `Add page ${plan.routePath}`,
          workspaceSnapshot: entries,
          onTiming: (timing) => {
            writeTiming = timing;
          },
        },
      );
      savedFile = saved;
      sourceGeneration = saved.sourceGeneration;
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          storefrontId,
          themeId,
        );
        return fail(
          `Remote source changes detected (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }
      return failure(
        "createStorefrontThemePage",
        error,
        "PAGE_CREATE_FAILED",
        "Could not add the page.",
      );
    }
    const writeMs = Date.now() - writeStartedAt;
    const pageWriteMs = Date.now() - totalStartedAt;
    console.info(
      "[preview-observe] page-write",
      JSON.stringify({
        op: "add",
        routePath: plan.routePath,
        fileCount: entries.length,
        unavailableMs,
        listFilesMs,
        registryMs,
        writeMs,
        manifestMs: writeTiming?.manifestMs ?? null,
        dalWriteMs: writeTiming?.dalWriteMs ?? null,
        d1SqlMs: writeTiming?.d1SqlMs ?? null,
        totalMs: pageWriteMs,
      }),
    );

    let previewSync: WarmPageAddPreviewSyncResult | undefined;
    if (
      input.data.warmPreviewSync === true &&
      savedFile &&
      typeof context.user?.id === "string" &&
      typeof sourceGeneration === "number" &&
      (snapshotGeneration === undefined ||
        snapshotGeneration === expectedSourceGeneration)
    ) {
      const { tryWarmAddPagePreviewSync } = await import(
        "./storefront-theme-preview-sync.server"
      );
      previewSync = await tryWarmAddPagePreviewSync({
        storefrontId,
        themeId,
        userId: context.user.id,
        entries: [...entries, savedFile],
        sourceGeneration,
        addedSourcePath: plan.sourcePath,
        addedRoutePath: plan.routePath,
      });
    }

    // The generation this write produced, so the editor can adopt exactly the
    // change it caused. Adopting whatever is current instead would silently
    // swallow a change someone else made in between.
    //
    // `file` is the row this write created, id and version included, so the
    // editor can list the page without a second read of the whole workspace.
    //
    // `previewOpId` names this add to the preview sync the editor asks for
    // next (`syncAddedPagePreview`): the receipt it sent, or one made here.
    // Nothing of the preview has been touched when this answers.
    return ok("Page added", {
      sourcePath: plan.sourcePath,
      routePath: plan.routePath,
      sourceGeneration,
      file: savedFile,
      pageWriteMs,
      ...(input.data.warmPreviewSync === "separate"
        ? { previewOpId: input.data.writeAttemptId ?? crypto.randomUUID() }
        : {}),
      ...(previewSync ? { previewSync } : {}),
    });
  });

/**
 * Shows a page an add has already committed on the caller's warm full Start
 * preview: the second half of an add, asked for by the editor once the add
 * has answered, so the author is told "Added" as soon as the page is
 * durable instead of after the preview has caught up.
 *
 * It writes nothing to the Theme. Who may ask is decided as for the add
 * (the same middleware, the same record read): a Theme this storefront does
 * not have, or one of another framework, is refused. The page is then read
 * from the Theme as it is now, never taken from the request: a Theme at any
 * generation but the one the add produced is answered as superseded, and a
 * file and address that do not belong together are refused.
 *
 * What it then does is `tryWarmAddPagePreviewSync`, unchanged: the preview
 * start, with its claim, fence, router-signed evidence gate and currentness
 * checks. That never throws back, and every outcome but `applied` leaves the
 * editor to start the preview itself, from storage. So does a lost answer.
 *
 * The answer names the add and attempt it was asked for; the editor takes it
 * only for the add and attempt it still owes.
 */
export const syncAddedPagePreview = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(syncAddedPagePreviewInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const {
      storefrontId,
      themeId,
      sourcePath,
      routePath,
      sourceGeneration,
      opId,
      attempt,
    } = input.data;
    const syncStartedAt = Date.now();

    const framework = await storefrontThemeBuildDal.readThemeFramework(
      storefrontId,
      themeId,
    );
    if (framework === undefined) {
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const unavailable = designWritesUnavailableReason(framework);
    if (unavailable) {
      return fail(unavailable, { error: "THEME_FRAMEWORK_UNAVAILABLE" });
    }
    if (typeof context.user?.id !== "string") {
      return fail("Sign in to preview this theme.", { error: "UNAUTHORIZED" });
    }
    if (
      !isThemeRouteSourcePath(sourcePath) ||
      parseThemeRouteSourcePath(sourcePath)?.fullPath !== routePath
    ) {
      return fail(`${sourcePath} is not the page ${routePath}.`, {
        error: "INVALID_PAGE_PATH",
      });
    }

    const answer = (previewSync: WarmPageAddPreviewSyncResult) =>
      ok("Preview sync answered", {
        opId,
        attempt,
        sourcePath,
        routePath,
        sourceGeneration,
        previewSync,
      });
    const fallback = (reason: string) =>
      answer({ status: "fallback", reason, syncMs: Date.now() - syncStartedAt });

    let entries: readonly StorefrontThemeWorkspaceEntryDTO[];
    let currentGeneration: number | null | undefined;
    if (
      typeof themeSourceStore.getWorkspaceSnapshotWithGeneration === "function"
    ) {
      const snapshot = await themeSourceStore.getWorkspaceSnapshotWithGeneration(
        storefrontId,
        themeId,
      );
      entries = snapshot?.entries ?? [];
      currentGeneration = snapshot?.sourceGeneration;
    } else {
      // Generation first: files read after a later write then carry an older
      // number and are refused below, never the other way round.
      currentGeneration = await themeSourceStore.getSourceGeneration(
        storefrontId,
        themeId,
      );
      entries = await themeSourceStore.getWorkspaceSnapshot(
        storefrontId,
        themeId,
      );
    }
    // The Theme moved on (or this reader is behind the add): these files are
    // not the ones the page was added to, and a start from them would not be
    // this add's.
    if (currentGeneration !== sourceGeneration) return fallback("superseded");
    if (
      !entries.some(
        (entry) => !isBlobBackedThemeFile(entry) && entry.path === sourcePath,
      )
    ) {
      return fallback("page-missing");
    }

    const { tryWarmAddPagePreviewSync } = await import(
      "./storefront-theme-preview-sync.server"
    );
    return answer(
      await tryWarmAddPagePreviewSync({
        storefrontId,
        themeId,
        userId: context.user.id,
        entries,
        sourceGeneration,
        addedSourcePath: sourcePath,
        addedRoutePath: routePath,
      }),
    );
  });

/**
 * Removes a page and the address it answered on.
 *
 * Deleting a route file deletes a URL, and some route files hold the Theme up
 * rather than serve a page. The whole route table is rebuilt without the file
 * before anything is removed, so a deletion that would leave the Theme unable
 * to describe its own routes — or with no page at all — is refused while
 * refusing still costs nothing.
 *
 * A revision of the workspace with the page still in it is written in the
 * same batch as the delete, and the delete is refused if it cannot be. This
 * is the one editor action that destroys work outright, and rollback is the
 * only way back.
 */
export const deleteStorefrontThemePage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(deleteThemePageInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const {
      storefrontId,
      themeId,
      sourcePath,
      expectedFileId,
      expectedVersion,
      expectedSourceGeneration,
    } = input.data;

    const totalStartedAt = Date.now();
    const unavailableStartedAt = Date.now();
    const unavailable = await pageWritesUnavailableReason(
      storefrontId,
      themeId,
    );
    const unavailableMs = Date.now() - unavailableStartedAt;
    if (unavailable) {
      return fail(unavailable, { error: "THEME_FRAMEWORK_UNAVAILABLE" });
    }

    const listStartedAt = Date.now();
    const entries = await themeSourceStore.getWorkspaceSnapshot(
      storefrontId,
      themeId,
    );
    const listFilesMs = Date.now() - listStartedAt;
    const files = entries.filter(
      (entry): entry is StorefrontThemeFileDTO => !isBlobBackedThemeFile(entry),
    );
    const registryStartedAt = Date.now();
    const plan = planThemePageDeletion({
      sourcePath,
      files: files.map((file) => ({ path: file.path, content: file.content })),
    });
    const registryMs = Date.now() - registryStartedAt;
    if (!plan.ok) {
      return fail(plan.reason, { error: "PAGE_NOT_DELETABLE" });
    }

    let writeTiming: ThemeSourceWriteTiming | undefined;
    const writeStartedAt = Date.now();
    try {
      // The pre-delete revision is written in the delete's own atomic batch,
      // and a delete whose revision cannot be written is refused.
      const deleted = await themeSourceStore.deleteFile(
        storefrontId,
        themeId,
        plan.sourcePath,
        expectedFileId,
        expectedVersion,
        {
          expectedSourceGeneration,
          requireRevision: true,
          revisionMessage: `Delete page ${plan.routePath}`,
          createdBy: context.user?.id,
          workspaceSnapshot: entries,
          onTiming: (timing) => {
            writeTiming = timing;
          },
        },
      );
      if (!deleted) {
        return fail("Could not delete the page.", { error: "DELETE_FAILED" });
      }
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          storefrontId,
          themeId,
        );
        return fail(
          `Remote source changes detected (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }
      return failure(
        "deleteStorefrontThemePage",
        error,
        "PAGE_DELETE_FAILED",
        "Could not delete the page.",
      );
    }
    const writeMs = Date.now() - writeStartedAt;
    console.info(
      "[preview-observe] page-write",
      JSON.stringify({
        op: "delete",
        routePath: plan.routePath,
        fileCount: entries.length,
        unavailableMs,
        listFilesMs,
        registryMs,
        writeMs,
        manifestMs: writeTiming?.manifestMs ?? null,
        dalWriteMs: writeTiming?.dalWriteMs ?? null,
        d1SqlMs: writeTiming?.d1SqlMs ?? null,
        totalMs: Date.now() - totalStartedAt,
      }),
    );

    // The delete committed only at expectedSourceGeneration and advanced it
    // by one. A read now could return a later writer's generation.
    return ok("Page deleted", {
      sourcePath: plan.sourcePath,
      routePath: plan.routePath,
      sourceGeneration: expectedSourceGeneration + 1,
    });
  });

export const deleteStorefrontThemeFile = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(deleteThemeFileInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    if (data.path === LEGACY_THEME_MANIFEST_PATH) {
      return rejectLegacyManifestDeletion();
    }
    try {
      const success = await themeSourceStore.deleteFile(
        data.storefrontId,
        data.themeId,
        data.path,
        data.expectedFileId,
        data.expectedVersion,
        {
          expectedSourceGeneration: data.expectedSourceGeneration,
        },
      );
      if (!success)
        return fail("Failed to delete file", { error: "DELETE_FAILED" });
      // Committed only at the expected generation, advanced by one; a read
      // now could return a later writer's.
      return ok("Theme file deleted", {
        path: data.path,
        sourceGeneration: data.expectedSourceGeneration + 1,
      });
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_SOURCE_GENERATION_MISMATCH")
      ) {
        const latestGen = await themeSourceStore.getSourceGeneration(
          data.storefrontId,
          data.themeId,
        );
        return fail(
          `Remote source changes detected before delete (current generation: ${latestGen ?? "unknown"}): the theme working source was updated by another operation.`,
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }

      if (
        error instanceof Error &&
        error.message.includes("CONFLICT_VERSION_MISMATCH")
      ) {
        return fail(
          "Version conflict detected: file was modified or replaced before delete.",
          { error: "FILE_VERSION_CONFLICT" },
        );
      }
      return failure(
        "Delete theme file error",
        error,
        "DELETE_FAILED",
        "Failed to delete theme file",
      );
    }
  });

export const listStorefrontThemeRevisions = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(listThemeRevisionsInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already renders.
    // Letting the ZodError escape the validator instead would reach the
    // browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      const revisions = await themeRevisionStore.listRevisions(
        data.storefrontId,
        data.themeId,
        { limit: data.limit, offset: data.offset },
      );
      return ok("Theme revisions listed", revisions);
    } catch (error) {
      return failure(
        "List theme revisions error",
        error,
        "LIST_FAILED",
        "Failed to list theme revisions",
      );
    }
  });

/**
 * What rolling back to a revision would do, before anything is written.
 *
 * Rollback replaces the whole workspace, so an author has to be able to see
 * which files it restores and which it deletes. Only paths are returned: the
 * question is which files change, and shipping every file's content to answer
 * it would send the whole theme twice.
 */
export const previewStorefrontThemeRollback = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(previewThemeRollbackInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      // The workspace and its generation are one read: the rollback is
      // accepted at this generation, so the plan must describe its files.
      const [workspace, target] = await Promise.all([
        themeSourceStore.getWorkspaceSnapshotWithGeneration(
          data.storefrontId,
          data.themeId,
        ),
        themeRevisionStore.materializeRevisionByNumber(
          data.storefrontId,
          data.themeId,
          data.revisionNumber,
        ),
      ]);
      if (!workspace) {
        throw new Error("Theme not found or does not belong to storefront");
      }
      const { entries: current, sourceGeneration } = workspace;
      // The whole workspace against the whole revision: source by its text,
      // binary files by digest. Rollback replaces both, so the plan an
      // author agrees to names the images it restores, replaces or deletes.
      const plan = resolveThemeRollbackPlan({
        current: current.map(rollbackFileOf),
        target: target.snapshot.map(rollbackFileOf),
      });
      const routeDocuments = await themeRevisionStore.planRouteDocumentRollback(
        data.storefrontId,
        data.themeId,
        {
          sourceGeneration: target.sourceGeneration ?? null,
          paths: target.snapshot.map((file) => file.path),
        },
      );
      return ok("Theme rollback plan ready", {
        // Carried back so the apply can be refused if the workspace moved
        // between seeing this plan and agreeing to it.
        sourceGeneration,
        revisionNumber: data.revisionNumber,
        ...plan,
        routeDocumentMoves: routeDocuments.ok
          ? routeDocuments.documentMoves.map(
              ({ fromRoutePath, toRoutePath }) => ({
                fromRoutePath,
                toRoutePath,
              }),
            )
          : [],
        routeDocumentConflict: routeDocuments.ok
          ? null
          : routeDocuments.message,
      });
    } catch (error) {
      return failure(
        "Preview theme rollback error",
        error,
        "ROLLBACK_PREVIEW_FAILED",
        "Failed to prepare the rollback plan",
      );
    }
  });

export const rollbackStorefrontThemeRevision = createServerFn({
  method: "POST",
})
  .validator((data: unknown) =>
    parseInput(rollbackThemeRevisionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      const files = await themeRevisionStore.rollbackToRevision(
        data.storefrontId,
        data.themeId,
        data.revisionNumber,
        {
          expectedSourceGeneration: data.expectedSourceGeneration,
          createdBy: context.user?.id,
        },
      );
      const tree = buildFileTree(files);
      return ok("Theme rolled back to revision", {
        files,
        tree,
        // The rollback is one batch guarded on the expected generation, which
        // it advances by exactly one. The editor accepts this, or its next
        // save would be refused as a remote change it has already applied.
        sourceGeneration: data.expectedSourceGeneration + 1,
      });
    } catch (error) {
      const hiddenRefusal = hiddenSectionSourceFailure(error);
      if (hiddenRefusal) return hiddenRefusal;
      if (
        error instanceof Error &&
        error.message.includes("ROLLBACK_ROUTE_DOCUMENT_CONFLICT")
      ) {
        return fail(error.message, {
          error: "ROLLBACK_ROUTE_DOCUMENT_CONFLICT",
        });
      }
      return failure(
        "Rollback theme revision error",
        error,
        "ROLLBACK_FAILED",
        "Failed to rollback theme revision",
      );
    }
  });

export const createStorefrontThemeRevision = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(createThemeRevisionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      const revision = await themeRevisionStore.createRevision(
        data.storefrontId,
        data.themeId,
        {
          message: data.message ?? "Published Theme Source",
          source: data.source ?? "manual",
          expectedSourceGeneration: data.expectedSourceGeneration,
          createdBy: context.user?.id,
        },
      );
      return ok("Theme revision created", revision);
    } catch (error) {
      return failure(
        "Create theme revision error",
        error,
        "CREATE_FAILED",
        "Failed to create theme revision",
      );
    }
  });
