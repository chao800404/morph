import { env, waitUntil } from "cloudflare:workers";
import type { CloudflareSandboxSession } from "@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner";
import { r2ThemeDependencyArchiveStore } from "@/lib/storefront/compiler/r2-theme-dependency-archive-store";
import { sha256 } from "@/lib/storefront/compiler/theme-compiler-hasher";
import {
  THEME_NPMRC_PATH,
  THEME_PACKAGE_LOCK_PATH,
  THEME_PACKAGE_MANIFEST_PATH,
  planThemeDependencyInstall,
} from "@/lib/storefront/compiler/theme-dependency-install";
import { installThemePackagesAhead } from "@/lib/storefront/compiler/theme-packages-ahead";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { storefrontThemeFileDal } from "@/lib/storefront/dal/storefront-theme-file.dal";
import { previewsWithOwnStartConfig } from "@/lib/storefront/theme-framework/tanstack-start-native-preview";
import { selectThemeToolchain } from "@/lib/storefront/theme-framework/theme-toolchain-selection";
import {
  astroThemesEnabled,
  nativeStartBuildEnabled,
} from "./theme-build-service.factory";
import {
  createThemePackagesQueueMessage,
  type ThemeBuildQueue,
  type ThemePackagesQueueMessage,
} from "./theme-build-queue";

/**
 * A Theme's packages, installed when its author stops changing them, not when
 * they publish: the install is the longest part of a publish after a package
 * change, and the container that does it is the one the build would have used.
 *
 * Every save of a package file sends one message, delivered after a delay.
 * One that finds the packages changed since does nothing: a later one is on
 * its way. So a run of edits installs once, at its end.
 */
const PACKAGE_PATHS = [
  THEME_PACKAGE_MANIFEST_PATH,
  THEME_PACKAGE_LOCK_PATH,
  THEME_NPMRC_PATH,
] as const;

const QUIET_SECONDS = 20;

type AheadBindings = {
  /** Its own queue: one busy with a message starts no second consumer, so on
   * the builds' queue a publish could wait for a whole install. */
  THEME_PACKAGES_QUEUE?: ThemeBuildQueue;
  Sandbox?: unknown;
  R2_BUCKET?: unknown;
};

/** Where Themes may build with packages of their own, and nowhere else. */
function aheadBindings() {
  const flags = env as unknown as Record<string, unknown>;
  const { THEME_PACKAGES_QUEUE, Sandbox, R2_BUCKET } = flags as AheadBindings;
  const astroThemes = astroThemesEnabled(flags);
  const nativeStartBuild = nativeStartBuildEnabled(flags);
  if (!THEME_PACKAGES_QUEUE || !Sandbox || !R2_BUCKET) return null;
  if (!astroThemes && !nativeStartBuild) return null;
  return {
    queue: THEME_PACKAGES_QUEUE,
    sandboxBinding: Sandbox,
    bucket: R2_BUCKET,
    astroThemes,
    nativeStartBuild,
  };
}

/** What the draft's package files hold now, as one digest. */
async function packagesDigest(storefrontId: string, themeId: string) {
  const saved = await storefrontThemeFileDal.listSavedFiles(
    storefrontId,
    themeId,
    PACKAGE_PATHS,
  );
  return sha256(
    JSON.stringify(
      PACKAGE_PATHS.map((path) => saved.get(path)?.content ?? null),
    ),
  );
}

/** Asked after a save of a package file; never fails the save. */
export function requestThemePackagesAhead(
  storefrontId: string,
  themeId: string,
): void {
  const bindings = aheadBindings();
  if (!bindings) return;
  waitUntil(
    packagesDigest(storefrontId, themeId)
      .then((packages) =>
        bindings.queue.send(
          createThemePackagesQueueMessage({ storefrontId, themeId, packages }),
          { delaySeconds: QUIET_SECONDS },
        ),
      )
      .catch((error: unknown) => {
        console.warn("A Theme's packages were not queued ahead:", error);
      }),
  );
}

/** What a delivered message does; the answer is for the log. */
export async function runThemePackagesAhead({
  storefrontId,
  themeId,
  packages,
}: ThemePackagesQueueMessage): Promise<string> {
  const startedAt = Date.now();
  const report = (outcome: string, installKey?: string) => {
    console.info(
      JSON.stringify({
        scope: "storefront.theme.packages.ahead",
        themeId,
        outcome,
        installKey,
        ms: Date.now() - startedAt,
      }),
    );
    return outcome;
  };
  const bindings = aheadBindings();
  if (!bindings) return report("unavailable");
  const superseded = async () =>
    (await packagesDigest(storefrontId, themeId)) !== packages;
  if (await superseded()) return report("superseded");

  const [files, framework] = await Promise.all([
    storefrontThemeFileDal.listFiles(storefrontId, themeId),
    storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId),
  ]);
  // As a build of this source would decide it (theme-build-materializer.ts).
  if (framework !== "astro" && framework !== "tanstack-start") {
    return report("not-needed");
  }
  const installsItsOwn =
    framework === "astro"
      ? bindings.astroThemes
      : previewsWithOwnStartConfig(files, bindings.nativeStartBuild);
  if (!installsItsOwn) return report("not-needed");
  const toolchain = selectThemeToolchain(framework, files);
  const plan = planThemeDependencyInstall(files, toolchain);
  // A refusal is the build's to say, where the author reads it.
  if (!plan.ok || !plan.install) return report("not-needed");

  const outcome = await installThemePackagesAhead({
    install: plan.install,
    toolchain,
    store: r2ThemeDependencyArchiveStore(bindings.bucket),
    acquire: async (sandboxId) => {
      const { getSandbox } = await import("@cloudflare/sandbox");
      return getSandbox(
        bindings.sandboxBinding as Parameters<typeof getSandbox>[0],
        sandboxId,
      ) as unknown as CloudflareSandboxSession;
    },
    superseded,
    addLog: (level, message) => {
      if (level !== "info") console.warn(`Packages ahead: ${message}`);
    },
  });
  return report(outcome, plan.install.installKey);
}
