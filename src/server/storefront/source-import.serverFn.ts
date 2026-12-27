import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { SourceImportRefusal } from "@/lib/storefront/source-import";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  importSchema,
  commitImport,
} from "@/lib/storefront/service/source-import";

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
