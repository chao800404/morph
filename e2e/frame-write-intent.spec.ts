import { expect, test, type Browser, type Page } from "@playwright/test";
import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  isServerFunctionCall,
  openContentTab,
  previewFrame,
  previewFrameOf,
} from "./helpers";
import {
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";

/**
 * W1 (handoff/2026-12-01/w1-spec-frame-writes.md): what the real preview
 * frame can make the editor write by itself.
 *
 * Messages are posted from inside the real preview document, with the
 * envelope its own bridge stamps on what it sends, so they pass every check a
 * frame message passes. A source-writing reorder becomes a proposal only
 * Apply in editor chrome commits; a history shortcut undoes nothing; a frame
 * moving to another page while an edit is unsaved neither flushes nor
 * navigates. Content edits from the preview are unchanged and covered by
 * their own specs.
 *
 * Writes its own routes and components into the seeded, disposable store, in
 * a folder of their own, and removes them afterwards.
 */
test.skip(!EDITOR_PATH, "Set E2E_EDITOR_PATH to a seeded editor store.");

const scope = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
const ROUTE_PATH = "/frame-intent";
const OTHER_ROUTE_PATH = "/frame-intent-other";
const ROUTE_FILE = "src/routes/frame-intent.tsx";
const SECTIONS = ["intent-hero", "intent-banner"] as const;

const ROUTE_SOURCE = `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import IntentHero from "../frame-intent/IntentHero";
import IntentBanner from "../frame-intent/IntentBanner";

export const Route = createFileRoute("${ROUTE_PATH}")({
  component: FrameIntentRoute,
});

function FrameIntentRoute() {
  return (
    <main>
      <IntentHero {...content("${SECTIONS[0]}")} />
      <IntentBanner {...content("${SECTIONS[1]}")} />
      <p className="intent-first">First note</p>
      <p className="intent-second">Second note</p>
    </main>
  );
}
`;
/** Source keys are `line:column` of an element's opening tag. */
function keyOf(source: string, marker: string) {
  const lines = source.split("\n");
  const line = lines.findIndex((text) => text.includes(marker));
  return `${line + 1}:${lines[line]!.indexOf("<") + 1}`;
}
const FIRST_KEY = keyOf(ROUTE_SOURCE, 'className="intent-first"');
const SECOND_KEY = keyOf(ROUTE_SOURCE, 'className="intent-second"');

// \`title\` stages as it is typed; \`count\`, a number field, only when the
// field is left: the Inspector's blur-committed case.
const section = (name: string) => `export const contentFields = {
  title: { type: "text", label: "${name} title" },
  count: { type: "number", label: "${name} count" },
} as const;

export default function ${name}({
  title = "${name} default",
  count = 0,
}: {
  title?: string;
  count?: number;
}) {
  return (
    <section className="px-6 py-8">
      <h2 className="${name.toLowerCase()}-title">{title}</h2>
      <span className="${name.toLowerCase()}-count">{count}</span>
    </section>
  );
}
`;

const FILES = [
  { path: ROUTE_FILE, content: ROUTE_SOURCE },
  {
    path: "src/routes/frame-intent-other.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("${OTHER_ROUTE_PATH}")({
  component: () => (
    <main>
      <p className="intent-other">Other page</p>
    </main>
  ),
});
`,
  },
  { path: "src/frame-intent/IntentHero.tsx", content: section("IntentHero") },
  {
    path: "src/frame-intent/IntentBanner.tsx",
    content: section("IntentBanner"),
  },
];

/** Every authoring write the editor can send, by server function. */
const AUTHORING_WRITES = [
  "updateStorefrontThemeSectionProps",
  "reorderStorefrontThemeSections",
  "renameStorefrontThemeSection",
  "promoteStorefrontThemeText",
  "updateStorefrontThemeRenderPolicy",
  "ensureStorefrontThemeRouteTemplate",
  "saveStorefrontThemeFile",
  "saveStorefrontThemeFilesBatch",
];
function recordAuthoringWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    for (const name of AUTHORING_WRITES) {
      if (isServerFunctionCall(request.url(), name)) writes.push(name);
    }
  });
  return writes;
}

async function signedInPage(browser: Browser) {
  const { baseURL, storageState } = test.info().project.use;
  const context = await browser.newContext({ baseURL, storageState });
  return context.newPage();
}

async function storedSource(page: Page, scope: ThemeScope, path: string) {
  const listed = await page.evaluate(
    async ({ module, scope }) => {
      const fns = await import(/* @vite-ignore */ module);
      return fns.listStorefrontThemeFiles({ data: scope });
    },
    {
      module: "/src/server/storefront/storefront-theme-files.serverFn.ts",
      scope,
    },
  );
  expect(listed?.success, "the Theme files were not listed").toBe(true);
  return (
    (listed.data.files as Array<{ path: string; content: string }>).find(
      (file) => file.path === path,
    )?.content ?? null
  );
}

const canvas = (page: Page, selector: string) =>
  previewFrame(page).locator(selector);

async function openRoute(page: Page) {
  const url = new URL(EDITOR_PATH!, "http://placeholder");
  url.searchParams.set("routePath", ROUTE_PATH);
  await page.goto(`${url.pathname}${url.search}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
  await expect(canvas(page, "p.intent-second")).toBeVisible({
    timeout: 90_000,
  });
  // As other specs do: selection may already be on.
  if (
    await page
      .getByRole("button", { name: "Enable section selection" })
      .isVisible()
      .catch(() => false)
  ) {
    await enableSelection(page);
  }
}

const routePathInUrl = (page: Page) =>
  new URL(page.url()).searchParams.get("routePath");

type Envelope = { previewSession: string; previewDocument: string };

/**
 * The envelope the frame's own bridge stamps on its messages, read from one
 * it sends when an element of the hero section is clicked (which also
 * selects that section).
 */
async function frameEnvelope(page: Page): Promise<Envelope> {
  await page.evaluate(() => {
    const captured = window as unknown as {
      __w1Envelope?: Envelope;
      __w1Listening?: boolean;
    };
    // A frame put back by Cancel is a new document with an envelope of its
    // own: the last one read is dropped and read again.
    captured.__w1Envelope = undefined;
    if (captured.__w1Listening) return;
    captured.__w1Listening = true;
    window.addEventListener("message", (event) => {
      const data = event.data as Record<string, unknown> | null;
      if (
        data &&
        typeof data.previewSession === "string" &&
        typeof data.previewDocument === "string"
      ) {
        captured.__w1Envelope = {
          previewSession: data.previewSession,
          previewDocument: data.previewDocument,
        };
      }
    });
  });
  expect(
    await clickExposedElement(page, canvas(page, "h2.intenthero-title")),
    "the hero title was not exposed on the canvas",
  ).not.toBeNull();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __w1Envelope?: unknown }).__w1Envelope ??
          null,
      ),
    )
    .not.toBeNull();
  return page.evaluate(
    () => (window as unknown as { __w1Envelope: Envelope }).__w1Envelope,
  );
}

/** Posts `messages` from inside the real preview document. */
async function postFromFrame(
  page: Page,
  envelope: Envelope,
  messages: Array<Record<string, unknown>>,
) {
  const frame = previewFrameOf(page);
  expect(frame, "no preview frame").toBeDefined();
  await frame!.evaluate(
    ({ messages, envelope, editorOrigin }) => {
      for (const message of messages) {
        window.parent.postMessage({ ...message, ...envelope }, editorOrigin);
      }
    },
    { messages, envelope, editorOrigin: new URL(page.url()).origin },
  );
}

const heroControl = (page: Page, label: string) =>
  page
    .locator('[data-slot="inspector-content-field"]')
    .filter({ has: page.locator("label", { hasText: label }) })
    .locator("input, textarea");
const heroTitleControl = (page: Page) => heroControl(page, "IntentHero title");
const heroCountControl = (page: Page) => heroControl(page, "IntentHero count");

/** Saves a title through the Inspector and waits for the canvas to show it. */
async function saveTitle(page: Page, value: string) {
  const title = heroTitleControl(page);
  await expect(title).toBeVisible({ timeout: 15_000 });
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      isServerFunctionCall(
        response.url(),
        "updateStorefrontThemeSectionProps",
      ) &&
      (response.request().postData() ?? "").includes(value),
    { timeout: 30_000 },
  );
  await title.fill(value);
  await title.press("Tab");
  expect((await saved).ok()).toBe(true);
  await expect(canvas(page, "h2.intenthero-title")).toHaveText(value, {
    timeout: 30_000,
  });
}

/** Cancel on the proposal shown; the frame comes back on the source order. */
async function cancelProposal(page: Page) {
  await proposal(page).getByRole("button", { name: "Cancel" }).click();
  await expect(proposal(page)).toHaveCount(0);
  await expect(canvas(page, "main > p").first()).toHaveText("First note", {
    timeout: 90_000,
  });
}

/** The editor's own history: entries below the top, and what it offers. */
async function expectHistory(
  page: Page,
  want: { depth: number; undo: boolean; redo: boolean },
) {
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const redo = page.getByRole("button", { name: "Redo", exact: true });
  await expect(undo).toHaveAttribute(
    "data-editor-undo-depth",
    String(want.depth),
    { timeout: 30_000 },
  );
  if (want.undo) await expect(undo).toBeEnabled();
  else await expect(undo).toBeDisabled();
  if (want.redo) await expect(redo).toBeEnabled();
  else await expect(redo).toBeDisabled();
}

const historyNotice = (page: Page, direction: "Undo" | "Redo") =>
  page
    .locator("[data-sonner-toast]")
    .filter({ hasText: `${direction} with the editor's ${direction} button` });

const proposal = (page: Page) => page.locator("[data-frame-reorder-proposal]");

test.describe("preview-frame messages and persistent writes (W1)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    const saved = await writeThemeFiles(page, scope!, FILES);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    await page.context().close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    const removed = await removeThemeFiles(
      page,
      scope!,
      FILES.map((file) => file.path),
    );
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    await page.context().close();
  });

  test("forged source reorders and undo/redo shortcuts from the real frame write nothing", async ({
    page,
  }) => {
    test.setTimeout(360_000);
    const stamp = Date.now();
    // The route's first content write creates its route document, which the
    // editor then takes up. History recorded across that switch is not what
    // this case is about, so the document is created first and the editor
    // opened again on it, with an empty history.
    await openRoute(page);
    await frameEnvelope(page);
    await openContentTab(page);
    await saveTitle(page, `Route document ${stamp}`);
    await openRoute(page);
    await frameEnvelope(page);

    // Two saved edits and one Undo by the editor itself: both the Undo and
    // the Redo stack hold an entry a replay would write.
    await openContentTab(page);
    const first = `First saved ${stamp}`;
    const second = `Second saved ${stamp}`;
    await saveTitle(page, first);
    await expectHistory(page, { depth: 1, undo: true, redo: false });
    await saveTitle(page, second);
    await expectHistory(page, { depth: 2, undo: true, redo: false });
    const undone = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        isServerFunctionCall(
          response.url(),
          "updateStorefrontThemeSectionProps",
        ) &&
        (response.request().postData() ?? "").includes(first),
      { timeout: 30_000 },
    );
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    expect((await undone).ok()).toBe(true);
    await expect(canvas(page, "h2.intenthero-title")).toHaveText(first, {
      timeout: 30_000,
    });
    await expectHistory(page, { depth: 1, undo: true, redo: true });

    const routeBefore = await storedSource(page, scope!, ROUTE_FILE);
    expect(routeBefore).toBe(ROUTE_SOURCE);
    const writes = recordAuthoringWrites(page);

    // The sibling move: shown in editor chrome, not written.
    let envelope = await frameEnvelope(page);
    await postFromFrame(page, envelope, [
      {
        type: "morph:storefront-preview-commit-sibling-reorder",
        sectionId: ROUTE_FILE,
        sourceFilePath: ROUTE_FILE,
        draggedNodeId: FIRST_KEY,
        targetNodeId: SECOND_KEY,
      },
    ]);
    await expect(proposal(page)).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1_500);
    expect(writes).toEqual([]);
    await cancelProposal(page);

    // The section move, with no other proposal on screen: its own proposal,
    // naming both sections.
    envelope = await frameEnvelope(page);
    await postFromFrame(page, envelope, [
      {
        type: "morph:storefront-preview-commit-section-reorder",
        draggedSectionId: SECTIONS[0],
        targetSectionId: SECTIONS[1],
      },
    ]);
    await expect(proposal(page)).toBeVisible({ timeout: 15_000 });
    await expect(proposal(page)).toContainText(/hero/i);
    await expect(proposal(page)).toContainText(/banner/i);
    await page.waitForTimeout(1_500);
    expect(writes).toEqual([]);
    await cancelProposal(page);

    // Undo, then Redo, each on its own: a notice each, and no write.
    envelope = await frameEnvelope(page);
    await postFromFrame(page, envelope, [
      { type: "morph:storefront-preview-history-shortcut", direction: "undo" },
    ]);
    await expect(historyNotice(page, "Undo")).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(2_500);
    expect(writes).toEqual([]);
    await expect(canvas(page, "h2.intenthero-title")).toHaveText(first);

    await postFromFrame(page, envelope, [
      { type: "morph:storefront-preview-history-shortcut", direction: "redo" },
    ]);
    await expect(historyNotice(page, "Redo")).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(2_500);
    expect(writes).toEqual([]);
    await expect(canvas(page, "h2.intenthero-title")).toHaveText(first);
    // Neither shortcut moved the history.
    await expectHistory(page, { depth: 1, undo: true, redo: true });

    expect(await storedSource(page, scope!, ROUTE_FILE)).toBe(routeBefore);
  });

  test("Apply on a proposed sibling move writes exactly that move", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openRoute(page);
    const envelope = await frameEnvelope(page);
    const writes = recordAuthoringWrites(page);

    await postFromFrame(page, envelope, [
      {
        type: "morph:storefront-preview-commit-sibling-reorder",
        sectionId: ROUTE_FILE,
        sourceFilePath: ROUTE_FILE,
        draggedNodeId: FIRST_KEY,
        targetNodeId: SECOND_KEY,
      },
    ]);
    await expect(proposal(page)).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1_000);
    expect(writes).toEqual([]);

    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        isServerFunctionCall(response.url(), "saveStorefrontThemeFile"),
      { timeout: 30_000 },
    );
    await proposal(page).getByRole("button", { name: "Apply" }).click();
    expect((await saved).ok()).toBe(true);
    await expect(proposal(page)).toHaveCount(0);
    expect(writes).toEqual(["saveStorefrontThemeFile"]);

    const after = await storedSource(page, scope!, ROUTE_FILE);
    expect(after).not.toBeNull();
    expect(after!.indexOf("Second note")).toBeLessThan(
      after!.indexOf("First note"),
    );
    // Exactly the move shown: the two elements swapped, nothing else.
    expect(after).toBe(
      ROUTE_SOURCE.replace(
        '      <p className="intent-first">First note</p>\n      <p className="intent-second">Second note</p>',
        '      <p className="intent-second">Second note</p>\n      <p className="intent-first">First note</p>',
      ),
    );
    await expect(canvas(page, "main > p").first()).toHaveText("Second note", {
      timeout: 30_000,
    });

    // Put back, so the order is the written one for later cases.
    const restored = await writeThemeFiles(page, scope!, [FILES[0]!]);
    expect(restored.success, JSON.stringify(restored)).toBe(true);
  });

  test("the frame moving to another page while blur-committed Inspector text is unsaved: no flush, no navigation, a prompt; Go there saves and goes", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openRoute(page);
    const envelope = await frameEnvelope(page);
    // The Inspector offers the field of the element selected: the count's,
    // picked from the layers panel (the number is too small a canvas target).
    const countRow = page.locator(
      '[data-editor-tree-node-id^="intent-hero:"] button[title="Span"]',
    );
    await expect(countRow).toHaveCount(1, { timeout: 15_000 });
    await countRow.click();
    await openContentTab(page);
    // A number field stages only when it is left: typed, it is in no save
    // path yet.
    const count = heroCountControl(page);
    await expect(count).toBeVisible({ timeout: 15_000 });
    const typed = String(4_000 + (Date.now() % 1_000));
    await count.fill(typed);
    await expect(count).toBeFocused();
    const writes = recordAuthoringWrites(page);

    await postFromFrame(page, envelope, [
      {
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: OTHER_ROUTE_PATH,
      },
    ]);
    const prompt = page.getByText(`The preview moved to ${OTHER_ROUTE_PATH}.`);
    await expect(prompt).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(2_500);

    expect(writes).toEqual([]);
    expect(routePathInUrl(page)).toBe(ROUTE_PATH);
    await expect(count).toBeFocused();
    await expect(count).toHaveValue(typed);

    // The author's click: the typed number is saved, then the editor goes.
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        isServerFunctionCall(
          response.url(),
          "updateStorefrontThemeSectionProps",
        ) &&
        (response.request().postData() ?? "").includes(typed),
      { timeout: 30_000 },
    );
    await page.getByRole("button", { name: "Go there" }).click();
    expect((await saved).ok()).toBe(true);
    await expect
      .poll(() => routePathInUrl(page), { timeout: 30_000 })
      .toBe(OTHER_ROUTE_PATH);
  });

  test("what the editor document observes while the pointer works inside the preview", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openRoute(page);
    await page.evaluate(() => {
      const seen = { enter: 0, over: 0, focus: 0, parentMoves: 0 };
      (window as unknown as { __w1Seen: typeof seen }).__w1Seen = seen;
      const frame = document.querySelector("iframe")!;
      frame.addEventListener("pointerenter", () => (seen.enter += 1));
      frame.addEventListener("pointerover", () => (seen.over += 1));
      frame.addEventListener("focus", () => (seen.focus += 1));
      document.addEventListener("pointermove", () => (seen.parentMoves += 1));
    });
    const box = await page.locator("iframe").first().boundingBox();
    expect(box).not.toBeNull();
    // From outside the canvas into it, then about inside it.
    await page.mouse.move(2, 2);
    const inside = { x: box!.x + box!.width / 2, y: box!.y + 120 };
    await page.mouse.move(inside.x, inside.y, { steps: 5 });
    const movesOnEntry = await page.evaluate(
      () =>
        (window as unknown as { __w1Seen: { parentMoves: number } }).__w1Seen
          .parentMoves,
    );
    for (let step = 1; step <= 20; step += 1) {
      await page.mouse.move(inside.x + step * 5, inside.y + step * 3);
    }
    await page.mouse.click(inside.x + 100, inside.y + 60);
    const seen = await page.evaluate(
      () =>
        (
          window as unknown as {
            __w1Seen: {
              enter: number;
              over: number;
              focus: number;
              parentMoves: number;
            };
          }
        ).__w1Seen,
    );
    const movesInside = seen.parentMoves - movesOnEntry;
    test.info().annotations.push({
      type: "w1-pointer-observation",
      description: JSON.stringify({ ...seen, movesInside }),
    });
    console.log(
      `[w1] parent saw: pointerenter=${seen.enter} pointerover=${seen.over} focus=${seen.focus} pointermove inside the frame=${movesInside}`,
    );
    // What the editor counts: the pointer entering the preview element.
    expect(seen.enter).toBeGreaterThanOrEqual(1);
  });
});
