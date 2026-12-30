import { hasAstroConfig } from "../theme-source-runtime-contract";
import { assertThemePrerenderArtifacts } from "../compiler/theme-prerender";
import {
  astroExternalHosts,
  astroPrerenderRecordsFailure,
  astroRefusedReadsFailure,
} from "./astro-native-prerender";
import {
  collectNativeAstroArtifact,
  nativeAstroAllowedPackages,
  nativeAstroCompilerIdentity,
  planNativeAstroBuild,
} from "./astro-native-build";
import {
  ASTRO_PREVIEW_DEV_SERVER,
  planAstroPreviewWorkspace,
} from "./astro-preview-workspace";
import type { ThemeFrameworkAdapter } from "./theme-framework.types";
import { THEME_FRAMEWORK_ROUTES } from "./theme-routes";

const CLIENT_ASSETS_DIRECTORY = "runtime/client";

/** Why the part of Astro asked for does not exist yet, and which step adds it. */
const unavailable = (what: string, step: string) =>
  new Error(
    `THEME_FRAMEWORK_UNAVAILABLE: ${what} is not available for Astro Themes yet (docs/astro-theme-plan.md ${step}).`,
  );

/**
 * Astro, as far as Morph builds it: a native build only, behind the server's
 * `MORPH_ASTRO_THEMES` switch (theme-framework/index.ts, `astroThemes`), and
 * never in production until certification (docs/astro-theme-plan.md A8).
 *
 * There is no platform build of an Astro project; asking for one is refused
 * by name rather than answered with Start's. Its Live Preview is `astro dev`
 * through Morph's wrapper config (astro-preview-workspace.ts, A6). The worker entry is whatever the Worker config the build wrote
 * names (`collectNativeAstroArtifact`); Astro's is `entry.mjs`.
 */
export const astroFramework: ThemeFrameworkAdapter = {
  id: "astro",
  detect: hasAstroConfig,
  planWorkspace: planAstroPreviewWorkspace,
  preview: {
    // `astro dev` at the root of the preview's own origin (2.4, B9).
    framePath: () => "/",
    devServer: ASTRO_PREVIEW_DEV_SERVER,
    // `astro dev` finds the project from `astro.config.*`; nothing in the
    // workspace it is planned into names an entry file.
    entryFile: "unused",
  },
  build: {
    artifactEntry: () => {
      throw unavailable("A platform build", "5");
    },
    verifyArtifact: () => {
      throw unavailable("A platform build", "5");
    },
    manifestMetadata: () => {
      throw unavailable("A platform build", "5");
    },
    native: {
      compilerIdentity: nativeAstroCompilerIdentity,
      routeRegistry: THEME_FRAMEWORK_ROUTES.astro,
      allowedPackages: nativeAstroAllowedPackages,
      plan: planNativeAstroBuild,
      async collect(outputs, nonce, files, collections) {
        const artifact = await collectNativeAstroArtifact(
          outputs,
          nonce,
          files,
          collections,
        );
        const { read, refused } = await astroExternalHosts(outputs, nonce);
        const added = {
          ...(refused.length > 0
            ? {
                warnings: [
                  ...(artifact.warnings ?? []),
                  {
                    message: `A page could not read ${refused.join(", ")} while it was built. An admin can allow a host in Settings > External hosts.`,
                    code: "EXTERNAL_HOST_REFUSED",
                  },
                ],
              }
            : {}),
          ...(read.length > 0
            ? { metadata: { ...artifact.metadata, externalHosts: read } }
            : {}),
        };
        return { ...artifact, ...added };
      },
      artifactEntry: "runtime/server/entry.mjs",
      verifyArtifact({
        artifactPaths,
        routeRegistry,
        contentSnapshot,
        staticEntry,
      }) {
        if (routeRegistry) {
          assertThemePrerenderArtifacts(
            contentSnapshot,
            routeRegistry,
            artifactPaths,
          );
        }
        if (!artifactPaths.has(staticEntry ?? "runtime/server/entry.mjs")) {
          throw new Error(
            "INCOMPLETE_ASTRO_ARTIFACT: The native build did not produce runtime/server/entry.mjs.",
          );
        }
        if (
          ![...artifactPaths].some((path) =>
            path.startsWith(`${CLIENT_ASSETS_DIRECTORY}/`),
          )
        ) {
          throw new Error(
            "INCOMPLETE_ASTRO_ARTIFACT: The native build did not produce client assets.",
          );
        }
      },
      manifestMetadata: (routeRegistry, staticEntry) => ({
        framework: "astro",
        runtime: staticEntry ? "static" : "cloudflare-worker",
        build: "native",
        ...(staticEntry ? {} : { workerEntry: "runtime/server/entry.mjs" }),
        clientAssetsDirectory: CLIENT_ASSETS_DIRECTORY,
        ...(routeRegistry ? { routes: routeRegistry.routes } : {}),
      }),
      async prerenderRecordsFailure(outputs, nonce) {
        const failure = await astroPrerenderRecordsFailure(outputs, nonce);
        if (!failure) return null;
        return {
          // A refused read is what the build passes rebuild with content
          // for; anything else is the build's own failure.
          stage:
            failure.code === "NATIVE_PRERENDER_CONTENT_UNAVAILABLE"
              ? "prerender-content"
              : "prerender-records",
          message: failure.message,
        };
      },
      async failedBuildCause(outputs, nonce) {
        const failure = await astroRefusedReadsFailure(outputs, nonce);
        return failure
          ? { stage: "prerender-content", message: failure.message }
          : null;
      },
    },
  },
};
