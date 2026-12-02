import { APIError, isAPIError } from "better-auth/api";
import { describeAuthError } from "./auth-log-labels";

/**
 * Better Auth's `onAPIError.onError`: the only place an error thrown under
 * `/api/auth/*` is logged.
 *
 * Without it, two library paths print request data and error objects:
 * - with `logger.level` set, Better Auth logs every `APIError.message` through
 *   its own global logger, bypassing `logger.log` (better-auth
 *   dist/api/index.mjs `onError`). Better Call's 415 message inlines the
 *   request's raw `Content-Type` header.
 * - for any other exception Better Auth returns nothing, and Better Call then
 *   prints `# SERVER_ERROR:` with the exception itself, message and stack
 *   (better-call dist/router.mjs).
 *
 * Here an `APIError` below 500 is the answer to the client and is not logged,
 * as Better Auth's default does. A 5xx `APIError` or any other exception is
 * logged as a fixed label only. A non-`APIError` is then rethrown as a bare
 * 500 `APIError`, which Better Call turns into the response without printing
 * anything; the client gets no detail of the original error.
 *
 * Synchronous on purpose: Better Auth calls this without awaiting it, so an
 * async rejection would escape as an unhandled one.
 */
export function onBetterAuthApiError(error: unknown): void {
  if (isAPIError(error)) {
    if (error.statusCode < 500) return;
    console.error(`[better-auth] api error status=${error.statusCode}`);
    return;
  }
  const label = describeAuthError(error);
  console.error(
    `[better-auth] internal error name=${label.name} code=${label.code}`,
  );
  throw new APIError("INTERNAL_SERVER_ERROR");
}
