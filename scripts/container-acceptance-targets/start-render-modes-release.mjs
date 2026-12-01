// @ts-check
/**
 * Render-mode evidence (handoff/2026-11-28/start-render-modes-audit.md,
 * "Codex review — adopted"), the Build Preview and the published site: a
 * Starter 32 Theme with one route per TanStack Start render mode (full SSR,
 * `ssr: false`, `ssr: "data-only"`, an `ssr()` function on both branches, a
 * controlled deferred `<Await>`), each with shown and hidden sections read
 * through `content()` and through a loader, and a hidden layout Footer.
 * Hidden sections stay out of the HTML, the serialized router state, the
 * content answers, `/_serverFn` answers and the hydrated DOM in the isolated
 * Build Preview and on the published site, across load, reload, client
 * navigation and Back. These two titles were the last two of
 * start-render-modes-hidden.mjs until the spec was split in two so each
 * container step stays well inside its limit; the spec seeds a Theme of its
 * own the same way (e2e/helpers/start-render-modes.ts). Containers and the
 * full Start preview only; on the shards the spec skips itself at file
 * level.
 *
 * `node scripts/check-container-acceptance.mjs <report> <this module>`
 * requires exactly these titles, each once, passed with zero skip and zero
 * retry. The editor-e2e-container-starter-publish job runs that check
 * after its own container step (MORPH_E2E_TRANSPORT=cloudflare-sandbox,
 * MORPH_E2E_PREVIEW_RUNTIME=start, MORPH_THEME_PREVIEW_RUNTIME=start), last
 * in the job: the spec moves the storefront's active release. A renamed case
 * changes this list in the same commit.
 */
export const TARGET = Object.freeze({
  file: "start-render-modes-release.spec.ts",
  titles: Object.freeze([
    "Start render modes keep hidden sections out › Build Preview: each mode's route, built from its own page, carries no hidden section in its HTML or hydrated DOM on the bp- host",
    "Start render modes keep hidden sections out › published on SSR: each mode on the public site carries no hidden section, through load, reload, navigation and Back",
  ]),
});
