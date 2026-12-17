import { staticFrontmatter } from "./astro-static-source";
import { describe, expect, it } from "vitest";
import {
  SEALED_CASES,
  astroConfig,
  collectionThemeFiles,
} from "./astro-native-prerender.fixtures";
import { staticAstroConfig } from "./astro-static-output";
import { astroStaticPagePaths } from "../compiler/astro-route-registry";

describe("the sealed Astro build mode", () => {
  const config = astroConfig().replace('"server"', '"static"');
  const check = (content: string) =>
    staticAstroConfig([{ path: "astro.config.mjs", content }]);

  it("requires an explicit official adapter and fixed paths", () => {
    expect(check(config)).toBe(true);
    expect(check(config.replace('output: "static",', ""))).toBe(true);
    expect(check(astroConfig())).toBe(false);
  });

  it.each([
    "...other,",
    'outDir: "custom",',
    "integrations: [],",
    'base: "/shop",',
    'output: "static",',
    "[key]: true,",
    'get srcDir() { return "x" },',
  ])("excludes %s", (extra) => {
    expect(check(config.replace("session:", extra + " session:"))).toBe(false);
  });

  it.each([
    'configPath: "bad"',
    "remoteBindings: true",
    "auxiliaryWorkers: []",
    "...opts",
  ])("excludes adapter options %s", (extra) => {
    expect(check(config.replace("inspectorPort: false", extra))).toBe(false);
  });
});

describe("static page frontmatter", () => {
  it.each([
    "export const prerender=false",
    "export const prerender=flag",
    "export function getStaticPaths(){}",
    "export * from './other'",
    "export {mode as prerender} from './other'",
  ])("refuses %s", (source) => {
    expect(staticFrontmatter(source)).toBe(false);
  });
  it("allows an explicit constant and ordinary local code", () => {
    expect(
      staticFrontmatter(
        'export const prerender=true; const text="getStaticPaths";',
      ),
    ).toBe(true);
  });

  it("allows getStaticPaths only when opted in for a proven collection dynamic page", () => {
    for (const source of [
      "export function getStaticPaths() { return []; }",
      "export async function getStaticPaths() { return []; }",
      "export const getStaticPaths = async () => [];",
      "export const prerender = true; export async function getStaticPaths() { return []; }",
    ]) {
      expect(staticFrontmatter(source)).toBe(false);
      expect(staticFrontmatter(source, { allowGetStaticPaths: true })).toBe(true);
    }
    for (const bad of [
      "export const prerender = false; export async function getStaticPaths() { return []; }",
      "export const prerender = flag; export async function getStaticPaths() { return []; }",
      "export * from './other'; export async function getStaticPaths() { return []; }",
      "export default {}; export async function getStaticPaths() { return []; }",
      "export const other = 1; export async function getStaticPaths() { return []; }",
    ]) {
      expect(staticFrontmatter(bad, { allowGetStaticPaths: true })).toBe(false);
    }
  });
});

describe("static Astro collection dynamic routes", () => {
  const staticCollectionFiles = (
    extra: readonly { path: string; content: string }[] = [],
  ) =>
    collectionThemeFiles({ extra })
      .filter((f) => f.path !== "src/pages/ssr.astro")
      .map((f) =>
        f.path === "astro.config.mjs"
          ? { ...f, content: f.content.replace('output: "server"', 'output: "static"') }
          : f,
      );

  it("expands a proven morphLoader collection dynamic route over sealed published slugs", () => {
    const files = staticCollectionFiles();
    const paths = astroStaticPagePaths(files, {
      cases: [...SEALED_CASES],
    });
    expect(paths.sort()).toEqual(["/plain", "/works", "/works/a", "/works/案例二"].sort());
  });

  it("expands to zero dynamic pages when the collection has no published entries", () => {
    const files = staticCollectionFiles();
    const paths = astroStaticPagePaths(files, { cases: [] });
    expect(paths.sort()).toEqual(["/plain", "/works"]);
  });

  it("still refuses an undeclared dynamic route", () => {
    const files = staticCollectionFiles([
      {
        path: "src/pages/blog/[slug].astro",
        content: "---\nexport function getStaticPaths() { return []; }\n---\n<p />\n",
      },
    ]);
    expect(() =>
      astroStaticPagePaths(files, { cases: [...SEALED_CASES] }),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
  });

  it("still refuses a declared collection path when content.config.ts does not load it with morphLoader", () => {
    const files = staticCollectionFiles().map((f) =>
      f.path === "src/content.config.ts"
        ? { ...f, content: "export const collections = {};\n" }
        : f,
    );
    expect(() =>
      astroStaticPagePaths(files, { cases: [...SEALED_CASES] }),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
  });

  it("refuses a collection slug that collides case-insensitively with a static page", () => {
    const files = staticCollectionFiles([
      { path: "src/pages/works/featured.astro", content: "<html><body>F</body></html>" },
    ]);
    expect(() =>
      astroStaticPagePaths(files, {
        cases: [{ slug: "Featured", data: { title: "Collision" } }],
      }),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
  });
});
