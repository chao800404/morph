import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SANDBOX_TOOLCHAIN_ROOT } from "../compiler/theme-preview-dev-server";
import { GENERATED_SANDBOX_TOOLCHAINS } from "./theme-toolchains.generated";
import {
  RETIRED_THEME_TOOLCHAINS,
  RETIRED_THEME_TOOLCHAIN_IDS,
  SANDBOX_PLATFORM_WRANGLER_BIN,
  registeredThemeToolchains,
  retiredThemeToolchain,
  shortToolchainId,
  themeToolchainById,
  themeToolchainForFramework,
  toolchainPublishProblem,
  unregisteredToolchainRefusal,
} from "./theme-toolchains";

const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the Sandbox toolchain registry", () => {
  it("names each toolchain by a full SHA-256 identity, one per framework", () => {
    const toolchains = registeredThemeToolchains();
    expect(toolchains.map((t) => t.framework).sort()).toEqual([
      "astro",
      "tanstack-start",
    ]);
    for (const toolchain of toolchains) {
      expect(toolchain.id).toMatch(/^[0-9a-f]{64}$/);
      expect(toolchain.root.startsWith("/opt/morph-toolchain/")).toBe(true);
      expect(toolchain.manifestPath).toBe(
        `${toolchain.root}/toolchain.manifest.json`,
      );
      expect(themeToolchainForFramework(toolchain.framework)).toBe(toolchain);
      expect(themeToolchainById(toolchain.id)).toBe(toolchain);
    }
  });

  it("finds nothing for an unknown or malformed identity, and never a prefix match", () => {
    const start = themeToolchainForFramework("tanstack-start");
    expect(themeToolchainById("0".repeat(64))).toBeNull();
    expect(themeToolchainById(shortToolchainId(start.id))).toBeNull();
    expect(themeToolchainById(start.id.toUpperCase())).toBeNull();
    expect(themeToolchainById("../../etc")).toBeNull();
  });

  it("was generated from the lockfiles in this repository", () => {
    // The generator refuses an image whose package.json or lockfile differs
    // from these; this keeps the committed registry and files in step.
    const byFramework = Object.fromEntries(
      GENERATED_SANDBOX_TOOLCHAINS.map((t) => [t.framework, t]),
    );
    for (const [framework, directory] of [
      ["tanstack-start", "sandbox/toolchains/tanstack-start-1.170"],
      ["astro", "sandbox/toolchains/astro-7.4"],
    ] as const) {
      expect(byFramework[framework].packageJsonSha256).toBe(
        sha256(`${directory}/package.json`),
      );
      expect(byFramework[framework].packageLockSha256).toBe(
        sha256(`${directory}/package-lock.json`),
      );
    }
  });

  it("keeps the dev-server default root equal to the registry's Start root", () => {
    expect(SANDBOX_TOOLCHAIN_ROOT).toBe(
      themeToolchainForFramework("tanstack-start").root,
    );
  });

  it("runs platform tools from their own root, not a Theme toolchain's", () => {
    expect(SANDBOX_PLATFORM_WRANGLER_BIN).toBe(
      "/opt/morph-platform/node_modules/.bin/wrangler",
    );
    for (const toolchain of registeredThemeToolchains()) {
      expect(SANDBOX_PLATFORM_WRANGLER_BIN.startsWith(toolchain.root)).toBe(
        false,
      );
    }
  });

  it("pins every direct dependency of every toolchain to an exact version", () => {
    for (const toolchain of GENERATED_SANDBOX_TOOLCHAINS) {
      for (const [name, version] of Object.entries(
        toolchain.directDependencies,
      )) {
        expect(version, `${toolchain.framework} ${name}`).toMatch(
          /^\d+\.\d+\.\d+$/,
        );
      }
    }
  });
});

describe("the Start toolchain since 2026-12-10", () => {
  const START = themeToolchainForFramework("tanstack-start");

  it("lives in its own directory, apart from the Morph app's packages, on the Vite 8 set", () => {
    expect(START.root).toBe("/opt/morph-toolchain/tanstack-start-1.170");
    const manifest = JSON.parse(
      readFileSync("sandbox/toolchains/tanstack-start-1.170/package.json", "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies).toMatchObject({
      "@tanstack/react-start": "1.170.0",
      "@tanstack/react-router": "1.170.46",
      "@tanstack/router-core": "1.171.39",
      "@tanstack/router-plugin": "1.170.0",
      vite: "8.3.3",
      tailwindcss: "4.3.5",
      "@tailwindcss/vite": "4.3.5",
      "@vitejs/plugin-react": "5.2.0",
      "@cloudflare/vite-plugin": "1.62.4",
      wrangler: "4.146.0",
    });
    // One router-core and one route generator in the whole tree: the
    // lockfile holds each package name at one version.
    const lock = JSON.parse(
      readFileSync(
        "sandbox/toolchains/tanstack-start-1.170/package-lock.json",
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    const versionsOf = (name: string) => [
      ...new Set(
        Object.entries(lock.packages)
          .filter(([position]) => position.endsWith(`node_modules/${name}`))
          .map(([, entry]) => entry.version),
      ),
    ];
    expect(versionsOf("@tanstack/router-core")).toEqual(["1.171.39"]);
    expect(versionsOf("@tanstack/router-generator")).toEqual(["1.169.0"]);
    expect(versionsOf("vite")).toEqual(["8.3.3"]);
  });

  it("leaves the Morph app on its own Vite 7 and Start 1.168.61", () => {
    const app = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const declared = { ...app.dependencies, ...app.devDependencies };
    expect(declared["@tanstack/react-start"]).toBe("1.168.61");
    expect(declared.vite).toMatch(/^\^?7\./);
  });
});

describe("a toolchain Morph no longer installs", () => {
  const START = themeToolchainForFramework("tanstack-start");
  const VITE7_1_168_32 =
    "333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922";
  const VITE7_1_168_61 =
    "11e23388f3c8313ba5a36d8856c27629071a8e211b032f0e2ec378dca49a34a7";
  // Replaced on 2026-12-15 by Astro 7.4.4.
  const ASTRO_7_3_5 =
    "4fcc4dcf91da2bb407a33f21b0d39b43c8f3c0a4b1f6dac3b9a871e59857a509";

  it("keeps every toolchain a release may have been sealed on, and none that is registered", () => {
    expect(RETIRED_THEME_TOOLCHAIN_IDS).toEqual([
      VITE7_1_168_32,
      VITE7_1_168_61,
      ASTRO_7_3_5,
    ]);
    for (const retired of RETIRED_THEME_TOOLCHAINS) {
      expect(retired.id).toMatch(/^[0-9a-f]{64}$/);
      expect(retired.framework).toBe(
        retired.id === ASTRO_7_3_5 ? "astro" : "tanstack-start",
      );
      expect(themeToolchainById(retired.id)).toBeNull();
      expect(retired.id).not.toBe(START.id);
      expect(retired.id).not.toBe(themeToolchainForFramework("astro").id);
      expect(retiredThemeToolchain(retired.id)).toBe(retired);
    }
    // The toolchain replaced on 2026-12-10 is named for what it was.
    expect(retiredThemeToolchain(VITE7_1_168_61)?.description).toContain(
      "react-start 1.168.61 on Vite 7.3.5",
    );
    expect(retiredThemeToolchain(ASTRO_7_3_5)?.description).toContain(
      "Astro 7.3.5",
    );
    expect(retiredThemeToolchain(START.id)).toBeNull();
    expect(retiredThemeToolchain(VITE7_1_168_61.slice(0, 12))).toBeNull();
  });

  it("is told apart from an identity that was never Morph's: its release is still served and can be rolled back to", () => {
    for (const id of [VITE7_1_168_32, VITE7_1_168_61]) {
      const refusal = unregisteredToolchainRefusal(id);
      expect(refusal.code).toBe("THEME_TOOLCHAIN_RETIRED");
      expect(refusal.detail).toContain(id);
      expect(refusal.detail).toContain(
        "A release already built on it is still served and can be rolled back to",
      );
    }
    expect(unregisteredToolchainRefusal("0".repeat(64))).toEqual({
      code: "THEME_TOOLCHAIN_UNKNOWN",
      detail: `toolchain ${"0".repeat(64)} is not in this Morph's toolchain registry.`,
    });
  });

  it("is never one a new publication is made from", () => {
    for (const id of [VITE7_1_168_32, VITE7_1_168_61]) {
      expect(
        toolchainPublishProblem({ framework: "tanstack-start", toolchainId: id }),
      ).toBe(
        `it was built with Start toolchain ${id.slice(0, 12)}, not the current ${START.id.slice(0, 12)}`,
      );
    }
  });
});

describe("whether a build may still be published on its toolchain", () => {
  const START = themeToolchainForFramework("tanstack-start");
  const RETIRED =
    "333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922";

  it("admits a Start build on the current Start toolchain", () => {
    expect(
      toolchainPublishProblem({ framework: "tanstack-start", toolchainId: START.id }),
    ).toBeNull();
    // A record from before builds named their framework is a Start build.
    expect(
      toolchainPublishProblem({ framework: null, toolchainId: START.id }),
    ).toBeNull();
  });

  it("names a Start build made on another toolchain, by both short ids", () => {
    expect(RETIRED).not.toBe(START.id);
    expect(
      toolchainPublishProblem({ framework: "tanstack-start", toolchainId: RETIRED }),
    ).toBe(
      `it was built with Start toolchain 333ad450c681, not the current ${START.id.slice(0, 12)}`,
    );
  });

  it("refuses a Start build that records no toolchain: it predates every registered one", () => {
    for (const framework of ["tanstack-start", null, undefined]) {
      for (const toolchainId of [null, undefined, ""]) {
        expect(toolchainPublishProblem({ framework, toolchainId })).toBe(
          "it records no toolchain",
        );
      }
    }
  });

  it("is a rule for Start builds only", () => {
    expect(
      toolchainPublishProblem({ framework: "astro", toolchainId: RETIRED }),
    ).toBeNull();
    expect(
      toolchainPublishProblem({ framework: "astro", toolchainId: null }),
    ).toBeNull();
  });
});
