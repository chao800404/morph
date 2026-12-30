import { siteSecretEnvironment } from "../secrets/storefront-secrets.server";
import { validateStaticSources } from "../theme-framework/astro-static-source";
import { astroThemesEnabled } from "./astro-themes-enabled";
import { env } from "cloudflare:workers";
import { cmsConfig } from "@/cms.config";
import { CloudflareR2ThemeBuildArtifactStore } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import { CloudflareSandboxThemeBuildTerminator } from "@/lib/storefront/compiler/cloudflare-sandbox-theme-build-terminator";
import { CloudflareSandboxViteThemeBuildRunner } from "@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner";
import { r2ThemeDependencyArchiveStore } from "@/lib/storefront/compiler/r2-theme-dependency-archive-store";
import type { ThemeBuildArtifactStore } from "@/lib/storefront/compiler/theme-build-artifact-store.types";
import { materializeThemeBuildInput } from "@/lib/storefront/compiler/theme-build-materializer";
import type { ThemeBuildRunner } from "@/lib/storefront/compiler/theme-build-runner.types";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { sourceBlobKey } from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";
import type { ThemeRevisionStore } from "@/lib/storefront/storage/theme-storage.types";
import { astroParserForToolchainId } from "@/lib/storefront/source-language/astro-parser-client";
import { planAstroHideGuards } from "@/lib/storefront/theme-framework/astro-hide-plan";
import { buildContainersBound, buildSession } from "./build-session";
import { ThemeBuildService } from "./theme-build.service";
import { isProductionEnvironment } from "./storefront-domain-provider";

/**
 * Whether Themes carrying their own build configuration are built with it
 * (docs/start-native-import-plan.md, step 1b-2). Off unless the server sets
 * `MORPH_NATIVE_START_BUILD=1`, and then on outside production and on a
 * deployment whose `MORPH_DEPLOY_STAGE` is exactly `"staging"`, under the same
 * rule as Astro Themes (astro-themes-enabled.ts). Never in production until
 * the publish acceptance has passed; while off, such a Theme is refused exactly as
 * before (`NATIVE_START_BUILD_UNAVAILABLE`).
 */
export function nativeStartBuildEnabled(
  bindings: Record<string, unknown>,
): boolean {
  return (
    bindings.MORPH_NATIVE_START_BUILD === "1" &&
    (bindings.MORPH_DEPLOY_STAGE === "staging" ||
      !isProductionEnvironment(bindings))
  );
}

export { astroThemesEnabled };

/**
 * Server composition root for ThemeBuildService.
 *
 * Storage implementation selection is centralized behind the generic server
 * storage composition module so future source revision backends can be swapped
 * without changing BuildService callers.
 */
export function createServerThemeBuildService(options?: {
  runner?: ThemeBuildRunner;
  artifactStore?: ThemeBuildArtifactStore;
  revisionStore?: ThemeRevisionStore;
}): ThemeBuildService {
  let runner = options?.runner;
  let artifactStore = options?.artifactStore;
  const bindings = env as unknown as Record<string, unknown>;
  const astroThemes = astroThemesEnabled(bindings);
  const sandboxProvider = buildContainersBound(bindings)
    ? { getSandbox: (id: string) => buildSession(bindings, id) }
    : undefined;

  if (
    runner === undefined &&
    artifactStore === undefined &&
    sandboxProvider &&
    (env as any)?.R2_BUCKET
  ) {
    const configuredDependencies = cmsConfig.theme?.dependencies;
    runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider,
      approvedDependencies: configuredDependencies
        ? Object.keys(configuredDependencies)
        : undefined,
      astroThemes,
      siteSecrets: (storefrontId) =>
        siteSecretEnvironment(storefrontId, { values: false }),
      // A Theme's installed packages, kept for the containers after the one
      // that installed them (a Live Preview restores from here).
      dependencyArchiveStore: r2ThemeDependencyArchiveStore(
        (env as any).R2_BUCKET,
      ),
      sourceBlobKey,
    });
    artifactStore = new CloudflareR2ThemeBuildArtifactStore({
      previousBuild: async (storefrontId, themeId) => {
        const builds = await storefrontThemeBuildDal.listBuilds(storefrontId, themeId, {
          limit: 1, succeededOnly: true,
        });
        return builds[0] ?? null;
      },
      r2Bucket: (env as any).R2_BUCKET,
    });
  }

  const nativeStartBuild = nativeStartBuildEnabled(
    env as unknown as Record<string, unknown>,
  );
  return new ThemeBuildService(
    storefrontThemeBuildDal,
    runner,
    nativeStartBuild || astroThemes
      ? (params) =>
          materializeThemeBuildInput({
            ...params,
            nativeStartBuild,
            astroThemes,
          })
      : materializeThemeBuildInput,
    artifactStore,
    options?.revisionStore ?? themeRevisionStore,
    // Addressed by build id, the same way the runner acquires its session, so a
    // cancel from another request reaches the container that is building.
    sandboxProvider
      ? new CloudflareSandboxThemeBuildTerminator(sandboxProvider)
      : undefined,
    undefined,
    // D3: an Astro build's Hide guards, planned with the `.astro` parser of
    // the compiler the build's recorded toolchain compiles with.
    async (files, build) => {
      const binding = astroParserForToolchainId(env, build.toolchainId);
      // No parser for this toolchain at all: nothing to retry.
      if (
        binding.status === "unbound" &&
        binding.code === "toolchain-unsupported"
      ) {
        return { ok: false, retryable: false, detail: binding.detail };
      }
      await validateStaticSources(binding, files);
      return planAstroHideGuards({ binding, files });
    },
  );
}
