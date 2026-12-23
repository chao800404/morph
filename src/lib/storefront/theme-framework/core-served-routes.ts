import type { NativeBuildWarning } from "./cloudflare-native-build";

/**
 * Addresses of a published site that Morph Core answers itself, before the
 * Theme's Worker is asked (`service/storefront-production.service.ts`). A
 * route a Theme has there builds and publishes, and then never runs.
 */
const CORE_SERVED_PATHS: readonly (readonly string[])[] = [
  ["api", "auth"],
  ["api", "store", "customers", "me"],
  ["api", "store", "products"],
  ["api", "store", "assets"],
  ["_morph", "content"],
];

const ROUTE_FILE = /\.(?:astro|html|mdx?|[cm]?[jt]sx?)$/i;

/** The URL segments of an Astro page or endpoint, or null for another file. */
function astroSegments(path: string): string[] | null {
  if (!path.startsWith("src/pages/") || !ROUTE_FILE.test(path)) return null;
  const segments = path
    .slice("src/pages/".length)
    .replace(ROUTE_FILE, "")
    .split("/");
  // Astro makes no route of a file or folder that starts with an underscore.
  return segments.some((segment) => segment.startsWith("_")) ? null : segments;
}

/** The URL segments of a TanStack Start file route, or null for another file. */
function startSegments(path: string): string[] | null {
  if (!path.startsWith("src/routes/") || !ROUTE_FILE.test(path)) return null;
  const segments = path
    .slice("src/routes/".length)
    .replace(ROUTE_FILE, "")
    .split(/[/.]/);
  // The router's default `routeFileIgnorePrefix`.
  if (segments.some((segment) => segment.startsWith("-"))) return null;
  return (
    segments
      // Pathless layouts and route groups add nothing to the URL.
      .filter((segment) => !/^(?:_.*|\(.*\))$/.test(segment))
      // `[_]morph` is a literal underscore; `auth_` only leaves a layout.
      .map((segment) =>
        segment.replace(/_$/, "").replace(/\[([^\]]+)\]/g, "$1"),
      )
  );
}

/**
 * Tells an author about a route of theirs that Core answers instead. It does
 * not refuse the build: the rest of the site works, and Core keeping these
 * addresses is what keeps a shopper's session out of Theme code.
 */
export function coreServedRouteWarnings(
  paths: readonly string[],
): readonly NativeBuildWarning[] {
  return paths.flatMap((path) => {
    const segments = astroSegments(path) ?? startSegments(path);
    const served =
      segments &&
      CORE_SERVED_PATHS.find((prefix) =>
        prefix.every((segment, index) => segments[index] === segment),
      );
    if (!served) return [];
    const url = `/${served.join("/")}`;
    const auth = served[1] === "auth";
    return [
      {
        code: "NATIVE_ROUTE_SERVED_BY_MORPH",
        path,
        message: `${path} never runs on the published site: Morph answers ${url} itself. Move it to another path.${
          auth
            ? ' A sign-in library also needs its own cookie prefix, because Morph removes cookies that start with "better-auth".'
            : ""
        }`,
      },
    ];
  });
}
