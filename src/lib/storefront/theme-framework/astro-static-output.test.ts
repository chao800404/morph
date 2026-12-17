import { staticFrontmatter } from "./astro-static-source";
import { describe, expect, it } from "vitest";
import {
  SEALED_CASES,
  astroConfig,
  collectionThemeFiles,
  sealedSnapshot,
} from "./astro-native-prerender.fixtures";
import { staticAstroConfig } from "./astro-static-output";
import { astroRouteRegistry } from "../compiler/astro-route-registry";
import { astroStaticPagePaths } from "../compiler/astro-static-page-paths";
import {
  answerSealedContentRead,
  answerSealedScopedRead,
  createNativePrerenderContent,
} from "../compiler/theme-prerender-content";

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

  it("refuses a collection slug that collides case-insensitively with a static page, with a Chinese merchant error", () => {
    const files = staticCollectionFiles([
      { path: "src/pages/works/featured.astro", content: "<html><body>F</body></html>" },
    ]);
    let errorMessage = "";
    try {
      astroStaticPagePaths(files, {
        cases: [{ slug: "Featured", data: { title: "Collision" } }],
      });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errorMessage).toContain("ASTRO_COLLECTION_SLUG_COLLIDES_WITH_PAGE");
    expect(errorMessage).toContain("cases");
    expect(errorMessage).toContain("Featured");
    expect(errorMessage).toContain("src/pages/works/featured.astro");
  });

  it("catches Unicode case-folding collisions (STRASSE vs straße) using collectionSlugKey", () => {
    const files = staticCollectionFiles([
      { path: "src/pages/works/STRASSE.astro", content: "<html><body>S</body></html>" },
    ]);
    let errorMessage = "";
    try {
      astroStaticPagePaths(files, {
        cases: [{ slug: "straße", data: { title: "German street" } }],
      });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errorMessage).toContain("ASTRO_COLLECTION_SLUG_COLLIDES_WITH_PAGE");
    expect(errorMessage).toContain("cases");
    expect(errorMessage).toContain("straße");
    expect(errorMessage).toContain("src/pages/works/STRASSE.astro");
  });

  it("seals layout-only content for expanded published collection paths without sealing Page Documents or drafts", async () => {
    const files = staticCollectionFiles();
    const base = sealedSnapshot([]);
    const snapshot = {
      ...base,
      documents: [
        ...base.documents,
        {
          item: {
            id: "item-layout",
            publicationId: base.publicationId,
            itemType: "template" as const,
            contentId: "layout-1",
            revisionId: "rev-layout-1",
            metadata: { templateType: "layout" as const },
          },
          document: {
            version: 1,
            sections: [
              {
                id: "header",
                type: "Header",
                props: { brand: "SHARED-LAYOUT-BRAND" },
              },
            ],
          },
        },
      ],
      collections: { cases: [...SEALED_CASES] },
    };
    const sealed = await createNativePrerenderContent(
      snapshot as any,
      astroRouteRegistry(files),
      { files },
    );
    const layoutA = answerSealedScopedRead(
      sealed,
      { scope: "layout", layout: "default", path: "/works/a" },
      "NOT_SEALED",
    );
    expect("content" in layoutA).toBe(true);
    if ("content" in layoutA) {
      expect(JSON.stringify(layoutA.content)).toContain("SHARED-LAYOUT-BRAND");
    }
    const layoutChinese = answerSealedScopedRead(
      sealed,
      {
        scope: "layout",
        layout: "default",
        path: `/works/${encodeURIComponent("案例二")}`,
      },
      "NOT_SEALED",
    );
    expect("content" in layoutChinese).toBe(true);

    // Page Document & merged reads for collection paths must remain refused.
    const pageA = answerSealedScopedRead(
      sealed,
      { scope: "page", path: "/works/a" },
      "NOT_SEALED",
    );
    expect("refused" in pageA).toBe(true);
    const mergedA = answerSealedContentRead(sealed, "/works/a");
    expect("refused" in mergedA).toBe(true);

    // Draft entry path must NOT be sealed even for layout reads.
    const draftLayout = answerSealedScopedRead(
      sealed,
      { scope: "layout", layout: "default", path: "/works/draft-c" },
      "NOT_SEALED",
    );
    expect("refused" in draftLayout).toBe(true);
  });
});
