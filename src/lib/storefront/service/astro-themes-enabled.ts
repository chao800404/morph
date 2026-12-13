import { isProductionEnvironment } from "./storefront-domain-provider";

/**
 * Whether a build recorded as Astro is built (docs/astro-theme-plan.md 8.2).
 * Off unless the server sets `MORPH_ASTRO_THEMES=1`, and never in production
 * until Astro is certified (A8); while off, such a build is refused with
 * `THEME_FRAMEWORK_UNAVAILABLE`, by the materializer and by the runner alike.
 */
export function astroThemesEnabled(bindings: Record<string, unknown>): boolean {
  return (
    bindings.MORPH_ASTRO_THEMES === "1" && !isProductionEnvironment(bindings)
  );
}
