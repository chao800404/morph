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
