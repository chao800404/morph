/**
 * The platform host's Fetch Metadata gate.
 *
 * In the one-domain layout the CMS (`admin.<zone>`), the storefront
 * (`stg.<zone>`) and every preview (`pv-….<zone>`, `bp-….<zone>`) are
 * different origins of one site. Draft Theme code runs on the preview and
 * storefront origins, in the browser of a signed-in staff member, and a
 * request it makes to the CMS is `same-site`: SameSite cookies let the
 * session cookie ride along. Writes are already refused by origin
 * (same-origin-write.ts, Start's CSRF middleware on server functions). This
 * gate covers what those leave: every other request a sibling origin can
 * make with the session attached, such as an `<img>`, a `fetch` or a framed
 * navigation to a CMS page whose loader does work on a GET.
 *
 * The rule: a request the browser marks `Sec-Fetch-Site: same-site` is
 * refused unless it is
 *
 * - a top-level navigation (`GET`/`HEAD`, `Sec-Fetch-Mode: navigate`,
 *   `Sec-Fetch-Dest: document`): a link or a redirect into the CMS from the
 *   storefront or a preview tab, which a person can see happen; or
 * - a read of one of the routes below.
 *
 * `same-origin` (the CMS's own pages), `none` (typed addresses, bookmarks),
 * `cross-site` (where SameSite=Lax already withholds the session from
 * everything but a top-level navigation) and requests without the header
 * (non-browser clients: API keys, the Theme sync CLI, containers) are not
 * this gate's business and pass through to the route's own checks.
 *
 * The allowlist is the public, session-less reads a page on a sibling origin
 * legitimately makes to the platform host:
 *
 * - `/_morph/preview-media/`: library media a Live Preview page shows,
 *   through an address signed for one asset (preview-media-signature.ts);
 *   the page holds no session and the route reads no cookie.
 * - `/api/store/`: the public Store API a site on another origin reads with
 *   a publishable key (`createMorph({ baseUrl })`, packages/morph-sdk;
 *   product images under `/api/store/assets/`). Its preflight allows GET
 *   only (`routes/_backend/api/store/$.ts`), so only reads are let through
 *   here; a same-site write there was never possible from a browser without
 *   one.
 *
 * Morph's own static files (platform-assets.ts) are answered before this
 * gate: they are public files that read no cookie.
 */
import { getRequest } from "@tanstack/react-start/server";
import { isPublicStoreReadPath } from "@/lib/storefront/service/storefront-request-routing";

const PREVIEW_MEDIA_READ_PREFIX = "/_morph/preview-media/";

function header(request: Request, name: string): string {
  return (request.headers.get(name) ?? "").trim().toLowerCase();
}

/**
 * True when the browser marked the request `same-site` or `cross-site`.
 * SSR loaders and read server functions that normally perform lazy setup
 * writes (Starter provisioning, inventory reconciliation, currency/store
 * seeding) must skip those writes when this returns true so top-level
 * document navigations from sibling/external origins stay strictly read-only.
 */
export function isUntrustedFetchSiteRequest(
  request: Request | null | undefined,
): boolean {
  if (!request) return false;
  const site = header(request, "sec-fetch-site");
  return site === "same-site" || site === "cross-site";
}

/**
 * Ambient-request variant for DAL lazy-initialization helpers that may be
 * reached indirectly from any dashboard SSR loader (e.g. shipping options ->
 * currencyDal.getStoreSettings -> ensureCurrencyData). Safe to call outside
 * an HTTP request context (returns false when getRequest() is unavailable).
 */
export function isCurrentRequestUntrustedFetchSite(): boolean {
  try {
    return isUntrustedFetchSiteRequest(getRequest());
  } catch {
    return false;
  }
}

function isNonDocumentAdminEndpoint(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/_serverFn" ||
    pathname.startsWith("/_serverFn/")
  );
}

/** `null` when the request may proceed, or the 403 to answer it with. */
export function refuseSameSiteAdminRequest(request: Request): Response | null {
  const site = header(request, "sec-fetch-site");
  if (site !== "same-site" && site !== "cross-site") return null;

  const method = request.method.toUpperCase();
  const read = method === "GET" || method === "HEAD";

  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    pathname = "";
  }

  // For cross-site requests, ordinary document navigations rely on SameSite=Lax
  // cookies, but /api/* and /_serverFn/* endpoints (other than the public
  // session-less read allowlist below) are never legitimate cross-site
  // navigation targets (including redirect chains that preserve cross-site).
  if (site === "cross-site") {
    if (!isNonDocumentAdminEndpoint(pathname)) return null;
    if (
      (read || method === "OPTIONS") &&
      (pathname.startsWith(PREVIEW_MEDIA_READ_PREFIX) ||
        isPublicStoreReadPath(pathname))
    ) {
      return null;
    }
    return new Response(
      JSON.stringify({
        error: "CROSS_SITE_API_REQUEST",
        message: "This endpoint cannot be accessed via a cross-site browser request",
      }),
      {
        status: 403,
        headers: {
          "cache-control": "private, no-store",
          "content-type": "application/json; charset=utf-8",
          "x-content-type-options": "nosniff",
          vary: "Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest, Sec-Fetch-User",
        },
      },
    );
  }

  // Only genuine user-activated top-level navigations (`Sec-Fetch-User: ?1`)
  // to non-API UI document routes may cross from a sibling origin into the CMS.
  // Script-initiated navigations (`location.href = ...`) and any navigation to
  // `/api/*` or `/_serverFn/*` are refused so a preview tab cannot silently
  // trigger GET handlers with side effects (e.g. inventory reconcile or editor
  // provisioning).
  if (
    read &&
    header(request, "sec-fetch-mode") === "navigate" &&
    header(request, "sec-fetch-dest") === "document" &&
    header(request, "sec-fetch-user") === "?1" &&
    !isNonDocumentAdminEndpoint(pathname)
  ) {
    return null;
  }

  if (
    (read || method === "OPTIONS") &&
    (pathname.startsWith(PREVIEW_MEDIA_READ_PREFIX) ||
      isPublicStoreReadPath(pathname))
  ) {
    return null;
  }

  return new Response(
    JSON.stringify({
      error: "SAME_SITE_REQUEST",
      message:
        "This request must come from the application's own origin or be a top-level navigation",
    }),
    {
      status: 403,
      headers: {
        "cache-control": "private, no-store",
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
        vary: "Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest, Sec-Fetch-User",
      },
    },
  );
}
