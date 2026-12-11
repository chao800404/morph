// @ts-check
/**
 * Astro M2 D3 Hide (category D2 design §2.5-2.6; Codex review findings 8
 * and 9): `e2e/astro-hide-acceptance.spec.ts` on the real container Live
 * Preview and a real publish, with Astro on (`MORPH_ASTRO_THEMES=1` in the
 * Worker's `.dev.vars` and in the runner's shell) and Core's `ASTRO_PARSER`
 * bound (`MORPH_E2E_ASTRO_PARSER=1`).
 *
 * - Hide from the Sections panel's eye: gone from the Live Preview (no
 *   markup, no default text) and, published, from the public page; Show
 *   again brings it back in both;
 * - a section its page reads before the mount: its eye stays off and says
 *   why, and the page's other eye still works;
 * - a source save that would leave a hidden section unguardable is refused
 *   with Core's code and remedy, and nothing is saved.
 *
 * Every case must run once and pass with zero skip and zero retry: the
 * spec's gates skip the whole file where Astro or the parser is off, and
 * this check then fails for the missing cases instead of passing.
 *
 * `node scripts/check-container-acceptance.mjs <report> <this module>`
 * requires exactly these titles. No CI step runs it yet: Astro container
 * E2E is local only for M2 (owner decision D4, 2026-11-26), so it is listed
 * as deferred in scripts/ci-workflow.test.mjs. A renamed case changes this
 * list in the same commit.
 */
const DESCRIBE =
  "Astro D3 Hide: a hidden section is gone from preview and publish, and comes back";

export const TARGET = Object.freeze({
  file: "astro-hide-acceptance.spec.ts",
  titles: Object.freeze(
    [
      "Hide from the eye: gone from the Live Preview and, published, from the public page; Show again brings it back in both",
      "on a page that reads a section before its mount, that section's eye stays off and says why; the other eye works",
      "a source save that would leave a hidden section unguardable is refused with Core's remedy, and nothing is saved",
    ].map((title) => `${DESCRIBE} › ${title}`),
  ),
});
