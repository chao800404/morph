import { describe, expect, it } from "vitest";
import {
  findRemovedMappedRoutes,
  publishedPagePaths,
} from "./mapped-route-publish-check";

const root = `import { Outlet, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({ component: Root });
function Root() { return <Outlet />; }`;
const page = (id: string) =>
  `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("${id}")({ component: Page });
function Page() { return <main />; }`;
const start = (...routes: Array<[file: string, id: string]>) => [
  { path: "src/routes/__root.tsx", content: root },
  { path: "src/routes/index.tsx", content: page("/") },
  ...routes.map(([file, id]) => ({
    path: `src/routes/${file}`,
    content: page(id),
  })),
];
const astro = (...pages: string[]) => [
  { path: "astro.config.mjs", content: "export default {};" },
  { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
  ...pages.map((path) => ({
    path: `src/pages/${path}`,
    content: path.endsWith(".astro")
      ? "<h1>Page</h1>"
      : "export const GET = () => new Response('x');",
  })),
];
const member = { hostname: "member.example.com", routePath: "/member" };

describe("findRemovedMappedRoutes", () => {
  it("finds nothing removed while the mapped page is in the source", () => {
    expect(
      findRemovedMappedRoutes(
        "tanstack-start",
        start(["member.tsx", "/member"]),
        [member],
      ),
    ).toEqual({ judged: true, removed: [] });
  });

  it("names the mapping whose page the source no longer has", () => {
    expect(
      findRemovedMappedRoutes(
        "tanstack-start",
        start(["about.tsx", "/about"]),
        [member, { hostname: "about.example.com", routePath: "/about" }],
      ),
    ).toEqual({ judged: true, removed: [member] });
  });

  it("does not take a longer page name for the mapped route", () => {
    expect(
      findRemovedMappedRoutes(
        "tanstack-start",
        start(["members.tsx", "/members"]),
        [member],
      ),
    ).toEqual({ judged: true, removed: [member] });
  });

  it("keeps a mapping whose subtree still has a page, fixed or dynamic", () => {
    for (const routes of [
      [["member/orders.tsx", "/member/orders"]],
      [["member/$id.tsx", "/member/$id"]],
    ] as Array<Array<[string, string]>>) {
      expect(
        findRemovedMappedRoutes("tanstack-start", start(...routes), [member]),
      ).toEqual({ judged: true, removed: [] });
    }
  });

  it("reads an Astro Theme's pages, where an endpoint is not a page", () => {
    expect(
      findRemovedMappedRoutes("astro", astro("member.astro"), [member]),
    ).toEqual({ judged: true, removed: [] });
    expect(findRemovedMappedRoutes("astro", astro(), [member])).toEqual({
      judged: true,
      removed: [member],
    });
    expect(
      findRemovedMappedRoutes("astro", astro("member.ts"), [member]),
    ).toEqual({ judged: true, removed: [member] });
  });

  it("does not judge a source whose routes it cannot read", () => {
    // An unknown framework, a legacy Start source with no route files, and
    // a Start source whose routes have errors (no root route).
    expect(findRemovedMappedRoutes("sveltekit", start(), [member])).toEqual({
      judged: false,
      removed: [],
    });
    expect(
      findRemovedMappedRoutes(
        "tanstack-start",
        [{ path: "src/App.tsx", content: "export default () => null;" }],
        [member],
      ),
    ).toEqual({ judged: false, removed: [] });
    expect(
      findRemovedMappedRoutes(
        "tanstack-start",
        [{ path: "src/routes/index.tsx", content: page("/") }],
        [member],
      ),
    ).toEqual({ judged: false, removed: [] });
  });

  it("has nothing to judge without mappings", () => {
    expect(findRemovedMappedRoutes("tanstack-start", start(), [])).toEqual({
      judged: true,
      removed: [],
    });
  });
});

describe("publishedPagePaths", () => {
  it("lists the fixed pages a subdomain can take, sorted", () => {
    expect(
      publishedPagePaths(
        "tanstack-start",
        start(
          ["member.tsx", "/member"],
          ["about.tsx", "/about"],
          ["products/$handle.tsx", "/products/$handle"],
          ["dashboard.tsx", "/dashboard"],
        ),
      ),
    ).toEqual({ ok: true, paths: ["/about", "/member"] });
  });

  it("lists an Astro Theme's pages, never its endpoints", () => {
    expect(
      publishedPagePaths(
        "astro",
        astro("member.astro", "feed.ts", "blog/[slug].astro", "help/docs.astro"),
      ),
    ).toEqual({ ok: true, paths: ["/help/docs", "/member"] });
  });

  it("says when the routes cannot be read", () => {
    expect(publishedPagePaths("sveltekit", start())).toMatchObject({
      ok: false,
    });
    expect(
      publishedPagePaths("tanstack-start", [
        { path: "src/routes/index.tsx", content: page("/") },
      ]),
    ).toMatchObject({ ok: false });
  });
});
