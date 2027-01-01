import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  openStylesTab,
  previewFrame,
  settleSelection,
} from "./helpers";
import {
  insertThrowawayTheme,
  recordedOrSpecPreviewRuntime,
} from "./helpers/throwaway-theme";
import { THEMES, serverFn } from "./native-acceptance";
import {
  readThemeFile,
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";

/**
 * Design's style panel on a TanStack Start site without Tailwind.
 *
 * A Tailwind class would mean nothing there, so a style is a rule in the
 * site's own stylesheet for a class only that element has. The page has to
 * draw it, the panel has to say which rule counts and where it stands, and
 * taking it out or undoing it has to bring the site's own rule back.
 *
 * Runs on a Theme of its own in the runner-owned database.
 */
test.skip(
  !EDITOR_PATH || !process.env.MORPH_E2E_STATE_DIR,
  "Needs the runner-owned throwaway store.",
);

const shared = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
let scope: ThemeScope | null = null;
let editorPath: string | null = null;

const ROUTE_PATH = "/plain-css";
const ROUTE = "src/routes/plain-css.tsx";
const COMPONENT = "src/components/PlainBand.tsx";
/** The stylesheet the Starter's root route imports. */
const SHEET = "src/styles/global.css";
const TEXT = "Plain CSS heading";
const RULE = ".plain-band-heading";

const ROUTE_SOURCE = `import { Link, createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import PlainBand from "../components/PlainBand";

export const Route = createFileRoute("${ROUTE_PATH}")({
  component: PlainCssRoute,
});

const home = "Go home";
const words = [{ text: "First word" }, { text: "Second word" }];

function PlainCssRoute() {
  return (
    <main>
      <PlainBand {...content("band")} />
      <p data-own="">Text of the page</p>
      <Link to="/">{home}</Link>
      <ul>{words.map((word) => <li key={word.text}>{word.text}</li>)}</ul>
    </main>
  );
}
`;
const COMPONENT_SOURCE = `export const contentFields = {
  title: { type: "text", label: "Band title" },
} as const;

export default function PlainBand({ title = "${TEXT}" }: { title?: string }) {
  return (
    <section>
      <h1 data-plain="">{title}</h1>
    </section>
  );
}
`;
const SHEET_SOURCE = `body {
  margin: 0;
}

h1 {
  text-align: left;
}

main > a {
  display: block;
}
`;

async function signedInPage(browser: Browser) {
  const { baseURL, storageState } = test.info().project.use;
  const context = await browser.newContext({ baseURL, storageState });
  return context.newPage();
}

const heading = (page: Page) => previewFrame(page).locator("[data-plain]");

async function openRoute(page: Page) {
  const url = new URL(editorPath!, "http://placeholder");
  url.searchParams.set("routePath", ROUTE_PATH);
  await page.goto(`${url.pathname}${url.search}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
  await expect(heading(page)).toHaveText(TEXT, { timeout: 120_000 });
}

async function select(page: Page, target: Locator) {
  if (
    await page
      .getByRole("button", { name: "Enable section selection" })
      .isVisible()
      .catch(() => false)
  ) {
    await enableSelection(page);
  }
  expect(
    await clickExposedElement(page, target),
    "the element was not exposed on the canvas",
  ).not.toBeNull();
  await settleSelection(page);
  await openStylesTab(page);
}

/** The stored file, once it is `expected`. */
const stored = (page: Page, path: string, expected: string, what: string) =>
  expect
    .poll(() => readThemeFile(page, scope!, path), {
      timeout: 60_000,
      message: what,
    })
    .toBe(expected);

/** What the page draws, whichever document the canvas holds by then. */
const drawn = (page: Page, value: string, target = heading(page)) =>
  expect
    .poll(
      () =>
        target
          .evaluate((node) => getComputedStyle(node).textAlign)
          .catch(() => null),
      { timeout: 90_000, message: `the page draws ${value}` },
    )
    .toBe(value);

test.describe("styles of a component on a site without Tailwind", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await signedInPage(browser);
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    scope = { ...shared!, themeId: randomUUID() };
    insertThrowawayTheme({
      ...scope,
      name: `component-style-rules-${scope.themeId}`,
      previewRuntime: recordedOrSpecPreviewRuntime(),
    });
    const editor = (await serverFn(page, THEMES, "getStorefrontThemeEditor", {
      ...scope,
    })) as {
      success: boolean;
      data?: { templates: Array<{ id: string; type: string }> };
    };
    expect(editor.success, JSON.stringify(editor)).toBe(true);
    const home = editor.data!.templates.find(
      (template) => template.type === "index",
    );
    editorPath = `/store/${scope.storefrontId}/themes/${scope.themeId}/editor?templateId=${home!.id}`;
    const saved = await writeThemeFiles(page, scope, [
      { path: ROUTE, content: ROUTE_SOURCE },
      { path: COMPONENT, content: COMPONENT_SOURCE },
      { path: SHEET, content: SHEET_SOURCE },
    ]);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    await page.context().close();
  });

  test("are rules in the site's stylesheet, which the page draws, the panel names, and Remove and Undo take back", async ({
    page,
  }) => {
    test.setTimeout(8 * 60_000);
    const rule = (selector: string) =>
      page.locator(`[data-applied-rule="${selector}"]`);
    const says = (selector: string) =>
      rule(selector).locator('[data-applied-property="text-align"]');
    const align = (side: string) =>
      page.getByRole("button", { name: `Align ${side}` }).first();
    const withClass = COMPONENT_SOURCE.replace(
      '<h1 data-plain="">',
      '<h1 data-plain="" className="plain-band-heading">',
    );
    const sheet = (value: string) =>
      `${SHEET_SOURCE}${RULE} {\n  text-align: ${value};\n}\n`;

    await openRoute(page);
    await select(page, heading(page));
    await expect(says("h1")).toHaveAttribute("data-overridden", "false");

    // The first change: a rule in the stylesheet, and the class it is for.
    await align("center").click();
    await stored(page, SHEET, sheet("center"), "the stylesheet has the rule");
    await stored(
      page,
      COMPONENT,
      withClass,
      "the heading has the rule's class",
    );
    await drawn(page, "center");
    await expect(rule(RULE).getByText("Set here")).toBeVisible({
      timeout: 60_000,
    });
    await expect(says("h1")).toHaveAttribute("data-overridden", "true");

    // The next one is the same rule's.
    await align("right").click();
    await stored(page, SHEET, sheet("right"), "the same rule, the new value");
    await drawn(page, "right");
    await expect(says(RULE)).toContainText("right", { timeout: 60_000 });

    // The same after a reload: nothing of it is the editor's alone.
    await openRoute(page);
    await drawn(page, "right");
    await select(page, heading(page));
    await expect(says(RULE)).toContainText("right", { timeout: 60_000 });

    // Out of the stylesheet, and the site's own rule counts again.
    await rule(RULE)
      .getByRole("button", { name: `Remove text-align from ${RULE}` })
      .click();
    await stored(page, SHEET, SHEET_SOURCE, "the rule is out of the file");
    await drawn(page, "left");
    await expect(rule(RULE)).toHaveCount(0, { timeout: 60_000 });
    await expect(says("h1")).toHaveAttribute("data-overridden", "false");

    // Undo puts it back.
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await stored(page, SHEET, sheet("right"), "the rule is back");
    await drawn(page, "right");
  });

  test("are written for an element of the page itself, outside every section", async ({
    page,
  }) => {
    test.setTimeout(6 * 60_000);
    const own = previewFrame(page).locator("[data-own]");
    await openRoute(page);
    await select(page, own);
    await page.getByRole("button", { name: "Align right" }).first().click();
    await stored(
      page,
      ROUTE,
      ROUTE_SOURCE.replace(
        '<p data-own="">',
        '<p data-own="" className="plain-css-text">',
      ),
      "the page's element has the rule's class",
    );
    await expect
      .poll(() => readThemeFile(page, scope!, SHEET), { timeout: 60_000 })
      .toContain(".plain-css-text {\n  text-align: right;\n}\n");
    await drawn(page, "right", own);
    await openRoute(page);
    await drawn(page, "right", own);
  });

  test("leave the element's text to the Content tab, which edits, deletes and restores it in the page's file", async ({
    page,
  }) => {
    test.setTimeout(6 * 60_000);
    const own = previewFrame(page).locator("[data-own]");
    await openRoute(page);
    const before = await readThemeFile(page, scope!, ROUTE);
    const edited = before!.replace("Text of the page", "Edited in Design");
    expect(edited).not.toBe(before);

    await select(page, own);
    await page.getByRole("button", { name: /^Content$/ }).click();
    // The panel lists the nearby texts too; the selection's own is marked.
    const text = page
      .locator("[data-clicked]")
      .getByRole("textbox", { name: "Text", exact: true });
    await expect(text).toHaveValue("Text of the page");
    await text.fill("Edited in Design");
    await text.press("Enter");
    await stored(page, ROUTE, edited, "the page's file has the new text");
    await expect(own).toHaveText("Edited in Design", { timeout: 90_000 });

    await page.getByRole("button", { name: "Delete element" }).click();
    await stored(
      page,
      ROUTE,
      edited.replace(/\n *<p data-own=.*<\/p>/, ""),
      "the element is out of the file",
    );
    await expect(own).toHaveCount(0, { timeout: 90_000 });
    await expect(heading(page)).toHaveText(TEXT);

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await stored(page, ROUTE, edited, "the element is back in the file");
    await expect(own).toHaveText("Edited in Design", { timeout: 90_000 });
  });

  test("work on a package's component, and a computed text is edited where it is written", async ({
    page,
  }) => {
    test.setTimeout(6 * 60_000);
    // Neither carries anything of Morph's or a mark of its own.
    const link = previewFrame(page).locator("main > a");
    const second = previewFrame(page).locator("main > ul > li").nth(1);
    // The panel lists the nearby texts too; the selection's own is marked.
    const text = page
      .locator("[data-clicked]")
      .getByRole("textbox", { name: "Text", exact: true });
    const contentTab = page.getByRole("button", { name: /^Content$/ });
    await openRoute(page);
    let source = (await readThemeFile(page, scope!, ROUTE))!;
    const change = (from: string, to: string) => {
      expect(source).toContain(from);
      return (source = source.replace(from, to));
    };

    await select(page, link);
    await contentTab.click();
    await expect(text).toHaveValue("Go home");
    await text.fill("Back home");
    await text.press("Enter");
    await stored(
      page,
      ROUTE,
      change('home = "Go home"', 'home = "Back home"'),
      "the constant has the link's new text",
    );
    await expect(link).toHaveText("Back home", { timeout: 90_000 });

    await select(page, second);
    await contentTab.click();
    // An item of a list shows alone: its one text needs no mark.
    const word = page.getByRole("textbox", { name: "Text", exact: true });
    await expect(word).toHaveValue("Second word");
    await word.fill("Another word");
    await word.press("Enter");
    await stored(
      page,
      ROUTE,
      change('text: "Second word"', 'text: "Another word"'),
      "the list's second row has the new text",
    );
    await expect(second).toHaveText("Another word", { timeout: 90_000 });

    await select(page, link);
    await page.getByRole("button", { name: "Align right" }).first().click();
    await stored(
      page,
      ROUTE,
      change('<Link to="/">', '<Link to="/" className="plain-css-link">'),
      "the link's use has the rule's class",
    );
    await drawn(page, "right", link);
  });
});
