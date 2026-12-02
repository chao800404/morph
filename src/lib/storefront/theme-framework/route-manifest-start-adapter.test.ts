// @vitest-environment node
/**
 * The Start adapter where the real generator and router cannot take it: a
 * generator result that is not the shape the adapter reads, and a router
 * answer the supported versions do not give for a route's own path. What the
 * adapter does with real ones is route-manifest-start-contract.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { StartRouteManifestConfig } from "./route-manifest";
import {
  RouteManifestShapeError,
  startRouteManifestConfig,
  startRouteManifestFromCrawl,
  type StartCrawlResult,
  type StartCrawlRouteNode,
  type StartRouterRuntime,
} from "./route-manifest-start-adapter";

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

type Match = { routeId: string; _notFound?: boolean; globalNotFound?: boolean };

/**
 * A router that mounts each route under the id it was created with and
 * answers `matchRoutes` from a table.
 */
function fakeRuntime(
  matches: Record<string, Match[]>,
  mountedIdOf: (id: string) => string = (id) => id,
): StartRouterRuntime {
  const routes: Record<
    string,
    { id: string; fullPath: string; addChildren: () => void }
  > = {};
  const route = (id: string) => {
    const mounted = {
      id: mountedIdOf(id),
      fullPath: id,
      addChildren: () => {},
    };
    routes[mounted.id] = mounted;
    return mounted;
  };
  return {
    createRootRoute: () => ({
      id: "__root__",
      fullPath: "/",
      addChildren: () => {},
    }),
    createFileRoute: (id) => () => ({ update: () => route(id) }),
    createMemoryHistory: () => ({}),
    createRouter: () => ({
      routesById: routes,
      matchRoutes: (pathname) => matches[pathname] ?? [{ routeId: "__root__" }],
    }),
  };
}

const node = (
  routePath: string,
  filePath: string,
  extra: Partial<StartCrawlRouteNode> = {},
): StartCrawlRouteNode => ({
  routePath,
  filePath,
  path: routePath,
  cleanedPath: routePath,
  _fsRouteType: "static",
  ...extra,
});

const crawlOf = (routeNodes: StartCrawlRouteNode[]): StartCrawlResult => ({
  rootRouteNode: {
    filePath: "__root.tsx",
    routePath: "/__root",
    _fsRouteType: "__root",
  },
  acc: { routeNodes, routePiecesByPath: {} },
});

const adapt = (
  crawl: StartCrawlResult | undefined,
  runtime: StartRouterRuntime,
  error: string | null = null,
) =>
  startRouteManifestFromCrawl({
    generatorVersion: "1.167.21",
    config: CONFIG,
    inputDigest: "0".repeat(64),
    crawl,
    error,
    runtime,
  });

describe("the page at a route's own path is what the router answers", () => {
  const crawl = crawlOf([
    node("/shop", "shop.tsx"),
    node("/about", "about.tsx"),
  ]);

  it("records the route the router ends on", () => {
    const manifest = adapt(
      crawl,
      fakeRuntime({
        "/shop": [{ routeId: "__root__" }, { routeId: "/shop" }],
        "/about": [{ routeId: "__root__" }, { routeId: "/about" }],
      }),
    );
    expect(manifest.status).toBe("ok");
    expect(manifest.pages).toEqual([
      { path: "/about", routeId: "/about", dynamic: false },
      { path: "/shop", routeId: "/shop", dynamic: false },
    ]);
  });

  it.each([
    ["_notFound (router-core 1.171.35 and later)", { _notFound: true }],
    ["globalNotFound (earlier routers)", { globalNotFound: true }],
  ])("records nothing where a match is the router's global not-found, whatever the leaf: %s", (_name, mark) => {
    const manifest = adapt(
      crawl,
      fakeRuntime({
        "/shop": [
          { routeId: "__root__", ...mark },
          { routeId: "/shop" },
        ],
        "/about": [{ routeId: "__root__" }, { routeId: "/about" }],
      }),
    );
    expect(manifest.pages).toEqual([
      { path: "/about", routeId: "/about", dynamic: false },
    ]);
  });

  it("records nothing where only the root matches", () => {
    expect(adapt(crawl, fakeRuntime({})).pages).toEqual([]);
  });

  it("probes a param with a value, and lists the route under its pattern", () => {
    const asked: string[] = [];
    const runtime = fakeRuntime({});
    const manifest = adapt(
      crawlOf([
        node("/products/$handle", "products/$handle.tsx"),
        node("/docs/{-$lang}/", "docs/{-$lang}/index.tsx"),
        node("/files/$", "files/$.tsx"),
      ]),
      {
        ...runtime,
        createRouter: (options) => ({
          ...runtime.createRouter(options),
          matchRoutes: (pathname) => {
            asked.push(pathname);
            return [{ routeId: "__root__" }, { routeId: "/leaf" }];
          },
        }),
      },
    );
    expect(asked.sort()).toEqual([
      "/docs/morph-route-probe/",
      "/files/morph-route-probe",
      "/products/morph-route-probe",
    ]);
    expect(manifest.pages.map((page) => [page.path, page.dynamic])).toEqual([
      ["/docs/{-$lang}", true],
      ["/files/$", true],
      ["/products/$handle", true],
    ]);
  });
});

describe("a run the generator refused", () => {
  it("records the error and claims nothing from the crawl", () => {
    const manifest = adapt(
      crawlOf([
        node("/shop/", "shop/index.tsx"),
        node("/shop/", "shop.index.tsx"),
      ]),
      fakeRuntime({}),
      "Conflicting configuration paths were found",
    );
    expect(manifest).toMatchObject({
      status: { error: "Conflicting configuration paths were found" },
      nodes: [],
      pages: [],
    });
  });
});

describe("a generator result the adapter does not know throws ROUTE_MANIFEST_SHAPE", () => {
  const shape = (run: () => unknown) => {
    expect(run).toThrow(RouteManifestShapeError);
    expect(run).toThrow(/^ROUTE_MANIFEST_SHAPE: /);
  };

  it("no crawl result from a run that did not throw", () => {
    shape(() => adapt(undefined, fakeRuntime({})));
  });

  it("a crawl result with no accumulator", () => {
    shape(() =>
      adapt(
        { rootRouteNode: crawlOf([]).rootRouteNode } as never,
        fakeRuntime({}),
      ),
    );
  });

  for (const field of [
    "routePath",
    "path",
    "cleanedPath",
    "filePath",
  ] as const) {
    it(`a route node with no ${field}`, () => {
      const broken = { ...node("/shop", "shop.tsx"), [field]: undefined };
      shape(() => adapt(crawlOf([broken]), fakeRuntime({})));
    });
  }

  it("a parent that is not one of the crawled routes", () => {
    const stray = node("/shop", "shop.tsx");
    shape(() =>
      adapt(
        crawlOf([node("/shop/item", "shop/item.tsx", { parent: stray })]),
        fakeRuntime({}),
      ),
    );
  });

  it("a route the router mounts under another id than the generator's", () => {
    shape(() =>
      adapt(
        crawlOf([node("/shop", "shop.tsx")]),
        fakeRuntime({}, (id) => `${id}/`),
      ),
    );
  });
});

describe("the effective generator config", () => {
  const effective = {
    routesDirectory: "/work/theme/src/routes",
    routeFileIgnorePrefix: "-",
    routeToken: "route",
    indexToken: "index",
    target: "react",
  };

  it("is the route-deciding options, with the routes directory relative to the workspace", () => {
    expect(startRouteManifestConfig(effective, "/work/theme")).toEqual(CONFIG);
    expect(
      startRouteManifestConfig(
        {
          ...effective,
          routesDirectory: "C:\\work\\theme\\src\\app\\routes",
          routeFilePrefix: "r-",
          routeFileIgnorePattern: "\\.draft\\.",
          routeToken: /layout|route/i,
          indexToken: { regex: "index|home" },
          // Shapes the written tree only.
          quoteStyle: "double",
          generatedRouteTree: "/work/theme/src/routeTree.gen.ts",
        },
        "C:\\work\\theme\\",
      ),
    ).toEqual({
      ...CONFIG,
      routesDirectory: "src/app/routes",
      routeFilePrefix: "r-",
      routeFileIgnorePattern: "\\.draft\\.",
      routeToken: { regex: "layout|route", flags: "i" },
      indexToken: { regex: "index|home", flags: "" },
    });
  });

  it("digests the scaffolding templates an empty route file is filled from", () => {
    const digestOf = (customScaffolding: unknown) =>
      startRouteManifestConfig(
        { ...effective, customScaffolding },
        "/work/theme",
      ).customScaffoldingDigest;
    expect(digestOf(undefined)).toBeNull();
    expect(digestOf({})).toBeNull();
    expect(digestOf({ routeTemplate: "a" })).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf({ routeTemplate: "a" })).not.toBe(
      digestOf({ lazyRouteTemplate: "a" }),
    );
  });

  it("refuses what makes the routes depend on code outside the routes directory", () => {
    for (const extra of [
      { virtualRouteConfig: "./routes.ts" },
      { plugins: [{ name: "x" }] },
    ]) {
      expect(() =>
        startRouteManifestConfig({ ...effective, ...extra }, "/work/theme"),
      ).toThrow(RouteManifestShapeError);
    }
    // An empty plugin list is the generator's default.
    expect(
      startRouteManifestConfig({ ...effective, plugins: [] }, "/work/theme"),
    ).toEqual(CONFIG);
  });

  it("refuses a config it cannot read", () => {
    for (const broken of [
      { ...effective, routesDirectory: "/elsewhere/src/routes" },
      { ...effective, routesDirectory: undefined },
      { ...effective, routeToken: 7 },
      { ...effective, target: "svelte" },
      { ...effective, routeFilePrefix: 7 },
    ]) {
      expect(() => startRouteManifestConfig(broken, "/work/theme")).toThrow(
        RouteManifestShapeError,
      );
    }
  });
});
