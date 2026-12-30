import { workerFirst } from "../theme-framework/worker-first";
import {
  applyStaticAssetHeaders,
  matchStaticRedirect,
  parseStaticHeadersFile,
  parseStaticRedirectsFile,
} from "../theme-framework/pages-routing-config";
import {
  derivePagesAccessHandoffKey,
  enforcePagesProtectedRoute,
  matchesProtectedRoute,
  MORPH_ACCESS_PROOF_HEADER,
  signPagesAccessProof,
  type CloudflareAccessPolicy,
} from "../pages-access-guard";
import { protectedPath } from "../staff-paths";
import {
  isReservedMappedRoutePath,
  resolveSubdomainMapping,
  type SubdomainResolution,
} from "../subdomain-mapping";
import {
  isPlatformPath,
  isRootServiceWorkerRequest,
  isServiceWorkerRequest,
  retireRootServiceWorker,
} from "../storefront-path";
import {
  guardServiceWorker,
  isScriptResponse,
  SERVICE_WORKER_GUARD_PATH,
  serviceWorkerGuardResponse,
} from "../service-worker-guard";
import { siteAnswers } from "../theme-framework/core-served-routes";
import { auditStaffAccess, dispatchApi, grantCookie } from "./storefront-api";
import { independentPublicHtml } from "../theme-framework/native-start-ssg";
import { applyLibrarySvgHeaders } from "@/lib/asset/svg-delivery";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import { matchRegisteredStaticPage, serveStaticAstro } from "./astro-static-response";
import {
  readRegisteredStaticPages,
} from "../compiler/theme-static-page-reader";
import {
  lookupPublishedMedia,
  parsePublishedMediaPath,
  type PublishedMediaPorts,
} from "./storefront-media-delivery";
import {
  requestedImageWidth,
  serveImageWidth,
  type ImageVariantRuntime,
} from "./storefront-image-variant";
import {
  PRODUCTION_ARTIFACT_POLICY,
  sanitizeArtifactPath,
  serveThemeArtifact,
} from "./theme-artifact-server";
import {
  resolveStorefrontHost,
  type ResolvedStorefrontHost,
  type StorefrontHostResolverDeps,
} from "./storefront-host-resolver";
import {
  resolveStorefrontContent,
  type ContentRuntimePorts,
} from "./storefront-content-runtime";
import {
  STOREFRONT_CONTENT_INVALID_READ,
  storefrontContentScopedBody,
  storefrontContentScopedRead,
} from "./storefront-content-read";
import {
  STOREFRONT_COLLECTION_INVALID_READ,
  answerCollectionRead,
  storefrontCollectionRead,
  type StorefrontCollectionsContent,
} from "../collections/collection-read";
import {
  signStorefrontRenderContext,
  STOREFRONT_RENDER_CONTEXT_HEADER,
  verifyStorefrontRenderContext,
  type UnreleasedSource,
} from "./storefront-render-context";
import type {
  ThemeRuntime,
  ThemeRuntimeFailure,
  ThemeRuntimeNotConfigured,
} from "./theme-runtime.types";
import { isolateSvgResponse, isSvgContentType } from "../theme-svg-isolation";
import { mediaRange } from "./media-range";
import { withoutClearSiteData, withoutPlatformCookies } from "./preview-proxy-credentials";
import { THEME_BUILD_MISMATCH_RETRY_AFTER_SECONDS } from "./theme-worker-build-match";
import { carriesPlatformCredentialCookie } from "@/lib/auth/platform-cookies";
import { refuseCrossOriginWrite } from "@/server/same-origin-write";

/**
 * A customer write on a storefront host that carries the platform session
 * cookie must come from that storefront's own origin (same-origin-write.ts),
 * as cookie-carrying writes to the Core Store API must. The cookie is
 * ambient, so a page on another host of the same site would otherwise send it
 * with a `text/plain` POST, which needs no preflight.
 *
 * The allowed origin is the request's own: this host was resolved from the
 * request by routing as an active storefront domain, so it is the store's,
 * not a value the sender picks. Writes with no platform cookie are not
 * checked: they carry no session to ride on (an order transfer's accept and
 * decline are authorised by their token).
 */
async function refuseCredentialedCrossOriginWrite(
  request: Request,
): Promise<Response | null> {
  return carriesPlatformCredentialCookie(request.headers)
    ? refuseCrossOriginWrite(request)
    : null;
}

const DEFAULT_CLIENT_ASSETS_DIRECTORY = "runtime/client";
const STOREFRONT_AUTH_POST_PATHS = new Set([
  "/sign-in/email",
  "/sign-up/email",
  "/sign-out",
  "/email-otp/send-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/reset-password",
]);

const STOREFRONT_CUSTOMER_PATH =
  /^customers\/me(?:\/addresses(?:\/[A-Za-z0-9_-]{1,128})?|\/orders(?:\/[A-Za-z0-9_-]{1,128}(?:\/(?:returns(?:\/[A-Za-z0-9_-]{1,128})?|returnable-items|claims|exchanges))?)?)?$/;

/**
 * Platform-owned path a Theme reads its published content from.
 *
 * Served by Morph Core rather than the Theme Worker: only Morph Core knows
 * which release is active, and content must come from that release's immutable
 * publication, never from a draft.
 */
export const STOREFRONT_CONTENT_PATH = "/_morph/content";

/**
 * Headers that keep every `/_morph/content` answer out of Cloudflare's edge
 * cache (`Cloudflare-CDN-Cache-Control`) and any other CDN's
 * (`CDN-Cache-Control`), while `Cache-Control` still governs the browser.
 */
export const STOREFRONT_CONTENT_EDGE_CACHE_BYPASS = {
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
} as const;

/**
 * Reads the client assets directory from the canonical manifest.
 *
 * The artifact store maps the runner's `metadata` onto the canonical `runtime`
 * block before persisting, and D1 stores the canonical shape — so production
 * must read `runtime`, not `metadata`.
 */
function readClientAssetsDirectory(resolved: ResolvedStorefrontHost): string {
  const runtime = resolved.manifest?.runtime;
  const value = runtime?.clientAssetsDirectory;
  if (typeof value === "string" && value.trim() !== "") {
    return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  }
  return DEFAULT_CLIENT_ASSETS_DIRECTORY;
}

/**
 * Whether `pathname` names, exactly, a file the release ships to browsers
 * (a script, a stylesheet, an image, `robots.txt`): the manifest hit
 * `tryServeClientAsset` serves. HTML is left out, since a page is what a
 * page subdomain moves. Reads the manifest only.
 */
function isDeclaredClientFile(
  pathname: string,
  resolved: ResolvedStorefrontHost,
): boolean {
  let requested: string;
  try {
    requested = sanitizeArtifactPath(pathname);
  } catch {
    return false;
  }
  if (requested === "" || /\.html?$/i.test(requested)) return false;
  const candidate = `${readClientAssetsDirectory(resolved)}/${requested}`;
  const files = Array.isArray(resolved.manifest?.files)
    ? resolved.manifest.files
    : [];
  const file = files.find((entry) => entry.path === candidate);
  if (!file) return false;
  const mime = file.contentType?.split(";")[0]?.trim().toLowerCase();
  return mime !== "text/html" && mime !== "application/xhtml+xml";
}

/**
 * The 301 between a store's main host and a page subdomain. Scheme, port and
 * query are the request's own; only the host and the path change. Not stored:
 * a mapping is a setting, and changing it must take effect at once.
 */
function subdomainRedirect(
  url: URL,
  target: Readonly<{ status: 301 | 302; host: string; path: string }>,
): Response {
  const port = url.port ? `:${url.port}` : "";
  return new Response(null, {
    status: target.status,
    headers: {
      Location: `${url.protocol}//${target.host}${port}${target.path}${url.search}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const ROUTE_MANIFEST_PATHS_CACHE_MAX = 64;
const routeManifestPathsCache = new Map<string, readonly string[] | undefined>();

/**
 * Extracts page route patterns from an active build's `routeManifestJson` once
 * per build (bounded cache), or `undefined` for legacy / unreadable / errored
 * manifests (falling back to Rule 5).
 */
function parseManifestRoutePaths(
  buildId: string,
  routeManifestJson: string | null | undefined,
): readonly string[] | undefined {
  if (!routeManifestJson) return undefined;
  const cacheKey = `${buildId}\0${routeManifestJson}`;
  if (routeManifestPathsCache.has(cacheKey)) {
    return routeManifestPathsCache.get(cacheKey);
  }
  let result: readonly string[] | undefined;
  try {
    const parsed = JSON.parse(routeManifestJson) as {
      status?: unknown;
      pages?: unknown;
    };
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed.status === undefined || parsed.status === "ok") &&
      Array.isArray(parsed.pages)
    ) {
      const paths: string[] = [];
      for (const page of parsed.pages) {
        if (
          page &&
          typeof page === "object" &&
          typeof (page as { path?: unknown }).path === "string"
        ) {
          paths.push((page as { path: string }).path);
        }
      }
      result = paths.length > 0 ? paths : undefined;
    }
  } catch {
    result = undefined;
  }
  if (routeManifestPathsCache.size >= ROUTE_MANIFEST_PATHS_CACHE_MAX) {
    const oldest = routeManifestPathsCache.keys().next().value;
    if (oldest !== undefined) routeManifestPathsCache.delete(oldest);
  }
  routeManifestPathsCache.set(cacheKey, result);
  return result;
}

function errorResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * What a shopper sees when the Theme runtime cannot serve the request.
 *
 * Fixed copy: it names no variable, binding, origin or reason. What an
 * operator needs goes to the server log as a fixed code instead.
 */
export const THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE =
  "This store is temporarily unavailable. Please try again later.";

/** Fixed operator hint per not-configured code. Never built from env values. */
const THEME_RUNTIME_NOT_CONFIGURED_HINTS: Record<
  ThemeRuntimeNotConfigured["code"],
  string
> = {
  NO_TRANSPORT:
    "Set THEME_WORKER, or MORPH_LOCAL_THEME_ORIGIN for local development.",
  BINDING_UNMAPPED:
    "Map this storefront in MORPH_THEME_SERVICE_BINDINGS to a declared service binding.",
  DISPATCH_UNBOUND: "Bind THEME_DISPATCHER to the dispatch namespace.",
};

export const THEME_RUNTIME_FAILURE_LOG_LABEL =
  "[storefront] Theme runtime failure";

/**
 * Code a remote Theme runtime answers with when Core holds no secret to sign
 * the render context: a non-cacheable 503, before any Theme code runs.
 */
export const RENDER_CONTEXT_UNCONFIGURED = "RENDER_CONTEXT_UNCONFIGURED";

export const RENDER_CONTEXT_UNCONFIGURED_LOG_LABEL =
  "[storefront] Render context unconfigured";

/**
 * Logged when the Theme Worker that answered runs another build than the
 * release Core resolved (`theme-worker-build-match.ts`).
 */
export const THEME_RUNTIME_MISMATCH_LOG_LABEL =
  "[storefront] Theme Worker build mismatch";

/**
 * The one place a failed Theme runtime result becomes a public response.
 *
 * A not-configured failure keeps the runtime's status and the standard error
 * headers, sends fixed public copy, and logs one line of fixed fields: a code,
 * the runtime kind, the status, the storefront id, and allow-listed fields
 * (sub-code, operator hint). The runtime's free-text message is never logged
 * or sent for this class.
 *
 * Other reasons still pass their message through unchanged; moving them onto
 * the same fixed-code path is a separate follow-up.
 */
function themeRuntimeFailureResponse(
  failure: ThemeRuntimeFailure,
  runtimeKind: ThemeRuntime["kind"],
  resolved: ResolvedStorefrontHost,
): Response {
  if (failure.reason === "RUNTIME_MISMATCH") {
    // Expected during a deploy swap; logged as fixed fields (ids Core
    // resolved, never anything the Worker sent), and answered with fixed
    // copy that no cache may keep and a client may retry shortly.
    console.error(THEME_RUNTIME_MISMATCH_LOG_LABEL, {
      code: failure.mismatch,
      runtime: runtimeKind,
      status: failure.status,
      storefrontId: resolved.storefrontId,
      releaseId: resolved.releaseId,
      themeBuildId: resolved.themeBuildId,
    });
    const response = errorResponse(
      failure.status,
      THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE,
    );
    response.headers.set(
      "Retry-After",
      String(THEME_BUILD_MISMATCH_RETRY_AFTER_SECONDS),
    );
    return response;
  }
  if (failure.reason !== "RUNTIME_NOT_CONFIGURED") {
    return errorResponse(failure.status, failure.message);
  }
  const { notConfigured } = failure;
  console.error(THEME_RUNTIME_FAILURE_LOG_LABEL, {
    code: notConfigured.code,
    ...(notConfigured.code === "BINDING_UNMAPPED"
      ? { subcode: notConfigured.subcode }
      : {}),
    runtime: runtimeKind,
    status: failure.status,
    storefrontId: resolved.storefrontId,
    hint: THEME_RUNTIME_NOT_CONFIGURED_HINTS[notConfigured.code],
  });
  return errorResponse(failure.status, THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE);
}

export const STATIC_PAGE_FAILURE_LOG_LABEL =
  "[storefront] Static page unavailable";

/** Fixed public copy; what an operator needs goes to the log as a code. */
export const STATIC_PAGE_UNAVAILABLE_MESSAGE =
  "SSG_ARTIFACT_UNAVAILABLE: This page is temporarily unavailable. Please try again later.";

function privateSameOriginResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of Array.from(headers.keys())) {
    if (name.toLowerCase().startsWith("access-control-")) headers.delete(name);
  }
  headers.set("Cache-Control", "private, no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * What a Theme Worker response is sent with when its author says nothing of
 * caching, or says what may not hold for this response.
 */
export const THEME_RESPONSE_CACHE_CONTROL = "private, no-store";

/** Read again on every request, never answered from a copy. */
const REVALIDATION_HEADERS = ["if-none-match", "if-modified-since", "range", "if-range"];

/** Headers that would let a CDN cache a response beyond `Cache-Control`. */
const THEME_CDN_CACHE_HEADERS = [
  "CDN-Cache-Control",
  "Cloudflare-CDN-Cache-Control",
  "Surrogate-Control",
] as const;

/** Whether a shared cache may keep a response with this `Cache-Control`. */
const sharedCacheable = (value: string) =>
  !/(?:^|[\s,])(?:private|no-store|no-cache)(?:$|[\s,=])/i.test(value);

/**
 * Sends a Theme Worker response with its author's `Cache-Control`, which the
 * browser obeys as it would without Morph, and keeps it out of every cache in
 * between: Core cannot tell which release or which session an edge copy came
 * from. An author's shared TTL is honoured one step earlier, in the Theme
 * Worker's own cache, keyed by release and content
 * (theme-worker-page-cache.ts).
 *
 * A route behind Core's own access check, and a response that sets a cookie
 * while letting a shared cache keep it, are `private, no-store`.
 *
 * Only headers change: the body stream is handed on unread, so a streamed
 * render stays streamed. A WebSocket upgrade is passed on untouched: it is
 * never cached, and a rebuilt 101 response cannot be constructed.
 */
function withThemeResponseCachePolicy(
  response: Response,
  accessVerified: boolean,
): Response {
  if (
    response.status === 101 ||
    (response as { webSocket?: unknown }).webSocket
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const name of THEME_CDN_CACHE_HEADERS) headers.delete(name);
  headers.set("CDN-Cache-Control", "no-store");
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  const authored = headers.get("cache-control");
  if (
    !authored?.trim() ||
    accessVerified ||
    (headers.has("set-cookie") && sharedCacheable(authored))
  )
    headers.set("Cache-Control", THEME_RESPONSE_CACHE_CONTROL);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Owner decision 3 for a registered static page Core answers itself: no
 * shared cache may keep it, and a request carrying an identity (login, cart,
 * preview, Authorization) or a query, or a response setting a cookie, is
 * never kept by the browser either. An anonymous page keeps its release-bound
 * revalidation (`private, no-cache` with the release-scoped ETag).
 */
function withStaticPageCachePolicy(
  request: Request,
  url: URL,
  response: Response,
): Response {
  const headers = new Headers(response.headers);
  headers.set("CDN-Cache-Control", "no-store");
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  const personalized =
    request.headers.has("cookie") ||
    request.headers.has("authorization") ||
    [...request.headers.keys()].some((key) => key.toLowerCase().startsWith("x-morph-")) ||
    url.search !== "" ||
    headers.has("set-cookie");
  if (response.status >= 400) headers.set("Cache-Control", "no-store");
  else if (personalized) headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export type StorefrontProductionServiceOptions = Readonly<{
  verifyStaff?: (token: string, site: string, host: string) => Promise<import("./storefront-api").StaffPrincipal | null>;
  staffHandler?: (request: Request, site: string) => Promise<Response>;
  /** Optional Cloudflare Access policy resolver for protected Pages Functions routes. */
  accessPolicyResolver?: (storefrontId: string, hostname: string) => Promise<CloudflareAccessPolicy | null> | CloudflareAccessPolicy | null;
  astroThemes?: boolean;
  runtime: ThemeRuntime;
  r2Bucket?: R2BucketLike;
  resolverDeps?: StorefrontHostResolverDeps;
  contentPorts?: ContentRuntimePorts;
  /**
   * A release's published collections, for the collection reads of
   * `/_morph/content` (`collection-read.ts`): each collection the release's
   * source declares with its sealed entries, or null when the release does
   * not hold the publication the read was resolved to. Without it every
   * collection read is refused.
   */
  collectionPorts?: Readonly<{
    getReleaseCollections(input: {
      storefrontId: string;
      releaseId: string;
      publicationId: string | null;
      /** From a verified render context only. */
      unreleasedSource?: UnreleasedSource;
    }): Promise<StorefrontCollectionsContent | null>;
  }>;
  /** Required to serve published CMS media on the merchant hostname. */
  mediaPorts?: PublishedMediaPorts;
  /** Resizes published pictures; without it a width answers the original. */
  imageVariants?: ImageVariantRuntime;
  catalogHandler?: (
    request: Request,
    resolved: ResolvedStorefrontHost,
  ) => Promise<Response | null>;
  /** Better Auth endpoints allowed on the resolved, first-party store host. */
  storefrontAuthHandler?: (
    request: Request,
    resolved: ResolvedStorefrontHost,
  ) => Promise<Response>;
  /** Customer-owned Store API paths, with identity resolved from the session cookie. */
  storefrontCustomerApiHandler?: (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    request: Request,
    resolved: ResolvedStorefrontHost,
  ) => Promise<Response | null>;
  /** The one token-authorized Store API mutation exposed on merchant hosts. */
  orderTransferConfirmationHandler?: (
    request: Request,
    resolved: ResolvedStorefrontHost,
    orderId: string,
    action: "accept" | "decline",
  ) => Promise<Response | null>;
  /**
   * Signs the render context that pins a page render's content reads to the
   * release its page request resolved (G3). Without it no context is issued,
   * and a content read that carries one is refused, since it cannot be
   * checked.
   */
  renderContextSecret?: string;
  /** Milliseconds since the epoch; a test clock. */
  now?: () => number;
}>;

/**
 * Production storefront request handler.
 *
 * Request path:
 *   hostname -> active release -> Core's own `/__morph`
 *     -> page subdomain (a 301, or the path rewritten into its subtree)
 *     -> staff guard -> immutable build artifact
 *     -> client asset from R2, or the released Theme Worker.
 *
 * Static assets are served through the same artifact core the editor preview
 * uses, so the manifest boundary and path sanitization cannot diverge between
 * the two planes. Anything not declared as a client asset is a page request and
 * belongs to the Theme Worker; the service never renders a fallback page, since
 * substituting one would present an unavailable release as a working store.
 */
export class StorefrontProductionService {
  constructor(private readonly options: StorefrontProductionServiceOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** The signing secret, or `undefined` when it is unset or blank. */
  private renderContextSecret(): string | undefined {
    const secret = this.options.renderContextSecret;
    return secret && secret.trim() !== "" ? secret : undefined;
  }

  /**
   * What the storefront's page subdomains make of this request
   * (`resolveSubdomainMapping`), for a host already resolved to an active
   * domain of a published store.
   *
   * A page subdomain's own row names its route. Any other host of the store
   * uses the mappings in service, read with the host itself, and only for a
   * GET or HEAD of a path that is neither Core's nor one of the release's own
   * files: those are answered where they are, on every host.
   */
  private subdomainResolution(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): SubdomainResolution {
    const none: SubdomainResolution = { kind: "none" };
    const reads = request.method === "GET" || request.method === "HEAD";
    if (!resolved.routePath && !reads) return none;
    if (isReservedMappedRoutePath(url.pathname)) return none;
    if (reads && isDeclaredClientFile(url.pathname, resolved)) return none;
    let mappings: readonly { hostname: string; routePath: string }[];
    let routePaths: readonly string[] | undefined;
    if (resolved.routePath) {
      mappings = [
        { hostname: resolved.hostname, routePath: resolved.routePath },
      ];
      // Never let Rule 7 redirect a subtree client asset (e.g. `/logo.png` ->
      // `/member/logo.png`) even if the manifest declares a matching root route.
      const rewrittenCandidate =
        url.pathname === "/"
          ? resolved.routePath
          : `${resolved.routePath}${url.pathname}`;
      if (!(reads && isDeclaredClientFile(rewrittenCandidate, resolved))) {
        routePaths = parseManifestRoutePaths(
          resolved.themeBuildId,
          resolved.routeManifestJson,
        );
      }
    } else {
      mappings = resolved.servedRouteMappings ?? [];
    }
    return resolveSubdomainMapping(resolved.hostname, url.pathname, mappings, {
      method: request.method,
      primaryHostname: resolved.primaryHostname,
      routePaths,
    });
  }

  async handleRequest(incoming: Request): Promise<Response> {
    if (incoming.method !== "GET" || !isServiceWorkerRequest(incoming))
      return this.answer(incoming);
    const { pathname } = new URL(incoming.url);
    if (isPlatformPath(pathname)) return this.answer(incoming);
    // The whole script, never a 304: a copy the browser holds may be one from
    // before the guard.
    const headers = new Headers(incoming.headers);
    for (const name of REVALIDATION_HEADERS) headers.delete(name);
    const response = await this.answer(new Request(incoming, { headers }));
    if (isScriptResponse(response)) return guardServiceWorker(response);
    // The release has no service worker here. One an earlier release left in
    // a browser goes on answering its pages, so it is replaced by one that
    // unregisters itself. An error is no such answer.
    return isRootServiceWorkerRequest(incoming, pathname) &&
      (response.status === 200 || response.status === 404 || response.status === 410)
      ? retireRootServiceWorker()
      : response;
  }

  private async answer(incoming: Request): Promise<Response> {
    // Strip any client-supplied internal Access proof header immediately.
    let request = incoming.headers.has(MORPH_ACCESS_PROOF_HEADER)
      ? (() => {
          const cleanHeaders = new Headers(incoming.headers);
          cleanHeaders.delete(MORPH_ACCESS_PROOF_HEADER);
          return new Request(incoming, { headers: cleanHeaders });
        })()
      : incoming;
    let url = new URL(request.url);
    const resolution = await resolveStorefrontHost(
      request.headers.get("host") ?? url.hostname,
      this.options.resolverDeps,
    );

    if (!resolution.success) {
      return errorResponse(resolution.status, resolution.message);
    }

    const resolved = resolution.value;
    if (url.pathname === SERVICE_WORKER_GUARD_PATH && request.method === "GET")
      return serviceWorkerGuardResponse();
    if (isPlatformPath(url.pathname)) {
      if (this.options.staffHandler && resolved.hostname === url.hostname) {
        try {
          return await this.options.staffHandler(request, resolved.storefrontId);
        } catch {
          return Response.json({ code: "unavailable", message: "Service unavailable." }, {
            status: 503,
            headers: { "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" },
          });
        }
      }
      return dispatchApi(request, { storefrontId: resolved.storefrontId });
    }
    if (resolved.routePath && resolved.routeState === "missing") {
      return errorResponse(
        404,
        `Mapped route "${resolved.routePath}" is not present in the active release.`,
      );
    }

    // A page subdomain is decided here: below Core's own `/__morph`, above
    // everything that reads the path. From here on `request` and `url` carry
    // the path that is served, so the staff guard judges the rewritten path
    // and a subdomain reaches no protected page the main host would refuse.
    // `visible` stays the address the visitor asked for.
    const visible = url;
    const mapping = this.subdomainResolution(request, url, resolved);
    if (mapping.kind === "redirect") return subdomainRedirect(url, mapping);
    if (mapping.kind === "rewrite" && mapping.path !== url.pathname) {
      url = new URL(url.href);
      url.pathname = mapping.path;
      request = new Request(url, request);
    }

    let staffVerified = false;
    if (resolved.staffPaths?.length && protectedPath(url.pathname, resolved.staffPaths)) {
      const token = grantCookie(request);
      const valid = token && url.protocol === "https:" && !url.port &&
        url.hostname === resolved.hostname && !request.headers.has("authorization")
        && await this.options.verifyStaff?.(token, resolved.storefrontId, resolved.hostname);
      if (!valid) {
        const headers = new Headers({ "cache-control": "private, no-store", vary: "Cookie, Authorization" });
        if (request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate") {
          const begin = new URL("/__morph/staff-auth/begin", url.origin);
          begin.searchParams.set("return", visible.pathname + visible.search);
          headers.set("location", begin.href);
          auditStaffAccess(request, resolved.storefrontId, "staff.page", 303, null);
          return new Response(null, { status: 303, headers });
        }
        auditStaffAccess(request, resolved.storefrontId, "staff.page", 401, null);
        return new Response(null, { status: 401, headers });
      }
      staffVerified = true;
      const pagesProtected = resolved.manifest.runtime?.protectedRoutes;
      const blocked = await enforcePagesProtectedRoute(
        request,
        url.pathname,
        pagesProtected,
        { staffVerified: true, nowMs: this.now() },
      );
      if (blocked) return blocked;
      const accessVerified = Boolean(
        pagesProtected?.length && matchesProtectedRoute(url.pathname, pagesProtected),
      );
      const response = await this.serveResolved(request, url, resolved, accessVerified);
      auditStaffAccess(request, resolved.storefrontId, "staff.page", response.status, valid.credentialId);
      return privateSameOriginResponse(response);
    }
    const pagesProtected = resolved.manifest.runtime?.protectedRoutes;
    let accessVerified = false;
    if (pagesProtected?.length && matchesProtectedRoute(url.pathname, pagesProtected)) {
      const accessPolicy = await this.options.accessPolicyResolver?.(
        resolved.storefrontId,
        resolved.hostname,
      );
      const blocked = await enforcePagesProtectedRoute(
        request,
        url.pathname,
        pagesProtected,
        { staffVerified, accessPolicy: accessPolicy ?? null, nowMs: this.now() },
      );
      if (blocked) return blocked;
      accessVerified = true;
    }
    return this.serveResolved(request, url, resolved, accessVerified);
  }

  private async serveResolved(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
    accessVerified = false,
  ): Promise<Response> {
    // A release with its own route at one of Core's Store API addresses keeps
    // it. Its code gets the request as it gets any other: without a platform
    // cookie, so a shopper's Core session is no more within its reach there.
    if (!siteAnswers(resolved.manifest.runtime?.siteRoutes, url.pathname)) {
      const store = await this.serveStoreApi(request, url, resolved);
      if (store) return store;
    }

    if (url.pathname === STOREFRONT_CONTENT_PATH) {
      return this.serveContent(request, url, resolved);
    }

    const mediaAssetId = parsePublishedMediaPath(url.pathname);
    if (mediaAssetId) {
      return this.servePublishedMedia(request, mediaAssetId, resolved);
    }

    if (resolved.manifest.compilerId === "astro-native" &&
        resolved.manifest.runtime?.kind !== "cloudflare-worker") {
      return serveStaticAstro(request, {
        ...resolved, enabled: this.options.astroThemes, bucket: this.options.r2Bucket,
      });
    }

    const beforeAssets = workerFirst(resolved.manifest.runtime?.runWorkerFirst, url.pathname);
    if (beforeAssets) {
      try {
        sanitizeArtifactPath(url.pathname);
      } catch {
        return errorResponse(400, "Invalid asset path.");
      }
    }
    if (!beforeAssets && (request.method === "GET" || request.method === "HEAD")) {
      const page = await this.tryServeStaticPage(request, url, resolved);
      if (page) return this.withStaticHeaders(url.pathname, resolved, page);
      const asset = await this.tryServeClientAsset(request, url, resolved);
      if (asset) return this.withStaticHeaders(url.pathname, resolved, asset);
      const redirected = await this.tryServeStaticRedirect(request, url, resolved);
      if (redirected) return redirected;
    }

    // A deployed Theme Worker reads its content back through Core's public
    // door, where only the render context keeps one render on one release
    // (G3). Without a secret to sign it, a render would read whichever
    // release is active at each read, so the remote runtimes refuse here,
    // before signing and before any Theme code runs. Local development
    // (`local-direct`) is let through, but renders no unpinned content
    // either: the Theme's SDK refuses a published render that carries no
    // render context (`no_content_source`), and the unavailable runtime
    // answers its own 503 below.
    const renderContextSecret = this.renderContextSecret();
    if (
      !renderContextSecret &&
      (this.options.runtime.kind === "service-binding" ||
        this.options.runtime.kind === "dispatch-namespace")
    ) {
      // Fixed fields only: never a binding's value.
      console.error(RENDER_CONTEXT_UNCONFIGURED_LOG_LABEL, {
        code: RENDER_CONTEXT_UNCONFIGURED,
        runtime: this.options.runtime.kind,
        storefrontId: resolved.storefrontId,
        hint: "Set THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET) as a Worker secret.",
      });
      return errorResponse(
        503,
        `${RENDER_CONTEXT_UNCONFIGURED}: ${THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE}`,
      );
    }

    let forwardedRequest = request;
    if (accessVerified) {
      if (!renderContextSecret) {
        return errorResponse(
          503,
          "ACCESS_HANDOFF_UNCONFIGURED: Protected Pages Functions routes require THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET).",
        );
      }
      const subkey = await derivePagesAccessHandoffKey(
        renderContextSecret,
        resolved.storefrontId,
        resolved.themeBuildId,
      );
      const proof = await signPagesAccessProof(subkey, {
        method: request.method,
        pathname: url.pathname,
        nowMs: this.now(),
      });
      const verifiedHeaders = new Headers(request.headers);
      verifiedHeaders.set(MORPH_ACCESS_PROOF_HEADER, proof);
      forwardedRequest = new Request(request, { headers: verifiedHeaders });
    }
    const runtimeResult = await this.options.runtime.handle({
      request: forwardedRequest,
      resolved,
      renderContext: renderContextSecret
        ? await signStorefrontRenderContext({
            pin: {
              storefrontId: resolved.storefrontId,
              hostname: resolved.hostname,
              releaseId: resolved.releaseId,
              contentPublicationId: resolved.contentPublicationId,
            },
            secret: renderContextSecret,
            now: this.now(),
          })
        : undefined,
    });
    if (!runtimeResult.success) {
      return themeRuntimeFailureResponse(
        runtimeResult,
        this.options.runtime.kind,
        resolved,
      );
    }
    // A Theme route may answer with an SVG of its own; it is isolated like
    // any other the storefront sends. Its Set-Cookie may not carry a platform
    // credential's name, and Clear-Site-Data is stripped as in Live and Build
    // Preview so a Theme on the shared site cannot wipe CMS host-only cookies.
    const scope = isServiceWorkerRequest(request)
      ? runtimeResult.response.headers.get("service-worker-allowed")
      : null;
    const answered = withThemeResponseCachePolicy(
      withoutClearSiteData(
        withoutPlatformCookies(
          isolateSvgResponse(
            this.withMediaRange(request, url, resolved, runtimeResult.response),
          ),
        ),
      ),
      accessVerified,
    );
    // Only on a script `handleRequest` guards.
    if (scope !== null && answered.status === 200)
      answered.headers.set("service-worker-allowed", scope);
    return answered;
  }

  /** Core's Store API on a merchant host, or null for any other address. */
  private async serveStoreApi(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response | null> {
    if (url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/")) {
      const authPath = url.pathname.slice("/api/auth".length);
      const allowed =
        (request.method === "GET" && authPath === "/get-session") ||
        (request.method === "POST" && STOREFRONT_AUTH_POST_PATHS.has(authPath));
      if (!allowed) return errorResponse(404, "Not found.");
      if (!this.options.storefrontAuthHandler) {
        return errorResponse(503, "Storefront authentication unavailable.");
      }
      return privateSameOriginResponse(
        await this.options.storefrontAuthHandler(request, resolved),
      );
    }

    const customerApiPath = /^\/api\/store\/customers\/me(?:\/|$)/.test(
      url.pathname,
    );
    if (customerApiPath) {
      if (!STOREFRONT_CUSTOMER_PATH.test(
        url.pathname.replace(/^\/api\/store\//, "").replace(/\/$/, ""),
      )) {
        return errorResponse(404, "Not found.");
      }
      if (
        request.method !== "GET" &&
        request.method !== "POST" &&
        request.method !== "PATCH" &&
        request.method !== "DELETE"
      ) {
        return errorResponse(405, "Method not allowed.");
      }
      const refused = await refuseCredentialedCrossOriginWrite(request);
      if (refused) return refused;
      if (!this.options.storefrontCustomerApiHandler) {
        return errorResponse(503, "Store customer API unavailable.");
      }
      const response = await this.options.storefrontCustomerApiHandler(
        request.method,
        url.pathname.replace(/^\/api\/store\//, "").replace(/\/$/, ""),
        request,
        resolved,
      );
      return response
        ? privateSameOriginResponse(response)
        : errorResponse(404, "Not found.");
    }

    const transferPath =
      /^\/api\/store\/orders\/([A-Za-z0-9_-]{1,128})\/transfer\/(request|accept|decline|cancel)$/.exec(
        url.pathname,
      );
    if (
      transferPath ||
      /^\/api\/store\/orders\/[^/]+\/transfer(?:\/|$)/.test(url.pathname)
    ) {
      if (!transferPath) return errorResponse(404, "Not found.");
      if (request.method !== "POST") {
        return errorResponse(405, "Method not allowed.");
      }
      const refused = await refuseCredentialedCrossOriginWrite(request);
      if (refused) return refused;
      const action = transferPath[2] as
        | "request"
        | "accept"
        | "decline"
        | "cancel";
      if (action === "request" || action === "cancel") {
        if (!this.options.storefrontCustomerApiHandler) {
          return errorResponse(503, "Store customer API unavailable.");
        }
        const response = await this.options.storefrontCustomerApiHandler(
          "POST",
          `orders/${transferPath[1]}/transfer/${action}`,
          request,
          resolved,
        );
        return response
          ? privateSameOriginResponse(response)
          : errorResponse(404, "Not found.");
      }
      if (!this.options.orderTransferConfirmationHandler) {
        return errorResponse(503, "Order transfer confirmation unavailable.");
      }
      const response = await this.options.orderTransferConfirmationHandler(
        request,
        resolved,
        transferPath[1]!,
        action,
      );
      return response
        ? privateSameOriginResponse(response)
        : errorResponse(404, "Not found.");
    }

    // Merchant hosts never enter the dashboard router. Only resolved catalog,
    // account/authentication, and transfer capabilities are exposed here.
    if (/^\/api\/store\/(?:products(?:\/|$)|assets\/)/.test(url.pathname)) {
      if (request.method !== "GET")
        return errorResponse(405, "Method not allowed.");
      if (!this.options.catalogHandler)
        return errorResponse(503, "Catalog unavailable.");
      return (
        (await this.options.catalogHandler(request, resolved)) ??
        errorResponse(404, "Not found.")
      );
    }
    return null;
  }

  /**
   * A part of one of the release's own audio or video files, when the browser
   * asks for a part and the site's Worker answered with the whole file.
   *
   * A Pages site's middleware runs before its assets, so its files come from
   * the Worker's `ASSETS`, which ignores `Range`; Cloudflare Pages does not,
   * and Safari plays no video without it. A file Core serves itself is
   * already answered in parts. Any other answer is the site's, as written.
   */
  private withMediaRange(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
    response: Response,
  ): Response {
    // `ASSETS` gives every file an etag; an answer without one is the site's.
    if (
      response.status !== 200 ||
      !response.headers.has("etag") ||
      !/^(audio|video)\//i.test(response.headers.get("content-type") ?? "")
    )
      return response;
    const assetsDirectory = readClientAssetsDirectory(resolved);
    const files = resolved.manifest?.files;
    if (!assetsDirectory || !Array.isArray(files)) return response;
    let path: string;
    try {
      path = `${assetsDirectory}/${sanitizeArtifactPath(url.pathname)}`;
    } catch {
      return response;
    }
    // The build's own record of the size: a service binding's answer has no
    // `content-length`, and headers that cannot be changed.
    const size = files.find((file) => file.path === path)?.sizeBytes;
    if (typeof size !== "number") return response;
    return mediaRange(request, new Response(response.body, response), size);
  }

  /**
   * Serves the published content for one route of the active release.
   *
   * Immutable for a given release, so it is cached hard and keyed by the
   * release id: a new release changes the URL's meaning only through a new
   * release id, and rollback restores the previous content without a purge.
   */
  private async serveContent(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(405, "Method not allowed.");
    }
    if (!this.options.contentPorts) {
      return errorResponse(503, "Storefront content is not configured.");
    }

    // A scoped read (page-only or the shared layout) or the legacy merged
    // read, which keeps its own handling and answer unchanged.
    // A collection read carries no path and is never answered with a page's
    // content; it is answered below, once the release is known.
    const collectionRead = storefrontCollectionRead(url.searchParams);
    if (collectionRead === "invalid") {
      return errorResponse(400, STOREFRONT_COLLECTION_INVALID_READ);
    }
    const scoped = collectionRead
      ? null
      : storefrontContentScopedRead(url.searchParams);
    if (scoped === "invalid") {
      return errorResponse(400, STOREFRONT_CONTENT_INVALID_READ);
    }
    const requestedPath = scoped
      ? scoped.path
      : (url.searchParams.get("path") ?? "/");
    if (requestedPath.length > 500 || !requestedPath.startsWith("/")) {
      return errorResponse(400, "Invalid content path.");
    }

    // A read made while rendering a page names the release that page was
    // resolved to (G3). It is served from that release even if another one
    // has gone live since; a context that does not verify is refused rather
    // than read as the active release. A read without one — a browser's own
    // navigation fetch — is a new request, and gets the active release.
    const renderContext = request.headers.get(STOREFRONT_RENDER_CONTEXT_HEADER);
    let pinned: {
      releaseId: string;
      publicationId: string | null;
      unreleasedSource?: UnreleasedSource;
    } | null = null;
    if (renderContext !== null) {
      const secret = this.renderContextSecret();
      const verification = secret
        ? await verifyStorefrontRenderContext({
            token: renderContext,
            secret,
            now: this.now(),
            storefrontId: resolved.storefrontId,
            hostname: resolved.hostname,
          })
        : null;
      if (!verification?.ok) {
        return errorResponse(
          409,
          "RENDER_CONTEXT_INVALID: this content read's render context cannot be verified.",
        );
      }
      pinned = {
        releaseId: verification.pin.releaseId,
        publicationId: verification.pin.contentPublicationId,
        unreleasedSource: verification.pin.unreleasedSource,
      };
    }

    const releaseId = pinned ? pinned.releaseId : resolved.releaseId;
    const publicationId = pinned
      ? pinned.publicationId
      : resolved.contentPublicationId;

    if (collectionRead) {
      // From the same release, and so the same publication, as the page
      // reads of this render: pinned by the render context, else the active
      // one. Refused, never answered empty, when the release's source does
      // not declare the collection.
      const collections = this.options.collectionPorts
        ? await this.options.collectionPorts.getReleaseCollections({
            storefrontId: resolved.storefrontId,
            releaseId,
            publicationId,
            ...(pinned?.unreleasedSource
              ? { unreleasedSource: pinned.unreleasedSource }
              : {}),
          })
        : null;
      const answer = answerCollectionRead(
        collections ? { collections } : {},
        collectionRead,
      );
      const common = {
        "Content-Type": "application/json; charset=utf-8",
        ...STOREFRONT_CONTENT_EDGE_CACHE_BYPASS,
        Vary: STOREFRONT_RENDER_CONTEXT_HEADER,
        "X-Content-Type-Options": "nosniff",
      };
      if ("refused" in answer) {
        return new Response(JSON.stringify({ refused: answer.refused }), {
          status: 404,
          headers: { ...common, "Cache-Control": "no-store" },
        });
      }
      return new Response(
        request.method === "HEAD" ? null : JSON.stringify(answer.body),
        {
          status: 200,
          headers: {
            ...common,
            // As a page read: immutable within a release, private when pinned.
            "Cache-Control": pinned
              ? "private, no-store"
              : "public, max-age=60, must-revalidate",
            ETag: `"${releaseId}:collection:${collectionRead.collection}${
              collectionRead.entry === undefined
                ? ""
                : `:${encodeURIComponent(collectionRead.entry)}`
            }"`,
          },
        },
      );
    }

    const content = await resolveStorefrontContent({
      publicationId,
      pathname: requestedPath,
      ports: this.options.contentPorts,
      ...(scoped ? { scope: scoped.scope } : {}),
    });

    return new Response(
      JSON.stringify(
        scoped ? storefrontContentScopedBody(scoped, content) : content,
      ),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          // Content is immutable within a release; the release id is the version.
          // A pinned read answers for one render, not for the URL: it must not
          // be stored and served to a read naming no release, or another one.
          "Cache-Control": pinned
            ? "private, no-store"
            : "public, max-age=60, must-revalidate",
          // Asks every CDN, Cloudflare's included, not to store the answer,
          // pinned or not. A Theme Worker's reads come back through the
          // zone's front door, and an edge cache keyed on the URL alone could
          // answer a pinned read with the active release's copy, or a fresh
          // read with an old one, whatever `Vary` says. Browsers keep the
          // `Cache-Control` above; only shared CDN caches read these.
          //
          // A request, not a guarantee: a zone Cache Rule with an Edge TTL
          // override ignores these headers, and nothing here evicts an entry
          // already cached. DEPLOY.md says what to check (no Cache Rule may
          // match /_morph/content; purge it if one did).
          ...STOREFRONT_CONTENT_EDGE_CACHE_BYPASS,
          // A scoped read is another answer for the same path, so it is
          // another entity: its tag names the scope. Its path is the
          // canonical URL pathname spelling (storefrontContentScopedRead),
          // ASCII as a header value must be. The legacy tag is unchanged.
          ETag:
            scoped?.scope === "layout"
              ? `"${releaseId}:layout:${scoped.layout}:${requestedPath}"`
              : scoped?.scope === "page"
                ? `"${releaseId}:page:${requestedPath}"`
                : `"${releaseId}:${requestedPath}"`,
          // Both answers depend on the render-context header: a cache keyed on
          // the URL alone must not answer a pinned read with the active one.
          Vary: STOREFRONT_RENDER_CONTEXT_HEADER,
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  /**
   * Serves a CMS asset that the active release published.
   *
   * Authorised by the publication rather than by a session: a visitor may read
   * exactly the media the live release refers to, and nothing else in the
   * library. The asset is only looked up after that check, so an unpublished id
   * cannot be used to find out whether it exists.
   */
  private async servePublishedMedia(
    request: Request,
    assetId: string,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(405, "Method not allowed.");
    }
    const { mediaPorts, r2Bucket } = this.options;
    if (!mediaPorts || !r2Bucket) {
      return errorResponse(503, "Storefront media is not configured.");
    }
    const params = new URL(request.url).searchParams;
    const width = requestedImageWidth(params);
    if (width === "invalid")
      return errorResponse(400, "Unsupported image width.");

    const lookup = await lookupPublishedMedia({
      assetId,
      storageKey: params.get("version"),
      publicationId: resolved.contentPublicationId,
      ports: mediaPorts,
      // The release's own source: collection media is authorised by its
      // declaration, as the release's collection reads are answered.
      source: {
        storefrontId: resolved.storefrontId,
        themeId: resolved.themeId,
        sourceRevisionId: resolved.sourceRevisionId,
      },
    });
    // Both cases answer the same way: whether an asset exists is not something
    // an unpublished id should be able to distinguish.
    if (lookup.status !== "found") return errorResponse(404, "Not found.");

    const { storageKey } = lookup;
    const entity = `${resolved.releaseId}:${encodeURIComponent(storageKey)}`;
    // Bytes are immutable for an asset id, and the release id in the tag
    // keeps a rollback from serving a stale cache entry under the same URL.
    const cacheControl = "public, max-age=300, must-revalidate";
    const missing = () => errorResponse(404, "Not found.");
    const load = () => r2Bucket.get(storageKey);
    const original = (
      object: NonNullable<Awaited<ReturnType<typeof load>>>,
      body: typeof object.body,
    ) => {
      const headers = new Headers();
      // The stored asset row is the type authority; R2 metadata is a fallback
      // for objects written before a type was recorded.
      const contentType =
        lookup.contentType ??
        object.httpMetadata?.contentType ??
        "application/octet-stream";
      headers.set("Content-Type", contentType);
      headers.set("Cache-Control", cacheControl);
      headers.set("ETag", `"${entity}"`);
      headers.set("X-Content-Type-Options", "nosniff");
      // Never inline: a stored SVG is script-capable, and this route has no
      // session to lose but the storefront's own origin to protect. Isolated
      // too, whatever its stored verdict.
      if (isSvgContentType(headers.get("Content-Type"))) {
        applyLibrarySvgHeaders(headers, null, { inlineAllowed: false });
      }

      if (request.headers.get("if-none-match") === headers.get("ETag")) {
        return new Response(null, { status: 304, headers });
      }

      return new Response(request.method === "HEAD" ? null : body, {
        status: 200,
        headers,
      });
    };

    if (width !== null) {
      return serveImageWidth({
        ...this.options.imageVariants,
        request,
        width,
        storageKey,
        entity,
        cacheControl,
        load,
        original,
        missing,
      });
    }
    const object = await load();
    return object ? original(object, object.body) : missing();
  }

  /**
   * Serves a page the active release registered as static HTML, or returns
   * `null` when the path is not one.
   *
   * The page list is the one frozen in the active release's build manifest
   * (theme-static-pages.ts), so publish, a later publish and a rollback each
   * change which HTML answers by changing `active_release_id` alone. The
   * bytes come from that build's immutable artifact through the shared
   * artifact core. The ETag names the release and the HTML's hash, and a
   * 304 is only answered after the active release was resolved, so an old
   * validator never revalidates another release's page.
   *
   * A registered page Core cannot serve is an error, never the Theme
   * Worker's SSR: the production Theme Worker was deployed without this
   * HTML, and a silent SSR answer would present a broken release as working.
   */
  private async tryServeStaticPage(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response | null> {
    const registered = readRegisteredStaticPages(resolved.manifest);
    // Intended: a release whose registration cannot be read cannot say which
    // paths are static, so every GET and HEAD of that release answers 503,
    // its JS and CSS included, until another release is active.
    if (!registered.ok) {
      console.error(STATIC_PAGE_FAILURE_LOG_LABEL, {
        storefrontId: resolved.storefrontId,
        releaseId: resolved.releaseId,
        themeBuildId: resolved.themeBuildId,
        reason: "REGISTRATION_INVALID",
      });
      return errorResponse(503, STATIC_PAGE_UNAVAILABLE_MESSAGE);
    }
    if (registered.pages.length === 0) return null;
    let page = matchRegisteredStaticPage(registered.pages, url.pathname);
    // Only document navigations to a known page may use the shell.
    // A data request, missing asset or server function must reach its handler.
    const shell =
      !page && registered.pages.find((candidate) => candidate.spaRoutes);
    if (
      shell &&
      (request.headers.get("sec-fetch-mode") ?? "navigate") === "navigate" &&
      request.headers
        .get("accept")
        ?.split(",")
        .some((item) => {
          const [type, ...params] = item.toLowerCase().split(";");
          return (
            type?.trim() === "text/html" &&
            !params.some((param) => /^q\s*=\s*0(?:\.0*)?$/.test(param.trim()))
          );
        })
    ) {
      const route = url.pathname.replace(/\/+$/, "") || "/";
      if (shell.spaRoutes?.includes(route)) page = shell;
    }
    if (!page) return null;
    const finish = (response: Response) =>
      withStaticPageCachePolicy(request, url, response);
    const manifestFile = Array.isArray(resolved.manifest?.files)
      ? resolved.manifest.files.find((entry) => entry.path === page.artifactPath)
      : undefined;
    if (
      manifestFile?.contentType?.split(";")[0]?.trim().toLowerCase() !==
      "text/html"
    ) {
      console.error(STATIC_PAGE_FAILURE_LOG_LABEL, {
        storefrontId: resolved.storefrontId,
        releaseId: resolved.releaseId,
        themeBuildId: resolved.themeBuildId,
        reason: "INVALID_CONTENT_TYPE",
        page: page.path,
      });
      return finish(errorResponse(503, STATIC_PAGE_UNAVAILABLE_MESSAGE));
    }

    const served = await serveThemeArtifact({
      request,
      artifactPrefix: resolved.artifactPrefix,
      manifest: resolved.manifest,
      artifactPath: page.artifactPath,
      r2Bucket: this.options.r2Bucket,
      policy: PRODUCTION_ARTIFACT_POLICY,
      etagScope: `ssg:${resolved.releaseId}`,
      verifySize: true,
      verifySha256: true,
    });
    if (!served.success) {
      console.error(STATIC_PAGE_FAILURE_LOG_LABEL, {
        storefrontId: resolved.storefrontId,
        releaseId: resolved.releaseId,
        themeBuildId: resolved.themeBuildId,
        reason: served.failure.kind,
        page: page.path,
      });
      return finish(errorResponse(503, STATIC_PAGE_UNAVAILABLE_MESSAGE));
    }
    if (request.method === "HEAD") {
      return finish(
        new Response(null, {
          status: served.response.status,
          headers: served.response.headers,
        }),
      );
    }
    return finish(served.response);
  }

  /**
   * Serves a declared client asset, or returns `null` when the path is not one,
   * in which case the request is a page request for the Theme Worker.
   */
  private async tryServeClientAsset(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response | null> {
    let requestedPath: string;
    try {
      requestedPath = sanitizeArtifactPath(url.pathname);
    } catch {
      // A traversal-shaped path is never a valid asset; refuse rather than
      // handing an attacker-shaped path to the Theme Worker.
      return errorResponse(400, "Invalid asset path.");
    }
    if (requestedPath === "") return null;
    if (
      requestedPath === "_headers" ||
      requestedPath === "_redirects" ||
      requestedPath === "_routes.json"
    ) {
      return null;
    }
    const assetsDirectory = readClientAssetsDirectory(resolved);
    if (!assetsDirectory) return null;
    const candidate = `${assetsDirectory}/${requestedPath}`;
    const runtime = resolved.manifest?.runtime;
    const mixed = Boolean(runtime?.staticPages?.length);
    // Production currently serves assets first. With build match enabled,
    // the Worker runs first and may never consult ASSETS. Serve public HTML
    // here only when registration verified the exact file against all routes.
    const publicHtml = mixed && resolved.manifest?.compilerId === "tanstack-start-native" &&
      Array.isArray(runtime?.publicHtml) && runtime.publicHtml.includes(candidate) &&
      runtime.nativeProof?.html?.some(entry => entry.path === candidate && entry.source === "public") &&
      independentPublicHtml(candidate, new Set(runtime.staticPages?.map(page => page.path.toLowerCase())));
    if (!publicHtml && (requestedPath === "index.html" || requestedPath.endsWith("/index.html") ||
        (mixed && /\.html?$/i.test(requestedPath)))) return null;

    const files = Array.isArray(resolved.manifest?.files)
      ? resolved.manifest.files
      : [];
    const matched = files.find((file) => file.path === candidate);
    if (!matched) return null;
    // Keep HTML and XHTML behind the page checks. Sitemaps and feeds
    // still get the artifact server's document headers when Core serves them.
    if (mixed && !publicHtml) {
      const mime = matched.contentType?.split(";")[0]?.trim().toLowerCase();
      if (mime === "text/html" || mime === "application/xhtml+xml") return null;
    }

    const served = await serveThemeArtifact({
      request,
      artifactPrefix: resolved.artifactPrefix,
      manifest: resolved.manifest,
      artifactPath: candidate,
      verifySha256: Boolean(publicHtml),
      r2Bucket: this.options.r2Bucket,
      policy: PRODUCTION_ARTIFACT_POLICY,
    });

    if (!served.success) {
      return errorResponse(served.failure.status, served.failure.message);
    }
    if (request.method === "HEAD") {
      return new Response(null, {
        status: served.response.status,
        headers: served.response.headers,
      });
    }
    return served.response;
  }

  private withStaticHeaders(
    pathname: string,
    resolved: ResolvedStorefrontHost,
    response: Response,
  ): Response {
    const raw = resolved.manifest?.runtime?.staticHeaders;
    if (!raw) return response;
    const parsed = parseStaticHeadersFile(raw);
    if (!parsed.ok) return response;
    return applyStaticAssetHeaders(parsed.value, pathname, response, isolateSvgResponse);
  }

  private async tryServeStaticRedirect(
    request: Request,
    url: URL,
    resolved: ResolvedStorefrontHost,
  ): Promise<Response | null> {
    const raw = resolved.manifest?.runtime?.staticRedirects;
    const match = (() => {
      if (!raw) return null;
      const parsed = parseStaticRedirectsFile(raw);
      return parsed.ok ? matchStaticRedirect(parsed.value, url.pathname) : null;
    })();
    if (match && match.status !== 200 && match.status !== 404) {
      return new Response(null, {
        status: match.status,
        headers: {
          Location: match.location,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    // Only a rule of the site's own ends here. The site's general 404 page
    // (`not_found_handling`) is the Worker's to show: Core does not know every
    // page the Worker's assets hold, nor the routes its code answers.
    if (match?.status !== 404) return null;
    const notFoundTarget = match.location;
    const assetsDirectory = readClientAssetsDirectory(resolved);
    const targetPath = sanitizeArtifactPath(notFoundTarget);
    const candidate = `${assetsDirectory}/${targetPath}`;
    const served = await serveThemeArtifact({
      request,
      artifactPrefix: resolved.artifactPrefix,
      manifest: resolved.manifest,
      artifactPath: candidate,
      r2Bucket: this.options.r2Bucket,
      policy: PRODUCTION_ARTIFACT_POLICY,
    });
    if (served.success) {
      const res = new Response(request.method === "HEAD" ? null : served.response.body, {
        status: 404,
        headers: served.response.headers,
      });
      return this.withStaticHeaders(url.pathname, resolved, res);
    }
    return errorResponse(404, "Not found.");
  }
}
