import type {
  ThemeRouteRecord,
  ThemeRouteRegistry,
} from "./theme-route-registry";
import { normalizeRoutePath } from "../theme-template-routes";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import {
  COLLECTIONS_DECLARATION_PATH,
  parseCollectionsDeclaration,
} from "../collections/collection-declaration";
import { astroCollectionLoaders } from "../collections/astro-collection-loaders";
import { collectionSlugKey } from "../collections/collection-slug";

const PAGE_EXTENSIONS = /\.(astro|md|mdx|html|js|ts)$/;
/** What Astro builds as an endpoint, which answers with a Response. */
const ENDPOINT_EXTENSIONS = /\.(js|ts)$/;

/**
 * An Astro project's routes, from its `src/pages/` file names, in the shape
 * the sealed content is made from (`createNativePrerenderContent`).
 *
 * `[param]` and `[...rest]` are dynamic; a name starting with `_` is not a
 * route; a `.js` or `.ts` file is an endpoint (`isEndpoint`): listed, and
 * built as before, but not a page. Paths are URL paths — percent-encoded as `Astro.url.pathname` is —
 * and Core's content keys (`normalizeRoutePath`). Whether a page prerenders is
 * the page's own `prerender` export, which the build records; this says only
 * which paths exist.
 *
 * Pure and client-safe: the build (astro-native-prerender.ts re-exports it)
 * and Core's route checks (theme-framework/theme-routes.ts) read the same
 * function, so neither can see different routes from the other.
 */
export function astroRouteRegistry(
  files: readonly Readonly<{ path: string }>[],
): ThemeRouteRegistry {
  const routes: ThemeRouteRecord[] = [];
  for (const file of files) {
    if (!file.path.startsWith("src/pages/") || !PAGE_EXTENSIONS.test(file.path))
      continue;
    const segments = file.path
      .slice("src/pages/".length)
      .replace(PAGE_EXTENSIONS, "")
      .split("/");
    if (segments.some((segment) => segment.startsWith("_"))) continue;
    if (segments[segments.length - 1] === "index") segments.pop();
    const dynamic = segments.some((segment) => /\[.+\]/.test(segment));
    const path = normalizeRoutePath(
      new URL(`/${segments.join("/")}`, "http://astro.invalid").pathname,
    );
    routes.push({
      id: path,
      path,
      sourcePath: file.path,
      kind: "route",
      dynamic,
      routeType: "route",
      componentName: null,
      // Only on an endpoint, so a page's record is what it always was.
      ...(ENDPOINT_EXTENSIONS.test(file.path) ? { isEndpoint: true } : {}),
    });
  }
  return { valid: true, routes, diagnostics: [] };
}

const STATIC_SEGMENT = /^[\p{L}\p{M}\p{N}-][\p{L}\p{M}\p{N}_-]*$/u;
const RESERVED_STATIC_PATH = /^\/(?:404|500|index)$/;

const staticPathKey = (routePath: string): string =>
  routePath
    .split("/")
    .map((segment) => (segment ? collectionSlugKey(segment) : ""))
    .join("/");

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

/** All files under pages must be accounted for. Never infer a static site
 * from the absence of a Worker or from the runner's list of routes. */
export function astroStaticPagePaths(
  files: readonly Readonly<{ path: string; content?: string }>[],
  collections?: StorefrontCollectionsContent,
): string[] {
  const pages = files.filter(({ path }) => path.startsWith("src/pages/"));
  const fail = (path: string): never => {
    throw new Error("ASTRO_STATIC_ROUTE_UNSUPPORTED: " + path);
  };
  if (!pages.length) fail("no pages");
  const hasDynamic = pages.some(({ path }) => path.includes("["));
  const collectionRoutes = hasDynamic
    ? astroStaticCollectionRouteMap(files)
    : new Map<string, string>();
  for (const { path } of pages) {
    const segments = path
      .slice("src/pages/".length)
      .replace(/\.astro$/, "")
      .split("/");
    let slugParams = 0;
    if (
      !path.endsWith(".astro") ||
      segments.some((part) => {
        if (part === "[slug]") {
          slugParams++;
          return slugParams > 1;
        }
        return !STATIC_SEGMENT.test(part) || part.normalize("NFC") !== part;
      })
    )
      fail(path);
  }
  const registry = astroRouteRegistry(pages);
  if (!registry.valid || registry.routes.length !== pages.length)
    fail("incomplete registry");
  const seen = new Set<string>();
  const staticFilesByKey = new Map<string, string>();
  const seenTemplates = new Set<string>();
  const resolved: string[] = [];
  // Pass 1: register all static pages first so dynamic collection slugs
  // colliding with a static page always report the exact static page file,
  // regardless of file ordering.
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
  // Pass 2: validate and expand proven collection dynamic routes.
  for (const route of registry.routes) {
    if (!route.dynamic) continue;
    const decoded = decodeURIComponent(route.path);
    const collectionKey = collectionRoutes.get(decoded);
    if (!collectionKey) return fail(route.sourcePath);
    const templateKey = staticPathKey(decoded);
    if (seenTemplates.has(templateKey)) fail(route.sourcePath);
    seenTemplates.add(templateKey);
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
            `ASTRO_COLLECTION_SLUG_COLLIDES_WITH_PAGE: 集合「${collectionKey}」的項目 slug「${slug}」產生的網址「${expanded}」與靜態頁面「${collidingStaticFile}」撞名，請修改項目 slug 或調整頁面路徑。`,
          );
        }
        if (seen.has(key) || RESERVED_STATIC_PATH.test(key)) fail(expanded);
        seen.add(key);
        resolved.push(expanded);
      }
    }
  }
  if (collections !== undefined && !resolved.length) fail("no pages");
  return resolved;
}
