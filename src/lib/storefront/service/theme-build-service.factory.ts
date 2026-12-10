import { env } from "cloudflare:workers";
import { cmsConfig } from "@/cms.config";
import { CloudflareR2ThemeBuildArtifactStore } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import { CloudflareSandboxThemeBuildTerminator } from "@/lib/storefront/compiler/cloudflare-sandbox-theme-build-terminator";
import { CloudflareSandboxViteThemeBuildRunner } from "@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner";
import type { ThemeBuildArtifactStore } from "@/lib/storefront/compiler/theme-build-artifact-store.types";
import { materializeThemeBuildInput } from "@/lib/storefront/compiler/theme-build-materializer";
import type { ThemeBuildRunner } from "@/lib/storefront/compiler/theme-build-runner.types";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";
import type { ThemeRevisionStore } from "@/lib/storefront/storage/theme-storage.types";
import { astroParserBindingFrom } from "@/lib/storefront/source-language/astro-parser-client";
import { planAstroHideGuards } from "@/lib/storefront/theme-framework/astro-hide-plan";
import { ThemeBuildService } from "./theme-build.service";
import { isProductionEnvironment } from "./storefront-domain-provider";

/**
 * Whether Themes carrying their own build configuration are built with it
 * (docs/start-native-import-plan.md, step 1b-2). Off unless the server sets
 * `MORPH_NATIVE_START_BUILD=1`, and never in production until the publish
 * acceptance has passed; while off, such a Theme is refused exactly as
 * before (`NATIVE_START_BUILD_UNAVAILABLE`).
 */
export function nativeStartBuildEnabled(
  bindings: Record<string, unknown>,
): boolean {
  return (
    bindings.MORPH_NATIVE_START_BUILD === "1" &&
    !isProductionEnvironment(bindings)
  );
}

/**
 * Whether a build recorded as Astro is built (docs/astro-theme-plan.md 8.2).
 * Off unless the server sets `MORPH_ASTRO_THEMES=1`, and never in production
 * until Astro is certified (A8); while off, such a build is refused with
 * `THEME_FRAMEWORK_UNAVAILABLE`, by the materializer and by the runner alike.
 */
export function astroThemesEnabled(
  bindings: Record<string, unknown>,
): boolean {
  return (
    bindings.MORPH_ASTRO_THEMES === "1" && !isProductionEnvironment(bindings)
  );
}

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
  const astroThemes = astroThemesEnabled(
    env as unknown as Record<string, unknown>,
  );

  if (
    runner === undefined &&
    artifactStore === undefined &&
    (env as any)?.Sandbox &&
    (env as any)?.R2_BUCKET
  ) {
    const configuredDependencies = cmsConfig.theme?.dependencies;
    runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxBinding: (env as any).Sandbox,
      approvedDependencies: configuredDependencies
        ? Object.keys(configuredDependencies)
        : undefined,
      astroThemes,
    });
    artifactStore = new CloudflareR2ThemeBuildArtifactStore({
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
    (env as any)?.Sandbox
      ? new CloudflareSandboxThemeBuildTerminator((env as any).Sandbox)
      : undefined,
    undefined,
    // D3: an Astro build's Hide guards, planned with the `.astro` parser.
    (files) =>
      planAstroHideGuards({ binding: astroParserBindingFrom(env), files }),
  );
}
