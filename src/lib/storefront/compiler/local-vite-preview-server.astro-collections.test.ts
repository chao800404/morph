// @vitest-environment node
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import { collectionThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import {
  createThemePreviewContentSnapshot,
  previewContentDigest,
} from "./theme-preview-content";

/**
 * Collections in an Astro Live Preview (collections v1 design §5 step 4), on
 * the local transport with the real `astro dev` of the pinned toolchain.
 *
 * The content config's `morphLoader("cases")` reads the draft entries from
 * the preview's own content endpoint, before the first page renders; pages
 * read them with `getCollection`, a dynamic route's `getStaticPaths`
 * included, and with `morph.collections`. When a content sync writes other
 * entries, the loader runs again (`refreshContent`) and the pages show them.
 */
const ASTRO_TOOLCHAIN = path.join(
  process.cwd(),
  "sandbox/toolchains/astro-7.4/node_modules/astro/package.json",
);
const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-astro-test",
  `run-${randomUUID()}`,
);
const PREVIEW_ID = "astro-collections-preview";

/** Reads at request time with the SDK, and says so when a read is refused. */
const SDK_PAGE = `---
import { morph } from "@morph/sdk/astro";
export const prerender = false;
const cases = await morph.collections.list("cases");
const one = await morph.collections.get("cases", "案例二");
let undeclared = "answered";
try {
  await morph.collections.list("products");
} catch (error) {
  undeclared = "refused";
}
---
<html><body>
<ul data-sdk>{cases.map((item) => <li data-slug={item.slug}>{item.data.title}</li>)}</ul>
<p data-one>{one ? one.data.title : "none"}</p>
<p data-undeclared>{undeclared}</p>
</body></html>
`;

const files = collectionThemeFiles({
  extra: [{ path: "src/pages/sdk-works.astro", content: SDK_PAGE }],
});

const DRAFTS: StorefrontCollectionsContent = {
  cases: [
    { slug: "a", data: { title: "DRAFT-TITLE-A", year: 2024 } },
    // Never published: a Live Preview shows drafts.
    { slug: "案例二", data: { title: "DRAFT-TITLE-二", year: 2025 } },
  ],
};

const content = (collections: StorefrontCollectionsContent) =>
  createThemePreviewContentSnapshot({ templates: [], pages: [], collections });

async function snapshot(
  collections: StorefrontCollectionsContent,
  contentTicket: number,
) {
  const body = await content(collections);
  return JSON.stringify({
    ...body,
    contentTicket,
    contentHash: await previewContentDigest(JSON.stringify(body)),
  });
}

let server: LocalVitePreviewServer;
let origin = "";

const page = async (pathname: string) => {
  const response = await fetch(`${origin}${pathname}`);
  return { status: response.status, html: await response.text() };
};

/** Reads `pathname` until it holds `text`; the last page read otherwise. */
async function eventually(pathname: string, text: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = await page(pathname);
  while (!last.html.includes(text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    last = await page(pathname);
  }
  return last;
}

const available = fsSync.existsSync(ASTRO_TOOLCHAIN);

beforeAll(async () => {
  if (!available) return;
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
  const started = await server.start({
    previewId: PREVIEW_ID,
    files,
    entry: "",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    framework: "astro",
    astroThemes: true,
    previewContent: (await content(DRAFTS)) as never,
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
}, 180_000);

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe.skipIf(!available)(
  "collections in an Astro Live Preview on the local transport",
  { timeout: 120_000 },
  () => {
    it("loads the draft entries with morphLoader before the first page, an unpublished one included", async () => {
      const list = await page("/works");
      expect(list.status, list.html.slice(0, 800)).toBe(200);
      expect(list.html).toContain("DRAFT-TITLE-A");
      expect(list.html).toContain("DRAFT-TITLE-二");
    });

    it("renders a dynamic page of a draft entry at its Chinese address", async () => {
      const one = await page(`/works/${encodeURIComponent("案例二")}`);
      expect(one.status, one.html.slice(0, 800)).toBe(200);
      expect(one.html).toContain("DRAFT-TITLE-二");
      expect(one.html).toContain("2025");
      expect((await page("/works/a")).html).toContain("DRAFT-TITLE-A");
    });

    it("answers morph.collections from the same drafts, and refuses a collection it does not hold", async () => {
      const sdk = await page("/sdk-works");
      expect(sdk.status, sdk.html.slice(0, 800)).toBe(200);
      expect(sdk.html).toContain("DRAFT-TITLE-A");
      expect(sdk.html).toMatch(/data-one[^>]*>DRAFT-TITLE-二</);
      expect(sdk.html).toMatch(/data-undeclared[^>]*>refused</);
    });

    it("never answers a collection read as the page at /", async () => {
      const response = await fetch(
        `${origin}/_morph/content?collection=products`,
      );
      expect(response.status).toBe(503);
      const answered = await fetch(`${origin}/_morph/content?collection=cases`);
      expect(answered.status).toBe(200);
      expect(await answered.json()).toEqual({
        collection: "cases",
        entries: DRAFTS.cases,
      });
    });

    it("shows a changed title, a new entry and a removed one after a content sync, with the loader run again", async () => {
      const written = await server.writeContent(
        PREVIEW_ID,
        await snapshot(
          {
            cases: [
              { slug: "案例二", data: { title: "EDITED-TITLE-二", year: 2026 } },
              { slug: "new", data: { title: "NEW-ENTRY", year: 2027 } },
            ],
          },
          101,
        ),
      );
      expect(written).toMatchObject({ applied: true, ticket: 101 });

      // A request-time read is the new snapshot at once.
      const sdk = await eventually("/sdk-works", "EDITED-TITLE-二", 15_000);
      expect(sdk.html).toContain("EDITED-TITLE-二");
      expect(sdk.html).toContain("NEW-ENTRY");
      expect(sdk.html).not.toContain("DRAFT-TITLE-A");

      // The content layer follows: the loader ran again.
      const list = await eventually("/works", "NEW-ENTRY");
      expect(list.html).toContain("EDITED-TITLE-二");
      expect(list.html).toContain("NEW-ENTRY");
      expect(list.html).not.toContain("DRAFT-TITLE-A");
      const edited = await eventually(
        `/works/${encodeURIComponent("案例二")}`,
        "EDITED-TITLE-二",
      );
      expect(edited.html).toContain("EDITED-TITLE-二");
      expect((await page("/works/new")).html).toContain("NEW-ENTRY");
      expect((await page("/works/a")).status).toBe(404);
    });
  },
);
