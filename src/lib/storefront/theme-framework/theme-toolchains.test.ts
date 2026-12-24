import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SANDBOX_TOOLCHAIN_ROOT } from "../compiler/theme-preview-dev-server";
import {
  GENERATED_SANDBOX_PLATFORM_TOOLS,
  GENERATED_SANDBOX_TOOLCHAINS,
} from "./theme-toolchains.generated";
import {
  RETIRED_THEME_TOOLCHAINS,
  RETIRED_THEME_TOOLCHAIN_IDS,
  SANDBOX_PLATFORM_WRANGLER_BIN,
  registeredThemeToolchains,
  retiredThemeToolchain,
  shortToolchainId,
  themeToolchainById,
  astroCloudflareSetup,
  themeToolchainForFramework,
  themeToolchainsForFramework,
  toolchainPublishProblem,
  unregisteredToolchainRefusal,
} from "./theme-toolchains";

const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the Sandbox toolchain registry", () => {
  it("names each toolchain by a full SHA-256 identity: one for Start, one per supported Astro minor", () => {
    const toolchains = registeredThemeToolchains();
    expect(toolchains.map((t) => t.root).sort()).toEqual([
      "/opt/morph-toolchain/astro-7.4",
      "/opt/morph-toolchain/astro-7.5",
      "/opt/morph-toolchain/tanstack-start-1.170",
    ]);
    expect(new Set(toolchains.map((t) => t.id)).size).toBe(toolchains.length);
    for (const toolchain of toolchains) {
      expect(toolchain.id).toMatch(/^[0-9a-f]{64}$/);
      expect(toolchain.root.startsWith("/opt/morph-toolchain/")).toBe(true);
      expect(toolchain.manifestPath).toBe(
        `${toolchain.root}/toolchain.manifest.json`,
      );
      expect(themeToolchainsForFramework(toolchain.framework)).toContain(
        toolchain,
      );
      expect(themeToolchainById(toolchain.id)).toBe(toolchain);
    }
  });

  it("keeps a framework's baseline: its only toolchain, or the one its Themes were built on before a second was registered", () => {
    expect(themeToolchainsForFramework("tanstack-start")).toEqual([
      themeToolchainForFramework("tanstack-start"),
    ]);
    // A Theme whose files name no Astro version stays on Astro 7.4.
    const baseline = themeToolchainForFramework("astro");
    expect(baseline.root).toBe("/opt/morph-toolchain/astro-7.4");
    expect(baseline.directDependencies.astro).toBe("7.4.4");
    expect(
      themeToolchainsForFramework("astro").map(
        (toolchain) => toolchain.directDependencies.astro,
      ),
    ).toEqual(["7.4.4", "7.5.2"]);
  });

  it("tells an Astro toolchain's Cloudflare setup from its adapter's major", () => {
    const [astro74, astro75] = themeToolchainsForFramework("astro");
    expect(astro74!.directDependencies["@astrojs/cloudflare"]).toBe("14.4.5");
    expect(astroCloudflareSetup(astro74!)).toBe("wrangler");
    // @astrojs/cloudflare 15 reads cloudflare.config.ts, with the plugin it
    // asks for and the `cf` package whose `cf/config` such a config imports.
    expect(astro75!.directDependencies).toMatchObject({
      "@astrojs/cloudflare": "15.0.0",
      "@cloudflare/vite-plugin": "2.0.3",
      cf: "1.1.0",
    });
    expect(astro75!.directDependencies.wrangler).toBeUndefined();
    expect(astroCloudflareSetup(astro75!)).toBe("cloudflare-config");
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
    expect(GENERATED_SANDBOX_TOOLCHAINS.length).toBeGreaterThan(0);
    for (const toolchain of GENERATED_SANDBOX_TOOLCHAINS) {
      const directory = toolchain.root.replace(
        "/opt/morph-toolchain",
        "sandbox/toolchains",
      );
      expect(toolchain.packageJsonSha256, directory).toBe(
        sha256(`${directory}/package.json`),
      );
      expect(toolchain.packageLockSha256, directory).toBe(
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

describe("the platform's Workers runtime", () => {
  /**
   * The platform's Wrangler serves a Build Preview and deploys a release
   * (SANDBOX_PLATFORM_WRANGLER_BIN), whatever toolchain built it. A project
   * that sets no `compatibility_date` gets the default of its toolchain's
   * Cloudflare plugin, which is the date of the workerd that plugin installs
   * (`workerd` 1.YYYYMMDD.n). A workerd refuses a Worker dated after itself:
   * on 2026-12-15 an Astro 7.4 build, dated 2026-10-23 by its toolchain, did
   * not start under the platform's workerd 1.20261001.1 ("the newest date
   * supported by this server binary is 2026-10-08"). So the platform's
   * workerd is never older than a toolchain's. Read from the lockfiles: what
   * the image installs.
   */
  const workerdVersions = (directory: string): string[] => {
    const lock = JSON.parse(
      readFileSync(`${directory}/package-lock.json`, "utf8"),
    ) as { packages: Record<string, { version?: string }> };
    return [
      ...new Set(
        Object.entries(lock.packages)
          .filter(([position]) => position.endsWith("node_modules/workerd"))
          .map(([, entry]) => entry.version ?? ""),
      ),
    ];
  };
  /** `1.20261023.1` is the runtime of 2026-10-23. */
  const runtimeDate = (version: string): string => {
    const match = /^1\.(\d{4})(\d{2})(\d{2})\.\d+$/.exec(version);
    if (!match) throw new Error(`not a workerd version: "${version}"`);
    return `${match[1]}-${match[2]}-${match[3]}`;
  };
  const PLATFORM = "sandbox/platform";
  const TOOLCHAIN_DIRECTORIES = [
    "sandbox/toolchains/tanstack-start-1.170",
    "sandbox/toolchains/astro-7.4",
    "sandbox/toolchains/astro-7.5",
  ] as const;

  it("is one workerd, and never older than the workerd of any Theme toolchain", () => {
    expect(registeredThemeToolchains().map((t) => t.root).sort()).toEqual(
      TOOLCHAIN_DIRECTORIES.map((directory) =>
        directory.replace("sandbox/toolchains", "/opt/morph-toolchain"),
      ).sort(),
    );
    const platform = workerdVersions(PLATFORM);
    expect(platform).toHaveLength(1);
    const platformDate = runtimeDate(platform[0]!);
    for (const directory of TOOLCHAIN_DIRECTORIES) {
      const versions = workerdVersions(directory);
      expect(versions.length, directory).toBeGreaterThan(0);
      for (const version of versions) {
        expect(
          runtimeDate(version) <= platformDate,
          `${directory} installs workerd ${version}; the platform's is ${platform[0]}, which cannot run a Worker dated ${runtimeDate(version)}`,
        ).toBe(true);
      }
    }
  });

  it("is the Wrangler the Morph app itself pins, recorded from this repository's lockfile", () => {
    const pinned = (
      JSON.parse(readFileSync(`${PLATFORM}/package.json`, "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies.wrangler;
    const app = JSON.parse(readFileSync("package.json", "utf8")) as {
      devDependencies: Record<string, string>;
    };
    expect(app.devDependencies.wrangler).toBe(pinned);
    expect(GENERATED_SANDBOX_PLATFORM_TOOLS.directDependencies).toEqual({
      wrangler: pinned,
    });
    expect(GENERATED_SANDBOX_PLATFORM_TOOLS.packageJsonSha256).toBe(
      sha256(`${PLATFORM}/package.json`),
    );
    expect(GENERATED_SANDBOX_PLATFORM_TOOLS.packageLockSha256).toBe(
      sha256(`${PLATFORM}/package-lock.json`),
    );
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
      vite: "8.3.8",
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
    expect(versionsOf("vite")).toEqual(["8.3.8"]);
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
  // Vite's security fix (8.3.8) replaced these two on 2026-12-25.
  const START_VITE_8_3_3 =
    "fb2f7379616a20b08f4dd4746f5787abe12e77e5a1c8fbd6d90824cb47299ab2";
  const ASTRO_7_4_VITE_8_3_5 =
    "2dcba74a2784e2f4e178698b1032067e95b6c73142d5c4863201952ac88ac2e7";

  it("keeps every toolchain a release may have been sealed on, and none that is registered", () => {
    expect(RETIRED_THEME_TOOLCHAIN_IDS).toEqual([
      VITE7_1_168_32,
      VITE7_1_168_61,
      ASTRO_7_3_5,
      START_VITE_8_3_3,
      ASTRO_7_4_VITE_8_3_5,
    ]);
    for (const retired of RETIRED_THEME_TOOLCHAINS) {
      expect(retired.id).toMatch(/^[0-9a-f]{64}$/);
      expect(retired.framework).toBe(
        [ASTRO_7_3_5, ASTRO_7_4_VITE_8_3_5].includes(retired.id)
          ? "astro"
          : "tanstack-start",
      );
      expect(themeToolchainById(retired.id)).toBeNull();
      expect(retired.id).not.toBe(START.id);
      expect(
        themeToolchainsForFramework("astro").map((toolchain) => toolchain.id),
      ).not.toContain(retired.id);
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
