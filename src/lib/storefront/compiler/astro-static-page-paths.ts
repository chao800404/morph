/**
 * The page set of an Astro Theme built with `output: "static"`: every file
 * under `src/pages` accounted for. A dynamic page is admitted either as a
 * proven Morph collection route, expanded over the sealed published slugs, or
 * as a named-param route (`[id]`, `[year]/[slug]`) whose concrete pages are
 * the ones this one build recorded it prerendered.
 *
 * The build container has network access, so two builds of one input may
 * emit different pages, and nothing here assumes otherwise. What decides
 * whether a page is admitted is this module's template matching, applied to
 * the files being stored (`registerAstroPages`): that is the boundary. The
 * build's nonce-bound record of what Astro prerendered, which the collector
 * holds the HTML to, authorizes nothing. The build itself writes it, so it
 * is only a consistency check: it catches a record left by another build and
 * HTML that Astro did not render as a page.
 *
 * Kept apart from `astro-route-registry.ts`, which the editor imports and
 * must stay client-safe (theme-routes.test.ts): the collection proof parses
 * Theme sources.
 */
import { astroRouteRegistry } from "./astro-route-registry";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import {
  COLLECTIONS_DECLARATION_PATH,
  parseCollectionsDeclaration,
} from "../collections/collection-declaration";
import { astroCollectionLoaders } from "../collections/astro-collection-loaders";
import { collectionSlugKey } from "../collections/collection-slug";

const STATIC_SEGMENT = /^[\p{L}\p{M}\p{N}-][\p{L}\p{M}\p{N}_-]*$/u;
const DYNAMIC_PARAM_SEGMENT = /^\[[A-Za-z_][A-Za-z0-9_]*\]$/;
const RESERVED_STATIC_PATH = /^\/(?:404|500|index)$/;

/**
 * The most pages the named-param templates of one static Astro release may
 * emit. Static pages and sealed collection entries are not counted: a
 * collection has its own limits.
 */
export const ASTRO_STATIC_MAX_PAGES = 500;

const staticPathKey = (routePath: string): string =>
  routePath
    .split("/")
    .map((segment) => (segment ? collectionSlugKey(segment) : ""))
    .join("/");

/** One key for every template of a shape: `/posts/[id]` and `/posts/[slug]`. */
const templateShapeKey = (template: string): string =>
  template
    .split("/")
    .map((segment) =>
      DYNAMIC_PARAM_SEGMENT.test(segment)
        ? "[]"
        : segment
          ? collectionSlugKey(segment)
          : "",
    )
    .join("/");

const supportedPageSegments = (path: string): boolean =>
  path.endsWith(".astro") &&
  path
    .slice("src/pages/".length)
    .replace(/\.astro$/, "")
    .split("/")
    .every(
      (part) =>
        DYNAMIC_PARAM_SEGMENT.test(part) ||
        (STATIC_SEGMENT.test(part) && part.normalize("NFC") === part),
    );

/**
 * The shape of every path a valid collection declares (`"/works/[slug]"`),
 * whether or not the Theme loads that collection with `morphLoader`. A
 * declared path belongs to its collection: only the proven collection route
 * serves it, with exactly the sealed entries, and no other named-param page
 * may sit on it or emit a page under it.
 */
function declaredCollectionPaths(
  files: readonly Readonly<{ path: string; content?: string }>[],
): string[] {
  const declared = parseCollectionsDeclaration(
    files.find((file) => file.path === COLLECTIONS_DECLARATION_PATH)?.content,
  );
  return declared.collections.flatMap((entry) =>
    entry.status === "valid" && entry.declaration.path
      ? [entry.declaration.path]
      : [],
  );
}

/**
 * Whether a concrete decoded path (`"/blog/2026/清水模"`) is a page of a
 * named-param template (`"/blog/[year]/[slug]"`): the same literal segments,
 * and one plain NFC segment for each param.
 *
 * `foldLiterals` compares the literal segments as slugs are compared
 * (`collectionSlugKey`), for asking whether a path lies under a template
 * however it is cased. `answerSealedScopedRead` (theme-prerender-content.ts)
 * holds a copy of the exact rule, embedded by source; a test keeps the two
 * the same.
 */
export function matchesAstroDynamicTemplate(
  concretePath: string,
  templatePath: string,
  options: Readonly<{ foldLiterals?: boolean }> = {},
): boolean {
  if (!concretePath.startsWith("/") || !templatePath.startsWith("/")) {
    return false;
  }
  const concrete = concretePath.slice(1).split("/");
  const template = templatePath.slice(1).split("/");
  return (
    concrete.length === template.length &&
    template.every((part, index) => {
      const segment = concrete[index]!;
      return DYNAMIC_PARAM_SEGMENT.test(part)
        ? STATIC_SEGMENT.test(segment) && segment.normalize("NFC") === segment
        : options.foldLiterals
          ? collectionSlugKey(segment) === collectionSlugKey(part)
          : segment === part;
    })
  );
}

/**
 * The decoded templates (`"/posts/[id]"`, `"/blog/[year]/[slug]"`) of the
 * named-param `.astro` pages under `src/pages/` that are not on a declared
 * collection path. A page `astroStaticPagePaths` refuses for its own name is
 * not listed: this never throws, so it can be asked of any Astro Theme.
 */
export function astroNonCollectionDynamicTemplates(
  files: readonly Readonly<{ path: string; content?: string }>[],
): string[] {
  const pages = files.filter(({ path }) => path.startsWith("src/pages/"));
  if (!pages.some(({ path }) => path.includes("["))) return [];
  const declared = new Set(declaredCollectionPaths(files).map(templateShapeKey));
  const templates: string[] = [];
  for (const route of astroRouteRegistry(pages).routes) {
    if (
      !route.dynamic ||
      route.isEndpoint ||
      !supportedPageSegments(route.sourcePath)
    ) {
      continue;
    }
    const decoded = decodeURIComponent(route.path);
    if (!declared.has(templateShapeKey(decoded))) templates.push(decoded);
  }
  return templates.sort();
}

/**
 * Expands every proven Morph collection dynamic route in `files` over the
 * published slugs in `collections` (decoded NFC paths, e.g. `"/works/案例二"`).
 * Used to seal layout-only content for collection pages from the exact same
 * snapshot that drives static page registration.
 */
export function astroCollectionExpandedPaths(
  files: readonly Readonly<{ path: string; content?: string }>[],
  collections: StorefrontCollectionsContent | undefined,
): string[] {
  if (!collections) return [];
  const pages = files.filter(({ path }) => path.startsWith("src/pages/"));
  if (!pages.some(({ path }) => path.includes("["))) return [];
  const collectionRoutes = astroStaticCollectionRouteMap(files);
  if (collectionRoutes.size === 0) return [];
  const registry = astroRouteRegistry(pages);
  const paths: string[] = [];
  for (const route of registry.routes) {
    if (!route.dynamic || route.isEndpoint) continue;
    const decoded = decodeURIComponent(route.path);
    const collectionKey = collectionRoutes.get(decoded);
    if (!collectionKey) continue;
    for (const entry of collections[collectionKey] ?? []) {
      const slug = entry.slug;
      if (
        !slug ||
        slug.normalize("NFC") !== slug ||
        !STATIC_SEGMENT.test(slug)
      ) {
        continue;
      }
      paths.push(decoded.replace("[slug]", slug));
    }
  }
  return paths;
}

/**
 * Maps each proven Morph collection dynamic route path (e.g. `"/works/[slug]"`)
 * to its unique declared collection key (e.g. `"cases"`).
 *
 * A dynamic route is only admitted in pure static mode when:
 * 1. `src/morph/collections.ts` declares a valid collection with a literal
 *    `path` containing a single `[slug]` segment;
 * 2. no two declared collections claim the same `path`;
 * 3. `src/content.config.ts` passes `readAstroCollectionLoaders` and loads
 *    that collection via `morphLoader(key)`.
 */
export function astroStaticCollectionRouteMap(
  files: readonly Readonly<{ path: string; content?: string }>[],
): ReadonlyMap<string, string> {
  const withContent = files.filter(
    (file): file is Readonly<{ path: string; content: string }> =>
      typeof file.content === "string",
  );
  if (!withContent.length) return new Map();
  const declFile = withContent.find(
    (file) => file.path === COLLECTIONS_DECLARATION_PATH,
  );
  if (!declFile) return new Map();
  const declared = parseCollectionsDeclaration(declFile.content);
  if (declared.file !== "valid") return new Map();
  const loaders = astroCollectionLoaders(withContent);
  if (!loaders.ok || loaders.collections.length === 0) return new Map();
  const loaded = new Set(loaders.collections);
  const byPath = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const entry of declared.collections) {
    if (entry.status !== "valid" || !loaded.has(entry.key)) continue;
    const declaredPath = entry.declaration.path;
    if (!declaredPath) continue;
    if (byPath.has(declaredPath)) {
      duplicates.add(declaredPath);
    } else {
      byPath.set(declaredPath, entry.key);
    }
  }
  for (const dup of duplicates) byPath.delete(dup);
  return byPath;
}

/**
 * All files under pages must be accounted for. Never infer a static site
 * from the absence of a Worker or from the runner's list of routes.
 *
 * `dynamicPages` are the concrete decoded paths (`"/posts/hello"`) one build
 * emitted beyond its static and collection pages. Each must be a page of a
 * non-collection named-param template of this Theme, and lie under no
 * declared collection path, however its segments are cased: a collection
 * route's pages are exactly its sealed published entries, whatever another
 * template would also match. Without `dynamicPages` the result holds the
 * static and collection pages only.
 */
export function astroStaticPagePaths(
  files: readonly Readonly<{ path: string; content?: string }>[],
  collections?: StorefrontCollectionsContent,
  dynamicPages?: readonly string[],
): string[] {
  const pages = files.filter(({ path }) => path.startsWith("src/pages/"));
  const fail = (path: string): never => {
    throw new Error("ASTRO_STATIC_ROUTE_UNSUPPORTED: " + path);
  };
  const unregistered = (path: string): never => {
    throw new Error("ASTRO_STATIC_UNREGISTERED_HTML: " + path);
  };
  if (!pages.length) fail("no pages");
  const hasDynamic = pages.some(({ path }) => path.includes("["));
  const collectionRoutes = hasDynamic
    ? astroStaticCollectionRouteMap(files)
    : new Map<string, string>();
  for (const { path } of pages) {
    if (!supportedPageSegments(path)) fail(path);
  }
  const registry = astroRouteRegistry(pages);
  if (!registry.valid || registry.routes.length !== pages.length)
    fail("incomplete registry");
  const seen = new Set<string>();
  const staticFilesByKey = new Map<string, string>();
  const seenTemplates = new Set<string>();
  const collectionTemplates = hasDynamic ? declaredCollectionPaths(files) : [];
  const declaredShapes = new Set(collectionTemplates.map(templateShapeKey));
  const nonCollectionTemplates: string[] = [];
  const resolved: string[] = [];
  // Pass 1: register all static pages first so dynamic slugs colliding with a
  // static page always report the exact static page file, regardless of order.
  for (const route of registry.routes) {
    const decoded = decodeURIComponent(route.path);
    if (route.isEndpoint) fail(decoded);
    if (route.dynamic) continue;
    const key = staticPathKey(decoded);
    if (seen.has(key) || RESERVED_STATIC_PATH.test(key)) fail(decoded);
    seen.add(key);
    staticFilesByKey.set(key, route.sourcePath);
    resolved.push(decoded);
  }
  // Pass 2: expand proven collection routes and note the other named-param
  // templates. Two templates of one shape (`[id]` and `[slug]` in the same
  // place) are refused: which file renders a path would be Astro's to pick.
  for (const route of registry.routes) {
    if (!route.dynamic) continue;
    const decoded = decodeURIComponent(route.path);
    const templateKey = templateShapeKey(decoded);
    if (seenTemplates.has(templateKey)) fail(route.sourcePath);
    seenTemplates.add(templateKey);
    const collectionKey = collectionRoutes.get(decoded);
    if (!collectionKey) {
      // On a declared collection path, but not proven to be its route.
      if (declaredShapes.has(templateKey)) fail(route.sourcePath);
      nonCollectionTemplates.push(decoded);
      continue;
    }
    if (collections !== undefined) {
      for (const entry of collections[collectionKey] ?? []) {
        const slug = entry.slug;
        if (
          !slug ||
          slug.normalize("NFC") !== slug ||
          !STATIC_SEGMENT.test(slug)
        ) {
          fail(route.sourcePath);
        }
        const expanded = decoded.replace("[slug]", slug);
        const key = staticPathKey(expanded);
        const collidingStaticFile = staticFilesByKey.get(key);
        if (collidingStaticFile) {
          throw new Error(
            `ASTRO_COLLECTION_SLUG_COLLIDES_WITH_PAGE: The item slug "${slug}" in collection "${collectionKey}" makes the URL "${expanded}", which the static page "${collidingStaticFile}" already has. Change the item's slug or the page's path.`,
          );
        }
        if (seen.has(key) || RESERVED_STATIC_PATH.test(key)) fail(expanded);
        seen.add(key);
        resolved.push(expanded);
      }
    }
  }
  // Pass 3: the pages one build emitted for the non-collection templates.
  for (const page of dynamicPages ?? []) {
    if (
      collectionTemplates.some((template) =>
        matchesAstroDynamicTemplate(page, template, { foldLiterals: true }),
      ) ||
      !nonCollectionTemplates.some((template) =>
        matchesAstroDynamicTemplate(page, template),
      )
    ) {
      unregistered(page);
    }
    const key = staticPathKey(page);
    if (seen.has(key) || RESERVED_STATIC_PATH.test(key)) unregistered(page);
    seen.add(key);
    resolved.push(page);
  }
  const emitted = dynamicPages?.length ?? 0;
  if (emitted > ASTRO_STATIC_MAX_PAGES) {
    throw new Error(
      `ASTRO_STATIC_PAGE_LIMIT_EXCEEDED: The dynamic routes of a fully static site can make at most ${ASTRO_STATIC_MAX_PAGES} pages, and this build made ${emitted}. Return fewer pages from getStaticPaths, or use output: "server".`,
    );
  }
  // A Theme of named-param pages alone has no page until a build emits one.
  if (
    collections !== undefined &&
    !resolved.length &&
    (dynamicPages !== undefined || !nonCollectionTemplates.length)
  )
    fail("no pages");
  return resolved;
}
