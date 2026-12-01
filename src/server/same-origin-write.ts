import { DISABLED_AUTH_PATHS } from "@/auth/disabled-auth-paths";
import { isCsrfRequestAllowed } from "@tanstack/react-start";

/**
 * The cross-origin write check for Morph's own HTTP routes (`/api/admin/*`,
 * the Theme binary upload, cookie-carrying `/api/store/*` writes).
 *
 * Server functions already have one: Start's CSRF middleware (`src/start.ts`).
 * These routes are server routes, which that middleware is filtered away from,
 * so they get the same rule here — by calling Start's own check
 * (`isCsrfRequestAllowed`, what `createCsrfMiddleware` runs) rather than a
 * second policy written beside it:
 *
 * - a request carrying `Sec-Fetch-Site` is allowed only when it says
 *   `same-origin`;
 * - otherwise it is allowed only when `Origin` is exactly the allowed origin;
 * - a request with neither is refused. Start would fall back to `Referer`;
 *   that fallback is off here, since every browser sends `Origin` on a
 *   non-GET request.
 *
 * SameSite cookies do not cover this: a storefront and the CMS can be
 * subdomains of one site (`stg.example` and `admin-stg.example`), and then the
 * storefront's pages send the CMS cookie with any request they make.
 *
 * Only state-changing methods are checked. GET, HEAD and OPTIONS change
 * nothing on these routes.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isStateChangingMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

/**
 * Whether a state-changing request came from the allowed origin.
 *
 * `allowedOrigin` is the configured origin the request must come from; `null`
 * means none could be determined, and then only `Sec-Fetch-Site: same-origin`
 * is accepted. Leaving it `undefined` means the request's own origin, which is
 * Start's default.
 */
export async function isSameOriginWrite(
  request: Request,
  allowedOrigin?: string | null,
): Promise<boolean> {
  return isCsrfRequestAllowed(
    {
      referer: false,
      ...(allowedOrigin === undefined
        ? {}
        : allowedOrigin === null
          ? { origin: () => false }
          : { origin: allowedOrigin }),
    },
    // Start's check reads only `ctx.request`.
    { request } as never,
  );
}

/**
 * `null` when the request may proceed, or the 403 to answer it with.
 *
 * A request with a safe method always proceeds.
 */
export async function refuseCrossOriginWrite(
  request: Request,
  allowedOrigin?: string | null,
): Promise<Response | null> {
  if (!isStateChangingMethod(request.method)) return null;
  if (await isSameOriginWrite(request, allowedOrigin)) return null;
  return new Response(
    JSON.stringify({
      error: "CROSS_ORIGIN_REQUEST",
      message: "This request must come from the application's own origin",
    }),
    {
      status: 403,
      headers: {
        "cache-control": "private, no-store",
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

// Endpoint names the `/api/auth/*` route can answer, for log labels only. The
// served names are the ones src/auth/disabled-auth-paths.ts lists as "still
// served over HTTP" (get-session, sign-in/email, sign-up/email, sign-out,
// revoke-other-sessions, the email-OTP send-verification-otp, verify-email,
// check-verification-otp, reset-password) plus the parameterised `callback`
// that file says cannot be closed. The rest are the first segments of
// DISABLED_AUTH_PATHS, which Better Auth's router still recognises (and
// answers 404). Nothing else is ever echoed.
const SERVED_AUTH_ENDPOINTS = [
  "get-session",
  "sign-in",
  "sign-up",
  "sign-out",
  "revoke-other-sessions",
  "send-verification-otp",
  "check-verification-otp",
  "verify-email",
  "reset-password",
  "callback",
];
const KNOWN_AUTH_ENDPOINTS: ReadonlySet<string> = new Set([
  ...SERVED_AUTH_ENDPOINTS,
  ...DISABLED_AUTH_PATHS.map((path) => path.split("/")[1] ?? ""),
]);

/**
 * A bounded, non-secret label for a `/api/auth/*` request, safe to log: the
 * first path segment after `/api/auth/` when it is one of the known endpoint
 * names above, otherwise `"other"`. The rest of the path can carry a reset or
 * verification token and an unknown first segment can be one; neither is ever
 * logged, nor is a query string.
 */
export function describeAuthEndpoint(pathname: string): string {
  const prefix = "/api/auth/";
  if (!pathname.startsWith(prefix)) return "other";
  const segment = pathname.slice(prefix.length).split("/")[0] ?? "";
  return KNOWN_AUTH_ENDPOINTS.has(segment) ? segment : "other";
}

const KNOWN_ERROR_NAMES: ReadonlyMap<string, string> = new Map(
  [
    "APIError",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "AbortError",
    "TimeoutError",
  ].map((name) => [name, name]),
);
const KNOWN_ERROR_CODES: ReadonlyMap<string, string> = new Map(
  ["ECONNRESET", "ETIMEDOUT", "SQLITE_BUSY", "D1_ERROR"].map((code) => [
    code,
    code,
  ]),
);

/**
 * Fixed labels for an error thrown under `/api/auth/*`: a class name and code
 * from a short allowlist, otherwise `"error"` / `"none"`. The returned text
 * is always one of the constants above, never a value of the error itself.
 */
export function describeAuthError(error: unknown): {
  name: string;
  code: string;
} {
  const e = error as { name?: unknown; code?: unknown } | null | undefined;
  const name =
    typeof e?.name === "string" ? KNOWN_ERROR_NAMES.get(e.name) : undefined;
  const code =
    typeof e?.code === "string" ? KNOWN_ERROR_CODES.get(e.code) : undefined;
  return { name: name ?? "error", code: code ?? "none" };
}

/** The canonical origin of a configured URL, or `null` if it does not parse. */
export function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Whether a request carries a body, whatever its headers claim the body is.
 *
 * A browser can send a body with no `Content-Type` at all (a `Blob` without a
 * type), so the type alone does not say whether there is one.
 */
export function hasRequestBody(request: Request): boolean {
  const length = request.headers.get("content-length");
  if (length !== null) return Number(length) !== 0;
  if (request.headers.has("transfer-encoding")) return true;
  return request.body !== null;
}

/** Whether a `Content-Type` is JSON (`application/json`, any parameters). */
export function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  return contentType.split(";")[0]!.trim().toLowerCase() === "application/json";
}
