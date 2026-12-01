import { createAuth, resolveAuthBaseURL } from "@/auth";
import {
  describeAuthEndpoint,
  originOf,
  refuseCrossOriginWrite,
} from "@/server/same-origin-write";
import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";

const DIAGNOSTICS = process.env.MORPH_E2E_AUTH_DIAGNOSTICS === "1";

// The request is handed to `createAuth` because this is the route that checks
// origins. Outside production the auth base URL follows the request, so a dev
// server on a port other than 3000 accepts the sign-in it just served; in
// production the request is ignored and `PUBLIC_URL` decides, so a forged
// `Host` cannot widen what the server trusts.
//
// A write must come from the CMS's own origin (same-origin-write.ts), checked
// here before Better Auth sees the request. Better Auth checks `Origin` itself,
// but only for a request that carries a cookie: a page on a sibling host of
// the same site (a preview, the storefront) can send
// `fetch(..., { credentials: "omit" })` and reach sign-up, the OTP senders
// and password reset from a staff member's browser and address. A request
// with neither `Sec-Fetch-Site` nor `Origin` is refused too; every browser
// sends `Origin` on a POST, and a script that signs in sends it as well.
export const Route = createFileRoute("/_backend/api/auth/$")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const endpoint = describeAuthEndpoint(new URL(request.url).pathname);
        const t0 = Date.now();
        if (DIAGNOSTICS) {
          console.log(`[auth-route] GET ${endpoint} start`);
        }
        try {
          const auth = createAuth(env, request.url);
          const res = await auth.handler(request);
          if (DIAGNOSTICS) {
            console.log(
              `[auth-route] GET ${endpoint} status ${res.status} in ${Date.now() - t0}ms`,
            );
          }
          return res;
        } catch (error) {
          if (DIAGNOSTICS) {
            const errCode = (error as { code?: string })?.code;
            const errName = (error as Error)?.name ?? "Error";
            console.error(
              `[auth-route] GET ${endpoint} error in ${Date.now() - t0}ms: code=${errCode} name=${errName}`,
            );
          }
          throw error;
        }
      },
      POST: async ({ request }) => {
        const endpoint = describeAuthEndpoint(new URL(request.url).pathname);
        const t0 = Date.now();
        const refused = await refuseCrossOriginWrite(
          request,
          originOf(resolveAuthBaseURL(env, request.url)),
        );
        if (refused) {
          console.warn(
            `[auth-route] refused POST (cross-origin-write) endpoint=${endpoint}`,
          );
          return refused;
        }
        if (DIAGNOSTICS) {
          console.log(`[auth-route] POST ${endpoint} start`);
        }
        try {
          const auth = createAuth(env, request.url);
          const res = await auth.handler(request);
          if (DIAGNOSTICS) {
            console.log(
              `[auth-route] POST ${endpoint} status ${res.status} in ${Date.now() - t0}ms`,
            );
          }
          return res;
        } catch (error) {
          if (DIAGNOSTICS) {
            const errCode = (error as { code?: string })?.code;
            const errName = (error as Error)?.name ?? "Error";
            console.error(
              `[auth-route] POST ${endpoint} error in ${Date.now() - t0}ms: code=${errCode} name=${errName}`,
            );
          }
          throw error;
        }
      },
    },
  },
});
