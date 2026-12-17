import { describe, expect, it } from "vitest";
import type { ThemeRouteRecord } from "@/lib/storefront/compiler/theme-route-registry";
import { astroRouteRegistry } from "@/lib/storefront/compiler/astro-route-registry";
import {
  previewFrameNavigationAddress,
  previewFrameNavigationRoute,
  previewStructureMatchesRoute,
} from "./preview-structure-route";

describe("previewStructureMatchesRoute", () => {
  it("sets aside a report sent before the preview reached the route", () => {
    // The preview boots on `/`; its first report is the home page's.
    expect(previewStructureMatchesRoute("/", "/aboutus")).toBe(false);
    expect(previewStructureMatchesRoute("/", "/products/$slug")).toBe(false);
  });

  it("accepts the report from the route that is selected", () => {
    expect(previewStructureMatchesRoute("/aboutus", "/aboutus")).toBe(true);
    expect(previewStructureMatchesRoute("/products/$slug", "/products/$slug")).toBe(true);
    // The router spells an index route with a trailing slash; the registry does not.
    expect(previewStructureMatchesRoute("/products/", "/products")).toBe(true);
    expect(previewStructureMatchesRoute("/", undefined)).toBe(true);
  });

  it("takes a report that names no route at its word", () => {
    expect(previewStructureMatchesRoute(undefined, "/aboutus")).toBe(true);
  });
});

describe("previewFrameNavigationRoute", () => {
  const record = (
    path: string,
    overrides: Partial<ThemeRouteRecord> = {},
  ): ThemeRouteRecord => ({
    id: path,
    path,
    sourcePath: `src/routes${path === "/" ? "/index" : path}.tsx`,
    kind: "route",
    dynamic: path.includes("$"),
    routeType: "route",
    isPathless: false,
    isServerOnly: false,
    componentName: null,
    ...overrides,
  });

  it("names the one static page a report names, by the registry's path", () => {
    const about = record("/about");
    const routes = [record("/"), about, record("/__root", { kind: "root" })];
    expect(previewFrameNavigationRoute("/about", routes)).toBe(about);
    // An index route as the router spells it.
    expect(previewFrameNavigationRoute("/about/", routes)).toBe(about);
    expect(previewFrameNavigationRoute("/", routes)?.path).toBe("/");
  });

  it("names nothing the editor could not show as that page", () => {
    const routes = [
      record("/products/$handle"),
      record("/deals", { isPathless: true, routeType: "pathless_layout" }),
      record("/shop", { routeType: "layout" }),
      record("/api", { isServerOnly: true }),
      record("/root-only", { kind: "root" }),
    ];
    for (const path of [
      "/products/$handle",
      "/deals",
      "/shop",
      "/api",
      "/root-only",
      "/nowhere",
    ]) {
      expect(previewFrameNavigationRoute(path, routes), path).toBeNull();
    }
  });

  it("names nothing when two pages claim the path", () => {
    expect(
      previewFrameNavigationRoute("/twice", [
        record("/twice"),
        record("/twice", { sourcePath: "src/routes/twice/index.tsx" }),
      ]),
    ).toBeNull();
  });
});

describe("previewFrameNavigationAddress", () => {
  const astro = astroRouteRegistry(
    [
      "src/pages/index.astro",
      "src/pages/about.astro",
      "src/pages/works/index.astro",
      "src/pages/works/[slug].astro",
      "src/pages/docs/[...rest].astro",
    ].map((path) => ({ path })),
  ).routes;

  it("names a static page by the registry's path on any framework", () => {
    expect(previewFrameNavigationAddress("/about/", astro, "astro")).toBe(
      "/about",
    );
    expect(previewFrameNavigationAddress("/works/", astro, "astro")).toBe(
      "/works",
    );
    expect(previewFrameNavigationAddress("/about", astro, null)).toBe("/about");
  });

  it("names the concrete address of an Astro dynamic page, as the frame spelt it", () => {
    expect(previewFrameNavigationAddress("/works/a", astro, "astro")).toBe(
      "/works/a",
    );
    const encoded = `/works/${encodeURIComponent("案例二")}`;
    expect(previewFrameNavigationAddress(`${encoded}/`, astro, "astro")).toBe(
      encoded,
    );
  });

  it("names nothing for an address no single page is proven for", () => {
    // A rest parameter is not followed (collections v1 PR 3).
    expect(previewFrameNavigationAddress("/docs/a/b", astro, "astro")).toBeNull();
    expect(previewFrameNavigationAddress("/nowhere/a/b", astro, "astro")).toBeNull();
  });

  it("follows a dynamic address on Astro only", () => {
    for (const framework of [null, undefined, "tanstack-start"]) {
      expect(
        previewFrameNavigationAddress("/works/a", astro, framework),
      ).toBeNull();
    }
  });
});
