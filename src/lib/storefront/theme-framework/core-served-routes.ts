import type { NativeBuildWarning } from "./cloudflare-native-build";

type SourceFile = Readonly<{ path: string; content: string }>;

/**
 * Store API addresses Core answers on a published site when the release has
 * no route of its own there (`service/storefront-production.service.ts`).
 */
const YIELDED_PATHS: readonly (readonly string[])[] = [
  ["api", "auth"],
  ["api", "store", "customers", "me"],
  ["api", "store", "products"],
  ["api", "store", "assets"],
  ["api", "store", "orders"],
];

/** Core's on every site: a route a Theme has there never runs. */
const CORE_PATHS: readonly (readonly string[])[] = [["_morph", "content"]];

const ROUTE_SOURCE = /\.(?:astro|vue|svelte|mdx?|[cm]?[jt]sx?)$/i;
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

/** The URL segments of a Pages Function, or null for another file. */
function functionSegments(path: string): string[] | null {
  if (!/^functions\/.+\.[cm]?[jt]s$/.test(path)) return null;
  const segments = path
    .slice("functions/".length)
    .replace(/\.[cm]?[jt]s$/, "")
    .split("/");
  if (segments.at(-1) === "_middleware") return null;
  if (segments.at(-1) === "index") segments.pop();
  return segments;
}

const routeSegments = (path: string) =>
  astroSegments(path) ?? startSegments(path) ?? functionSegments(path);

const REST = /^(?:\$|\[\.\.\..+\]|\[\[.+\]\])$/;
const PARAMETER = /^(?:\$.+|\[.+\])$/;

const isAt = (segments: readonly string[], address: readonly string[]) =>
  address.every((part, index) => segments[index] === part);

/** Whether a route with parameters can answer something at `address`. */
function reaches(segments: readonly string[], address: readonly string[]) {
  for (const [index, part] of address.entries()) {
    const segment = segments[index];
    if (segment === undefined) return false;
    if (REST.test(segment)) return true;
    if (segment !== part && !PARAMETER.test(segment)) return false;
  }
  return true;
}

const USES_SDK = /["'`]@morph\/(?:sdk|storefront-runtime)\b/;

/** The site's own Worker entry, when its Wrangler config names a file. */
function ownWorkerEntry(files: readonly SourceFile[]) {
  const config = files.find(({ path }) => /^wrangler\.jsonc?$/.test(path));
  const main = config && /"main"\s*:\s*"([^"]+)"/.exec(config.content)?.[1];
  const path = main?.replace(/^\.\//, "");
  return files.find((file) => file.path === path);
}

/**
 * The Store API addresses this site answers itself, so that a project keeps
 * the API it has. Frozen in the build's manifest; Core reads it per release.
 *
 * A route file at the address always wins. A route that would only match it
 * (`src/pages/api/[...path].ts`), or the site's own Worker entry, wins on a
 * site that does not use the Morph SDK: on one that does, these addresses are
 * the Core API its pages may call.
 */
export function siteOwnedRoutes(files: readonly SourceFile[]): string[] {
  const routes = files.flatMap(({ path }) => {
    const segments = routeSegments(path);
    return segments ? [segments] : [];
  });
  const usesSdk = files.some(
    ({ path, content }) => ROUTE_SOURCE.test(path) && USES_SDK.test(content),
  );
  const entry = usesSdk ? undefined : ownWorkerEntry(files);
  const entryServesApi =
    !!entry && /["'`]\/api\b/.test(entry.content);
  return YIELDED_PATHS.filter(
    (address) =>
      entryServesApi ||
      routes.some(
        (segments) =>
          isAt(segments, address) ||
          (!usesSdk && segments[0] === "api" && reaches(segments, address)),
      ),
  ).map((address) => `/${address.join("/")}`);
}

const YIELDED = new Set(YIELDED_PATHS.map((path) => `/${path.join("/")}`));

/** Whether a release's manifest gives the site this request's address. */
export function siteAnswers(siteRoutes: unknown, pathname: string): boolean {
  return (
    Array.isArray(siteRoutes) &&
    siteRoutes.some(
      (address) =>
        YIELDED.has(address) &&
        (pathname === address || pathname.startsWith(`${address}/`)),
    )
  );
}

/**
 * Tells an author about a route of theirs that Core answers instead. It does
 * not refuse the build: the rest of the site works.
 */
export function coreServedRouteWarnings(
  paths: readonly string[],
): readonly NativeBuildWarning[] {
  return CORE_PATHS.flatMap((address) => {
    const files = paths.filter((path) => {
      const segments = routeSegments(path);
      return segments && isAt(segments, address);
    });
    return files.length === 0
      ? []
      : [
          {
            code: "NATIVE_ROUTE_SERVED_BY_MORPH",
            path: files[0]!,
            message: `Morph answers /${address.join("/")} on the published site, so your own code there never runs: ${files.join(", ")}. Move it to another path.`,
          },
        ];
  });
}

const SERVICE_WORKER_FILE = /\.(?:astro|html|vue|svelte|[cm]?[jt]sx?)$/i;
const SERVICE_WORKER_USE =
  /\bserviceWorker\s*(?:\?\.|\.)\s*register\s*\(|\bnew\s+(?:Serwist|Workbox)\s*\(|["'](?:virtual:pwa-register[\w/-]*|vite-plugin-pwa|@vite-pwa\/astro)["']/;

/**
 * Tells an author where their site's service worker runs: on the published
 * site. A preview's host serves one that unregisters itself
 * (`retireRootServiceWorker`), so that no preview shows a page an earlier
 * build cached.
 */
export function serviceWorkerWarnings(
  files: readonly Readonly<{ path: string; content: string }>[],
): readonly NativeBuildWarning[] {
  const file = files.find(
    ({ path, content }) =>
      SERVICE_WORKER_FILE.test(path) && SERVICE_WORKER_USE.test(content),
  );
  return file
    ? [
        {
          code: "NATIVE_SERVICE_WORKER_PUBLISHED_ONLY",
          path: file.path,
          message: `This site registers a service worker (${file.path}). It runs on the published site only; previews do not run it, so offline pages and push messages cannot be tried there.`,
        },
      ]
    : [];
}
