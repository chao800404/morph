import { describe, expect, it } from "vitest";

import { astroDynamicPageAt } from "./astro-dynamic-page";
import { astroRouteRegistry } from "./astro-route-registry";

const routes = (...paths: string[]) =>
  astroRouteRegistry(paths.map((path) => ({ path }))).routes;

describe("astroDynamicPageAt", () => {
  const WORKS = routes(
    "src/pages/index.astro",
    "src/pages/works/index.astro",
    "src/pages/works/[slug].astro",
  );

  it("names the dynamic page of a concrete address, with its parameter", () => {
    const match = astroDynamicPageAt(WORKS, "/works/a");
    expect(match?.route.sourcePath).toBe("src/pages/works/[slug].astro");
    expect(match?.params).toEqual({ slug: "a" });
  });

  it("decodes the address and ignores a trailing slash", () => {
    expect(
      astroDynamicPageAt(WORKS, `/works/${encodeURIComponent("案例二")}/`)
        ?.params,
    ).toEqual({ slug: "案例二" });
    // Decomposed input is compared composed, as slugs are stored (NFC).
    expect(
      astroDynamicPageAt(WORKS, `/works/${encodeURIComponent("e\u0301")}`)
        ?.params,
    ).toEqual({ slug: "\u00e9" });
  });

  it("a static page at the address is that address's page", () => {
    expect(astroDynamicPageAt(WORKS, "/works")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/works/")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/")).toBeNull();
    const withStatic = routes(
      "src/pages/works/[slug].astro",
      "src/pages/works/about.astro",
    );
    expect(astroDynamicPageAt(withStatic, "/works/about")).toBeNull();
    expect(astroDynamicPageAt(withStatic, "/works/a")?.params).toEqual({
      slug: "a",
    });
  });

  it("matches nothing it would have to guess", () => {
    // Another depth.
    expect(astroDynamicPageAt(WORKS, "/works/a/b")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/blog/a")).toBeNull();
    // A rest parameter, and a parameter inside a segment.
    expect(
      astroDynamicPageAt(routes("src/pages/docs/[...path].astro"), "/docs/a"),
    ).toBeNull();
    expect(
      astroDynamicPageAt(routes("src/pages/post-[id].astro"), "/post-1"),
    ).toBeNull();
    // Two dynamic pages for one address.
    expect(
      astroDynamicPageAt(
        routes("src/pages/[kind]/a.astro", "src/pages/works/[slug].astro"),
        "/works/a",
      ),
    ).toBeNull();
    // An endpoint and a Markdown page are not `.astro` pages.
    expect(
      astroDynamicPageAt(routes("src/pages/api/[id].ts"), "/api/1"),
    ).toBeNull();
    // Not an address.
    expect(astroDynamicPageAt(WORKS, "works/a")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/works/%E0%A4%A")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/works/a%2Fb")).toBeNull();
    expect(astroDynamicPageAt(WORKS, "/works/..")).toBeNull();
  });

  it("two parameters are both read", () => {
    expect(
      astroDynamicPageAt(
        routes("src/pages/[lang]/works/[slug].astro"),
        "/zh/works/a",
      )?.params,
    ).toEqual({ lang: "zh", slug: "a" });
  });
});
