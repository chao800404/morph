import { buildSession } from "@/lib/storefront/service/build-session";
import { createBuildContainerExternalAssetAcquirer } from "@/lib/storefront/external-assets/external-asset-container-runner";
import { env, waitUntil } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import type { R2BucketLike } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import { storefrontThemeFileDal } from "@/lib/storefront/dal/storefront-theme-file.dal";
import {
  EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE,
  isCloudflareWorkersRuntime,
} from "@/lib/storefront/external-assets/external-asset-worker-transport";
import { CloudflareR2ThemeSourceBlobStore } from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import {
  themeRevisionStore,
  themeSourceStore,
} from "@/lib/storefront/storage/theme-storage.server";
import {
  acquireThemeExternalAssetsInputSchema,
  inspectThemeExternalAssetsInputSchema,
} from "@/lib/validations/storefront-theme-external-assets";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import {
  acquireThemeExternalAssetsCore,
  inspectThemeExternalAssetsCore,
  ThemeExternalAssetsError,
  type ThemeExternalAssetsServiceDeps,
} from "./theme-external-assets.service";

function runtimeDeps(): ThemeExternalAssetsServiceDeps {
  const bucket = (env as unknown as { R2_BUCKET?: R2BucketLike }).R2_BUCKET;
  const blobStore = bucket
    ? new CloudflareR2ThemeSourceBlobStore(bucket)
    : undefined;
  const bindings = env as unknown as Record<string, unknown>;
  const onWorkers = isCloudflareWorkersRuntime();
  return {
    verifyOwnership: (storefrontId, themeId) =>
      storefrontThemeFileDal.verifyOwnership(storefrontId, themeId),
    listTextFiles: (storefrontId, themeId) =>
      themeSourceStore.listFiles(storefrontId, themeId),
    getSourceGeneration: async (storefrontId, themeId) => {
      const generation = await themeSourceStore.getSourceGeneration(
        storefrontId,
        themeId,
      );
      if (generation === null) {
        throw new ThemeExternalAssetsError(
          "THEME_NOT_FOUND",
          "Theme not found or does not belong to this storefront.",
        );
      }
      return generation;
    },
    getLatestRevisionManifestMeta: (storefrontId, themeId) =>
      storefrontThemeFileDal.getLatestRevisionManifestMeta(storefrontId, themeId),
    createRevision: (storefrontId, themeId, options) =>
      themeRevisionStore.createRevision(storefrontId, themeId, options),
    blobStore,
    ...(onWorkers && blobStore && bindings.BuildContainer && bindings.MORPH_BUILD_CONTAINER !== "sandbox"
      ? {
          acquireViaBuildContainer: createBuildContainerExternalAssetAcquirer({
            blobStore,
            keepAlive: (work) => waitUntil(work),
            openSession: async () => {
              const { readSandboxFile } = await import("@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner");
              const session = await buildSession(bindings, "asset-" + crypto.randomUUID());
              return {
                writeFile: (path, content) => session.writeFile(path, content),
                exec: (command, options) => session.exec(command, options),
                readFile: async (path) => ({ content: await readSandboxFile(session, path) }),
                destroy: () => session.destroy(),
              };
            },
          }),
        }
      : onWorkers ? {
          egressRefusal: {
            code: EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE,
            message:
              "External asset download is unavailable in this runtime because equivalent DNS-rebinding protection is not yet verified. Run controlled acquisition on the Node runner.",
          },
        }
      : {}),
  };
}

export const inspectThemeExternalAssets = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(inspectThemeExternalAssetsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const result = await inspectThemeExternalAssetsCore(
        runtimeDeps(),
        input.data,
      );
      return ok("External build assets inspected", result);
    } catch (error) {
      if (error instanceof ThemeExternalAssetsError) {
        return fail(error.message, { error: error.code });
      }
      return failure(
        "Inspect external assets error",
        error,
        "EXTERNAL_ASSET_INSPECT_FAILED",
        "Could not check external build assets.",
      );
    }
  });

export const acquireThemeExternalAssets = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(acquireThemeExternalAssetsInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const result = await acquireThemeExternalAssetsCore(runtimeDeps(), {
        ...input.data,
        actorUserId: context.session?.user?.id,
      });
      return ok("External build assets processed", result);
    } catch (error) {
      if (error instanceof ThemeExternalAssetsError) {
        return fail(error.message, { error: error.code });
      }
      return failure(
        "Acquire external assets error",
        error,
        "EXTERNAL_ASSET_ACQUIRE_FAILED",
        "Could not save external build assets.",
      );
    }
  });
