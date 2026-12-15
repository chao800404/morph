import { isThemePageRoute } from "../compiler/theme-route-registry";
import {
  mappedRoutePathProblem,
  type SubdomainMapping,
} from "../subdomain-mapping";
import { themeRoutesFor } from "../theme-framework/theme-routes";

/**
 * Page subdomains against a Theme source: which pages a subdomain can take,
 * and which mapped routes a source no longer has.
 *
 * Both read the route registry of the framework the Theme records
 * (`themeRoutesFor`), the same authority a publish judges a route Document's
 * page by, from the files of a sealed source revision. Pure.
 */

type SourceFiles = readonly Readonly<{ path: string; content: string }>[];

const normalize = (path: string) => path.replace(/\/+$/, "") || "/";

/**
 * The registry of a source, or null where there is none to ask: a framework
 * Morph does not know, routes with errors, or a legacy Start source that has
 * no route files (as `publishTemplate`'s own page check reads it).
 */
function readablePageRoutes(
  framework: string | null | undefined,
  files: SourceFiles,
) {
  const read = themeRoutesFor(framework, files);
  if (!read.ok || !read.registry.valid) return null;
  if (
    read.framework === "tanstack-start" &&
    !files.some((file) => file.path.startsWith("src/routes/"))
  ) {
    return null;
  }
  const routes = read.registry.routes;
  return routes.filter((route) => isThemePageRoute(route, routes));
}

/**
 * The mappings whose route a source no longer serves: no page at the mapped
 * path and none under it (a pattern with parameters under it still counts,
 * since the subdomain serves the whole subtree). `judged` is false when the
 * source's routes cannot be read; nothing is then called removed.
 */
export function findRemovedMappedRoutes<T extends SubdomainMapping>(
  framework: string | null | undefined,
  files: SourceFiles,
  mappings: readonly T[],
): Readonly<{ judged: boolean; removed: T[] }> {
  if (mappings.length === 0) return { judged: true, removed: [] };
  const pages = readablePageRoutes(framework, files);
  if (!pages) return { judged: false, removed: [] };
  const paths = pages.map((route) => normalize(route.path));
  return {
    judged: true,
    removed: mappings.filter((mapping) => {
      const target = normalize(mapping.routePath);
      return !paths.some(
        (path) => path === target || path.startsWith(`${target}/`),
      );
    }),
  };
}

/**
 * The pages of a source a subdomain can be assigned to: each fixed page
 * path that passes `mappedRoutePathProblem` (so never the home page, a
 * pattern with parameters, or a path of Core's), sorted.
 */
export function publishedPagePaths(
  framework: string | null | undefined,
  files: SourceFiles,
):
  | Readonly<{ ok: true; paths: string[] }>
  | Readonly<{ ok: false; reason: string }> {
  const pages = readablePageRoutes(framework, files);
  if (!pages) {
    return {
      ok: false,
      reason: "The published Theme's pages cannot be read",
    };
  }
  const paths = new Set<string>();
  for (const route of pages) {
    if (route.dynamic) continue;
    const path = normalize(route.path);
    if (mappedRoutePathProblem(path) === null) paths.add(path);
  }
  return { ok: true, paths: [...paths].sort() };
}

/** The code of a publish refused for removing a mapped route. */
export const PUBLISH_MAPPED_ROUTE_REMOVED = "PUBLISH_MAPPED_ROUTE_REMOVED";

/**
 * The refusal an author reads: each route the release would take away from
 * the hostname serving it, and the two ways out.
 */
export function mappedRouteRemovedMessage(
  removed: readonly SubdomainMapping[],
): string {
  const list = removed
    .map((mapping) => `${mapping.routePath} (${mapping.hostname})`)
    .join(", ");
  return removed.length === 1
    ? `This release no longer has the page ${list} that a subdomain serves. Restore the page, or remove the page from that domain in Settings > Domains, then publish again. Nothing was published.`
    : `This release no longer has pages that subdomains serve: ${list}. Restore the pages, or remove them from those domains in Settings > Domains, then publish again. Nothing was published.`;
}
