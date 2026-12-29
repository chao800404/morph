import {
  isBlobBackedThemeFile,
  type StorefrontThemeWorkspaceEntryDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import type {
  ThemeWorkspaceBinaryLoader,
  ThemeWorkspaceFile,
} from "@/lib/storefront/compiler/theme-sandbox-workspace";
import type { ThemeFrameworkResolution } from "@/lib/storefront/theme-framework";

/**
 * What a Live Preview is started from: every file of the workspace, binary
 * files by reference, and the one way to read a binary file's bytes.
 *
 * Source files alone would start a preview whose `public/` is empty, and
 * every image on it broken. The bytes are not read here: a start names them,
 * and each is read only as it is written (`materializeThemeSandboxWorkspace`),
 * through a reader that checks them against their digest.
 */
export type ThemePreviewWorkspaceInput = Readonly<{
  files: readonly ThemeWorkspaceFile[];
  /** The Theme's entry file, which is always source. */
  entry: string | null;
  fileVersions: Readonly<Record<string, number>>;
  loadBinary: ThemeWorkspaceBinaryLoader;
}>;

export function themePreviewWorkspaceInput(
  entries: readonly StorefrontThemeWorkspaceEntryDTO[],
  /** Reads bytes by digest, refusing any that do not hash to it. */
  readBinaryFile: (digest: string) => Promise<Uint8Array>,
): ThemePreviewWorkspaceInput {
  return {
    files: entries.map((entry): ThemeWorkspaceFile =>
      isBlobBackedThemeFile(entry)
        ? {
            path: entry.path,
            binary: { digest: entry.blobDigest, sizeBytes: entry.sizeBytes },
          }
        : { path: entry.path, content: entry.content },
    ),
    entry:
      entries.find((entry) => !isBlobBackedThemeFile(entry) && entry.isEntry)
        ?.path ?? null,
    fileVersions: Object.fromEntries(
      entries.map((entry) => [entry.path, entry.version]),
    ),
    loadBinary: (ref) => readBinaryFile(ref.digest),
  };
}

/**
 * Where a Start site begins when nothing marks an entry: the home route of
 * its routes directory, else the root route there. Only Morph's Starter marks
 * an entry; an imported project does not.
 *
 * The routes directory is the one holding `__root`, which Start requires of
 * it, whatever the project calls it. Among several, the one the project's own
 * config names wins, then the usual places.
 */
const ROUTE_FILE_EXTENSIONS = ["tsx", "jsx", "ts", "js"];
const USUAL_ROUTE_DIRECTORIES = ["src/routes", "app/routes"];
const ROUTE_CONFIG_FILE = /^(?:vite\.config\.[cm]?[jt]s|app\.config\.[cm]?[jt]s|tsr\.config\.json)$/;
const ROUTE_DIRECTORY_OPTION =
  /["']?(srcDirectory|routesDirectory)["']?\s*:\s*["'](?:\.\/)?([^"']+?)\/?["']/g;

function conventionalStartEntry(
  files: readonly ThemeWorkspaceFile[],
): string | null {
  const paths = new Set(files.map((file) => file.path));
  const find = (directory: string, name: string) =>
    ROUTE_FILE_EXTENSIONS.map((ext) => `${directory}/${name}.${ext}`).find(
      (path) => paths.has(path),
    );
  const rooted = [...paths].flatMap((path) => {
    const match = /^(.+)\/__root\.(?:tsx|jsx|ts|js)$/.exec(path);
    return match && !match[1]!.split("/").includes("node_modules")
      ? [match[1]!]
      : [];
  });
  const named = (directory: string) =>
    files.some(
      (file) =>
        "content" in file &&
        ROUTE_CONFIG_FILE.test(file.path) &&
        [...file.content.matchAll(ROUTE_DIRECTORY_OPTION)].some(
          ([, option, value]) =>
            option === "srcDirectory"
              ? directory.startsWith(`${value}/`)
              : directory === value || directory.endsWith(`/${value}`),
        ),
    );
  const usual = (directory: string) => {
    const at = USUAL_ROUTE_DIRECTORIES.indexOf(directory);
    return at === -1 ? USUAL_ROUTE_DIRECTORIES.length : at;
  };
  const directories = rooted.length > 0
    ? rooted.sort(
        (a, b) =>
          Number(named(b)) - Number(named(a)) ||
          usual(a) - usual(b) ||
          (a < b ? -1 : 1),
      )
    : USUAL_ROUTE_DIRECTORIES;
  for (const directory of directories) {
    const entry = find(directory, "index") ?? find(directory, "__root");
    if (entry) return entry;
  }
  return null;
}

/**
 * The entry a Live Preview starts from, or `null` where the Theme's framework
 * does not use one; `ok: false` when the Theme needs one and has none. A
 * Start site that marks none starts from its route files.
 *
 * Asked of the framework the Theme records, resolved as the preview server
 * resolves it. A recorded framework this server cannot serve keeps the
 * requirement: the start is refused either way, and an unknown framework
 * never decides that a check does not apply to it. `ok` says only that the
 * entry question is answered, never that the framework passed: the
 * transports still refuse one they cannot serve (`preview-framework`),
 * entry or not.
 */
export function themePreviewEntry(
  entry: string | null,
  framework: ThemeFrameworkResolution,
  files: readonly ThemeWorkspaceFile[],
): Readonly<{ ok: true; entry: string | null }> | Readonly<{ ok: false }> {
  if (entry !== null) return { ok: true, entry };
  if (framework.ok && framework.framework.preview.entryFile === "unused") {
    return { ok: true, entry: null };
  }
  if (framework.ok && framework.framework.id === "tanstack-start") {
    const conventional = conventionalStartEntry(files);
    if (conventional !== null) return { ok: true, entry: conventional };
  }
  return { ok: false };
}
