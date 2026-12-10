import { createServerFn } from "@tanstack/react-start";
import { env } from "cloudflare:workers";
import { autoLogoutOffByDeployment, type AuthIdlePolicyEnv } from "./auth-idle-policy";

/**
 * The deployment's idle sign-out override, read on the server: only whether
 * `MORPH_AUTO_LOGOUT` turns it off. Nothing about the user is in it.
 */
export const getAuthIdlePolicy = createServerFn({ method: "GET" }).handler(async () => ({
  autoLogoutOff: autoLogoutOffByDeployment(env as Env & AuthIdlePolicyEnv),
}));
