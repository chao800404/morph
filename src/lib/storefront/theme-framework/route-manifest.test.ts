// @vitest-environment node
/**
 * The route manifest as untrusted input (design-route-manifest.md sections 2,
 * 4, 5; C2, C4; "PR1: failing tests" 2 and 3): what Core refuses, the
 * evidence key, and the lookups.
 */
import { describe, expect, it } from "vitest";
import {
  isSupportedRouteGenerator,
  nodeById,
  pageAt,
  readRouteManifest,
  RouteManifestVirtualRoutesError,
  ROUTE_MANIFEST_MAX_BYTES,
  ROUTE_MANIFEST_MAX_NODES,
  ROUTE_MANIFEST_SCHEMA,
  routeManifestInputDigest,
  SUPPORTED_ROUTE_GENERATORS,
  type RouteManifestExpectation,
  type StartRouteManifestConfig,
  type ValidatedRouteManifest,
} from "./route-manifest";

const START_VERSION = "1.169.0";
const ASTRO_VERSION = "7.3.5";

const CONFIG: StartRouteManifestConfig = {
  routesDirectory: "src/routes",
  routeFilePrefix: null,
  routeFileIgnorePrefix: "-",
  routeFileIgnorePattern: null,
  routeToken: "route",
  indexToken: "index",
  target: "react",
  customScaffoldingDigest: null,
};

const START_SOURCE = [
  { path: "src/routes/__root.tsx", content: "root" },
  { path: "src/routes/index.tsx", content: "home" },
  { path: "src/routes/shop.tsx", content: "shop layout" },
  { path: "src/routes/shop/index.tsx", content: "shop index" },
  { path: "src/routes/shop/index.lazy.tsx", content: "shop index, lazy" },
  { path: "src/components/Hero.tsx", content: "hero" },
  { path: ".morph/records/route-manifest.json", content: "{}" },
];

const startDigest = (
  overrides: Partial<{
    generatorVersion: string;
    config: StartRouteManifestConfig;
    files: ReadonlyArray<{ path: string; content: string }>;
  }> = {},
) =>
  routeManifestInputDigest({
    framework: "tanstack-start",
    generatorVersion: START_VERSION,
    config: CONFIG,
    files: START_SOURCE,
    ...overrides,
  });

type Json = Record<string, unknown>;

function startManifest(overrides: Json = {}): Json {
  return {
    schema: ROUTE_MANIFEST_SCHEMA,
    framework: "tanstack-start",
    generator: { name: "@tanstack/router-generator", version: START_VERSION },
    config: CONFIG,
    inputDigest: startDigest(),
    status: "ok",
    nodes: [
      {
        id: "__root__",
        fullPath: "/",
        filePath: "src/routes/__root.tsx",
        parentId: null,
        kind: "root",
        virtual: false,
      },
      {
        id: "/",
        fullPath: "/",
        filePath: "src/routes/index.tsx",
        parentId: "__root__",
        kind: "index",
        virtual: false,
      },
      {
        id: "/shop",
        fullPath: "/shop",
        filePath: "src/routes/shop.tsx",
        parentId: "__root__",
        kind: "layout",
        virtual: false,
      },
      {
        id: "/shop/",
        fullPath: "/shop/",
        filePath: "src/routes/shop/index.tsx",
        parentId: "/shop",
        kind: "index",
        virtual: false,
        pieces: { lazy: "src/routes/shop/index.lazy.tsx" },
      },
    ],
    pages: [
      { path: "/", routeId: "/", dynamic: false },
      { path: "/shop", routeId: "/shop/", dynamic: false },
    ],
    ...overrides,
  };
}

const startExpectation = (
  overrides: Partial<RouteManifestExpectation> = {},
): RouteManifestExpectation => ({
  framework: "tanstack-start",
  generatorVersion: START_VERSION,
  inputDigest: startDigest(),
  config: CONFIG,
  sourcePaths: new Set(START_SOURCE.map((file) => file.path)),
  ...overrides,
});

/** The manifest with one node replaced (matched by id) or appended. */
function withNode(node: Json, base: Json = startManifest()): Json {
  const nodes = base.nodes as Json[];
  const at = nodes.findIndex((existing) => existing.id === node.id);
  return {
    ...base,
    nodes:
      at === -1
        ? [...nodes, node]
        : nodes.map((existing, index) =>
            index === at ? { ...existing, ...node } : existing,
          ),
  };
}

const read = (manifest: unknown, expected = startExpectation()) =>
  readRouteManifest(
    typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    expected,
  );

function valid(
  manifest: unknown,
  expected = startExpectation(),
): ValidatedRouteManifest {
  const result = read(manifest, expected);
  if (!result.ok) throw new Error(`${result.code}: ${result.reason}`);
  return result.manifest;
}

const refusal = (code: string) => expect.objectContaining({ ok: false, code });

describe("a Start manifest Core accepts", () => {
  it("is read, and looked up exactly", () => {
    const manifest = valid(startManifest());

    expect(pageAt(manifest, "/shop")).toMatchObject({
      kind: "page",
      page: { path: "/shop", routeId: "/shop/" },
      node: { id: "/shop/", filePath: "src/routes/shop/index.tsx" },
    });
    expect(pageAt(manifest, "/")).toMatchObject({
      kind: "page",
      node: { filePath: "src/routes/index.tsx" },
    });
    // Never folded, trimmed or matched as a pattern.
    for (const path of ["/Shop", "/shop/", "shop", "/shop/x", ""]) {
      expect(pageAt(manifest, path), path).toEqual({ kind: "none" });
    }
    expect(nodeById(manifest, "/shop")).toMatchObject({ kind: "layout" });
    expect(nodeById(manifest, "/nowhere")).toBeNull();
  });

  it("refuses two pages at one path: neither is picked", () => {
    const manifest = valid(
      startManifest({
        pages: [
          { path: "/shop", routeId: "/shop/", dynamic: false },
          { path: "/shop", routeId: "/shop", dynamic: false },
        ],
      }),
    );
    expect(pageAt(manifest, "/shop")).toEqual({
      kind: "ambiguous",
      routeIds: ["/shop/", "/shop"],
    });
  });
});

describe("a manifest Core refuses as ROUTE_MANIFEST_INVALID", () => {
  const cases: Array<[string, unknown]> = [
    ["text that is not JSON", "{ nodes: "],
    ["a JSON array", []],
    ["another schema", startManifest({ schema: "morph.route-manifest/2" })],
    ["a key the schema does not have", startManifest({ trusted: true })],
    ["no nodes", (({ nodes: _nodes, ...rest }) => rest)(startManifest())],
    [
      "a node key the schema does not have",
      withNode({ id: "/shop", editable: true }),
    ],
    [
      "a node kind the schema does not have",
      withNode({ id: "/shop", kind: "page" }),
    ],
    [
      "a status that is neither ok nor an error",
      startManifest({ status: "pending" }),
    ],
    ["a digest that is not a SHA-256", startManifest({ inputDigest: "abc" })],
    [
      "a generator of another name",
      startManifest({ generator: { name: "astro", version: START_VERSION } }),
    ],
    [
      "another framework's manifest",
      { ...startManifest(), framework: "astro", config: undefined },
    ],
    [
      "more nodes than the cap",
      startManifest({
        nodes: [
          ...(startManifest().nodes as Json[]),
          ...Array.from({ length: ROUTE_MANIFEST_MAX_NODES }, (_, index) => ({
            id: `/n${index}`,
            fullPath: `/n${index}`,
            filePath: "src/routes/index.tsx",
            parentId: "__root__",
            kind: "route",
            virtual: false,
          })),
        ],
      }),
    ],
    // File paths (section 5.2).
    [
      "a file path with `..`",
      withNode({ id: "/shop", filePath: "src/routes/../components/Hero.tsx" }),
    ],
    [
      "a file path with a backslash",
      withNode({ id: "/shop", filePath: "src\\routes\\shop.tsx" }),
    ],
    [
      "an absolute file path",
      withNode({ id: "/shop", filePath: "/src/routes/shop.tsx" }),
    ],
    [
      "a file path with an empty segment",
      withNode({ id: "/shop", filePath: "src/routes//shop.tsx" }),
    ],
    [
      "a file outside the routes directory",
      withNode({ id: "/shop", filePath: "src/components/Hero.tsx" }),
    ],
    [
      "a file under .morph/",
      withNode({ id: "/shop", filePath: ".morph/records/route-manifest.json" }),
    ],
    [
      "a file the snapshot does not have",
      withNode({ id: "/shop", filePath: "src/routes/gone.tsx" }),
    ],
    [
      "a piece outside the routes directory",
      withNode({ id: "/shop/", pieces: { lazy: "src/components/Hero.tsx" } }),
    ],
    [
      "a piece the snapshot does not have",
      withNode({ id: "/shop/", pieces: { lazy: "src/routes/gone.lazy.tsx" } }),
    ],
    [
      "a routes directory outside src/",
      startManifest({ config: { ...CONFIG, routesDirectory: "routes" } }),
    ],
    [
      "a routes directory that is src itself",
      startManifest({ config: { ...CONFIG, routesDirectory: "src" } }),
    ],
    [
      "a routes directory under node_modules",
      startManifest({
        config: { ...CONFIG, routesDirectory: "src/node_modules/routes" },
      }),
    ],
    [
      "a routes directory under .morph",
      startManifest({
        config: { ...CONFIG, routesDirectory: "src/.morph/routes" },
      }),
    ],
    [
      "a routes directory with `..`",
      startManifest({
        config: { ...CONFIG, routesDirectory: "src/../routes" },
      }),
    ],
    // The tree.
    [
      "two nodes with one id",
      {
        ...startManifest(),
        nodes: [
          ...(startManifest().nodes as Json[]),
          (startManifest().nodes as Json[])[2],
        ],
      },
    ],
    [
      "no root",
      startManifest({
        nodes: (startManifest().nodes as Json[]).slice(1),
        pages: [],
      }),
    ],
    ["a second root", withNode({ id: "/shop", parentId: null })],
    ["a root that is not the root id", withNode({ id: "/shop", kind: "root" })],
    [
      "a root id with a parent",
      withNode({ id: "__root__", parentId: "/shop" }),
    ],
    [
      "a parent that is not a node",
      withNode({ id: "/shop/", parentId: "/gone" }),
    ],
    [
      "a node that is its own parent",
      withNode({ id: "/shop", parentId: "/shop" }),
    ],
    ["a cycle", withNode({ id: "/shop", parentId: "/shop/" })],
    // Pages.
    [
      "a page whose route is not a node",
      startManifest({
        pages: [{ path: "/shop", routeId: "/gone", dynamic: false }],
      }),
    ],
    [
      "a page that is the root route",
      startManifest({
        pages: [{ path: "/", routeId: "__root__", dynamic: false }],
      }),
    ],
    [
      "a page path that is not a URL path",
      startManifest({
        pages: [{ path: "shop", routeId: "/shop", dynamic: false }],
      }),
    ],
    [
      "an error status that still claims pages",
      startManifest({ status: { error: "boom" } }),
    ],
  ];
  for (const [name, manifest] of cases) {
    it(name, () => {
      expect(read(manifest)).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    });
  }

  it("more bytes than the cap, before anything is parsed", () => {
    const text = JSON.stringify(
      startManifest({
        status: { error: "x".repeat(ROUTE_MANIFEST_MAX_BYTES) },
        pages: [],
      }),
    );
    expect(read(text)).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    // Bytes, not characters.
    const wide = "界".repeat(Math.ceil(ROUTE_MANIFEST_MAX_BYTES / 3) + 1);
    expect(wide.length).toBeLessThan(ROUTE_MANIFEST_MAX_BYTES);
    expect(read(wide)).toMatchObject({
      ok: false,
      code: "ROUTE_MANIFEST_INVALID",
      reason: expect.stringContaining("bytes"),
    });
  });
});

describe("the routes directory and the route config are Core's own, never the manifest's claim", () => {
  // A second tree of real snapshot files, outside the routes directory.
  const OTHER = [
    { path: "src/other/__root.tsx", content: "not the root" },
    { path: "src/other/page.tsx", content: "not a route" },
  ];
  const source = [...START_SOURCE, ...OTHER];
  const expected = startExpectation({
    inputDigest: startDigest({ files: source }),
    sourcePaths: new Set(source.map((file) => file.path)),
  });
  const node = (id: string, filePath: string, root = false) => ({
    id,
    fullPath: root ? "/" : id,
    filePath,
    parentId: root ? null : "__root__",
    kind: root ? "root" : "route",
    virtual: false,
  });

  it("refuses a manifest that carries the current digest and declares another routes directory, whose files exist", () => {
    const forged = startManifest({
      // The digest Core expects for this source: copied, not earned.
      inputDigest: expected.inputDigest,
      config: { ...CONFIG, routesDirectory: "src/other" },
      nodes: [
        node("__root__", "src/other/__root.tsx", true),
        node("/shop", "src/other/page.tsx"),
      ],
      pages: [{ path: "/shop", routeId: "/shop", dynamic: false }],
    });
    expect(read(forged, expected)).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
  });

  it("checks files against Core's routes directory, whatever the manifest declares", () => {
    // The declared config is Core's, and one node is outside Core's directory.
    expect(
      read(
        withNode(
          node("/other", "src/other/page.tsx"),
          startManifest({ inputDigest: expected.inputDigest }),
        ),
        expected,
      ),
    ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    expect(
      read(startManifest({ inputDigest: expected.inputDigest }), expected),
    ).toMatchObject({ ok: true });
  });

  it("refuses any declared option that is not Core's, with the digest unchanged", () => {
    const declared: StartRouteManifestConfig[] = [
      { ...CONFIG, routeFileIgnorePattern: "\\.draft\\." },
      { ...CONFIG, routeFilePrefix: "r-" },
      { ...CONFIG, routeFileIgnorePrefix: "_x" },
      { ...CONFIG, routeToken: "layout" },
      { ...CONFIG, indexToken: { regex: "index", flags: "" } },
      { ...CONFIG, target: "vue" },
      { ...CONFIG, customScaffoldingDigest: "0".repeat(64) },
    ];
    for (const config of declared) {
      expect(read(startManifest({ config })), JSON.stringify(config)).toEqual(
        refusal("ROUTE_MANIFEST_INVALID"),
      );
    }
  });

  it("refuses when Core's own routes directory is not one under src/", () => {
    for (const routesDirectory of [
      "routes",
      "src",
      "src/node_modules/routes",
      "src/.morph/routes",
      "src/../routes",
    ]) {
      const config = { ...CONFIG, routesDirectory };
      expect(
        read(
          startManifest({ config, inputDigest: startDigest({ config }) }),
          startExpectation({ config, inputDigest: startDigest({ config }) }),
        ),
        routesDirectory,
      ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    }
  });

  it("refuses a Start manifest when Core has no route config for it", () => {
    expect(read(startManifest(), startExpectation({ config: null }))).toEqual(
      refusal("ROUTE_MANIFEST_INVALID"),
    );
  });
});

describe("a `__virtual` route config in the routes directory (the generator would execute it)", () => {
  const virtualFiles = [
    "src/routes/__virtual.ts",
    "src/routes/shop/__virtual.mjs",
    "src/routes/deep/er/__virtual.cts",
    "src/routes/__virtual.js",
    // The generator's own test is unanchored: this name matches it too.
    "src/routes/my__virtual.ts",
  ];

  for (const path of virtualFiles) {
    it(`${path}: no evidence key, and no manifest is accepted`, () => {
      const files = [...START_SOURCE, { path, content: "export default []" }];
      const run = () => startDigest({ files });
      expect(run).toThrow(RouteManifestVirtualRoutesError);
      expect(run).toThrow(/^ROUTE_MANIFEST_VIRTUAL_ROUTES: /);
      try {
        run();
      } catch (thrown) {
        expect(thrown).toMatchObject({
          code: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
          files: [path],
        });
      }
      // Whatever digest the caller holds, the snapshot itself is refused.
      const result = read(
        startManifest(),
        startExpectation({
          sourcePaths: new Set(files.map((file) => file.path)),
        }),
      );
      expect(result).toEqual(refusal("ROUTE_MANIFEST_VIRTUAL_ROUTES"));
      expect(result).toMatchObject({ reason: expect.stringContaining(path) });
    });
  }

  it("is only a file of that name inside the routes directory", () => {
    const files = [
      ...START_SOURCE,
      { path: "src/__virtual.ts", content: "" },
      { path: "src/components/__virtual.ts", content: "" },
      { path: "src/routes/__virtual.tsx", content: "" },
      { path: "src/routes/__virtual.ts.txt", content: "" },
      { path: "src/routes/__virtual/index.tsx", content: "" },
    ];
    expect(startDigest({ files })).toMatch(/^[0-9a-f]{64}$/);
    expect(
      read(
        startManifest({ inputDigest: startDigest({ files }) }),
        startExpectation({
          inputDigest: startDigest({ files }),
          sourcePaths: new Set(files.map((file) => file.path)),
        }),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("versions and digests are Core's own, never the manifest's claim", () => {
  it("refuses a generator version Morph does not support, naming it and the supported ones", () => {
    const manifest = startManifest({
      generator: { name: "@tanstack/router-generator", version: "1.999.0" },
    });
    const result = read(
      manifest,
      startExpectation({ generatorVersion: "1.999.0" }),
    );
    expect(result).toEqual(refusal("ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"));
    expect(result).toMatchObject({
      reason: expect.stringMatching(/1\.999\.0.*1\.167\.41.*1\.167\.40/s),
    });
  });

  it("refuses a manifest that reports another version than Core's record", () => {
    // A supported version on both sides, but not the same one.
    expect(
      read(
        startManifest({
          generator: {
            name: "@tanstack/router-generator",
            version: "1.167.40",
          },
        }),
      ),
    ).toEqual(refusal("ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"));
    // An unsupported toolchain cannot pass by reporting a supported version.
    expect(
      read(startManifest(), startExpectation({ generatorVersion: "1.999.0" })),
    ).toEqual(refusal("ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"));
  });

  it("refuses a manifest for another source as stale", () => {
    const other = startDigest({
      files: START_SOURCE.map((file) =>
        file.path === "src/routes/shop.tsx"
          ? { ...file, content: "export const notARoute = 1" }
          : file,
      ),
    });
    expect(
      read(startManifest(), startExpectation({ inputDigest: other })),
    ).toEqual(refusal("ROUTE_MANIFEST_STALE"));
    // Claiming the digest Core expects does not help: the claim is all it is.
    expect(
      read(startManifest({ inputDigest: other }), startExpectation()),
    ).toEqual(refusal("ROUTE_MANIFEST_STALE"));
  });

  it("reports the generator's own error, and offers no pages", () => {
    const result = read(
      startManifest({
        status: {
          error: 'Conflicting configuration paths were found: "/shop"',
        },
        nodes: [],
        pages: [],
      }),
    );
    expect(result).toEqual(refusal("ROUTE_MANIFEST_GENERATOR_ERROR"));
    expect(result).toMatchObject({
      reason: expect.stringContaining("Conflicting configuration paths"),
    });
  });

  it("names the supported generators", () => {
    expect(SUPPORTED_ROUTE_GENERATORS["tanstack-start"]).toEqual({
      name: "@tanstack/router-generator",
      versions: ["1.169.0", "1.167.41", "1.167.40"],
    });
    expect(SUPPORTED_ROUTE_GENERATORS.astro).toEqual({
      name: "astro",
      versions: ["7.5.2", "7.4.4", "7.3.5"],
    });
    expect(isSupportedRouteGenerator("tanstack-start", "1.169.0")).toBe(true);
    expect(isSupportedRouteGenerator("tanstack-start", "1.167.41")).toBe(true);
    expect(isSupportedRouteGenerator("tanstack-start", "1.167.22")).toBe(false);
    expect(isSupportedRouteGenerator("tanstack-start", "7.3.5")).toBe(false);
    expect(isSupportedRouteGenerator("astro", "7.3.5")).toBe(true);
  });
});

describe("the evidence key (C2)", () => {
  const withFile = (path: string, content: string) =>
    START_SOURCE.map((file) => (file.path === path ? { path, content } : file));

  it("is a SHA-256, whatever order the files come in", () => {
    expect(startDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(startDigest({ files: [...START_SOURCE].reverse() })).toBe(
      startDigest(),
    );
  });

  it("changes when a file under the routes directory changes with its path unchanged", () => {
    expect(
      startDigest({
        files: withFile("src/routes/shop.tsx", "export const notARoute = 1"),
      }),
    ).not.toBe(startDigest());
  });

  it("changes when a route file is added, removed or renamed", () => {
    expect(
      startDigest({
        files: [...START_SOURCE, { path: "src/routes/about.tsx", content: "" }],
      }),
    ).not.toBe(startDigest());
    expect(
      startDigest({
        files: START_SOURCE.filter(
          (file) => file.path !== "src/routes/shop.tsx",
        ),
      }),
    ).not.toBe(startDigest());
    // Two files that trade contents are another tree.
    expect(
      startDigest({
        files: withFile("src/routes/index.tsx", "shop layout").map((file) =>
          file.path === "src/routes/shop.tsx"
            ? { ...file, content: "home" }
            : file,
        ),
      }),
    ).not.toBe(startDigest());
  });

  it("does not change with a file outside the routes directory", () => {
    expect(
      startDigest({
        files: withFile("src/components/Hero.tsx", "another hero"),
      }),
    ).toBe(startDigest());
    expect(
      startDigest({
        files: [...START_SOURCE, { path: "src/routes.ts", content: "x" }],
      }),
    ).toBe(startDigest());
  });

  it("changes with every effective generator option, and with the generator version", () => {
    const variants: StartRouteManifestConfig[] = [
      { ...CONFIG, routeFileIgnorePattern: "\\.draft\\." },
      { ...CONFIG, routeFilePrefix: "r-" },
      { ...CONFIG, routeFileIgnorePrefix: "_x" },
      { ...CONFIG, routeToken: "layout" },
      { ...CONFIG, indexToken: { regex: "index|home", flags: "" } },
      { ...CONFIG, target: "solid" },
      { ...CONFIG, customScaffoldingDigest: "0".repeat(64) },
    ];
    const digests = new Set([
      startDigest(),
      startDigest({ generatorVersion: "1.167.40" }),
      ...variants.map((config) => startDigest({ config })),
    ]);
    expect(digests.size).toBe(variants.length + 2);
  });

  it("reads another routes directory's files, not src/routes'", () => {
    const moved = { ...CONFIG, routesDirectory: "src/app/routes" };
    const files = [
      ...START_SOURCE,
      { path: "src/app/routes/__root.tsx", content: "root" },
    ];
    expect(
      startDigest({
        config: moved,
        files: withFile("src/routes/shop.tsx", "x").concat(files.slice(-1)),
      }),
    ).toBe(startDigest({ config: moved, files }));
  });
});

describe("an Astro manifest (C4)", () => {
  const ASTRO_SOURCE = [
    { path: "src/pages/index.astro", content: "home" },
    { path: "src/pages/about.astro", content: "about" },
    { path: "src/pages/[slug].astro", content: "slug" },
    { path: "src/pages/feed.xml.ts", content: "feed" },
    { path: "src/components/Hero.astro", content: "hero" },
  ];
  const astroDigest = () =>
    routeManifestInputDigest({
      framework: "astro",
      generatorVersion: ASTRO_VERSION,
      config: null,
      files: ASTRO_SOURCE,
    });
  const astroNode = (overrides: Json): Json => ({
    parentId: null,
    kind: "page",
    editable: true,
    isPrerendered: true,
    ...overrides,
    fullPath: overrides.id,
  });
  const HOME = astroNode({ id: "/", filePath: "src/pages/index.astro" });
  const ABOUT = astroNode({ id: "/about", filePath: "src/pages/about.astro" });
  const SLUG = astroNode({ id: "/[slug]", filePath: "src/pages/[slug].astro" });
  const FEED = astroNode({
    id: "/feed.xml",
    filePath: "src/pages/feed.xml.ts",
    kind: "endpoint",
  });
  /** An integration's route: its entrypoint is no file of the Theme's. */
  const INJECTED_ABOUT = astroNode({
    id: "/about",
    filePath: "node_modules/some-integration/pages/about.astro",
    editable: false,
  });
  const astroManifest = (nodes: Json[], pages: Json[]): Json => ({
    schema: ROUTE_MANIFEST_SCHEMA,
    framework: "astro",
    generator: { name: "astro", version: ASTRO_VERSION },
    inputDigest: astroDigest(),
    status: "ok",
    nodes,
    pages,
  });
  const astroExpectation: RouteManifestExpectation = {
    framework: "astro",
    generatorVersion: ASTRO_VERSION,
    inputDigest: astroDigest(),
    config: null,
    sourcePaths: new Set(ASTRO_SOURCE.map((file) => file.path)),
  };
  const PAGES = [
    { path: "/", routeId: "/", dynamic: false },
    { path: "/about", routeId: "/about", dynamic: false },
  ];

  it("is a flat list with no root and no parents", () => {
    const manifest = valid(
      astroManifest([HOME, ABOUT, SLUG, FEED], PAGES),
      astroExpectation,
    );
    expect(pageAt(manifest, "/about")).toMatchObject({
      kind: "page",
      node: { filePath: "src/pages/about.astro", editable: true },
    });
    expect(pageAt(manifest, "/feed.xml")).toEqual({ kind: "none" });
    expect(pageAt(manifest, "/anything")).toEqual({ kind: "none" });
  });

  it("refuses a node with a parent: Astro has no root chain", () => {
    expect(
      read(
        astroManifest([HOME, { ...ABOUT, parentId: "/" }], PAGES),
        astroExpectation,
      ),
    ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
  });

  it("keeps Astro's priority order: the first route at a path wins", () => {
    const projectFirst = valid(
      astroManifest([HOME, ABOUT, INJECTED_ABOUT], PAGES),
      astroExpectation,
    );
    expect(pageAt(projectFirst, "/about")).toMatchObject({
      kind: "page",
      node: { filePath: "src/pages/about.astro" },
    });
    expect(nodeById(projectFirst, "/about")).toMatchObject({ editable: true });
  });

  it("an injected route is recorded, is no edit target, and never satisfies a page claim", () => {
    // The integration's route outranks the project's file at the same path:
    // the Theme's own about.astro is not what /about serves.
    const injectedFirst = valid(
      astroManifest([HOME, INJECTED_ABOUT, ABOUT], PAGES),
      astroExpectation,
    );
    expect(pageAt(injectedFirst, "/about")).toMatchObject({
      kind: "not-editable",
      node: { editable: false },
    });
    expect(nodeById(injectedFirst, "/about")).toMatchObject({
      editable: false,
      filePath: "node_modules/some-integration/pages/about.astro",
    });
  });

  it("refuses an editable node that is not a file of the Theme's src/pages/", () => {
    for (const filePath of [
      "node_modules/some-integration/pages/about.astro",
      "src/components/Hero.astro",
      "src/pages/gone.astro",
      "src/pages/../components/Hero.astro",
    ]) {
      expect(
        read(
          astroManifest([HOME, { ...ABOUT, filePath }], PAGES),
          astroExpectation,
        ),
        filePath,
      ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    }
  });

  it("refuses a page that is an endpoint, or no node at all", () => {
    for (const routeId of ["/feed.xml", "/gone"]) {
      expect(
        read(
          astroManifest(
            [HOME, ABOUT, FEED],
            [{ path: "/x", routeId, dynamic: false }],
          ),
          astroExpectation,
        ),
        routeId,
      ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    }
  });

  it("refuses a Start-shaped node, a Start config and an unsupported Astro", () => {
    expect(
      read(astroManifest([{ ...HOME, virtual: false }], []), astroExpectation),
    ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    expect(
      read({ ...astroManifest([HOME], []), config: CONFIG }, astroExpectation),
    ).toEqual(refusal("ROUTE_MANIFEST_INVALID"));
    expect(
      read(
        {
          ...astroManifest([HOME], []),
          generator: { name: "astro", version: "5.16.9" },
        },
        { ...astroExpectation, generatorVersion: "5.16.9" },
      ),
    ).toEqual(refusal("ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"));
  });

  it("keys the evidence on src/pages/", () => {
    const changed = (path: string) =>
      routeManifestInputDigest({
        framework: "astro",
        generatorVersion: ASTRO_VERSION,
        config: null,
        files: ASTRO_SOURCE.map((file) =>
          file.path === path ? { ...file, content: "changed" } : file,
        ),
      });
    expect(changed("src/pages/about.astro")).not.toBe(astroDigest());
    expect(changed("src/components/Hero.astro")).toBe(astroDigest());
  });
});
