// @ts-check
/**
 * Astro render modes and the Server Island case (category D2 design §4-§6,
 * Codex review finding 12, owner's delivery additions of 2026-12-10):
 * `e2e/astro-render-modes.spec.ts` on the real container Live Preview and a
 * real publish, with Astro on (`MORPH_ASTRO_THEMES=1` in the Worker's
 * `.dev.vars` and in the runner's shell) and Core's `ASTRO_PARSER` bound
 * (`MORPH_E2E_ASTRO_PARSER=1`).
 *
 * One Astro Theme with a pure static page, an on-demand SSR page, a dynamic
 * `[slug]` page, a React Client Island and a Server Island:
 *
 * - Live Preview runs every kind, both islands working;
 * - Design edits the heading of the static, SSR and Client Island pages;
 * - beside the Server Island the heading edits, and a click on the island
 *   says it is edited in Code and writes nothing;
 * - publish A then B: the public site serves every kind;
 * - rollback to A: A's headings again, every kind still served.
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
  "Astro render modes: static, SSR, dynamic, Client Island and Server Island through preview, Design, publish and rollback";

export const TARGET = Object.freeze({
  file: "astro-render-modes.spec.ts",
  titles: Object.freeze(
    [
      "Live Preview runs static, SSR with its query, a hydrated Client Island and a Server Island replacing its fallback",
      "Design edits the heading on the static, SSR and Client Island pages, and each shows in the Live Preview",
      "Server Island: the heading beside it edits and shows, the island arrives again, and a click on the island says it is edited in Code and writes nothing",
      "publish A from the static page, then B from the Server Island page: the public site serves every kind",
      "rollback to A: A's headings again, and every kind still served",
      "Live Preview opens the dynamic path from a link, and the route pattern says why it does not open on its own",
    ].map((title) => `${DESCRIBE} › ${title}`),
  ),
});
