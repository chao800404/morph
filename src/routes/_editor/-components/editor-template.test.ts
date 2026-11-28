import { describe, expect, it } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import {
  editorPublishTargetKey,
  editorRoutePathsMatch,
  normalizeEditorTemplateSearch,
  resolveEditorTemplate,
  routeOwnsDocument,
  routePathFromTemplatePlaceholder,
  routeTemplatePlaceholderId,
  templateAppliesToRoute,
  templateForRoute,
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
    ).toMatchObject({ routePath: "/contact", templateId: "index-template" });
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
