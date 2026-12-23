import { test, expect, type Page } from "@playwright/test";
import {
  EDITOR_PATH,
  assertServerFnSuccess,
  decodeServerFnResult,
  isServerFunctionCall,
  openEditor,
} from "./helpers";
import { queryLocalD1 } from "./helpers/editor-writes-paused";
import { themeScopeFromEditorPath } from "./native-compat";
import { onClientLane } from "./helpers/client-lane-theme";
import { STARTER_THEME_CATALOG_FILES } from "../src/lib/storefront/starter-theme-catalog-files";

test.skip(
  !EDITOR_PATH,
  "Set E2E_EDITOR_PATH to a theme whose sales channel has products.",
);

function editorAt(routePath: string): string {
  const editor = new URL(EDITOR_PATH!, "http://localhost:3000");
  editor.searchParams.set("routePath", routePath);
  return editor.pathname + editor.search;
}

const FILES_MODULE =
  "/src/server/storefront/storefront-theme-files.serverFn.ts";
const THEMES_MODULE = "/src/server/storefront/storefront-themes.serverFn.ts";
const CATALOG_PATHS = STARTER_THEME_CATALOG_FILES.map((file) => file.path);

/** Every text file, path → content, as the source store lists it. */
async function workspace(page: Page): Promise<Record<string, string>> {
  const scope = themeScopeFromEditorPath(EDITOR_PATH!);
  return page.evaluate(
    async ({ module, scope }) => {
      const fns = await import(/* @vite-ignore */ module);
      const listed = await fns.listStorefrontThemeFiles({ data: scope });
      if (!listed?.success) throw new Error(listed?.message ?? "list failed");
      return Object.fromEntries(
        listed.data.files.map((file: { path: string; content: string }) => [
          file.path,
          file.content,
        ]),
      );
    },
    { module: FILES_MODULE, scope },
  );
}

/** The Starter record and the home Document, as D1 holds them. */
function starterRecord() {
  const { themeId } = themeScopeFromEditorPath(EDITOR_PATH!);
  const [theme] = queryLocalD1<{ metadata: string | null }>(
    `SELECT metadata FROM storefront_themes WHERE id = '${themeId}'`,
  );
  const [home] = queryLocalD1<{ document: string; draft_generation: number }>(
    `SELECT document, draft_generation FROM storefront_theme_templates
     WHERE theme_id = '${themeId}' AND type = 'index' AND deleted_at IS NULL`,
  );
  return { metadata: theme?.metadata ?? null, home };
}

/**
 * The author installs the catalog: opening the editor writes nothing and says
 * the catalog is waiting; the review lists its files apart from any Starter
 * upgrade; applying the catalog alone writes only its files, and records
 * nothing about the Starter.
 */
async function installCatalogByReview(page: Page) {
  // The shared helper waits until the editor is ready to take a click.
  await openEditor(page, editorAt("/"));
  const before = await workspace(page);
  const recordBefore = starterRecord();
  for (const path of CATALOG_PATHS) {
    expect(Object.keys(before), `${path} before the review`).not.toContain(
      path,
    );
  }

  const notice = page.locator("[data-editor-starter-upgrade]");
  await expect(notice).toHaveAttribute("data-catalog-pending", "install", {
    timeout: 30000,
  });
  await expect(notice).toContainText(
    "a product list page (/products) and a product detail page (/products/<slug>)",
  );
  await expect(notice).toContainText(
    "These pages are not created until you review and apply them.",
  );
  await notice.getByRole("button", { name: "Review upgrade" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Review the Starter upgrade",
  });
  await expect(dialog).toBeVisible({ timeout: 30000 });
  const catalog = dialog.getByRole("region", { name: "Product catalog" });
  for (const path of CATALOG_PATHS) {
    await expect(catalog.getByRole("button", { name: path })).toBeVisible();
  }
  await catalog
    .getByRole("button", { name: "src/routes/products.index.tsx" })
    .click();
  await expect(
    dialog.getByLabel("Changes to src/routes/products.index.tsx"),
  ).toContainText("+ ");
  // Only the catalog: a Starter part, if one is offered, is left out.
  const starter = dialog.getByRole("checkbox", {
    name: "Apply the Starter upgrade",
  });
  // On the client lane the shared Theme records no runtime, so a Starter
  // part that writes the current content module (which needs the full Start
  // preview) is explained before Apply and blocks it while selected.
  const startOnly =
    onClientLane() &&
    (await starter.count()) > 0 &&
    (await starter.isChecked()) &&
    (await dialog
      .getByRole("region", { name: "Starter upgrade" })
      .getByRole("button", { name: "src/morph/content.ts" })
      .count()) > 0;
  if (startOnly) {
    await expect(dialog.getByRole("alert")).toContainText(
      "This upgrade needs the full Start Live Preview.",
    );
    await expect(
      dialog.getByRole("button", { name: "Apply selected" }),
    ).toBeDisabled();
  }
  if ((await starter.count()) > 0 && (await starter.isChecked())) {
    await starter.click();
  }
  if (startOnly) {
    await expect(
      dialog.locator('[data-starter-start-preview="required"]'),
    ).toHaveCount(0);
  }

  // Nothing is written while the author reads it.
  expect(await workspace(page)).toEqual(before);
  expect(starterRecord()).toEqual(recordBefore);

  const applied = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      isServerFunctionCall(response.url(), "applyStorefrontStarterUpgrade"),
    { timeout: 60000 },
  );
  await dialog.getByRole("button", { name: "Apply selected" }).click();
  const response = await applied;
  expect(response.ok()).toBe(true);
  // A refused apply still answers 200; the refusal is in the body.
  assertServerFnSuccess(await response.text());
  await expect(dialog).toBeHidden({ timeout: 30000 });

  // Exactly the catalog's files were added; nothing else changed.
  const after = await workspace(page);
  const expected = { ...before };
  for (const file of STARTER_THEME_CATALOG_FILES) {
    expected[file.path] = file.content;
  }
  expect(after).toEqual(expected);
  // No Starter record and no home Document reset.
  expect(starterRecord()).toEqual(recordBefore);
}

/**
 * That the catalog routes exist, reach real published products, and render.
 *
 * Two things this is written around, both learned by watching it fail.
 *
 * It addresses the storefront through its own public markup — headings,
 * anchors and their hrefs — and not through `data-morph-node`. Those markers
 * are in `DERIVABLE_MARKER_ATTRIBUTES`: the compiler derives them, so the
 * starter upgrade removes the hand-written copies, and the generated catalog
 * files carry none today. The forty left in the repository are the frozen
 * legacy sources kept only so the upgrade can recognise what to strip. The
 * previous version reached for `product-card-title` and, worse, guarded its
 * image check with `if (await images.count())` — which a stripped marker
 * satisfies by returning zero, so the assertion was skipped silently and the
 * run died sixty seconds later pointing at the product data instead of at the
 * selector. Nothing here is conditional on a locator matching.
 *
 * And it reaches the detail page by asking the editor for that route, rather
 * than by clicking a product card. The card is a plain `<a href="/products/…">`
 * because that is what makes a catalog work without JavaScript, but the preview
 * router is built with `createMemoryHistory({ initialEntries: ["/"] })`: it has
 * no browser history, it starts at `/`, and it moves only when the editor posts
 * `morph:storefront-preview-set-route`. A real anchor click is a full document
 * navigation, which tears the React tree down and remounts it at `/` — the home
 * page, not the product. That is true of both preview transports, so the click
 * was never testing navigation; it was testing an interaction the preview does
 * not implement. The href is still asserted, because that is the part the
 * published storefront depends on.
 */
test.describe.configure({ mode: "serial" });

test("opening the editor installs no catalog; the author's review installs it alone", async ({
  page,
}) => {
  await installCatalogByReview(page);
});

test("catalog routes render public products in the editor", async ({
  page,
}) => {
  // The interesting failures happen inside the preview iframe, where a thrown
  // loader shows up only as the Theme's own "temporarily unavailable" copy.
  // These forward what the frame actually said, so a failed run names a cause
  // instead of a missing element.
  page.on("pageerror", (error) => console.error("[pageerror]", error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[console]", msg.text());
  });

  await page.goto(editorAt("/products"), { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Sections", exact: true })).toBeVisible(
    { timeout: 45000 },
  );
  const preview = page.frameLocator("iframe").first();
  await expect(
    preview.getByRole("heading", { name: "Our collection" }),
  ).toBeVisible({ timeout: 45000 });

  // A card, by where it points. The trailing slash excludes the detail page's
  // back link (`/products`) and the navigation's "Shop all"
  // (`/collections/all`), so this matches product cards and nothing else.
  const card = preview.locator('a[href^="/products/"]').first();
  await expect(card).toBeVisible();
  const title = (await card.getByRole("heading").innerText()).trim();
  expect(title).not.toBe("");
  const handle = (await card.getAttribute("href"))!.slice("/products/".length);
  expect(handle).not.toBe("");

  // An image only if this product has one, asserted on the element either way:
  // a product without a thumbnail has to prove the placeholder, and one with a
  // thumbnail has to prove the bytes arrived.
  const image = card.locator("img");
  if (await image.count()) {
    await expect
      .poll(() =>
        image.first().evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
  } else {
    await expect(card.getByText("No image available")).toBeVisible();
  }

  await page
    .getByRole("spinbutton", { name: "Canvas zoom percentage" })
    .fill("60");
  await page
    .getByRole("spinbutton", { name: "Canvas zoom percentage" })
    .press("Enter");
  await page.screenshot({
    path: "test-results/catalog-editor.png",
    fullPage: true,
  });

  // The detail route, addressed the way the editor addresses it.
  await page.goto(editorAt(`/products/${handle}`), {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("heading", { name: "Sections", exact: true })).toBeVisible(
    { timeout: 45000 },
  );
  const detail = page.frameLocator("iframe").first();
  await expect(
    detail.getByRole("heading", { name: title, exact: true, level: 1 }),
  ).toBeVisible({ timeout: 45000 });
  await expect(detail.locator('a[href="/products"]')).toBeVisible();
  await page.screenshot({
    path: "test-results/catalog-detail.png",
    fullPage: true,
  });
});

/**
 * Reverse evidence for `assertServerFnSuccess`, from a real answer.
 *
 * The apply is asked for under a source generation no workspace has, so the
 * server refuses it as stale before reading or writing anything (the first
 * check in `applyReviewedStarterUpgrade`). The refusal comes back as HTTP 200,
 * and its body is the one the old text check `/"success":\s*false/` was run
 * against: that check passes on it, while the decoding check fails.
 */
test("a real refused apply answers 200 and fails the server-fn success check", async ({
  page,
}) => {
  await openEditor(page, editorAt("/"));
  const before = await workspace(page);
  const recordBefore = starterRecord();

  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      isServerFunctionCall(response.url(), "applyStorefrontStarterUpgrade"),
    { timeout: 60000 },
  );
  const clientResult = await page.evaluate(
    async ({ module, data }) => {
      const fns = await import(/* @vite-ignore */ module);
      return fns.applyStorefrontStarterUpgrade({ data });
    },
    {
      module: THEMES_MODULE,
      data: {
        ...themeScopeFromEditorPath(EDITOR_PATH!),
        expectedSourceGeneration: 2147483647,
        catalogDigest: "0".repeat(64),
      },
    },
  );
  const response = await answered;
  const body = await response.text();

  // A genuine business refusal, over HTTP 200.
  expect(response.status()).toBe(200);
  expect(clientResult).toMatchObject({
    success: false,
    error: "STARTER_UPGRADE_STALE",
  });
  expect(decodeServerFnResult(body)).toMatchObject({
    success: false,
    error: "STARTER_UPGRADE_STALE",
  });
  // The old check passes on it; the new one fails, naming only the code.
  expect(body).not.toMatch(/"success":\s*false/);
  expect(() => assertServerFnSuccess(body)).toThrow(
    "server function did not succeed (success=false, error=STARTER_UPGRADE_STALE)",
  );

  // Refused means nothing was written.
  expect(await workspace(page)).toEqual(before);
  expect(starterRecord()).toEqual(recordBefore);
});
