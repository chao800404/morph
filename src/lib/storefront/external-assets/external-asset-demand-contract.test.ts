import { describe, expect, it } from "vitest";
import {
  buildFontsourceMetadataUrls,
  buildGoogleFontsCss2Url,
  classifyExternalUrlCategory,
  mayHaveExternalAssetDemandContract,
  parseFontsourceSpecsFromConfig,
  parseGoogleFontSpecsFromConfig,
  recognizeStartFontAssetScript,
  resolveFontsourceWoff2UrlsFromMetadata,
  userAgentsForGoogleFontFormats,
} from "./external-asset-demand-contract";

describe("external-asset-demand-contract", () => {
  it("parses Google Fonts formats and selects only exact required User-Agents", () => {
    const cfg = `
export default defineConfig({
  fonts: [
    {
      name: "Google Sans Code",
      cssVariable: "--font-code",
      provider: fontProviders.google(),
      weights: [300, 400, 500, 600, 700],
      styles: ["normal", "italic"],
      formats: ["woff", "ttf"],
    },
  ],
});
`;
    const specs = parseGoogleFontSpecsFromConfig(cfg);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.formats).toEqual(["woff", "ttf"]);
    expect(buildGoogleFontsCss2Url(specs[0]!)).toBe(
      "https://fonts.googleapis.com/css2?family=Google%20Sans%20Code:ital,wght@0,300;0,400;0,500;0,600;0,700;1,300;1,400;1,500;1,600;1,700",
    );
    expect(userAgentsForGoogleFontFormats(specs[0]!.formats).map((u) => u.purpose)).toEqual([
      "woff",
      "ttf",
    ]);
    // Default format is woff2 only
    expect(userAgentsForGoogleFontFormats(["woff2"]).map((u) => u.purpose)).toEqual(["woff2"]);
  });

  it("parses Fontsource specs, builds metadata URLs, and resolves variable/static woff2 URLs", () => {
    const cfg = `
export default defineConfig({
  fonts: [
    {
      provider: fontProviders.fontsource(),
      name: 'Inter',
      cssVariable: '--font-inter',
      weights: ['100 900'],
      styles: ['normal'],
      subsets: ['latin'],
    },
  ],
});
`;
    const specs = parseFontsourceSpecsFromConfig(cfg);
    expect(specs).toEqual([
      {
        name: "Inter",
        slug: "inter",
        weights: ["100..900"],
        hasVariableWeight: true,
        styles: ["normal"],
        subsets: ["latin"],
      },
    ]);
    expect(buildFontsourceMetadataUrls(specs[0]!)).toEqual([
      "https://api.fontsource.org/v1/fonts",
      "https://api.fontsource.org/v1/fonts/inter",
      "https://api.fontsource.org/v1/variable/inter",
    ]);
    expect(
      resolveFontsourceWoff2UrlsFromMetadata({
        spec: specs[0]!,
        fontDetailJson: {
          id: "inter",
          subsets: ["latin", "cyrillic"],
          styles: ["normal", "italic"],
          defSubset: "latin",
        },
        variableAxesJson: {
          family: "Inter",
          axes: {
            opsz: { min: "14", max: "32" },
            wght: { min: "100", max: "900" },
          },
        },
      }),
    ).toEqual([
      "https://cdn.jsdelivr.net/fontsource/fonts/inter:vf@latest/latin-standard-normal.woff2",
    ]);
  });

  it("classifies URLs into the 5-category external taxonomy without conflating embeds/APIs", () => {
    expect(
      classifyExternalUrlCategory(
        "https://publish.twitter.com/oembed?url=https%3A%2F%2Ftwitter.com%2Ffoo",
      ).category,
    ).toBe("optional-third-party-embed");
    expect(
      classifyExternalUrlCategory("https://vimeo.com/api/v2/video/178430038.json")
        .category,
    ).toBe("optional-third-party-embed");
    expect(
      classifyExternalUrlCategory("https://api.example.com/v1/data?api_key=secret")
        .category,
    ).toBe("authenticated-or-secret-service");
    expect(
      classifyExternalUrlCategory("https://user:pass@cdn.example.com/font.woff2")
        .category,
    ).toBe("authenticated-or-secret-service");
    expect(
      classifyExternalUrlCategory("https://api.fontsource.org/v1/variable/inter")
        .category,
    ).toBe("build-required-public-metadata");
    expect(
      classifyExternalUrlCategory(
        "https://cdn.jsdelivr.net/fontsource/fonts/inter:vf@latest/latin-standard-normal.woff2",
      ).category,
    ).toBe("build-required-static-asset");
    expect(
      classifyExternalUrlCategory("https://api.github.com/repos/foo/bar").category,
    ).toBe("browser-runtime-api");
  });

  it("recognizes literal Start font scripts and rejects non-literal/flag/non-Start scripts", () => {
    const startOk = [
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: { "@tanstack/react-start": "1.0.0" },
          scripts: {
            "fetch:fonts": "tsx scripts/fetch-fonts.ts",
            build: "pnpm run fetch:fonts && vite build",
          },
        }),
      },
      {
        path: "scripts/fetch-fonts.ts",
        content: `await fetch("https://fonts.googleapis.com/css2?family=Inter:wght@400");`,
      },
    ];
    expect(recognizeStartFontAssetScript(startOk)).toBe("scripts/fetch-fonts.ts");
    expect(mayHaveExternalAssetDemandContract(startOk)).toEqual({
      mayHaveDemand: true,
      reasons: ["scripts/fetch-fonts.ts: build-time font request"],
    });

    // Reject shell injection / flags / extra args
    const badScript = [
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: { "@tanstack/react-start": "1.0.0" },
          scripts: {
            "fetch:fonts": "tsx scripts/fetch-fonts.ts --evil",
            build: "pnpm run fetch:fonts && vite build",
          },
        }),
      },
      {
        path: "scripts/fetch-fonts.ts",
        content: `await fetch("https://fonts.googleapis.com/css2?family=Inter");`,
      },
    ];
    expect(recognizeStartFontAssetScript(badScript)).toBeUndefined();
    expect(mayHaveExternalAssetDemandContract(badScript).mayHaveDemand).toBe(false);

    // Zero demand for plain Astro site
    expect(
      mayHaveExternalAssetDemandContract([
        { path: "astro.config.mjs", content: `export default { output: "static" };` },
        { path: "src/pages/index.astro", content: `<img src="https://images.unsplash.com/photo-1" />` },
      ]).mayHaveDemand,
    ).toBe(false);
  });
});
