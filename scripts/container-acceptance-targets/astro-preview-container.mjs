// @ts-check
// Local Astro container acceptance until D5 adds the CI job.
// Require each full title exactly once with zero skips and zero retries.
export const TARGET = Object.freeze({
  file: "astro-preview-container.spec.ts",
  titles: Object.freeze([
    "an Astro site's Live Preview in the container (A6c) › serves the draft, takes newer snapshots in order, and confirms only what its server reads",
    "an Astro site's Live Preview in the container (A6c) › switches pages from the page list as documents, keeping the preview channel (D3)",
  ]),
});
