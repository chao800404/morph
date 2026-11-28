import { describe, expect, it } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import {
  canonicalEditorTemplateId,
  editorPublishTargetKey,
  editorRoutePathsMatch,
  normalizeEditorTemplateSearch,
  resolveEditorTemplate,
  routeOwnsDocument,
  routePathFromTemplatePlaceholder,
  routeTemplatePlaceholderId,
  templateAppliesToRoute,
  templateForRoute,
  toEditorRouteSearch,
} from "./editor-template";

const context = {
  templates: [
    { id: "index-template", type: "index", name: "Home" },
    { id: "product-template", type: "product", name: "Product" },
  ],
} as unknown as StorefrontThemeEditorDTO;

describe("publish target identity", () => {
  const scope = { storefrontId: "store", themeId: "theme" };
  it("does not abandon a route publish when its borrowed id is materialized", () => {
    expect(editorPublishTargetKey(scope, "home", "/new-route")).toBe(
      editorPublishTargetKey(scope, "new-template", "/new-route"),
    );
  });
  it("rejects a switch between routes borrowing the same homepage", () => {
    expect(editorPublishTargetKey(scope, "home", "/first")).not.toBe(
      editorPublishTargetKey(scope, "home", "/second"),
    );
  });
  it("keeps Theme, store and ordinary template switches distinct", () => {
    const target = editorPublishTargetKey(scope, "home", undefined);
    expect(editorPublishTargetKey(scope, "product", undefined)).not.toBe(
      target,
    );
    expect(
      editorPublishTargetKey({ ...scope, themeId: "other" }, "home", undefined),
    ).not.toBe(target);
    expect(
      editorPublishTargetKey(
        { ...scope, storefrontId: "other" },
        "home",
        undefined,
      ),
    ).not.toBe(target);
  });
});

describe("normalizeEditorTemplateSearch", () => {
  it("fills a missing template id before the preview is created", () => {
    expect(
      normalizeEditorTemplateSearch(context, {
        template: "index",
        viewport: "desktop",
      }),
    ).toEqual({
      template: "index",
      templateId: "index-template",
      viewport: "desktop",
    });
  });

  it("replaces an invalid id with the template selected by type", () => {
    expect(
      normalizeEditorTemplateSearch(context, {
        template: "product",
        templateId: "missing-template",
        viewport: "desktop",
      }),
    ).toMatchObject({
      template: "product",
      templateId: "product-template",
    });
  });

  it("preserves a canonical search object", () => {
    const search = {
      template: "index",
      templateId: "index-template",
      viewport: "desktop",
    } satisfies StorefrontThemeEditorSearch;

    expect(normalizeEditorTemplateSearch(context, search)).toBe(search);
  });
});

describe("routes with a document of their own", () => {
  const withRoutes = {
    templates: [
      { id: "index-template", type: "index", name: "Home" },
      { id: "product-template", type: "product", name: "Product" },
      { id: "aboutus-doc", type: "page", name: "/aboutus", routePath: "/aboutus" },
      { id: "layout", type: "layout", name: "Shell" },
    ],
  } as unknown as StorefrontThemeEditorDTO;
  const search = (routePath: string, templateId?: string) =>
    ({
      template: "index",
      viewport: "desktop",
      routePath,
      ...(templateId ? { templateId } : {}),
    }) as StorefrontThemeEditorSearch;

  it("finds the document the route owns, not one of its type", () => {
    expect(templateForRoute(withRoutes.templates, "/aboutus")?.id).toBe("aboutus-doc");
    expect(templateForRoute(withRoutes.templates, "/products/$slug")?.id).toBe(
      "product-template",
    );
    expect(templateForRoute(withRoutes.templates, "/contact")).toBeUndefined();
  });

  it("opens a route on its own document even when the URL carries a borrowed id", () => {
    expect(
      resolveEditorTemplate(withRoutes, search("/aboutus", "index-template"))?.id,
    ).toBe("aboutus-doc");
  });

  it("never borrows another route's document for a route without one", () => {
    expect(
      resolveEditorTemplate(withRoutes, search("/contact", "aboutus-doc"))?.id,
    ).toBe("index-template");
  });

  it("treats a borrowed template as not this route's content", () => {
    const [index, , aboutus] = withRoutes.templates;
    expect(templateAppliesToRoute(index, "/aboutus")).toBe(false);
    expect(templateAppliesToRoute(aboutus, "/aboutus")).toBe(true);
    expect(templateAppliesToRoute(aboutus, "/contact")).toBe(false);
    expect(templateAppliesToRoute(aboutus, "/")).toBe(false);
    expect(templateAppliesToRoute(index, "/")).toBe(true);
  });

  it("lists a route's own sections before its document exists", () => {
    expect(routeOwnsDocument("/contact")).toBe(true);
    expect(routeOwnsDocument("/products/$slug")).toBe(false);
    expect(routeOwnsDocument("/journal/$slug")).toBe(false);
  });

  it("opens an address naming a route's own document on that route's page", () => {
    // Before: the search kept no route, so the preview framed the home page
    // while the editor held the /aboutus document (D3 batch 1, seen on
    // `07e9158`).
    expect(
      normalizeEditorTemplateSearch(withRoutes, {
        template: "page",
        templateId: "aboutus-doc",
        viewport: "desktop",
      }),
    ).toEqual({
      template: "page",
      templateId: "aboutus-doc",
      viewport: "desktop",
      routePath: "/aboutus",
    });
    // Without the type, too: the id alone names the page.
    expect(
      normalizeEditorTemplateSearch(withRoutes, {
        templateId: "aboutus-doc",
        viewport: "desktop",
      } as StorefrontThemeEditorSearch).routePath,
    ).toBe("/aboutus");
  });

  it("decides a route document's address by the address alone: arrival, reload and history agree, and Home is Home's id (PR #495 review P1)", () => {
    // Left at a route document's id with no route, the frame showed / while
    // the editor held (and would publish) the route's document.
    const leftWithOldId = {
      template: "page",
      templateId: "aboutus-doc",
      viewport: "desktop",
    } satisfies StorefrontThemeEditorSearch;
    const reached = normalizeEditorTemplateSearch(withRoutes, leftWithOldId);
    expect(reached.routePath).toBe("/aboutus");
    expect(resolveEditorTemplate(withRoutes, reached)?.id).toBe("aboutus-doc");
    expect(templateAppliesToRoute(resolveEditorTemplate(withRoutes, reached), reached.routePath)).toBe(true);
    // The same address again (a reload, Back or Forward) is the same page.
    expect(normalizeEditorTemplateSearch(withRoutes, leftWithOldId)).toEqual(
      reached,
    );
    // Home by Home's identity, as the page list switches (toEditorRouteSearch
    // for "/", whose default route the address drops): Home's document, no
    // route, nothing of the page left behind.
    const home = {
      template: "index",
      templateId: "index-template",
      viewport: "desktop",
    } satisfies StorefrontThemeEditorSearch;
    expect(normalizeEditorTemplateSearch(withRoutes, home)).toBe(home);
    expect(resolveEditorTemplate(withRoutes, home)?.id).toBe("index-template");
    expect(templateAppliesToRoute(resolveEditorTemplate(withRoutes, home), undefined)).toBe(true);
  });

  it("infers no route from a missing or unknown id that falls back to a route document (PR #495 review P2)", () => {
    // Only route documents and no shared page template: the resolver falls
    // back to the first document, which the address never named.
    const onlyRoutes = {
      templates: [
        { id: "aboutus-doc", type: "page", name: "/aboutus", routePath: "/aboutus" },
        { id: "contact-doc", type: "page", name: "/contact", routePath: "/contact" },
      ],
    } as unknown as StorefrontThemeEditorDTO;
    for (const address of [
      { viewport: "desktop" },
      { templateId: "gone-doc", viewport: "desktop" },
      { template: "page", viewport: "desktop" },
    ] as StorefrontThemeEditorSearch[]) {
      expect(
        normalizeEditorTemplateSearch(onlyRoutes, address).routePath,
        JSON.stringify(address),
      ).toBeUndefined();
    }
    // An exact id still names its page.
    expect(
      normalizeEditorTemplateSearch(onlyRoutes, {
        templateId: "contact-doc",
        viewport: "desktop",
      } as StorefrontThemeEditorSearch).routePath,
    ).toBe("/contact");
  });

  it("keeps the route an address names, and adds none for a shared template", () => {
    // A named route decides: its own document, never the id's.
    expect(
      normalizeEditorTemplateSearch(
        withRoutes,
        search("/contact", "aboutus-doc"),
      ),
    ).toMatchObject({ routePath: "/contact" });
    // ...and keeps neither the other page's id nor a borrowed one (owner
    // invariant 1: no fallback id is written).
    expect(
      normalizeEditorTemplateSearch(withRoutes, search("/contact", "aboutus-doc"))
        .templateId,
    ).toBeUndefined();
    // The home and type templates answer for no one route.
    const home = normalizeEditorTemplateSearch(
      withRoutes,
      { template: "index", templateId: "index-template", viewport: "desktop" },
    );
    expect(home.routePath).toBeUndefined();
    const canonical = {
      template: "page",
      templateId: "aboutus-doc",
      viewport: "desktop",
      routePath: "/aboutus",
    } satisfies StorefrontThemeEditorSearch;
    expect(normalizeEditorTemplateSearch(withRoutes, canonical)).toBe(
      canonical,
    );
  });

  it("round-trips the placeholder a first write resolves", () => {
    const id = routeTemplatePlaceholderId("/contact");
    expect(routePathFromTemplatePlaceholder(id)).toBe("/contact");
    expect(routePathFromTemplatePlaceholder("index-template")).toBeNull();
  });
});

describe("editorRoutePathsMatch", () => {
  it("reads Home the same with or without a path in the URL", () => {
    for (const home of ["/", undefined, null, ""]) {
      expect(editorRoutePathsMatch("/", home)).toBe(true);
      expect(editorRoutePathsMatch(home, "/")).toBe(true);
    }
  });

  it("tells other pages apart, from Home and from each other", () => {
    expect(editorRoutePathsMatch("/products", "/products")).toBe(true);
    expect(editorRoutePathsMatch("/products", undefined)).toBe(false);
    expect(editorRoutePathsMatch("/products", "/")).toBe(false);
    expect(editorRoutePathsMatch("/products", "/products/$slug")).toBe(false);
  });
});

/**
 * PR #495 review (Codex round 2, item 1): navigation as it settles, over the
 * renders the editor makes. Each pass is what one render does with the
 * address: the editor route's normalization (`normalizeEditorTemplateSearch`,
 * written back by its effect), the shell's own write of the document it
 * shows (`canonicalEditorTemplateId`), and the route's search middleware,
 * which drops default values (`stripSearchParams` in the editor route:
 * template "index", viewport "desktop", routePath "/") and undefined keys.
 */
describe("editor addresses as they settle over renders", () => {
  const DEFAULTS = { template: "index", viewport: "desktop", routePath: "/" };
  const toUrl = (search: Record<string, unknown>) => {
    const url: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(search)) {
      if (value === undefined) continue;
      if (DEFAULTS[key as keyof typeof DEFAULTS] === value) continue;
      url[key] = value;
    }
    return url;
  };
  const read = (url: Record<string, unknown>) =>
    ({
      template: "index",
      viewport: "desktop",
      ...url,
    }) as StorefrontThemeEditorSearch;
  function settle(
    context: StorefrontThemeEditorDTO,
    start: Record<string, unknown>,
  ) {
    // The first pass sees the address as it came (a legacy `routePath=/`
    // among it); every write after goes through the middleware.
    let url: Record<string, unknown> = { ...start };
    for (let pass = 0; pass < 6; pass++) {
      const search = read(url);
      const normalized = normalizeEditorTemplateSearch(context, search);
      let next: Record<string, unknown> =
        normalized === search
          ? { ...search }
          : {
              ...search,
              template: normalized.template,
              templateId: normalized.templateId,
              ...(normalized.routePath !== undefined
                ? { routePath: normalized.routePath }
                : {}),
            };
      const active = resolveEditorTemplate(context, normalized);
      const canonical = canonicalEditorTemplateId(active, normalized.routePath);
      if (active && canonical !== undefined && normalized.templateId !== canonical) {
        next = { ...next, template: active.type, templateId: canonical };
      }
      const nextUrl = toUrl(next);
      if (JSON.stringify(nextUrl) === JSON.stringify(url)) {
        return { url, active, routePath: normalized.routePath };
      }
      url = nextUrl;
    }
    throw new Error(`never settled: ${JSON.stringify(url)}`);
  }
  /** A page-list switch, as the shell sends it (`toEditorRouteSearch`). */
  const switchTo = (
    url: Record<string, unknown>,
    template: StorefrontThemeEditorDTO["templates"][number],
    routePath: string,
  ) => ({ ...url, ...toEditorRouteSearch(template, routePath) });

  const onlyRoutes = {
    templates: [
      { id: "aboutus-doc", type: "page", name: "/aboutus", routePath: "/aboutus" },
      { id: "contact-doc", type: "page", name: "/contact", routePath: "/contact" },
    ],
  } as unknown as StorefrontThemeEditorDTO;
  const withHome = {
    templates: [
      { id: "index-template", type: "index", name: "Home" },
      { id: "aboutus-doc", type: "page", name: "/aboutus", routePath: "/aboutus" },
    ],
  } as unknown as StorefrontThemeEditorDTO;

  it("a blank or stale address with only route documents settles on Home: the address is never changed, the stand-in is held in memory", () => {
    for (const start of [{}, { templateId: "gone-doc" }, { template: "page" }]) {
      const settled = settle(onlyRoutes, start);
      // No replace: the address the author has is the address that settles.
      expect(settled.url, JSON.stringify(start)).toEqual(toUrl(start));
      expect(settled.routePath).toBeUndefined();
      expect(settled.active?.id).toBe("aboutus-doc");
    }
  });

  it("Home from the page list with no Home document settles on Home, not on the borrowed document's page", () => {
    const onContact = settle(onlyRoutes, { routePath: "/contact" });
    expect(onContact.url).toEqual({
      template: "page",
      templateId: "contact-doc",
      routePath: "/contact",
    });
    // The page list borrows a route document for Home (borrowableTemplate);
    // "/" is dropped from the address by the middleware.
    const home = settle(
      onlyRoutes,
      switchTo(onContact.url, onlyRoutes.templates[1]!, "/"),
    );
    expect(home.url).toEqual({});
    expect(home.routePath).toBeUndefined();
    // And a reload of that address: the same Home, still no page selected.
    expect(settle(onlyRoutes, home.url).url).toEqual({});
  });

  it("a page with no document of its own keeps no borrowed id; its first write's document is adopted from no id", () => {
    // /contact has no document; Home's index is borrowed in memory only.
    const contactLess = {
      templates: [
        { id: "index-template", type: "index", name: "Home" },
        { id: "aboutus-doc", type: "page", name: "/aboutus", routePath: "/aboutus" },
      ],
    } as unknown as StorefrontThemeEditorDTO;
    const contact = settle(
      contactLess,
      switchTo({}, contactLess.templates[0]!, "/contact"),
    );
    expect(contact.url).toEqual({ template: "page", routePath: "/contact" });
    expect(contact.active?.id).toBe("index-template");
    // An address that came with Home's id on that page loses nothing it
    // owns, and gains nothing.
    expect(
      settle(contactLess, { routePath: "/contact", templateId: "index-template" })
        .url,
    ).toEqual({ routePath: "/contact", templateId: "index-template" });
  });

  it("a legacy Home link carrying another page's document id settles on Home", () => {
    for (const context of [onlyRoutes, withHome]) {
      const settled = settle(context, {
        routePath: "/",
        templateId: "aboutus-doc",
      });
      expect(settled.routePath, JSON.stringify(settled.url)).toBeUndefined();
      expect(settled.url.templateId).not.toBe("aboutus-doc");
    }
  });

  it("an address naming a route document by id settles on its page; Home by Home's id settles on Home", () => {
    const about = settle(withHome, { templateId: "aboutus-doc" });
    expect(about.url).toEqual({
      template: "page",
      templateId: "aboutus-doc",
      routePath: "/aboutus",
    });
    expect(about.active?.id).toBe("aboutus-doc");
    const home = settle(
      withHome,
      switchTo(about.url, withHome.templates[0]!, "/"),
    );
    expect(home.url).toEqual({ templateId: "index-template" });
    expect(home.active?.id).toBe("index-template");
    expect(home.routePath).toBeUndefined();
  });
});
