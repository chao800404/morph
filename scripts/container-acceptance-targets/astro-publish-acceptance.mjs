// @ts-check
// The Astro container matrix checks this exact target.
// Require each full title exactly once with zero skips and zero retries.
export const TARGET = Object.freeze({
  file: "astro-publish-acceptance.spec.ts",
  titles: Object.freeze([
    "an Astro site, from Code to a rolled-back storefront › keeps each Astro build paired with its sealed content through publish, a stale publish, a concurrent edit and rollback",
    "an Astro site, from Code to a rolled-back storefront › builds, publishes and previews an Astro 7.5 site configured by cloudflare.config.ts",
  ]),
});
