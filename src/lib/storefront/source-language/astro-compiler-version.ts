import {
  registeredThemeToolchains,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";

/**
 * Which `@astrojs/compiler-rs` Morph reads a Theme's `.astro` with: exactly
 * the one its Astro toolchain compiles with. There is no Morph-wide pin.
 *
 * The toolchain registry (theme-toolchains.generated.ts, generated from the
 * Sandbox image's manifests) is the only source: an Astro toolchain's
 * `directDependencies["@astrojs/compiler-rs"]`, the exact version its
 * lockfile installs. The Astro build loads that version through a native
 * binding (`@astrojs/compiler-binding-linux-x64-gnu` in the Sandbox image);
 * Morph's parser Worker for the same version (packages/astro-parser-worker,
 * one Worker per version) loads it through the official `wasm32-wasi`
 * binding. Positions Morph reads have to be the ones the build compiles, so
 * a Theme is never read with another version's parser
 * (astro-parser-client.ts). Tests hold every registered Astro toolchain's
 * lockfile, the parser package and Core's bindings to this.
 *
 * A Theme's own lockfile may install another patch of the same minor: the
 * dependency install certifies `@astrojs/compiler-rs` by minor
 * (theme-dependency-install.ts, ROADMAP 1.6). The parser stays on the
 * toolchain's exact version.
 */
export const ASTRO_COMPILER_PACKAGE = "@astrojs/compiler-rs";

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export type AstroToolchainCompiler =
  | Readonly<{ ok: true; version: string }>
  | Readonly<{ ok: false; detail: string }>;

/**
 * The exact compiler-rs version an Astro toolchain compiles with, or why
 * there is none (not an Astro toolchain, or one that names no exact
 * compiler-rs).
 */
export function astroToolchainCompiler(
  toolchain: Pick<ThemeToolchain, "framework" | "root" | "directDependencies">,
): AstroToolchainCompiler {
  if (toolchain.framework !== "astro") {
    return {
      ok: false,
      detail: `toolchain ${toolchain.root} is a ${toolchain.framework} toolchain, not an Astro one`,
    };
  }
  const version = toolchain.directDependencies[ASTRO_COMPILER_PACKAGE];
  if (typeof version !== "string" || !EXACT_VERSION.test(version)) {
    return {
      ok: false,
      detail: `the Astro toolchain ${toolchain.root} names no exact ${ASTRO_COMPILER_PACKAGE} version`,
    };
  }
  return { ok: true, version };
}

const byVersion = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  return pa[0]! - pb[0]! || pa[1]! - pb[1]! || pa[2]! - pb[2]!;
};

/**
 * Every compiler-rs version a registered Astro toolchain compiles with,
 * ascending and without repeats: the parser Workers a deployment that
 * builds Astro Themes needs, one binding each.
 */
export function registeredAstroCompilerVersions(): readonly string[] {
  const versions = new Set<string>();
  for (const toolchain of registeredThemeToolchains()) {
    if (toolchain.framework !== "astro") continue;
    const compiler = astroToolchainCompiler(toolchain);
    if (compiler.ok) versions.add(compiler.version);
  }
  return [...versions].sort(byVersion);
}
