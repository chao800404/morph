// @vitest-environment node
import { describe, expect, it } from "vitest";

import { createNativePrerenderContent } from "../compiler/theme-prerender-content";
import { applyAstroHideGuards } from "./astro-hide-guard";
import {
  astroPrerenderRecordsFailure,
  astroRouteRegistry,
} from "./astro-native-prerender";
import {
  VALUE_DEFAULT,
  VALUE_SEALED,
  astroThemeFiles,
  sealedSnapshot,
} from "./astro-native-prerender.fixtures";
import {
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * D3 (M3b) Hide on Astro, the guard's render proof on the pinned toolchain
 * (category D2 design §2.2, "Failing tests first"): a real `astro build`
 * prerenders the page from the sealed snapshot through `@morph/sdk/astro`.
 *
 * - hidden: the guarded page holds neither the mount's markup nor the
 *   component's default, where the same page unguarded shows the default
 *   (the failure Hide exists to prevent);
 * - shown: the guarded page's HTML is byte-identical to the unguarded one.
 */
const missingToolchain = !astroToolchainInstalled;
if (missingToolchain && process.env.CI) {
  throw new Error(
    "The Astro toolchain is not installed; CI installs it with pnpm toolchain:astro.",
  );
}

const BUILD = { timeout: 240_000 };

const MOUNT = `<Hero {...hero} />`;
const PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
export const prerender = true;
const home = await morph.pages.get("/");
const { hero } = home;
---
<html><body><p data-beside>beside</p>${MOUNT}</body></html>
`;

function guardedPage(): string {
  const start = PAGE.indexOf(MOUNT);
  const guarded = applyAstroHideGuards({
    source: PAGE,
    frontmatterEnd: PAGE.indexOf("---", 3) + 3,
    routePath: "/",
    sites: [{ start, end: start + MOUNT.length, slot: "hero" }],
  });
  if (!guarded.ok) throw new Error(guarded.detail);
  return guarded.code;
}

function files(page: string) {
  return astroThemeFiles({
    pages: [],
    extra: [{ path: "src/pages/index.astro", content: page }],
  }).filter((file) => file.path !== "src/pages/ssr.astro");
}

/** The sealed snapshot with the home page's hero section hidden or shown. */
function snapshot(hidden: boolean) {
  const sealed = sealedSnapshot([]) as unknown as {
    documents: { document: { sections: { enabled: boolean }[] } }[];
  };
  for (const entry of sealed.documents) {
    for (const section of entry.document.sections) section.enabled = !hidden;
  }
  return sealed as unknown as Parameters<typeof createNativePrerenderContent>[0];
}

async function homeHtml(page: string, hidden: boolean): Promise<string> {
  const themeFiles = files(page);
  const registry = astroRouteRegistry(themeFiles);
  const prerenderContent = await createNativePrerenderContent(
    snapshot(hidden),
    registry,
  );
  const run = await runAstroPrerenderBuild({
    files: themeFiles,
    prerenderContent,
  });
  expect(run.exitCode, run.output).toBe(0);
  expect((await astroPrerenderRecordsFailure(run.outputs, run.nonce))).toBeNull();
  const html = text(run.outputs.get("dist/client/index.html"));
  expect(html, "the home page was prerendered").toBeDefined();
  return html!;
}

describe.skipIf(missingToolchain)(
  "the Astro Hide guard in a real Astro build",
  () => {
    it(
      "hidden: the guarded mount renders nothing, not even the component's default, while the unguarded page shows the default",
      BUILD,
      async () => {
        const unguarded = await homeHtml(PAGE, true);
        expect(unguarded).toContain(VALUE_DEFAULT);
        expect(unguarded).toContain("data-hero");

        const guarded = await homeHtml(guardedPage(), true);
        expect(guarded).toContain("data-beside");
        expect(guarded).not.toContain("data-hero");
        expect(guarded).not.toContain(VALUE_DEFAULT);
        expect(guarded).not.toContain(VALUE_SEALED);
      },
    );

    it(
      "shown: the guarded page's HTML is byte-identical to the unguarded page's",
      BUILD,
      async () => {
        const unguarded = await homeHtml(PAGE, false);
        expect(unguarded).toContain(VALUE_SEALED);
        expect(await homeHtml(guardedPage(), false)).toBe(unguarded);
      },
    );
  },
);
