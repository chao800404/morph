// @vitest-environment node
/**
 * The version gate (design-route-manifest.md section 4, "CI gate"; "PR1:
 * failing tests" 4): every toolchain the Sandbox image installs, as its own
 * `package-lock.json` pins it, generates routes with a version Morph has a
 * contract test for. A toolchain bump that moves the route generator fails
 * here until the version is added to `SUPPORTED_ROUTE_GENERATORS` with its
 * contract test.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSupportedRouteGenerator,
  SUPPORTED_ROUTE_GENERATORS,
} from "./route-manifest";
import {
  installedPinVersion,
  START_GENERATOR_PINS,
} from "./route-manifest-start.test-support";
import {
  THEME_FRAMEWORK_IDS,
  type ThemeFrameworkId,
} from "./theme-framework.types";

const TOOLCHAINS_ROOT = path.join(process.cwd(), "sandbox/toolchains");

type Lockfile = {
  packages: Record<string, { version?: string }>;
};

function readLock(directory: string): Lockfile {
  return JSON.parse(
    fs.readFileSync(
      path.join(TOOLCHAINS_ROOT, directory, "package-lock.json"),
      "utf8",
    ),
  ) as Lockfile;
}

/** Every installed position of a package in a lockfile, nested ones included. */
function lockedVersions(lock: Lockfile, name: string): string[] {
  return Object.entries(lock.packages)
    .filter(
      ([position]) =>
        position === `node_modules/${name}` ||
        position.endsWith(`/node_modules/${name}`),
    )
    .map(([, entry]) => entry.version ?? "(no version)");
}

const toolchains = fs
  .readdirSync(TOOLCHAINS_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe("every Sandbox toolchain generates routes with a supported version", () => {
  it("finds the toolchains", () => {
    expect(toolchains).toEqual([
      "astro-7.4",
      "astro-7.5",
      "tanstack-start-1.170",
    ]);
  });

  for (const directory of toolchains) {
    it(`${directory}/package-lock.json`, () => {
      const lock = readLock(directory);
      const found = THEME_FRAMEWORK_IDS.flatMap((framework) =>
        lockedVersions(lock, SUPPORTED_ROUTE_GENERATORS[framework].name).map(
          (version) => ({ framework, version }),
        ),
      );
      // A toolchain with no route generator is one this gate cannot read.
      expect(found.length, "route generators in the lockfile").toBeGreaterThan(
        0,
      );
      for (const { framework, version } of found) {
        expect(
          isSupportedRouteGenerator(framework, version),
          `${directory} installs ${SUPPORTED_ROUTE_GENERATORS[framework].name}@${version}; supported: ${SUPPORTED_ROUTE_GENERATORS[framework].versions.join(", ")}`,
        ).toBe(true);
      }
    });
  }

  it("pins exactly one generator version per toolchain", () => {
    const pinned = (directory: string, framework: ThemeFrameworkId) =>
      lockedVersions(
        readLock(directory),
        SUPPORTED_ROUTE_GENERATORS[framework].name,
      );
    expect(pinned("tanstack-start-1.170", "tanstack-start")).toEqual([
      "1.169.0",
    ]);
    expect(pinned("astro-7.4", "astro")).toEqual(["7.4.4"]);
    expect(pinned("astro-7.5", "astro")).toEqual(["7.5.2"]);
  });
});

describe("every supported Start generator has its contract test", () => {
  it("one installed generator per supported version, at exactly that version", () => {
    expect(START_GENERATOR_PINS.map((pin) => pin.version)).toEqual([
      ...SUPPORTED_ROUTE_GENERATORS["tanstack-start"].versions,
    ]);
    for (const pin of START_GENERATOR_PINS) {
      expect(installedPinVersion(pin), pin.source).toBe(pin.version);
    }
  });

  it("the managed toolchain's pin is loaded from the toolchain's own install, never the Morph app's", () => {
    const managed = START_GENERATOR_PINS[0]!;
    expect(managed.version).toBe("1.169.0");
    expect(managed.packageJson()).toBe(
      path.join(
        TOOLCHAINS_ROOT,
        "tanstack-start-1.170/node_modules/@tanstack/router-generator/package.json",
      ),
    );
    expect(managed.modules()).toBe(
      path.join(TOOLCHAINS_ROOT, "tanstack-start-1.170/node_modules"),
    );
  });

  it("the last pin is the one the native Start fixture locks", () => {
    expect(START_GENERATOR_PINS.at(-1)!.version).toBe("1.167.40");
    const lock = fs.readFileSync(
      path.join(
        process.cwd(),
        "fixtures/tanstack/start-basic-cloudflare/pnpm-lock.yaml",
      ),
      "utf8",
    );
    const versions = new Set(
      [...lock.matchAll(/'@tanstack\/router-generator@([^'(]+)'/g)].map(
        (match) => match[1],
      ),
    );
    expect([...versions]).toEqual(["1.167.40"]);
    expect(isSupportedRouteGenerator("tanstack-start", "1.167.40")).toBe(true);
  });
});
