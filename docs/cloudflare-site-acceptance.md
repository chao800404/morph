# Native site acceptance on a462719

Each row uses the linked source revision with its own lockfile. The audit ran the
ZIP planner, committed accepted files into a fresh local D1 and R2 environment,
materialized each revision and compared text and binary bytes with every accepted
file. Counts exclude files skipped by import policy. A failed prerequisite blocks
the remaining stages. A preview plan alone does not count as a rendered page.
Some upstream projects target other hosting providers and are compatibility
probes only.

| Source revision | Files verified | First blocker or result |
| --- | ---: | --- |
| [Web-Osu-Mania](https://github.com/HecticKiwi/Web-Osu-Mania/tree/a67393d062e0c1e28305f842e4a4aae2ee1e8524) | 285 | Local release exercise below |
| [karngyan.com](https://github.com/karngyan/karngyan.com/tree/854505f2d1998abd4242ac8ad027791ae0a156b4) | 103 | @tanstack/react-start 1.167.13 |
| [effect-institute](https://github.com/kitlangton/effect-institute/tree/4826cce85ada849501e882104e1d635f41f63244) | 498 | @tanstack/react-start 1.169.7 |
| [mkgame-sudoku](https://github.com/MkThingsHQ/mkgame-sudoku/tree/2f8af39a365f328f8420d658cd595b79ecf92d14) | 61 | @tanstack/react-start 1.159.5 |
| [cocktail.glass](https://github.com/jdevalk/cocktail.glass/tree/e2788156c7768c73734a8308c99858b7abbddb68) | 600 | Pages Functions and Astro 6.1.1 |
| [professional-sports-injury-atlas](https://github.com/keanu77/professional-sports-injury-atlas/tree/0e78d3cd9d4dd7b5e2370144548affe3fdd4bb3a) | Blocked | Aggregate inline text limit |
| [astrowind](https://github.com/arthelokyo/astrowind/tree/14e1a691f80548dcc36370847b1a02c0d0b12821) | 175 | @astrojs/compiler-rs 0.3.2 |
| [astro-paper](https://github.com/satnaing/astro-paper/tree/217c4e3362aa481951a6e1cc8ebde4a468f1074c) | 150 | astro 7.4.12 |
| [ScrewFast](https://github.com/mearashadowfax/ScrewFast/tree/6e5be2404c073dcca4d4a3f3e175548bf9c3bac3) | 250 | @astrojs/compiler-rs 0.5.2 |
| [astro-nano](https://github.com/markhorn-dev/astro-nano/tree/66aa017d614828ba5dba02a9e51a1a714850ad31) | 67 | Not supported: Astro 5 (5.0.5) |
| [fuwari](https://github.com/saicaca/fuwari/tree/6d39b0dec41282e7852e23e032998a5789abee28) | Blocked | Not supported: Astro 5; also a JPEG signature on a PNG path |
| [tanstack-start-dashboard](https://github.com/Kiranism/tanstack-start-dashboard/tree/95cb452f1ff4501bc6da19171515e429fc550973) | 317 | @tanstack/react-start 1.169.3 |
| [gitscout](https://github.com/omergulcicek/gitscout/tree/2e4760afaa06a85e39e1e26eae6ef888a8614326) | 1381 | No Cloudflare config (Nitro); the SVG DOCTYPE is a one-click fix on import |
| [octochangelog](https://github.com/Belco90/octochangelog/tree/b5a7b1ff6587ca76a738ec062d29081cbd773aef) | 154 | @tanstack/react-start 1.167.58 |

## Staging acceptance, 2026-12-29 and 2026-12-30

Eight of the sites above, imported from their own ZIP and run on the staging
deployment. Nothing in a site was changed to make it pass. "Native" is what the
same source does under its own toolchain or on its author's own site; it is a
control, never staging evidence.

| Site | Import | Live Preview | Visual editing | Build | Publish | Rollback | The site's own features | Left |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| karngyan.com | pass | pass | pass | pass | pass | pass | pages, client navigation, sitemap | none known |
| mkgame-sudoku | pass | pass | pass | pass | pass | pass | `/play` runs; a React text mismatch when the browser is Chinese is the site's (it renders English on the server) | none known |
| effect-institute | pass | pass | pass | pass | pass | pass | chapters, fonts, OG images; its `narrate` and `check-dist` steps run in the build | none known |
| AstroWind | pass | pass | pass | pass | pass | pass | pages, colour scheme, RSS, sitemap, 404, `_headers` | none known |
| cocktail.glass | pass | pass | pass | pass | pass | pass | filters, Pages Functions, middleware, `_redirects`, `_headers`, Markdown answers, MCP; `/admin/stats` is refused without Cloudflare Access | `/api/photos` needs the site's own storage |
| Web-Osu-Mania | pass | pass | pass | pass | pass | pass | pages, updates, settings; its own offline worker runs, and `/` and `/faq` open offline | beatmap API needs osu! credentials, 500 natively too |
| astro-paper | pass | pass | pass | pass | pass | pass | pages, RSS, sitemap, search (its Pagefind step runs after the build) | none known; `/favicon.ico` and one video in a post are missing from its source |
| ScrewFast | pass | pass | pass | pass | pass | pass | pages in two languages, Starlight docs, its HTML minify step | none known; two relative links in the French guides are broken in its source |

- **Visual editing** means the edit was saved, shown, and still there after the
  editor was reloaded. **Publish** compared the public page before and after the
  second release: its text or asset names changed. **Rollback** compared it again
  against the first release.
- A rollback is live in the database at once; Cloudflare took up to about a
  minute to stop answering some requests with the previous Worker version, as it
  does for any Worker deployment. During that minute two requests can get
  different releases. No cache is purged: Core's page cache key holds the
  release, build and content publication, so a rollback reads other entries.
  `MORPH_RELEASE_WORKER_MATCH=1` would answer 503 instead of the wrong release;
  it is off, because a minute of errors is worse for a shopper.
- astro-nano (Astro 5) and gitscout (no Cloudflare configuration) are refused
  before a build, with the reason.
- The Atlas site needs its Git history to build and is not covered.

## What a native site keeps

A project that already deploys to Cloudflare is published with the same code
and the same behaviour. What Morph needs on the site's host is kept apart on
Morph's side:

- **Routes.** A site's own route under a Store API prefix (`/api/auth`,
  `/api/store/...`) is the site's. The build's manifest records it
  (`runtime.siteRoutes`), so a rollback gives the address back to whoever had
  it in that release. Only `/__morph` and `/_morph/content` are always
  Morph's. In Live Preview the public catalog reads (`/api/store/products`,
  `assets`, `collections`, `categories`, `regions`) still come from Morph; the
  rest of `/api/store/` reaches the site.
- **Cookies.** A site's own `better-auth.*` cookies are stored under another
  name in the browser and given back to the site under their own. Morph's
  shopper and staff cookies never reach the site's code.
- **Caching.** The site's `Cache-Control` reaches the browser. The CDN is
  always told not to store the response, and a response with no policy, behind
  access control, or setting a cookie stays `private, no-store`.
- **Service worker.** A published site's root service worker runs. Morph puts
  a guard before it that sends `/__morph` requests to the network. The guard
  prevents accidents; it is not a security boundary, which is the staff grant
  those routes check. When a release has no such file, browsers that installed
  one are given a script that removes it. Previews never run one.
- **Worker settings.** Variables, `placement`, `observability.enabled`, and
  `limits` up to Cloudflare's defaults (30,000 ms of CPU, 10,000 subrequests)
  are deployed as written. Cron triggers, queue consumers, log destinations,
  raised limits and `exports` are refused by name.
- **Steps after the build.** A site that names no adapter finds its files in
  `dist/`, as outside Morph, whichever directory the adapter Morph adds used
  (`site-author-output.ts`). A search index written there is published.

## A site with no Cloudflare setup

A site made for another host is stopped with the reason and offered a setup,
the changes Cloudflare's own
[automatic configuration](https://developers.cloudflare.com/workers/framework-guides/automatic-configuration/)
makes (`cloudflare-setup.ts`). Every file and package is listed first. Nothing
is written until the author confirms, only Morph's copy is changed, and the
result is one version ("Set up Cloudflare") that Release history takes back.

- TanStack Start: `@cloudflare/vite-plugin` before `tanstackStart()`, a
  `wrangler.jsonc`, and a direct `nitro()` or `netlify()` without settings of
  its own taken out.
- Astro 7 with a page that needs a server: `@astrojs/cloudflare` in place of the
  Node, Vercel or Netlify adapter. An all-static Astro site needs nothing.
- A locked Vite 8 below 8.3.7 is raised, and the list says from what.
- The project's own package manager writes the lockfile again in a build
  container (`theme-relock.ts`): it resolves only, runs no script, and is refused
  if a package the site already locked would move. Yarn 1 cannot do this.

It is refused, naming the file, when a part of the site only works on its
present host (Nitro's route rules, storage or server files, crons, redirects in
`vercel.json` or `netlify.toml`, functions), when the config cannot be read
with certainty, when there is no lockfile, or when the framework version is not
supported. A site that has a Cloudflare config of its own, right or wrong, is
left to its author.

A site with its own Worker entry or source directory is refused too, because the
setup would have to choose which entry runs. A file the site's own script copies
beside the Worker for its former host, the same bytes as a project file and
imported by nothing, is left out of the release with `NATIVE_UNUSED_COPY`.

Measured on staging, 2026-12-30, through import, the dialog and Publish:

| Site | Setup | Live Preview | Publish | Rollback |
| --- | --- | --- | --- | --- |
| octochangelog (Netlify) | converted | runs | runs, live GitHub data included | first release activated again; no host name to load it from |
| tanstack-start-dashboard (Nitro) | converted | runs | every page answers 500 | not tested |
| gitscout (Vercel) | refused: `routeRules` and `vercel` settings on Nitro | - | - | - |

The dashboard hashes a password while a module loads, which Workers do not
allow. Plain `wrangler dev` on the same files fails the same way, so the author
has to move it into the request. A development server does not show this; a
Build Preview does.

An element on the canvas can be picked when the project's own source writes the
HTML tag. octochangelog's home page is made of Chakra UI components, so its
text is edited in the code view.

## Build scripts

`scripts.build` (and `prebuild`, `postbuild`) may run steps before and after the
framework's own build: the site's tools, its Node or Bun scripts, `cp`, `mkdir`,
`mv`, `rm`, and aliases of these. They run in order, without a shell and without
network, and a step that fails stops the build. A script that cannot be read
whole (a pipe, a variable, `wrangler types`) runs the framework's build alone,
and the build carries `NATIVE_BUILD_STEPS_NOT_RUN` listing every step that was
not run. The editor shows it after each such build, and publishing one asks the
author first: a step left out may be the site's own check.

## Preview cold start

Package and site snapshots belong to one sandbox image, so a new image makes
the next start of every site install or unpack its packages again. The image
used to copy all of `src`, and any source change therefore replaced it.
`Dockerfile.sandbox` now mounts only the files its downloader reads, and
`sandbox-image-inputs.test.ts` keeps that list equal to what the downloader
imports.

Measured on staging with one Astro site, from navigation to the preview's ready
message: 37.5 s for the first start on a new image, then 16.1 s and 16.8 s for
two starts after the container had stopped, from the site snapshot.

## Toolchain versions

An Astro 7 site is built with the versions its own lockfile names. A stable
version of the same major as the image's toolchain is accepted and the build
log names both; Vite 8 must be at least 8.3.7 (GHSA-p4f5-76q4-ffq7), and
`@astrojs/compiler-rs` must share the editor parser's minor. Anything else is
refused with `UNSUPPORTED_THEME_TOOLCHAIN`, which names the package and the
reason, and the site's source is left as it is. Astro 5 is not
supported and is refused before the build. Astro 6 projects are outside this,
except the static graph already listed.

A TanStack Start 1 site is built with its own versions too, from Start 1.159
and `@cloudflare/vite-plugin` 1.45, with the same rule for Vite 8. What makes
that safe is the check of the build's own output (`native-start-proof.ts`): the
build must have run the Vite its lockfile installs, or it is refused.

Which Cloudflare config file a site needs follows what its own build would
accept. With `@astrojs/cloudflare` 15 that is `cloudflare.config.ts`; a site
that has only a Wrangler file is refused before the build, as the adapter
refuses it. A site that names no adapter keeps its `wrangler.jsonc`: it is
built and previewed without one, as `astro build` and `wrangler deploy` do
outside Morph.

## Release exercise

Web-Osu-Mania declares a single offline document. Its Vite configuration and
service worker were left intact. Two local builds produced 119 artifacts each.
The release service selected A, then B, then A with a recording deployer and
three KV binding names. No customer resources were provisioned. Separately,
Wrangler served each build locally in that order. The home page, FAQ and
offline page returned 200 and a missing path returned 404 on all three runs.
The updates page and the three beatmap API probes returned 500 in the isolated
environment, as in the upstream control. External services remain unverified.

Chromium exercised selection, a temporary color change and reset in Live
Preview. A hydration warning remains. This does not verify a persisted edit or
an offline browser restart. The separate karngyan.com preview used adjusted
dependencies and is excluded from the original-source results.

## Regression checks

Run the following with the project toolchains installed.

```sh
pnpm exec vitest run src/lib/storefront/compiler/offline-shell.test.ts src/lib/storefront/service/storefront-production.static-pages.test.ts src/lib/storefront/service/storefront-ssg-release-selection.integration.test.ts src/lib/storefront/service/astro-static-release.test.ts
```

The tests exercise shell registration, route isolation, release-specific ETags,
static content, rollback and SSR handoff. The Astro and Start container suites
use controlled fixtures. They cannot demonstrate compatibility with the blocked
projects or verify a live OAuth provider.
