import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  importSchema,
  commitImport,
} from "@/lib/storefront/service/source-import";

export const importThemeSource = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(importSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data, context }) => {
    if (!data.success) return fail("匯入檔案清單無效");
    try {
      const sourceGeneration = await commitImport(
        themeSourceStore,
        data.data,
        context.user.id,
      );
      return ok("原始碼已匯入", { sourceGeneration });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (
        /^(工作區版本|工作區仍有|需要 UTF|檔案|路徑|二進位|超過|沒有可)/.test(
          message,
        )
      )
        return fail(message);
      if (message.startsWith("CONFLICT_"))
        return fail("工作區已變更，請重新檢查：" + data.data.files[0]?.path);
      if (message.startsWith("THEME_PUBLIC_FILE_REFUSED"))
        return fail("拒絕匯入檔案：" + message);
      return fail("無法匯入，請重新檢查檔案和工作區版本");
    }
  });
