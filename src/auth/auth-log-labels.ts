import { DISABLED_AUTH_PATHS } from "./disabled-auth-paths";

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
    "Error",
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
  let name: unknown;
  let code: unknown;
  try {
    const e = error as { name?: unknown; code?: unknown } | null | undefined;
    name = e?.name;
    code = e?.code;
  } catch {
    // A throwing getter must not replace the original exception.
  }
  return {
    name: (typeof name === "string" && KNOWN_ERROR_NAMES.get(name)) || "error",
    code: (typeof code === "string" && KNOWN_ERROR_CODES.get(code)) || "none",
  };
}

const KNOWN_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

/**
 * A constant method name for a log line: one of the standard methods, else
 * `"other"`. A request can carry any method token, so the raw value is never
 * logged.
 */
export function describeHttpMethod(method: unknown): string {
  return typeof method === "string" && KNOWN_HTTP_METHODS.has(method)
    ? method
    : "other";
}

/**
 * `"local"` for a loopback peer address, otherwise `"remote"`. The address
 * itself is never logged.
 */
export function describePeer(address: unknown): "local" | "remote" {
  if (typeof address !== "string") return "remote";
  return address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
    ? "local"
    : "remote";
}

/**
 * A log label for any request path: `auth/<endpoint>` under `/api/auth/`,
 * otherwise `"other"`. Never echoes the path.
 */
export function describeRequestRoute(pathname: string): string {
  return pathname.startsWith("/api/auth/")
    ? `auth/${describeAuthEndpoint(pathname)}`
    : "other";
}

type BetterAuthLogLevel = "debug" | "info" | "warn" | "error";

// Better Auth builds its log messages with the request's values inlined
// (`Invalid callbackURL: <url>`, the trusted-origin list, the error object).
// Each prefix below is a message it emits; the matching entry is the only text
// written. Anything unrecognised is withheld rather than printed.
const BETTER_AUTH_LOG_CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ["Invalid callbackURL", "callback URL rejected (origin mismatch)"],
  ["Invalid redirectURL", "redirect URL rejected (origin mismatch)"],
  ["Invalid errorCallbackURL", "error callback URL rejected (origin mismatch)"],
  [
    "Invalid newUserCallbackURL",
    "new-user callback URL rejected (origin mismatch)",
  ],
  ["Invalid origin", "request origin rejected (origin mismatch)"],
  ["Invalid ", "URL rejected (origin mismatch)"],
  ["If it's a valid URL", "trusted-origins hint withheld"],
  [
    "Blocked cross-site navigation login attempt",
    "cross-site navigation login blocked",
  ],
  ["Endpoint path conflicts", "plugin endpoint path conflict"],
  ["INTERNAL_SERVER_ERROR", "internal server error"],
  ["Failed to run background task", "background task failed"],
];

/**
 * Better Auth's `logger.log`: writes a fixed level and a constant category,
 * never the message text, its arguments, a URL, a query or an error object.
 * The default logger prints rejected callback URLs and error objects verbatim,
 * in production too.
 */
export function logBetterAuthMessage(
  level: BetterAuthLogLevel,
  message: unknown,
  ..._args: unknown[]
): void {
  const text = typeof message === "string" ? message : "";
  const category =
    BETTER_AUTH_LOG_CATEGORIES.find(([prefix]) =>
      text.startsWith(prefix),
    )?.[1] ?? "message withheld";
  const line = `[better-auth] ${category}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else if (level === "info") console.info(line);
  else console.debug(line);
}
