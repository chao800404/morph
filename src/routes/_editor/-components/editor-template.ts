import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import {
  contentTargetForRoutePath,
  templateTypeForRoutePath,
} from "@/lib/storefront/theme-template-routes";
import { GLOBAL_LAYOUT_LABEL } from "./editor-layout-labels";

type EditorTemplate = StorefrontThemeEditorDTO["templates"][number];

const templatePaths: Record<EditorTemplate["type"], string> = {
  index: "/",
  product: "/products/:handle",
  collection: "/collections/:handle",
  page: "/pages/:handle",
  blog: "/blogs/:handle",
  // No URL resolves to the layout; it is the shell every path renders inside.
  layout: GLOBAL_LAYOUT_LABEL,
};

/**
 * The kind of page a source-authored URL is, for display and navigation.
 *
 * A static route no type covers (`/aboutus`) is a page; its content lives in a
 * document of its own, which {@link templateForRoute} finds.
 */
export function templateTypeForRoute(path: string): EditorTemplate["type"] {
  return templateTypeForRoutePath(path) ?? "page";
}

/**
 * The template that stores this route's content, if it exists yet.
 *
 * A route a type covers shares that type's document; a static route no type
 * covers has one of its own, bound by path. The two never stand in for each
 * other: a route's own document answers for no other path, and a type's
 * document is not where a route of its own keeps its values.
 */
export function templateForRoute(
  templates: readonly EditorTemplate[],
  routePath: string,
): EditorTemplate | undefined {
  const target = contentTargetForRoutePath(routePath);
  if (target.kind === "template") {
    return templates.find(
      (template) => template.type === target.type && !template.routePath,
    );
  }
  if (target.kind === "route") {
    return templates.find(
      (template) => template.routePath === target.routePath,
    );
  }
  return undefined;
}

/** Placeholder binding for a route whose own document is created on first write. */
const ROUTE_TEMPLATE_PLACEHOLDER_PREFIX = "route-template:";

/** A pending publish stays bound to its page, not a temporarily borrowed id. */
export function editorPublishTargetKey(
  scope: Readonly<{ storefrontId: string; themeId: string }>,
  templateId: string | undefined,
  routePath: string | undefined,
): string {
  return JSON.stringify([
    scope.storefrontId,
    scope.themeId,
    routePath ? ["route", routePath] : ["template", templateId ?? ""],
  ]);
}

export function routeTemplatePlaceholderId(routePath: string): string {
  return `${ROUTE_TEMPLATE_PLACEHOLDER_PREFIX}${routePath}`;
}

/** The route a placeholder binding stands for, or null for a real template id. */
export function routePathFromTemplatePlaceholder(
  templateId: string,
): string | null {
  return templateId.startsWith(ROUTE_TEMPLATE_PLACEHOLDER_PREFIX)
    ? templateId.slice(ROUTE_TEMPLATE_PLACEHOLDER_PREFIX.length)
    : null;
}

/**
 * The template the editor is loaded against.
 *
 * Always resolves to something: the editor context is fetched per template and
 * cannot load without one, so a page with no template of its own still has to
 * borrow one. Use {@link editorPageDocument} (or the rule under it,
 * {@link templateAppliesToAddress}) before treating the result as the content
 * behind the previewed page.
 */
export function resolveEditorTemplate(
  context: StorefrontThemeEditorDTO,
  search: StorefrontThemeEditorSearch,
) {
  // The shell is not a page. It is stored as a template because it is a
  // versioned content document, but no URL resolves to it, so opening the
  // editor "on" it would present the header as the content of the page on the
  // canvas — and route every page edit into the wrong document.
  const pages = context.templates.filter(
    (template) => template.type !== "layout",
  );
  // The route decides, when there is one: a URL can carry a template id that
  // was borrowed before this route's own document existed.
  const routeTemplate = search.routePath
    ? templateForRoute(pages, search.routePath)
    : undefined;
  // A route's own document is never a fallback for a type, for "any page",
  // or — when a route is named — for a different route.
  const shared = pages.filter((template) => !template.routePath);
  const byId = (search.routePath ? shared : pages).find(
    (template) => template.id === search.templateId,
  );
  return (
    routeTemplate ??
    byId ??
    shared.find((template) => template.type === search.template) ??
    shared[0] ??
    pages[0]
  );
}

/**
 * Give the editor a complete template identity before it creates the preview
 * iframe. Shared/bookmarked URLs may omit `templateId`; letting the shell add
 * it in an effect starts one preview session and immediately navigates the
 * route underneath it, which can strand the initial preview handshake.
 */
export function normalizeEditorTemplateSearch(
  context: StorefrontThemeEditorDTO,
  search: StorefrontThemeEditorSearch,
): StorefrontThemeEditorSearch {
  const template = resolveEditorTemplate(context, search);
  // An address naming a route's own document by id, with no route, is that
  // route's page: the document answers for that path and no other. Decided by
  // the address alone, so arrival, reload and history agree. Left without its
  // route, the preview framed the home page while the editor held (and would
  // publish) the route's document. Only an exact match of the id the address
  // supplies: a missing or unknown id that falls back to some document names
  // no route. A switch to Home carries Home's own id (`toEditorRouteSearch`),
  // never the left page's.
  const routePath =
    search.routePath ??
    (search.templateId !== undefined &&
    template?.id === search.templateId &&
    template.routePath
      ? template.routePath
      : undefined);
  if (!template) return search;
  // No fallback is written. A document resolved as a stand-in for the page
  // (no id, an unknown id, or no document of the page's own at all) is held
  // in memory only: written, the next render would read the stand-in as an
  // address naming that document and open its page.
  const templateId = canonicalEditorTemplateId(template, {
    ...search,
    routePath,
  });
  if (templateId === undefined) {
    // The page has no document of its own, so the address carries no id: one
    // it came with (borrowed for this page, another page's, or of a document
    // that no longer exists) is dropped, never kept and never replaced.
    if (search.templateId === undefined) return search;
    const next = { ...search };
    delete next.templateId;
    return next;
  }
  if (
    search.templateId === templateId &&
    search.template === template.type &&
    search.routePath === routePath
  ) {
    return search;
  }
  return {
    ...search,
    template: template.type,
    templateId,
    ...(routePath !== undefined ? { routePath } : {}),
  };
}

/**
 * The part of an editor address that says which page it is on: the route,
 * or, with none, the template it names by id or by kind.
 */
export type EditorPageAddress = Readonly<{
  routePath?: string | undefined;
  template?: EditorTemplate["type"] | undefined;
  templateId?: string | undefined;
}>;

/**
 * The template id an editor address may carry for its page: the page's own
 * document (`templateAppliesToAddress`), and nothing else. A document
 * borrowed so the editor can load is never written: an address carrying it
 * would name that document's page instead.
 */
export function canonicalEditorTemplateId(
  template: EditorTemplate | undefined,
  address: EditorPageAddress,
): string | undefined {
  if (!template) return undefined;
  return templateAppliesToAddress(template, address) ? template.id : undefined;
}

/**
 * Whether the loaded template is actually the one behind this route.
 *
 * `/aboutus` resolves to kind `page`, and a theme with only `index` and
 * `product` templates has none. The borrowed template keeps the editor
 * loading, but presenting its sections as the page's content is how the panel
 * came to offer the product template for editing while an About page was on
 * the canvas.
 *
 * For a route. An address with none is judged by
 * {@link templateAppliesToAddress}: "no route" is not "any shared document".
 */
export function templateAppliesToRoute(
  template: EditorTemplate | undefined,
  routePath: string,
): boolean {
  if (!template) return false;
  const target = contentTargetForRoutePath(routePath);
  if (target.kind === "template") {
    return template.type === target.type && !template.routePath;
  }
  if (target.kind === "route") return template.routePath === target.routePath;
  return false;
}

/**
 * Whether the loaded template is the document of the page an address is on.
 * The one rule for what the editor may read, write, seal and publish as the
 * page's content, and for the id the address may carry.
 *
 * - With a route: that route's document ({@link templateAppliesToRoute}).
 * - With no route the page is Home ("/" is dropped from the address), whose
 *   document is the `index` template; or, on a link that names a shared
 *   template by id or by kind (`?template=product`), that template's page.
 *   A route's own document is never the page of an address with no route,
 *   and a shared template of another kind that merely resolved as a
 *   fallback (Home of a Theme with a `product` document and no `index`) is
 *   borrowed, not Home's.
 */
export function templateAppliesToAddress(
  template: EditorTemplate | undefined,
  address: EditorPageAddress,
): boolean {
  if (!template) return false;
  if (address.routePath) {
    return templateAppliesToRoute(template, address.routePath);
  }
  if (template.routePath || template.type === "layout") return false;
  return (
    template.type === "index" ||
    template.id === address.templateId ||
    template.type === address.template
  );
}

/**
 * The document the page an address is on may use.
 *
 * - `document`: the page's own, which the loaded template is.
 * - `route-uncreated`: a route that keeps its content in a document of its
 *   own which does not exist yet; its first write, or a publish or build of
 *   the page, creates it (`ensureStorefrontThemeRouteTemplate`).
 * - `none`: nothing. The loaded template is borrowed only so the editor can
 *   load, or the Theme's source no longer has the page (`pageMissing`, a
 *   page deleted in Code keeps its Document). Nothing of it is written,
 *   prepared, sealed or published as this page's content.
 */
export type EditorPageDocument =
  | Readonly<{ kind: "document"; template: EditorTemplate }>
  | Readonly<{ kind: "route-uncreated"; routePath: string }>
  | Readonly<{ kind: "none"; reason: "borrowed" | "page-missing" }>;

export function editorPageDocument(
  template: EditorTemplate | undefined,
  address: EditorPageAddress,
  options: { pageMissing?: boolean; dynamicAddress?: boolean } = {},
): EditorPageDocument {
  if (options.pageMissing) return { kind: "none", reason: "page-missing" };
  // A concrete address of a dynamic page (`/works/a` of `/works/[slug]`,
  // collections v1 PR 3) reads as a static path, but no document is bound to
  // it: what it shows is the entry's, and that is stored with the entry.
  if (options.dynamicAddress) return { kind: "none", reason: "borrowed" };
  if (template && templateAppliesToAddress(template, address)) {
    return { kind: "document", template };
  }
  if (address.routePath) {
    const target = contentTargetForRoutePath(address.routePath);
    if (target.kind === "route") {
      return { kind: "route-uncreated", routePath: target.routePath };
    }
  }
  return { kind: "none", reason: "borrowed" };
}

/**
 * Whether this route keeps its content in a document of its own.
 *
 * True before that document exists, too: the route's sections are its own
 * either way, and the first write creates the document they are stored in.
 */
export function routeOwnsDocument(routePath: string | undefined): boolean {
  return Boolean(
    routePath && contentTargetForRoutePath(routePath).kind === "route",
  );
}

/**
 * Whether two editor route paths name the same page.
 *
 * The home page has two spellings: `"/"` where the editor asks for it, and no
 * `routePath` at all in the URL, where the search middleware strips the
 * default. Compared as they are, a pending switch to Home never matched the
 * URL it had produced, so it was never cleared and kept asking again.
 */
export function editorRoutePathsMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return (a || "/") === (b || "/");
}

export function toEditorTemplateSearch(
  template: EditorTemplate,
): Pick<
  StorefrontThemeEditorSearch,
  "template" | "templateId" | "section" | "routePath"
> {
  return {
    template: template.type,
    templateId: template.id,
    section: undefined,
    routePath: undefined,
  };
}

export function toEditorRouteSearch(
  template: EditorTemplate,
  routePath: string,
): Pick<
  StorefrontThemeEditorSearch,
  "template" | "templateId" | "section" | "routePath"
> {
  // A document borrowed for the page (Home when the Theme has no `index`
  // document) is not written: with no route beside it, the id alone would
  // name that document's own page.
  const templateId = templateAppliesToRoute(template, routePath)
    ? template.id
    : undefined;
  return {
    ...toEditorTemplateSearch(template),
    // A borrowed document says nothing about the page: the page's own kind.
    ...(templateId === undefined
      ? { template: templateTypeForRoute(routePath) }
      : {}),
    templateId,
    routePath,
  };
}

export function resolveEditorTemplateDescriptor(
  template: EditorTemplate | undefined,
) {
  if (!template) return { name: "No template", path: "—" };

  return {
    name: template.type === "index" ? "Home" : template.name,
    path: templatePaths[template.type],
  };
}
