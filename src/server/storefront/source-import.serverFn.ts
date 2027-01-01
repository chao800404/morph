import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { SourceImportRefusal } from "@/lib/storefront/source-import";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";
import { astroThemesEnabled } from "@/lib/storefront/service/astro-themes-enabled";
import { listThemeFilesInputSchema } from "@/lib/validations/storefront-theme-file";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  importSchema,
  commitImport,
  stagedImportCommitSchema,
  commitStagedImport,
  importSessionStatusSchema,
} from "@/lib/storefront/service/source-import";

/** What a Theme can take, for an import that finds out its own framework. */
export const readImportTarget = createServerFn({ method: "GET" })
  .validator((data: unknown) => parseInput(listThemeFilesInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data }) => {
    if (!data.success) return data;
    const { storefrontId, themeId } = data.data;
    const theme = await storefrontThemeDal.readFramework(storefrontId, themeId);
    if (!theme) return fail("The theme was not found");
    const { nativeStartBuildEnabled } = await import(
      "@/lib/storefront/service/theme-build-service.factory"
    );
    return ok("Import target read", {
      framework: theme.framework,
      astroAvailable: astroThemesEnabled(
        env as unknown as Record<string, unknown>,
      ),
      ownStartPackages: nativeStartBuildEnabled(
        env as unknown as Record<string, unknown>,
      ),
    });
  });

export const importThemeSource = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(importSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data, context }) => {
    if (!data.success) return fail("The list of files to import is invalid");
    try {
      const sourceGeneration = await commitImport(
        themeSourceStore,
        data.data,
        context.user.id,
      );
      return ok("Source imported", { sourceGeneration });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (error instanceof SourceImportRefusal) return fail(message);
      if (message.startsWith("CONFLICT_"))
        return fail(
          "The workspace changed. Check again: " + data.data.files[0]?.path,
        );
      if (message.startsWith("THEME_PUBLIC_FILE_REFUSED"))
        return fail("The file was refused: " + message);
      if (
        message.startsWith("THEME_TEXT_BLOB_REFUSED") ||
        message.startsWith("TEXT_BLOB_NOT_STAGED")
      )
        return fail("The text data file was refused: " + message);
      return fail(
        "Could not import. Check the files and the workspace version again",
      );
    }
  });

export const importStagedThemeSource = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(stagedImportCommitSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data, context }) => {
    if (!data.success) return fail("The staged import session is invalid");
    if (!themeSourceStore.commitStagedImportSession) {
      return fail("Staged import sessions are not available on this server");
    }
    try {
      const committed = await commitStagedImport(
        {
          commitStagedImportSession:
            themeSourceStore.commitStagedImportSession.bind(themeSourceStore),
        },
        data.data,
        context.user.id,
      );
      return ok("Source imported", {
        sourceGeneration: committed.sourceGeneration,
        sourceManifestBytes: committed.sourceManifestBytes,
        receiptCount: committed.receiptCount,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (error instanceof SourceImportRefusal) return fail(message);
      if (message.startsWith("CONFLICT_"))
        return fail("The workspace changed. Check the staged import again.");
      if (
        message.startsWith("THEME_TEXT_BLOB_REFUSED") ||
        message.startsWith("IMPORT_RECEIPT_") ||
        message.startsWith("MANIFEST_TOO_LARGE") ||
        message.startsWith("THEME_PUBLIC_FILE_REFUSED") ||
        message.startsWith("INVALID_INPUT")
      ) {
        return fail(message);
      }
      return fail(
        "Could not commit staged import. Check the staged batches and workspace version again",
      );
    }
  });

export const checkStagedImportCommitStatus = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(importSessionStatusSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data }) => {
    if (!data.success) return fail("The import session check is invalid");
    if (!themeSourceStore.checkImportSessionStatus) {
      return fail("Import session status checks are not available on this server");
    }
    try {
      const status = await themeSourceStore.checkImportSessionStatus(data.data);
      return ok("Import status checked", status);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith("THEME_NOT_FOUND")) {
        return fail("The theme was not found");
      }
      return fail("Could not verify whether the import finished");
    }
  });
