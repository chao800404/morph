// @ts-check
/**
 * Astro M2 D2, Inspector parity with Start for lists, image position and
 * code defaults (the shared case table
 * `~/handoff/2026-11-27/binding-case-table.md`, rows 25, 26, 27 and 31, and
 * owner decision Q4): `e2e/astro-list-parity.spec.ts` on the real container
 * Live Preview, with Astro on (`MORPH_ASTRO_THEMES=1` in the Worker's
 * `.dev.vars` and in the runner's shell) and Core's `ASTRO_PARSER` bound
 * (`MORPH_E2E_ASTRO_PARSER=1`; the runner makes one real parse through that
 * binding before any test and refuses the run otherwise).
 *
 * - row 25: a row's field edit, in Start's own list control, is stored at
 *   exactly that row of the whole D1 draft, one generation on, and a reload
 *   agrees;
 * - row 26: add, remove and reorder each store the whole list, and each is
 *   undone and redone, the whole Document compared every time;
 * - row 27: an image position is stored in the row field the component
 *   provably reads, shown on the page and kept after a reload;
 * - Q4: number, boolean and select through a spread are shown as controlled
 *   by code, with no input and no write;
 * - row 31: a component code default is rewritten in the `.astro` source,
 *   every instance that leaves the prop out follows, and a save on a stale
 *   source generation is refused with nothing written.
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
const LISTS =
  "Astro D2 lists in the Inspector: rows, order, image position, deferred types and code defaults";

export const TARGET = Object.freeze({
  file: "astro-list-parity.spec.ts",
  titles: Object.freeze([
    `${LISTS} › row 25: a row field edit is stored in that row only, one generation on, and a reload agrees`,
    `${LISTS} › row 26: add, remove and reorder each store the whole list, and each is undone and redone`,
    `${LISTS} › row 27: an image position chosen in the Inspector is stored, shown on the page, and kept after a reload`,
    `${LISTS} › Q4: number, boolean and select through a spread are shown as controlled by code, with no input and no write`,
    `${LISTS} › row 31: a code default is edited in the component source and every instance that leaves it out follows; a stale source generation is refused and nothing is written`,
  ]),
});
