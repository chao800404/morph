import { describe, expect, it } from "vitest";
import {
  mappedRoutePathProblem,
  normalizeMappedRoutePath,
  resolveSubdomainMapping,
  routePathsOverlap,
  type SubdomainMapping,
} from "./subdomain-mapping";

const mappings: SubdomainMapping[] = [
  { hostname: "member.example.com", routePath: "/member" },
  { hostname: "docs.example.com", routePath: "/help/docs" },
];
const none = { kind: "none" };

describe("normalizeMappedRoutePath", () => {
  it("trims and drops trailing slashes, keeping case", () => {
    expect(normalizeMappedRoutePath("  /Member/ ")).toBe("/Member");
    expect(normalizeMappedRoutePath("/a/b//")).toBe("/a/b");
    expect(normalizeMappedRoutePath("/")).toBe("/");
  });
});

describe("mappedRoutePathProblem", () => {
  it.each(["/member", "/help/docs", "/a-b/c_d/e.f", "/apiary", "/administrators"])(
    "accepts %s",
    (path) => {
      expect(mappedRoutePathProblem(path)).toBeNull();
    },
  );

  it.each([
    "",
    "/",
    "member",
    "/member/",
    "/a//b",
    "/a/../b",
    "/a/./b",
    "/a?x=1",
    "/a#b",
    "/a%2Fb",
    "/a b",
    "/a\\b",
    "/$id",
    "/[slug]",
    "/__morph",
    "/__morph/api",
    "/__MORPH/api",
    "/_morph",
    "/_morph/content",
    "/api",
    "/api/store",
    "/API/x",
    "/admin",
    "/admin/users",
    "/dashboard",
    "/dashboard/settings",
    `/${"a".repeat(300)}`,
  ])("refuses %j", (path) => {
    expect(mappedRoutePathProblem(path)).toEqual(expect.any(String));
  });
});

describe("routePathsOverlap", () => {
  it("is true for equal paths and for a path inside the other's subtree", () => {
    expect(routePathsOverlap("/member", "/member")).toBe(true);
    expect(routePathsOverlap("/member", "/member/orders")).toBe(true);
    expect(routePathsOverlap("/member/orders", "/member")).toBe(true);
  });
  it("is false for siblings and for a shared name prefix", () => {
    expect(routePathsOverlap("/member", "/members")).toBe(false);
    expect(routePathsOverlap("/a/b", "/a/c")).toBe(false);
  });
});

describe("resolveSubdomainMapping", () => {
  describe("on the mapped subdomain", () => {
    it("rewrites the root to the mapped route", () => {
      expect(resolveSubdomainMapping("member.example.com", "/", mappings)).toEqual({
        kind: "rewrite",
        path: "/member",
      });
    });

    it("rewrites the whole subtree", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/orders/42", mappings),
      ).toEqual({ kind: "rewrite", path: "/member/orders/42" });
      expect(
        resolveSubdomainMapping("docs.example.com", "/intro", mappings),
      ).toEqual({ kind: "rewrite", path: "/help/docs/intro" });
    });

    it("keeps a trailing slash the request had", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/orders/", mappings),
      ).toEqual({ kind: "rewrite", path: "/member/orders/" });
    });

    it("301s a path that already carries the prefix to the same host without it", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/member/profile", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "member.example.com",
        path: "/profile",
      });
      expect(
        resolveSubdomainMapping("member.example.com", "/member", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "member.example.com",
        path: "/",
      });
      expect(
        resolveSubdomainMapping("member.example.com", "/member/", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "member.example.com",
        path: "/",
      });
    });

    it("does not take a longer name for the prefix", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/members", mappings),
      ).toEqual({ kind: "rewrite", path: "/member/members" });
    });

    it("matches the host whatever its case, port or trailing dot", () => {
      for (const host of [
        "MEMBER.Example.com",
        "member.example.com:8787",
        "member.example.com.",
      ]) {
        expect(resolveSubdomainMapping(host, "/x", mappings)).toEqual({
          kind: "rewrite",
          path: "/member/x",
        });
      }
    });

    it("serves a prefixed path as it is for a method that is not redirected", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/member/login", mappings, {
          method: "POST",
        }),
      ).toEqual({ kind: "rewrite", path: "/member/login" });
      expect(
        resolveSubdomainMapping("member.example.com", "/login", mappings, {
          method: "POST",
        }),
      ).toEqual({ kind: "rewrite", path: "/member/login" });
    });

    it("redirects HEAD like GET", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/member/x", mappings, {
          method: "head",
        }),
      ).toMatchObject({ kind: "redirect", path: "/x" });
    });
  });

  describe("on any other host", () => {
    it("301s the mapped route and its subtree to the subdomain", () => {
      expect(
        resolveSubdomainMapping("shop.example.com", "/member/x", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "member.example.com",
        path: "/x",
      });
      expect(
        resolveSubdomainMapping("shop.example.com", "/member", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "member.example.com",
        path: "/",
      });
      expect(
        resolveSubdomainMapping("shop.example.com", "/help/docs/a/b", mappings),
      ).toEqual({
        kind: "redirect",
        status: 301,
        host: "docs.example.com",
        path: "/a/b",
      });
    });

    it("leaves every other path alone", () => {
      for (const path of ["/", "/products", "/members", "/help", "/help/doc"]) {
        expect(resolveSubdomainMapping("shop.example.com", path, mappings)).toEqual(
          none,
        );
      }
    });

    it("does not redirect a method other than GET or HEAD", () => {
      expect(
        resolveSubdomainMapping("shop.example.com", "/member/x", mappings, {
          method: "POST",
        }),
      ).toEqual(none);
    });

    it("a different mapped subdomain serves the path inside its own subtree", () => {
      expect(
        resolveSubdomainMapping("docs.example.com", "/member/x", mappings),
      ).toEqual({ kind: "rewrite", path: "/help/docs/member/x" });
    });
  });

  describe("paths Core keeps for itself", () => {
    it.each([
      "/__morph",
      "/__morph/",
      "/__morph/api/v1/session",
      "/__MORPH/api/v1/session",
      "/_morph/content",
      "/api/auth/session",
      "/api/store/cart",
    ])("never rewrites or redirects %s on a mapped subdomain", (path) => {
      expect(resolveSubdomainMapping("member.example.com", path, mappings)).toEqual(
        none,
      );
      expect(
        resolveSubdomainMapping("member.example.com", path, mappings, {
          method: "POST",
        }),
      ).toEqual(none);
    });

    it("never redirects them on the main host either, even under a mapping someone forced in", () => {
      const forced = [{ hostname: "m.example.com", routePath: "/__morph" }];
      expect(
        resolveSubdomainMapping("shop.example.com", "/__morph/api", forced),
      ).toEqual(none);
      expect(resolveSubdomainMapping("m.example.com", "/x", forced)).toEqual(none);
    });

    it("does not treat a longer name as reserved", () => {
      expect(
        resolveSubdomainMapping("member.example.com", "/__morphing", mappings),
      ).toEqual({ kind: "rewrite", path: "/member/__morphing" });
    });
  });

  describe("input it cannot use", () => {
    it("answers none with no mappings", () => {
      expect(resolveSubdomainMapping("member.example.com", "/x", [])).toEqual(none);
    });

    it("answers none for a path that is not absolute, or that could step outside the subtree", () => {
      for (const path of [
        "",
        "x",
        "//evil.example/x",
        "/a/../b",
        "/..",
        "/a\\b",
        "/%2e%2e/x",
        "/a/%2E%2E/b",
        "/a%2fb",
        "/a%5Cb",
      ]) {
        expect(resolveSubdomainMapping("member.example.com", path, mappings)).toEqual(
          none,
        );
      }
    });

    it("ignores a mapping whose route path is not a valid one", () => {
      const broken = [{ hostname: "m.example.com", routePath: "/" }];
      expect(resolveSubdomainMapping("m.example.com", "/x", broken)).toEqual(none);
      expect(resolveSubdomainMapping("shop.example.com", "/x", broken)).toEqual(none);
    });

    it("prefers the longest mapped route on the main host", () => {
      const nested = [
        { hostname: "a.example.com", routePath: "/a" },
        { hostname: "ab.example.com", routePath: "/a/b" },
      ];
      expect(resolveSubdomainMapping("shop.example.com", "/a/b/c", nested)).toEqual({
        kind: "redirect",
        status: 301,
        host: "ab.example.com",
        path: "/c",
      });
    });
  });
});

describe("published media, which Core serves on every storefront host", () => {
  const media = "/_storefront-media/11111111-1111-4111-8111-111111111111";

  it("is never rewritten on a subdomain or redirected from the main host", () => {
    expect(
      resolveSubdomainMapping("member.example.com", media, mappings),
    ).toEqual(none);
    expect(
      resolveSubdomainMapping("shop.example.com", media, [
        { hostname: "m.example.com", routePath: "/_storefront-media" },
      ]),
    ).toEqual(none);
  });

  it("cannot be moved to a subdomain", () => {
    expect(mappedRoutePathProblem("/_storefront-media")).toMatch(/reserved/);
  });
});

describe("design rule 7: main-site path on a page subdomain -> 302 to primary", () => {
  const primaryHostname = "shop.example.com";
  const routePaths = [
    "/",
    "/about",
    "/products",
    "/products/$slug",
    "/blog/[slug]",
    "/docs/$",
    "/guides/[...rest]",
    "/member",
    "/member/profile",
    "/member/orders/$id",
  ];

  it("302s static and dynamic main-site routes to the primary host on GET and HEAD", () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/about",
        "/products",
        "/products/red-tee",
        "/blog/hello-world",
        "/docs/getting-started/install",
        "/guides/a/b",
      ]) {
        expect(
          resolveSubdomainMapping("member.example.com", path, mappings, {
            method,
            primaryHostname,
            routePaths,
          }),
          `${method} ${path}`,
        ).toEqual({
          kind: "redirect",
          status: 302,
          host: "shop.example.com",
          path,
        });
      }
    }
  });

  it("still rewrites paths that match a route under the mapped prefix", () => {
    for (const [input, rewritten] of [
      ["/", "/member"],
      ["/profile", "/member/profile"],
      ["/orders/ord_123", "/member/orders/ord_123"],
    ] as const) {
      expect(
        resolveSubdomainMapping("member.example.com", input, mappings, {
          primaryHostname,
          routePaths,
        }),
      ).toEqual({ kind: "rewrite", path: rewritten });
    }
  });

  it("falls back to rule 5 (rewrite) for unknown paths, non-GET/HEAD, or legacy builds without routePaths", () => {
    expect(
      resolveSubdomainMapping("member.example.com", "/not-a-page", mappings, {
        primaryHostname,
        routePaths,
      }),
    ).toEqual({ kind: "rewrite", path: "/member/not-a-page" });

    expect(
      resolveSubdomainMapping("member.example.com", "/products", mappings, {
        method: "POST",
        primaryHostname,
        routePaths,
      }),
    ).toEqual({ kind: "rewrite", path: "/member/products" });

    expect(
      resolveSubdomainMapping("member.example.com", "/products", mappings, {
        primaryHostname,
      }),
    ).toEqual({ kind: "rewrite", path: "/member/products" });

    expect(
      resolveSubdomainMapping("member.example.com", "/products", mappings, {
        routePaths,
      }),
    ).toEqual({ kind: "rewrite", path: "/member/products" });
  });

  it("never redirects platform paths even with rule 7 active and a root catch-all route", () => {
    const catchAllRoutes = ["/", "/$", "/[...all]", "/member"];
    for (const path of [
      "/__morph",
      "/__morph/api/v1/auth/viewer",
      "/_morph/content",
      "/api/store/products",
      "/api/auth/get-session",
      "/_storefront-media/11111111-1111-4111-8111-111111111111",
    ]) {
      expect(
        resolveSubdomainMapping("member.example.com", path, mappings, {
          primaryHostname,
          routePaths: catchAllRoutes,
        }),
        path,
      ).toEqual(none);
    }
  });
});
