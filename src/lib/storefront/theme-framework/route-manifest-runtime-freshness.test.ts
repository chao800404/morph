// @vitest-environment node
/**
 * The capture runtime a container runs is the tested TypeScript, bundled
 * (scripts/generate-route-manifest-runtime.mjs), never a second version
 * restated for the container. This holds the committed bundle to its source,
 * and Core's record of the managed generator version to what is installed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  astroRouteManifestWorkspaceFiles,
  managedAstroRouteGeneratorVersion,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  routeManifestWorkspaceFiles,
  ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
  ROUTE_MANIFEST_RUNTIME_PATH,
} from "./route-manifest-container";
import {
  ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
  ROUTE_MANIFEST_RUNTIME_SOURCE,
} from "./route-manifest-runtime.generated";
import {
  isSupportedRouteGenerator,
  ROUTE_MANIFEST_MAX_BYTES,
} from "./route-manifest";

describe("the route manifest's container runtime", () => {
  it("is what the generator script produces from the source", () => {
    expect(() =>
      execFileSync(
        process.execPath,
        ["scripts/generate-route-manifest-runtime.mjs", "--check"],
        { cwd: process.cwd(), stdio: "pipe" },
      ),
    ).not.toThrow();
  });

  it("imports nothing a Theme workspace does not have", () => {
    const imports = [
      ...ROUTE_MANIFEST_RUNTIME_SOURCE.matchAll(
        /^import\s[^;]*?from\s+"([^"]+)";/gm,
      ),
    ].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((name) => !name!.startsWith("node:"))).toEqual([]);
    // The validator and its schema library stay in Core.
    expect(ROUTE_MANIFEST_RUNTIME_SOURCE).not.toContain("strictObject");
  });

  it("is the runtime file every capture mode lays out", () => {
    for (const mode of ["build", "dev"] as const) {
      const runtime = routeManifestWorkspaceFiles(mode).find(
        (file) => file.path === ROUTE_MANIFEST_RUNTIME_PATH,
      );
      expect(runtime?.content).toBe(ROUTE_MANIFEST_RUNTIME_SOURCE);
    }
  });
});

describe("the Astro capture's container runtime", () => {
  it("imports nothing a Theme workspace does not have, and fits the bounded read it is checked with", () => {
    const imports = [
      ...ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE.matchAll(
        /^import\s[^;]*?from\s+"([^"]+)";/gm,
      ),
    ].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((name) => !name!.startsWith("node:"))).toEqual([]);
    expect(ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE).not.toContain("strictObject");
    // A sync reads it back whole as the serving instance's capture marker.
    expect(
      new TextEncoder().encode(ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE).length,
    ).toBeLessThanOrEqual(ROUTE_MANIFEST_MAX_BYTES);
    expect(ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE).toContain(
      "recordAstroRouteManifest",
    );
  });

  it("is the runtime file an Astro workspace lays out", () => {
    expect(astroRouteManifestWorkspaceFiles()).toEqual([
      {
        path: ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
        content: ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
      },
    ]);
  });
});

describe("Core's record of the Astro toolchain's version", () => {
  it("is the astro the Sandbox toolchain's lockfile installs, and a supported one", () => {
    const lock = JSON.parse(
      fs.readFileSync(
        path.join(process.cwd(), "sandbox/toolchains/astro-7.3/package-lock.json"),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    expect(lock.packages["node_modules/astro"]?.version).toBe(
      managedAstroRouteGeneratorVersion(),
    );
    expect(
      isSupportedRouteGenerator("astro", managedAstroRouteGeneratorVersion()),
    ).toBe(true);
  });
});

describe("Core's record of the managed toolchain's route generator", () => {
  const lockedVersions = () => {
    const lock = JSON.parse(
      fs.readFileSync(
        path.join(
          process.cwd(),
          "sandbox/toolchains/tanstack-start-1.168/package-lock.json",
        ),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    return Object.entries(lock.packages)
      .filter(([position]) =>
        position.endsWith("node_modules/@tanstack/router-generator"),
      )
      .map(([, entry]) => entry.version);
  };

  it("is the version the Sandbox toolchain's lockfile installs", () => {
    expect(lockedVersions()).toEqual([MANAGED_START_ROUTE_GENERATOR_VERSION]);
    expect(
      isSupportedRouteGenerator(
        "tanstack-start",
        MANAGED_START_ROUTE_GENERATOR_VERSION,
      ),
    ).toBe(true);
  });

  /**
   * The PR1 review's carry-over, for the evidence PR2 accepts. The probe
   * that decides a manifest's pages mounts the workspace's own router, and
   * the contract test (route-manifest-start-contract.test.ts) proves the
   * adapter against this repository's installed router pair. A managed
   * workspace's router is the toolchain's, so the two must be the same pair,
   * or the contract says nothing about a manifest recorded there.
   *
   * Native evidence is not accepted yet: `judgeStartRouteManifest` judges
   * with the managed toolchain's generator version only, and the native
   * fixture's own pair (react-router 1.170.41, router-core 1.171.34) and its
   * own Babel stack are still to be put under the contract before a native
   * manifest is accepted.
   */
  it("mounts the probe in the router pair the contract test ran against", () => {
    const lock = JSON.parse(
      fs.readFileSync(
        path.join(
          process.cwd(),
          "sandbox/toolchains/tanstack-start-1.168/package-lock.json",
        ),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    const locked = (name: string) =>
      Object.entries(lock.packages)
        .filter(([position]) => position.endsWith(`node_modules/${name}`))
        .map(([, entry]) => entry.version);
    const fromRoot = createRequire(path.join(process.cwd(), "package.json"));
    const routerEntry = fromRoot.resolve("@tanstack/react-router");
    const installed = (name: string, from: NodeJS.Require) => {
      let directory = path.dirname(from.resolve(name));
      while (!fs.existsSync(path.join(directory, "package.json"))) {
        directory = path.dirname(directory);
      }
      // The nearest package.json may be a build directory's; the package's
      // own names it.
      for (;;) {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(directory, "package.json"), "utf8"),
        ) as { name?: string; version?: string };
        if (manifest.name === name) return manifest.version;
        directory = path.dirname(directory);
        while (!fs.existsSync(path.join(directory, "package.json"))) {
          directory = path.dirname(directory);
        }
      }
    };
    expect(locked("@tanstack/react-router")).toEqual([
      installed("@tanstack/react-router", fromRoot),
    ]);
    expect(locked("@tanstack/router-core")).toEqual([
      installed("@tanstack/router-core", createRequire(routerEntry)),
    ]);
  });

  it("is the version the local preview's toolchain (this repository's router plugin) resolves", () => {
    const fromRoot = createRequire(path.join(process.cwd(), "package.json"));
    const plugin = fromRoot.resolve("@tanstack/router-plugin");
    const generator = createRequire(plugin).resolve(
      "@tanstack/router-generator/package.json",
    );
    expect(
      (JSON.parse(fs.readFileSync(generator, "utf8")) as { version: string })
        .version,
    ).toBe(MANAGED_START_ROUTE_GENERATOR_VERSION);
  });
});
