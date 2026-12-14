import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import {
  astroCaseTheme,
  astroField,
  astroSharedInspector,
  selectCase,
  selectCaseBy,
  writeField,
  basisAckedAt,
  liveFrame,
  openEditorAt,
  recordEditor,
  writeAfter,
} from "./helpers/astro-d3";
import { execLocalD1 } from "./helpers/editor-writes-paused";
import {
  DOMAINS,
  RELEASES,
  latestRelease,
  publishShowingRelease,
  serverFn,
  signedInPage,
  storefrontFetcher,
} from "./native-acceptance";
import {
  uploadThemeBinary,
  writeThemeFiles,
  themeScopeFromEditorPath,
  type ThemeScope,
} from "./native-compat";
import { astroConfig } from "../src/lib/storefront/theme-framework/astro-native-prerender.fixtures";
import {
  D3_HERO,
  D2_LIST,
  D2_LIST_PATH,
  D2_LIST_FIELDS_PATH,
  d2ListFields,
  d2ListRow,
  d2Rows,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
  d3ReleaseAboutPage,
  d3Row,
} from "../src/lib/test-utils/astro-d3-cases";

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "The editor runner supplies the site and its isolated state.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "Astro static builds require the Sandbox container.",
);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==",
  "base64",
);
const HOST = "astro-d4-static.localhost";
const INTRO = "intro-" + randomUUID();
const EDITED = "edited-" + randomUUID();
const ROW = "row-" + randomUUID();
const TEAM = "team-" + randomUUID();
const home = {
  version: 1,
  sections: [
    d2ListRow("gallery", { heading: "Gallery", items: d2Rows("gallery") }),
    { ...d3Row("intro", { title: INTRO }), name: "Intro" },
    { ...d3Row("team", { title: TEAM }), name: "Team" },
  ],
};

const source = `---
import { morph } from "@morph/sdk/astro";
import List from "../components/List.astro";
import Hero from "../components/Hero.astro";
const content = await morph.pages.get("/");
---
<html lang="en"><head><title>Static site</title></head>
<body><main data-render-id={crypto.randomUUID()}>
  <div data-d3-case="gallery"><List {...content.gallery} /></div>
  <div data-d3-case="intro"><Hero {...content.intro} /></div>
  <Hero {...content.team} />
</main></body></html>`;

test.describe("Astro static output", () => {
  test.setTimeout(30 * 60_000);
  test.use({ actionTimeout: 60_000 });
  const scope: ThemeScope | null = EDITOR_PATH
    ? { ...themeScopeFromEditorPath(EDITOR_PATH), themeId: randomUUID() }
    : null;
  const theme =
    EDITOR_PATH && STATE_DIR && scope
      ? astroCaseTheme({
          name: "astro-d4-static",
          editorPath: EDITOR_PATH,
          stateDir: STATE_DIR,
          scope,
        })
      : null;
  let origin = "";
  let domainId: string | null = null;
  test.beforeAll(async ({ browser }) => {
    expect(TRANSPORT).toBe("cloudflare-sandbox");
    expect(process.env.MORPH_ASTRO_THEMES).toBe("1");
    expect(process.env.MORPH_E2E_ASTRO_PARSER).toBe("1");
    expect(theme).toBeTruthy();
    await theme!.setUp(
      browser,
      [
        {
          path: "astro.config.mjs",
          content: astroConfig(),
        },
        { path: D3_HERO_PATH, content: D3_HERO },
        { path: D2_LIST_PATH, content: D2_LIST },
        { path: D2_LIST_FIELDS_PATH, content: d2ListFields() },
        { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
        { path: "src/pages/index.astro", content: source },
        {
          path: "src/pages/about.astro",
          content: d3ReleaseAboutPage().replace(
            "</body>",
            "<p>About static D4</p></body>",
          ),
        },
      ],
      {
        "/": home,
        "/about": {
          version: 1,
          sections: [d3Row("team", { title: "Team draft" })],
        },
      },
    );
    const page = await signedInPage(browser);
    try {
      await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
      const uploaded = await uploadThemeBinary(
        page,
        scope!,
        "public/banner.png",
        PNG,
      );
      expect(uploaded.status(), await uploaded.text()).toBe(200);
      const domain = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
        storefrontId: scope!.storefrontId,
        hostname: HOST,
      })) as { success: boolean; message?: string; data?: { id: string } };
      expect(domain.success, domain.message).toBe(true);
      domainId = domain.data!.id;
      origin = `http://${HOST}:${new URL(test.info().project.use.baseURL!).port}`;
    } finally {
      await page.context().close();
    }
  });

  test.afterAll(async ({ browser }) => {
    if (domainId) {
      const page = await signedInPage(browser);
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        // As astro-design-release-acceptance.spec.ts: the local stand-in
        // domain has no Cloudflare custom domain, and a primary one cannot
        // be deleted.
        execLocalD1(
          `UPDATE storefront_domains SET is_primary = 0, cloudflare_domain_id = NULL WHERE id = '${domainId}';`,
        );
        const removed = (await serverFn(
          page,
          DOMAINS,
          "deleteStorefrontDomains",
          { ids: [domainId] },
        )) as { success: boolean; message?: string };
        expect(removed.success, removed.message).toBe(true);
      } finally {
        await page.context().close();
      }
    }
    await theme?.tearDown(browser);
  });

  test("the same site hides in A, shows in B and restores A without a Worker", async ({
    page,
  }) => {
    const changeOutput = async (output: "server" | "static") => {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const saved = await writeThemeFiles(page, scope!, [
        {
          path: "astro.config.mjs",
          content: astroConfig().replace('"server"', JSON.stringify(output)),
        },
      ]);
      expect(saved.success, JSON.stringify(saved)).toBe(true);
    };
    await openEditorAt(page, theme!.editorPath("/"));
    await expect((await liveFrame(page)).getByText(INTRO).first()).toBeVisible({
      timeout: 180_000,
    });
    const initial = await publishShowingRelease(page);
    await initial.close();
    const ssr = await latestRelease(page, scope!);
    await theme!.harness.serveActiveRelease(INTRO, ssr, origin);
    const publicSite = storefrontFetcher(origin);
    expect((await publicSite("/")).body).toContain(INTRO);
    await changeOutput("static");
    const record = recordEditor(page);
    await openEditorAt(page, theme!.editorPath("/"));
    await expect((await liveFrame(page)).getByText(TEAM).first()).toBeVisible({
      timeout: 180_000,
    });
    // Exercise conditional reads on fresh container tunnels after the
    // five-second idle window in the workerd #7597 reproduction.
    const reads = await (await liveFrame(page)).evaluate(async () => {
      const read = async (conditional: boolean) => {
        const response = await fetch("/banner.png", {
          cache: "no-store",
          headers: conditional ? { "If-None-Match": "*" } : {},
        });
        return [response.status, (await response.arrayBuffer()).byteLength];
      };
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const head = await fetch("/banner.png", { method: "HEAD", cache: "no-store" });
      const first = [head.status, (await head.arrayBuffer()).byteLength];
      const next = await read(false);
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const burst = () => Promise.all(Array.from({ length: 6 }, () => read(true)));
      return [first, next, ...await burst(), ...await burst(), await read(false)];
    });
    expect(reads).toEqual([
      [200, 0],
      [200, PNG.byteLength],
      ...Array.from({ length: 12 }, () => [304, 0]),
      [200, PNG.byteLength],
    ]);
    const intro = await selectCase(page, record, "intro", "intro");
    await writeField(page, record, astroField(intro, "Title"), EDITED);
    await selectCaseBy(page, record, "gallery", "gallery", "h2");
    const row = astroSharedInspector(page, "gallery")
      .getByRole("button", { name: "Remove", exact: true })
      .nth(1)
      .locator("xpath=../..")
      .locator('[data-slot="inspector-content-field"]')
      .filter({ hasText: "Row title" })
      .locator("input");
    await expect(row).toHaveValue("gallery second");
    await writeField(page, record, row, ROW);
    const live = await liveFrame(page);
    await expect(live.getByText(EDITED).first()).toBeVisible({
      timeout: 60000,
    });
    await expect(live.getByText(ROW).first()).toBeVisible({ timeout: 60000 });
    const publish = async (action: "Hide" | "Show") => {
      await basisAckedAt(record, "team", theme!.draft("/").generation);
      const button = page
        .getByRole("list", { name: "Page sections" })
        .getByRole("button", { name: action + " section Team", exact: true });
      await expect(button).toBeEnabled({ timeout: 120_000 });
      await writeAfter(page, record, () => button.click());
      if (action === "Hide") {
        const build = page.locator("button[data-editor-build-action]");
        await expect(build).toBeEnabled({ timeout: 30_000 });
        await build.click();
        await expect(build).toHaveAttribute("data-build-pending", "true", {
          timeout: 30_000,
        });
        await expect(build).toHaveAttribute("data-build-pending", "false", {
          timeout: 9 * 60_000,
        });
        const frame = page.locator('iframe[data-build-preview="isolated"]');
        await expect(frame).toBeVisible({ timeout: 60_000 });
        const body = frame.contentFrame().locator("body");
        await expect(body).toContainText(EDITED, { timeout: 120_000 });
        await expect(body).not.toContainText(TEAM);
        const served = await body.evaluate(async () => {
          return Promise.all(
            ["/about/", "/banner.png"].map(async (path) => {
              const response = await fetch(path);
              return { status: response.status, text: await response.text() };
            }),
          );
        });
        expect(served[0]).toEqual({
          status: 200,
          text: expect.stringContaining("About static D4"),
        });
        expect(served[1]).toEqual({
          status: 200,
          text: expect.stringContaining("PNG"),
        });
        await page.keyboard.press("Escape");
        await expect(frame).toBeHidden({ timeout: 30_000 });
      }
      const preview = await publishShowingRelease(page);
      const sealed = await preview.fetch("/");
      expect(sealed.status).toBe(200);
      expect(sealed.body).toContain(EDITED);
      expect(sealed.body).toContain(ROW);
      expect(sealed.body).not.toContain(INTRO);
      expect(sealed.body.includes(TEAM)).toBe(action === "Show");
      for (const [url, text] of [
        ["/about/", "About static D4"],
        ["/banner.png", "PNG"],
      ] as const) {
        for (const fetch of [
          preview.fetch.bind(preview),
          storefrontFetcher(origin),
        ]) {
          const result = await fetch(url);
          expect(result.status).toBe(200);
          expect(result.body).toContain(text);
        }
      }
      await preview.close();
      const publicSite = storefrontFetcher(origin);
      for (const path of ["/", "/index.html"]) {
        const answer = await publicSite(path);
        expect(answer.status).toBe(200);
        expect(answer.body).toBe(sealed.body);
      }
      expect((await publicSite("/missing")).status).toBe(404);
      return { id: await latestRelease(page, scope!), html: sealed.body };
    };
    const a = await publish("Hide");
    const b = await publish("Show");
    expect(b.id).not.toBe(a.id);
    const rollback = (await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: a.id,
        expectedActiveReleaseId: b.id,
      },
    )) as { success: boolean; message?: string };
    expect(rollback.success, rollback.message).toBe(true);
    expect((await publicSite("/")).body).toBe(a.html);
    const restored = (await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: ssr,
        expectedActiveReleaseId: a.id,
      },
    )) as { success: boolean; message?: string };
    expect(restored.success, restored.message).toBe(true);
    const originalHome = async () => {
      const result = await publicSite("/");
      expect(result.status).toBe(200);
      expect(result.body).toContain(INTRO);
      expect(result.body).toContain(TEAM);
      expect(result.body).not.toContain(EDITED);
      expect(result.body).not.toContain(ROW);
    };
    await originalHome();
    await changeOutput("server");
    const sibling = recordEditor(page);
    await openEditorAt(page, theme!.editorPath("/about"));
    await expect(
      (await liveFrame(page)).getByText("Team draft").first(),
    ).toBeVisible({ timeout: 180_000 });
    const about = await selectCase(page, sibling, "team", "team");
    const updated = "about-" + randomUUID();
    await writeField(page, sibling, astroField(about, "Title"), updated);
    const final = await publishShowingRelease(page);
    await final.close();
    const latest = await latestRelease(page, scope!);
    expect(latest).not.toBe(ssr);
    await theme!.harness.serveActiveRelease(INTRO, latest, origin);
    expect((await publicSite("/about")).body).toContain(updated);
    await originalHome();
  });
});
