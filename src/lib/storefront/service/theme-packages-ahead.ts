import { env, waitUntil } from "cloudflare:workers";
import { r2ThemeDependencyArchiveStore } from "@/lib/storefront/compiler/r2-theme-dependency-archive-store";
import { sha256 } from "@/lib/storefront/compiler/theme-compiler-hasher";
import { planThemeDependencyInstall } from "@/lib/storefront/compiler/theme-dependency-install";
import { installThemePackagesAhead } from "@/lib/storefront/compiler/theme-packages-ahead";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { storefrontThemeFileDal } from "@/lib/storefront/dal/storefront-theme-file.dal";
import { resolveThemeFramework } from "@/lib/storefront/theme-framework";
import { previewsWithOwnStartConfig } from "@/lib/storefront/theme-framework/tanstack-start-native-preview";
import { THEME_PACKAGE_FILE_PATHS } from "@/lib/storefront/theme-framework/theme-package-files";
import { selectThemeToolchain } from "@/lib/storefront/theme-framework/theme-toolchain-selection";
import { buildContainersBound, buildSession } from "./build-session";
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
const QUIET_SECONDS = 20;

/** How long after a save an install may not have begun: the wait, and the queue's own. */
const QUEUED_MS = (QUIET_SECONDS + 40) * 1_000;

type AheadBindings = {
  /** Its own queue: one busy with a message starts no second consumer, so on
   * the builds' queue a publish could wait for a whole install. */
  THEME_PACKAGES_QUEUE?: ThemeBuildQueue;
  R2_BUCKET?: unknown;
};

/** Where Themes may build with packages of their own, and nowhere else. */
function aheadBindings() {
  const flags = env as unknown as Record<string, unknown>;
  const { THEME_PACKAGES_QUEUE, R2_BUCKET } = flags as AheadBindings;
  const astroThemes = astroThemesEnabled(flags);
  const nativeStartBuild = nativeStartBuildEnabled(flags);
  if (!THEME_PACKAGES_QUEUE || !buildContainersBound(flags) || !R2_BUCKET) {
    return null;
  }
  if (!astroThemes && !nativeStartBuild) return null;
  return {
    queue: THEME_PACKAGES_QUEUE,
    container: (id: string) => buildSession(flags, id),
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
    THEME_PACKAGE_FILE_PATHS,
  );
  return sha256(
    JSON.stringify(
      THEME_PACKAGE_FILE_PATHS.map((path) => saved.get(path)?.content ?? null),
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

  const planned = await plannedInstall(bindings, storefrontId, themeId);
  if (!planned?.install) return report("not-needed");

  const outcome = await installThemePackagesAhead({
    ...planned,
    store: r2ThemeDependencyArchiveStore(bindings.bucket),
    acquire: bindings.container,
    superseded,
    addLog: (level, message) => {
      if (level !== "info") console.warn(`Packages ahead: ${message}`);
    },
  });
  return report(outcome, planned.install.installKey);
}

/** The install a build of the draft would begin with, or null for none. */
async function plannedInstall(
  bindings: NonNullable<ReturnType<typeof aheadBindings>>,
  storefrontId: string,
  themeId: string,
) {
  const [files, recorded] = await Promise.all([
    storefrontThemeFileDal.listFiles(storefrontId, themeId),
    storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId),
  ]);
  // As a build of this source would decide it (theme-build-materializer.ts).
  const resolved = resolveThemeFramework(recorded, {
    astroThemes: bindings.astroThemes,
  });
  if (!resolved.ok) return null;
  const framework = resolved.framework.id;
  const installsItsOwn =
    framework === "astro"
      ? bindings.astroThemes
      : previewsWithOwnStartConfig(files, bindings.nativeStartBuild);
  if (!installsItsOwn) return null;
  const toolchain = selectThemeToolchain(framework, files);
  const plan = planThemeDependencyInstall(files, toolchain);
  if (!plan.ok) return { refusal: plan.message };
  return plan.install ? { install: plan.install, toolchain } : null;
}

export type ThemePackagesState = Readonly<{
  /** `missing`: not stored, and nobody is installing them. */
  state: "ready" | "installing" | "missing";
  /** Given back by the next question, which then reads no source. */
  installKey: string | null;
  /** Why a preview and a build of this source refuse its packages. */
  refusal?: string;
}>;

/** Whether the draft's packages are stored, or on their way without a build. */
export async function readThemePackagesState(
  storefrontId: string,
  themeId: string,
  knownKey?: string,
): Promise<ThemePackagesState> {
  const bindings = aheadBindings();
  if (!bindings) return { state: "missing", installKey: null };
  const planned = knownKey
    ? null
    : await plannedInstall(bindings, storefrontId, themeId);
  if (planned?.refusal) {
    return {
      state: "missing",
      installKey: null,
      refusal: planned.refusal.replace(/^[A-Z_]+: /, ""),
    };
  }
  const installKey = knownKey ?? planned?.install?.installKey ?? null;
  if (!installKey) return { state: "missing", installKey };
  const store = r2ThemeDependencyArchiveStore(bindings.bucket);
  if ((await store.readManifest(installKey))?.manifest) {
    return { state: "ready", installKey };
  }
  if (await store.isInstalling?.(installKey)) {
    return { state: "installing", installKey };
  }
  // Saved a moment ago: the install waits its turn.
  const saved = await storefrontThemeFileDal.listSavedFiles(
    storefrontId,
    themeId,
    THEME_PACKAGE_FILE_PATHS,
  );
  const queued = [...saved.values()].some(
    ({ savedAt }) =>
      savedAt !== null && Date.now() - Date.parse(savedAt) < QUEUED_MS,
  );
  return { state: queued ? "installing" : "missing", installKey };
}
