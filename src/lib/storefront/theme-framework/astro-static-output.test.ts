import { staticFrontmatter } from "./astro-static-source";
import { describe, expect, it } from "vitest";
import {
  SEALED_CASES,
  astroConfig,
  collectionThemeFiles,
  sealedSnapshot,
} from "./astro-native-prerender.fixtures";
import {
  isAdapterlessAllStaticAstroCandidate,
  staticAstroConfig,
} from "./astro-static-output";
import { astroRouteRegistry } from "../compiler/astro-route-registry";
import {
  astroStaticPagePaths,
  matchesAstroDynamicTemplate,
} from "../compiler/astro-static-page-paths";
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

describe("a static Astro config with a page rendered on demand", () => {
  const config = astroConfig().replace('"server"', '"static"');
  const isStatic = (path: string, content: string) =>
    staticAstroConfig([
      { path: "astro.config.mjs", content: config },
      { path: "src/pages/index.astro", content: "<p>home</p>" },
      { path, content },
    ]);
  const onDemand = "export const prerender = false;\n";

  it.each([
    ["src/pages/search.astro", `---\n${onDemand}---\n<p>search</p>`],
    ["src/pages/api/contact.ts", `${onDemand}export const POST = () => new Response();`],
  ])("is a Worker build, as Astro builds it: %s", (path, content) => {
    expect(isStatic(path, content)).toBe(false);
  });

  it.each([
    ["src/pages/about.astro", "---\nexport const prerender = true;\n---\n<p>about</p>"],
    ["src/pages/_parts/draft.astro", `---\n${onDemand}---\n<p>not a route</p>`],
    ["src/lib/notes.ts", onDemand],
  ])("stays a static build with %s", (path, content) => {
    expect(isStatic(path, content)).toBe(true);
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
  it("reads typed prerender values without trusting the type alone", () => {
    expect(staticFrontmatter("export const prerender = true as const")).toBe(true);
    expect(staticFrontmatter("export const prerender = false as true")).toBe(false);
    expect(staticFrontmatter("export const prerender = flag as true")).toBe(false);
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

  const DYNAMIC_PAGE =
    "---\nexport function getStaticPaths() { return []; }\n---\n<p />\n";
  const withPages = (...paths: string[]) =>
    staticCollectionFiles(
      paths.map((path) => ({ path, content: DYNAMIC_PAGE })),
    );

  it.each([
    "src/pages/docs/[...slug].astro",
    "src/pages/works2/[slug]-x.astro",
    "src/pages/works2/pre-[slug].astro",
    "src/pages/works2/[a][b].astro",
    "src/pages/api/[id].ts",
  ])("still refuses the rest, mixed or endpoint route %s", (path) => {
    expect(() =>
      astroStaticPagePaths(withPages(path), { cases: [...SEALED_CASES] }),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
  });

  it("admits a named-param route that is not a collection route, with the pages one build emitted", () => {
    const files = withPages(
      "src/pages/posts/[id].astro",
      "src/pages/blog/[year]/[slug].astro",
    );
    const sealed = { cases: [...SEALED_CASES] };
    // Before the build nothing is known of such a route's pages.
    expect(astroStaticPagePaths(files, sealed).sort()).toEqual(
      ["/plain", "/works", "/works/a", "/works/案例二"].sort(),
    );
    expect(
      astroStaticPagePaths(files, sealed, [
        "/posts/hello",
        "/blog/2026/清水模",
      ]).sort(),
    ).toEqual(
      [
        "/plain",
        "/works",
        "/works/a",
        "/works/案例二",
        "/posts/hello",
        "/blog/2026/清水模",
      ].sort(),
    );
  });

  it.each([
    // No template of the Theme has this shape.
    "/rogue/page",
    "/posts",
    "/posts/a/b",
    "/blog/2026",
    // A literal segment is matched exactly, never folded.
    "/Posts/hello",
    // One plain NFC segment per param.
    "/posts/",
    "/posts/hello/",
    "/posts/a.html",
    "/posts/.hidden",
    "/posts/a%2Fb",
    "/posts/cafe\u0301",
    "posts/hello",
  ])("refuses the emitted page %s", (page) => {
    const files = withPages(
      "src/pages/posts/[id].astro",
      "src/pages/blog/[year]/[slug].astro",
    );
    expect(() =>
      astroStaticPagePaths(files, { cases: [...SEALED_CASES] }, [page]),
    ).toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: /);
  });

  it("refuses an emitted page that collides with a static page or another emitted page, folded as slugs are", () => {
    const files = withPages("src/pages/[page].astro", "src/pages/posts/[id].astro");
    const sealed = { cases: [] };
    for (const pages of [
      ["/plain"],
      ["/PLAIN"],
      ["/works"],
      ["/404"],
      ["/index"],
      ["/posts/STRASSE", "/posts/straße"],
      ["/posts/a", "/posts/a"],
    ]) {
      expect(() => astroStaticPagePaths(files, sealed, pages)).toThrow(
        /^ASTRO_STATIC_UNREGISTERED_HTML: /,
      );
    }
    expect(
      astroStaticPagePaths(files, sealed, ["/about", "/posts/straße"]).sort(),
    ).toEqual(["/plain", "/works", "/about", "/posts/straße"].sort());
  });

  it("keeps a collection route's pages exactly its sealed entries, whatever another template would match", () => {
    // `/[section]/[slug]` also matches `/works/draft-c`.
    const files = withPages("src/pages/[section]/[slug].astro");
    const sealed = { cases: [...SEALED_CASES] };
    expect(() =>
      astroStaticPagePaths(files, sealed, ["/works/draft-c"]),
    ).toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: \/works\/draft-c$/);
    // Nor a case variant of the collection's own segment: paths fold when
    // they are compared everywhere else, and a host may serve them folded.
    for (const page of ["/Works/draft-c", "/WORKS/a", "/works/A"]) {
      expect(() => astroStaticPagePaths(files, sealed, [page])).toThrow(
        /^ASTRO_STATIC_UNREGISTERED_HTML: /,
      );
    }
    expect(astroStaticPagePaths(files, sealed, ["/news/first"])).toContain(
      "/news/first",
    );
  });

  it("refuses two dynamic pages of one shape", () => {
    expect(() =>
      astroStaticPagePaths(
        withPages("src/pages/posts/[id].astro", "src/pages/posts/[slug].astro"),
      ),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
    // A second file in the place of a collection route would widen it.
    expect(() =>
      astroStaticPagePaths(withPages("src/pages/works/[id].astro")),
    ).toThrow(/ASTRO_STATIC_ROUTE_UNSUPPORTED/);
  });

  it("keeps a declared collection path for its proven route alone", () => {
    // Declared at /works/[slug], but nothing loads it with morphLoader.
    const unproven = (extra: string[]) =>
      withPages(...extra).map((file) =>
        file.path === "src/content.config.ts"
          ? { ...file, content: "export const collections = {};\n" }
          : file,
      );
    expect(() => astroStaticPagePaths(unproven([]))).toThrow(
      /ASTRO_STATIC_ROUTE_UNSUPPORTED: src\/pages\/works\/\[slug\]\.astro/,
    );
    // Nor may another template emit a page under it.
    const files = unproven(["src/pages/[section]/[slug].astro"]).filter(
      (file) => file.path !== "src/pages/works/[slug].astro",
    );
    expect(() =>
      astroStaticPagePaths(files, { cases: [] }, ["/works/a"]),
    ).toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: \/works\/a$/);
  });

  it("holds a static release to 500 pages and says how many the build had", () => {
    const files = withPages("src/pages/posts/[id].astro");
    // `/plain` and `/works` are the Theme's two static pages.
    const emitted = (count: number) =>
      Array.from({ length: count }, (_, index) => `/posts/p-${index}`);
    expect(astroStaticPagePaths(files, { cases: [] }, emitted(500))).toHaveLength(
      502,
    );
    expect(() => astroStaticPagePaths(files, { cases: [] }, emitted(501))).toThrow(
      /^ASTRO_STATIC_PAGE_LIMIT_EXCEEDED: The dynamic routes of a fully static site can make at most 500 pages, and this build made 501\./,
    );
    // The cap is on the pages named-param templates emit. Static pages and
    // sealed collection entries are not counted: a collection keeps its own
    // limits, and a collection-only Theme is as it was.
    const manyCases = {
      cases: Array.from({ length: 600 }, (_, index) => ({
        slug: `c-${index}`,
        data: {},
      })),
    };
    expect(astroStaticPagePaths(staticCollectionFiles(), manyCases)).toHaveLength(
      602,
    );
    expect(astroStaticPagePaths(files, manyCases, emitted(500))).toHaveLength(
      1102,
    );
  });

  it("matches a layout read to a template by the page rule: one plain NFC segment per param", () => {
    const content = (brand: string) =>
      ({ slots: { header: { brand } } }) as never;
    const sealed = {
      content: {},
      unavailable: {},
      scoped: {
        page: {},
        layout: {},
        layoutTemplates: { "/posts/[id]": content("POSTS") },
      },
    };
    for (const segment of [
      "hello",
      "清水模",
      "a_b",
      "2026-12-17",
      "a.b",
      ".hidden",
      "_a",
      "a b",
      "a%2Fb",
      "cafe\u0301",
      "caf\u00e9",
      "[id]",
      "",
    ]) {
      const page = "/posts/" + segment;
      const answer = answerSealedScopedRead(
        sealed,
        {
          scope: "layout",
          layout: "default",
          // As Astro.url.pathname has it.
          path: "/posts/" + encodeURIComponent(segment),
        },
        "NOT_SEALED",
      );
      expect("content" in answer, page).toBe(
        matchesAstroDynamicTemplate(page, "/posts/[id]"),
      );
    }
    // A segment that is not a URL path segment at all.
    expect(
      answerSealedScopedRead(
        sealed,
        { scope: "layout", layout: "default", path: "/posts/%E6" },
        "NOT_SEALED",
      ),
    ).toEqual({ refused: "NOT_SEALED" });
  });

  it("picks the template with the most literal segments, then by name, whatever order they were sealed in", () => {
    const content = (brand: string) =>
      ({ slots: { header: { brand } } }) as never;
    const templates = {
      "/[a]/[b]": content("GENERIC"),
      "/posts/[id]": content("POSTS"),
      "/[section]/first": content("SECTION-FIRST"),
    };
    for (const entries of [
      Object.entries(templates),
      Object.entries(templates).reverse(),
    ]) {
      const sealed = {
        content: {},
        unavailable: {},
        scoped: {
          page: {},
          layout: {},
          layoutTemplates: Object.fromEntries(entries),
        },
      };
      const read = (path: string) =>
        answerSealedScopedRead(
          sealed,
          { scope: "layout", layout: "default", path },
          "NOT_SEALED",
        );
      expect(read("/posts/x")).toEqual({ content: content("POSTS") });
      expect(read("/news/x")).toEqual({ content: content("GENERIC") });
      // Two templates with one literal segment each: the first by name.
      expect(read("/posts/first")).toEqual({ content: content("SECTION-FIRST") });
    }
  });

  it("refuses a layout read under a template whose layout could not be sealed, with that reason", () => {
    const sealed = {
      content: {},
      // A static route's own reason is by path, never read as a template.
      unavailable: { "/news/[id]": "NOT-A-TEMPLATE" },
      unavailableTemplates: { "/posts/[id]": "SSG_TEMPLATE_REASON" },
      scoped: { page: {}, layout: {} },
    };
    const read = (path: string) =>
      answerSealedScopedRead(
        sealed,
        { scope: "layout", layout: "default", path },
        "NOT_SEALED",
      );
    expect(read("/posts/a")).toEqual({ refused: "SSG_TEMPLATE_REASON" });
    expect(read("/news/a")).toEqual({ refused: "NOT_SEALED" });
    expect(
      answerSealedScopedRead(
        sealed,
        { scope: "page", path: "/posts/a" },
        "NOT_SEALED",
      ),
    ).toEqual({ refused: "NOT_SEALED" });
  });

  it("seals a template's layout for a server-mode Theme's prerendered pages too", async () => {
    // output: "server", with an on-demand page and a rest route beside it.
    const files = collectionThemeFiles({
      extra: [
        { path: "src/pages/posts/[id].astro", content: DYNAMIC_PAGE },
        { path: "src/pages/docs/[...rest].astro", content: DYNAMIC_PAGE },
      ],
    });
    const sealed = await createNativePrerenderContent(
      sealedSnapshot([]) as never,
      astroRouteRegistry(files),
      { files },
    );
    expect(Object.keys(sealed.scoped?.layoutTemplates ?? {})).toEqual([
      "/posts/[id]",
    ]);
    expect(sealed.unavailableTemplates).toBeUndefined();
    expect(
      "content" in
        answerSealedScopedRead(
          sealed,
          { scope: "layout", layout: "default", path: "/posts/a" },
          "NOT_SEALED",
        ),
    ).toBe(true);
    for (const read of [
      { scope: "page", path: "/posts/a" },
      { scope: "layout", layout: "default", path: "/docs/a/b" },
      { scope: "layout", layout: "default", path: "/docs/a" },
    ] as const) {
      expect(answerSealedScopedRead(sealed, read, "NOT_SEALED")).toEqual({
        refused: "NOT_SEALED",
      });
    }
  });

  it("answers a layout read under a named-param template with that template's sealed layout, and nothing else", async () => {
    const files = withPages(
      "src/pages/posts/[id].astro",
      "src/pages/誌/[year]/[slug].astro",
    );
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
                enabled: true,
                props: { brand: "TEMPLATE-LAYOUT-BRAND" },
              },
            ],
          },
        },
      ],
    };
    const sealed = await createNativePrerenderContent(
      snapshot as never,
      astroRouteRegistry(files),
      { files },
    );
    expect(Object.keys(sealed.scoped?.layoutTemplates ?? {}).sort()).toEqual([
      "/%E8%AA%8C/[year]/[slug]",
      "/posts/[id]",
    ]);
    const layoutRead = (path: string) =>
      answerSealedScopedRead(
        sealed,
        { scope: "layout", layout: "default", path },
        "NOT_SEALED",
      );
    for (const path of [
      "/posts/hello",
      "/posts/%E6%B8%85%E6%B0%B4%E6%A8%A1",
      "/%E8%AA%8C/2026/first",
    ]) {
      const answer = layoutRead(path);
      expect("content" in answer && JSON.stringify(answer.content)).toContain(
        "TEMPLATE-LAYOUT-BRAND",
      );
    }
    // The page-only and merged reads of such a path stay refused: it has no
    // Page Document, and no static page's is answered in its place.
    expect(
      answerSealedScopedRead(
        sealed,
        { scope: "page", path: "/posts/hello" },
        "NOT_SEALED",
      ),
    ).toEqual({ refused: "NOT_SEALED" });
    expect(answerSealedContentRead(sealed, "/posts/hello")).toEqual({
      refused: expect.stringMatching(/^NATIVE_PRERENDER_PATH_NOT_SEALED: /),
    });
    // No fallback for a path of no template's shape.
    for (const path of [
      "/unrelated/hello",
      "/posts",
      "/posts/",
      "/posts/a/b",
      "/Posts/hello",
      "/posts/[id]/x",
      "/%E8%AA%8C/2026",
    ]) {
      expect(layoutRead(path)).toEqual({ refused: "NOT_SEALED" });
    }
  });

  it("seals no template layout for a Theme without such a route", async () => {
    const files = staticCollectionFiles();
    const sealed = await createNativePrerenderContent(
      sealedSnapshot([]) as never,
      astroRouteRegistry(files),
      { files },
    );
    expect(sealed.scoped && "layoutTemplates" in sealed.scoped).toBe(false);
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

it("recognizes typed static output without trusting computed output", () => {
  const source = 'import type { AstroUserConfig } from "astro";\n' +
    astroConfig().replace('"server"', '"static" as const').replace("});", "} satisfies AstroUserConfig);");
  const check = (content: string) =>
    staticAstroConfig([{ path: "astro.config.mts", content }]);
  expect(check(source)).toBe(true);
  expect(check(source.replace('"static" as const', 'mode as "static"'))).toBe(false);
});

describe("adapterless all-static Astro candidate detection", () => {
  const staticFiles = (
    config = `import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";
export default defineConfig({
  site: "https://example.com",
  image: { domains: ["images.unsplash.com"] },
  integrations: [starlight({ title: "Docs" }), mdx(), sitemap()],
  vite: { plugins: [tailwindcss()] },
  fonts: [{ name: "Mono", cssVariable: "--font-mono" }],
});
`,
    extra: readonly { path: string; content: string }[] = [],
  ) => [
    { path: "package.json", content: JSON.stringify({ name: "site", type: "module" }) },
    { path: "astro.config.mjs", content: config },
    { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
    { path: "src/pages/favicon.ico.ts", content: "export const GET = () => new Response();" },
    { path: "src/pages/docs/[...slug].astro", content: "<p>Doc</p>" },
    ...extra,
  ];

  it("recognizes a dist-only Workers config without discarding server behavior", () => {
    const eligible = (extra: Record<string, unknown>, directory = "./dist") =>
      isAdapterlessAllStaticAstroCandidate(staticFiles(undefined, [
        {
          path: "package-lock.json",
          content: JSON.stringify({ packages: { "node_modules/astro": { version: "7.3.1" } } }),
        },
        {
          path: "wrangler.jsonc",
          content: JSON.stringify({ assets: { directory, not_found_handling: "404-page" }, ...extra }),
        },
      ]));
    expect(eligible({})).toBe(true);
    expect(eligible({ main: "src/worker.ts" })).toBe(false);
    expect(eligible({ vars: { A: "a" } })).toBe(false);
    expect(eligible({ assets: { directory: "./dist", run_worker_first: true } })).toBe(false);
    expect(eligible({}, "../other")).toBe(false);
  });

  it("accepts adapterless static sites with integrations, endpoints, fonts, and rest routes", () => {
    expect(isAdapterlessAllStaticAstroCandidate(staticFiles())).toBe(true);
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(
          `import { defineConfig } from "astro/config";
export default defineConfig({ output: "static", redirects: {} });`,
        ),
      ),
    ).toBe(true);
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(
          `import { defineConfig } from "astro/config";
export default defineConfig({ adapter: undefined, output: "static" as const });`,
        ).map((file) =>
          file.path === "astro.config.mjs"
            ? { ...file, path: "astro.config.ts" }
            : file,
        ),
      ),
    ).toBe(true);
  });

  it("refuses explicit adapters, server output, redirects, and unverifiable configs", () => {
    for (const config of [
      astroConfig().replace('"server"', '"static"'),
      `import { defineConfig } from "astro/config";
import node from "@astrojs/node";
export default defineConfig({ adapter: node({ mode: "standalone" }) });`,
      `import { defineConfig } from "astro/config";
export default defineConfig({ output: "server" });`,
      `import { defineConfig } from "astro/config";
export default defineConfig({ redirects: { "/old": "/new" } });`,
      `import { defineConfig } from "astro/config";
const extra = {};
export default defineConfig({ ...extra });`,
      `import { defineConfig } from "astro/config";
const key = "adapter";
export default defineConfig({ [key]: null });`,
      `import { defineConfig } from "astro/config";
const cfg = { site: "https://example.com" };
export default defineConfig(cfg);`,
      `export default defineConfig({`,
    ]) {
      expect(isAdapterlessAllStaticAstroCandidate(staticFiles(config)), config).toBe(false);
    }
  });

  it("refuses dynamic routes, Server Islands, Actions, session middleware, Worker configs, and Pages Functions", () => {
    const cases: readonly [string, readonly { path: string; content: string }[]][] = [
      ["prerender = false", [{ path: "src/pages/live.astro", content: "---\nexport const prerender = false;\n---\n<p>live</p>" }]],
      ["src/actions/index.ts", [{ path: "src/actions/index.ts", content: "export const server = {};" }]],
      ["src/actions.ts", [{ path: "src/actions.ts", content: "export const server = {};" }]],
      ["server:defer in astro", [{ path: "src/pages/index.astro", content: "<Widget server:defer />" }]],
      ["server:defer in mdx", [{ path: "src/content/docs/a.mdx", content: "<Widget server:defer />" }]],
      ["session middleware", [{ path: "src/middleware.ts", content: "export const onRequest = (ctx, next) => { ctx.session?.get('a'); return next(); };" }]],
      ["cloudflare.config.ts", [{ path: "cloudflare.config.ts", content: "export default {};" }]],
      ["wrangler.jsonc", [{ path: "wrangler.jsonc", content: "{}" }]],
      ["wrangler.json", [{ path: "wrangler.json", content: "{}" }]],
      ["wrangler.toml", [{ path: "wrangler.toml", content: 'name = "x"' }]],
      [
        "pages functions",
        [
          { path: "wrangler.toml", content: 'name = "x"\ncompatibility_date = "2026-03-27"\npages_build_output_dir = "dist"\n' },
          { path: "functions/api/hello.ts", content: "export const onRequest = () => new Response('hi');" },
        ],
      ],
    ];
    for (const [label, extra] of cases) {
      expect(
        isAdapterlessAllStaticAstroCandidate(
          staticFiles(undefined, extra).filter(
            (file, index, all) =>
              all.map((other) => other.path).lastIndexOf(file.path) === index,
          ),
        ),
        label,
      ).toBe(false);
    }
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles().filter((file) => file.path !== "astro.config.mjs"),
      ),
    ).toBe(false);
    expect(
      isAdapterlessAllStaticAstroCandidate([
        ...staticFiles(),
        { path: "astro.config.ts", content: "export default {};" },
      ]),
    ).toBe(false);
    // Dynamic API endpoint with prerender = false must never downgrade to static.
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(undefined, [
          {
            path: "src/pages/api/submit.ts",
            content: "export const prerender = false;\nexport const POST = () => new Response('ok');",
          },
        ]),
      ),
    ).toBe(false);
    // Session config or Astro.session usage must never downgrade to static.
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(`import { defineConfig } from "astro/config";
export default defineConfig({ session: { driver: "memory" } });`),
      ),
    ).toBe(false);
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(`import { defineConfig } from "astro/config";
export default defineConfig({ session: false });`),
      ),
    ).toBe(true);
    expect(
      isAdapterlessAllStaticAstroCandidate(
        staticFiles(undefined, [
          {
            path: "src/pages/profile.astro",
            content: "---\nconst user = await Astro.session?.get('user');\n---\n<p>{user}</p>",
          },
        ]),
      ),
    ).toBe(false);
  });
});
