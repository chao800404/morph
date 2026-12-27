import {
  expect,
  test,
  type Browser,
  type Frame,
  type Page,
  type Route,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  isServerFunctionCall,
  openContentTab,
  previewFrame,
  saveEditedSource,
} from "./helpers";
import { THEMES, serverFn } from "./native-acceptance";
import {
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";
import { insertThrowawayTheme } from "./helpers/throwaway-theme";

/**
 * The preview page reloads itself, in the same iframe, while text is being
 * typed on the canvas (C5, document identity A1).
 *
 * The iframe's window stays the same; the document in it is new. What this
 * pins in a real browser:
 *
 * - Every message the page sends names the document that sent it, and a
 *   ping the editor posts to the frame's window is answered by the document
 *   active in it: before the reload by the old one, after it by the new one,
 *   never by the old one again. The editor's confirmation of a ready
 *   (option A) rests on that.
 * - The editor takes the new document: the text the old one held is gone
 *   with it, so the edit is not reported as finished, nothing typed is
 *   saved, and the new document is sent what the editor holds — the stored
 *   text — once it is on its route.
 *
 * Runtime-agnostic: run under the client-only preview (the shards) and,
 * locally, under the full Start preview.
 */
test.skip(
  !EDITOR_PATH || !process.env.MORPH_E2E_STATE_DIR,
  "Needs the runner-owned throwaway store.",
);

const shared = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
let scope: ThemeScope | null = null;
let editorPath: string | null = null;
const ROUTE_PATH = "/document-reload";
const SLOT = "reload-card";

const FILES = [
  {
    path: "src/routes/document-reload.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import ReloadCard from "../reload/ReloadCard";

export const Route = createFileRoute("${ROUTE_PATH}")({
  component: ReloadRoute,
});

function ReloadRoute() {
  return (
    <main>
      <ReloadCard {...content("${SLOT}")} />
    </main>
  );
}
`,
  },
  {
    path: "src/reload/ReloadCard.tsx",
    content: `type ReloadCardProps = { title?: string };

export default function ReloadCard({ title = "Reload default title" }: ReloadCardProps) {
  return (
    <section className="px-6 py-10">
      <h2 className="text-2xl font-semibold">{title}</h2>
    </section>
  );
}
`,
  },
  {
    path: "src/reload/ReloadCard.fields.ts",
    content: `export const contentFields = {
  title: { type: "text", label: "ReloadCard title" },
} as const;
`,
  },
];

async function createThrowawayTheme(): Promise<ThemeScope> {
  const created = { ...shared!, themeId: randomUUID() };
  insertThrowawayTheme({
    themeId: created.themeId,
    storefrontId: created.storefrontId,
    name: `document-reload-${created.themeId}`,
    previewRuntime: null,
  });
  return created;
}

async function signedInPage(browser: Browser) {
  const { baseURL, storageState } = test.info().project.use;
  const context = await browser.newContext({ baseURL, storageState });
  return context.newPage();
}

const routeUrl = () => {
  const url = new URL(editorPath!, "http://placeholder");
  url.searchParams.set("routePath", ROUTE_PATH);
  return `${url.pathname}${url.search}`;
};

const cardTitle = (page: Page) =>
  previewFrame(page).locator(
    `[data-storefront-section-id="${SLOT}"] [data-storefront-field="title"]`,
  );
const titleField = (page: Page) =>
  page
    .locator('[data-slot="inspector-content-field"]')
    .filter({ hasText: "ReloadCard title" })
    .locator("input");
const inlineEditor = (page: Page) =>
  previewFrame(page).locator("[data-storefront-editor-inline-editing]");
const saveStatus = (page: Page) => page.locator("[data-editor-save-status]");

/** The frame in the preview iframe now. */
async function previewFrameObject(page: Page): Promise<Frame> {
  const handle = await page.locator("iframe").first().elementHandle();
  const frame = await handle?.contentFrame();
  expect(frame, "the editor has a preview frame").toBeTruthy();
  return frame!;
}

/**
 * The document id this page's own protocol module minted, read from the
 * module instance its bridge loaded (the same URL, so the same instance).
 */
async function documentIdIn(frame: Frame): Promise<string | null> {
  return frame
    .evaluate(async () => {
      const url = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .find(
          (name) =>
            name.includes("/morph/preview/preview-runtime") ||
            name.includes("/morph/preview/preview-protocol"),
        );
      if (!url) return null;
      const protocol = (await import(/* @vite-ignore */ url)) as {
        documentPreviewIdentity?: () => string;
      };
      return protocol.documentPreviewIdentity?.() ?? null;
    })
    .catch(() => null);
}

type Seen = {
  type: string;
  previewDocument: string | null;
  heartbeatId: number | null;
  /** A pong's mark that its document is waiting on a reload. */
  reloading: boolean;
  styleRevision: number | null;
  at: number;
  /** When the editor received it (`Date.now()` in the editor). */
  time: number;
};

const READY = "morph:storefront-preview-ready";
const PONG = "morph:storefront-preview-pong";
const APPLIED = "morph:storefront-preview-theme-files-applied";
const FAILED = "morph:storefront-preview-theme-files-failed";

/**
 * Records, in the editor, every ready, pong and Theme-file answer the frame
 * sends, in order.
 */
async function recordFrameMessages(page: Page) {
  await page.evaluate(
    (types) => {
      const seen: Seen[] = [];
      (window as unknown as { __c5Seen: Seen[] }).__c5Seen = seen;
      window.addEventListener("message", (event) => {
        const data = event.data as Record<string, unknown> | null;
        if (!data || typeof data.type !== "string") return;
        if (!types.includes(data.type)) return;
        seen.push({
          type: data.type,
          previewDocument: typeof data.previewDocument === "string" ? data.previewDocument : null,
          heartbeatId: typeof data.heartbeatId === "number" ? data.heartbeatId : null,
          reloading: data.reloading === true,
          styleRevision: typeof data.styleRevision === "number" ? data.styleRevision : null,
          at: seen.length,
          time: Date.now(),
        });
      });
    },
    [READY, PONG, APPLIED, FAILED],
  );
}
const seenMessages = (page: Page) =>
  page.evaluate(() => (window as unknown as { __c5Seen: Seen[] }).__c5Seen.slice());

/** A Theme of the test's own, holding `files`, with the route's Document. */
async function prepareThrowawayTheme(browser: Browser, files: typeof FILES) {
  const page = await signedInPage(browser);
  try {
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    scope = await createThrowawayTheme();
    const result = (await serverFn(page, THEMES, "getStorefrontThemeEditor", {
      ...scope,
    })) as { success: boolean; data?: { templates: Array<{ id: string; type: string }> } };
    expect(result.success, JSON.stringify(result)).toBe(true);
    const home = result.data!.templates.find((template) => template.type === "index");
    editorPath = `/store/${scope.storefrontId}/themes/${scope.themeId}/editor?templateId=${home!.id}`;
    const saved = await writeThemeFiles(page, scope, files);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    const ensured = (await serverFn(page, THEMES, "ensureStorefrontThemeRouteTemplate", {
      ...scope,
      routePath: ROUTE_PATH,
    })) as { success: boolean };
    expect(ensured.success, JSON.stringify(ensured)).toBe(true);
  } finally {
    await page.context().close();
  }
}

test.describe("the preview page reloading itself while text is typed on the canvas", () => {
  test.beforeEach(async ({ browser }) => {
    await prepareThrowawayTheme(browser, FILES);
  });

  test("the new document is the one that answers, the typed text goes with the old one, and the stored text is shown", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const saves: string[] = [];
    const replays: string[] = [];
    page.on("request", (request) => {
      if (isServerFunctionCall(request.url(), "updateStorefrontThemeSectionProps")) {
        saves.push(request.postData() ?? "");
      }
    });
    page.on("console", (message) => {
      if (message.text().startsWith("[preview-instance] content replayed")) {
        replays.push(message.text());
      }
    });

    // Every document, the frame's included, keeps all its resource entries:
    // a full Start page loads more modules than the default 250, and the
    // protocol module's address is read from them (`documentIdIn`).
    await page.addInitScript(() => performance.setResourceTimingBufferSize(10_000));
    await page.goto(routeUrl(), { waitUntil: "domcontentloaded" });
    await recordFrameMessages(page);
    await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({ timeout: 45_000 });
    await expect(cardTitle(page)).toBeVisible({ timeout: 120_000 });
    if (
      await page
        .getByRole("button", { name: "Enable section selection" })
        .isVisible()
        .catch(() => false)
    ) {
      await enableSelection(page);
    }

    // Store a title through the Inspector, so the stored text differs from
    // the snapshot the preview started from.
    const base = `Reload base ${Date.now()}`;
    await cardTitle(page).scrollIntoViewIfNeeded();
    expect(await clickExposedElement(page, cardTitle(page))).not.toBeNull();
    await openContentTab(page);
    const stored = page.waitForResponse(
      (response) =>
        isServerFunctionCall(response.url(), "updateStorefrontThemeSectionProps") &&
        (response.request().postData() ?? "").includes(base),
      { timeout: 30_000 },
    );
    await titleField(page).fill(base);
    await titleField(page).press("Tab");
    expect((await stored).ok()).toBe(true);
    await expect(saveStatus(page)).toHaveAttribute("aria-label", /^(Unpublished|Published)$/, {
      timeout: 30_000,
    });
    const text = previewFrame(page).getByText(base, { exact: true });
    await expect(text).toBeVisible({ timeout: 30_000 });

    // The document on screen, and its answers to the editor's pings.
    const frame = await previewFrameObject(page);
    const before = await documentIdIn(frame);
    expect(before, "the page's protocol module mints an id").toMatch(/^[0-9a-f]{32}$/);
    await expect
      .poll(
        async () =>
          (await seenMessages(page)).filter(
            (message) =>
              message.type === "morph:storefront-preview-pong" && message.previewDocument === before,
          ).length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);

    // Typing on the canvas: the text lives only in this document.
    await expect(
      previewFrame(page).locator("html[data-storefront-editor-selection-enabled]"),
    ).toBeAttached({ timeout: 45_000 });
    const box = await text.boundingBox();
    expect(box, "no box for the canvas text").not.toBeNull();
    await page.mouse.dblclick(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(inlineEditor(page)).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("End");
    const typed = " typed-before-the-reload";
    await page.keyboard.type(typed);
    await expect(inlineEditor(page)).toContainText(`${base}${typed}`);
    await expect(saveStatus(page)).toHaveAttribute("data-save-state", "unsaved");
    const savesBefore = saves.length;
    const seenBefore = (await seenMessages(page)).length;

    // The page reloads itself, in the same iframe.
    await frame.evaluate(() => window.location.reload()).catch(() => undefined);

    // A new document said it is ready, and it is the one now in the frame.
    await expect
      .poll(
        async () =>
          (await seenMessages(page))
            .slice(seenBefore)
            .find(
              (message) =>
                message.type === "morph:storefront-preview-ready" &&
                message.previewDocument !== null &&
                message.previewDocument !== before,
            )?.previewDocument ?? null,
        { timeout: 120_000 },
      )
      .not.toBeNull();
    const readyAfter = (await seenMessages(page))
      .slice(seenBefore)
      .find((message) => message.type === "morph:storefront-preview-ready" && message.previewDocument !== before)!;
    const after = readyAfter.previewDocument!;
    // Read from the frame now in the iframe: a cross-origin reload may hand
    // the iframe a new frame (a new renderer), so the old handle is gone.
    await expect
      .poll(async () => documentIdIn(await previewFrameObject(page)), { timeout: 60_000 })
      .toBe(after);

    // Every ping answered since the new document's ready is answered by it,
    // never by the old one.
    await expect
      .poll(
        async () =>
          (await seenMessages(page))
            .slice(readyAfter.at + 1)
            .filter((message) => message.type === "morph:storefront-preview-pong").length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);
    const pongsAfter = (await seenMessages(page))
      .slice(readyAfter.at + 1)
      .filter((message) => message.type === "morph:storefront-preview-pong");
    expect(pongsAfter.map((message) => message.previewDocument)).toEqual(
      pongsAfter.map(() => after),
    );

    // The typed text went with the old document: not saved, not reported as
    // finished, and the editor no longer counts an open edit.
    await expect(saveStatus(page)).toHaveAttribute("aria-label", /^(Unpublished|Published)$/, {
      timeout: 30_000,
    });
    await expect(inlineEditor(page)).toHaveCount(0);
    // The new document is shown what the editor holds: the stored title.
    await expect(cardTitle(page)).toHaveText(base, { timeout: 60_000 });
    await page.waitForTimeout(3_000);
    expect(saves.slice(savesBefore).filter((body) => body.includes(typed))).toEqual([]);
    expect(replays.length).toBeLessThanOrEqual(1);
  });
});

const CARD_PATH = "src/reload/ReloadCard.tsx";
const CARD_START_TITLE = "Hot-refusing card";

/**
 * The card, refusing to be evaluated twice in one document. A hot update is
 * the only second evaluation: its import throws, so Vite gives up on it, and
 * the page's reload is begun. A new document evaluates the module once and
 * loads it as usual. Only in the browser: a server render has no document.
 */
const hotRefusingCard = (title: string) => `type ReloadCardProps = { title?: string };

const evaluatedIn =
  typeof window === "undefined"
    ? null
    : (window as unknown as { __reloadCardEvaluated?: true });
if (evaluatedIn) {
  if (evaluatedIn.__reloadCardEvaluated) {
    throw new Error("ReloadCard refuses a hot import");
  }
  evaluatedIn.__reloadCardEvaluated = true;
}

export default function ReloadCard({ title = "${title}" }: ReloadCardProps) {
  return (
    <section className="px-6 py-10">
      <h2 className="text-2xl font-semibold">{title}</h2>
    </section>
  );
}
`;

/** The ordinary card again: a hot update of it applies. */
const plainCard = (title: string) => `type ReloadCardProps = { title?: string };

export default function ReloadCard({ title = "${title}" }: ReloadCardProps) {
  return (
    <section className="px-6 py-10">
      <h2 className="text-2xl font-semibold">{title}</h2>
    </section>
  );
}
`;

async function openInCode(page: Page, fileName: string) {
  await page.getByRole("button", { name: /^Code$/ }).click();
  await expect(
    page
      .locator(".monaco-editor")
      .first()
      .or(page.getByText("Select a file from the explorer to begin editing.")),
  ).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+p");
  const quickOpen = page.getByPlaceholder("Search files by name or path…");
  await quickOpen.fill(fileName);
  await quickOpen.press("Enter");
}

async function backToDesign(page: Page) {
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: /^Design$/ }).focus();
  await page.keyboard.press("Enter");
}

/**
 * Counts, in the editor, every preview iframe element added from now on:
 * each one is a new frame for the canvas (a reconnect), not a reload in the
 * frame already there.
 */
async function recordFrameReplacements(page: Page) {
  await page.evaluate(() => {
    const added: number[] = [];
    (window as unknown as { __ackLatchFrames: number[] }).__ackLatchFrames = added;
    const isPreview = (node: Element) =>
      node instanceof HTMLIFrameElement && node.title.endsWith("storefront preview");
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const frame of [node, ...node.querySelectorAll("iframe")]) {
            if (isPreview(frame)) added.push(Date.now());
          }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  });
}
const frameReplacements = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __ackLatchFrames: number[] }).__ackLatchFrames.slice(),
  );

/**
 * A hot update whose module import fails, in a frame whose reload never
 * commits (ack latch).
 *
 * The bridge then confirms nothing more: it sends no `theme-files-applied`,
 * and its pong says `reloading: true`. The page's reload is answered here
 * with HTTP 204, so the document stays up and keeps answering pings, as one
 * whose reload hangs would. The editor, seeing the mark for 15 s, takes the
 * existing automatic recovery: one reconnect, which is a new iframe. The new
 * document loads the failed revision cold, is confirmed, and takes the next
 * edit as an ordinary hot update.
 */
test.describe("a frame whose reload after a failed hot import never commits", () => {
  test.beforeEach(async ({ browser }) => {
    await prepareThrowawayTheme(
      browser,
      FILES.map((file) =>
        file.path === CARD_PATH ? { ...file, content: hotRefusingCard(CARD_START_TITLE) } : file,
      ),
    );
  });

  test("is replaced once by the editor, and the new document takes the next edit", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await page.goto(routeUrl(), { waitUntil: "domcontentloaded" });
    await recordFrameMessages(page);
    await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({ timeout: 45_000 });
    await expect(cardTitle(page)).toHaveText(CARD_START_TITLE, { timeout: 120_000 });

    // The document on screen, answering pings, unmarked.
    const oldFrame = await previewFrameObject(page);
    await expect
      .poll(
        async () =>
          (await seenMessages(page)).find(
            (message) => message.type === PONG && message.previewDocument !== null,
          )?.previewDocument ?? null,
        { timeout: 30_000 },
      )
      .not.toBeNull();
    const before = (await seenMessages(page)).find(
      (message) => message.type === PONG && message.previewDocument !== null,
    )!.previewDocument!;
    expect(
      (await seenMessages(page)).filter((message) => message.reloading),
      "no document is reloading yet",
    ).toEqual([]);

    // Only the old frame's own navigations are held: answered with 204, so
    // the reload a failed hot import begins never commits and the document
    // stays. A new iframe's requests go through.
    const previewOrigin = new URL(oldFrame.url()).origin;
    const heldReloads: string[] = [];
    const holdOldFrameReload = async (route: Route) => {
      const request = route.request();
      let frame: Frame | null = null;
      try {
        frame = request.frame();
      } catch {
        frame = null;
      }
      if (request.isNavigationRequest() && frame === oldFrame) {
        heldReloads.push(request.url());
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      await route.fallback();
    };
    const routeMatcher = (url: URL) => url.origin === previewOrigin;
    await page.route(routeMatcher, holdOldFrameReload);
    await recordFrameReplacements(page);

    const stamp = Date.now();
    const refusedTitle = `Refused hot import ${stamp}`;
    const nextTitle = `After the reconnect ${stamp}`;
    try {
      const seenBeforeEdit = (await seenMessages(page)).length;

      // The edit, through Code mode: the new card is handed to the preview,
      // and its hot import throws in the document already showing the card.
      await openInCode(page, "ReloadCard.tsx");
      await saveEditedSource(page, CARD_PATH, () => hotRefusingCard(refusedTitle));
      await backToDesign(page);

      // The old document says it is waiting on its reload, and the reload
      // was asked for and held.
      await expect
        .poll(
          async () =>
            (await seenMessages(page))
              .slice(seenBeforeEdit)
              .some(
                (message) =>
                  message.type === PONG && message.previewDocument === before && message.reloading,
              ),
          { timeout: 30_000 },
        )
        .toBe(true);
      const firstMarked = (await seenMessages(page))
        .slice(seenBeforeEdit)
        .find(
          (message) =>
            message.type === PONG && message.previewDocument === before && message.reloading,
        )!;
      await expect.poll(() => heldReloads.length, { timeout: 30_000 }).toBeGreaterThan(0);

      // One reconnect: a new iframe, within 25 s of the first marked pong.
      await expect
        .poll(async () => (await frameReplacements(page)).length, { timeout: 40_000 })
        .toBeGreaterThan(0);
      const [replacedAt] = await frameReplacements(page);
      expect(
        replacedAt! - firstMarked.time,
        "the frame is replaced within 25 s of its first reloading pong",
      ).toBeLessThanOrEqual(25_000);

      // Until it was replaced, the old document kept answering pings, all
      // marked, and confirmed nothing.
      const untilReplaced = (await seenMessages(page))
        .slice(seenBeforeEdit)
        .filter((message) => message.time <= replacedAt!);
      const oldPongsSinceMark = untilReplaced.filter(
        (message) =>
          message.type === PONG &&
          message.previewDocument === before &&
          message.at >= firstMarked.at,
      );
      expect(
        oldPongsSinceMark.length,
        "the old document keeps answering pings",
      ).toBeGreaterThanOrEqual(2);
      expect(
        oldPongsSinceMark.every((message) => message.reloading),
        "every pong after the first marked one is marked",
      ).toBe(true);

      // Separately: the new document is ready and confirmed, and it loaded
      // the refused revision cold.
      await expect
        .poll(
          async () =>
            (await seenMessages(page))
              .slice(seenBeforeEdit)
              .find(
                (message) =>
                  message.type === READY &&
                  message.previewDocument !== null &&
                  message.previewDocument !== before,
              )?.previewDocument ?? null,
          { timeout: 120_000 },
        )
        .not.toBeNull();
      const readyAfter = (await seenMessages(page))
        .slice(seenBeforeEdit)
        .find(
          (message) =>
            message.type === READY &&
            message.previewDocument !== null &&
            message.previewDocument !== before,
        )!;
      const after = readyAfter.previewDocument!;
      await expect
        .poll(
          async () =>
            (await seenMessages(page))
              .slice(readyAfter.at + 1)
              .some((message) => message.type === PONG && message.previewDocument === after),
          { timeout: 30_000 },
        )
        .toBe(true);
      expect(await previewFrameObject(page)).not.toBe(oldFrame);
      await expect(cardTitle(page)).toHaveText(refusedTitle, { timeout: 60_000 });

      // A later, changed edit is taken by the new document as an ordinary
      // hot update: it shows it, reports no failure, and is not reloading.
      // (No `theme-files-applied` is waited for: the save's own resend is a
      // revision the editor confirms itself, with nothing written, and it
      // supersedes the one the frame applied.)
      const seenBeforeNext = (await seenMessages(page)).length;
      await openInCode(page, "ReloadCard.tsx");
      await saveEditedSource(page, CARD_PATH, () => plainCard(nextTitle));
      await backToDesign(page);
      await expect(cardTitle(page)).toHaveText(nextTitle, { timeout: 60_000 });
      await expect
        .poll(
          async () =>
            (await seenMessages(page))
              .slice(seenBeforeNext)
              .filter((message) => message.type === PONG && message.previewDocument === after)
              .length,
          { timeout: 30_000 },
        )
        .toBeGreaterThanOrEqual(2);
      const afterNext = (await seenMessages(page))
        .slice(seenBeforeNext)
        .filter((message) => message.previewDocument === after);
      expect(
        afterNext.filter((message) => message.type === FAILED),
        "the new document reports no failed update",
      ).toEqual([]);
      expect(
        afterNext.filter((message) => message.type === PONG && message.reloading),
        "the new document is not reloading after the edit",
      ).toEqual([]);

      // Over the whole run: exactly one new iframe, nothing applied by the
      // old document after the refused edit, and no second failure.
      expect(await frameReplacements(page), "exactly one reconnect").toHaveLength(1);
      expect(
        (await seenMessages(page))
          .slice(seenBeforeEdit)
          .filter((message) => message.type === APPLIED && message.previewDocument === before),
        "the old document applies nothing after the failed hot import",
      ).toEqual([]);
      await expect(
        page.getByText("Live Preview could not reload after a failed update"),
      ).toHaveCount(0);
    } finally {
      await page.unroute(routeMatcher, holdOldFrameReload);
      const restored = await writeThemeFiles(page, scope!, [
        { path: CARD_PATH, content: hotRefusingCard(CARD_START_TITLE) },
      ]);
      expect(restored.success, JSON.stringify(restored)).toBe(true);
    }
  });
});
