import type { ThemeFrameworkId } from "./theme-framework.types";
import {
  declaredManager,
  MANAGER_LOCKFILES,
  type THEME_LOCKFILE_PATHS,
} from "./theme-package-files";
import {
  astroCloudflareSetup,
  themeToolchainForFramework,
  themeToolchainsForFramework,
  type AstroCloudflareSetup,
  type ThemeToolchain,
} from "./theme-toolchains";

/**
 * Which registered toolchain a Theme is built and previewed on, from the
 * Theme's own files.
 *
 * A framework with one toolchain has that one. Astro has one per supported
 * minor, and the project says which it was written for, in this order:
 *
 * 1. its lockfile: the minor of the `astro` it installs. The
 *    install itself then holds that copy to the toolchain's exact version
 *    (theme-dependency-install.ts);
 * 2. its `package.json`: the minor its `astro` range starts at, then the
 *    major of its `@astrojs/cloudflare` range;
 * 3. its Cloudflare config: a root `cloudflare.config.ts` is the setup of
 *    `@astrojs/cloudflare` 15 and later, a `wrangler.json(c)` or
 *    `wrangler.toml` the setup before it;
 * 4. nothing: the framework's baseline, so a Theme that names no version
 *    stays on the toolchain it was built on before another was registered.
 *
 * Asked when a build record is created, which then records the identity
 * (every later step reads the record, never this again), and by a Live
 * Preview, which has no record. Pure: the same files give the same toolchain.
 */

type SelectionFile = Readonly<{ path: string; content?: unknown }>;

export const ASTRO_CLOUDFLARE_CONFIG_PATH = "cloudflare.config.ts";
const WRANGLER_CONFIG_PATHS = [
  "wrangler.jsonc",
  "wrangler.json",
  "wrangler.toml",
];

/**
 * The files that decide alone, where one names an Astro version; the first
 * that does. One line of each is read, not the whole: this is asked on every
 * sync of a Live Preview, and the plan reads the lockfile it installs.
 */
const LOCKED_ASTRO: Readonly<
  Record<(typeof THEME_LOCKFILE_PATHS)[number], (text: string) => string | null>
> = {
  "package-lock.json": (text) => {
    const locked = record(
      record(parseObject(text)?.packages)["node_modules/astro"],
    );
    return typeof locked.version === "string" ? locked.version : null;
  },
  "pnpm-lock.yaml": (text) =>
    /^ {2}['"]?\/?astro@(\d[^:'"(]*)/m.exec(text)?.[1] ?? null,
  "yarn.lock": (text) =>
    /^"?astro@[^\n]*:\r?\n {2}version:? "?(\d[^\s"]*)/m.exec(text)?.[1] ?? null,
  "bun.lock": (text) =>
    /^\s*"astro": \["astro@(\d[^"]*)"/m.exec(text)?.[1] ?? null,
};
/** Every other file `selectThemeToolchain` looks at. */
export const THEME_TOOLCHAIN_HINT_PATHS: readonly string[] = [
  "package.json",
  ASTRO_CLOUDFLARE_CONFIG_PATH,
  ...WRANGLER_CONFIG_PATHS,
];

const minorOf = (version: string): string | null => {
  const match = /(\d+)\.(\d+)/.exec(version);
  return match ? `${match[1]}.${match[2]}` : null;
};

function parseObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `[7, 5]` > `[7, 4]`. */
function compareMinor(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}

function newestWithSetup(
  candidates: readonly ThemeToolchain[],
  setup: AstroCloudflareSetup,
): ThemeToolchain | null {
  return (
    [...candidates]
      .filter((toolchain) => astroCloudflareSetup(toolchain) === setup)
      .sort((a, b) =>
        compareMinor(
          minorOf(b.directDependencies.astro ?? "") ?? "0.0",
          minorOf(a.directDependencies.astro ?? "") ?? "0.0",
        ),
      )[0] ?? null
  );
}

/**
 * The `astro` version a Theme's lockfile installs, or null when
 * the files have no lockfile naming one.
 */
export function lockedAstroVersion(
  files: readonly SelectionFile[],
): string | null {
  const manifest = parseObject(
    files.find((file) => file.path === "package.json")?.content,
  );
  const manager = manifest && declaredManager(manifest)?.name;
  const available = Object.entries(LOCKED_ASTRO).filter(([path]) =>
    files.some((file) => file.path === path),
  );
  // Same precedence as chooseThemePackageManager. An unused lock cannot
  // select a different compiler, even if the active one has no Astro key.
  const named = Object.entries(MANAGER_LOCKFILES).find(
    ([name]) => name === manager,
  )?.[1];
  const selected =
    available.find(([path]) => path === named) ??
    available.find(([path]) => path === "package-lock.json") ??
    (available.length === 1 ? available[0] : undefined);
  if (!selected) return null;
  const [path, read] = selected;
  const content = files.find((file) => file.path === path)?.content;
  return typeof content === "string" ? read(content) : null;
}

/** Whether two Astro versions share a minor (`7.5.2` and `7.5.0`). */
export function sameAstroMinor(a: string, b: string): boolean {
  const minor = minorOf(a);
  return minor !== null && minor === minorOf(b);
}

/**
 * Whether these files install an Astro on another minor than `toolchain`'s:
 * the selection then names the nearest toolchain. Such a site compiles with
 * its own compiler, and Morph reads its `.astro` with `toolchain`'s in both
 * places that compare positions, the Live Preview and Core.
 */
export function installsAnotherAstroMinor(
  files: readonly SelectionFile[],
  toolchain: ThemeToolchain,
): boolean {
  const locked = lockedAstroVersion(files);
  return (
    locked !== null &&
    !sameAstroMinor(locked, toolchain.directDependencies.astro ?? "")
  );
}

function selectAstroToolchain(
  files: readonly SelectionFile[],
  candidates: readonly ThemeToolchain[],
  baseline: ThemeToolchain,
): ThemeToolchain {
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const byMinor = (minor: string | null) =>
    minor === null
      ? null
      : (candidates.find(
          (toolchain) =>
            minorOf(toolchain.directDependencies.astro ?? "") === minor,
        ) ?? null);

  const locked = lockedAstroVersion(files);
  if (locked !== null) {
    const lockedMinor = minorOf(locked);
    const match = byMinor(lockedMinor);
    if (match) return match;
    // No toolchain for that minor: the install refuses it, naming the
    // nearest supported version (the newest for a later Astro, else the
    // baseline).
    const newest = [...candidates].sort((a, b) =>
      compareMinor(
        minorOf(b.directDependencies.astro ?? "") ?? "0.0",
        minorOf(a.directDependencies.astro ?? "") ?? "0.0",
      ),
    )[0]!;
    return lockedMinor !== null &&
      compareMinor(
        lockedMinor,
        minorOf(baseline.directDependencies.astro ?? "") ?? "0.0",
      ) > 0
      ? newest
      : baseline;
  }

  const manifest = parseObject(byPath.get("package.json"));
  if (manifest) {
    const declared = {
      ...record(manifest.devDependencies),
      ...record(manifest.dependencies),
    };
    if (typeof declared.astro === "string") {
      const match = byMinor(minorOf(declared.astro));
      if (match) return match;
    }
    const adapter = declared["@astrojs/cloudflare"];
    if (typeof adapter === "string") {
      const major = Number.parseInt(/(\d+)/.exec(adapter)?.[1] ?? "", 10);
      if (Number.isFinite(major)) {
        const match = newestWithSetup(
          candidates,
          major >= 15 ? "cloudflare-config" : "wrangler",
        );
        if (match) return match;
      }
    }
  }

  if (byPath.has(ASTRO_CLOUDFLARE_CONFIG_PATH)) {
    const match = newestWithSetup(candidates, "cloudflare-config");
    if (match) return match;
  }
  if (WRANGLER_CONFIG_PATHS.some((path) => byPath.has(path))) {
    const match = newestWithSetup(candidates, "wrangler");
    if (match) return match;
  }
  return baseline;
}

export function selectThemeToolchain(
  framework: ThemeFrameworkId,
  files: readonly SelectionFile[],
): ThemeToolchain {
  const baseline = themeToolchainForFramework(framework);
  const candidates = themeToolchainsForFramework(framework);
  if (candidates.length === 1 || framework !== "astro") return baseline;
  return selectAstroToolchain(files, candidates, baseline);
}

/** `astro 7.4.4, 7.5.2`: what a refusal lists as supported. */
export function supportedFrameworkVersions(
  framework: ThemeFrameworkId,
  packageName: string,
): readonly string[] {
  return themeToolchainsForFramework(framework)
    .map((toolchain) => toolchain.directDependencies[packageName])
    .filter((version): version is string => typeof version === "string");
}
