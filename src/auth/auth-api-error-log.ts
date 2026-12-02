import { describeAuthError } from "./auth-log-labels";

/**
 * Keeps request data and error objects from `/api/auth/*` out of the console.
 *
 * Better Auth is configured with `onAPIError: { throw: true }`. Its router
 * then rethrows every error instead of logging it: an `APIError` still becomes
 * its normal response inside Better Call, and any other exception leaves
 * `auth.handler`. Without this, two library paths print request data:
 * - with `logger.level` set, Better Auth logs every `APIError.message`
 *   through its own global logger, bypassing `logger.log`; Better Call's 415
 *   message inlines the request's raw `Content-Type` header;
 * - for any other exception Better Call prints `# SERVER_ERROR:` with the
 *   exception itself: message, SQL, parameters and stack (better-call
 *   dist/router.mjs). better-auth 1.7 also catches an exception thrown from
 *   `onAPIError.onError`, so that hook cannot replace the error.
 *
 * The wrapper answers such an exception with a bare 500 and logs a fixed
 * label; a 5xx response is logged by its status only. Nothing of the error
 * reaches the client or the log.
 */
export function withQuietAuthHandler<
  T extends { handler: (request: Request) => Promise<Response> },
>(auth: T): T {
  const handler = auth.handler;
  auth.handler = async (request: Request) => {
    let response: Response;
    try {
      response = await handler(request);
    } catch (error) {
      const label = describeAuthError(error);
      console.error(
        `[better-auth] internal error name=${label.name} code=${label.code}`,
      );
      return new Response(null, {
        status: 500,
        statusText: "Internal Server Error",
      });
    }
    if (response.status >= 500) {
      console.error(`[better-auth] api error status=${response.status}`);
    }
    return response;
  };
  return auth;
}
