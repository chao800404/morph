import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import {
  acceptedBasisOps,
  astroCaseTheme,
  basisAckedAt,
  liveFrame,
  openEditorAt,
  recordEditor,
  storedThemeFile,
  writeAfter,
  type D3Document,
  type D3Section,
  type EditorRecord,
} from "./helpers/astro-d3";
import { execLocalD1 } from "./helpers/editor-writes-paused";
import {
  DOMAINS,
  latestRelease,
  publishShowingRelease,
  serverFn,
  signedInPage,
  storefrontFetcher,
} from "./native-acceptance";
import {
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";
import { astroConfig } from "../src/lib/storefront/theme-framework/astro-native-prerender.fixtures";
import {
  D3_DEFAULT_TITLE,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
  d3Row,
} from "../src/lib/test-utils/astro-d3-cases";

/**
 * Astro M2 D3 Hide (category D2 design §2.5-2.6, Codex review findings 8
 * and 9) on the real container Live Preview and a real publish: a hidden
 * section is gone from the preview and from the public page, with no
 * author guard and no crash, and comes back when shown again.
 *
 * - Hide from the Sections panel's eye: the Document stores the section
 *   hidden, the Live Preview shows neither its markup nor the component's
 *   default text, and a publish leaves it off the public page; Show again
 *   brings it back in the preview and, published, on the public page.
 * - On a page whose source reads the section before its mount, that
 *   section's eye stays off and says why; the page's other eye works.
 * - A source save that would leave a hidden section unguardable is refused
 *   with the code and remedy Core names, and nothing is saved.
 *
 * Container transport only, with Astro on (`MORPH_ASTRO_THEMES=1`, which
 * also lets the server build Astro) and the `.astro` parser behind Core's
 * `ASTRO_PARSER` (`MORPH_E2E_ASTRO_PARSER=1`). Every gate is a file gate:
 * where one does not hold the whole file skips, and its container
 * acceptance (scripts/container-acceptance-targets/astro-hide.mjs) then
 * fails for the missing cases rather than passing.
 */
const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this reads the run's own D1 and R2.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The Astro dev server and build run in the Sandbox container; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  process.env.MORPH_ASTRO_THEMES !== "1",
  "Astro is previewed and built only where the server sets MORPH_ASTRO_THEMES=1.",
);
test.skip(
  process.env.MORPH_E2E_ASTRO_PARSER !== "1",
  "Core's binding view and Hide plan need the .astro parser behind ASTRO_PARSER; run with MORPH_E2E_ASTRO_PARSER=1.",
);

const HOST = "astro-d3-hide.localhost";
const HOME_PATH = "src/pages/index.astro";
const EARLY_PATH = "src/pages/early.astro";

/** A page of two Hero sections, each mounted once from the page object. */
const twoSectionPage = (
  routePath: string,
  options: { earlyRead?: boolean } = {},
) => `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const content = await morph.pages.get("${routePath}");
${options.earlyRead ? "const { title: earlyTitle } = content.team;\n" : ""}---
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>D3 Hide</title>
  </head>
  <body>
    <main>
${options.earlyRead ? '      <p data-d3-early>{earlyTitle}</p>\n' : ""}      <div data-d3-case="intro"><Hero {...content.intro} /></div>
      <div data-d3-case="team"><Hero {...content.team} /></div>
    </main>
  </body>
</html>
`;

const HOME_PAGE = twoSectionPage("/");
const EARLY_PAGE = twoSectionPage("/early", { earlyRead: true });
/** The home page reading `team` before its mount: Hide could not guard it. */
const HOME_UNGUARDING = twoSectionPage("/", { earlyRead: true });

/** A copy of `document` with one section's stored visibility changed. */
const withEnabled = (
  document: D3Document,
  sectionId: string,
  enabled: boolean,
): D3Document => {
  const copy = structuredClone(document);
  const section = copy.sections.find((candidate) => candidate.id === sectionId);
  expect(section, `${sectionId} is stored`).toBeTruthy();
  section!.enabled = enabled;
  return copy;
};

/** The Sections panel's rows of an Astro page. */
const pageSections = (page: Page) =>
  page.getByRole("list", { name: "Page sections" });
const eye = (page: Page, action: "Hide" | "Show", label: string) =>
  pageSections(page).getByRole("button", {
    name: `${action} section ${label}`,
    exact: true,
  });

/** The markup of one case on a page, up to its wrapper's end. */
const caseMarkup = (body: string, caseId: string) => {
  const at = body.indexOf(`data-d3-case="${caseId}"`);
  expect(at, `the page has the ${caseId} wrapper`).toBeGreaterThanOrEqual(0);
  return body.slice(at, body.indexOf("</div>", at));
};

test.describe("Astro D3 Hide: a hidden section is gone from preview and publish, and comes back", () => {
  test.describe.configure({ mode: "serial" });
  // Each publish builds the Astro site in the container.
  test.setTimeout(30 * 60_000);
  test.use({ actionTimeout: 60_000 });

  const scope: ThemeScope | null = EDITOR_PATH
    ? { ...themeScopeFromEditorPath(EDITOR_PATH), themeId: randomUUID() }
    : null;
  const theme =
    EDITOR_PATH && STATE_DIR && scope
      ? astroCaseTheme({
          name: "astro-d3-hide",
          editorPath: EDITOR_PATH,
          stateDir: STATE_DIR,
          scope,
        })
      : null;
  const tag = randomUUID();
  const INTRO = `d3-hide-intro-${tag}`;
  const TEAM = `d3-hide-team-${tag}`;
  /** A stored row with the name the Sections panel labels its eye with. */
  const named = (row: D3Section, name: string): D3Section =>
    Object.assign(row, { name });
  const home: D3Document = {
    version: 1,
    sections: [
      named(d3Row("intro", { title: INTRO, desc: INTRO }), "Intro"),
      named(d3Row("team", { title: TEAM, desc: TEAM }), "Team"),
    ],
  };
  const early: D3Document = {
    version: 1,
    sections: [
      named(d3Row("intro", { title: `${INTRO}-early` }), "Intro"),
      named(d3Row("team", { title: `${TEAM}-early` }), "Team"),
    ],
  };
  let origin = "";
  let domainId: string | null = null;

  const publicPage = async (path: string) => {
    const read = await storefrontFetcher(origin)(path);
    expect(read.status, read.body.slice(0, 500)).toBe(200);
    return read.body;
  };

  /** The home page in the editor, its preview up and both sections drawn. */
  const openHome = async (page: Page) => {
    await openEditorAt(page, theme!.editorPath("/"));
    await expect(
      (await liveFrame(page)).locator('[data-d3-case="intro"] h1'),
    ).toHaveText(INTRO, { timeout: 180_000 });
    await expect(page.getByTestId("preview-document-navigation")).toHaveCount(
      0,
      { timeout: 120_000 },
    );
  };

  /**
   * Presses `team`'s eye once the page acknowledged its visibility basis on
   * the current draft: exactly one section write, carrying Core's identity
   * and digest, and the reloaded page's own ack after it.
   */
  const pressTeamEye = async (
    page: Page,
    record: EditorRecord,
    action: "Hide" | "Show",
  ) => {
    await basisAckedAt(record, "team", theme!.draft("/").generation);
    const button = eye(page, action, "Team");
    await expect(button).toBeEnabled({ timeout: 120_000 });
    return writeAfter(page, record, () => button.click());
  };

  /** The live preview once `team` is gone: no markup, no default text. */
  const expectTeamGoneFromPreview = async (page: Page) => {
    await expect
      .poll(
        async () => {
          const frame = await liveFrame(page);
          const main = await frame
            .locator("main")
            .innerHTML({ timeout: 5_000 })
            .catch(() => null);
          if (main === null) return "unread";
          const team = caseMarkup(main, "team");
          return team.includes("data-d3-hero") ||
            main.includes(TEAM) ||
            main.includes(D3_DEFAULT_TITLE)
            ? "shown"
            : main.includes(INTRO)
              ? "gone"
              : "no intro";
        },
        { timeout: 120_000, message: "the preview no longer shows team" },
      )
      .toBe("gone");
  };

  test.beforeAll(async ({ browser }) => {
    await theme!.setUp(
      browser,
      [
        { path: "astro.config.mjs", content: astroConfig() },
        { path: D3_HERO_PATH, content: D3_HERO },
        { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
        { path: HOME_PATH, content: HOME_PAGE },
        { path: EARLY_PATH, content: EARLY_PAGE },
      ],
      { "/": home, "/early": early },
    );
    const page = await signedInPage(browser);
    try {
      await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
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

  test("Hide from the eye: gone from the Live Preview and, published, from the public page; Show again brings it back in both", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openHome(page);
    await expect(
      (await liveFrame(page)).locator('[data-d3-case="team"] h1'),
    ).toHaveText(TEAM, { timeout: 120_000 });

    // 1. Hide: one write, the whole Document one generation on with only
    //    team's visibility changed.
    const before = theme!.draft("/");
    await pressTeamEye(page, record, "Hide");
    await expect
      .poll(() => theme!.draft("/"), { timeout: 60_000 })
      .toEqual({
        generation: before.generation + 1,
        document: withEnabled(home, "team", false),
      });
    await expectTeamGoneFromPreview(page);
    await expect(eye(page, "Show", "Team")).toBeVisible({ timeout: 60_000 });

    // 2. Published: the public page has intro and nothing of team.
    const hiddenShown = await publishShowingRelease(page);
    await hiddenShown.close();
    const hiddenRelease = await latestRelease(page, scope!);
    const hiddenPublished = await theme!.harness.serveActiveRelease(
      INTRO,
      hiddenRelease,
      origin,
    );
    expect(hiddenPublished.releaseId).toBe(hiddenRelease);
    const hiddenBody = await publicPage("/");
    expect(hiddenBody).toContain(INTRO);
    expect(hiddenBody).not.toContain(TEAM);
    expect(hiddenBody).not.toContain(D3_DEFAULT_TITLE);
    expect(caseMarkup(hiddenBody, "team")).not.toContain("data-d3-hero");

    // 3. Show again, from the editor opened anew after the publish (as an
    //    author comes back to it; the publish moves the draft's generation,
    //    which the page on screen was not reloaded for): one write, the
    //    stored Document as it started.
    await openHome(page);
    await expectTeamGoneFromPreview(page);
    const hidden = theme!.draft("/");
    await pressTeamEye(page, record, "Show");
    await expect
      .poll(() => theme!.draft("/"), { timeout: 60_000 })
      .toEqual({ generation: hidden.generation + 1, document: home });
    await expect
      .poll(
        async () =>
          (await liveFrame(page))
            .locator('[data-d3-case="team"] h1')
            .textContent({ timeout: 5_000 })
            .catch(() => null),
        { timeout: 120_000, message: "the preview shows team again" },
      )
      .toBe(TEAM);

    // 4. Published again: team is back on the public page.
    const shownAgain = await publishShowingRelease(page);
    await shownAgain.close();
    const shownRelease = await latestRelease(page, scope!);
    expect(shownRelease).not.toBe(hiddenRelease);
    const shownPublished = await theme!.harness.serveActiveRelease(
      TEAM,
      shownRelease,
      origin,
    );
    expect(shownPublished.releaseId).toBe(shownRelease);
    const shownBody = await publicPage("/");
    expect(shownBody).toContain(INTRO);
    expect(caseMarkup(shownBody, "team")).toContain(TEAM);
    expect(acceptedBasisOps(record.lines).length).toBeGreaterThan(0);
  });

  test("on a page that reads a section before its mount, that section's eye stays off and says why; the other eye works", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openEditorAt(page, theme!.editorPath("/early"));
    await expect(
      (await liveFrame(page)).locator('[data-d3-case="team"] h1'),
    ).toHaveText(`${TEAM}-early`, { timeout: 180_000 });

    const teamEye = eye(page, "Hide", "Team");
    await expect(teamEye).toBeDisabled({ timeout: 120_000 });
    await expect(
      pageSections(page).getByText(
        /^This section can't be hidden on this page: .+ Nothing was changed\.$/,
      ),
    ).toBeVisible({ timeout: 120_000 });
    await expect(eye(page, "Hide", "Intro")).toBeEnabled({ timeout: 120_000 });
    const draftBefore = theme!.draft("/early");
    await teamEye.click({ force: true });
    await page.waitForTimeout(2_000);
    expect(record.writes).toEqual([]);
    expect(theme!.draft("/early")).toEqual(draftBefore);

    // The page's other section still hides, on the same page.
    await basisAckedAt(record, "intro", draftBefore.generation);
    await writeAfter(page, record, () =>
      eye(page, "Hide", "Intro").click(),
    );
    await expect
      .poll(() => theme!.draft("/early").document, { timeout: 60_000 })
      .toEqual(withEnabled(early, "intro", false));
    await expect
      .poll(
        async () =>
          (await liveFrame(page))
            .locator('[data-d3-case="intro"] [data-d3-hero]')
            .count(),
        { timeout: 120_000, message: "the preview no longer shows intro" },
      )
      .toBe(0);
    await expect(
      (await liveFrame(page)).locator('[data-d3-case="team"] h1'),
    ).toHaveText(`${TEAM}-early`);
  });

  test("a source save that would leave a hidden section unguardable is refused with Core's remedy, and nothing is saved", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openHome(page);
    await pressTeamEye(page, record, "Hide");
    await expect
      .poll(() => theme!.draft("/").document, { timeout: 60_000 })
      .toEqual(withEnabled(home, "team", false));
    await expectTeamGoneFromPreview(page);

    const before = storedThemeFile(STATE_DIR!, scope!, HOME_PATH);
    expect(before.content).toBe(HOME_PAGE);
    const refused = (await writeThemeFiles(page, scope!, [
      { path: HOME_PATH, content: HOME_UNGUARDING },
    ])) as { success: boolean; error?: string; message?: string };
    expect(refused.success, JSON.stringify(refused)).toBe(false);
    expect(refused.error).toBe("THEME_HIDDEN_SECTION_UNGUARDED");
    expect(refused.message).toMatch(
      /^The section "team" of .* is hidden, .*Show it again first, or keep the mount guardable\. Nothing was saved\.$/,
    );
    expect(storedThemeFile(STATE_DIR!, scope!, HOME_PATH)).toEqual(before);
    // The preview still shows the page without team.
    await expectTeamGoneFromPreview(page);
  });
});
