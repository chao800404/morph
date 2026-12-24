// Match Start's conventional entry resolver order. Keep the import-protection
// server roots in sync so every executable entry is checked before Vite runs.
export const THEME_START_SERVER_ENTRY_PATHS = [
  "src/server.ts",
  "src/server.js",
  "src/server.mts",
  "src/server.mjs",
  "src/server.tsx",
  "src/server.jsx",
] as const;

export function resolveThemeStartServerEntry(
  files: readonly { path: string }[],
): string {
  const paths = new Set(files.map((file) => file.path.replace(/\\/g, "/")));
  const entry = THEME_START_SERVER_ENTRY_PATHS.find((path) => paths.has(path));
  return entry ? `./${entry}` : "@tanstack/react-start/server-entry";
}

export const THEME_START_TOOLCHAIN = {
  react: "19.2.1",
  reactDom: "19.2.1",
  reactRouter: "1.170.46",
  reactStart: "1.170.0",
  routerPlugin: "1.170.0",
  vite: "8.3.8",
  viteReact: "5.2.0",
  tailwind: "4.3.5",
  tailwindVite: "4.3.5",
  cloudflareVite: "1.62.4",
} as const;

export const THEME_START_RUNTIME_DEPENDENCIES: Readonly<
  Record<string, string>
> = {
  react: THEME_START_TOOLCHAIN.react,
  "react-dom": THEME_START_TOOLCHAIN.reactDom,
  "@tanstack/react-router": THEME_START_TOOLCHAIN.reactRouter,
  "@tanstack/react-start": THEME_START_TOOLCHAIN.reactStart,
};

export const THEME_START_BUILD_DEPENDENCIES: Readonly<Record<string, string>> =
  {
    "@tanstack/router-plugin": THEME_START_TOOLCHAIN.routerPlugin,
    "@cloudflare/vite-plugin": THEME_START_TOOLCHAIN.cloudflareVite,
    "@vitejs/plugin-react": THEME_START_TOOLCHAIN.viteReact,
    "@tailwindcss/vite": THEME_START_TOOLCHAIN.tailwindVite,
    tailwindcss: THEME_START_TOOLCHAIN.tailwind,
    vite: THEME_START_TOOLCHAIN.vite,
  };

/**
 * Every other value a Starter `package.json` has carried for a dependency
 * Morph pins, so the Starter upgrade can tell a pin Morph wrote from one an
 * author chose. Only these, and a missing entry, are corrected; any other
 * value is the author's and stays, and the build reports it
 * (`validateThemeStartPackageContract`).
 *
 * From the history of the Starter template: before 2026-08-25 it declared
 * `react` and `react-dom` as `^19.0.0` and no build dependencies; since then
 * it spreads the constants above, whose `vite` was `7.2.7` until 2026-09-05
 * and whose `@cloudflare/vite-plugin` was `1.50.0` until 2026-10-03. The
 * 2026-12-02 move to react-start 1.168.61 (Starter 33) replaced the router,
 * Start and router plugin pins together. The 2026-12-10 move to react-start
 * 1.170.0 on Vite 8 (Starter 34) replaced those three again, and `vite`
 * 7.3.5, `tailwindcss` and `@tailwindcss/vite` 4.1.17 with them. `vite` was
 * 8.3.3 until 2026-12-25. Add the old value here whenever a pin above changes.
 */
export const PREVIOUS_THEME_START_DEPENDENCY_VERSIONS: Readonly<
  Record<string, readonly string[]>
> = {
  react: ["^19.0.0"],
  "react-dom": ["^19.0.0"],
  "@tanstack/react-router": ["1.170.18", "1.170.42"],
  "@tanstack/react-start": ["1.168.32", "1.168.61"],
  "@tanstack/router-plugin": ["1.168.23", "1.168.43"],
  vite: ["7.2.7", "7.3.5", "8.3.3"],
  tailwindcss: ["4.1.17"],
  "@tailwindcss/vite": ["4.1.17"],
  "@cloudflare/vite-plugin": ["1.50.0"],
};

/**
 * Versions a `package.json` may still say, though the toolchain installs a
 * later patch of the same line: a security fix is the platform's to bring,
 * and asks nothing of a Theme. Only for a patch whose release notes hold
 * nothing a Theme's source or build output could tell; every other move goes
 * through the Starter upgrade.
 *
 * `vite` 8.3.8 for 8.3.3: GHSA-p4f5-76q4-ffq7, code run by a request to a
 * development server other machines reach, which a Live Preview's is.
 */
const PATCHED_THEME_START_DEPENDENCY_VERSIONS: Readonly<
  Record<string, readonly string[]>
> = {
  vite: ["8.3.3"],
};

/** The Vite versions a Start build may run: the toolchain's, and those above. */
export const SUPPORTED_THEME_START_VITE_VERSIONS: readonly string[] = [
  THEME_START_TOOLCHAIN.vite,
  ...PATCHED_THEME_START_DEPENDENCY_VERSIONS.vite!,
];

const isSupportedVersion = (
  name: string,
  declared: unknown,
  expected: string,
): boolean =>
  declared === expected ||
  (typeof declared === "string" &&
    (PATCHED_THEME_START_DEPENDENCY_VERSIONS[name] ?? []).includes(declared));

// Core updates this file through the derived-file fence on each source
// sync. The .morph/ and .wrangler/ directories never accept sync writes.
export const ASTRO_HIDE_PREVIEW_PLAN_PATH = ".morph-astro-hide-guards.json";

const PLATFORM_OWNED_THEME_BUILD_PATHS = new Set([
  "__entry.tsx",
  // The Start Live Preview's Worker entry and page module; see
  // theme-preview-start-runtime.ts, whose constants name the same paths.
  "__morph_preview_worker.ts",
  "__morph_preview_client.ts",
  // Its route-evidence server function; see theme-preview-route-evidence.ts.
  "__morph_preview_route_evidence.ts",
  // An Astro Live Preview's Hide plan (D3): Core's alone, so a Theme save or
  // sync can never put its own guards there. See astro-hide-guard.ts, whose
  // ASTRO_HIDE_PREVIEW_PLAN_PATH names the same path.
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  "src/routeTree.gen.ts",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "wrangler.json",
  "wrangler.jsonc",
]);

/**
 * Whether a Morph-built workspace holds the platform's own version of this
 * path (or the build generates it). The Theme's copy, if it has one, never
 * reaches that workspace. Authoring is a separate question: see
 * `isThemeSourceOnlyPath`.
 */
export function isPlatformOwnedThemeBuildPath(path: string): boolean {
  return PLATFORM_OWNED_THEME_BUILD_PATHS.has(path.replace(/\\/g, "/"));
}

/**
 * A native TanStack Start project's own build configuration. An imported
 * project keeps these unchanged (docs/start-native-import-plan.md); Morph's
 * builds do not use them yet.
 */
const THEME_START_CONFIG_PATHS = new Set([
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "wrangler.json",
  "wrangler.jsonc",
]);

export function isThemeStartConfigPath(path: string): boolean {
  return THEME_START_CONFIG_PATHS.has(path.replace(/\\/g, "/"));
}

/**
 * Saved files that decide how a Live Preview is served rather than what it
 * shows: a Theme's own build configuration (`isThemeStartConfigPath`), and
 * `wrangler.toml`, which a Theme with its own configuration is refused for.
 * A preview sync never writes them (preview-file-sync.ts skips the first;
 * the second is refused by the start). Saving one restarts the preview
 * through a new start instead (adding, renaming and removing a file already
 * do), which reads the saved source at its source generation and is fenced
 * like every start (`planFencedStart`, `applyFencedRequest`): it lays out a
 * workspace no older than the save, or is refused. Root level only, as a
 * build reads them. Pure, so the editor can ask it too.
 */
export function isThemePreviewRestartPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return isThemeStartConfigPath(normalized) || normalized === "wrangler.toml";
}

/**
 * Kept in Theme source, but never written into a Morph-built workspace: the
 * project's own build configuration, and the route tree Start regenerates
 * (official projects commit it). An author may create, import and save
 * these; the workspace keeps using the platform's version.
 */
export function isThemeSourceOnlyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return (
    isThemeStartConfigPath(normalized) || normalized === "src/routeTree.gen.ts"
  );
}

/** Platform files an author cannot create, rename to, or import. */
export function isThemeAuthoringRefusedPath(path: string): boolean {
  return isPlatformOwnedThemeBuildPath(path) && !isThemeSourceOnlyPath(path);
}

type ThemeStartContractFile = {
  path: string;
  content: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the authored package contract for a TanStack Start Theme without
 * installing or executing customer dependencies. The isolated build runner
 * still owns the executable toolchain; package.json is the portable Theme
 * declaration shown to customers and AI authoring.
 */
/**
 * Whether a `package.json` still carries a toolchain version an earlier
 * Starter wrote (`PREVIOUS_THEME_START_DEPENDENCY_VERSIONS`): the Theme has
 * not taken the Starter upgrade that moves those pins, which is what brings
 * it back to a buildable state. An author's own version is not one of those.
 */
export function hasEarlierStarterPins(
  files: readonly ThemeStartContractFile[],
): boolean {
  const packageFile = files.find(
    (file) => file.path.replace(/\\/g, "/") === "package.json",
  );
  if (!packageFile) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageFile.content);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  const stale = (
    declared: unknown,
    expected: Readonly<Record<string, string>>,
  ) =>
    isRecord(declared) &&
    Object.entries(expected).some(([name, version]) => {
      const current = declared[name];
      return (
        !isSupportedVersion(name, current, version) &&
        typeof current === "string" &&
        (PREVIOUS_THEME_START_DEPENDENCY_VERSIONS[name] ?? []).includes(current)
      );
    });
  return (
    stale(parsed.dependencies, THEME_START_RUNTIME_DEPENDENCIES) ||
    stale(parsed.devDependencies, THEME_START_BUILD_DEPENDENCIES)
  );
}

export function validateThemeStartPackageContract(
  files: readonly ThemeStartContractFile[],
): string[] {
  const packageFile = files.find(
    (file) => file.path.replace(/\\/g, "/") === "package.json",
  );
  if (!packageFile) {
    return ["TanStack Start Theme requires package.json."];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(packageFile.content);
  } catch {
    return ["TanStack Start Theme package.json must contain valid JSON."];
  }
  if (!isRecord(parsed)) {
    return ["TanStack Start Theme package.json must be a JSON object."];
  }

  const dependencies = isRecord(parsed.dependencies) ? parsed.dependencies : {};
  const devDependencies = isRecord(parsed.devDependencies)
    ? parsed.devDependencies
    : {};
  const diagnostics: string[] = [];

  for (const [name, expectedVersion] of Object.entries(
    THEME_START_RUNTIME_DEPENDENCIES,
  )) {
    if (!isSupportedVersion(name, dependencies[name], expectedVersion)) {
      diagnostics.push(
        `package.json dependencies.${name} must equal the supported version ${expectedVersion}.`,
      );
    }
  }
  for (const [name, expectedVersion] of Object.entries(
    THEME_START_BUILD_DEPENDENCIES,
  )) {
    if (!isSupportedVersion(name, devDependencies[name], expectedVersion)) {
      diagnostics.push(
        `package.json devDependencies.${name} must equal the supported version ${expectedVersion}.`,
      );
    }
  }

  return diagnostics;
}
