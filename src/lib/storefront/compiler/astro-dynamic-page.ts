import {
  staticThemePageRoutesAt,
  type ThemeRouteRecord,
} from "./theme-route-registry";

/** One decoded path segment in NFC, or null when it does not decode. */
function decodedSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment).normalize("NFC");
  } catch {
    return null;
  }
}

export type AstroDynamicPageMatch = Readonly<{
  route: ThemeRouteRecord;
  /** The route's parameters at this address, decoded, in NFC. */
  params: Readonly<Record<string, string>>;
}>;

/**
 * The one dynamic `.astro` page a concrete address is an address of, with
 * its parameters (collections v1 PR 3: the page of one collection entry,
 * `/works/a` for `src/pages/works/[slug].astro`).
 *
 * Deliberately narrower than Astro's own matching, and null wherever Core
 * would have to guess which file Astro serves:
 *
 * - a static page at the address is that address's page, never a dynamic one;
 * - only whole-segment parameters (`[slug]`); a route with a rest parameter
 *   (`[...path]`) or a parameter inside a segment (`post-[id]`) matches
 *   nothing here;
 * - two dynamic pages that both match are an ambiguity, not a choice.
 *
 * `address` is a path as the preview names it (`location.pathname`): it may
 * be percent-encoded and may end with a slash.
 */
export function astroDynamicPageAt(
  routes: readonly ThemeRouteRecord[],
  address: string,
): AstroDynamicPageMatch | null {
  if (!address.startsWith("/")) return null;
  const segments: string[] = [];
  for (const raw of address.split("/").filter((part) => part !== "")) {
    const segment = decodedSegment(raw);
    if (segment === null || segment === "." || segment === "..") return null;
    if (segment.includes("/")) return null;
    segments.push(segment);
  }
  const normalized = `/${segments.map(encodeURIComponent).join("/")}`;
  if (
    staticThemePageRoutesAt(routes, normalized).length > 0 ||
    staticThemePageRoutesAt(routes, `/${segments.join("/")}`).length > 0
  ) {
    return null;
  }
  const matches: AstroDynamicPageMatch[] = [];
  for (const route of routes) {
    if (
      route.kind !== "route" ||
      !route.dynamic ||
      route.isEndpoint ||
      !route.sourcePath.endsWith(".astro")
    ) {
      continue;
    }
    const pattern = route.path.split("/").filter((part) => part !== "");
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < pattern.length; index += 1) {
      const part = decodedSegment(pattern[index]!);
      const parameter = part === null ? null : /^\[([^\]\[.]+)\]$/.exec(part);
      if (part === null || (!parameter && /[\[\]]/.test(part))) {
        matched = false;
        break;
      }
      if (parameter) {
        if (Object.prototype.hasOwnProperty.call(params, parameter[1]!)) {
          matched = false;
          break;
        }
        params[parameter[1]!] = segments[index]!;
      } else if (part !== segments[index]) {
        matched = false;
        break;
      }
    }
    if (matched && Object.keys(params).length > 0) {
      matches.push({ route, params });
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}
