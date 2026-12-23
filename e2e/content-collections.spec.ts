import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { execLocalD1, queryLocalD1 } from "./helpers/editor-writes-paused";

/**
 * Content collections in the admin (collections v1, PR 1): the Theme
 * declares its collections in `src/morph/collections.ts`, and the dashboard
 * lists them, draws each one's form from its declaration, and keeps a
 * collection declared wrongly to its own page.
 *
 * The declaration is written into the workspace of the suite's Theme as a
 * Code save leaves it (the file's row, and the Theme's source generation
 * moved), and removed again afterwards with what the spec wrote.
 *
 * Nothing here publishes the site: publishing one item only marks it, and
 * that mark is what the last case reads back.
 */

// The storefront the admin serves and its active Theme, read by the rule the
// server reads them by. Not taken from E2E_EDITOR_PATH: a lane may point the
// editor at a Theme of its own, and the admin reads the active one.
let STOREFRONT_ID = "";
let THEME_ID = "";
const DECLARATION_PATH = "src/morph/collections.ts";
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

const DECLARATION = `export const collections = {
  cases: {
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題" },
      summary: { type: "textarea", label: "摘要" },
      year: { type: "number", label: "年份" },
      featured: { type: "boolean", label: "精選" },
      kind: {
        type: "select",
        label: "類型",
        options: [
          { label: "住宅", value: "home" },
          { label: "商業", value: "commercial" },
        ],
      },
    },
  },
  news: {
    label: "消息",
    fields: { body: { type: "richtext" } },
  },
};
`;

/** Leaves the workspace's declaration as `source`; null removes the file. */
function declare(source: string | null) {
  const now = new Date().toISOString();
  execLocalD1(
    `DELETE FROM storefront_theme_files
       WHERE theme_id = ${quote(THEME_ID)} AND path = ${quote(DECLARATION_PATH)};
     ${
       source === null
         ? ""
         : `INSERT INTO storefront_theme_files
              (id, storefront_id, theme_id, path, content, mime_type, is_entry,
               version, created_at, updated_at)
            VALUES (${quote(randomUUID())}, ${quote(STOREFRONT_ID)},
              ${quote(THEME_ID)}, ${quote(DECLARATION_PATH)}, ${quote(source)},
              'text/typescript', 0, 1, ${quote(now)}, ${quote(now)});`
     }
     UPDATE storefront_themes
        SET source_generation = source_generation + 1
      WHERE id = ${quote(THEME_ID)};`,
  );
}

function removeCollections() {
  execLocalD1(
    `DELETE FROM storefront_collection_item_revisions WHERE item_id IN
       (SELECT id FROM storefront_collection_items
         WHERE storefront_id = ${quote(STOREFRONT_ID)});
     DELETE FROM storefront_collection_items
       WHERE storefront_id = ${quote(STOREFRONT_ID)};
     DELETE FROM storefront_collections
       WHERE storefront_id = ${quote(STOREFRONT_ID)};`,
  );
}

const collectionUrl = (collection: string) =>
  `/dashboard/content-collections?collection=${collection}`;

async function openCollection(page: Page, collection: string) {
  await page.goto(collectionUrl(collection), { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("collection-items")).toBeVisible({
    timeout: 60_000,
  });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  const [storefront] = queryLocalD1<{ id: string; themeId: string | null }>(
    `SELECT id, active_theme_id AS themeId FROM storefronts
      WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
  );
  STOREFRONT_ID = storefront?.id ?? "";
  THEME_ID = storefront?.themeId ?? "";
  expect(STOREFRONT_ID, "the suite's storefront exists").not.toBe("");
  expect(THEME_ID, "the storefront has an active Theme").not.toBe("");
  removeCollections();
  declare(DECLARATION);
});

test.afterAll(() => {
  removeCollections();
  declare(null);
});

test("the sidebar lists the Theme's collections, and the form's fields are the declaration's", async ({
  page,
}) => {
  await openCollection(page, "cases");

  // Each declared collection is a sidebar entry of its own, by its label,
  // linking to the shared route with its name.
  const sidebar = page.locator('[data-sidebar="sidebar"]').first();
  const entry = sidebar.getByRole("link", { name: "案例", exact: true });
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute(
    "href",
    /\/dashboard\/content-collections\?collection=cases$/,
  );
  await expect(
    sidebar.getByRole("link", { name: "news", exact: true }),
  ).toBeVisible();

  await page.getByTestId("collection-item-create").click();
  const form = page.getByTestId("collection-item-form");
  await expect(form).toBeVisible();
  await expect(page).toHaveURL(
    /\/dashboard\/content-collections\/create\?collection=cases/,
  );
  // One control per declared field, in the declaration's order.
  await expect(form.locator("[data-collection-field]")).toHaveCount(5);
  expect(
    await form
      .locator("[data-collection-field]")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-collection-field")),
      ),
  ).toEqual(["title", "summary", "year", "featured", "kind"]);
  await expect(form.locator('input[data-content-field="title"]')).toBeVisible();
  await expect(
    form.locator('textarea[data-content-field="summary"]'),
  ).toBeVisible();
  await expect(form.locator('input[data-content-field="year"]')).toBeVisible();
  await expect(
    form.locator('[data-content-field="featured"] [role="checkbox"]'),
  ).toBeVisible();
  await expect(
    form.locator('[role="combobox"][data-content-field="kind"]'),
  ).toBeVisible();
  for (const label of ["標題", "摘要", "年份", "精選", "類型"]) {
    await expect(form.getByText(label, { exact: true }).first()).toBeVisible();
  }
});

test("a collection declared wrongly says so on its own page only", async ({
  page,
}) => {
  await openCollection(page, "news");
  const notice = page.getByTestId("collection-state-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("data-collection-state", "invalid");
  await expect(notice).toContainText("body");
  await expect(page.getByTestId("collection-item-create")).toHaveCount(0);

  // The collection beside it is untouched: no notice, and it can be written.
  await openCollection(page, "cases");
  await expect(page.getByTestId("collection-state-notice")).toHaveCount(0);
  await expect(page.getByTestId("collection-item-create")).toBeVisible();

  // No collection named, or one the Theme does not have: the dashboard
  // lists what there is instead of failing.
  await page.goto("/dashboard/content-collections", {
    waitUntil: "domcontentloaded",
  });
  const chooser = page.getByTestId("collection-chooser");
  await expect(chooser).toBeVisible({ timeout: 60_000 });
  await expect(
    chooser.getByRole("link", { name: "案例", exact: true }),
  ).toBeVisible();
  await page.goto(collectionUrl("nothing"), { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("collection-unknown")).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.locator('[data-sidebar="sidebar"]').first()).toBeVisible();
});

test("an item is saved as a draft, then marked as published and shown as not live yet", async ({
  page,
}) => {
  const slug = "案例一";
  await openCollection(page, "cases");
  await page.getByTestId("collection-item-create").click();
  const form = page.getByTestId("collection-item-form");
  await expect(form).toBeVisible();
  await form.locator("#collection-item-slug").fill(slug);
  await form.locator('input[data-content-field="title"]').fill("第一個案例");
  await form.locator('input[data-content-field="year"]').fill("2026");
  await page.getByTestId("collection-item-save").click();

  // Saved as a draft: the form closes onto this collection's list.
  await expect(form).toHaveCount(0);
  await expect(page).toHaveURL(
    /\/dashboard\/content-collections\?collection=cases/,
  );
  // A row that opens its record is a link, not a `row`, to assistive tech.
  const row = page.locator("tbody tr").filter({ hasText: slug });
  await expect(row).toBeVisible();
  await expect(row.locator("[data-site-state]")).toHaveAttribute(
    "data-site-state",
    "draft",
  );
  await expect(row).toContainText("第一個案例");
  expect(
    queryLocalD1<{ status: string; slug_key: string }>(
      `SELECT status, slug_key FROM storefront_collection_items
        WHERE storefront_id = ${quote(STOREFRONT_ID)} AND slug = ${quote(slug)}`,
    ),
  ).toEqual([{ status: "draft", slug_key: slug }]);

  // Publishing one item marks it. It is not live until the site is published.
  await row.click();
  await expect(form).toBeVisible();
  await expect(form.locator("#collection-item-slug")).toHaveValue(slug);
  await expect(form.locator('input[data-content-field="title"]')).toHaveValue(
    "第一個案例",
  );
  await expect(
    page.getByTestId("collection-item-workspace-version"),
  ).toHaveText("v1");
  // By keyboard: the dev server's TanStack Devtools button sits over the
  // form's bottom-right corner, where the publish button is, and takes the
  // click.
  await page.getByTestId("collection-item-publish").focus();
  await page.keyboard.press("Enter");
  await expect(form).toHaveCount(0);

  await expect(row.locator("[data-site-state]")).toHaveAttribute(
    "data-site-state",
    "pending-publish",
  );
  await expect(row).toContainText("Marked to publish, not live yet");
  const pending = page.getByTestId("collection-pending-publish");
  await expect(pending).toBeVisible();
  await expect(pending.getByTestId("collection-publish-site")).toHaveText(
    "Publish site",
  );
  await expect(pending.getByTestId("collection-publish-site")).toHaveAttribute(
    "href",
    new RegExp(`/themes/${THEME_ID}/editor`),
  );

  // The live version and the workspace's are told apart.
  await row.click();
  await expect(form).toBeVisible();
  await expect(page.getByTestId("collection-item-live-version")).toHaveText(
    "—",
  );
  await expect(
    page.getByTestId("collection-item-workspace-version"),
  ).toContainText(/^v\d+/);
  await expect(page.getByTestId("collection-item-pending")).toContainText(
    "Marked to publish, not live yet",
  );
  expect(
    queryLocalD1<{ status: string; marked: number }>(
      `SELECT status, published_revision_id IS NOT NULL AS marked
         FROM storefront_collection_items
        WHERE storefront_id = ${quote(STOREFRONT_ID)} AND slug = ${quote(slug)}`,
    ),
  ).toEqual([{ status: "published", marked: 1 }]);
});

test("a number field that holds no number says so, keeps the text and holds the save", async ({
  page,
}) => {
  await openCollection(page, "cases");
  await page.locator("tbody tr").filter({ hasText: "案例一" }).click();
  const form = page.getByTestId("collection-item-form");
  await expect(form).toBeVisible();
  const year = form.locator('input[data-content-field="year"]');
  await expect(year).toHaveValue("2026");
  await expect(year).toHaveAttribute("inputmode", "decimal");
  const error = form.locator('[data-content-field-error="year"]');
  const save = page.getByTestId("collection-item-save");

  await year.fill("二零二七");
  await year.blur();
  await expect(error).toHaveText("Enter a number");
  // The text typed stays where it was typed.
  await expect(year).toHaveValue("二零二七");
  await expect(save).toBeDisabled();

  await year.fill("2027");
  await expect(error).toHaveCount(0);
  await expect(save).toBeEnabled();
});

test("a deleted item goes to the trash and frees its slug; it is restored under a new one, or deleted for good", async ({
  page,
}) => {
  const slug = "案例一";
  const renamed = "舊的案例";
  const form = page.getByTestId("collection-item-form");
  const list = page.getByTestId("collection-items");
  const rowOf = (text: string) =>
    page.locator("tbody tr").filter({ hasText: text });
  const itemsBySlug = (value: string) =>
    queryLocalD1<{ status: string; purged: number }>(
      `SELECT status, deleted_at IS NOT NULL AS purged
         FROM storefront_collection_items
        WHERE storefront_id = ${quote(STOREFRONT_ID)} AND slug = ${quote(value)}
        ORDER BY created_at ASC`,
    );
  const deleteOpenItem = async () => {
    // By keyboard, as the publish button above: the Devtools button can sit
    // over the form's footer.
    await page.getByTestId("collection-item-delete").focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByTestId("collection-item-delete-dialog"),
    ).toBeVisible();
    await page.getByTestId("collection-item-delete-confirm").click();
    await expect(form).toHaveCount(0);
  };
  const openTrash = async () => {
    await page.getByTestId("collection-trash-open").click();
    await expect(list).toHaveAttribute("data-collection-view", "trash");
  };
  const rowAction = async (text: string, name: string) => {
    await rowOf(text).getByRole("button", { name: "Row actions" }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };

  // Deleting moves the item to the trash: gone from the list, kept in D1.
  await openCollection(page, "cases");
  await rowOf(slug).click();
  await expect(form).toBeVisible();
  await deleteOpenItem();
  await expect(list).toHaveAttribute("data-collection-view", "list");
  await expect(rowOf(slug)).toHaveCount(0);
  expect(itemsBySlug(slug)).toEqual([{ status: "archived", purged: 0 }]);
  await openTrash();
  await expect(rowOf(slug)).toBeVisible();
  await expect(page.getByTestId("collection-item-create")).toHaveCount(0);

  // The slug is free at once: a new item takes it.
  await page.getByTestId("collection-trash-back").click();
  await expect(list).toHaveAttribute("data-collection-view", "list");
  await page.getByTestId("collection-item-create").click();
  await expect(form).toBeVisible();
  await form.locator("#collection-item-slug").fill(slug);
  await form.locator('input[data-content-field="title"]').fill("新的案例");
  await page.getByTestId("collection-item-save").click();
  await expect(form).toHaveCount(0);
  await expect(rowOf("新的案例")).toBeVisible();

  // Restoring the old one asks for a new slug; nothing is renamed for it.
  await openTrash();
  await rowAction(slug, "Restore");
  const dialog = page.getByTestId("collection-restore-slug-dialog");
  await expect(dialog).toBeVisible();
  expect(itemsBySlug(slug)).toEqual([
    { status: "archived", purged: 0 },
    { status: "draft", purged: 0 },
  ]);
  await dialog.locator("#collection-restore-slug").fill(renamed);
  await page.getByTestId("collection-restore-slug-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(rowOf(slug)).toHaveCount(0);
  // Back among the items, and not published: the author publishes it again.
  expect(itemsBySlug(renamed)).toEqual([{ status: "unpublished", purged: 0 }]);
  await page.getByTestId("collection-trash-back").click();
  await expect(rowOf(renamed)).toBeVisible();
  await expect(rowOf("新的案例")).toBeVisible();

  // Deleted again and then for good: the admin no longer has it.
  await rowOf(renamed).click();
  await expect(form).toBeVisible();
  await deleteOpenItem();
  await openTrash();
  await rowAction(renamed, "Delete permanently");
  await expect(page.getByTestId("collection-purge-dialog")).toBeVisible();
  await page.getByTestId("collection-purge-confirm").click();
  await expect(page.getByTestId("collection-purge-dialog")).toHaveCount(0);
  await expect(rowOf(renamed)).toHaveCount(0);
  expect(itemsBySlug(renamed)).toEqual([{ status: "archived", purged: 1 }]);
});
