import { describe, expect, it } from "vitest";
import {
  selectThemeToolchain,
  supportedFrameworkVersions,
} from "./theme-toolchain-selection";
import {
  themeToolchainForFramework,
  themeToolchainsForFramework,
} from "./theme-toolchains";

const [ASTRO_74, ASTRO_75] = themeToolchainsForFramework("astro") as [
  ReturnType<typeof themeToolchainForFramework>,
  ReturnType<typeof themeToolchainForFramework>,
];

const CONFIG = { path: "astro.config.mjs", content: "export default {};\n" };
const lock = (astro: string) => ({
  path: "package-lock.json",
  content: JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { astro } },
      "node_modules/astro": { version: astro },
    },
  }),
});
const manifest = (dependencies: Record<string, string>) => ({
  path: "package.json",
  content: JSON.stringify({ dependencies }),
});

describe("the toolchain a Theme's own files choose", () => {
  it("is the registry's two Astro toolchains this test names", () => {
    expect(ASTRO_74.directDependencies.astro).toBe("7.4.4");
    expect(ASTRO_75.directDependencies.astro).toBe("7.5.2");
  });

  it("is a framework's only toolchain, whatever the files say", () => {
    expect(
      selectThemeToolchain("tanstack-start", [
        lock("7.5.2"),
        { path: "cloudflare.config.ts", content: "" },
      ]),
    ).toBe(themeToolchainForFramework("tanstack-start"));
  });

  it("follows the minor of the astro a lockfile installs", () => {
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.5.2")])).toBe(ASTRO_75);
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.4.4")])).toBe(ASTRO_74);
    // Another patch of a supported minor is that minor's toolchain; the
    // install then refuses the patch by name (theme-dependency-install.ts).
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.5.0")])).toBe(ASTRO_75);
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.4.1")])).toBe(ASTRO_74);
  });

  it("puts the lockfile before package.json and before the Cloudflare config", () => {
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        lock("7.4.4"),
        manifest({ astro: "^7.5.0" }),
        { path: "cloudflare.config.ts", content: "" },
      ]),
    ).toBe(ASTRO_74);
  });

  it("sends a lockfile of an unsupported minor to the nearest toolchain, which refuses it", () => {
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.3.5")])).toBe(ASTRO_74);
    expect(selectThemeToolchain("astro", [CONFIG, lock("7.6.0")])).toBe(ASTRO_75);
    expect(selectThemeToolchain("astro", [CONFIG, lock("8.0.0")])).toBe(ASTRO_75);
  });

  it("reads package.json when there is no lockfile: the astro range, then the adapter's major", () => {
    expect(
      selectThemeToolchain("astro", [CONFIG, manifest({ astro: "^7.5.0" })]),
    ).toBe(ASTRO_75);
    expect(
      selectThemeToolchain("astro", [CONFIG, manifest({ astro: "7.4.4" })]),
    ).toBe(ASTRO_74);
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        manifest({ astro: "latest", "@astrojs/cloudflare": "^15.0.0" }),
      ]),
    ).toBe(ASTRO_75);
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        manifest({ "@astrojs/cloudflare": "14.4.5" }),
      ]),
    ).toBe(ASTRO_74);
  });

  it("reads the Cloudflare config when no package names a version", () => {
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        { path: "cloudflare.config.ts", content: "export default {};" },
      ]),
    ).toBe(ASTRO_75);
    for (const path of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
      expect(
        selectThemeToolchain("astro", [CONFIG, { path, content: "{}" }]),
      ).toBe(ASTRO_74);
    }
    // Only at the project root.
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        { path: "src/cloudflare.config.ts", content: "" },
      ]),
    ).toBe(ASTRO_74);
  });

  it("keeps a Theme that names nothing on the baseline, so an existing Theme keeps its toolchain", () => {
    expect(selectThemeToolchain("astro", [CONFIG])).toBe(ASTRO_74);
    expect(selectThemeToolchain("astro", [])).toBe(
      themeToolchainForFramework("astro"),
    );
    // Unreadable files name nothing.
    expect(
      selectThemeToolchain("astro", [
        CONFIG,
        { path: "package.json", content: "{" },
        { path: "package-lock.json", content: "not json" },
      ]),
    ).toBe(ASTRO_74);
  });

  it("is the same toolchain for the same files", () => {
    const files = [CONFIG, lock("7.5.2")];
    expect(selectThemeToolchain("astro", files)).toBe(
      selectThemeToolchain("astro", [...files].reverse()),
    );
  });

  it("lists the versions a refusal can name", () => {
    expect(supportedFrameworkVersions("astro", "astro")).toEqual([
      "7.4.4",
      "7.5.2",
    ]);
  });
});

it("uses the declared pnpm lock over a stale npm lock, including v6 keys", () => {
  const files = [
    lock("7.4.4"),
    { path: "pnpm-lock.yaml", content: "packages:\n  /astro@7.5.2(vite@8): {}" },
  ];
  expect(selectThemeToolchain("astro", files)).toBe(ASTRO_74);
  expect(selectThemeToolchain("astro", [
    ...files,
    { path: "package.json", content: '{"packageManager":"pnpm@8.15.9"}' },
  ])).toBe(ASTRO_75);
});
