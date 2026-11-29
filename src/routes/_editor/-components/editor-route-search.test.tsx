import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { useCallback } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import {
  editorRouteSearchOptions,
  editorSearchUpdate,
  useCanonicalTemplateIdInAddress,
  useNormalizedEditorSearch,
} from "./editor-route-search";
import { resolveEditorTemplate, toEditorRouteSearch } from "./editor-template";

/**
 * PR #495 round 4 (Codex 2): an editor address as it arrives and settles,
 * through the installed TanStack Router, with the editor route's own search
 * schema and middlewares (`editorRouteSearchOptions`) and the hooks the
 * editor route and the shell write the address with
 * (`useNormalizedEditorSearch`, `useCanonicalTemplateIdInAddress`). Nothing
 * of the router is modelled: an arrival is canonicalized by the router
 * itself (on the server before anything renders, in the browser by its own
 * first effect), and every write is a real `navigate({ replace: true })`.
 */
const ABOUT = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const HOME = "33333333-3333-4333-8333-333333333333";
const PRODUCT = "44444444-4444-4444-8444-444444444444";
const GONE = "55555555-5555-4555-8555-555555555555";

type Template = StorefrontThemeEditorDTO["templates"][number];
const about = {
  id: ABOUT,
  type: "page",
  name: "/about",
  routePath: "/about",
} as unknown as Template;
const contact = {
  id: CONTACT,
  type: "page",
  name: "/contact",
  routePath: "/contact",
} as unknown as Template;
const home = { id: HOME, type: "index", name: "Home" } as unknown as Template;
const product = {
  id: PRODUCT,
  type: "product",
  name: "Product",
} as unknown as Template;
const themeOf = (...templates: Template[]) =>
  ({ templates }) as unknown as StorefrontThemeEditorDTO;

type Seen = {
  search: StorefrontThemeEditorSearch;
  active: Template | undefined;
  go: (next: Partial<StorefrontThemeEditorSearch>) => void;
};

function editorRouter(url: string, context: StorefrontThemeEditorDTO) {
  const seen: { current: Seen | null } = { current: null };
  const rootRoute = createRootRoute();
  const editorRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/editor",
    ...editorRouteSearchOptions,
    component: function Editor() {
      const search = editorRoute.useSearch() as StorefrontThemeEditorSearch;
      const navigate = editorRoute.useNavigate();
      // As the editor route's `handleSearchChange`.
      const onSearchChange = useCallback(
        (next: Partial<StorefrontThemeEditorSearch>) =>
          void navigate({
            search: editorSearchUpdate(next) as never,
            replace: true,
          }),
        [navigate],
      );
      const normalized = useNormalizedEditorSearch(
        context,
        search,
        onSearchChange,
      );
      const active = resolveEditorTemplate(context, normalized);
      useCanonicalTemplateIdInAddress(active, normalized, onSearchChange);
      seen.current = { search: normalized, active, go: onSearchChange };
      return null;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([editorRoute]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  return { router, seen };
}

/** Waits until the address has stopped moving and the router is idle. */
async function settled(router: ReturnType<typeof editorRouter>["router"]) {
  let last = "";
  let still = 0;
  for (let tick = 0; tick < 100; tick += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const now = `${router.state.location.href}|${router.state.status}`;
    still = now === last && router.state.status === "idle" ? still + 1 : 0;
    last = now;
    if (still >= 5) return;
  }
  throw new Error(`never settled: ${router.state.location.href}`);
}

/** A direct load of `query` in the browser (a bookmark, a reload), settled. */
async function arrive(context: StorefrontThemeEditorDTO, query: string) {
  const { router, seen } = editorRouter(`/editor${query}`, context);
  render(<RouterProvider router={router} />);
  await settled(router);
  const read = () => ({
    href: router.state.location.href,
    url: router.state.location.search as Record<string, unknown>,
    search: seen.current!.search,
    active: seen.current!.active,
  });
  return {
    read,
    /** A page-list switch, as the shell sends it (`toEditorRouteSearch`). */
    switchTo: async (template: Template, routePath: string) => {
      act(() => seen.current!.go(toEditorRouteSearch(template, routePath)));
      await settled(router);
      return read();
    },
  };
}

const id = (value: string) => encodeURIComponent(value);
const LEGACY_HOME = `?routePath=%2F&templateId=${id(ABOUT)}`;

afterEach(cleanup);

describe("the editor's own writes to its address", () => {
  const on = (search: Partial<StorefrontThemeEditorSearch>) =>
    ({
      template: "index",
      viewport: "desktop",
      ...search,
    }) as StorefrontThemeEditorSearch;

  it("spells a switch to Home with no route, keeping the id sent with it", () => {
    expect(
      editorSearchUpdate({ template: "index", templateId: HOME, routePath: "/" })(
        on({ template: "page", templateId: ABOUT, routePath: "/about" }),
      ),
    ).toEqual({ template: "index", viewport: "desktop", templateId: HOME });
    // No document of Home's own: the switch says so, and none is kept.
    const borrowed = editorSearchUpdate({
      template: "index",
      templateId: undefined,
      routePath: "/",
    })(on({ template: "page", templateId: ABOUT, routePath: "/about" }));
    expect(borrowed.routePath).toBeUndefined();
    expect(borrowed.templateId).toBeUndefined();
  });

  it("drops the id of the page before when a write names Home without naming a document", () => {
    const next = editorSearchUpdate({ routePath: "/" })(
      on({ template: "page", templateId: ABOUT, routePath: "/about" }),
    );
    expect(next.routePath).toBeUndefined();
    expect("templateId" in next).toBe(false);
  });

  it("leaves every other write as the plain merge it was", () => {
    const previous = on({ templateId: ABOUT, routePath: "/about" });
    expect(editorSearchUpdate({ section: "hero" })(previous)).toEqual({
      ...previous,
      section: "hero",
    });
    expect(editorSearchUpdate({ routePath: "/contact" })(previous)).toEqual({
      ...previous,
      routePath: "/contact",
    });
  });
});

describe("an editor address through the real router", () => {
  it("the canonical address the router redirects a legacy Home bookmark to is Home, with no id of another page", () => {
    const { router } = editorRouter(
      `/editor${LEGACY_HOME}`,
      themeOf(home, about),
    );
    // The location the router itself builds for an arrival and redirects to
    // when the URL differs: `router.beforeLoad` on the server (so nothing
    // renders at the URL as it came) and its first effect in the browser.
    const canonical = router.buildLocation({
      to: router.latestLocation.pathname,
      search: true,
      params: true,
      hash: true,
      state: true,
      _includeValidateSearch: true,
    } as never);
    // Home: no route, and not the id that alone would name /about.
    expect(canonical.publicHref).toBe("/editor");
  });

  it("in the browser, a legacy Home bookmark carrying another page's document id opens Home on a direct load", async () => {
    for (const context of [themeOf(about, contact), themeOf(home, about)]) {
      const settledAt = (await arrive(context, LEGACY_HOME)).read();
      // Home: no route in the address, and nothing naming /about's document.
      expect(settledAt.search.routePath, settledAt.href).toBeUndefined();
      expect(settledAt.url.routePath, settledAt.href).toBeUndefined();
      expect(settledAt.url.templateId, settledAt.href).not.toBe(ABOUT);
      cleanup();
    }
    // With a Home document, Home's own id is what the address ends up with.
    const withHome = (await arrive(themeOf(home, about), LEGACY_HOME)).read();
    expect(withHome.active?.id).toBe(HOME);
    expect(withHome.href).toBe(`/editor?templateId=${id(HOME)}`);
  });

  it("an address naming a route document by id alone still opens that document's page", async () => {
    const context = themeOf(home, about);
    const editor = await arrive(context, `?templateId=${id(ABOUT)}`);
    expect(editor.read().url).toEqual({
      template: "page",
      templateId: ABOUT,
      routePath: "/about",
    });
    expect(editor.read().active?.id).toBe(ABOUT);
    // And Home from there, by the page list: Home's document, no route.
    const back = await editor.switchTo(home, "/");
    expect(back.href).toBe(`/editor?templateId=${id(HOME)}`);
    expect(back.active?.id).toBe(HOME);
  });

  it("Home with no document of its own never gains another document's id, a shared non-index one included (Codex 1)", async () => {
    for (const context of [
      themeOf(product, about),
      themeOf(about, contact),
      themeOf(product),
    ]) {
      // A direct load of Home.
      const direct = (await arrive(context, "")).read();
      expect(direct.href).toBe("/editor");
      cleanup();
      // Home picked from the page list while on another page, borrowing
      // whatever the page list borrows.
      const editor = await arrive(context, "?routePath=%2Fnews");
      const picked = await editor.switchTo(context.templates[0]!, "/");
      expect(picked.href).toBe("/editor");
      expect(picked.search.routePath).toBeUndefined();
      cleanup();
      // A reload of what settled is the same Home.
      expect((await arrive(context, "")).read().href).toBe("/editor");
      cleanup();
    }
  });

  it("no borrowed, unknown or other page's id stays in the address beside a route that does not own it (agy 5)", async () => {
    const context = themeOf(home, about);
    for (const [query, routePath] of [
      // Home's id on a page with no document of its own.
      [`?routePath=%2Fcontact&templateId=${id(HOME)}`, "/contact"],
      // A document that no longer exists.
      [`?routePath=%2Fcontact&templateId=${id(GONE)}`, "/contact"],
      // Another page's document.
      [`?routePath=%2Fcontact&templateId=${id(ABOUT)}`, "/contact"],
      // A page the Theme does not have.
      [`?routePath=%2Fgone&templateId=${id(HOME)}`, "/gone"],
    ] as const) {
      const settledAt = (await arrive(context, query)).read();
      expect(settledAt.url.templateId, query).toBeUndefined();
      expect(settledAt.url.routePath, query).toBe(routePath);
      cleanup();
    }
    // A blank or stale address on a Theme with only route documents: no id
    // is written, and a stale one is not kept.
    for (const query of ["", `?templateId=${id(GONE)}`, "?template=page"]) {
      const settledAt = (await arrive(themeOf(about, contact), query)).read();
      expect(settledAt.url.templateId, query).toBeUndefined();
      expect(settledAt.search.routePath, query).toBeUndefined();
      cleanup();
    }
  });

  it("a legacy address naming a shared template by kind or id, with no route, still opens it", async () => {
    const context = themeOf(home, product, about);
    expect((await arrive(context, "?template=product")).read().url).toEqual({
      template: "product",
      templateId: PRODUCT,
    });
    cleanup();
    expect(
      (await arrive(context, `?templateId=${id(PRODUCT)}`)).read().url,
    ).toEqual({ template: "product", templateId: PRODUCT });
    cleanup();
    // A kind the Theme has no template for is Home, as before.
    expect(
      (await arrive(themeOf(home, about), "?template=product")).read().href,
    ).toBe(`/editor?templateId=${id(HOME)}`);
  });

  it("a page's own document id is written for it, and a page without one carries none", async () => {
    const context = themeOf(home, about);
    const editor = await arrive(context, "");
    expect(editor.read().href).toBe(`/editor?templateId=${id(HOME)}`);
    const onAbout = await editor.switchTo(home, "/about");
    expect(onAbout.url).toEqual({
      template: "page",
      templateId: ABOUT,
      routePath: "/about",
    });
    // /contact has no document: Home's is borrowed in memory only.
    const onContact = await editor.switchTo(about, "/contact");
    expect(onContact.url).toEqual({ template: "page", routePath: "/contact" });
    expect(onContact.active?.id).toBe(HOME);
  });
});
