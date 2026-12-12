// @ts-check
/**
 * The failure diagnostics of a Live Preview whose dev server never served,
 * on a real container (handoff/2026-12-11/starter-upgrade-timeout.md): a
 * dev server that exits before it serves, and one that binds the port and
 * never answers, each recorded with its own output and classification. Only
 * the container transport has the serve-gated launch and the sandbox process
 * API the record is read from, so the spec skips itself anywhere else.
 *
 * `node scripts/check-container-acceptance.mjs <report> <this module>`
 * requires exactly these titles, each once, passed with zero skip and zero
 * retry. The editor-e2e-container-preview job runs that check after its own
 * container step (MORPH_E2E_TRANSPORT=cloudflare-sandbox,
 * MORPH_E2E_PREVIEW_RUNTIME=start, MORPH_THEME_PREVIEW_RUNTIME=start).
 * Wiring does not count as a CI pass. A renamed case changes this list in the
 * same commit.
 */
export const TARGET = Object.freeze({
  file: "preview-start-failure-diagnostics.spec.ts",
  titles: Object.freeze([
    "a Live Preview whose dev server never served, on the container › records the dev server's own output and how it failed: (a) exited before serving, (b) listening but never serving",
  ]),
});
