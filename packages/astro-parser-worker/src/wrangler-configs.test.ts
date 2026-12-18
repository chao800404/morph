// @vitest-environment node
/**
 * One parser Worker per compiler-rs version, and nothing else differs between
 * them: each version has an exactly pinned aliased binding package, an entry
 * that imports that package and no other, and a Wrangler config that names
 * the entry and the Worker. Every config keeps the same settings, and none of
 * them can be reached except through a service binding.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";

import {
  astroParserBindingName,
  astroParserWorkerName,
  isAstroParserCompilerVersion,
} from "./contract";
import {
  astroCompilerBindingPackage,
  astroParserConfigPath,
  astroParserEntryPath,
  astroParserVersions,
  PACKAGE_DIR,
} from "./testing/local-binding";

const manifest = JSON.parse(
  readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"),
) as { dependencies: Record<string, string> };

const rawConfig = (version: string) =>
  experimental_readRawConfig({ config: astroParserConfigPath(version) })
    .rawConfig as Record<string, unknown>;

const VERSIONS = astroParserVersions();

describe("the parser Workers", () => {
  it("are named by exact version", () => {
    expect(VERSIONS.length).toBeGreaterThan(0);
    for (const version of VERSIONS) {
      expect(isAstroParserCompilerVersion(version)).toBe(true);
    }
    expect(astroParserWorkerName("0.6.0")).toBe("morph-astro-parser-0-6-0");
    expect(astroParserBindingName("0.5.1")).toBe("ASTRO_PARSER_0_5_1");
    expect(() => astroParserWorkerName("0.6")).toThrow(
      /ASTRO_PARSER_VERSION_INVALID/,
    );
    expect(() => astroParserBindingName("^0.6.0")).toThrow(
      /ASTRO_PARSER_VERSION_INVALID/,
    );
  });

  it("have no unversioned config left to deploy by mistake", () => {
    const configs = readdirSync(PACKAGE_DIR).filter((name) =>
      /^wrangler\..*json/.test(name),
    );
    expect(configs.sort()).toEqual(
      VERSIONS.map((version) => `wrangler.compiler-${version}.jsonc`).sort(),
    );
  });

  it("install exactly one aliased binding package per version, and only those", () => {
    const bindings = Object.entries(manifest.dependencies).filter(([name]) =>
      name.startsWith("@astrojs/compiler-binding-"),
    );
    expect(Object.fromEntries(bindings)).toEqual(
      Object.fromEntries(
        VERSIONS.map((version) => [
          astroCompilerBindingPackage(version),
          `npm:@astrojs/compiler-binding-wasm32-wasi@${version}`,
        ]),
      ),
    );
  });

  it.each(VERSIONS)("%s: its entry imports its own binding package and no other", (version) => {
    const entry = readFileSync(astroParserEntryPath(version), "utf8");
    const imported = [...entry.matchAll(/from "(@astrojs\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(imported.sort()).toEqual(
      [
        `${astroCompilerBindingPackage(version)}/astro.wasm32-wasi.wasm`,
        `${astroCompilerBindingPackage(version)}/package.json`,
      ].sort(),
    );
  });

  it.each(VERSIONS)("%s: its config names its Worker and entry, and is reachable only through a binding", (version) => {
    const config = rawConfig(version);
    expect(config.name).toBe(astroParserWorkerName(version));
    expect(join(PACKAGE_DIR, String(config.main))).toBe(
      astroParserEntryPath(version),
    );
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    for (const key of [
      "routes",
      "route",
      "d1_databases",
      "r2_buckets",
      "kv_namespaces",
      "queues",
      "services",
      "vars",
      "env",
    ]) {
      expect(config[key], key).toBeUndefined();
    }
  });

  it("keep every other setting identical across versions", () => {
    const shared = (version: string) => {
      const { name: _name, main: _main, ...rest } = rawConfig(version);
      return rest;
    };
    const first = shared(VERSIONS[0]!);
    for (const version of VERSIONS.slice(1)) {
      expect(shared(version), version).toEqual(first);
    }
    expect(first).toMatchObject({
      compatibility_flags: ["nodejs_compat"],
      rules: [{ type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: false }],
      observability: {
        enabled: true,
        head_sampling_rate: 1,
        logs: { enabled: true, invocation_logs: true },
      },
    });
  });
});
