/**
 * Whether this deployment turns the editor and dashboard idle sign-out off.
 *
 * The idle sign-out (`cms.config.ts` `auth.autoLogout`) stays on for every
 * deployment unless its environment sets `MORPH_AUTO_LOGOUT` to exactly
 * `"off"`. Meant for a staging deployment that is driven by measurement
 * harnesses with no pointer or key activity; any other value, or none,
 * leaves the configured behaviour unchanged.
 */
export type AuthIdlePolicyEnv = { MORPH_AUTO_LOGOUT?: unknown };

export function autoLogoutOffByDeployment(env: AuthIdlePolicyEnv): boolean {
  return env.MORPH_AUTO_LOGOUT === "off";
}
