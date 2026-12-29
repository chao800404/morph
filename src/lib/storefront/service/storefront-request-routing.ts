import {
  collectPlatformHostnames,
  isConfiguredPlatformHostname,
  isPlatformHostname,
  isPreviewHostname,
  previewHostKind,
} from "./platform-hostnames";
import {
  DispatchNamespaceThemeRuntime,
  LocalDirectThemeRuntime,
  ServiceBindingThemeRuntime,
  UnavailableThemeRuntime,
  type DispatchNamespaceBinding,
  type ThemeServiceBinding,
} from "./theme-runtimes";
import type { ThemeRuntime } from "./theme-runtime.types";
import { releaseWorkerMatchEnabled } from "./theme-worker-build-match";
import { themeWorkerBindingFor } from "./theme-worker-services";

// The hostname rules live in a module with no runtime dependencies, so the
// Core deploy tooling reads the same ones (see platform-hostnames.ts). They
// are exported from here too, where every existing caller imports them.
export {
  collectPlatformHostnames,
  isConfiguredPlatformHostname,
  isPlatformHostname,
  isPreviewHostname,
  isPreviewReservedHostname,
  isReservedPlatformHostname,
  previewHostKind,
  pickPlatformHostnameEnv,
  type PlatformHostnameEnv,
} from "./platform-hostnames";

function safeUrlHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Decides whether a request belongs to the storefront plane.
 *
 * The decision is made purely on hostname: a storefront hostname routes to the
 * storefront for **every** path, so Morph Core's dashboard, editor and server
 * function routes are unreachable from a merchant domain. Path-based carve-outs
 * are deliberately absent — one would expose platform surface on the public
 * site the moment a route moved.
 */
export function shouldRouteToStorefront(
  request: Request,
  env: Record<string, unknown> | undefined,
): boolean {
  const host = request.headers.get("host") ?? safeUrlHostname(request.url);
  if (isPreviewHostname(host, env)) return false;
  const platformHostnames = collectPlatformHostnames(env);
  return !isPlatformHostname(host, platformHostnames);
}

/**
 * Whether Morph Core's own static files may answer this request.
 *
 * Only on an exact platform hostname. A storefront hostname is the merchant's
 * site and a preview hostname is a Theme's, so neither may be answered with
 * the platform's favicon, robots.txt or build assets — whatever those happen
 * to be — and a host that is none of the three (malformed, or simply unknown
 * under a wildcard Route) gets nothing either. Decided by hostname, like the
 * storefront routing above, never by a list of file names: a file added to
 * Morph's `public/` later must not reach a storefront either.
 */
export function mayServePlatformAssets(
  request: Request,
  env: Record<string, unknown> | undefined,
): boolean {
  return resolveRequestPlane(request, env) === "platform";
}

/**
 * Public, session-less, read-only Store API endpoints that a Live Preview or
 * sibling origin may read via GET/HEAD/OPTIONS. Explicitly excludes `/api/store/carts`
 * (whose GET renews inventory reservations) and `/api/store/customers` (session-backed).
 */
const PUBLIC_STORE_READ_PATTERN =
  /^\/api\/store\/(?:products(?:\/|$)|assets\/|collections\/?$|categories\/?$|regions\/?$)/;

export function isPublicStoreReadPath(pathname: string): boolean {
  return PUBLIC_STORE_READ_PATTERN.test(pathname);
}
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The requests a Live Preview host hands to Morph, not the container. */
export function isPreviewStoreRead(method: string, pathname: string): boolean {
  return isPublicStoreReadPath(pathname) && SAFE_METHODS.has(method.toUpperCase());
}

/**
 * Which part of the Worker answers a request, once the preview handlers
 * (`bp-`, `pv-`, the SDK port host) have had their turn.
 *
 * - `storefront`: a merchant hostname; every path goes to the storefront.
 * - `platform`: an exact configured platform hostname. The only plane on
 *   which the CMS (the Start app, Morph's static files) may answer.
 * - `preview-store-api`: the one path a preview host shares with the CMS
 *   app. A Live Preview page reads the catalog and product images from its
 *   own origin (`/api/store/…`, as a published storefront does), and Morph
 *   answers those itself rather than the container. Exactly a `pv-<32 hex>`
 *   host, that prefix, and a read (GET, HEAD, OPTIONS): a published
 *   storefront host serves only catalog reads there too
 *   (storefront-production.service.ts), so nothing a Theme can rely on in
 *   production needs a write on its preview host.
 * - `refused`: everything else, answered 404. A preview host on any other
 *   path that its own handler declined, and any host that is neither a
 *   configured platform hostname nor a routable storefront name (one with
 *   `_`, an unparseable one). Under a wildcard Route the Worker receives
 *   such names, and "not a storefront" must not mean "the CMS".
 */
export type RequestPlane =
  | "storefront"
  | "platform"
  | "preview-store-api"
  | "refused";

export function resolveRequestPlane(
  request: Request,
  env: Record<string, unknown> | undefined,
): RequestPlane {
  const url = safeUrl(request.url);
  const host = request.headers.get("host") ?? url?.hostname ?? null;
  const preview = previewHostKind(host, env);
  if (preview !== null) {
    return preview === "live" &&
      url !== null &&
      isPreviewStoreRead(request.method, url.pathname)
      ? "preview-store-api"
      : "refused";
  }
  const platformHostnames = collectPlatformHostnames(env);
  if (isConfiguredPlatformHostname(host, platformHostnames)) return "platform";
  // Malformed and missing hosts are never storefront traffic either.
  return isPlatformHostname(host, platformHostnames) ? "refused" : "storefront";
}

function safeUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export const DEFAULT_THEME_SERVICE_BINDING = "THEME_WORKER";

/**
 * Maps a storefront to the service binding that reaches its Theme Worker.
 *
 * A single-storefront deployment needs no configuration and uses
 * `THEME_WORKER`. A deployment carrying several storefronts declares one
 * binding per storefront; each is found by its Worker's name
 * (theme-worker-services.ts), or by `MORPH_THEME_SERVICE_BINDINGS`, a JSON
 * object of `{ storefrontId: bindingName }`, when that is set. A storefront
 * with no Worker of its own is refused rather than falling back to another
 * storefront's.
 */
export function resolveThemeServiceBindingName(
  env: Record<string, unknown> | undefined,
  storefrontId: string,
): string | null {
  const target = resolveThemeServiceBindingTarget(env, storefrontId);
  return target.ok ? target.name : null;
}

/**
 * Same mapping as `resolveThemeServiceBindingName`, but says why a storefront
 * has no binding name, as a fixed code that never carries the map's contents.
 */
export function resolveThemeServiceBindingTarget(
  env: Record<string, unknown> | undefined,
  storefrontId: string,
):
  | { ok: true; name: string }
  | { ok: false; unmapped: "MAP_MALFORMED" | "ENTRY_MISSING" } {
  const raw = env?.MORPH_THEME_SERVICE_BINDINGS;
  if (typeof raw !== "string" || raw.trim() === "") {
    const own = themeWorkerBindingFor(env, storefrontId);
    if (own === null) return { ok: false, unmapped: "ENTRY_MISSING" };
    return { ok: true, name: own ?? DEFAULT_THEME_SERVICE_BINDING };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A malformed map must not silently widen into the default binding.
    return { ok: false, unmapped: "MAP_MALFORMED" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, unmapped: "MAP_MALFORMED" };
  }

  const mapped = (parsed as Record<string, unknown>)[storefrontId];
  return typeof mapped === "string" && mapped.trim() !== ""
    ? { ok: true, name: mapped }
    : { ok: false, unmapped: "ENTRY_MISSING" };
}

/**
 * Selects the Theme Worker transport for the current environment.
 *
 * A service binding is the production transport for a single-tenant Morph
 * deployment: the Theme Worker lives in the same Cloudflare account. The
 * dispatch namespace is reserved for a future multi-tenant topology, and a
 * local origin is accepted solely for development. When nothing is configured
 * the runtime fails closed rather than degrading into a substitute renderer.
 */
export function createThemeRuntime(
  env: Record<string, unknown> | undefined,
): ThemeRuntime {
  const environment = env;

  // A presence check only: an env entry that is unset (or a plain value) is
  // not a binding. It cannot tell one binding kind from another — a workerd
  // RPC stub claims every property — so outcomes travel on the resolver's
  // `ok` wrapper, never on a probe of the stub.
  const readServiceBinding = (name: string): ThemeServiceBinding | null => {
    const candidate = environment?.[name];
    return candidate &&
      typeof candidate === "object" &&
      typeof (candidate as ThemeServiceBinding).fetch === "function"
      ? (candidate as ThemeServiceBinding)
      : null;
  };

  // Only the declared theme binding names count. Scanning every env value for a
  // `fetch` method would misclassify unrelated bindings as the Theme Worker and
  // then fail closed instead of falling through to the development transport.
  const hasServiceBinding =
    readServiceBinding(DEFAULT_THEME_SERVICE_BINDING) !== null ||
    (typeof environment?.MORPH_THEME_SERVICE_BINDINGS === "string" &&
      environment.MORPH_THEME_SERVICE_BINDINGS.trim() !== "");

  if (hasServiceBinding) {
    return new ServiceBindingThemeRuntime(
      (resolved) => {
        const target = resolveThemeServiceBindingTarget(
          environment,
          resolved.storefrontId,
        );
        if (!target.ok) return target;
        const binding = readServiceBinding(target.name);
        return binding
          ? { ok: true, binding }
          : { ok: false, unmapped: "BINDING_ABSENT" };
      },
      // The same switch the deployer reads (theme-worker-deployer.factory.ts).
      { releaseWorkerMatch: releaseWorkerMatchEnabled(environment) },
    );
  }

  const dispatcher = environment?.THEME_DISPATCHER as
    | DispatchNamespaceBinding
    | undefined;
  if (dispatcher && typeof dispatcher.get === "function") {
    return new DispatchNamespaceThemeRuntime(dispatcher);
  }

  const localOrigin =
    typeof environment?.MORPH_LOCAL_THEME_ORIGIN === "string"
      ? environment.MORPH_LOCAL_THEME_ORIGIN
      : null;
  if (localOrigin) {
    return new LocalDirectThemeRuntime(localOrigin);
  }

  return new UnavailableThemeRuntime(
    "Storefront runtime is not configured: bind THEME_WORKER to the deployed Theme Worker, or set MORPH_LOCAL_THEME_ORIGIN for local development.",
  );
}
