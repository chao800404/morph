/**
 * A storefront page (and everything under it) served on its own subdomain:
 * `member.example.com/x` is the Theme's `/member/x`.
 *
 * A mapping is a `storefront_domains` row with a `routePath`. This module is
 * the rule for it, with no I/O: which route paths may be mapped, and what a
 * request's host and path mean under a set of mappings
 * ({@link resolveSubdomainMapping}). The published storefront applies it to
 * every request (`StorefrontProductionService.handleRequest`).
 *
 * Pure and client-safe.
 */

export type SubdomainMapping = Readonly<{
  hostname: string;
  routePath: string;
}>;

/**
 * First path segments that are Core's or the dashboard's, never a Theme
 * page's to hand to a subdomain. Compared without case, so no spelling of
 * one reaches a mapping. `_storefront-media` is published media, which Core
 * serves on every storefront host (`PUBLISHED_MEDIA_PATH_PREFIX`).
 */
export const RESERVED_MAPPED_ROUTE_SEGMENTS = [
  "__morph",
  "_morph",
  "_storefront-media",
  "api",
  "admin",
  "dashboard",
] as const;

export const MAPPED_ROUTE_PATH_MAX_LENGTH = 255;

const SEGMENT_PATTERN = /^[A-Za-z0-9._~-]+$/;

/** Trimmed, with trailing slashes dropped. Case is kept: paths have it. */
export function normalizeMappedRoutePath(value: string): string {
  const trimmed = value.trim();
  return trimmed.replace(/\/+$/, "") || (trimmed.startsWith("/") ? "/" : "");
}

const firstSegment = (path: string) =>
  path.split("/", 2)[1]?.toLowerCase() ?? "";

/** Whether `path` is one of Core's own, by its first segment. */
export function isReservedMappedRoutePath(path: string): boolean {
  return (RESERVED_MAPPED_ROUTE_SEGMENTS as readonly string[]).includes(
    firstSegment(path),
  );
}

/**
 * Why a normalized route path cannot be mapped to a subdomain, or null when
 * it can. A fixed path of plain segments only: no root, no parameter, query,
 * fragment, encoding or dot segment, and nothing of Core's.
 */
export function mappedRoutePathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "Enter a path that starts with /";
  if (path === "/") return "The home page cannot be moved to a subdomain";
  if (path.length > MAPPED_ROUTE_PATH_MAX_LENGTH) {
    return `Enter a path of at most ${MAPPED_ROUTE_PATH_MAX_LENGTH} characters`;
  }
  const segments = path.slice(1).split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return "Enter a path such as /member, without empty or dot segments";
    }
    if (!SEGMENT_PATTERN.test(segment)) {
      return "Enter a fixed page path such as /member, without parameters, query or encoded characters";
    }
  }
  if (isReservedMappedRoutePath(path)) {
    return `/${segments[0]} is reserved and cannot be moved to a subdomain`;
  }
  return null;
}

/** Whether `path` is `prefix` or inside its subtree, on a segment boundary. */
const isWithin = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

/**
 * Whether two mapped routes would claim the same URLs: equal, or one inside
 * the other's subtree. Two hosts for such routes have no single answer.
 */
export function routePathsOverlap(a: string, b: string): boolean {
  return isWithin(a, b) || isWithin(b, a);
}

export type SubdomainResolution =
  | Readonly<{ kind: "none" }>
  /** Serve `path` (a Theme path) for this request, on the host it came to. */
  | Readonly<{ kind: "rewrite"; path: string }>
  /** Answer 301 or 302 to `https://{host}{path}` (the caller appends the query). */
  | Readonly<{ kind: "redirect"; status: 301 | 302; host: string; path: string }>;

const NONE: SubdomainResolution = { kind: "none" };

const normalizeHost = (host: string) =>
  host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

/**
 * A request path this rule can reason about: absolute, one leading slash,
 * and nothing that a later decode or normalization could turn into a step
 * out of the mapped subtree (dot segments, a backslash, or an encoded dot,
 * slash or backslash). Anything else is left to the caller as it is.
 */
function isPlainRequestPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (path.includes("\\")) return false;
  if (/%(?:2e|2f|5c)/i.test(path)) return false;
  return !path.split("/").some((segment) => segment === "." || segment === "..");
}

const stripPrefix = (path: string, prefix: string) =>
  path.slice(prefix.length) || "/";

const splitSegments = (path: string): string[] => {
  const normalized = normalizeMappedRoutePath(path);
  return normalized === "/" ? [] : normalized.slice(1).split("/");
};

const isCatchAllSegment = (segment: string) =>
  segment === "$" ||
  (segment.startsWith("[...") && segment.endsWith("]")) ||
  (segment.startsWith("[[...") && segment.endsWith("]]"));

const isDynamicSegment = (segment: string) =>
  (segment.startsWith("$") && segment.length > 1) ||
  (segment.startsWith("[") && segment.endsWith("]") && !isCatchAllSegment(segment));

/**
 * Whether `requestPath` matches any route pattern in a build's route manifest
 * (static paths, TanStack Start `$param` / `$` splats, and Astro `[param]` /
 * `[...rest]` patterns). Pure and exact on static segments.
 */
export function matchesManifestRoute(
  requestPath: string,
  routePatterns: readonly string[],
): boolean {
  const reqSegs = splitSegments(requestPath);
  for (const rawPattern of routePatterns) {
    if (!rawPattern.startsWith("/")) continue;
    const patSegs = splitSegments(rawPattern);
    let matched = true;
    let i = 0;
    for (; i < patSegs.length; i++) {
      const pat = patSegs[i]!;
      if (isCatchAllSegment(pat)) {
        // Splat/rest at the end matches zero or more remaining segments.
        if (i === patSegs.length - 1) return true;
        matched = false;
        break;
      }
      if (i >= reqSegs.length) {
        matched = false;
        break;
      }
      const req = reqSegs[i]!;
      if (pat !== req && !isDynamicSegment(pat)) {
        matched = false;
        break;
      }
    }
    if (matched && i === reqSegs.length) return true;
  }
  return false;
}

/**
 * What a request means under the storefront's page subdomains.
 *
 * - On a mapped subdomain: a path that already carries the mapped prefix is
 *   301'd to the same host without it (so the Theme's root-relative links
 *   and redirects converge); a GET/HEAD path that does not match a route under
 *   the mapped prefix but matches a main-site route in `options.routePaths`
 *   is 302'd to `options.primaryHostname` (design rule 7); every other path
 *   is rewritten into the mapped subtree.
 * - On any other host: the mapped route and its subtree are 301'd to the
 *   subdomain, which is canonical.
 * - `/__morph/*` and Core's other paths are never rewritten or redirected,
 *   on any host: Core answers them for the host they came to.
 *
 * Only GET and HEAD are redirected (`options.method`, GET when absent). On a
 * mapped subdomain any other method is served where the 301 would have led.
 *
 * `path` is the URL's pathname, as received (not decoded). `mappings` are
 * the ones in force: the caller passes only rows it serves (an active domain
 * whose route the live release has). The caller also serves the release's
 * own client assets (an exact manifest hit) before applying a rewrite; this
 * function knows no release.
 */
export function resolveSubdomainMapping(
  host: string,
  path: string,
  mappings: readonly SubdomainMapping[],
  options: Readonly<{
    method?: string;
    primaryHostname?: string;
    routePaths?: readonly string[];
  }> = {},
): SubdomainResolution {
  if (!isPlainRequestPath(path) || isReservedMappedRoutePath(path)) return NONE;
  const usable = mappings.filter(
    (mapping) => mappedRoutePathProblem(mapping.routePath) === null,
  );
  if (usable.length === 0) return NONE;

  const method = (options.method ?? "GET").toUpperCase();
  const redirects = method === "GET" || method === "HEAD";
  const requestHost = normalizeHost(host);

  const own = usable.find(
    (mapping) => normalizeHost(mapping.hostname) === requestHost,
  );
  if (own) {
    if (isWithin(path, own.routePath)) {
      return redirects
        ? {
            kind: "redirect",
            status: 301,
            host: normalizeHost(own.hostname),
            path: stripPrefix(path, own.routePath),
          }
        : { kind: "rewrite", path };
    }
    const rewritten = path === "/" ? own.routePath : `${own.routePath}${path}`;
    if (
      redirects &&
      path !== "/" &&
      options.routePaths &&
      options.routePaths.length > 0 &&
      !matchesManifestRoute(rewritten, options.routePaths) &&
      matchesManifestRoute(path, options.routePaths)
    ) {
      const other = usable
        .filter(
          (mapping) =>
            normalizeHost(mapping.hostname) !== requestHost &&
            isWithin(path, mapping.routePath),
        )
        .sort((a, b) => b.routePath.length - a.routePath.length)[0];
      if (other) {
        return {
          kind: "redirect",
          status: 301,
          host: normalizeHost(other.hostname),
          path: stripPrefix(path, other.routePath),
        };
      }
      const primary = options.primaryHostname
        ? normalizeHost(options.primaryHostname)
        : "";
      if (primary && primary !== requestHost) {
        return {
          kind: "redirect",
          status: 302,
          host: primary,
          path,
        };
      }
    }
    return { kind: "rewrite", path: rewritten };
  }

  if (!redirects) return NONE;
  const target = usable
    .filter((mapping) => isWithin(path, mapping.routePath))
    .sort((a, b) => b.routePath.length - a.routePath.length)[0];
  return target
    ? {
        kind: "redirect",
        status: 301,
        host: normalizeHost(target.hostname),
        path: stripPrefix(path, target.routePath),
      }
    : NONE;
}
