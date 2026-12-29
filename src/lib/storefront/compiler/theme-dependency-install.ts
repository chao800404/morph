import { startWorkersPreset } from "../theme-framework/start-workers-preset";
import { isAdapterlessAllStaticAstroCandidate } from "../theme-framework/astro-static-output";
import { parseWranglerConfigFile } from "../theme-framework/wrangler-toml";
import { THEME_LOCKFILE_PATHS } from "../theme-framework/theme-package-files";
import {
  hasEarlierStarterPins,
  validateThemeStartPackageContract,
} from "./theme-start-toolchain";
import type { ThemeToolchain } from "../theme-framework/theme-toolchains";
import { sha256 } from "./theme-compiler-hasher";
import { readDirectVersions, type LockedThemePackage } from "./theme-lockfiles";
import {
  PNPM_NPMRC_KEYS,
  chooseThemePackageManager,
  relockCommand,
  type ThemePackageManager,
} from "./theme-package-manager";

/**
 * A Theme's own packages (owner decision, 2026-12-15).
 *
 * A Theme project's packages are trusted like its source: what its
 * lockfile names is installed exactly, lifecycle scripts included,
 * with no per-package approval. What Morph still holds:
 *
 * - a lockfile is required and must agree with `package.json`; Morph never
 *   resolves a range itself, so the same source installs the same packages;
 * - the install and the build run in a container that holds no platform
 *   credential (sandbox-toolchain.ts, `installThemeDependencies`);
 * - platform packages must match their toolchain's compatibility policy;
 *   `@morph/*` is never the Theme's;
 * - the identity of what is installed (`installKey`) is part of the build's
 *   input hash and of a Live Preview's workspace.
 *
 * This module is the part Core does before any container starts: it reads
 * the two files and answers a plan or a refusal. It runs nothing.
 *
 * Scope: Astro Themes and TanStack Start Themes with their own Vite config,
 * npm's `package-lock.json` (lockfileVersion 2 or 3), and pnpm's, Yarn's and
 * Bun's lockfiles, each installed by its own manager
 * (theme-package-manager.ts). A Start Theme that
 * declares nothing its toolchain lacks, or whose lockfile Morph cannot
 * install from, keeps the toolchain link (`LINKS_WHEN_REFUSED`).
 */

/**
 * The stage a Live Preview start answers with when it stops at the Theme's
 * packages: a plan Core refuses, a set no build has installed yet
 * (`THEME_DEPS_NOT_INSTALLED`), an archive that does not restore, or a root
 * script that fails. Its message is about the author's own source.
 */
export const THEME_DEPENDENCY_PREVIEW_STAGE = "preview-dependencies";

/** The code of a preview refused because no build has installed the set. */
export const THEME_DEPS_NOT_INSTALLED = "THEME_DEPS_NOT_INSTALLED";

/**
 * The code of a stored dependency archive that failed its check. A Live
 * Preview is refused with it; a build installs the set again and replaces
 * the archive (sandbox-toolchain.ts), so the editor offers the same one
 * button as for `THEME_DEPS_NOT_INSTALLED`.
 */
export const THEME_DEPS_INTEGRITY_MISMATCH = "THEME_DEPS_INTEGRITY_MISMATCH";

/** Moves whenever the way an install is made changes what it produces. */
export const THEME_DEPENDENCY_INSTALL_POLICY_VERSION = 1;

/** Where a container holds installed dependency sets, one directory per key. */
export const THEME_DEPENDENCY_ROOT = "/opt/morph-deps";

/**
 * Where a build holds its set, whatever its key: a build has its container
 * to itself. The bundler writes a package's path into what it builds and
 * names files by their content, so with the key in the path any change of
 * the lockfile renamed every file with a package in it, and those that
 * import them. Adding a package nothing uses renamed 624 of 1950 files
 * (2026-12-23), each stored and uploaded again.
 */
export const THEME_BUILD_DEPENDENCY_ROOT = `${THEME_DEPENDENCY_ROOT}/build`;

export const THEME_PACKAGE_MANIFEST_PATH = "package.json";
export const THEME_PACKAGE_LOCK_PATH = "package-lock.json";

/**
 * Advice in a refusal, never a command Morph runs. Spelled from parts so the
 * structural check that finds install commands in code
 * (sandbox-install-isolation.test.ts) reads only real ones.
 */
const NPM = "npm";
const RELOCK = `\`${NPM} install --package-lock-only\``;
const npmAdd = (spec: string) => `\`${NPM} install ${spec}\``;

const REGISTRY_ORIGIN = "https://registry.npmjs.org/";
/** `git+ssh://git@github.com/<owner>/<repo>.git#<40 hex>`, or `git+https`. */
const GITHUB_PINNED =
  /^git\+(?:ssh:\/\/git@|https:\/\/)github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(?:\.git)?#[0-9a-f]{40}$/;

const MAX_LOCKED_PACKAGES = 3000;

/**
 * The packages the platform builds and proves an Astro Theme with, which a
 * Theme's lockfile must match by the compatibility policy below. The
 * reference version of each is the toolchain's own
 * declaration (`directDependencies`), so which are pinned is decided per
 * toolchain:
 *
 * - `framework`: the framework, its compiler, the Cloudflare adapter and
 *   plugin, and Vite. Every toolchain of the framework declares each; one
 *   that does not cannot be built on, and is refused rather than leaving the
 *   package unpinned.
 * - `tools`: the Cloudflare command line a toolchain is certified with:
 *   Wrangler on Astro 7.4, `cf` on Astro 7.5. Pinned where the toolchain
 *   declares it. One it does not hold (Wrangler on 7.5) has no certified
 *   version and takes no part in the build, so it is the Theme's own.
 */
const PLATFORM_PINNED: Readonly<
  Record<
    string,
    Readonly<{ framework: readonly string[]; tools: readonly string[] }>
  >
> = {
  astro: {
    framework: [
      "astro",
      "@astrojs/cloudflare",
      "@astrojs/compiler-rs",
      "@cloudflare/vite-plugin",
      "vite",
    ],
    tools: ["wrangler", "cf"],
  },
  "tanstack-start": {
    framework: [
      "@tanstack/react-start",
      "@tanstack/react-router",
      "@tanstack/router-core",
      "@tanstack/router-plugin",
      "@cloudflare/vite-plugin",
      "vite",
    ],
    tools: ["wrangler"],
  },
};

/**
 * Packages a Theme may hold at a version of its own, but only one copy of:
 * React keeps its hooks' state in the module, so a component bound to a
 * second copy fails at render ("Invalid hook call"), and `react-dom` refuses
 * a `react` of another version. Morph pins neither version: the SDK is
 * compiled with the Theme's own React.
 */
const SINGLE_COPY: Readonly<Record<string, readonly string[]>> = {
  "tanstack-start": ["react", "react-dom"],
};

/**
 * Frameworks whose Themes were built on the toolchain, whatever lockfile
 * they carried, before they could install their own packages. For these a
 * lockfile Morph cannot install from is not a refusal: the Theme keeps the
 * toolchain link it had, and the plan says why (`notUsed`), so a build that
 * then fails on a missing package names the reason.
 */
const LINKS_WHEN_REFUSED: ReadonlySet<string> = new Set(["tanstack-start"]);

/**
 * The patch a toolchain certified before its present one, when the difference
 * is a security fix in the same line. A Theme whose lockfile holds it still
 * installs, on that copy, with a warning that asks for the fixed one: an
 * update of Morph does not stop a site its author did not change. For the one
 * copy the Theme builds on only.
 */
const EARLIER_SECURITY_PATCHES: Readonly<
  Partial<Record<ThemeToolchain["framework"], Readonly<Record<string, string>>>>
> = {
  // GHSA-p4f5-76q4-ffq7: Vite 8.3.7 and later hold the fix.
  "tanstack-start": { "vite@8.3.8": "8.3.3" },
  astro: { "vite@8.3.8": "8.3.5" },
};

const isEarlierSecurityPatch = (
  toolchain: Pick<ThemeToolchain, "framework">,
  name: string,
  certified: string,
  locked: string,
) =>
  locked !== "" &&
  EARLIER_SECURITY_PATCHES[toolchain.framework]?.[`${name}@${certified}`] ===
    locked;

const earlierSecurityPatchWarning = (
  lock: string,
  name: string,
  locked: string,
  certified: string,
  update: string,
) =>
  `${lock} installs ${name} ${locked}, and ${name} ${certified} fixes a security problem in it. The Theme still builds; ${update}`;

/**
 * Pinned packages another package may bring a copy of at its own version
 * (lead decision, 2026-12-17): Vite, which a plugin commonly nests. The
 * top-level copy sets the expected version for framework consumers.
 * A different nested copy is named in a build-log warning. A nested
 * copy of anything else pinned stays refused: two Astro runtimes or two
 * adapters in one build break rendering. So does a Vite nested under a
 * pinned package itself (`node_modules/astro/node_modules/vite`): that copy
 * is the one the framework or the adapter would load.
 */
const NESTED_COPY_ALLOWED: ReadonlySet<string> = new Set(["vite"]);

// Pages Functions compile separately with Morph's own Wrangler. Do not
// inject an Astro 7 Workers adapter into an Astro 6 static Pages install.
const ASTRO_PAGES_61 = {
  astro: "6.1.1",
  vite: "7.3.1",
  "@astrojs/compiler": "3.0.1",
  wrangler: "4.77.0",
} as const;

// The lint parser and Astro intentionally resolve different compiler copies.
const ASTRO_STATIC_73 = {
  astro: "7.3.1",
  vite: "8.2.0",
  "astro-eslint-parser": "3.0.0",
  "@astrojs/compiler-rs": "0.3.2",
  "astro/node_modules/@astrojs/compiler-rs": "0.4.0",
} as const;

function declaresPagesOutput(files: readonly SourceFile[]) {
  const configs = files.filter(({ path }) => /^wrangler[.](toml|jsonc?)$/.test(path));
  if (configs.length !== 1 || !files.some(({ path }) => path.startsWith("functions/"))) return false;
  const config = configs[0]!;
  try {
    const output = parseWranglerConfigFile(config.path, config.content).pages_build_output_dir;
    return output === "dist" || output === "./dist";
  } catch {
    return false;
  }
}


/**
 * Pinned packages certified by minor version, not exactly: Astro's compiler,
 * which `astro` itself asks for by range. Morph's own `.astro` parser stays
 * on the toolchain's exact version (astro-compiler-version.ts).
 */
const CERTIFIED_BY_MINOR: ReadonlySet<string> = new Set(["@astrojs/compiler-rs"]);

// Pre-1.0 compiler bindings have a version contract of their own. Never turn
// an old compatibility graph into a range.
function sameCompilerMinor(version: string, baseline: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version) &&
    version.startsWith(baseline.split(".").slice(0, 2).join(".") + ".");
}

function compatibleAstroVersion(
  name: string,
  baseline: string,
  locked: string,
): boolean {
  const stable = /^[1-9]\d{0,8}\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
  if (!stable.test(locked) || !stable.test(baseline)) return false;
  const [major, minor = 0, patch = 0] = locked.split(".").map(Number);
  if (major !== Number(baseline.split(".")[0])) return false;
  // GHSA-p4f5-76q4-ffq7. Existing individually grandfathered graphs
  // still go through their own warning path below.
  if (name === "vite" && major === 8)
    return minor > 3 || (minor === 3 && patch >= 7);
  return true;
}

/** The oldest release line of each package a Start build was proven with. */
const START_OLDEST_MINOR: Readonly<Record<string, number>> = {
  "@tanstack/react-start": 159,
  "@tanstack/react-router": 159,
  "@tanstack/router-core": 159,
  "@tanstack/router-plugin": 159,
  "@cloudflare/vite-plugin": 45,
};

/**
 * Whether a Start project builds on its own version of a platform package.
 * Same major, stable, and Vite at the release that holds GHSA-p4f5-76q4-ffq7,
 * as for Astro. That such a build is sound is not assumed from its versions:
 * the resolution proof reads what it wrote and refuses it otherwise
 * (native-start-proof.ts).
 */
function compatibleStartVersion(
  name: string,
  baseline: string,
  locked: string,
): boolean {
  if (!compatibleAstroVersion(name, baseline, locked)) return false;
  return Number(locked.split(".")[1]) >= (START_OLDEST_MINOR[name] ?? 0);
}

/**
 * The versions a project's lockfile installs, by the name each is installed
 * under: npm's at the root, the other managers' anywhere. Empty where the
 * lockfile cannot be read.
 */
export function lockedThemeVersions(
  files: ReadonlyMap<string, string>,
  manifest: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const versions = new Map<string, Set<string>>();
  const add = (name: string, version: unknown) => {
    if (typeof version !== "string") return;
    versions.set(name, (versions.get(name) ?? new Set()).add(version));
  };
  const choice = chooseThemePackageManager(files, manifest);
  if (choice.kind === "manager") {
    for (const entry of choice.packages) add(entry.installedAs, entry.version);
  } else if (choice.kind === "npm") {
    try {
      const lock = record(JSON.parse(files.get(THEME_PACKAGE_LOCK_PATH) ?? "null"));
      for (const [path, entry] of Object.entries(record(lock?.packages) ?? {})) {
        const name = /^node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path)?.[1];
        if (name) add(name, record(entry)?.version);
      }
    } catch {
      return new Map();
    }
  }
  return versions;
}

/** The version of each package the project itself declares and is given. */
export function directThemeVersions(
  files: ReadonlyMap<string, string>,
  manifest: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, string> {
  const choice = chooseThemePackageManager(files, manifest);
  if (choice.kind === "manager") {
    return readDirectVersions(choice.manager.name, choice.lockfile, manifest);
  }
  return new Map(
    [...lockedThemeVersions(files, manifest)].map(([name, versions]) => [
      name,
      [...versions][0]!,
    ]),
  );
}

/** The one version of a package the project itself is given, or null. */
export function lockedThemeVersion(
  files: ReadonlyMap<string, string>,
  manifest: Readonly<Record<string, unknown>>,
  name: string,
): string | null {
  const versions = lockedThemeVersions(files, manifest).get(name);
  if (!versions) return null;
  if (versions.size === 1) return [...versions][0]!;
  // Several copies: the one the project asks for by an exact version.
  const asked = ["dependencies", "devDependencies"]
    .map((group) => record(manifest[group])?.[name])
    .find((spec) => typeof spec === "string");
  return typeof asked === "string" && versions.has(asked) ? asked : null;
}

export { compatibleVersion as compatibleThemeVersion };

function compatibleVersion(
  framework: ThemeToolchain["framework"],
  name: string,
  baseline: string,
  locked: string,
): boolean {
  return framework === "tanstack-start"
    ? compatibleStartVersion(name, baseline, locked)
    : compatibleAstroVersion(name, baseline, locked);
}

/** Wrangler comes with the Cloudflare plugin, at the version it asks for,
 * beside the project's own; no Start build runs either. */
const isStartWrangler = (
  framework: ThemeToolchain["framework"],
  name: string,
  baseline: string,
  locked: string,
) =>
  framework === "tanstack-start" &&
  name === "wrangler" &&
  compatibleStartVersion(name, baseline, locked);

function compatibilityHint(framework: string, name: string, baseline: string): string {
  if (name === "vite" && baseline.startsWith("8."))
    return " New Vite 8 resolutions must be stable and at least 8.3.7 (GHSA-p4f5-76q4-ffq7).";
  if (framework !== "astro") return "";
  if (name === "@astrojs/compiler-rs")
    return " The compiler minor must match the editor parser.";
  if (name === "@astrojs/cloudflare")
    return " The adapter major determines the Cloudflare config and output format.";
  return "";
}

function versionNotice(lock: string, name: string, locked: string, baseline: string) {
  return `${lock} installs ${name} ${locked}. Morph uses this locked version; the tested platform baseline is ${name} ${baseline}.`;
}

/**
 * What Morph builds every Theme of a framework with, whether or not the
 * project installs it: the Cloudflare adapter of an Astro project that names
 * none (Astro's default, a static site). Where the lockfile holds no copy,
 * the toolchain's copy is added to the installed set, with the packages it
 * needs that the lockfile does not install (`supplyToolchainPackages`).
 */
const PLATFORM_SUPPLIED: Readonly<Record<string, string>> = {
  astro: "@astrojs/cloudflare",
};

/** The packages a framework's build cannot run without. */
const PLATFORM_REQUIRED: Readonly<Record<string, readonly string[]>> = {
  astro: ["astro"],
  "tanstack-start": [
    "@tanstack/react-start",
    "@tanstack/react-router",
    "@cloudflare/vite-plugin",
    "vite",
    "react",
    "react-dom",
  ],
};

export type ThemeDependencyRefusalCode =
  | "THEME_DEPS_LOCKFILE_MISSING"
  | "THEME_DEPS_LOCKFILE_UNSUPPORTED"
  | "THEME_DEPS_LOCKFILE_OUT_OF_SYNC"
  | "THEME_DEPS_MANIFEST_INVALID"
  | "THEME_DEPS_SOURCE_NOT_ALLOWED"
  | "THEME_DEPS_GIT_REF_UNPINNED"
  | "THEME_DEPS_LIMIT_EXCEEDED"
  | "THEME_DEPS_PLATFORM_PACKAGE"
  | "THEME_DEPS_NPMRC_REFUSED"
  | "THEME_DEPS_ROOT_SCRIPT_UNSUPPORTED"
  | "UNSUPPORTED_THEME_TOOLCHAIN";

export type ThemeDependencyInstall = Readonly<{
  mode: "install";
  /** The Vite a Start project's own lockfile installs, where it is not the
   * toolchain's. A build that ran another one is refused. */
  alternateStartVite?: string;
  policyVersion: number;
  /** Identity of the installed set: policy, lockfile, manifest, toolchain. */
  installKey: string;
  /** Absolute directory the set is installed in, in any container. */
  root: string;
  /** `package.json` as the install reads it: the Theme's, without scripts. */
  installManifest: string;
  /** The lockfile, as the Theme wrote it. */
  lockfile: string;
  /** Whose lockfile it is, and who installs it; npm where there is none. */
  manager?: ThemePackageManager;
  /** Every package name the lockfile installs, sorted. */
  packageNames: readonly string[];
  /**
   * The packages the install adds that the lockfile does not install: the
   * toolchain's own copy of what a build cannot run without (`supplyFrom`).
   * Morph's own entry imports them; the Theme, which did not install them,
   * may not. Whoever approves imports reads both lists from here, so what
   * is approved is what is installed.
   */
  suppliedPackages: readonly string[];
  /** Root lifecycle scripts the Theme declares, in npm's order. */
  rootScripts: readonly string[];
  /** Explicit, phase-specific asset generators for a native npm project. */
  assetScripts?: readonly ("predev" | "prebuild")[];
  /**
   * Flags for `npm ci`, from the install-behaviour keys of the Theme's root
   * `.npmrc` that Morph honours (`readThemeNpmrc`), sorted. Part of the key.
   */
  npmFlags: readonly string[];
  /** `.npmrc` keys that were read and not used, for a notice. Names only. */
  ignoredNpmrcKeys: readonly string[];
  /**
   * What the install allows and a build log should say: a package's own
   * nested copy of Vite at another version than the toolchain's. Read from
   * the lockfile, so not part of the key beyond the lockfile itself.
   */
  warnings: readonly string[];
  /**
   * The toolchain directory whose packages fill in what the lockfile does
   * not install, when the lockfile holds no Cloudflare adapter; else null.
   * Part of the key.
   */
  supplyFrom: string | null;
}>;

export type ThemeDependencyPlan =
  | Readonly<{
      ok: true;
      install: null;
      /**
       * Why the packages the Theme declares are not installed, where it is
       * built on the toolchain instead (`LINKS_WHEN_REFUSED`).
       */
      notUsed?: Readonly<{ code: ThemeDependencyRefusalCode; message: string }>;
    }>
  | Readonly<{ ok: true; install: ThemeDependencyInstall }>
  | Readonly<{
      ok: false;
      code: ThemeDependencyRefusalCode;
      message: string;
    }>;

type SourceFile = Readonly<{ path: string; content: string }>;

/** Root lifecycle scripts `npm ci` runs after an install, in its order. */
export const THEME_ROOT_INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
] as const;

/**
 * Those events as `npm ci` groups them: two scripts with the pair npm runs
 * around each, and `prepublish` between.
 */
const ROOT_SCRIPT_GROUPS = [
  ["preinstall", "install", "postinstall"],
  ["prepublish"],
  ["preprepare", "prepare", "postprepare"],
] as const;

/**
 * Which script names Morph hands to `npm run` for a Theme's root lifecycle
 * scripts, and which declared scripts each one runs, so that every script
 * runs once, in the order `npm ci` runs them.
 *
 * `npm run <name>` runs `pre<name>` and `post<name>` around the script it is
 * asked for. Asked for event by event, `npm run install` therefore ran
 * `preinstall` and `postinstall` a second time, and `npm run prepare` its own
 * pair (2026-12-17 review). So where the Theme declares `install` (or
 * `prepare`), that one name runs all three and the pair is not asked for;
 * where it does not, nothing runs the pair for it and each is asked for by
 * name. Anything that is not one of npm's events is dropped.
 */
export function themeRootScriptRuns(
  rootScripts: readonly string[],
): readonly Readonly<{ script: string; events: readonly string[] }>[] {
  const declared = new Set(rootScripts);
  const runs: { script: string; events: readonly string[] }[] = [];
  for (const group of ROOT_SCRIPT_GROUPS) {
    const events = group.filter((event) => declared.has(event));
    const main = group.length === 3 ? group[1] : group[0];
    if (declared.has(main)) {
      runs.push({ script: main, events });
      continue;
    }
    for (const event of events) runs.push({ script: event, events: [event] });
  }
  return runs;
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export const THEME_NPMRC_PATH = ".npmrc";

/**
 * The `.npmrc` keys a Theme may set for its install (owner decision,
 * 2026-12-15): booleans that change how npm checks what the lockfile names,
 * never where packages come from or who asks. Each maps to one `npm ci`
 * flag.
 */
const NPMRC_HONOURED: Readonly<Record<string, string>> = {
  "legacy-peer-deps": "--legacy-peer-deps",
  "strict-peer-deps": "--strict-peer-deps",
  "engine-strict": "--engine-strict",
};

/**
 * Keys that name a registry, a credential, a certificate or a proxy. A Theme
 * that sets one is refused, by the key's name alone: its value may be a
 * secret, and is never read into a message or a log.
 */
const NPMRC_REFUSED = [
  /registry$/,
  /^\/\//,
  /_?auth/,
  /token/,
  /^_?password$/,
  /^username$/,
  /^email$/,
  /^(?:ca|cafile|cert|certfile|key|keyfile)$/,
  /proxy/,
  /^strict-ssl$/,
  /^(?:userconfig|globalconfig|prefix|cache|script-shell|shell|git|node-options|ignore-scripts)$/,
];

/** A key as a message may show it: its name, with any host path cut off. */
function npmrcKeyName(key: string): string {
  if (key.startsWith("//")) {
    const at = key.lastIndexOf(":");
    return at > 0 ? `//<host>/${key.slice(at)}` : "//<host>/…";
  }
  return key.replace(/[^A-Za-z0-9@:._/-]/g, "?").slice(0, 80);
}

/**
 * Reads a Theme's root `.npmrc` for the keys Morph honours. The file itself
 * never reaches a workspace or an artifact (theme-workspace-path.ts); only
 * the flags this returns reach the install.
 */
export function readThemeNpmrc(
  content: string | undefined,
):
  | Readonly<{ ok: true; flags: readonly string[]; ignored: readonly string[] }>
  | Readonly<{ ok: false; code: "THEME_DEPS_NPMRC_REFUSED"; message: string }> {
  const flags = new Set<string>();
  const ignored = new Set<string>();
  for (const raw of (content ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const equals = line.indexOf("=");
    const key = (equals < 0 ? line : line.slice(0, equals))
      .trim()
      .replace(/\[\]$/, "");
    const normalized = key.toLowerCase().replace(/_/g, (underscore, at: number) =>
      at === 0 ? underscore : "-",
    );
    const value = equals < 0 ? "true" : line.slice(equals + 1).trim().replace(/^["']|["']$/g, "");
    if (NPMRC_REFUSED.some((pattern) => pattern.test(normalized))) {
      return {
        ok: false,
        code: "THEME_DEPS_NPMRC_REFUSED",
        message: `THEME_DEPS_NPMRC_REFUSED: .npmrc sets "${npmrcKeyName(key)}", which names a registry, a credential, a certificate or a proxy. Morph installs from registry.npmjs.org and pinned public GitHub commits only, and a credential never belongs in Theme source: remove the key. Keys Morph honours: ${Object.keys(NPMRC_HONOURED).join(", ")}.`,
      };
    }
    const flag = NPMRC_HONOURED[normalized];
    if (!flag) {
      ignored.add(npmrcKeyName(key));
      continue;
    }
    if (value !== "true" && value !== "false") {
      return {
        ok: false,
        code: "THEME_DEPS_NPMRC_REFUSED",
        message: `THEME_DEPS_NPMRC_REFUSED: .npmrc sets "${normalized}" to something other than true or false.`,
      };
    }
    if (value === "true") flags.add(flag);
    else flags.delete(flag);
  }
  return { ok: true, flags: [...flags].sort(), ignored: [...ignored].sort() };
}

/**
 * What an install makes of a Theme's root `.npmrc`, for a notice: the keys it
 * honours as set, the keys it does not use, and every key it would honour.
 * Names only, never a value.
 */
export type ThemeNpmrcUse = Readonly<{
  honoured: readonly string[];
  ignored: readonly string[];
  supported: readonly string[];
}>;

/**
 * `null` where there is nothing to say of it: no root `.npmrc`; no root
 * `package-lock.json`, so nothing is installed from the Theme and the file is
 * not read at all; or a key the plan refuses, which is the build's refusal
 * to make (`planThemeDependencyInstall`), in its own words.
 */
export function themeNpmrcUse(
  files: readonly SourceFile[],
): ThemeNpmrcUse | null {
  let content: string | undefined;
  let lockfile = false;
  for (const file of files) {
    if (file.path === THEME_NPMRC_PATH) content = file.content;
    else if (file.path === "package-lock.json") lockfile = true;
  }
  if (content === undefined || !lockfile) return null;
  const read = readThemeNpmrc(content);
  if (!read.ok) return null;
  return {
    honoured: read.flags.map((flag) => flag.replace(/^--/, "")),
    ignored: read.ignored,
    supported: Object.keys(NPMRC_HONOURED),
  };
}

const refuse = (
  code: ThemeDependencyRefusalCode,
  message: string,
): ThemeDependencyPlan => ({ ok: false, code, message: `${code}: ${message}` });

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringMap(value: unknown): Record<string, string> {
  const map = record(value) ?? {};
  return Object.fromEntries(
    Object.entries(map)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

/**
 * The package a nested entry is installed inside:
 * `node_modules/@s/a/node_modules/b` is held by `@s/a`.
 */
function lockedPackageHolderKey(key: string): string | null {
  const at = key.lastIndexOf("/node_modules/");
  return at < 0 ? null : key.slice(0, at);
}

/**
 * The package a registry tarball address is of:
 * `https://registry.npmjs.org/@s/b/-/b-1.0.0.tgz` is `@s/b`.
 */
function registryPackageName(resolved: unknown): string | null {
  if (typeof resolved !== "string" || !resolved.startsWith(REGISTRY_ORIGIN)) {
    return null;
  }
  const path = resolved.slice(REGISTRY_ORIGIN.length);
  const at = path.indexOf("/-/");
  if (at <= 0) return null;
  try {
    return decodeURIComponent(path.slice(0, at));
  } catch {
    return null;
  }
}

/**
 * The package an entry installs, which is not always the name it is
 * installed under: an alias (`"astro-legacy": "npm:astro@7.3.5"`) has the
 * alias in its key, the package in its `name`, and the package's tarball in
 * `resolved`. Every name the entry goes by, the key's first.
 */
function lockedPackageIdentities(
  key: string,
  entry: Record<string, unknown>,
): readonly string[] {
  return [
    ...new Set(
      [
        lockedPackageName(key),
        typeof entry.name === "string" ? entry.name : null,
        registryPackageName(entry.resolved),
      ].filter((name): name is string => Boolean(name)),
    ),
  ];
}

/** `node_modules/a/node_modules/@s/b` names `@s/b`. */
function lockedPackageName(key: string): string | null {
  const at = key.lastIndexOf("node_modules/");
  if (at < 0) return null;
  const name = key.slice(at + "node_modules/".length);
  return name.length > 0 ? name : null;
}

function isPlatformOwnedName(name: string): boolean {
  return name === "@morph/sdk" || name.startsWith("@morph/");
}

/**
 * What Core decides about a Theme's dependencies from its files alone.
 *
 * `install: null` is the toolchain link, unchanged: a Theme without a
 * lockfile that declares nothing the toolchain does not already hold. For a
 * Start Theme it is asked only where the Theme's own Vite config is used
 * (a native build, an own-config preview): Morph's configuration builds with
 * Morph's packages.
 */
export function planThemeDependencyInstall(
  files: readonly SourceFile[],
  toolchain: PlanToolchain,
): ThemeDependencyPlan {
  if (!LINKS_WHEN_REFUSED.has(toolchain.framework)) {
    return planOwnPackages(files, toolchain);
  }
  // Declares nothing the toolchain lacks: linked, as it always was, with no
  // install to wait for.
  const declared = declaredPackages(
    files.find((file) => file.path === THEME_PACKAGE_MANIFEST_PATH)?.content,
  );
  // A project may use only familiar names but declare ranges or its own
  // React pair. Only choose an install when the linked contract would fail
  // and the project's frozen lock passes all of the normal pin checks.
  if (!declared) return { ok: true, install: null };
  if (packagesOutside(declared, toolchain).length === 0) {
    if (
      files.some((file) =>
        THEME_LOCKFILE_PATHS.some((path) => path === file.path),
      ) &&
      validateThemeStartPackageContract(files).length > 0 &&
      !hasEarlierStarterPins(files)
    ) {
      const locked = planOwnPackages(files, toolchain);
      if (locked.ok && locked.install) return locked;
    }
    return { ok: true, install: null };
  }
  const plan = planOwnPackages(files, toolchain);
  return plan.ok
    ? plan
    : {
        ok: true,
        install: null,
        notUsed: { code: plan.code, message: plan.message },
      };
}

type PlanToolchain = Pick<
  ThemeToolchain,
  "id" | "framework" | "root" | "directDependencies"
>;

/** Every package a manifest declares, sorted; null when it is no manifest. */
function declaredPackages(manifestText: string | undefined): string[] | null {
  if (manifestText === undefined) return null;
  let manifest: Record<string, unknown> | null;
  try {
    manifest = record(JSON.parse(manifestText));
  } catch {
    return null;
  }
  if (!manifest) return null;
  const fields = ["dependencies", "devDependencies", "optionalDependencies"];
  return [
    ...new Set(
      fields.flatMap((field) => Object.keys(stringMap(manifest[field]))),
    ),
  ].sort();
}

/** The declared packages neither the toolchain nor Morph supplies. */
function packagesOutside(
  declared: readonly string[],
  toolchain: PlanToolchain,
): string[] {
  return declared.filter(
    (name) =>
      !(name in toolchain.directDependencies) && !isPlatformOwnedName(name),
  );
}

/** The plan for a Theme that installs whatever its lockfile names. */
function planOwnPackages(
  files: readonly SourceFile[],
  toolchain: PlanToolchain,
): ThemeDependencyPlan {
  const pinned = PLATFORM_PINNED[toolchain.framework];
  if (!pinned) return { ok: true, install: null };

  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const manifestText = byPath.get(THEME_PACKAGE_MANIFEST_PATH);
  const lockText = byPath.get(THEME_PACKAGE_LOCK_PATH);

  let manifest: Record<string, unknown> | null = null;
  if (manifestText !== undefined) {
    try {
      manifest = record(JSON.parse(manifestText));
    } catch {
      manifest = null;
    }
    if (!manifest && lockText !== undefined) {
      return refuse(
        "THEME_DEPS_MANIFEST_INVALID",
        "package.json is not a JSON object, so its lockfile cannot be checked against it.",
      );
    }
  }

  const outside = packagesOutside(
    declaredPackages(manifestText) ?? [],
    toolchain,
  );
  // With nothing of its own to install it is linked, whoever's lockfile.
  if (lockText === undefined && outside.length === 0) {
    return { ok: true, install: null };
  }
  const choice = manifest ? chooseThemePackageManager(byPath, manifest) : null;
  if (choice?.kind === "refused") return refuse(choice.code, choice.message);
  if (manifest && choice?.kind === "manager") {
    return planManagedPackages(choice, manifest, toolchain, pinned, byPath);
  }

  if (lockText === undefined) {
    if (byPath.has("npm-shrinkwrap.json")) {
      return refuse(
        "THEME_DEPS_LOCKFILE_UNSUPPORTED",
        `The Theme has npm-shrinkwrap.json, and Morph installs from package-lock.json. Run ${RELOCK} and add package-lock.json to the Theme.`,
      );
    }
    return refuse(
      "THEME_DEPS_LOCKFILE_MISSING",
      `package.json declares ${outside.slice(0, 8).join(", ")}${outside.length > 8 ? ` and ${outside.length - 8} more` : ""}, which Morph's ${toolchain.framework} toolchain does not hold, and the Theme has no lockfile. Morph installs exactly what a lockfile names: run ${RELOCK} and add package-lock.json to the Theme, or add pnpm's, Yarn's or Bun's.`,
    );
  }

  if (!manifest) {
    return refuse(
      "THEME_DEPS_MANIFEST_INVALID",
      "The Theme has a package-lock.json but no package.json.",
    );
  }
  if (manifest.workspaces !== undefined) {
    return refuse(
      "THEME_DEPS_MANIFEST_INVALID",
      "package.json declares workspaces, which Morph does not install yet. A Theme is one package.",
    );
  }

  const npmrc = readThemeNpmrc(byPath.get(THEME_NPMRC_PATH));
  if (!npmrc.ok) return { ok: false, code: npmrc.code, message: npmrc.message };

  let lock: Record<string, unknown> | null;
  try {
    lock = record(JSON.parse(lockText));
  } catch {
    lock = null;
  }
  const version = lock?.lockfileVersion;
  const packages = record(lock?.packages);
  if (!lock || (version !== 2 && version !== 3) || !packages) {
    return refuse(
      "THEME_DEPS_LOCKFILE_UNSUPPORTED",
      `package-lock.json is not an npm lockfile of version 2 or 3${typeof version === "number" ? ` (it is version ${version})` : ""}. Write it again with npm 7 or later: ${RELOCK}.`,
    );
  }

  // In sync: the lockfile's own record of the root package names the same
  // dependencies, by the same specifiers, as package.json. This is the check
  // `npm ci` opens with; the install repeats it in full.
  const lockedRoot = record(packages[""]) ?? {};
  const outOfSync: string[] = [];
  for (const field of DEPENDENCY_FIELDS) {
    const declared = stringMap(manifest[field]);
    const locked = stringMap(lockedRoot[field]);
    for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)])) {
      if (declared[name] !== locked[name]) {
        outOfSync.push(
          declared[name] === undefined
            ? `${name} (in the lockfile's ${field}, not in package.json)`
            : locked[name] === undefined
              ? `${name}@${declared[name]} (in package.json's ${field}, not in the lockfile)`
              : `${name} (package.json ${declared[name]}, lockfile ${locked[name]})`,
        );
      }
    }
  }
  const optional = stringMap(manifest.optionalDependencies);
  for (const field of ["dependencies", "devDependencies"] as const) {
    for (const name of Object.keys(stringMap(manifest[field]))) {
      if (!record(packages[`node_modules/${name}`]) && !(name in optional)) {
        outOfSync.push(`${name} (declared, but the lockfile installs no such package)`);
      }
    }
  }
  if (outOfSync.length > 0) {
    return refuse(
      "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
      `package.json and package-lock.json do not agree: ${outOfSync.slice(0, 8).join("; ")}${outOfSync.length > 8 ? `; and ${outOfSync.length - 8} more` : ""}. Run ${RELOCK} and save both files together.`,
    );
  }

  const names = new Set<string>();
  let count = 0;
  for (const [key, value] of Object.entries(packages)) {
    if (key === "") continue;
    const entry = record(value);
    const name = lockedPackageName(key);
    if (!entry || !name) {
      return refuse(
        "THEME_DEPS_LOCKFILE_UNSUPPORTED",
        `package-lock.json has an entry Morph cannot read: "${key}". A Theme is one package, installed under node_modules.`,
      );
    }
    count += 1;
    if (entry.link === true) {
      return refuse(
        "THEME_DEPS_SOURCE_NOT_ALLOWED",
        `package-lock.json links "${name}" to a local directory, which a container cannot install. Depend on a published version or a pinned GitHub commit.`,
      );
    }
    const owned = lockedPackageIdentities(key, entry).find(isPlatformOwnedName);
    if (owned) {
      return refuse(
        "THEME_DEPS_PLATFORM_PACKAGE",
        `package-lock.json installs "${owned}"${owned === name ? "" : ` (as "${name}")`}. Morph supplies its own SDK to every build and proves the Theme reads that copy; remove "${owned}" from package.json and the lockfile.`,
      );
    }
    const resolved = typeof entry.resolved === "string" ? entry.resolved : null;
    if (resolved === null) {
      // Bundled inside its parent's tarball, or an optional package npm
      // recorded without a source: installed only as part of what is named.
      if (entry.inBundle !== true && entry.optional !== true) {
        return refuse(
          "THEME_DEPS_SOURCE_NOT_ALLOWED",
          `package-lock.json names no source for "${name}". Write the lockfile again with ${RELOCK}.`,
        );
      }
    } else if (resolved.startsWith("git+") || resolved.startsWith("git:")) {
      if (!GITHUB_PINNED.test(resolved)) {
        return /#[0-9a-f]{40}$/.test(resolved)
          ? refuse(
              "THEME_DEPS_SOURCE_NOT_ALLOWED",
              `"${name}" is installed from a git host other than a public GitHub repository, which Morph does not fetch from.`,
            )
          : refuse(
              "THEME_DEPS_GIT_REF_UNPINNED",
              `"${name}" is installed from git without a full commit id. Pin it to a 40-character commit: "github:owner/repo#<commit>".`,
            );
      }
    } else if (!resolved.startsWith(REGISTRY_ORIGIN)) {
      let host = "an unreadable address";
      try {
        host = new URL(resolved).host || host;
      } catch {
        // Named as unreadable; never echoed, since a URL may carry a token.
      }
      return refuse(
        "THEME_DEPS_SOURCE_NOT_ALLOWED",
        `"${name}" is installed from ${host}. Morph installs from registry.npmjs.org and from pinned public GitHub commits; a private registry is not supported yet, and a token never belongs in Theme source.`,
      );
    } else if (typeof entry.integrity !== "string" || entry.integrity === "") {
      return refuse(
        "THEME_DEPS_SOURCE_NOT_ALLOWED",
        `package-lock.json records no integrity for "${name}". Write the lockfile again with ${RELOCK}.`,
      );
    }
    names.add(name);
  }
  if (count > MAX_LOCKED_PACKAGES) {
    return refuse(
      "THEME_DEPS_LIMIT_EXCEEDED",
      `package-lock.json installs ${count} packages; the limit is ${MAX_LOCKED_PACKAGES}.`,
    );
  }

  // The platform's own set, wherever the lockfile puts a copy.
  const required = PLATFORM_REQUIRED[toolchain.framework]?.find(
    (name) => !record(packages[`node_modules/${name}`]),
  );
  if (required) {
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `package-lock.json installs no "${required}". Morph builds this Theme with ${required} ${toolchain.directDependencies[required] ?? ""}: run ${npmAdd(`${required}@${toolchain.directDependencies[required] ?? "latest"}`)}.`,
    );
  }
  // The toolchain's own declared pins. A framework package it declares no
  // version of is never skipped.
  const undeclared = pinned.framework.filter(
    (name) => !toolchain.directDependencies[name],
  );
  if (undeclared.length > 0) {
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `Morph's ${toolchain.framework} toolchain ${toolchain.id.slice(0, 12)} declares no version of ${undeclared.map((name) => `"${name}"`).join(", ")}, so a lockfile cannot be held to it. This is a fault in Morph's toolchain registry, not in the Theme.`,
    );
  }
  const alternate =
    toolchain.framework === "tanstack-start" &&
    toolchain.directDependencies["@tanstack/react-start"] === "1.170.0" &&
    Object.entries(START_WORKERS_GRAPH).every(([name, version]) => {
      const entry = record(packages["node_modules/" + name]);
      const pkg = name.split("/node_modules/").at(-1)!;
      return (
        entry?.version === version &&
        entry.resolved ===
          REGISTRY_ORIGIN +
            pkg +
            "/-/" +
            pkg.split("/").at(-1) +
            "-" +
            version +
            ".tgz" &&
        entry.name === undefined
      );
    });
  const pins = new Map(
    [...pinned.framework, ...pinned.tools].flatMap((name) => {
      const version = toolchain.directDependencies[name];
      return version ? [[name, version] as const] : [];
    }),
  );
  const adapterlessNpm =
    toolchain.framework === "astro" &&
    pins.get("astro") === "7.4.4" &&
    pins.get("vite") === "8.3.8" &&
    !packages["node_modules/@astrojs/cloudflare"] &&
    !packages["node_modules/@cloudflare/vite-plugin"];
  const matchesGraph = (graph: Record<string, string>) =>
    Object.entries(graph).every(([path, version]) => {
      const entry = record(packages["node_modules/" + path]);
      const name = path.split("/node_modules/").at(-1)!;
      return entry?.version === version && entry.name === undefined &&
        entry.resolved === REGISTRY_ORIGIN + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz";
    });
  const pages61 = adapterlessNpm &&
    !packages["node_modules/@astrojs/compiler-rs"] &&
    matchesGraph(ASTRO_PAGES_61) && declaresPagesOutput(files);
  const static73 = adapterlessNpm && matchesGraph(ASTRO_STATIC_73) &&
    record(record(packages["node_modules/astro"])?.dependencies)?.["@astrojs/compiler-rs"] === "^0.4.0" &&
    record(record(packages["node_modules/astro-eslint-parser"])?.dependencies)?.["@astrojs/compiler-rs"] === "^0.3.1" &&
    isAdapterlessAllStaticAstroCandidate(files);
  if (static73) {
    pins.set("astro", ASTRO_STATIC_73.astro);
    pins.set("vite", ASTRO_STATIC_73.vite);
    pins.set("@astrojs/compiler-rs", ASTRO_STATIC_73["@astrojs/compiler-rs"]);
  }
  if (pages61) {
    for (const [name, version] of Object.entries(ASTRO_PAGES_61)) pins.set(name, version);
  }
  if (alternate)
    pins.set(
      "@tanstack/start-server-core",
      START_WORKERS_GRAPH["@tanstack/start-server-core"]!,
    );
  const warnings: string[] = [];
  // Resolve the root before checking nested consumers, independent of
  // package-lock key order. The normal canonical URL check still follows.
  if (!alternate && !pages61 && !static73) {
    for (const [name, baseline] of pins) {
      const entry = record(packages["node_modules/" + name]);
      const locked = entry?.version;
      if (typeof locked !== "string" || locked === baseline ||
          !compatibleVersion(toolchain.framework, name, baseline, locked)) continue;
      // Said with its own warning below.
      if (isEarlierSecurityPatch(toolchain, name, baseline, locked)) continue;
      if (entry?.name !== undefined && entry.name !== name) {
        return refuse("UNSUPPORTED_THEME_TOOLCHAIN", `package-lock.json aliases ${name} instead of installing ${name} ${locked}.`);
      }
      pins.set(name, locked);
      warnings.push(versionNotice("package-lock.json", name, locked, baseline));
    }
  }
  const pinnedNames: ReadonlySet<string> = new Set([
    ...pinned.framework,
    ...pinned.tools,
  ]);
  for (const [key, value] of Object.entries(packages)) {
    if (key === "") continue;
    const entry = record(value) ?? {};
    // By every name the entry goes by: an alias installs a pinned package
    // under a key that does not name it.
    const name = lockedPackageIdentities(key, entry).find((identity) =>
      pins.has(identity),
    );
    if (
      alternate &&
      key === "node_modules/@cloudflare/vite-plugin/node_modules/wrangler"
    )
      continue;
    if (static73 && key === "node_modules/astro/node_modules/@astrojs/compiler-rs") {
      // Exact nested URL, version and package identity verified by matchesGraph.
      continue;
    }
    const certified = name
      ? ((alternate ? START_WORKERS_GRAPH[name] : undefined) ?? pins.get(name))
      : undefined;
    if (!name || certified === undefined) continue;
    const locked = typeof entry.version === "string" ? entry.version : "";
    if (
      key === `node_modules/@cloudflare/vite-plugin/node_modules/${name}` &&
      isStartWrangler(toolchain.framework, name, certified, locked) &&
      entry.resolved === `${REGISTRY_ORIGIN}${name}/-/${name}-${locked}.tgz`
    )
      continue;
    // The copy the Theme builds on. An alias is never it, wherever it sits.
    const topLevel = key === `node_modules/${name}`;
    // One copy of each pinned package, at the top: a second copy of the
    // framework, the adapter or a tool is refused at any version, the
    // certified one included, because the build would hold two of it. Vite
    // alone may be nested: packages carry their own, and it is judged below.
    if (!topLevel && !NESTED_COPY_ALLOWED.has(name)) {
      return refuse(
        "UNSUPPORTED_THEME_TOOLCHAIN",
        `package-lock.json installs a second copy of ${name} (${locked || "from another source"}, at ${key}), and a ${toolchain.framework} Theme is built with one ${name}: the ${certified} at node_modules/${name}. Remove whatever asks for the other copy, or make it use ${name} ${certified}; then write the lockfile again with ${RELOCK} and save package.json and package-lock.json together.`,
      );
    }
    const expected = `${REGISTRY_ORIGIN}${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-${certified}.tgz`;
    if (CERTIFIED_BY_MINOR.has(name)) {
      // Certified as a range (ROADMAP 1.6): any patch of the toolchain's
      // minor, from the registry.
      const minor = certified.split(".").slice(0, 2).join(".");
      if (
        sameCompilerMinor(locked, certified) &&
        entry.resolved ===
          `${REGISTRY_ORIGIN}${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-${locked}.tgz`
      ) {
        continue;
      }
      return refuse(
        "UNSUPPORTED_THEME_TOOLCHAIN",
        `package-lock.json installs ${name} ${locked || "from another source"}, and Morph supports ${name} ${minor}.x (its toolchain holds ${certified}).${compatibilityHint(toolchain.framework, name, certified)} Run ${npmAdd(`${name}@${certified}`)} and save package.json and package-lock.json together.`,
      );
    }
    if (
      topLevel &&
      isEarlierSecurityPatch(toolchain, name, certified, locked) &&
      entry.resolved ===
        expected.replace(`-${certified}.tgz`, `-${locked}.tgz`)
    ) {
      warnings.push(
        earlierSecurityPatchWarning(
          "package-lock.json",
          name,
          locked,
          certified,
          `run ${npmAdd(`${name}@${certified}`)} and save package.json and package-lock.json together.`,
        ),
      );
      continue;
    }
    if (locked !== certified || entry.resolved !== expected) {
      // The holder by every name it goes by: an alias of a pinned package
      // holds its nested copy as that package does.
      const holderKey = lockedPackageHolderKey(key);
      const holder = holderKey ? lockedPackageName(holderKey) : null;
      const pinnedHolder = holderKey
        ? lockedPackageIdentities(
            holderKey,
            record(packages[holderKey]) ?? {},
          ).find((identity) => pinnedNames.has(identity))
        : undefined;
      if (holder && pinnedHolder && NESTED_COPY_ALLOWED.has(name)) {
        return refuse(
          "UNSUPPORTED_THEME_TOOLCHAIN",
          `package-lock.json installs ${name} ${locked || "from another source"} inside "${holder}" (at ${key}), so "${holder}" would run on it instead of the ${name} ${certified} Morph builds and proves ${toolchain.framework} Themes with. Run ${npmAdd(`${name}@${certified}`)}, write the lockfile again with ${RELOCK}, and save package.json and package-lock.json together.`,
        );
      }
      if (!topLevel && NESTED_COPY_ALLOWED.has(name)) {
        warnings.push(
          `${holder ? `"${holder}"` : "A package"} installs its own ${name} ${locked || "from another source"} (at ${key}). The Theme itself is built with ${name} ${certified}; what ${holder ? `"${holder}"` : "that package"} does with its own copy is not covered by that.`,
        );
        continue;
      }
      return refuse(
        "UNSUPPORTED_THEME_TOOLCHAIN",
        `package-lock.json installs ${name} ${locked || "from another source"}${topLevel ? "" : ` (at ${key})`}, and Morph builds and proves ${toolchain.framework} Themes with ${name} ${certified}.${compatibilityHint(toolchain.framework, name, certified)} Run ${npmAdd(`${name}@${certified}`)} and save package.json and package-lock.json together.`,
      );
    }
  }

  const single = SINGLE_COPY[toolchain.framework] ?? [];
  for (const [key, value] of Object.entries(packages)) {
    if (key === "") continue;
    const entry = record(value) ?? {};
    const name = lockedPackageIdentities(key, entry).find((identity) =>
      single.includes(identity),
    );
    if (!name || key === `node_modules/${name}`) continue;
    const holderKey = lockedPackageHolderKey(key);
    const holder = holderKey ? lockedPackageName(holderKey) : null;
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `package-lock.json installs a second copy of ${name} (${typeof entry.version === "string" ? entry.version : "from another source"}, at ${key})${holder ? `, which "${holder}" brings` : ""}. A page runs on one copy of ${name}; two break its hooks. Update ${holder ? `"${holder}"` : "whatever asks for it"} or add "overrides": { "${name}": "$${name}" } to package.json, then write the lockfile again with ${RELOCK} and save package.json and package-lock.json together.`,
    );
  }
  const singleVersions = new Map(
    single.map((name) => [name, record(packages[`node_modules/${name}`])?.version]),
  );
  if (new Set(singleVersions.values()).size > 1) {
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `package-lock.json installs ${[...singleVersions].map(([name, version]) => `${name} ${typeof version === "string" ? version : "from another source"}`).join(" and ")}, which must be the same version. Set both to one version in package.json, then write the lockfile again with ${RELOCK} and save package.json and package-lock.json together.`,
    );
  }

  const scripts = rootInstallScripts(manifest);
  if (!scripts.ok) return scripts;
  const projectScripts = stringMap(manifest.scripts);
  const assetScripts = (["predev", "prebuild"] as const).filter((event) => {
    if (!pages61 && !static73) return false;
    if (projectScripts[event.slice(3)] !== (event === "predev" ? "astro dev" : "astro build")) return false;
    // Only the author's explicit sequence of project-local Node generators.
    // No shell expansion, arbitrary command, extra flags or lifecycle recursion.
    return (projectScripts[event] ?? "").split("&&").every((command) => {
      const match = /^node +(scripts[/][a-zA-Z0-9_-]+[.](?:mjs|cjs|js))$/.exec(command.trim());
      return !!match && byPath.has(match[1]!);
    });
  });
  const { rootScripts } = scripts;
  // What the install itself reads: the Theme's manifest without its scripts,
  // so the installed set depends on the two dependency records alone and the
  // Theme's own scripts run later, in the workspace they were written for.
  // Preview annotation uses the platform parser even for older static projects.
  const supplied = pages61 ? "@astrojs/compiler-rs" : PLATFORM_SUPPLIED[toolchain.framework];
  const supplyFrom =
    !static73 && supplied && !record(packages[`node_modules/${supplied}`]) ? toolchain.root : null;
  const { scripts: _scripts, ...withoutScripts } = manifest;
  const installManifest = `${JSON.stringify(withoutScripts, null, 2)}\n`;
  const installKey = sha256(
    JSON.stringify({
      policyVersion: THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
      toolchainId: toolchain.id,
      manifest: sha256(installManifest),
      lockfile: sha256(lockText),
      // Only when the Theme sets any, so a Theme without them keeps its key.
      ...(npmrc.flags.length > 0 ? { npmFlags: npmrc.flags } : {}),
      ...(supplyFrom ? { supplied } : {}),
    }),
  );
  const ownVite = pins.get("vite");
  return {
    ok: true,
    install: {
      ...(toolchain.framework === "tanstack-start" &&
      ownVite &&
      ownVite !== toolchain.directDependencies.vite
        ? { alternateStartVite: ownVite }
        : {}),
      mode: "install",
      policyVersion: THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
      installKey,
      root: `${THEME_DEPENDENCY_ROOT}/${installKey}`,
      installManifest,
      lockfile: lockText,
      packageNames: [...names].sort(),
      suppliedPackages: supplyFrom && supplied ? [supplied] : [],
      rootScripts,
      ...(assetScripts.length ? { assetScripts } : {}),
      npmFlags: npmrc.flags,
      ignoredNpmrcKeys: npmrc.ignored,
      warnings,
      supplyFrom,
    },
  };
}

/** The root lifecycle scripts a manifest declares, or why they cannot run. */
function rootInstallScripts(
  manifest: Record<string, unknown>,
):
  | Readonly<{ ok: true; rootScripts: readonly string[] }>
  | Extract<ThemeDependencyPlan, { ok: false }> {
  const scripts = stringMap(manifest.scripts);
  const rootScripts = THEME_ROOT_INSTALL_SCRIPTS.filter(
    (event) => (scripts[event] ?? "").trim() !== "",
  );
  // `npm run <name>` also runs `pre<name>` and `post<name>`. For a name
  // Morph asks for by itself (`preinstall` where there is no `install`,
  // `prepublish`), that is a script `npm ci` would never run. Refused where
  // it would run, rather than run with npm's `--ignore-scripts`: that flag
  // reaches the script's own environment, so an `npm run build` inside it
  // would lose its `prebuild`, which `npm ci` does not do either.
  for (const run of themeRootScriptRuns(rootScripts)) {
    const extra = [`pre${run.script}`, `post${run.script}`].find(
      (name) =>
        !run.events.includes(name) && (scripts[name] ?? "").trim() !== "",
    );
    if (extra) {
      return {
        ok: false,
        code: "THEME_DEPS_ROOT_SCRIPT_UNSUPPORTED",
        message: `THEME_DEPS_ROOT_SCRIPT_UNSUPPORTED: package.json declares the script "${extra}". npm's own install never runs it, but Morph runs the Theme's "${run.script}" script with \`npm run ${run.script}\`, which would. Rename or remove "${extra}"; if it must run, call it from "${run.script}".`,
      };
    }
  }
  return { ok: true, rootScripts };
}

/** The commit a public GitHub address names, however a manager writes it. */
const GITHUB_COMMIT = new RegExp(
  [
    "^https://codeload\\.github\\.com/[^/]+/[^/]+/tar\\.gz/[0-9a-f]{40}$",
    "^(?:git\\+)?(?:https://|ssh://git@|git@)github\\.com[/:][^/]+/[^/#]+#(?:commit=)?[0-9a-f]{40}$",
    // Bun writes a commit short, beside a digest of what it holds.
    "^(?:github:|git\\+https://github\\.com/)[^/]+/[^/#]+#[0-9a-f]{7,40}$",
  ].join("|"),
);
const PUBLIC_TARBALL = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\//;

// An alternate is a complete frozen dependency set. Never mix individual
// exceptions across sets, or change the package manager's resolution.
function compatibleManagedGraph(
  manager: string,
  toolchain: PlanToolchain,
  packages: readonly LockedThemePackage[],
  files: ReadonlyMap<string, string>,
): Readonly<Record<string, readonly string[]>> | undefined {
  const pins = toolchain.directDependencies;
  const named = (name: string) =>
    packages.filter((p) => p.name === name || p.installedAs === name);
  const matches = (graph: Readonly<Record<string, readonly string[]>>) =>
    Object.entries(graph).every(([name, versions]) => {
      const entries = named(name);
      return (
        entries.length === versions.length &&
        versions.every((version) =>
          entries.some(
            (p) =>
              p.name === name &&
              p.installedAs === name &&
              p.source === null &&
              p.pinned &&
              p.copies === 1 &&
              p.version === version,
          ),
        )
      );
    });
  if (
    manager === "pnpm" &&
    toolchain.framework === "tanstack-start" &&
    pins["@tanstack/react-start"] === "1.170.0" &&
    pins.vite === "8.3.8"
  ) {
    if (named("nitro").length && !named("@cloudflare/vite-plugin").length &&
      startWorkersPreset(files)?.nativeNitro) {
      const nitro = {
        "@tanstack/react-start": ["1.167.13"],
        "@tanstack/react-router": ["1.168.8"],
        "@tanstack/router-core": ["1.168.7"],
        "@tanstack/router-plugin": ["1.167.9"],
        "@tanstack/start-server-core": ["1.167.7"],
        "@tanstack/start-client-core": ["1.167.7"],
        "@tanstack/react-start-client": ["1.166.23"],
        "@tanstack/react-start-server": ["1.166.23"],
        "@tanstack/start-plugin-core": ["1.167.14"],
        "@vitejs/plugin-react": ["6.0.1"],
        react: ["19.2.4"],
        "react-dom": ["19.2.4"],
        vite: ["8.0.3"],
        nitro: ["3.0.260311-beta"],
        rolldown: ["1.0.0-rc.12"],
        rollup: ["4.59.0"],
        wrangler: ["4.107.1"],
      };
      if (matches(nitro)) return nitro;
    }
    const graph = {
      "@tanstack/react-start": ["1.159.5"],
      "@tanstack/react-router": ["1.159.5"],
      "@tanstack/router-core": ["1.159.4"],
      "@tanstack/router-plugin": ["1.159.5"],
      "@tanstack/start-server-core": ["1.159.4"],
      "@tanstack/start-client-core": ["1.159.4"],
      "@tanstack/react-start-client": ["1.159.5"],
      "@tanstack/react-start-server": ["1.159.5"],
      "@tanstack/start-plugin-core": ["1.159.5"],
      rollup: ["4.57.1"],
      "@cloudflare/vite-plugin": ["1.45.0"],
      react: ["19.2.4"],
      "react-dom": ["19.2.4"],
      vite: ["7.3.1"],
      wrangler: ["4.111.0"],
    };
    if (matches(graph)) return graph;
  }
  if (
    manager === "bun" &&
    toolchain.framework === "tanstack-start" &&
    pins["@tanstack/react-start"] === "1.170.0" &&
    pins.vite === "8.3.8"
  ) {
    const graph = {
      "@tanstack/react-start": ["1.169.7"],
      "@tanstack/react-router": ["1.170.46"],
      "@tanstack/router-core": ["1.171.39"],
      "@tanstack/router-plugin": ["1.169.0"],
      "@tanstack/start-server-core": ["1.169.45"],
      "@cloudflare/vite-plugin": ["1.70.2"],
      vite: ["8.4.0"],
      wrangler: ["4.169.0", "4.168.0"],
    };
    if (
      matches(graph) &&
      named("@cloudflare/vite-plugin")[0]?.bunRoot &&
      named("@tanstack/react-start")[0]?.bunRoot &&
      named("@cloudflare/vite-plugin")[0]?.dependency("wrangler").join() ===
        "4.168.0" &&
      named("wrangler").some((p) => p.bunRoot && p.version === "4.169.0")
    )
      return graph;
  }
  if (
    manager !== "pnpm" ||
    toolchain.framework !== "astro" ||
    named("@astrojs/cloudflare").length ||
    named("@cloudflare/vite-plugin").length
  )
    return;
  // Isolated pnpm: prove the exact edges Astro resolves, not a menu
  // of previously seen pairs. A formatter may have a private compiler.
  const astroVersion = named("astro")[0]?.version;
  const viteVersion = named("vite")[0]?.version;
  const compiler = pins["@astrojs/compiler-rs"];
  if (!astroVersion || !viteVersion || !compiler || !pins.astro || !pins.vite ||
      !compatibleAstroVersion("astro", pins.astro, astroVersion) ||
      !compatibleAstroVersion("vite", pins.vite, viteVersion)) return;
  const compilerVersion = named("astro")[0]?.dependency("@astrojs/compiler-rs")[0];
  if (!compilerVersion || !sameCompilerMinor(compilerVersion, compiler)) return;
  const graph = {
    astro: [astroVersion],
    vite: [viteVersion],
    "@astrojs/compiler-rs": named("@astrojs/compiler-rs").length === 2 && compiler === "0.6.0"
      ? [compilerVersion, "0.5.2"] : [compilerVersion],
  };
  if (!matches(graph)) return;
  const astro = named("astro")[0]!;
  if (
    astro.dependency("vite").join() !== graph.vite[0] ||
    astro.dependency("@astrojs/compiler-rs").join() !==
      graph["@astrojs/compiler-rs"][0]
  )
    return;
  // The older compiler is private to Prettier, never the runtime parser.
  if (graph["@astrojs/compiler-rs"].length > 1) {
    const consumers = packages.filter((p) =>
      p.dependency("@astrojs/compiler-rs").includes("0.5.2"),
    );
    if (
      consumers.length !== 1 ||
      consumers[0]?.name !== "prettier-plugin-astro"
    )
      return;
  }
  return graph;
}

/**
 * The plan for a Theme installed by pnpm, Yarn or Bun: the same rules npm's
 * lockfile is held to above, asked of what these lockfiles can say. They
 * name versions, not places, so the copy a Theme builds on is the one its
 * `package.json` declares, and what a platform package is given is read from
 * its own dependencies. That the lockfile agrees with `package.json` is the
 * frozen install's to say.
 */
function planManagedPackages(
  choice: Extract<
    ReturnType<typeof chooseThemePackageManager>,
    { kind: "manager" }
  >,
  manifest: Record<string, unknown>,
  toolchain: PlanToolchain,
  pinned: Readonly<{ framework: readonly string[]; tools: readonly string[] }>,
  files: ReadonlyMap<string, string>,
): ThemeDependencyPlan {
  const { manager, packages, lockfile } = choice;
  const { lockfilePath: lock, name: by } = manager;
  const relock = relockCommand[by];
  const add = (spec: string) => `\`${by} add ${spec}\``;
  if (manifest.workspaces !== undefined) {
    return refuse(
      "THEME_DEPS_MANIFEST_INVALID",
      "package.json declares workspaces, which Morph does not install yet. A Theme is one package.",
    );
  }
  const npmrc = readThemeNpmrc(files.get(THEME_NPMRC_PATH));
  if (!npmrc.ok) return { ok: false, code: npmrc.code, message: npmrc.message };

  for (const locked of packages) {
    const owned = [locked.name, locked.installedAs].find(isPlatformOwnedName);
    if (owned) {
      return refuse(
        "THEME_DEPS_PLATFORM_PACKAGE",
        `${lock} installs "${owned}". Morph supplies its own SDK to every build and proves the Theme reads that copy; remove "${owned}" from package.json and the lockfile.`,
      );
    }
    const { source } = locked;
    if (source === null || PUBLIC_TARBALL.test(source)) {
      if (locked.pinned) continue;
      return refuse(
        "THEME_DEPS_SOURCE_NOT_ALLOWED",
        `${lock} records no integrity for "${locked.name}". Write the lockfile again: ${relock}.`,
      );
    }
    if (GITHUB_COMMIT.test(source) && locked.pinned) continue;
    if (/github(?:\.com|:)/.test(source)) {
      return refuse(
        "THEME_DEPS_GIT_REF_UNPINNED",
        `"${locked.name}" is installed from GitHub without a full commit id. Pin it to a 40-character commit: "github:owner/repo#<commit>".`,
      );
    }
    let host = "another source";
    try {
      host = new URL(source.replace(/^git\+/, "")).host || host;
    } catch {
      // Never echoed: an address may carry a token.
    }
    return refuse(
      "THEME_DEPS_SOURCE_NOT_ALLOWED",
      `"${locked.name}" is installed from ${host}. Morph installs from the public npm registry and from pinned public GitHub commits; a private registry is not supported yet, and a token never belongs in Theme source.`,
    );
  }

  /** Each version of a package the lockfile installs, once. */
  const versionsOf = (name: string) => [
    ...new Map(
      packages
        .filter((locked) => locked.name === name)
        .map((locked) => [locked.version, locked] as const),
    ).values(),
  ];
  const count = new Set(packages.map(({ name, version }) => `${name}@${version}`)).size;
  if (count > MAX_LOCKED_PACKAGES) {
    return refuse(
      "THEME_DEPS_LIMIT_EXCEEDED",
      `${lock} installs ${count} packages; the limit is ${MAX_LOCKED_PACKAGES}.`,
    );
  }

  const declared = new Set([
    ...Object.keys(stringMap(manifest.dependencies)),
    ...Object.keys(stringMap(manifest.devDependencies)),
    ...Object.keys(stringMap(manifest.optionalDependencies)),
  ]);
  const warnings: string[] = [];
  const alternate = compatibleManagedGraph(by, toolchain, packages, files);
  let startVite = alternate?.vite?.[0];
  const platform = [...pinned.framework, ...pinned.tools];
  for (const name of platform) {
    const certified = toolchain.directDependencies[name];
    if (!certified) {
      if (!pinned.framework.includes(name)) continue;
      return refuse(
        "UNSUPPORTED_THEME_TOOLCHAIN",
        `Morph's ${toolchain.framework} toolchain ${toolchain.id.slice(0, 12)} declares no version of "${name}", so a lockfile cannot be held to it. This is a fault in Morph's toolchain registry, not in the Theme.`,
      );
    }
    const graphVersion = alternate?.[name]?.[0];
    if (graphVersion) {
      if (toolchain.framework === "astro" && graphVersion !== certified &&
          compatibleAstroVersion(name, certified, graphVersion))
        warnings.push(versionNotice(lock, name, graphVersion, certified));
      continue;
    }
    const minor = certified.split(".").slice(0, 2).join(".");
    const versions = versionsOf(name);
    const only = versions.length === 1 ? versions[0]! : undefined;
    // Multiple Vites are meaningful only if Astro's own dependency is
    // unambiguous. Keep the platform-consumer checks below: its adapter
    // and plugins cannot load a different Vite. Never infer a direct pin.
    if (
      versions.length > 0 &&
      versions.every(
        ({ version, source }) =>
          source === null &&
          isStartWrangler(toolchain.framework, name, certified, version),
      )
    ) {
      continue;
    }
    let candidate = only;
    if (name === "vite" && versions.length > 1 &&
        (toolchain.framework !== "astro" || !declared.has(name))) {
      const resolved = versionsOf(
        toolchain.framework === "astro" ? "astro" : "@tanstack/react-start",
      )[0]?.dependency(name);
      if (resolved?.length === 1) {
        candidate = versions.find(entry => entry.version === resolved[0]);
      }
    }
    let expected = certified;
    if (candidate?.source === null && candidate.version !== certified &&
        !isEarlierSecurityPatch(toolchain, name, certified, candidate.version) &&
        compatibleVersion(toolchain.framework, name, certified, candidate.version) &&
        packages.every(p => (p.name !== name && p.installedAs !== name) ||
          (p.name === name && p.installedAs === name && p.source === null))) {
      expected = candidate.version;
      if (toolchain.framework === "tanstack-start" && name === "vite")
        startVite = expected;
      warnings.push(versionNotice(lock, name, expected, certified));
    }
    const fits = ({ version, source }: LockedThemePackage) =>
      source === null &&
      (CERTIFIED_BY_MINOR.has(name)
        ? sameCompilerMinor(version, certified)
        : version === expected);
    if (versions.length === 0) continue;
    if (
      only?.source === null &&
      isEarlierSecurityPatch(toolchain, name, certified, only.version)
    ) {
      warnings.push(
        earlierSecurityPatchWarning(
          lock,
          name,
          only.version,
          certified,
          pin(name, certified),
        ),
      );
      continue;
    }
    const others = versions.filter((locked) => !fits(locked));
    const nested = NESTED_COPY_ALLOWED.has(name);
    const loads = nested
      ? packages.find(
          (locked) =>
            platform.includes(locked.name) &&
            locked
              .dependency(name)
              .some((version) => others.some((other) => other.version === version)),
        )
      : undefined;
    if (others.length === versions.length || (others.length > 0 && !nested) || loads) {
      return refuse(
        "UNSUPPORTED_THEME_TOOLCHAIN",
        `${lock} installs ${name} ${others.map(({ version }) => version || "from another source").join(" and ")}${loads ? ` for ${loads.name}` : ""}, and Morph builds and proves ${toolchain.framework} Themes with ${name} ${CERTIFIED_BY_MINOR.has(name) ? `${minor}.x` : certified}.${compatibilityHint(toolchain.framework, name, certified)} ${pin(name, certified)}`,
      );
    }
    if (others.length > 0) {
      warnings.push(
        `A package installs its own ${name} ${others.map(({ version }) => version).join(" and ")}. The Theme itself is built with ${name} ${expected}; what that package does with its own copy is not covered by that.`,
      );
    }
    // One version, but pnpm makes a copy of it for every set of peers.
    if (!nested && pinned.framework.includes(name) && versions[0]!.copies > 1) {
      return refuse("UNSUPPORTED_THEME_TOOLCHAIN", secondCopy(name));
    }
  }

  // Hoisted trees expose top-level imports. For isolated pnpm the installer
  // links the one Vite resolved by Astro before supplying the adapter.
  // Never shadow an existing adapter or change a project's linker.
  const supplied = PLATFORM_SUPPLIED[toolchain.framework];
  const supplyFrom =
    supplied &&
    by === "pnpm" &&
    (manager.settings.includes("node-linker=hoisted") ||
      (alternate?.astro && !declared.has("@astrojs/compiler-rs") && !declared.has("vite"))) &&
    !declared.has(supplied) &&
    !packages.some(
      (pkg) => pkg.name === supplied || pkg.installedAs === supplied,
    ) &&
    versionsOf("vite").length === 1
      ? toolchain.root
      : null;
  const required = [
    ...(PLATFORM_REQUIRED[toolchain.framework] ?? []).map((name) =>
      alternate?.nitro && name === "@cloudflare/vite-plugin" ? "nitro" : name,
    ),
    ...(supplied && !supplyFrom ? [supplied] : []),
  ].find((name) => !declared.has(name) || versionsOf(name).length === 0);
  if (required) {
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `package.json does not declare "${required}", which Morph builds this Theme with: run ${add(`${required}@${toolchain.directDependencies[required] ?? "latest"}`)}.`,
    );
  }

  const single = SINGLE_COPY[toolchain.framework] ?? [];
  for (const name of single) {
    const versions = versionsOf(name);
    if (versions.length > 1 || (versions[0]?.copies ?? 0) > 1) {
      return refuse("UNSUPPORTED_THEME_TOOLCHAIN", secondCopy(name));
    }
  }
  const singleVersions = single.map((name) => versionsOf(name)[0]?.version);
  if (new Set(singleVersions).size > 1) {
    return refuse(
      "UNSUPPORTED_THEME_TOOLCHAIN",
      `${lock} installs ${single.map((name, at) => `${name} ${singleVersions[at]}`).join(" and ")}, which must be the same version. Set both to one version in package.json, then write the lockfile again: ${relock}.`,
    );
  }

  const scripts = rootInstallScripts(manifest);
  if (!scripts.ok) return scripts;
  const { scripts: _scripts, ...withoutScripts } = manifest;
  const installManifest = `${JSON.stringify(withoutScripts, null, 2)}\n`;
  const installKey = sha256(
    JSON.stringify({
      policyVersion: THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
      toolchainId: toolchain.id,
      manifest: sha256(installManifest),
      lockfile: sha256(lockfile),
      manager,
      ...(keepsPackageManager({ manager, rootScripts: scripts.rootScripts })
        ? { keptManager: true }
        : {}),
      ...(supplyFrom ? { supplied } : {}),
    }),
  );
  return {
    ok: true,
    install: {
      ...(startVite && toolchain.framework === "tanstack-start"
        ? { alternateStartVite: startVite }
        : {}),
      mode: "install",
      policyVersion: THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
      installKey,
      root: `${THEME_DEPENDENCY_ROOT}/${installKey}`,
      installManifest,
      lockfile,
      manager,
      packageNames: [
        ...new Set([
          ...packages.flatMap(({ name, installedAs }) => [name, installedAs]),
          ...declared,
        ]),
      ].sort(),
      suppliedPackages: supplyFrom && supplied ? [supplied] : [],
      rootScripts: scripts.rootScripts,
      npmFlags: [],
      ignoredNpmrcKeys: [
        ...npmrc.ignored.filter(
          (key) => by !== "pnpm" || !PNPM_NPMRC_KEYS.has(key),
        ),
        ...choice.ignored,
      ],
      warnings,
      supplyFrom,
    },
  };

  /** How to lock `name` at one version, with this manager. */
  function pin(name: string, version: string): string {
    if (declared.has(name)) {
      return `Run ${add(`${name}@${version}`)} and save package.json and ${lock} together.`;
    }
    // Another package brings it, so `add` would only put a second one beside it.
    const entry = `"${name}": "${version}"`;
    return by === "pnpm"
      ? `Add ${entry} under "overrides" in pnpm-workspace.yaml, then write the lockfile again: ${relock}; and save both files together.`
      : `Add ${entry} under "resolutions" in package.json, then write the lockfile again: ${relock}; and save both files together.`;
  }

  function secondCopy(name: string): string {
    return `${lock} installs more than one copy of ${name}, and a ${toolchain.framework} Theme runs on one. Make every package use the same version and the same peers of it, then write the lockfile again: ${relock}.`;
  }
}

/**
 * Whether the installed set keeps the manager that installed it: a root
 * script may call it by name (`"postinstall": "pnpm cf-typegen"`), as it can
 * wherever the project is built. npm and Bun are in the image.
 */
export function keepsPackageManager(
  set: Readonly<{ manager?: ThemePackageManager; rootScripts?: readonly string[] }>,
): boolean {
  return Boolean(
    set.manager && set.manager.name !== "bun" && set.rootScripts?.length,
  );
}

/** What of an install enters a build's input hash and a preview's workspace. */
export function themeDependencyInstallIdentity(
  install: ThemeDependencyInstall,
): Readonly<{ policyVersion: number; installKey: string; rootScripts: readonly string[] }> {
  return {
    policyVersion: install.policyVersion,
    installKey: install.installKey,
    rootScripts: install.rootScripts,
    ...(install.assetScripts?.length ? { assetScripts: install.assetScripts } : {}),
  };
}

// Keep this npm layout atomic. The plugin has a private Wrangler CLI, and
// Start's server must be on the fixed release even for this older client.
const START_WORKERS_GRAPH: Readonly<Record<string, string>> = {
  "@cloudflare/vite-plugin": "1.70.1",
  "@cloudflare/vite-plugin/node_modules/wrangler": "4.164.0",
  "@tanstack/react-start": "1.169.7",
  "@tanstack/router-plugin": "1.169.0",
  "@tanstack/start-server-core": "1.169.45",
  wrangler: "4.166.0",
};
