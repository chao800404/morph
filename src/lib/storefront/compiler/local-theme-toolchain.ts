import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ThemeFrameworkId } from "../theme-framework/theme-framework.types";
import {
  themeToolchainForFramework,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";

/**
 * A framework, for its baseline toolchain, or one registered toolchain: the
 * one a build records or a Theme's files choose (theme-toolchain-selection.ts).
 */
export type LocalThemeToolchainRef =
  | ThemeFrameworkId
  | Pick<ThemeToolchain, "framework" | "root">;

const refToolchain = (ref: LocalThemeToolchainRef) =>
  typeof ref === "string" ? themeToolchainForFramework(ref) : ref;

/**
 * A framework's toolchain in this checkout, for the code that runs a Theme on
 * this machine (the local build runner, the local Live Preview, their tests).
 *
 * Every framework's toolchain is installed from the Sandbox image's own
 * lockfile into `sandbox/toolchains/<name>` (`pnpm toolchain:start`,
 * `pnpm toolchain:astro`), so a local run uses the packages a container uses.
 * The Morph app's own `node_modules` is never a Theme's toolchain: the app and
 * the Themes it builds are on separate versions of Vite and TanStack Start.
 */

/** The `pnpm toolchain:<name>` script that installs a framework's toolchain. */
export function localThemeToolchainScript(framework: ThemeFrameworkId): string {
  return `pnpm toolchain:${framework === "tanstack-start" ? "start" : framework}`;
}

/** `<checkout>/sandbox/toolchains/<the registry's directory name>`. */
export function localThemeToolchainRoot(
  framework: LocalThemeToolchainRef,
  checkoutRoot: string = process.cwd(),
): string {
  return path.join(
    checkoutRoot,
    "sandbox",
    "toolchains",
    path.basename(refToolchain(framework).root),
  );
}

/** That toolchain's `node_modules`. */
export function localThemeToolchainModules(
  framework: LocalThemeToolchainRef,
  checkoutRoot: string = process.cwd(),
): string {
  return path.join(localThemeToolchainRoot(framework, checkoutRoot), "node_modules");
}

/**
 * Where a local Start dev server keeps Vite's cache: inside its own
 * workspace. Vite's default is `<root>/node_modules/.vite`, and a workspace's
 * `node_modules` is a link to the one toolchain every local preview shares:
 * left there, two previews write the same optimized chunks, and one replaces
 * what the other is serving (and the cache lands in the toolchain's install).
 *
 * It is under `.morph/vite-cache`, which is Morph's in every workspace
 * (theme-workspace-path.ts): a Theme's own file there is never laid out or
 * synced, and stale-file cleanup leaves that subtree alone. A root `.vite`
 * is a Theme path (an authored file there would stop Vite making its
 * cache), so the cache is not kept there.
 *
 * The directory keeps the default's `node_modules/.vite` tail on purpose.
 * The generated config's dependency enforcer and the worker guard tell
 * Vite's own optimized packages from Theme code by that path, and a Theme
 * file can never be under a `node_modules` (theme-workspace-path.ts), so
 * what those rules trust stays exactly what Vite wrote.
 * local-vite-preview-child.mjs builds the same path; a test holds them equal.
 */
export const LOCAL_PREVIEW_VITE_CACHE_SEGMENTS: readonly string[] = [
  ".morph",
  "vite-cache",
  "node_modules",
  ".vite",
];

export function localPreviewViteCacheDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, ...LOCAL_PREVIEW_VITE_CACHE_SEGMENTS);
}

/**
 * Why a framework's toolchain cannot be used here, or null. Asked before
 * anything is laid out, so a missing install is one sentence naming its
 * remedy and never a resolution error several layers down.
 */
export function localThemeToolchainProblem(
  ref: LocalThemeToolchainRef,
  checkoutRoot: string = process.cwd(),
): string | null {
  const framework = refToolchain(ref).framework;
  const modules = localThemeToolchainModules(ref, checkoutRoot);
  const probe = framework === "astro" ? "astro" : "vite";
  return existsSync(path.join(modules, probe, "package.json"))
    ? null
    : `No "${framework}" toolchain is installed at "${modules}". Install it with ${localThemeToolchainScript(framework)}.`;
}

function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  const rest = parts.slice(length).join("/");
  return {
    name: parts.slice(0, length).join("/"),
    subpath: rest ? `./${rest}` : ".",
  };
}

/** The file an `exports` target names for an ESM import, or null. */
function importTarget(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) {
    for (const entry of target) {
      const found = importTarget(entry);
      if (found) return found;
    }
    return null;
  }
  if (!target || typeof target !== "object") return null;
  const conditions = target as Record<string, unknown>;
  for (const condition of ["import", "node", "default"]) {
    if (condition in conditions) {
      const found = importTarget(conditions[condition]);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The file a package of a toolchain exports for an ESM import of `specifier`.
 *
 * Read from the package's own `exports` (or `module` / `main`), in the given
 * `node_modules` and nowhere else: Node's resolver would start from the
 * importing file, which is Morph's, and find the Morph app's copy.
 */
export function resolveToolchainModule(
  modules: string,
  specifier: string,
): string {
  const { name, subpath } = splitSpecifier(specifier);
  const packageRoot = path.join(modules, ...name.split("/"));
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    throw new Error(
      `LOCAL_TOOLCHAIN_MISSING: "${name}" is not installed in "${modules}".`,
    );
  }
  const exported = manifest.exports;
  let target: string | null = null;
  if (typeof exported === "string" || Array.isArray(exported)) {
    target = subpath === "." ? importTarget(exported) : null;
  } else if (exported && typeof exported === "object") {
    const map = exported as Record<string, unknown>;
    const keyed = Object.keys(map).some((key) => key.startsWith("."));
    target = keyed
      ? importTarget(map[subpath])
      : subpath === "."
        ? importTarget(map)
        : null;
  } else if (subpath === ".") {
    target =
      (typeof manifest.module === "string" && manifest.module) ||
      (typeof manifest.main === "string" && manifest.main) ||
      "index.js";
  } else {
    target = subpath;
  }
  if (!target) {
    throw new Error(
      `LOCAL_TOOLCHAIN_UNRESOLVED: "${specifier}" is not an import "${name}" in "${modules}" exports.`,
    );
  }
  return path.join(packageRoot, target);
}

/** Imports a module of a toolchain; see `resolveToolchainModule`. */
export async function importToolchainModule<T>(
  modules: string,
  specifier: string,
): Promise<T> {
  const url = pathToFileURL(resolveToolchainModule(modules, specifier)).href;
  return (await import(/* @vite-ignore */ url)) as T;
}

/**
 * The packages Morph's own TanStack Start build and preview code calls, from
 * the Start toolchain. Typed by the declarations the Morph app is compiled
 * with; the values are the toolchain's.
 */
export type LocalStartToolchain = Readonly<{
  modules: string;
  vite: typeof import("vite");
  cloudflare: (typeof import("@cloudflare/vite-plugin"))["cloudflare"];
  tailwindcss: (typeof import("@tailwindcss/vite"))["default"];
  tanstackStart: (typeof import("@tanstack/react-start/plugin/vite"))["tanstackStart"];
  viteReact: (typeof import("@vitejs/plugin-react"))["default"];
}>;

const loadedStartToolchains = new Map<string, Promise<LocalStartToolchain>>();

/** Loads the Start toolchain's Vite and plugins, once per directory. */
export function loadLocalStartToolchain(
  checkoutRoot: string = process.cwd(),
): Promise<LocalStartToolchain> {
  const modules = localThemeToolchainModules("tanstack-start", checkoutRoot);
  let loaded = loadedStartToolchains.get(modules);
  if (!loaded) {
    loaded = (async () => {
      const problem = localThemeToolchainProblem("tanstack-start", checkoutRoot);
      if (problem) throw new Error(`LOCAL_TOOLCHAIN_MISSING: ${problem}`);
      const [vite, cloudflare, tailwind, start, react] = await Promise.all([
        importToolchainModule<typeof import("vite")>(modules, "vite"),
        importToolchainModule<typeof import("@cloudflare/vite-plugin")>(
          modules,
          "@cloudflare/vite-plugin",
        ),
        importToolchainModule<typeof import("@tailwindcss/vite")>(
          modules,
          "@tailwindcss/vite",
        ),
        importToolchainModule<
          typeof import("@tanstack/react-start/plugin/vite")
        >(modules, "@tanstack/react-start/plugin/vite"),
        importToolchainModule<typeof import("@vitejs/plugin-react")>(
          modules,
          "@vitejs/plugin-react",
        ),
      ]);
      return {
        modules,
        vite,
        cloudflare: cloudflare.cloudflare,
        tailwindcss: tailwind.default,
        tanstackStart: start.tanstackStart,
        viteReact: react.default,
      };
    })();
    loadedStartToolchains.set(modules, loaded);
    loaded.catch(() => loadedStartToolchains.delete(modules));
  }
  return loaded;
}
