import { randomUUID } from "node:crypto";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import {
  FILE_SAVE,
  acceptedBasisOps,
  astroCaseTheme,
  astroField,
  astroSharedInspector,
  basisAckedAt,
  frameShowing,
  liveFrame,
  openEditorAt,
  recordEditor,
  selectCase,
  selectCaseBy,
  storedThemeFile,
  withProps,
  writeAfter,
  writeField,
  type D3Document,
} from "./helpers/astro-d3";
import { isServerFn } from "./helpers/editor-writes-paused";
import { signedInPage } from "./native-acceptance";
import {
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";
import { astroConfig } from "../src/lib/storefront/theme-framework/astro-native-prerender.fixtures";
import {
  D2_LIST,
  D2_LIST_FIELDS_PATH,
  D2_LIST_PATH,
  D3_DEFAULT_DESC,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d2ListFields,
  d2ListPage,
  d2ListRow,
  d2Rows,
  d3HeroFields,
  d3Row,
} from "../src/lib/test-utils/astro-d3-cases";

/**
 * Astro M2 D2, Inspector parity with Start on a real Astro Live Preview
 * (`astro dev` in the container, behind the preview Worker): the shared
 * case table's rows 25, 26, 27 and 31 and owner decision Q4
 * (`~/handoff/2026-11-27/binding-case-table.md`,
 * `~/handoff/2026-12-10/category-d2-design.md`), on the list page of
 * `src/lib/test-utils/astro-d3-cases.ts`, whose binding Core's view is held
 * to in `storefront-theme.dal.astro-lists.test.ts`.
 *
 * The lists are edited by Start's own Inspector controls, mounted for the
 * section Core confirmed; every write is the whole top-level list through
 * the editor's one content write path, gated on the section's acknowledged
 * basis and carrying the identity and Core's component digest. In every
 * case the whole raw D1 draft Document is compared: it equals the one
 * before with exactly the acted-on value changed, one draft generation on.
 *
 * - row 25: a row's field edit;
 * - row 26: add, remove and reorder, each undone and redone;
 * - row 27: an image's position, stored in the row field the component
 *   provably reads, shown on the page and kept after a reload;
 * - Q4: number, boolean and select reach the component through a spread and
 *   are shown as controlled by code, with no input and no write;
 * - row 31: a component code default is rewritten in the `.astro` source
 *   through Start's `code-default` save, every instance that leaves the
 *   prop out follows, and a save made on a source generation another writer
 *   has moved is refused with nothing written.
 *
 * Container transport only, with Astro on (`MORPH_ASTRO_THEMES=1`) and the
 * `.astro` parser behind Core's `ASTRO_PARSER` (`MORPH_E2E_ASTRO_PARSER=1`).
 * Every gate is a file gate: where one does not hold the whole file skips,
 * and its container acceptance
 * (scripts/container-acceptance-targets/astro-list-parity.mjs) then fails
 * for the missing cases rather than passing.
 */
const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this writes the run's own D1.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The Astro dev server runs in the Sandbox container; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  process.env.MORPH_ASTRO_THEMES !== "1",
  "Astro is previewed only where the server sets MORPH_ASTRO_THEMES=1.",
);
test.skip(
  process.env.MORPH_E2E_ASTRO_PARSER !== "1",
  "Core's binding view needs the .astro parser behind ASTRO_PARSER; run with MORPH_E2E_ASTRO_PARSER=1.",
);

const SCOPE: ThemeScope | null =
  EDITOR_PATH && STATE_DIR
    ? { ...themeScopeFromEditorPath(EDITOR_PATH), themeId: randomUUID() }
    : null;

const FILES = [
  { path: "astro.config.mjs", content: astroConfig() },
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  { path: D2_LIST_PATH, content: D2_LIST },
  { path: D2_LIST_FIELDS_PATH, content: d2ListFields() },
  { path: "src/pages/index.astro", content: d2ListPage() },
];

type Row = Record<string, unknown> & { id: string };

/** The rows a list section stores now. */
const rowsOf = (document: D3Document, sectionId: string): Row[] =>
  (document.sections.find((section) => section.id === sectionId)?.props
    ?.items ?? []) as Row[];

/** A row's card in Start's list control, by its position. */
const rowCard = (shared: Locator, index: number) =>
  shared
    .getByRole("button", { name: "Remove", exact: true })
    .nth(index)
    .locator("xpath=../..");

/** A row field's input in its card: Start's field, named by its label. */
const rowInput = (card: Locator, label: string) =>
  card
    .locator('[data-slot="inspector-content-field"]')
    .filter({ hasText: label })
    .locator("input");

async function openList(page: Page, editorPath: string) {
  await openEditorAt(page, editorPath);
  const frame = await liveFrame(page);
  await expect(frame.locator('[data-d3-case="gallery"] h2')).toBeVisible({
    timeout: 180_000,
  });
  await expect(page.getByTestId("preview-document-navigation")).toHaveCount(0, {
    timeout: 120_000,
  });
  return frame;
}

/** The titles the page shows for a case's rows, in order. */
const shownTitles = async (page: Page, caseId: string) =>
  (await liveFrame(page))
    .locator(`[data-d3-case="${caseId}"] [data-d2-row-title]`)
    .allTextContents();

const shownRowIds = async (page: Page, caseId: string) =>
  (await liveFrame(page))
    .locator(`[data-d3-case="${caseId}"] [data-d2-row]`)
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-d2-row")));

test.describe("Astro D2 lists in the Inspector: rows, order, image position, deferred types and code defaults", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(30 * 60_000);
  test.use({ actionTimeout: 60_000 });

  const theme = SCOPE
    ? astroCaseTheme({
        name: "astro-list-parity",
        editorPath: EDITOR_PATH!,
        stateDir: STATE_DIR!,
        scope: SCOPE,
      })
    : null;
  const tag = randomUUID().slice(0, 8);
  const seeded: D3Document = {
    version: 1,
    sections: [
      d2ListRow("gallery", {
        heading: `d2-${tag}-gallery`,
        items: d2Rows("gallery"),
        count: 3,
        featured: true,
        tone: "loud",
      }),
      d2ListRow("pair", { items: d2Rows("pair") }),
      d2ListRow("fixed", { heading: `d2-${tag}-fixed` }),
      d3Row("d1", { title: `d2-${tag}-d1` }),
      d3Row("d2", { title: `d2-${tag}-d2` }),
    ],
  };

  test.beforeAll(async ({ browser }) => {
    await theme!.setUp(browser, FILES, { "/": seeded });
  });
  test.afterAll(async ({ browser }) => {
    await theme?.tearDown(browser);
  });

  test("row 25: a row field edit is stored in that row only, one generation on, and a reload agrees", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openList(page, theme!.editorPath());
    const before = theme!.draft("/");
    expect(before.document).toEqual(seeded);

    await selectCaseBy(page, record, "gallery", "gallery", "h2");
    const shared = astroSharedInspector(page, "gallery");
    await expect(shared, "Start's list control is mounted").toBeVisible();
    await expect(
      shared.getByRole("button", { name: "Remove", exact: true }),
    ).toHaveCount(2);
    const second = rowInput(rowCard(shared, 1), "Row title");
    await expect(second).toHaveValue("gallery second");
    expect(record.writes, "a click writes nothing").toEqual([]);

    const edited = `d2-${tag}-row-edit`;
    const body = await writeField(page, record, second, edited);
    // The whole list is what is written, never a nested path.
    expect(body).toContain("gallery first");
    const rows = d2Rows("gallery");
    const expected = withProps(seeded, "gallery", {
      items: [rows[0], { ...rows[1], title: edited }],
    });
    await expect
      .poll(() => theme!.draft("/").document, { timeout: 60_000 })
      .toEqual(expected);
    expect(theme!.draft("/").generation).toBe(before.generation + 1);
    await frameShowing(
      page,
      '[data-d3-case="gallery"] [data-d2-row="gallery-b"] [data-d2-row-title]',
      edited,
    );
    expect(await shownTitles(page, "gallery")).toEqual([
      "gallery first",
      edited,
    ]);
    // The other list with the same shape is untouched on the page too.
    expect(await shownTitles(page, "pair")).toEqual([
      "pair first",
      "pair second",
    ]);

    // An editor reload: the page, the Inspector and D1 agree.
    const sent = record.writes.length;
    const after = theme!.draft("/");
    await openList(page, theme!.editorPath());
    await selectCaseBy(page, record, "gallery", "gallery", "h2");
    await expect(
      rowInput(rowCard(astroSharedInspector(page, "gallery"), 1), "Row title"),
    ).toHaveValue(edited);
    await expect(
      rowInput(rowCard(astroSharedInspector(page, "gallery"), 0), "Row title"),
    ).toHaveValue("gallery first");
    expect(await shownTitles(page, "gallery")).toEqual([
      "gallery first",
      edited,
    ]);
    expect(theme!.draft("/")).toEqual(after);
    expect(record.writes.length, "the reload and the click wrote nothing").toBe(
      sent,
    );
  });

  test("row 26: add, remove and reorder each store the whole list, and each is undone and redone", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openList(page, theme!.editorPath());
    const start = theme!.draft("/");
    const [a, b] = d2Rows("pair") as unknown as [Row, Row];
    expect(rowsOf(start.document, "pair")).toEqual([a, b]);

    // `<List items={pair.items} />`: the list alone is this call site's.
    await selectCaseBy(page, record, "pair", "pair", "h2");
    const shared = astroSharedInspector(page, "pair");
    await expect(
      shared.getByRole("button", { name: "Remove", exact: true }),
    ).toHaveCount(2);
    const undo = page.locator('button[aria-label="Undo"]');
    const redo = page.locator('button[aria-label="Redo"]');

    let generation = start.generation;
    /** One step: the act, then the whole Document and the page's rows. */
    const step = async (
      name: string,
      act: () => Promise<void>,
      items: (stored: Row[]) => Row[],
    ) => {
      await writeAfter(page, record, act);
      generation += 1;
      const stored = rowsOf(theme!.draft("/").document, "pair");
      const expected = items(stored);
      await expect
        .poll(() => theme!.draft("/").document, {
          timeout: 60_000,
          message: `${name}: the whole draft, only pair's list changed`,
        })
        .toEqual(withProps(start.document, "pair", { items: expected }));
      expect(theme!.draft("/").generation, `${name}: one generation on`).toBe(
        generation,
      );
      // The next action is the author's on the page as it is now stored.
      await basisAckedAt(record, "pair", generation);
      await expect
        .poll(() => shownRowIds(page, "pair"), {
          timeout: 120_000,
          message: `${name}: the page shows the stored rows in order`,
        })
        .toEqual(expected.map((row) => row.id));
      await expect(
        shared.getByRole("button", { name: "Remove", exact: true }),
        `${name}: the Inspector shows as many rows`,
      ).toHaveCount(expected.length);
      return expected;
    };

    // Add: one new row with an id of its own and every declared row field.
    const added = await step(
      "add",
      () => shared.getByRole("button", { name: "Add entry" }).click(),
      (stored) => {
        expect(stored).toHaveLength(3);
        const created = stored[2]!;
        expect(created.id).toMatch(/^morph-/);
        expect(created).toEqual({
          id: created.id,
          title: "",
          image: "",
          imagePosition: "",
        });
        return [a, b, created];
      },
    );
    const c = added[2]!;
    await step("undo add", () => undo.click(), () => [a, b]);
    await step("redo add", () => redo.click(), () => [a, b, c]);

    // Remove the first row: exactly that row goes.
    await step(
      "remove",
      () =>
        shared.getByRole("button", { name: "Remove", exact: true }).first().click(),
      () => [b, c],
    );
    // Undo writes the row back as the editor read it: its declared fields.
    // A value the row shape does not declare is carried by Core from the
    // stored row of the same id (`carryStoredRowValues`), and a removed row
    // has none left to carry from. Start's undo does the same: one Core path.
    const { extra: _undeclared, ...restored } = a;
    expect(_undeclared).toEqual({ keep: "pair-a" });
    await step("undo remove", () => undo.click(), () => [restored as Row, b, c]);
    await step("redo remove", () => redo.click(), () => [b, c]);

    // Reorder: the first row moves down; values and ids move with it.
    await step(
      "reorder",
      () =>
        rowCard(shared, 0).getByRole("button", { name: "Move down" }).click(),
      () => [c, b],
    );
    await step("undo reorder", () => undo.click(), () => [b, c]);
    await step("redo reorder", () => redo.click(), () => [c, b]);
    await expect(rowInput(rowCard(shared, 1), "Row title")).toHaveValue(
      "pair second",
    );
    // Nine writes, nine generations, nothing else sent.
    expect(record.writes).toHaveLength(9);
    expect(theme!.draft("/").generation).toBe(start.generation + 9);
  });

  test("row 27: an image position chosen in the Inspector is stored, shown on the page, and kept after a reload", async ({
    page,
  }) => {
    const record = recordEditor(page);
    await openList(page, theme!.editorPath());
    const before = theme!.draft("/");
    const rows = rowsOf(before.document, "gallery");
    expect(rows.map((row) => row.imagePosition)).toEqual([
      "30% center",
      "72% center",
    ]);
    const positionOf = async (rowId: string) =>
      (await liveFrame(page))
        .locator(`[data-d3-case="gallery"] [data-d2-row="${rowId}"] img`)
        .evaluate((image) => getComputedStyle(image).objectPosition);
    expect(await positionOf("gallery-a")).toBe("30% 50%");

    await selectCaseBy(page, record, "gallery", "gallery", "h2");
    const shared = astroSharedInspector(page, "gallery");
    const position = shared.getByRole("combobox", { name: "Object position" });
    await expect(position, "one Position control per row").toHaveCount(2);
    // Shown as stored, never normalized.
    await expect(position.first()).toContainText("30% center");
    // The proven field is the control's, not also a free text input.
    await expect(
      rowCard(shared, 0)
        .locator('[data-slot="inspector-content-field"]')
        .filter({ hasText: "Row image position" }),
    ).toHaveCount(0);

    const body = await writeAfter(page, record, async () => {
      await position.first().click();
      await page.getByRole("option", { name: "Top", exact: true }).click();
    });
    expect(body).toContain("72% center");
    await expect
      .poll(() => theme!.draft("/").document, { timeout: 60_000 })
      .toEqual(
        withProps(before.document, "gallery", {
          items: [{ ...rows[0], imagePosition: "top" }, rows[1]],
        }),
      );
    expect(theme!.draft("/").generation).toBe(before.generation + 1);
    await expect
      .poll(() => positionOf("gallery-a"), { timeout: 120_000 })
      .toBe("50% 0%");
    expect(await positionOf("gallery-b")).toBe("72% 50%");
    // The same component on another call site is not moved.
    expect(
      await (await liveFrame(page))
        .locator('[data-d3-case="pair"] [data-d2-row="pair-b"] img')
        .evaluate((image) => getComputedStyle(image).objectPosition),
    ).toBe("72% 50%");

    const after = theme!.draft("/");
    const sent = record.writes.length;
    await openList(page, theme!.editorPath());
    expect(await positionOf("gallery-a")).toBe("50% 0%");
    await selectCaseBy(page, record, "gallery", "gallery", "h2");
    await expect(
      astroSharedInspector(page, "gallery")
        .getByRole("combobox", { name: "Object position" })
        .first(),
    ).toContainText("Top");
    expect(theme!.draft("/")).toEqual(after);
    expect(record.writes.length).toBe(sent);
  });

  test("Q4: number, boolean and select through a spread are shown as controlled by code, with no input and no write", async ({
    page,
  }) => {
    const record = recordEditor(page);
    const frame = await openList(page, theme!.editorPath());
    const before = theme!.draft("/");
    // The page renders the stored values: Core claims them through the spread.
    const list = frame.locator('[data-d3-case="gallery"] [data-d2-list]');
    await expect(list).toHaveAttribute("data-count", "3");
    await expect(list).toHaveAttribute("data-featured", "true");
    await expect(list).toHaveAttribute("data-tone", "loud");

    const content = await selectCaseBy(page, record, "gallery", "gallery", "h2");
    for (const [key, label] of [
      ["count", "Count"],
      ["featured", "Featured"],
      ["tone", "Tone"],
    ] as const) {
      const row = content.locator(`[data-astro-field-code-controlled="${key}"]`);
      await expect(row).toHaveAttribute(
        "data-astro-field-reason",
        "deferred-type",
      );
      await expect(row.locator("p")).toHaveText(`${label}: 由程式碼控制`);
      await expect(
        row.getByRole("button", { name: `Open ${label} in Code` }),
      ).toBeVisible();
    }
    // No control for any of them, in the Astro block or in Start's controls.
    const panel = page.locator("[data-editor-inspector-panel]");
    for (const role of ["spinbutton", "checkbox", "switch"] as const) {
      await expect(panel.getByRole(role)).toHaveCount(0);
    }
    for (const name of ["Count", "Featured", "Tone"]) {
      await expect(panel.getByRole("combobox", { name })).toHaveCount(0);
      await expect(panel.getByRole("textbox", { name })).toHaveCount(0);
    }
    await expect(
      astroSharedInspector(page, "gallery")
        .locator('[data-slot="inspector-content-field"]')
        .filter({ hasText: /^(Count|Featured|Tone)$/ }),
    ).toHaveCount(0);
    // The sibling text field still edits beside them.
    await expect(astroField(content, "Heading")).toHaveValue(
      `d2-${tag}-gallery`,
    );
    expect(record.writes, "nothing was written").toEqual([]);
    expect(theme!.draft("/")).toEqual(before);
  });

  test("row 31: a code default is edited in the component source and every instance that leaves it out follows; a stale source generation is refused and nothing is written", async ({
    page,
    browser,
  }) => {
    const record = recordEditor(page);
    const heroFile = () => storedThemeFile(STATE_DIR!, SCOPE!, D3_HERO_PATH);
    const draftBefore = theme!.draft("/");
    const defaultField = (content: Locator) =>
      content.locator('[data-astro-field-code-default="desc"]');
    const selectD1 = async () => {
      const content = await selectCase(page, record, "d1", "d1");
      const field = defaultField(content);
      await expect(
        field.locator('[data-slot="inspector-content-field"]'),
      ).toHaveAttribute("data-content-store", "source-default");
      await expect(
        field.locator('[data-slot="inspector-code-default-badge"]'),
      ).toHaveText("Component code default");
      return { content, input: field.getByRole("textbox", { name: "Desc" }) };
    };

    // 1. Both instances leave `desc` out and show the component's default.
    let frame = await openList(page, theme!.editorPath());
    for (const caseId of ["d1", "d2"]) {
      await expect(frame.locator(`[data-d3-case="${caseId}"] p`)).toHaveText(
        D3_DEFAULT_DESC,
      );
    }
    const original = heroFile();
    expect(original.content).toBe(D3_HERO);
    let selected = await selectD1();
    await expect(selected.input).toHaveValue(D3_DEFAULT_DESC);
    // Title is this page's content: a CMS input, not a default.
    await expect(astroField(selected.content, "Title")).toHaveValue(
      `d2-${tag}-d1`,
    );

    // 2. Another writer moves the source while this save is on its way: the
    //    save is refused on its source generation, and nothing is written.
    const other = await signedInPage(browser);
    try {
      await other.goto(theme!.editorPath(), { waitUntil: "domcontentloaded" });
      let held = false;
      await page.route(
        (url) => isServerFn(url.toString(), FILE_SAVE),
        async (route) => {
          if (!held) {
            held = true;
            const bumped = await writeThemeFiles(other, SCOPE!, [
              {
                path: "src/d2-other-writer.ts",
                content: "export const other = 1;\n",
              },
            ]);
            expect(bumped.success, JSON.stringify(bumped)).toBe(true);
          }
          await route.continue();
        },
      );
      const refused = page.waitForResponse(
        (response) => isServerFn(response.url(), FILE_SAVE),
        { timeout: 120_000 },
      );
      await selected.input.fill(`d2-${tag}-stale-default`);
      await selected.input.blur();
      const answer = await (await refused).text();
      expect(answer).toContain("SOURCE_GENERATION_CONFLICT");
      expect(held, "the other writer wrote first").toBe(true);
      await page.unroute((url) => isServerFn(url.toString(), FILE_SAVE));
    } finally {
      await other.context().close();
    }
    const afterRefusal = heroFile();
    expect(afterRefusal.content, "the component is as it was").toBe(D3_HERO);
    expect(afterRefusal.version).toBe(original.version);
    expect(afterRefusal.sourceGeneration).toBe(original.sourceGeneration + 1);

    // 3. On the current source the default is rewritten: exactly the
    //    literal, through the `code-default` save.
    frame = await openList(page, theme!.editorPath());
    selected = await selectD1();
    await expect(selected.input).toHaveValue(D3_DEFAULT_DESC);
    const edited = `d2-${tag}-new-default`;
    const saved = page.waitForResponse(
      (response) => isServerFn(response.url(), FILE_SAVE),
      { timeout: 120_000 },
    );
    const request = page.waitForRequest(
      (candidate) => isServerFn(candidate.url(), FILE_SAVE),
      { timeout: 120_000 },
    );
    await selected.input.fill(edited);
    await selected.input.blur();
    const sent = (await request).postData() ?? "";
    expect(sent).toContain("code-default");
    expect(sent).toContain("expectedCurrentDefault");
    const savedAnswer = await saved;
    expect(savedAnswer.ok()).toBe(true);
    expect(await savedAnswer.text()).not.toContain("SOURCE_DEFAULT_");
    await expect
      .poll(() => heroFile().content, { timeout: 60_000 })
      .toBe(
        D3_HERO.replace(
          JSON.stringify(D3_DEFAULT_DESC),
          JSON.stringify(edited),
        ),
      );
    expect(heroFile().version).toBe(original.version + 1);

    // 4. Both instances follow: neither passes the prop.
    for (const caseId of ["d1", "d2"]) {
      await frameShowing(page, `[data-d3-case="${caseId}"] p`, edited);
    }
    // 5. No Document was written by any of it, and no section write sent.
    expect(theme!.draft("/")).toEqual(draftBefore);
    expect(record.writes).toEqual([]);

    // 6. A reload: the Inspector shows the new default as the default.
    await openList(page, theme!.editorPath());
    selected = await selectD1();
    await expect(selected.input).toHaveValue(edited);
    expect(acceptedBasisOps(record.lines).length).toBeGreaterThan(0);
  });
});
