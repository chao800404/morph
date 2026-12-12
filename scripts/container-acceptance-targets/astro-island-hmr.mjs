// @ts-check
// Local Astro container acceptance until D5 adds the CI job.
// Require each full title exactly once with zero skips and zero retries.
export const TARGET = Object.freeze({
  file: "astro-island-hmr.spec.ts",
  titles: Object.freeze([
    "an Astro island edited in Code › shows the new source in place and keeps the island's state",
  ]),
});
