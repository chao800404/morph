// @vitest-environment node
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";

import {
  astroParserBindingName,
  astroParserWorkerName,
} from "@morph/astro-parser-worker/contract";
import { astroParserVersions } from "@morph/astro-parser-worker/testing";

import {
  themeToolchainsForFramework,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import {
  astroToolchainCompiler,
  registeredAstroCompilerVersions,
} from "./astro-compiler-version";

type LockEntry = { version?: string; dependencies?: Record<string, string> };

/** The repository copy of a registered toolchain (sandbox/toolchains/<dir>). */
function lockOf(toolchain: ThemeToolchain) {
  return JSON.parse(
    readFileSync(
      `sandbox/toolchains/${basename(toolchain.root)}/package-lock.json`,
      "utf8",
    ),
  ) as { packages: Record<string, LockEntry> };
}

/** `^x.y.z` as npm reads it, for the 0.x and 1+ cases this needs. */
function satisfiesCaret(version: string, range: string): boolean {
  const match = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const parsed = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || !parsed) return false;
  const [, rMajor, rMinor, rPatch] = match.map(Number);
  const [, major, minor, patch] = parsed.map(Number);
  if (rMajor > 0) {
    return (
      major === rMajor &&
      (minor > rMinor || (minor === rMinor && patch >= rPatch))
    );
  }
  if (rMinor > 0) return major === 0 && minor === rMinor && patch >= rPatch;
  return major === 0 && minor === 0 && patch === rPatch;
}

const ASTRO_TOOLCHAINS = themeToolchainsForFramework("astro");
const BY_DIR = ASTRO_TOOLCHAINS.map(
  (toolchain) => [basename(toolchain.root), toolchain] as const,
);

const compilerOf = (toolchain: ThemeToolchain) => {
  const compiler = astroToolchainCompiler(toolchain);
  if (!compiler.ok) throw new Error(compiler.detail);
  return compiler.version;
};

describe("the compiler-rs Morph reads an Astro Theme with", () => {
  it("is known for every registered Astro toolchain, one version each", () => {
    expect(
      Object.fromEntries(
        BY_DIR.map(([dir, toolchain]) => [dir, compilerOf(toolchain)]),
      ),
    ).toEqual({ "astro-7.4": "0.5.1", "astro-7.5": "0.6.0" });
    expect(registeredAstroCompilerVersions()).toEqual(["0.5.1", "0.6.0"]);
  });

  it.each(BY_DIR)(
    "%s: is the version its lockfile installs, natively too",
    (_, toolchain) => {
      const lock = lockOf(toolchain);
      const version = compilerOf(toolchain);
      expect(lock.packages["node_modules/@astrojs/compiler-rs"]?.version).toBe(
        version,
      );
      // The binding the Sandbox platform loads.
      expect(
        lock.packages["node_modules/@astrojs/compiler-binding-linux-x64-gnu"]
          ?.version,
      ).toBe(version);
    },
  );

  it.each(BY_DIR)(
    "%s: is a version that toolchain's astro itself accepts",
    (_, toolchain) => {
      const required =
        lockOf(toolchain).packages["node_modules/astro"]?.dependencies?.[
          "@astrojs/compiler-rs"
        ];
      expect(required).toBeDefined();
      expect(satisfiesCaret(compilerOf(toolchain), required!)).toBe(true);
    },
  );

  it("would notice a version astro does not accept", () => {
    expect(satisfiesCaret("0.6.0", "^0.5.0")).toBe(false);
    expect(satisfiesCaret("0.4.9", "^0.5.0")).toBe(false);
    expect(satisfiesCaret("0.5.9", "^0.5.0")).toBe(true);
  });

  it("has exactly one parser Worker per version, and none for a version no toolchain uses", () => {
    expect(astroParserVersions()).toEqual([
      ...registeredAstroCompilerVersions(),
    ]);
  });

  it("is bound in the local E2E environment to its own Worker, and not at the top level", () => {
    const { rawConfig } = experimental_readRawConfig({
      config: "wrangler.jsonc",
    });
    const config = rawConfig as {
      services?: unknown;
      env?: Record<
        string,
        { services?: { binding: string; service: string }[] }
      >;
    };
    // The top level is what production deploys; pointing it at a parser is
    // a separate approval (wrangler.jsonc, env.local_preview_e2e).
    expect(config.services).toBeUndefined();
    const services = config.env?.local_preview_e2e?.services ?? [];
    expect(
      services.filter((service) => service.binding.startsWith("ASTRO_PARSER")),
    ).toEqual(
      registeredAstroCompilerVersions().map((version) => ({
        binding: astroParserBindingName(version),
        service: astroParserWorkerName(version),
      })),
    );
  });

  it("is refused for a toolchain that is not Astro or names no exact compiler", () => {
    const astro = ASTRO_TOOLCHAINS[0]!;
    expect(
      astroToolchainCompiler({ ...astro, framework: "tanstack-start" }),
    ).toMatchObject({
      ok: false,
      detail: expect.stringContaining("not an Astro one"),
    });
    expect(
      astroToolchainCompiler({
        ...astro,
        directDependencies: {
          ...astro.directDependencies,
          "@astrojs/compiler-rs": "^0.6.0",
        },
      }),
    ).toMatchObject({
      ok: false,
      detail: expect.stringContaining("names no exact"),
    });
    const { "@astrojs/compiler-rs": _dropped, ...without } =
      astro.directDependencies;
    expect(
      astroToolchainCompiler({ ...astro, directDependencies: without }),
    ).toMatchObject({ ok: false });
  });
});
