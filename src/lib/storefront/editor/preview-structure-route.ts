import { astroDynamicPageAt } from "@/lib/storefront/compiler/astro-dynamic-page";
import {
  staticThemePageRoutesAt,
  type ThemeRouteRecord,
} from "@/lib/storefront/compiler/theme-route-registry";

function normalizeRoutePattern(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

/**
 * Whether a structure report describes the route the editor is showing.
 *
 * The Live Preview boots on `/` and navigates to the selected route, and it
 * reports what is on the page at each step. A report from before it arrived
 * describes another page; taken as this one, its sections were listed in the
 * tree as the selected route's shell for as long as the navigation took.
 *
 * Compared as route patterns, the way the router matched them, with a
 * trailing slash ignored: the router spells an index route `/products/` where
 * the route registry says `/products`. A report that names no route comes
 * from a page with no router to ask and is accepted, as every report was
 * before routes were named.
 */
export function previewStructureMatchesRoute(
  reportedRoutePath: string | undefined,
  selectedRoutePath: string | undefined,
): boolean {
  if (reportedRoutePath === undefined) return true;
  return (
    normalizeRoutePattern(reportedRoutePath) ===
    normalizeRoutePattern(selectedRoutePath ?? "/")
  );
}

/**
 * The Theme page a frame's own navigation landed on, when the editor may
 * follow it there; null otherwise.
 *
 * Only a static page that exactly one registry record names, by the one
 * page rule (`isStaticThemePageRoute`): a dynamic route would need the
 * address the author opened, which a report does not carry, and a layout, a
 * pathless layout, a handler-only route or an endpoint is not a page the
 * editor can show. Compared as `previewStructureMatchesRoute` compares, so
 * an index route's trailing slash still names its page.
 */
export function previewFrameNavigationRoute(
  reportedRoutePath: string,
  routes: readonly ThemeRouteRecord[],
): ThemeRouteRecord | null {
  const matches = staticThemePageRoutesAt(routes, reportedRoutePath);
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * The address the editor may follow a frame's own navigation to; null when
 * there is none.
 *
 * A static page, as {@link previewFrameNavigationRoute} names it, by the
 * registry's path. On an Astro Theme also a concrete address of one dynamic
 * page (`/works/a` of `src/pages/works/[slug].astro`, `astroDynamicPageAt`):
 * there the report is the frame's `location.pathname`, so it does carry the
 * address the author opened. Kept as the frame spelt it, less a trailing
 * slash, so `previewStructureMatchesRoute` reads the next report as this
 * page's. Never on another framework, whose reports name route patterns.
 */
export function previewFrameNavigationAddress(
  reportedRoutePath: string,
  routes: readonly ThemeRouteRecord[],
  framework: string | null | undefined,
): string | null {
  const page = previewFrameNavigationRoute(reportedRoutePath, routes);
  if (page) return page.path;
  if (framework !== "astro") return null;
  return astroDynamicPageAt(routes, reportedRoutePath)
    ? normalizeRoutePattern(reportedRoutePath)
    : null;
}
