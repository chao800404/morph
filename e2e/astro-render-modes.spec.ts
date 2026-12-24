import { openPagesPanel } from "./helpers/panel-rail";
import { randomUUID } from "node:crypto";

import { expect, test, type Browser, type Page } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import {
  astroContent,
  astroCaseTheme,
  astroField,
  ensureSelection,
  frameShowing,
  liveFrame,
  openEditorAt,
  recordEditor,
  selectCase,
  withProps,
  writeField,
  type D3Document,
} from "./helpers/astro-d3";
import { execLocalD1 } from "./helpers/editor-writes-paused";
import { reactIslandHydrated } from "./helpers/react-island";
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
import { D3_DEFAULT_TITLE, D3_HERO_PATH, d3Row } from "../src/lib/test-utils/astro-d3-cases";
import {
  MODES_CLOCK_PATH,
  MODES_COUNTER_LABEL,
  MODES_FALLBACK_MARKER,
  MODES_ISLAND_MARKER,
  MODES_LINK_PROBE,
  MODES_LINK_SLUG,
  MODES_PAGES,
  astroModesFiles,
} from "../src/lib/test-utils/astro-modes-cases";

/**
 * Astro render modes and the Server Island case (category D2 design §4-§6;
 * Codex review finding 12; owner's delivery additions of 2026-12-10): one
 * real Astro Theme (`astro-modes-cases.ts`) with a pure static page, an
 * on-demand SSR page, a dynamic `[slug]` page, a React Client Island and a
 * Server Island, through Live Preview, Design, publish and rollback.
 *
 * 1. Live Preview runs the static page, the SSR page at its link's address
 *    with its query, the Client Island hydrated and answering a click, the
 *    Server Island's content replacing its fallback.
 * 2. Design edits the heading of the static, SSR and Client Island pages;
 *    each shows in the Live Preview.
 * 3. The Server Island page: the heading beside the island edits and shows,
 *    the island arrives again after the reload; a click on the island says
 *    it is edited in Code and writes nothing.
 * 4. Publish A (from the static page) and B (from the Server Island page):
 *    the public site serves each kind: the static page built once, the SSR
 *    page answering each request, the dynamic path, both islands working in
 *    a browser.
 * 5. Rollback to A: A's headings, and every kind still served.
 * 6. Last: Live Preview renders the dynamic path at its link's address; the
 *    route pattern is listed as a pattern, says why it does not open on its
 *    own, and opens its source in Code.
 *
 * Container transport only, with Astro on (`MORPH_ASTRO_THEMES=1`) and the
 * `.astro` parser behind Core's `ASTRO_PARSER` (`MORPH_E2E_ASTRO_PARSER=1`).
 * Missing Astro flags fail container setup.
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
// A selected container run must exercise Astro. A misconfigured runner
// fails before setup instead of reporting a skipped acceptance suite.
test.beforeAll(() => {
  expect(process.env.MORPH_ASTRO_THEMES, "Enable Astro themes").toBe("1");
  expect(process.env.MORPH_E2E_ASTRO_PARSER, "Bind the Astro parser").toBe("1");
});

const HOST = "astro-modes.localhost";

/** Said for a click on the Server Island (astro-design-selection.ts). */
const SERVER_ISLAND_HINT =
  "This is a Server Island (server:defer): Astro renders it on its own request after the page, so it can't be edited in Design. Edit it in Code mode.";
/** Said by the dynamic route's row in the page list (editor-sections-panel.tsx). */
const ROUTE_PATTERN_NOT_OPENABLE =
  "/blog/[slug] needs a concrete address to preview. Open its source instead.";

/** Turns the pointer tool off, so a click in the frame is the page's own. */
async function ensureInteract(page: Page) {
  const off = page.getByRole("button", { name: "Disable section selection" });
  if (await off.isVisible().catch(() => false)) {
    await off.click();
    await expect(
      page.getByRole("button", { name: "Enable section selection" }),
    ).toBeVisible();
  }
}

/** The heading the page's hero renders in a public body, or null. */
const heroOf = (body: string) => {
  const at = body.indexOf('data-d3-case="hero"');
  if (at < 0) return null;
  return /<h1[^>]*>([^<]*)<\/h1>/.exec(body.slice(at))?.[1] ?? null;
};
const attribute = (body: string, name: string) =>
  new RegExp(`${name}="([^"]*)"`).exec(body)?.[1] ?? null;

test.describe("Astro render modes: static, SSR, dynamic, Client Island and Server Island through preview, Design, publish and rollback", () => {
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
          name: "astro-modes",
          editorPath: EDITOR_PATH,
          stateDir: STATE_DIR,
          scope,
        })
      : null;
  const tag = randomUUID();
  const editedOffer = "Offer-" + tag;
  const seeded = (routePath: string): D3Document => ({
    version: 1,
    sections: [
      d3Row("hero", {
        title: `modes-${routePath}-seeded-${tag}`,
        desc: `modes-${routePath}-desc-${tag}`,
      }),
    ],
  });
  const DRAFTS: Record<string, D3Document> = {
    "/": seeded("/"),
    "/ssr": seeded("/ssr"),
    "/island": seeded("/island"),
    "/server-island": {
      version: 1,
      sections: [
        ...seeded("/server-island").sections,
        d3Row("offer", { title: "Page offer", desc: "Deferred" }),
        d3Row("other", { title: "Separate offer", desc: "Other" }),
        d3Row("pending", { title: "Loading the offer", desc: "Pending" }),
      ],
    },
  };
  const EDITED = {
    "/": `modes-static-A-${tag}`,
    "/ssr": `modes-ssr-edit-${tag}`,
    "/island": `modes-island-edit-${tag}`,
    "/server-island": `modes-server-island-B-${tag}`,
  } as const;
  let origin = "";
  let domainId: string | null = null;
  let releaseA = "";
  let releaseB = "";

  const publicPage = async (path: string) => {
    const read = await storefrontFetcher(origin)(path);
    expect(read.status, `${path}: ${read.body.slice(0, 500)}`).toBe(200);
    return read.body;
  };

  /** Opens `routePath` in the editor and waits for its heading. */
  const openAt = async (page: Page, routePath: string, heading: string) => {
    await openEditorAt(page, theme!.editorPath(routePath));
    await expect(
      (await liveFrame(page)).locator('[data-d3-case="hero"] h1'),
    ).toHaveText(heading, { timeout: 180_000 });
    await expect(page.getByTestId("preview-document-navigation")).toHaveCount(
      0,
      { timeout: 120_000 },
    );
  };

  /**
   * Opens, in the Live Preview frame, the address the static page's link
   * `link` names (the link's own `href`, read from the frame), and waits for
   * `selector` to show `text`. A failed wait says what the frame showed: its
   * address and text. Mac run d2-modes-2cc1bbe: a click on the link did not
   * reach the page within two minutes, where d2-modes-a4fee87's had.
   */
  const followLinkInFrame = async (
    page: Page,
    link: string,
    selector: string,
    text: string,
  ) => {
    const frame = await liveFrame(page);
    const href = await frame
      .locator(`a[data-modes-link="${link}"]`)
      .getAttribute("href");
    expect(href, `the static page links to the ${link} page`).not.toBeNull();
    await frame.goto(new URL(href!, frame.url()).href, {
      waitUntil: "domcontentloaded",
    });
    let shown = "";
    await expect
      .poll(
        async () => {
          const current = await liveFrame(page);
          const value = await current
            .locator(selector)
            .textContent({ timeout: 5_000 })
            .catch(() => null);
          const body = await current
            .locator("body")
            .innerText({ timeout: 5_000 })
            .catch(() => "(no body)");
          shown = `${current.url()} :: ${body.slice(0, 600)}`;
          return value;
        },
        { timeout: 120_000, message: `the ${link} page shows ${text}` },
      )
      .toBe(text)
      .catch((error: unknown) => {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\nthe frame showed: ${shown}`,
        );
      });
  };

  /** The Server Island's content arrived in the frame, its fallback gone. */
  const expectServerIslandInFrame = async (page: Page) => {
    await expect
      .poll(
        async () => {
          const frame = await liveFrame(page);
          const island = await frame
            .locator('[data-d3-case="clock"]')
            .innerHTML({ timeout: 5_000 })
            .catch(() => null);
          if (island === null) return "unread";
          if (island.includes(MODES_FALLBACK_MARKER)) return "fallback";
          return island.includes("data-server-island") &&
            island.includes(MODES_ISLAND_MARKER)
            ? "arrived"
            : "empty";
        },
        { timeout: 120_000, message: "the Server Island replaces its fallback" },
      )
      .toBe("arrived");
  };

  /**
   * Every kind on the public site, in a browser where a kind needs one
   * (hydration, the Server Island's own request).
   */
  const expectPublicKinds = async (
    browser: Browser,
    headings: { "/": string; "/server-island": string },
  ) => {
    // Pure static: built once, the same bytes on every request.
    const staticFirst = await publicPage("/");
    const staticSecond = await publicPage("/");
    expect(heroOf(staticFirst)).toBe(headings["/"]);
    const builtAt = attribute(staticFirst, "data-rendered-at");
    expect(builtAt, "the static page carries its build time").not.toBeNull();
    expect(attribute(staticSecond, "data-rendered-at")).toBe(builtAt);

    // On-demand SSR: each request rendered with its own query.
    const probe = `probe-${randomUUID()}`;
    const ssrFirst = await publicPage(`/ssr?probe=${probe}`);
    const ssrSecond = await publicPage(`/ssr?probe=${probe}`);
    expect(attribute(ssrFirst, "data-modes-probe")).toBe(probe);
    expect(attribute(ssrFirst, "data-request-id")).not.toBeNull();
    expect(attribute(ssrSecond, "data-request-id")).not.toBe(
      attribute(ssrFirst, "data-request-id"),
    );

    // Dynamic path: any slug, from the request.
    const slug = `post-${randomUUID()}`;
    expect(attribute(await publicPage(`/blog/${slug}`), "data-modes-slug")).toBe(
      slug,
    );

    // The Server Island's page is sent with the fallback, not the island.
    const islandBody = await publicPage("/server-island");
    expect(heroOf(islandBody)).toBe(headings["/server-island"]);
    expect(islandBody).toContain(MODES_FALLBACK_MARKER);
    expect(islandBody).not.toContain(MODES_ISLAND_MARKER);
    expect(await publicPage("/island")).toContain("<astro-island");

    const shopper = await browser.newPage();
    try {
      // The Client Island hydrates and answers a click.
      const island = await shopper.goto(`${origin}/island`, {
        waitUntil: "domcontentloaded",
      });
      expect(island?.status(), "/island is served").toBe(200);
      await expect
        .poll(() => reactIslandHydrated(shopper, "[data-modes-counter]"), {
          timeout: 60_000,
        })
        .toBe(true);
      await shopper.locator("[data-modes-counter]").click();
      await expect(shopper.locator("[data-modes-counter]")).toHaveText(
        `${MODES_COUNTER_LABEL} 1`,
      );

      // The Server Island's own request answers and replaces the fallback.
      const islandRequests: number[] = [];
      shopper.on("response", (response) => {
        if (new URL(response.url()).pathname.startsWith("/_server-islands/")) {
          islandRequests.push(response.status());
        }
      });
      const published = headings["/server-island"] === EDITED["/server-island"];
      const offerTitle = published
        ? editedOffer.toUpperCase()
        : D3_DEFAULT_TITLE;
      const otherTitle = published ? "Separate offer" : D3_DEFAULT_TITLE;
      const visitor = "member-" + randomUUID();
      await shopper
        .context()
        .addCookies([{ name: "modes-visitor", value: visitor, url: origin }]);
      // Observe the actual fallback DOM, then let the original requests proceed.
      let resume!: () => void;
      const held = new Promise<void>((resolve) => {
        resume = resolve;
      });
      await shopper.route("**/_server-islands/**", async (route) => {
        await held;
        await route.continue();
      });
      try {
        const deferred = await shopper.goto(`${origin}/server-island`, {
          waitUntil: "commit",
        });
        expect(deferred?.status(), "/server-island is served").toBe(200);
        await expect(
          shopper.locator("[data-server-island-fallback]"),
        ).toContainText(MODES_FALLBACK_MARKER);
        await expect(shopper.locator("[data-offer-fallback] h1")).toHaveText(
          published ? "Loading the offer" : D3_DEFAULT_TITLE,
        );
        await expect(shopper.locator("[data-server-island]")).toHaveCount(0);
      } finally {
        resume();
      }
      await expect(shopper.locator("[data-offer-fallback]")).toHaveCount(0);
      await expect(shopper.locator('[data-d3-case="offer"] h1')).toHaveText(
        offerTitle,
      );
      await expect(shopper.locator('[data-d3-case="other"] h1')).toHaveText(
        otherTitle,
      );
      await expect(shopper.locator("[data-server-island]")).toHaveAttribute(
        "data-visitor",
        visitor,
      );
      expect(islandBody).not.toContain(visitor);
      const anonymous = await browser.newPage({
        storageState: { cookies: [], origins: [] },
      });
      try {
        await anonymous.goto(`${origin}/server-island`);
        await expect(anonymous.locator("[data-server-island]")).toHaveAttribute(
          "data-visitor",
          "anonymous",
        );
        await expect(anonymous.locator('[data-d3-case="offer"] h1')).toHaveText(
          offerTitle,
        );
        expect(await anonymous.content()).not.toContain(visitor);
      } finally {
        await anonymous.context().close();
      }
      await expect(
        shopper.locator('[data-d3-case="clock"] [data-server-island]'),
      ).toContainText(MODES_ISLAND_MARKER, { timeout: 60_000 });
      await expect(
        shopper.locator("[data-server-island-fallback]"),
      ).toHaveCount(0);
      await expect(shopper.locator('[data-d3-case="hero"] h1')).toHaveText(
        headings["/server-island"],
      );
      expect(islandRequests).toContain(200);
    } finally {
      await shopper.close();
    }
  };

  test.beforeAll(async ({ browser }) => {
    const files = astroModesFiles().map((file) => {
      if (file.path === D3_HERO_PATH)
        return {
          ...file,
          content: file.content.replace(
            "<h1>{title}</h1>",
            '<h1>{desc === "Deferred" ? title.toUpperCase() : title}</h1>',
          ),
        };
      if (file.path === MODES_CLOCK_PATH)
        return {
          ...file,
          content: file.content.replace(
            "<p data-server-island ",
            '<p data-server-island data-visitor={Astro.cookies.get("modes-visitor")?.value ?? "anonymous"} ',
          ),
        };
      if (file.path !== MODES_PAGES["/server-island"]) return file;
      return {
        ...file,
        content: file.content.replace(
          "</main>",
          `
        <div data-d3-case="offer"><Hero server:defer {...content.offer}>
          <div slot="fallback" data-offer-fallback><Hero {...content.pending} /></div>
        </Hero></div>
        <div data-d3-case="other"><Hero server:defer {...content.other} /></div>
      </main>`,
        ),
      };
    });
    await theme!.setUp(browser, files, DRAFTS);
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

  test("Live Preview runs static, SSR with its query, a hydrated Client Island and a Server Island replacing its fallback", async ({
    page,
  }) => {
    await openAt(page, "/", DRAFTS["/"]!.sections[0]!.props!.title as string);
    await ensureInteract(page);
    let frame = await liveFrame(page);
    await expect(frame.locator('[data-modes-kind="static"]')).toHaveText(
      "static",
    );

    // The SSR page, at the static page's own link and its query.
    await followLinkInFrame(
      page,
      "ssr",
      '[data-modes-kind="ssr"]',
      MODES_LINK_PROBE,
    );

    // The Client Island hydrates and answers a click.
    await openAt(
      page,
      "/island",
      DRAFTS["/island"]!.sections[0]!.props!.title as string,
    );
    await ensureInteract(page);
    await expect
      .poll(
        async () =>
          reactIslandHydrated(
            await liveFrame(page),
            "[data-modes-counter]",
          ).catch(() => false),
        { timeout: 120_000, message: "the Client Island hydrates" },
      )
      .toBe(true);
    frame = await liveFrame(page);
    await frame.locator("[data-modes-counter]").click();
    await expect(frame.locator("[data-modes-counter]")).toHaveText(
      `${MODES_COUNTER_LABEL} 1`,
    );

    // The Server Island's content replaces its fallback.
    await openAt(
      page,
      "/server-island",
      DRAFTS["/server-island"]!.sections[0]!.props!.title as string,
    );
    await expectServerIslandInFrame(page);
  });

  test("Design edits the heading on the static, SSR and Client Island pages, and each shows in the Live Preview", async ({
    page,
  }) => {
    const record = recordEditor(page);
    for (const routePath of ["/", "/ssr", "/island"] as const) {
      await openAt(
        page,
        routePath,
        DRAFTS[routePath]!.sections[0]!.props!.title as string,
      );
      const content = await selectCase(page, record, "hero", "hero");
      await writeField(page, record, astroField(content, "Title"), EDITED[routePath]);
      await expect
        .poll(() => theme!.draft(routePath).document, { timeout: 60_000 })
        .toEqual(withProps(DRAFTS[routePath]!, "hero", { title: EDITED[routePath] }));
      await frameShowing(page, '[data-d3-case="hero"] h1', EDITED[routePath]);
    }
    // The Client Island still hydrates on the page its heading was edited on.
    await expect
      .poll(
        async () =>
          reactIslandHydrated(
            await liveFrame(page),
            "[data-modes-counter]",
          ).catch(() => false),
        { timeout: 120_000, message: "the Client Island hydrates after the edit" },
      )
      .toBe(true);
  });

  test("Server Island: the heading beside it edits and shows, the island arrives again, and a click on the island says it is edited in Code and writes nothing", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openAt(
      page,
      "/server-island",
      DRAFTS["/server-island"]!.sections[0]!.props!.title as string,
    );
    await expectServerIslandInFrame(page);

    const content = await selectCase(page, record, "hero", "hero");
    await writeField(
      page,
      record,
      astroField(content, "Title"),
      EDITED["/server-island"],
    );
    await expect
      .poll(() => theme!.draft("/server-island").document, { timeout: 60_000 })
      .toEqual(
        withProps(DRAFTS["/server-island"]!, "hero", {
          title: EDITED["/server-island"],
        }),
      );
    await frameShowing(page, '[data-d3-case="hero"] h1', EDITED["/server-island"]);
    await expectServerIslandInFrame(page);

    // The island itself: the reason, for that click only, and no write.
    const sent = record.writes.length;
    const before = theme!.draft("/server-island");
    const frame = await liveFrame(page);
    await ensureSelection(page, frame);
    await frame.locator('[data-d3-case="clock"] [data-server-island]').click();
    await expect(page.getByText(SERVER_ISLAND_HINT).first()).toBeVisible({
      timeout: 60_000,
    });
    await page.waitForTimeout(3_000);
    expect(record.writes.length, "the island click writes nothing").toBe(sent);
    expect(theme!.draft("/server-island")).toEqual(before);
    // The refused click is located in Code (L1.5a): the island's source
    // opens there (Mac run d2-modes-aa82649). Back to Design.
    const code = page.getByRole("textbox", { name: "Editor content" });
    await expect(code, "the island click opens its source in Code").toBeVisible(
      { timeout: 60_000 },
    );
    await page.getByRole("button", { name: "Design", exact: true }).click();
    await expect(code).toBeHidden({ timeout: 60_000 });
    await expectServerIslandInFrame(page);
    // The hint lies over the heading. While it slides away it still takes a
    // click there, and Playwright reports a click no frame heard as done.
    await expect(page.getByText(SERVER_ISLAND_HINT)).toHaveCount(0, {
      timeout: 30_000,
    });
    // The heading beside it is still selected for Design.
    const again = await selectCase(page, record, "hero", "hero");
    await expect(astroField(again, "Title")).toHaveValue(
      EDITED["/server-island"],
    );
    await expect(astroContent(page, "clock")).toHaveCount(0);

    // A distinct island takes a verifiable input from the page. The
    // Inspector edits the page field, never the delayed response text.
    await frameShowing(page, '[data-d3-case="offer"] h1', "PAGE OFFER");
    await frameShowing(page, '[data-d3-case="other"] h1', "Separate offer");
    const offer = await selectCase(page, record, "offer", "offer");
    await expect(
      offer.locator('[data-astro-page-input="input"]'),
    ).toBeVisible();
    await expect(astroField(offer,"Title")).toHaveValue("Page offer");
    const updated = editedOffer;
    await writeField(page, record, astroField(offer, "Title"), updated);
    await frameShowing(
      page,
      '[data-d3-case="offer"] h1',
      updated.toUpperCase(),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await frameShowing(
      page,
      '[data-d3-case="offer"] h1',
      updated.toUpperCase(),
    );
    await frameShowing(page, '[data-d3-case="other"] h1', "Separate offer");
    const reopened = await selectCase(page, record, "offer", "offer");
    await expect(astroField(reopened, "Title")).toHaveValue(updated);
    const other = await selectCase(page, record, "other", "other");
    await expect(astroField(other, "Title")).toHaveValue("Separate offer");
    await frameShowing(
      page,
      '[data-d3-case="hero"] h1',
      EDITED["/server-island"],
    );
  });

  test("publish A from the static page, then B from the Server Island page: the public site serves every kind", async ({
    page,
    browser,
  }) => {
    // Release A: the static page's heading, built into its HTML.
    await openAt(page, "/", EDITED["/"]);
    const shownA = await publishShowingRelease(page);
    await shownA.close();
    releaseA = await latestRelease(page, scope!);
    const publishedA = await theme!.harness.serveActiveRelease(
      EDITED["/"],
      releaseA,
      origin,
    );
    expect(publishedA.releaseId).toBe(releaseA);
    // The Server Island page has no published Document in A: its default.
    await expectPublicKinds(browser, {
      "/": EDITED["/"],
      "/server-island": D3_DEFAULT_TITLE,
    });

    // Release B: the heading beside the Server Island.
    await openAt(page, "/server-island", EDITED["/server-island"]);
    const shownB = await publishShowingRelease(page);
    await shownB.close();
    releaseB = await latestRelease(page, scope!);
    expect(releaseB).not.toBe(releaseA);
    const publishedB = await theme!.harness.serveActiveRelease(
      EDITED["/server-island"],
      releaseB,
      origin,
    );
    expect(publishedB.releaseId).toBe(releaseB);
    await expectPublicKinds(browser, {
      "/": EDITED["/"],
      "/server-island": EDITED["/server-island"],
    });
  });

  test("rollback to A: A's headings again, and every kind still served", async ({
    page,
    browser,
  }) => {
    expect(releaseB, "release B was published").not.toBe("");
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    const rolledBack = (await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: releaseA,
        expectedActiveReleaseId: releaseB,
      },
    )) as { success: boolean; message?: string };
    expect(rolledBack.success, rolledBack.message).toBe(true);
    expect((await theme!.harness.publishedState()).active).toBe(releaseA);
    const restored = await theme!.harness.serveActiveRelease(
      EDITED["/"],
      releaseA,
      origin,
    );
    expect(restored.releaseId).toBe(releaseA);
    await expectPublicKinds(browser, {
      "/": EDITED["/"],
      "/server-island": D3_DEFAULT_TITLE,
    });
    expect(await publicPage("/server-island")).not.toContain(
      EDITED["/server-island"],
    );
  });

  // Last, so a refusal here leaves every other case run (serial mode).
  test("Live Preview opens the dynamic path from a link, and the route pattern says why it does not open on its own", async ({
    page,
  }) => {
    // The dynamic path, at its link from the static page (its heading as
    // Design left it in the second case).
    await openAt(page, "/", EDITED["/"]);
    await ensureInteract(page);
    await followLinkInFrame(
      page,
      "blog",
      '[data-modes-kind="dynamic"]',
      MODES_LINK_SLUG,
    );

    // The route pattern itself is listed as a pattern (an Astro preview opens
    // addresses): not openable, saying why, with its source one click away
    // (editor-sections-panel.tsx; Mac run d2-modes-754b39d found no row
    // named by the bare path).
    await openPagesPanel(page);
    const pages = page.getByRole("list", { name: "Theme pages" });
    const pattern = pages.getByRole("button", { name: /^\/blog\/\[slug\]/ });
    await expect(pattern).toBeDisabled({ timeout: 60_000 });
    await expect(pattern).toHaveAttribute("title", ROUTE_PATTERN_NOT_OPENABLE);
    await pages
      .getByRole("button", {
        name: `Open ${MODES_PAGES["/blog/[slug]"]}`,
        exact: true,
      })
      .click({ force: true });
    await expect(
      page.getByRole("textbox", { name: "Editor content" }),
      "the pattern's source opens in Code",
    ).toBeVisible({ timeout: 60_000 });
  });
});
