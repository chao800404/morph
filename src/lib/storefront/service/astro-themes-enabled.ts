import { isProductionEnvironment } from "./storefront-domain-provider";

/**
 * Whether a build recorded as Astro is built (docs/astro-theme-plan.md 8.2),
 * and whether a site can be recorded as Astro at all (`setThemeFramework`).
 * While off, such a build is refused with `THEME_FRAMEWORK_UNAVAILABLE`, by
 * the materializer and by the runner alike.
 *
 * Off unless the server sets `MORPH_ASTRO_THEMES=1`, and then on in two
 * places only:
 *
 * - outside production (local development, CI), as before;
 * - on a deployment that says it is staging: `MORPH_DEPLOY_STAGE` is exactly
 *   `"staging"`. A deployed bundle is production for every other purpose
 *   (`isProductionEnvironment` is not changed, and staging keeps counting as
 *   production for everything else that reads it), so this is a positive
 *   signal, never the absence of one: absent, empty, `"production"`,
 *   `"Staging"`, `"stg"` or anything else is off.
 *
 * Never in production until Astro is certified (A8): its config holds neither
 * var, which `pnpm run deploy` enforces (`deploy-config-guard`), and with
 * both absent this answers what it always did. `pnpm build` runs the emitted
 * copy of this function (`scripts/built-production-check.mjs`).
 */
export function astroThemesEnabled(bindings: Record<string, unknown>): boolean {
  return (
    bindings.MORPH_ASTRO_THEMES === "1" &&
    (bindings.MORPH_DEPLOY_STAGE === "staging" ||
      !isProductionEnvironment(bindings))
  );
}
