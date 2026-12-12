// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THEME_START_TOOLCHAIN } from "../compiler/theme-start-toolchain";
import { themeToolchainForFramework } from "./theme-toolchains";

/**
 * GHSA-qx66-fv34-fjm8: a reflected XSS in TanStack Start's server-function
 * responses (critical). Fixed in @tanstack/react-start 1.168.60 and
 * @tanstack/start-server-core 1.169.39.
 *
 * Morph's own app and every Theme build both run Start, so both installs are
 * held to the fixed versions: what the Starter pins, what the Sandbox
 * toolchain's lockfile resolves, and what this repository's lockfile
 * resolves. A later pin below either floor fails here.
 */
const FLOORS = {
  "@tanstack/react-start": "1.168.60",
  "@tanstack/start-server-core": "1.169.39",
} as const;
type Floored = keyof typeof FLOORS;

const parts = (version: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Not an exact release version: ${version}`);
  return match.slice(1).map(Number) as [number, number, number];
};
const atLeast = (version: string, floor: string) => {
  const [a, b] = [parts(version), parts(floor)];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
};

const read = (file: string) =>
  fs.readFileSync(path.join(process.cwd(), file), "utf8");

/** Every version of `name` the Sandbox toolchain's npm lockfile installs. */
function toolchainVersions(name: Floored): string[] {
  const lock = JSON.parse(
    read("sandbox/toolchains/tanstack-start-1.170/package-lock.json"),
  ) as { packages: Record<string, { version?: string }> };
  return Object.entries(lock.packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([, entry]) => entry.version ?? "");
}

/** Every version of `name` this repository's pnpm lockfile resolves. */
function appVersions(name: Floored): string[] {
  const escaped = name.replace(/[/.]/g, "\\$&");
  const pattern = new RegExp(`^  '${escaped}@([^'(]+)[^']*':$`, "gm");
  return [
    ...new Set([...read("pnpm-lock.yaml").matchAll(pattern)].map((m) => m[1]!)),
  ];
}

describe("the Start versions fixed for GHSA-qx66-fv34-fjm8", () => {
  it("compares versions numerically, not as text", () => {
    expect(atLeast("1.168.60", "1.168.60")).toBe(true);
    expect(atLeast("1.168.61", "1.168.60")).toBe(true);
    expect(atLeast("1.168.100", "1.168.60")).toBe(true);
    expect(atLeast("1.169.0", "1.168.60")).toBe(true);
    expect(atLeast("1.168.59", "1.168.60")).toBe(false);
    expect(atLeast("1.168.32", "1.168.60")).toBe(false);
    expect(atLeast("1.167.99", "1.168.60")).toBe(false);
    expect(() => atLeast("^1.168.60", "1.168.60")).toThrow();
  });

  it("the Starter and the toolchain registry pin a fixed react-start", () => {
    expect(
      atLeast(THEME_START_TOOLCHAIN.reactStart, FLOORS["@tanstack/react-start"]),
    ).toBe(true);
    expect(
      atLeast(
        themeToolchainForFramework("tanstack-start").directDependencies[
          "@tanstack/react-start"
        ]!,
        FLOORS["@tanstack/react-start"],
      ),
    ).toBe(true);
  });

  it.each(Object.keys(FLOORS) as Floored[])(
    "the Sandbox toolchain's lockfile installs only a fixed %s",
    (name) => {
      const versions = toolchainVersions(name);
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(atLeast(version, FLOORS[name]), `${name}@${version}`).toBe(true);
      }
    },
  );

  it.each(Object.keys(FLOORS) as Floored[])(
    "this repository's lockfile resolves only a fixed %s",
    (name) => {
      const versions = appVersions(name);
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(atLeast(version, FLOORS[name]), `${name}@${version}`).toBe(true);
      }
    },
  );
});
