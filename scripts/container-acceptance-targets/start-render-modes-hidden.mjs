// @ts-check
/**
 * Render-mode evidence (handoff/2026-11-28/start-render-modes-audit.md,
 * "Codex review — adopted"), the Live Preview and the editor: a Starter 32
 * Theme with one route per TanStack Start render mode (full SSR,
 * `ssr: false`, `ssr: "data-only"`, an `ssr()` function on both branches, a
 * controlled deferred `<Await>`), each with shown and hidden sections read
 * through `content()` and through a loader, and a hidden layout Footer.
 * Hidden sections stay out of the streamed HTML, the serialized router
 * state, `/_serverFn` answers and the hydrated DOM in the Live Preview,
 * across load, reload, client navigation and Back; selection, Hide and Show
 * work in the editor on every route, /rm-defer's Show both while its
 * deferred value is held and after the release. The isolated Build Preview
 * and the published site are start-render-modes-release.mjs's, which was
 * this target's last two titles until the spec was split in two so each
 * container step stays well inside its limit. Containers and the full Start
 * preview only; on the shards the spec skips itself at file level.
 *
 * `node scripts/check-container-acceptance.mjs <report> <this module>`
 * requires exactly these titles, each once, passed with zero skip and zero
 * retry. The editor-e2e-container-starter-publish job runs that check
 * after its own container step (MORPH_E2E_TRANSPORT=cloudflare-sandbox,
 * MORPH_E2E_PREVIEW_RUNTIME=start, MORPH_THEME_PREVIEW_RUNTIME=start), just
 * before start-render-modes-release's step. A renamed case changes this list
 * in the same commit.
 */
export const TARGET = Object.freeze({
  file: "start-render-modes-hidden.spec.ts",
  titles: Object.freeze([
    "Start render modes keep hidden sections out › Live Preview: each mode's direct load and reload stream no hidden section, and hydrate without one",
    "Start render modes keep hidden sections out › Live Preview: client navigation through every mode and Back reads no hidden section through /_serverFn",
    "Start render modes keep hidden sections out › editor: selection, Hide and Show work on the full SSR, ssr: false, data-only and ssr() routes; the bridge's wait on a held deferred value is recorded",
    "Start render modes keep hidden sections out › on the deferred <Await> route, Show is enabled after Hide while the value is held and after its release, and shows the section again",
  ]),
});
