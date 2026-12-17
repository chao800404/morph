import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import { astroCaseTheme, liveFrame, openEditorAt } from "./helpers/astro-d3";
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
import { themeScopeFromEditorPath, type ThemeScope } from "./native-compat";
import { queryLifecycleD1 } from "../scripts/verify-published-artifact.mjs";
import {
  astroConfig,
  collectionThemeFiles,
} from "../src/lib/storefront/theme-framework/astro-native-prerender.fixtures";
import {
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
  d3Row,
} from "../src/lib/test-utils/astro-d3-cases";

/**
 * Collections v1, design §5 steps 4, 6, 7, 8 and 9 on a real Astro Theme in
 * the Sandbox container: the Live Preview reads drafts, Design on an entry's
 * own page edits that entry and nothing else (PR 3), a publish serves only
 * what is marked as published, a second publish after items were added and
 * removed builds again, and a rollback serves the first release's URLs and
 * HTML again.
 *
 * The admin reads the declaration of the storefront's active Theme (design
 * B4 rule 1), so this spec makes its own Theme the active one for its run
 * and puts the suite's back afterwards.
 */
const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "The editor runner supplies the site and its isolated state.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "Astro builds require the Sandbox container.",
);

const COLLECTIONS = "/src/server/storefront/storefront-collections.serverFn.ts";
const HOST = "astro-collections.localhost";
const HOME = "home-" + randomUUID();
const TITLE_A = "case-a-" + randomUUID();
const TITLE_A_EDITED = "case-a-edited-" + randomUUID();
const TITLE_A_PREVIEWED = "case-a-previewed-" + randomUUID();
const TITLE_A_DESIGN = "case-a-design-" + randomUUID();
const TAGLINE = "tagline-" + randomUUID();
const SITE_JSON = "src/data/site.json";
const TITLE_TWO = "case-two-" + randomUUID();
const TITLE_DRAFT = "case-draft-" + randomUUID();
const TITLE_ADDED = "case-added-" + randomUUID();
const CHINESE = "案例二";
const SLUGS = ["a", CHINESE, "draft-c", "added-d"] as const;

const KEPT = new Set([
  "src/morph/collections.ts",
  "src/content.config.ts",
  "src/pages/works/index.astro",
  "src/pages/works/[slug].astro",
]);
const files = [
  // Server output with the collection pages prerendered: a static-output
  // Theme cannot have a dynamic route yet (ASTRO_STATIC_ROUTE_UNSUPPORTED).
  { path: "astro.config.mjs", content: astroConfig() },
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  ...collectionThemeFiles().filter((file) => KEPT.has(file.path)),
  {
    path: "src/pages/index.astro",
    content: `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
import site from "../data/site.json";
const content = await morph.pages.get("/");
---
<html lang="en"><head><title>Collections</title></head>
<body><main><div data-d3-case="intro"><Hero {...content.intro} /></div><p data-tagline>{site.tagline}</p><a href="/works/">Works</a></main></body></html>`,
  },
  // Design §6: a value read from a JSON file of the Theme is said to be
  // one, and is edited in Code.
  { path: SITE_JSON, content: JSON.stringify({ tagline: TAGLINE }) },
];

type Written = { id: string; version: number };
type ItemRead = {
  item: { id: string; version: number; slug: string; data: unknown };
};
type Answer<T> = { success: boolean; message?: string; data?: T };

const workPath = (slug: string) => `/works/${encodeURIComponent(slug)}/`;

/** The slugs the list page names, in its own order. */
const listed = (html: string) =>
  [...html.matchAll(/data-slug="([^"]*)"/g)].map((match) => match[1]);

test.describe("Astro collections", () => {
  test.setTimeout(40 * 60_000);
  test.use({ actionTimeout: 60_000 });
  const scope: ThemeScope | null = EDITOR_PATH
    ? { ...themeScopeFromEditorPath(EDITOR_PATH), themeId: randomUUID() }
    : null;
  const theme =
    EDITOR_PATH && STATE_DIR && scope
      ? astroCaseTheme({
          name: "astro-collections",
          editorPath: EDITOR_PATH,
          stateDir: STATE_DIR,
          scope,
        })
      : null;
  let origin = "";
  let domainId: string | null = null;
  let suiteThemeId: string | null = null;

  test.beforeAll(async ({ browser }) => {
    expect(TRANSPORT).toBe("cloudflare-sandbox");
    expect(process.env.MORPH_ASTRO_THEMES).toBe("1");
    expect(theme).toBeTruthy();
    await theme!.setUp(browser, files, {
      "/": { version: 1, sections: [d3Row("intro", { title: HOME })] },
    });
    const [storefront] = queryLifecycleD1(
      STATE_DIR!,
      "SELECT active_theme_id AS themeId FROM storefronts WHERE id = ?1",
      scope!.storefrontId,
    ) as Array<{ themeId: string | null }>;
    expect(storefront?.themeId, "the suite has an active Theme").toBeTruthy();
    suiteThemeId = storefront!.themeId;
    expect(
      await theme!.harness.writeD1(
        "UPDATE storefronts SET active_theme_id = ?1 WHERE id = ?2",
        scope!.themeId,
        scope!.storefrontId,
      ),
    ).toBe(1);
    const page = await signedInPage(browser);
    try {
      await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
      const domain = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
        storefrontId: scope!.storefrontId,
        hostname: HOST,
      })) as Answer<{ id: string }>;
      expect(domain.success, domain.message).toBe(true);
      domainId = domain.data!.id;
      origin = `http://${HOST}:${new URL(test.info().project.use.baseURL!).port}`;
    } finally {
      await page.context().close();
    }
  });

  test.afterAll(async ({ browser }) => {
    if (suiteThemeId) {
      await theme!.harness.writeD1(
        "UPDATE storefronts SET active_theme_id = ?1 WHERE id = ?2",
        suiteThemeId,
        scope!.storefrontId,
      );
    }
    if (domainId) {
      const page = await signedInPage(browser);
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        // As astro-static-output.spec.ts: the local stand-in domain has no
        // Cloudflare custom domain, and a primary one cannot be deleted.
        execLocalD1(
          `UPDATE storefront_domains SET is_primary = 0, cloudflare_domain_id = NULL WHERE id = '${domainId}';`,
        );
        const removed = (await serverFn(
          page,
          DOMAINS,
          "deleteStorefrontDomains",
          { ids: [domainId] },
        )) as Answer<unknown>;
        expect(removed.success, removed.message).toBe(true);
      } finally {
        await page.context().close();
      }
    }
    await theme?.tearDown(browser);
  });

  test("drafts preview, a publish serves published items only, and a rollback restores the first release's URLs and HTML", async ({
    page,
  }) => {
    const write = async <T>(name: string, data: unknown) => {
      const answer = (await serverFn(
        page,
        COLLECTIONS,
        name,
        data,
      )) as Answer<T>;
      expect(answer.success, `${name}: ${JSON.stringify(answer)}`).toBe(true);
      return answer.data!;
    };
    const create = (slug: string, title: string, publish: boolean) =>
      write<Written>("createCollectionItem", {
        collection: "cases",
        slug,
        data: { title, year: 2024 },
        publish,
      });
    const save = (
      item: Written,
      slug: string,
      title: string,
      publish: boolean,
    ) =>
      write<Written>("saveCollectionItem", {
        id: item.id,
        slug,
        data: { title, year: 2024 },
        publish,
        expectedDraftVersion: item.version,
      });
    /**
     * What the Live Preview answers for a path, read from inside its frame.
     * A content sync reloads the frame, which ends a read in flight: that
     * read is made again in the frame that replaced it.
     */
    const previewed = async (path: string) => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await (
            await liveFrame(page)
          ).evaluate(async (path) => {
            const response = await fetch(path, { cache: "no-store" });
            return { status: response.status, body: await response.text() };
          }, path);
        } catch (error) {
          if (
            attempt >= 20 ||
            !/Execution context was destroyed|Frame was detached|Failed to fetch/.test(
              String(error),
            )
          ) {
            throw error;
          }
          await page.waitForTimeout(1_000);
        }
      }
    };
    /** Every URL the site could have, with what the public site answers. */
    const site = async () => {
      const publicSite = storefrontFetcher(origin);
      const list = await publicSite("/works/");
      expect(list.status).toBe(200);
      const pages: Record<string, { status: number; body: string | null }> = {};
      for (const slug of SLUGS) {
        const answer = await publicSite(workPath(slug));
        pages[slug] = {
          status: answer.status,
          body: answer.status === 200 ? answer.body : null,
        };
      }
      return { urls: listed(list.body), list: list.body, pages };
    };
    /**
     * Publishes; a publish that does not finish is reported with what its
     * build recorded, which the editor's status alone does not say.
     */
    const publishRelease = async () => {
      try {
        return await publishShowingRelease(page);
      } catch (error) {
        const [build] = queryLifecycleD1(
          STATE_DIR!,
          "SELECT * FROM storefront_theme_builds WHERE theme_id = ?1 ORDER BY created_at DESC LIMIT 1",
          scope!.themeId,
        ) as Array<Record<string, unknown>>;
        const recorded = Object.fromEntries(
          Object.entries(build ?? {}).map(([key, value]) => [
            key,
            typeof value === "string" ? value.slice(0, 600) : value,
          ]),
        );
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\nlatest build: ${JSON.stringify(recorded)}`,
        );
      }
    };
    const activate = async (releaseId: string, expected: string) => {
      const answer = (await serverFn(
        page,
        RELEASES,
        "activateStorefrontRelease",
        {
          storefrontId: scope!.storefrontId,
          releaseId,
          expectedActiveReleaseId: expected,
        },
      )) as Answer<unknown>;
      expect(answer.success, answer.message).toBe(true);
      await theme!.harness.serveActiveRelease(HOME, releaseId, origin);
    };

    // Step 3's data, through the admin's own writes: two published items,
    // one of them edited since, and one that was never published.
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    let a = await create("a", TITLE_A, true);
    const two = await create(CHINESE, TITLE_TWO, true);
    await create("draft-c", TITLE_DRAFT, false);
    a = await save(a, "a", TITLE_A_EDITED, false);

    // Step 4: the Live Preview reads drafts.
    await openEditorAt(page, theme!.editorPath("/"));
    await expect((await liveFrame(page)).getByText(HOME).first()).toBeVisible({
      timeout: 180_000,
    });
    const draftPage = await previewed("/works/draft-c");
    expect(draftPage.status, draftPage.body.slice(0, 400)).toBe(200);
    expect(draftPage.body).toContain(TITLE_DRAFT);
    expect((await previewed(encodeURI(`/works/${CHINESE}`))).body).toContain(
      TITLE_TWO,
    );
    expect((await previewed("/works/a")).body).toContain(TITLE_A_EDITED);
    // A title changed in the admin shows in the preview the editor has open
    // once its content is synchronised again (opening the editor does).
    a = await save(a, "a", TITLE_A_PREVIEWED, false);
    await openEditorAt(page, theme!.editorPath("/"));
    await expect
      .poll(async () => (await previewed("/works/a")).body, {
        timeout: 180_000,
        intervals: [2_000],
      })
      .toContain(TITLE_A_PREVIEWED);

    // Design §6 (PR 3): on the home page the Content tab says the tagline
    // comes from the Theme's JSON file, with a way to Code and no input.
    const contentTab = () =>
      page
        .locator("[data-editor-inspector-panel]")
        .getByRole("button", { name: "Content", exact: true })
        .click();
    await expect((await liveFrame(page)).locator("[data-tagline]")).toHaveText(
      TAGLINE,
      { timeout: 180_000 },
    );
    await contentTab();
    const jsonHint = page.locator(`[data-collection-json-hint="${SITE_JSON}"]`);
    await expect(jsonHint).toContainText(`這段內容來自 JSON 檔 ${SITE_JSON}`, {
      timeout: 120_000,
    });
    await expect(
      jsonHint.getByRole("button", { name: "在 Code 開啟" }),
    ).toBeVisible();
    await expect(
      page.locator('[data-collection-entry-panel="/"]').getByRole("textbox"),
    ).toHaveCount(0);

    // Step 7 (PR 3, design §1 B1): Design on the entry's own page edits the
    // entry. The address `/works/a` is the page `/works/[slug]`, which has
    // no Document: the save is the item's new draft revision, and neither
    // the home page's Document nor the other entry moves.
    const templateRows = () =>
      (
        queryLifecycleD1(
          STATE_DIR!,
          "SELECT COUNT(*) AS n FROM storefront_theme_templates WHERE theme_id = ?1",
          scope!.themeId,
        ) as Array<{ n: number }>
      )[0]!.n;
    const homeBefore = theme!.draft("/");
    const homeRowBefore = theme!.templateRow("/");
    const templatesBefore = templateRows();
    const twoBefore = await write<ItemRead>("getCollectionItem", {
      id: two.id,
    });
    /** The case title the frame shows now, across the reloads of a sync. */
    const shownCase = async () => {
      try {
        return await (
          await liveFrame(page)
        )
          .locator("h1[data-case]")
          .textContent({ timeout: 5_000 });
      } catch {
        return null;
      }
    };
    await openEditorAt(
      page,
      `${theme!.editorPath("/")}&routePath=${encodeURIComponent("/works/a")}`,
    );
    await expect
      .poll(shownCase, { timeout: 180_000, intervals: [2_000] })
      .toBe(TITLE_A_PREVIEWED);
    await expect(page.locator("[data-editor-page-not-found]")).toHaveCount(0);
    await contentTab();
    const entryPanel = page.locator('[data-collection-entry-panel="/works/a"]');
    await expect(
      entryPanel.locator('[data-collection-entry-label="cases"]'),
    ).toHaveText("案例：a（集合資料，會影響所有顯示這筆資料的頁面）", {
      timeout: 120_000,
    });
    const titleField = entryPanel.getByRole("textbox", {
      name: "標題",
      exact: true,
    });
    await expect(titleField).toHaveValue(TITLE_A_PREVIEWED);
    await titleField.fill(TITLE_A_DESIGN);
    await entryPanel.locator("[data-collection-entry-save]").click();
    // The Live Preview, still on the entry's page, shows the saved draft.
    await expect
      .poll(shownCase, { timeout: 180_000, intervals: [2_000] })
      .toBe(TITLE_A_DESIGN);
    const aDesigned = await write<ItemRead>("getCollectionItem", { id: a.id });
    expect(aDesigned.item.version).toBe(a.version + 1);
    expect(aDesigned.item.slug).toBe("a");
    expect(aDesigned.item.data).toEqual({ title: TITLE_A_DESIGN, year: 2024 });
    a = { id: a.id, version: aDesigned.item.version };
    expect(
      (await write<ItemRead>("getCollectionItem", { id: two.id })).item,
    ).toEqual(twoBefore.item);
    expect((await previewed(encodeURI(`/works/${CHINESE}`))).body).toContain(
      TITLE_TWO,
    );
    expect(theme!.draft("/")).toEqual(homeBefore);
    expect(theme!.templateRow("/")).toEqual(homeRowBefore);
    expect(templateRows()).toBe(templatesBefore);
    await openEditorAt(page, theme!.editorPath("/"));

    // Step 6: release A serves the published items only.
    const first = await publishRelease();
    const sealed = await first.fetch(workPath("a"));
    expect(sealed.status).toBe(200);
    expect(sealed.body).toContain(TITLE_A);
    await first.close();
    const releaseA = await latestRelease(page, scope!);
    await theme!.harness.serveActiveRelease(HOME, releaseA, origin);
    const siteA = await site();
    expect(siteA.urls).toEqual(["a", CHINESE]);
    expect(siteA.pages.a).toEqual({ status: 200, body: sealed.body });
    expect(siteA.pages.a!.body).not.toContain(TITLE_A_EDITED);
    expect(siteA.pages.a!.body).not.toContain(TITLE_A_PREVIEWED);
    expect(siteA.pages.a!.body).not.toContain(TITLE_A_DESIGN);
    expect(siteA.pages[CHINESE]!.status).toBe(200);
    expect(siteA.pages[CHINESE]!.body).toContain(TITLE_TWO);
    expect(siteA.pages["draft-c"]).toEqual({ status: 404, body: null });
    expect(siteA.pages["added-d"]).toEqual({ status: 404, body: null });
    expect(siteA.list).not.toContain(TITLE_DRAFT);

    // Step 8: one item added, one taken down, one edit published; the
    // publish has to build again and succeeds.
    await create("added-d", TITLE_ADDED, true);
    await write("unpublishCollectionItem", {
      id: two.id,
      expectedDraftVersion: two.version,
    });
    await save(a, "a", TITLE_A_PREVIEWED, true);
    // The editor offers Publish for a change to the page, the layout or the
    // source, as it does for Pages marked in the admin; item marks alone do
    // not light it. The home page's draft changes too, as an author's edit
    // would leave it.
    await theme!.seedDraft("/", {
      version: 1,
      sections: [d3Row("intro", { title: `${HOME} second` })],
    });
    await openEditorAt(page, theme!.editorPath("/"));
    await (await publishRelease()).close();
    const releaseB = await latestRelease(page, scope!);
    expect(releaseB).not.toBe(releaseA);
    await theme!.harness.serveActiveRelease(HOME, releaseB, origin);
    const siteB = await site();
    expect(siteB.urls).toEqual(["a", "added-d"]);
    expect(siteB.pages.a!.body).toContain(TITLE_A_PREVIEWED);
    expect(siteB.pages["added-d"]!.body).toContain(TITLE_ADDED);
    expect(siteB.pages[CHINESE]).toEqual({ status: 404, body: null });
    expect(siteB.pages["draft-c"]).toEqual({ status: 404, body: null });

    // Step 9: rolled back, the site has release A's URLs and HTML again;
    // activated again, release B's.
    await activate(releaseA, releaseB);
    expect(await site()).toEqual(siteA);
    await activate(releaseB, releaseA);
    expect(await site()).toEqual(siteB);
  });

  test("pure static output serves published collection entries from the static manifest and 404s drafts", async ({
    page,
    browser,
  }) => {
    const staticScope: ThemeScope = {
      ...themeScopeFromEditorPath(EDITOR_PATH!),
      themeId: randomUUID(),
    };
    const staticTheme = astroCaseTheme({
      name: "astro-collections-static",
      editorPath: EDITOR_PATH!,
      stateDir: STATE_DIR!,
      scope: staticScope,
    });
    const staticHome = "static-home-" + randomUUID();
    const staticFiles = files.map((file) =>
      file.path === "astro.config.mjs"
        ? {
            ...file,
            content: file.content.replace('output: "server"', 'output: "static"'),
          }
        : file,
    );
    await staticTheme.setUp(browser, staticFiles, {
      "/": { version: 1, sections: [d3Row("intro", { title: staticHome })] },
    });
    expect(
      await staticTheme.harness.writeD1(
        "UPDATE storefronts SET active_theme_id = ?1 WHERE id = ?2",
        staticScope.themeId,
        staticScope.storefrontId,
      ),
    ).toBe(1);
    const staticSlug = "static-" + randomUUID().slice(0, 8);
    const staticTitle = "static-case-" + randomUUID();
    const staticDraftSlug = "static-draft-" + randomUUID().slice(0, 8);
    const staticDraftTitle = "static-draft-title-" + randomUUID();
    const write = async <T,>(fn: string, data: Record<string, unknown>) => {
      const answer = (await serverFn(page, COLLECTIONS, fn, {
        storefrontId: staticScope.storefrontId,
        ...data,
      })) as Answer<T>;
      expect(answer.success, `${fn}: ${answer.message}`).toBe(true);
      return answer.data!;
    };
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    await write<Written>("createCollectionItem", {
      collectionKey: "cases",
      slug: staticSlug,
      fields: { title: staticTitle, year: 2026 },
      publish: true,
    });
    await write<Written>("createCollectionItem", {
      collectionKey: "cases",
      slug: staticDraftSlug,
      fields: { title: staticDraftTitle, year: 2026 },
      publish: false,
    });

    await openEditorAt(page, staticTheme.editorPath("/"));
    await expect(
      (await liveFrame(page)).getByText(staticHome).first(),
    ).toBeVisible({ timeout: 180_000 });

    const published = await publishShowingRelease(page);
    const previewEntry = await published.fetch(workPath(staticSlug));
    expect(previewEntry.status).toBe(200);
    expect(previewEntry.body).toContain(staticTitle);
    const previewDraft = await published.fetch(workPath(staticDraftSlug));
    expect(previewDraft.status).toBe(404);
    await published.close();

    const releaseId = await latestRelease(page, staticScope);
    const [build] = queryLifecycleD1(
      STATE_DIR!,
      "SELECT manifest_json AS manifestJson FROM storefront_theme_builds WHERE theme_id = ?1 AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1",
      staticScope.themeId,
    ) as Array<{ manifestJson: string | null }>;
    const manifest = JSON.parse(build?.manifestJson ?? "{}") as {
      runtime?: { kind?: string; staticPages?: Array<{ path: string }> };
    };
    expect(manifest.runtime?.kind).toBe("static");
    expect(
      manifest.runtime?.staticPages?.map((p) => p.path) ?? [],
    ).toContain(`/works/${staticSlug}`);
    expect(
      manifest.runtime?.staticPages?.map((p) => p.path) ?? [],
    ).not.toContain(`/works/${staticDraftSlug}`);

    await staticTheme.harness.serveActiveRelease(staticHome, releaseId, origin);
    const publicSite = storefrontFetcher(origin);
    const publicEntry = await publicSite(workPath(staticSlug));
    expect(publicEntry.status).toBe(200);
    expect(publicEntry.body).toBe(previewEntry.body);
    const publicDraft = await publicSite(workPath(staticDraftSlug));
    expect(publicDraft.status).toBe(404);
  });
});
