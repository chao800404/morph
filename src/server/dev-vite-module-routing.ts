/**
 * The Vite dev-server URL namespaces a running dev server owns, and the one
 * place they may keep the Worker from running first.
 *
 * A dev server answers these itself for Morph's own pages. Sent through the
 * Worker instead, each of a page's ~90 modules waited on it, and sign-in took
 * ~37s to hydrate instead of ~2s (commit 99da5c8). So a dev server leaves them
 * out of `assets.run_worker_first`.
 *
 * A built Worker must never carry them. A Live Preview is served from its own
 * `pv-` host through the same Worker, and its Theme's modules ARE these URLs:
 * `/src/...`, `/@vite/client`, `/@id/virtual:tanstack-start-dev-client-entry`,
 * `/@fs/...`, `/@react-refresh`, `/node_modules/...`. Excepted from
 * `run_worker_first`, each of them is answered by Cloudflare's asset layer —
 * an empty 404, because no asset matches and the Worker is never invoked — on
 * every hostname. The preview's container is then never asked for its modules
 * and the page cannot load. That is exactly what staging showed on 2026-11-30:
 * the preview document and its platform-injected bridge loaded, every Vite
 * module the bridge imported was an empty 404.
 *
 * `assets.run_worker_first` in `wrangler.jsonc` is therefore `true`, and only
 * this module's rules are added, only by `vite.config.ts`, only to a dev
 * server. `platform-assets.test.ts` fails if a path rule ever reaches the
 * deployed config.
 */
export const DEV_VITE_MODULE_PATH_EXCEPTIONS: readonly string[] = [
  "!/@vite/*",
  "!/@id/*",
  "!/@fs/*",
  "!/@react-refresh",
  "!/src/*",
  "!/node_modules/*",
];

/**
 * `assets.run_worker_first` for a dev server: the Worker first for everything
 * except Vite's own module namespaces. Negative patterns win over positive
 * ones, so the order is the whole rule (Cloudflare: a negative pattern
 * overrides a non-negative one that also matches).
 */
export function devAssetsRunWorkerFirst(): string[] {
  return ["/*", ...DEV_VITE_MODULE_PATH_EXCEPTIONS];
}

/**
 * Whether this config is being loaded by a dev server.
 *
 * Vite's CLI sets `NODE_ENV` before it loads the config file: `development`
 * for `vite dev`, `production` for `vite build`. Exactly `development`, so
 * anything else — a build, a test runner, an operator who exported
 * `NODE_ENV=production` — keeps the deployed routing. A misreading costs a
 * slower dev server; it can never produce a Worker that cannot serve a
 * preview.
 */
export function isDevServerConfig(nodeEnv: string | undefined): boolean {
  return nodeEnv === "development";
}
