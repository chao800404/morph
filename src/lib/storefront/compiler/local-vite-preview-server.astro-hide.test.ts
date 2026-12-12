// @vitest-environment node
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";
import {
  D3_DEFAULT_DESC,
  D3_DEFAULT_TITLE,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";
import { astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import {
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  planAstroHidePreviewGuards,
} from "../theme-framework/astro-hide-plan";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { previewContentDigest } from "./theme-preview-content";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";

/**
 * D3 Hide in an Astro Live Preview, on the real toolchain (category D2
 * design §2.4; Codex review of the design, finding 7): `astro dev` from the
 * pinned Astro toolchain, the Hide plan made by Core with the real `.astro`
 * parser and laid out by the start, the guards applied by the locate plugin.
 *
 * - hidden: the page holds neither the mount's markup nor the component's
 *   defaults, and names the hidden instance with its h2 marker;
 * - shown: the stored values render inside the boundary;
 * - the page's text changed since the plan, or a malformed plan: the
 *   response fails, and still shows nothing of the hidden section.
 */
const ASTRO_TOOLCHAIN = path.join(
  process.cwd(),
  "sandbox/toolchains/astro-7.3/node_modules/astro/package.json",
);
const available = fsSync.existsSync(ASTRO_TOOLCHAIN);
if (!available && process.env.CI) {
  throw new Error(
    "The Astro toolchain is not installed; CI installs it with pnpm toolchain:astro.",
  );
}

const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-astro-test",
  `hide-${randomUUID()}`,
);
const PREVIEW_ID = "astro-local-preview-hide";
const SHOWN_TITLE = "D3-HIDE-SHOWN-TITLE";

const INDEX = "src/pages/index.astro";
const PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
const { hero } = home;
---
<html><body><p data-beside>beside</p><Hero {...hero} /></body></html>
`;

// The fixture's project files only: its own content reader (a module that
// can read any route's Document) would make every section unhideable.
const files = [
  ...astroThemeFiles({ pages: [] }).filter((file) =>
    ["astro.config.mjs", "wrangler.jsonc", "package.json"].includes(file.path),
  ),
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  { path: INDEX, content: PAGE },
];

/** The index template's content, hero hidden or shown, as Core writes it. */
function content(hidden: boolean) {
  return previewContentAsCoreWrites({
    templates: {
      index: hidden
        ? { slots: {}, hiddenSlots: ["hero"] }
        : {
            slots: { hero: { title: SHOWN_TITLE, desc: "D3-HIDE-SHOWN-DESC" } },
            hiddenSlots: [],
          },
    },
  });
}

async function snapshot(hidden: boolean, contentTicket: number) {
  const body = content(hidden);
  return JSON.stringify({
    ...body,
    contentTicket,
    contentHash: await previewContentDigest(JSON.stringify(body)),
  });
}

let parser: LocalAstroParser;
let server: LocalVitePreviewServer;
let origin = "";
let workspace = "";

async function home() {
  const response = await fetch(`${origin}/`);
  return { status: response.status, html: await response.text() };
}

function expectNothingOfTheHero(html: string) {
  expect(html).not.toContain(D3_DEFAULT_TITLE);
  expect(html).not.toContain(D3_DEFAULT_DESC);
  expect(html).not.toContain("data-d3-hero");
  expect(html).not.toContain(SHOWN_TITLE);
}

beforeAll(async () => {
  if (!available) return;
  parser = await startLocalAstroParser();
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
  const astroHidePlan = await planAstroHidePreviewGuards({
    binding: parser.binding,
    files,
  });
  const started = await server.start({
    previewId: PREVIEW_ID,
    files,
    entry: "",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    framework: "astro",
    astroThemes: true,
    previewContent: JSON.parse(await snapshot(true, 1)),
    astroHidePlan,
  });
  if (!started.ok) {
    throw new Error(
      [
        `${started.stage}: ${started.errorMessage}`,
        ...(started.logs ?? []).slice(-40),
      ].join("\n"),
    );
  }
  origin = new URL(started.url).origin;
  workspace = server.workspaceRootFor(PREVIEW_ID, "astro");
}, 180_000);

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  parser?.dispose();
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe.skipIf(!available)(
  "Hide in an Astro Live Preview on the local transport (D3)",
  { timeout: 120_000 },
  () => {
    it("lays out Core's plan, guarding the page's mount on its exact text", async () => {
      const plan = JSON.parse(
        await fs.readFile(path.join(workspace, ASTRO_HIDE_PREVIEW_PLAN_PATH), "utf8"),
      ) as { pages: { path: string; sites: { slot: string }[] }[] };
      expect(
        plan.pages.find((page) => page.path === INDEX)?.sites.map((site) => site.slot),
      ).toEqual(["hero"]);
    });

    it("renders a hidden section's mount nowhere, defaults included, and names it hidden", async () => {
      const { status, html } = await home();
      expect(status, html.slice(0, 500)).toBe(200);
      expect(html).toContain("data-beside");
      expectNothingOfTheHero(html);
      expect(html).toMatch(/<!--morph:h2 [0-9a-f]{16}:2:[0-9a-f]{64}:\d+:\d+-->/);
      expect(html).not.toContain("morph:s2");
    });

    it("renders the stored values once the section is shown again", async () => {
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot(false, 2)),
      ).toMatchObject({ applied: true, ticket: 2 });
      await expect
        .poll(async () => (await home()).html, { timeout: 10_000 })
        .toContain(SHOWN_TITLE);
      const { html } = await home();
      expect(html).toContain("morph:s2");
      expect(html).not.toContain("morph:h2");
      expect(html).not.toContain(D3_DEFAULT_TITLE);
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot(true, 3)),
      ).toMatchObject({ applied: true, ticket: 3 });
      await expect
        .poll(async () => (await home()).html, { timeout: 10_000 })
        .not.toContain(SHOWN_TITLE);
    });

    it("fails the response, showing nothing of the section, when the page changed since the plan", async () => {
      const edited = PAGE.replace("beside", "beside, edited");
      await server.writeFiles(PREVIEW_ID, [{ path: INDEX, content: edited }]);
      await expect
        .poll(async () => (await home()).status, { timeout: 20_000 })
        .not.toBe(200);
      const { html } = await home();
      expectNothingOfTheHero(html);
      await server.writeFiles(PREVIEW_ID, [{ path: INDEX, content: PAGE }]);
      await expect
        .poll(async () => (await home()).status, { timeout: 20_000 })
        .toBe(200);
      expectNothingOfTheHero((await home()).html);
    });

    it("fails a page the plan was not made with (another tab's sync) while a section is hidden, and serves it once nothing is", async () => {
      // Codex D2 diff review, finding 7 (third): a page synced into the
      // workspace by another tab, absent from the snapshot this plan was
      // made of, reading the hidden section's Document.
      const MIRROR = "src/pages/mirror.astro";
      const mirror = PAGE.replace("data-beside", "data-mirror");
      const mirrorPage = async () => {
        const response = await fetch(`${origin}/mirror`);
        return { status: response.status, html: await response.text() };
      };
      await server.writeFiles(PREVIEW_ID, [{ path: MIRROR, content: mirror }]);
      try {
        await expect
          .poll(async () => (await mirrorPage()).status, { timeout: 20_000 })
          .not.toBe(404);
        const hidden = await mirrorPage();
        expect(hidden.status).not.toBe(200);
        expectNothingOfTheHero(hidden.html);
        expect(hidden.html).toContain("ASTRO_PREVIEW_HIDE_UNGUARDED");
        // Nothing hidden: the uncovered page is served as written.
        expect(
          await server.writeContent(PREVIEW_ID, await snapshot(false, 10)),
        ).toMatchObject({ applied: true, ticket: 10 });
        await expect
          .poll(async () => (await mirrorPage()).html, { timeout: 10_000 })
          .toContain(SHOWN_TITLE);
      } finally {
        await fs.rm(path.join(workspace, MIRROR), { force: true });
        expect(
          await server.writeContent(PREVIEW_ID, await snapshot(true, 11)),
        ).toMatchObject({ applied: true, ticket: 11 });
      }
    });

    it("fails the response, showing nothing of the section, with a malformed plan", async () => {
      const planFile = path.join(workspace, ASTRO_HIDE_PREVIEW_PLAN_PATH);
      const plan = await fs.readFile(planFile, "utf8");
      // Written again on each attempt: under a full suite's load the local
      // transport's watcher can miss one event (local-vite-preview-server.ts,
      // the watcher's first scan); what is asserted is what a page serves
      // once the dev server has seen the plan, never a hidden section.
      const servedWith = async (text: string) => {
        await fs.writeFile(planFile, text);
        return (await home()).status;
      };
      try {
        await expect
          .poll(() => servedWith("{ not a plan"), { timeout: 20_000 })
          .not.toBe(200);
        expectNothingOfTheHero((await home()).html);
      } finally {
        await fs.writeFile(planFile, plan);
      }
      await expect
        .poll(() => servedWith(plan), { timeout: 20_000 })
        .toBe(200);
      expectNothingOfTheHero((await home()).html);
    });
  },
);
