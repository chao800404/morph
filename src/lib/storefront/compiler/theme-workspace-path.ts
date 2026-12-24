import {
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  isPlatformOwnedThemeBuildPath,
  isThemeStartConfigPath,
} from "./theme-start-toolchain";

export const THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH =
  ".morph-preview-workspace.sha256";

/**
 * Per-file digests of the workspace the fingerprint describes.
 *
 * The fingerprint says only that something changed. When a preview start finds
 * it different, this is what says which files — whether the change was the
 * author's source, the draft content snapshot, or a file the platform
 * generates — which is the difference between a restart that was needed and
 * one that was not. Platform metadata, like the fingerprint.
 */
export const THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH =
  ".morph-preview-workspace.manifest.json";

/**
 * The draft content snapshot the preview dev server's content endpoint reads
 * on each request. Platform data, written only by a preview start.
 */
export const THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH =
  ".morph-preview-content.json";
export const THEME_PRERENDER_CONTENT_DATA_RELATIVE_PATH =
  ".morph-prerender-content.json";

/**
 * A workspace marker that says "nothing about the disk is known".
 *
 * Written before an incremental sync's first write and by a start that fails
 * closed. Each carries its own token, so a start that read one marker can tell,
 * just before it commits, that another writer has marked the workspace since —
 * and leave the commit to whoever reads the disk after that writer is done.
 */
/**
 * `.morph/records`: where the code Morph runs in a workspace leaves records
 * for the Host (the route manifest). It is Morph's in every workspace: a
 * Theme's own file at or under it is left out of the workspace when it is
 * planned and skipped by a sync, so what the Host reads there was never laid
 * out from the Theme's source. Left out rather than refused, so a Theme that
 * already holds such a file still previews and builds.
 */
export const THEME_WORKSPACE_RECORDS_RELATIVE_DIRECTORY = ".morph/records";

export function isRouteManifestRecordsPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return (
    normalized === THEME_WORKSPACE_RECORDS_RELATIVE_DIRECTORY ||
    normalized.startsWith(`${THEME_WORKSPACE_RECORDS_RELATIVE_DIRECTORY}/`)
  );
}

/**
 * `.morph/vite-cache`: where a local Start dev server keeps Vite's cache
 * (`localPreviewViteCacheDir`, local-theme-toolchain.ts), and where a legacy
 * `node_modules` directory is moved aside. Morph's in every workspace, like
 * `.morph/records`: a Theme's own file there is left out of a plan and
 * skipped by a sync, and a workspace's stale-file cleanup never touches it.
 */
export const THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY = ".morph/vite-cache";

export function isWorkspaceViteCachePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return (
    normalized === THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY ||
    normalized.startsWith(`${THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY}/`)
  );
}

/**
 * Morph's own directories in every workspace (`.morph/records`,
 * `.morph/vite-cache`): never laid out from, or synced from, a Theme's
 * source.
 */
export function isMorphWorkspaceStatePath(path: string): boolean {
  return isRouteManifestRecordsPath(path) || isWorkspaceViteCachePath(path);
}

/**
 * The workspace directories the platform and a native build's tools write:
 * `.morph/` (Morph's preview and build infrastructure: the SDK copy, the
 * section gate, the records, the Vite cache, and an own-config preview's
 * generated `.morph/vite.preview.config.ts`, its Wrangler copy and its
 * module hooks), `.wrangler/` and `.cloudflare/` (the Cloudflare plugin's
 * state and build output).
 *
 * One rule for every writer of a Theme file into a workspace: the native
 * planner refuses a Theme that carries such a path
 * (`refuseNativeReservedPaths`, cloudflare-native-build.ts), a preview sync
 * skips it (`isPreviewSyncSkippedPath`), and both transports' sync writes
 * refuse it, so a saved `.morph/vite.preview.config.ts` can never replace
 * the generated config a running preview reloads. Any case, as the native
 * planner compares.
 */
const RESERVED_WORKSPACE_DIRECTORIES = [
  ".morph",
  ".wrangler",
  // The Cloudflare Build Output and Miniflare's state, as `@cloudflare/vite-plugin`
  // 2 writes them (`.cloudflare/output/`, `.cloudflare/state/`): what a build
  // of `@astrojs/cloudflare` 15 is collected from (cloudflare-build-output.ts).
  ".cloudflare",
] as const;

export function isReservedWorkspaceDirectoryPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  return RESERVED_WORKSPACE_DIRECTORIES.some(
    (directory) =>
      normalized === directory || normalized.startsWith(`${directory}/`),
  );
}

/** Neither a Theme nor its source sync can supply platform state. */
export function isReservedWorkspaceSourcePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  return (
    isReservedWorkspaceDirectoryPath(path) ||
    normalized === ASTRO_HIDE_PREVIEW_PLAN_PATH ||
    normalized.startsWith(ASTRO_HIDE_PREVIEW_PLAN_PATH + "/")
  );
}

export function refuseReservedPreviewSyncPath(
  path: string,
  write?: { derived?: boolean; fence?: number },
  generation?: number | null,
): string | null {
  if (!isReservedWorkspaceSourcePath(path)) return null;
  // A source file never supplies this metadata. Only Core derives the plan
  // after checking the saved snapshot. The transport still fences the batch.
  if (
    path === ASTRO_HIDE_PREVIEW_PLAN_PATH &&
    write?.derived === true &&
    write.fence === 0 &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation >= 0
  ) return null;
  return `RESERVED_THEME_PREVIEW_PATH: Theme source cannot replace platform state: "${path}"`;
}

export function newDirtyWorkspaceMarker(): string {
  return `dirty:${crypto.randomUUID().slice(0, 8)}`;
}

/** Whether a marker says the workspace is untrusted (any writer's `dirty`). */
export function isDirtyWorkspaceMarker(marker: string | null): boolean {
  return marker === "dirty" || (marker?.startsWith("dirty:") ?? false);
}

/**
 * A package manager's own configuration: `.npmrc`, `.yarnrc` and
 * `.yarnrc.yml`, `pnpm-workspace.yaml`, and pnpm's hook file
 * (`.pnpmfile.cjs`, `.pnpmfile.mjs`), which is code pnpm runs during an
 * install; at any depth and in any case.
 *
 * A Theme that brings a `package-lock.json` has it installed on its behalf
 * (`installThemeDependencies`, compiler/sandbox-toolchain.ts): `npm ci` in a
 * build container, lifecycle scripts included, and afterwards the Theme's
 * root scripts in its workspace. In that install these files would choose
 * the registry, the credentials and whether scripts run, so none ever
 * reaches a workspace or the install's directory, and npm's user and global
 * configuration point at nothing (`themeInstallEnvironment`).
 *
 * What is read from them: Core reads the root `pnpm-workspace.yaml` or
 * `.yarnrc.yml` of a Theme installed by pnpm or Yarn, and writes the keys it
 * uses again for the install (theme-package-manager.ts). And the root `.npmrc`
 * before a container starts, refuses a key that names a registry, a
 * credential, a certificate or a proxy, and passes on only the flags of
 * three install-behaviour keys (`readThemeNpmrc`,
 * compiler/theme-dependency-install.ts). The file itself stays source.
 */
export function isPackageManagerConfigPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return (
    base === ".npmrc" ||
    base === ".yarnrc" ||
    base.startsWith(".yarnrc.") ||
    base === "pnpm-workspace.yaml" ||
    base.startsWith(".pnpmfile.")
  );
}

/**
 * The settings files Morph reads for the install, or that only name a
 * registry: source, never workspace files. `.pnpmfile.*` is not one: it is
 * code the install would run, and is refused.
 */
const PACKAGE_SETTINGS_FILES: ReadonlySet<string> = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pnpm-workspace.yaml",
]);

/** Example variables are source, never workspace files. */
const IGNORED_ENV_EXAMPLE_SUFFIXES = [
  ".example",
  ".sample",
  ".template",
] as const;
const IGNORED_ENV_FILE_BASES = [".env", ".dev.vars"] as const;

/**
 * A Theme file no workspace receives: example variable files, `.npmrc` and
 * the other package managers' settings files.
 * Like the platform's own directories, it is left out rather than refused, so
 * a Theme that already carries one still previews and builds. `.npmrc` can
 * hold registry credentials, so a notice names the file and never its content.
 */
export function isIgnoredThemeProjectFile(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (PACKAGE_SETTINGS_FILES.has(base)) return true;
  return (
    IGNORED_ENV_FILE_BASES.some(
      (family) => base === family || base.startsWith(`${family}.`),
    ) && IGNORED_ENV_EXAMPLE_SUFFIXES.some((suffix) => base.endsWith(suffix))
  );
}

/**
 * Whether a Theme file may be written into a container workspace.
 *
 * Shared, because two things write Theme files into a container now — a build
 * laying a workspace out, and a Live Preview updating one that is already
 * running — and a rule that only one of them applied would be a way in
 * through whichever forgot it.
 *
 * Returns the reason it is refused, or `null` when the path is fine. A reason
 * rather than a boolean so the caller can tell the author which rule they
 * met, which for a path they typed themselves is the whole of the answer.
 */
export function refuseThemeWorkspacePath(
  path: string,
  options: Readonly<{
    /**
     * A native build runs with the project's own `vite.config.*` and
     * `wrangler.json(c)`, so those are the project's to write there; every
     * other rule still applies.
     */
    ownStartConfig?: boolean;
  }> = {},
): string | null {
  const normalized = path.replace(/\\/g, "/");

  if (
    normalized === THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH ||
    normalized === THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH ||
    normalized === THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH ||
    normalized === THEME_PRERENDER_CONTENT_DATA_RELATIVE_PATH
  ) {
    return `RESERVED_THEME_PREVIEW_PATH: Theme source cannot replace platform-owned preview file "${path}"`;
  }

  if (
    normalized
      .split("/")
      .some((segment) => segment.toLowerCase() === "node_modules")
  ) {
    return `RESERVED_THEME_PATH: Theme files cannot be created inside node_modules: "${path}"`;
  }

  if (
    isPackageManagerConfigPath(normalized) &&
    !isIgnoredThemeProjectFile(normalized)
  ) {
    return `RESERVED_THEME_PATH: Theme source cannot bring a package manager's configuration into a workspace: "${path}". Morph installs a Theme's packages itself; remove the file.`;
  }

  if (
    isPlatformOwnedThemeBuildPath(normalized) &&
    !(options.ownStartConfig === true && isThemeStartConfigPath(normalized))
  ) {
    return `RESERVED_THEME_BUILD_PATH: Theme source cannot replace platform-owned build file "${path}"`;
  }

  if (
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.startsWith("//")
  ) {
    return `WORKSPACE_PATH_ESCAPE: File path "${path}" escapes sandbox workspace root`;
  }

  return null;
}

/**
 * Whether the container writes this file for itself.
 *
 * `package.json` belongs to the Theme — the author writes it, and it is
 * stored and versioned with the Theme — but the workspace replaces it on the
 * way in with a manifest pinned to the toolchain the container actually has
 * installed. So the copy on disk is never the copy the editor holds, and it
 * is not supposed to be.
 *
 * A running preview therefore has to leave it alone. Writing the authored one
 * would swap the dependency manifest out from under Vite, and because the two
 * can never agree, every sync would report a file it had changed — a change
 * no hot update can arrive to confirm, since `package.json` is in no module
 * graph. The editor would then wait for an acknowledgement that cannot come.
 *
 * Not a refusal: the editor is right to send it, and a Theme is right to
 * carry it. It simply is not the file the container is serving.
 */
export function isWorkspaceGeneratedThemePath(path: string): boolean {
  return path.replace(/\\/g, "/") === "package.json";
}
