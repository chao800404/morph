import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import {
  THEME_LOCKFILE_PATHS,
  readThemeLockfile,
  type LockedThemePackage,
  type ThemeLockfileManager,
} from "./theme-lockfiles";

/**
 * Which package manager a Theme is installed with, and what of its own
 * settings goes with it (owner approval, 2026-12-24).
 *
 * The lockfile says which: a project that keeps `pnpm-lock.yaml` is installed
 * by pnpm. `packageManager` in `package.json` says its version, and decides
 * between several lockfiles. npm is not here: a Theme with a
 * `package-lock.json` and no word otherwise is installed as it always was.
 *
 * The settings files (`pnpm-workspace.yaml`, `.yarnrc.yml`) are read by Core
 * and written again with the keys below only. What they may say is how the
 * lockfile's packages are laid out and which may run install scripts, as the
 * author's own install reads it; never where packages come from, or code.
 */
export type ThemePackageManager = Readonly<{
  name: ThemeLockfileManager;
  /** An exact version: the one `packageManager` names, or the default. */
  version: string;
  lockfilePath: string;
  /** Files the install reads beside the manifest and the lockfile. */
  files: readonly Readonly<{ path: string; content: string }>[];
  /** `key=value` settings pnpm takes on its command line. */
  settings: readonly string[];
}>;

export type ThemePackageManagerChoice =
  | Readonly<{ kind: "npm" }>
  | Readonly<{
      kind: "manager";
      manager: ThemePackageManager;
      lockfile: string;
      packages: readonly LockedThemePackage[];
      /** Names of settings that were read and not used, for a notice. */
      ignored: readonly string[];
    }>
  | Readonly<{
      kind: "refused";
      code:
        | "THEME_DEPS_LOCKFILE_UNSUPPORTED"
        | "THEME_DEPS_MANIFEST_INVALID"
        | "THEME_DEPS_SOURCE_NOT_ALLOWED";
      message: string;
    }>;

const MANAGERS = ["pnpm", "yarn", "bun"] as const;

/** The version installed with where the project names none, by its lockfile. */
function defaultVersion(
  name: ThemeLockfileManager,
  format: string,
): string | null {
  if (name === "pnpm") return format === "9.0" ? "10.34.5" : null;
  if (name === "bun") return /^[012]$/.test(format) ? "1.4.4" : null;
  if (format === "1") return "1.22.22";
  return Number(format) >= 8 ? "4.12.0" : Number(format) >= 6 ? "3.8.7" : null;
}

/** The oldest major that installs with the flags Morph gives. */
const OLDEST_MAJOR: Readonly<Record<ThemeLockfileManager, number>> = {
  pnpm: 9,
  yarn: 1,
  bun: 1,
};

export const relockCommand: Readonly<Record<ThemeLockfileManager, string>> = {
  pnpm: `\`${"pnpm"} install --lockfile-only\``,
  yarn: `\`${"yarn"} install\``,
  bun: `\`${"bun"} install --lockfile-only\``,
};

const refused = (
  code: Extract<ThemePackageManagerChoice, { kind: "refused" }>["code"],
  message: string,
): ThemePackageManagerChoice => ({ kind: "refused", code, message });

/** `pnpm@10.34.5+sha512.…`, as Corepack writes it. */
function declaredManager(
  manifest: Readonly<Record<string, unknown>>,
): Readonly<{ name: string; version: string }> | null {
  const match =
    typeof manifest.packageManager === "string"
      ? /^([a-z]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/.exec(
          manifest.packageManager,
        )
      : null;
  return match ? { name: match[1]!, version: match[2]! } : null;
}

/**
 * A key that says where packages come from, who asks, or what code runs in
 * the install. Refused by name alone: its value may be a secret.
 */
const REFUSED_SETTING =
  /registr|auth|token|password|username|proxy|cert|^ca$|cafile|keyfile|npmscopes|unsafehttp|configdependencies|pnpmfile/i;
const PUBLIC_REGISTRY = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/?$/;

const PNPM_SETTINGS: ReadonlySet<string> = new Set([
  "allowBuilds",
  "autoInstallPeers",
  "catalog",
  "catalogs",
  "dangerouslyAllowAllBuilds",
  "dedupePeerDependents",
  "dedupePeers",
  "engineStrict",
  "excludeLinksFromLockfile",
  "hoist",
  "hoistPattern",
  "ignoredBuiltDependencies",
  "ignoredOptionalDependencies",
  "neverBuiltDependencies",
  "onlyBuiltDependencies",
  "overrides",
  "packageExtensions",
  "patchedDependencies",
  "peerDependencyRules",
  "publicHoistPattern",
  "resolvePeersFromWorkspaceRoot",
  "shamefullyHoist",
  "strictDepBuilds",
  "strictPeerDependencies",
  "supportedArchitectures",
]);

const YARN_SETTINGS: ReadonlySet<string> = new Set([
  "approvedGitRepositories",
  "catalog",
  "catalogs",
  "compressionLevel",
  "enableScripts",
  "nmHoistingLimits",
  "packageExtensions",
  "supportedArchitectures",
]);

/** The `.npmrc` keys pnpm 10 and earlier lay packages out by. */
export const PNPM_NPMRC_KEYS: ReadonlySet<string> = new Set([
  "auto-install-peers",
  "dedupe-peer-dependents",
  "engine-strict",
  "hoist",
  "node-linker",
  "shamefully-hoist",
  "strict-peer-dependencies",
]);

type Settings =
  | Readonly<{
      ok: true;
      kept: Record<string, unknown>;
      ignored: readonly string[];
    }>
  | Readonly<{ ok: false; message: string }>;

function readSettings(
  path: string,
  content: string | undefined,
  used: ReadonlySet<string>,
): Settings {
  if (content === undefined) return { ok: true, kept: {}, ignored: [] };
  let parsed: unknown;
  try {
    parsed = loadYaml(content, { schema: JSON_SCHEMA });
  } catch {
    return { ok: false, message: `${path} is not YAML Morph can read.` };
  }
  if (parsed === undefined || parsed === null) {
    return { ok: true, kept: {}, ignored: [] };
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: `${path} is not a map of settings.` };
  }
  const kept: Record<string, unknown> = {};
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    const shown = key.replace(/[^A-Za-z0-9@._/-]/g, "?").slice(0, 80);
    if (used.has(key)) kept[key] = value;
    else if (
      REFUSED_SETTING.test(key) &&
      !(typeof value === "string" && PUBLIC_REGISTRY.test(value))
    ) {
      return {
        ok: false,
        message: `${path} sets "${shown}", which names a registry, a credential, a certificate, a proxy or code to run. Morph installs from the public registry and pinned public GitHub commits only: remove the key.`,
      };
    } else ignored.push(shown);
  }
  return { ok: true, kept, ignored: ignored.sort() };
}

/** A path the install's directory can be given a file at. */
const PATCH_FILE =
  /^(?:(?!\.\.?\/)[A-Za-z0-9@._+-]+\/)*[A-Za-z0-9@_+-][A-Za-z0-9@._+-]*\.patch$/;

const isEmpty = (value: Readonly<Record<string, unknown>>) =>
  Object.keys(value).length === 0;

/** What of the project's settings its install is given. */
function managerSettings(
  name: ThemeLockfileManager,
  version: string,
  files: ReadonlyMap<string, string>,
):
  | Readonly<{
      ok: true;
      files: ThemePackageManager["files"];
      settings: readonly string[];
      ignored: readonly string[];
    }>
  | Readonly<{ ok: false; message: string }> {
  // A patch is part of what the lockfile installs, by its digest.
  const patches = [...files]
    .filter(([path]) => PATCH_FILE.test(path))
    .map(([path, content]) => ({ path, content }));
  if (name === "bun") {
    return {
      ok: true,
      files: patches,
      settings: [],
      ignored: files.has("bunfig.toml") ? ["bunfig.toml"] : [],
    };
  }
  if (name === "yarn") {
    // Yarn 1 reads `.yarnrc`, which only says where packages come from.
    if (version.startsWith("1.")) {
      return {
        ok: true,
        files: [],
        settings: [],
        ignored: files.has(".yarnrc") ? [".yarnrc"] : [],
      };
    }
    const read = readSettings(
      ".yarnrc.yml",
      files.get(".yarnrc.yml"),
      YARN_SETTINGS,
    );
    if (!read.ok) return read;
    return {
      ok: true,
      // JSON is YAML. Installed under node_modules whatever the project
      // says: Plug'n'Play answers imports by a file Yarn writes for one
      // machine, which neither Vite's nor Wrangler's build reads.
      files: [
        ...patches,
        {
          path: ".yarnrc.yml",
          content: `${JSON.stringify({ ...read.kept, nodeLinker: "node-modules" })}\n`,
        },
      ],
      settings: [],
      ignored: read.ignored.filter((key) => key !== "nodeLinker"),
    };
  }

  const read = readSettings(
    "pnpm-workspace.yaml",
    files.get("pnpm-workspace.yaml"),
    new Set([...PNPM_SETTINGS, "packages", "nodeLinker"]),
  );
  if (!read.ok) return read;
  const { packages, nodeLinker, ...kept } = read.kept;
  if (
    packages !== undefined &&
    !(Array.isArray(packages) && packages.every((path) => path === "."))
  ) {
    return {
      ok: false,
      message:
        "pnpm-workspace.yaml names workspace packages, which Morph does not install yet. A Theme is one package.",
    };
  }
  const major = Number(version.split(".")[0]);
  const settings = new Map<string, string>();
  let linker = typeof nodeLinker === "string" ? nodeLinker : "";
  if (major < 11) {
    for (const line of (files.get(".npmrc") ?? "").split(/\r?\n/)) {
      const match = /^\s*([a-z-]+)\s*=\s*"?([a-z]+)"?\s*$/.exec(line);
      if (!match) continue;
      const [, key, value] = match;
      if (key === "node-linker") linker ||= value!;
      else if (PNPM_NPMRC_KEYS.has(key!) && /^(?:true|false)$/.test(value!)) {
        settings.set(key!, value!);
      }
    }
  }
  // `pnp` has no node_modules for a build to read; see Yarn, above.
  if (linker === "hoisted") settings.set("node-linker", "hoisted");
  return {
    ok: true,
    files: [
      ...patches,
      ...(isEmpty(kept)
        ? []
        : [
            {
              path: "pnpm-workspace.yaml",
              // pnpm 9 reads the file only with its packages named.
              content: `${JSON.stringify({ packages: ["."], ...kept })}\n`,
            },
          ]),
    ],
    settings: [...settings].map(([key, value]) => `${key}=${value}`).sort(),
    ignored: read.ignored,
  };
}

/**
 * The manager a Theme's files ask for. Asked where `package.json` is read
 * and is a manifest; a project with none of these lockfiles is npm's.
 */
export function chooseThemePackageManager(
  files: ReadonlyMap<string, string>,
  manifest: Readonly<Record<string, unknown>>,
): ThemePackageManagerChoice {
  const present = MANAGERS.filter((name) =>
    files.has(THEME_LOCKFILE_PATHS[name]),
  );
  const declared = declaredManager(manifest);
  const named = present.find((name) => name === declared?.name);
  if (files.has("package-lock.json") && !named) return { kind: "npm" };
  if (present.length === 0) {
    return files.has("bun.lockb")
      ? refused(
          "THEME_DEPS_LOCKFILE_UNSUPPORTED",
          `The Theme has bun.lockb, Bun's binary lockfile. Write the text one, which Bun has used since 1.2, and save it with package.json: \`${"bun"} install --save-text-lockfile --frozen-lockfile --lockfile-only\`.`,
        )
      : { kind: "npm" };
  }
  const name = named ?? (present.length === 1 ? present[0]! : null);
  if (!name) {
    return refused(
      "THEME_DEPS_LOCKFILE_UNSUPPORTED",
      `The Theme has ${present.map((other) => THEME_LOCKFILE_PATHS[other]).join(" and ")}. Keep the one of the package manager you use, or name it in package.json: "packageManager": "${present[0]}@<version>".`,
    );
  }
  const lockfilePath = THEME_LOCKFILE_PATHS[name];
  const lockfile = files.get(lockfilePath)!;
  const read = readThemeLockfile(name, lockfile);
  if (!read.ok) {
    return read.reason === "workspaces"
      ? refused(
          "THEME_DEPS_MANIFEST_INVALID",
          `${lockfilePath} installs workspace packages (${read.detail}), which Morph does not install yet. A Theme is one package.`,
        )
      : read.reason === "local"
        ? refused(
            "THEME_DEPS_SOURCE_NOT_ALLOWED",
            `${lockfilePath} installs "${read.detail}" from a local directory, which a container cannot install. Depend on a published version or a pinned GitHub commit.`,
          )
        : refused(
            "THEME_DEPS_LOCKFILE_UNSUPPORTED",
            `${lockfilePath} is not a lockfile Morph can read (${read.detail}). Write it again: ${relockCommand[name]}.`,
          );
  }
  const legacyPnpm = name === "pnpm" && read.format === "6.0";
  const version =
    declared?.name === name
      ? declared.version
      : legacyPnpm
        ? "8.15.9"
        : defaultVersion(name, read.format);
  if (read.managerVersion && version !== read.managerVersion) {
    return refused(
      "THEME_DEPS_LOCKFILE_UNSUPPORTED",
      `The pnpm lockfile names pnpm ${read.managerVersion}. Set packageManager to the same version and regenerate the lockfile.`,
    );
  }
  if (
    !version ||
    (legacyPnpm
      ? version !== "8.15.9"
      : Number(version.split(".")[0]) < OLDEST_MAJOR[name])
  ) {
    return refused(
      "THEME_DEPS_LOCKFILE_UNSUPPORTED",
      `${lockfilePath} (format ${read.format || "unknown"}) is of a ${name} older than Morph installs with. Write it again with a current ${name}: ${relockCommand[name]}.`,
    );
  }
  const settings = managerSettings(name, version, files);
  if (!settings.ok) {
    return refused("THEME_DEPS_MANIFEST_INVALID", settings.message);
  }
  return {
    kind: "manager",
    lockfile,
    packages: read.packages,
    ignored: settings.ignored,
    manager: {
      name,
      version,
      lockfilePath,
      files: settings.files,
      settings: settings.settings,
    },
  };
}
