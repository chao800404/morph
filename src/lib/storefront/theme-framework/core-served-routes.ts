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
  const byAddress = new Map<string, string[]>();
  for (const path of paths) {
    const segments = astroSegments(path) ?? startSegments(path);
    const served =
      segments &&
      CORE_SERVED_PATHS.find((prefix) =>
        prefix.every((segment, index) => segments[index] === segment),
      );
    if (!served) continue;
    const address = `/${served.join("/")}`;
    byAddress.set(address, [...(byAddress.get(address) ?? []), path]);
  }
  return [...byAddress].map(([address, files]) => ({
    code: "NATIVE_ROUTE_SERVED_BY_MORPH",
    path: files[0]!,
    message: `Morph answers ${address} on the published site, so your own code there never runs: ${files.join(", ")}. Move it to another path.${
      address === "/api/auth"
        ? ' A sign-in library also needs its own cookie prefix, because Morph removes cookies that start with "better-auth".'
        : ""
    }`,
  }));
}

const SERVICE_WORKER_FILE = /\.(?:astro|html|vue|svelte|[cm]?[jt]sx?)$/i;
const SERVICE_WORKER_USE =
  /\bserviceWorker\s*(?:\?\.|\.)\s*register\s*\(|\bnew\s+(?:Serwist|Workbox)\s*\(|["'](?:virtual:pwa-register[\w/-]*|vite-plugin-pwa|@vite-pwa\/astro)["']/;

/**
 * Tells an author that their site's root service worker does not run: Core
 * answers its address with one that unregisters itself
 * (`retireRootServiceWorker`), because it could intercept `/__morph`.
 */
export function rootServiceWorkerWarnings(
  files: readonly Readonly<{ path: string; content: string }>[],
): readonly NativeBuildWarning[] {
  const file = files.find(
    ({ path, content }) =>
      SERVICE_WORKER_FILE.test(path) && SERVICE_WORKER_USE.test(content),
  );
  return file
    ? [
        {
          code: "NATIVE_SERVICE_WORKER_NOT_RUN",
          path: file.path,
          message: `This site registers a service worker (${file.path}). Morph does not run one at the site's root yet, so offline pages, push messages and its own caching do not work. The rest of the site does.`,
        },
      ]
    : [];
}
