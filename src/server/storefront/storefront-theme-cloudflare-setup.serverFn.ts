import { env, waitUntil } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import {
  buildContainersBound,
  buildSession,
} from "@/lib/storefront/service/build-session";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  applyThemeCloudflareSetupInputSchema,
  inspectThemeCloudflareSetupInputSchema,
} from "@/lib/validations/storefront-theme-cloudflare-setup";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import {
  applyThemeCloudflareSetupCore,
  inspectThemeCloudflareSetupCore,
  ThemeCloudflareSetupError,
  type ThemeCloudflareSetupDeps,
} from "./theme-cloudflare-setup.service";

function runtimeDeps(): ThemeCloudflareSetupDeps {
  const bindings = env as unknown as Record<string, unknown>;
  return {
    // Ownership is part of the read: null when the Theme is not this store's.
    readWorkspace: (storefrontId, themeId) =>
      themeSourceStore.getWorkspaceSnapshotWithGeneration(
        storefrontId,
        themeId,
      ),
    openSession: async () => {
      if (!buildContainersBound(bindings)) {
        throw new ThemeCloudflareSetupError(
          "CLOUDFLARE_SETUP_UNAVAILABLE",
          "This Morph has no build container, which writing the lockfile needs. Nothing was changed.",
        );
      }
      const { readSandboxFile } =
        await import("@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner");
      const session = await buildSession(
        bindings,
        `relock-${crypto.randomUUID()}`,
      );
      return {
        exec: (command, options) => session.exec(command, options),
        writeFile: (path, content) => session.writeFile(path, content),
        readFile: (path) => readSandboxFile(session, path),
        destroy: async () => session.destroy(),
      };
    },
    keepAlive: (work) => waitUntil(work),
    save: (storefrontId, themeId, files, options) =>
      themeSourceStore.saveFilesBatch(storefrontId, themeId, files, options),
  };
}

export const inspectThemeCloudflareSetup = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(inspectThemeCloudflareSetupInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      return ok(
        "Cloudflare setup checked",
        await inspectThemeCloudflareSetupCore(runtimeDeps(), input.data),
      );
    } catch (error) {
      if (error instanceof ThemeCloudflareSetupError) {
        return fail(error.message, { error: error.code });
      }
      return failure(
        "Inspect Cloudflare setup error",
        error,
        "CLOUDFLARE_SETUP_INSPECT_FAILED",
        "Could not check the project's Cloudflare setup.",
      );
    }
  });

export const applyThemeCloudflareSetup = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(applyThemeCloudflareSetupInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      return ok(
        "Cloudflare set up",
        await applyThemeCloudflareSetupCore(runtimeDeps(), {
          ...input.data,
          actorUserId: context.session?.user?.id,
        }),
      );
    } catch (error) {
      if (error instanceof ThemeCloudflareSetupError) {
        return fail(error.message, { error: error.code });
      }
      if (
        error instanceof Error &&
        /CONFLICT_(?:SOURCE_GENERATION|VERSION)_MISMATCH/.test(error.message)
      ) {
        return fail(
          "The project changed while it was being set up, so nothing was written. Review the list again.",
          { error: "SOURCE_GENERATION_CONFLICT" },
        );
      }
      return failure(
        "Apply Cloudflare setup error",
        error,
        "CLOUDFLARE_SETUP_FAILED",
        "Could not set up Cloudflare. Nothing was changed.",
      );
    }
  });
