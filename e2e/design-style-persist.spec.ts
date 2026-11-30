import { expect, test } from "@playwright/test";
import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  openStylesTab,
  previewFrame,
} from "./helpers";

/**
 * A Design style edit has to be written, not only painted.
 *
 * Found on staging (2026-11-30): changing a selected element's Text colour
 * turned the canvas red at once, the write's server function answered 200, and
 * a reload brought the old colour back. A style edit that is applied to the
 * canvas and then not stored is worse than a refusal: the author sees the
 * change they asked for and publishes without it.
 *
 * This checks the whole path on the runner-owned store: select the hero
 * heading, set its Text colour, let the debounced save land, reload, and read
 * the colour the preview renders.
 */

test.skip(
  !EDITOR_PATH || !process.env.MORPH_E2E_STATE_DIR,
  "Needs the runner-owned throwaway store.",
);

const HERO = '[data-storefront-section-id="starter-hero"]';

const headingColour = async (page: import("@playwright/test").Page) => {
  const heading = previewFrame(page).locator(`${HERO} h1`).first();
  return heading.evaluate((el) => getComputedStyle(el).color);
};

test("a Text colour change is stored and survives a reload", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
  const heading = previewFrame(page).locator(`${HERO} h1`).first();
  await expect(heading).toBeVisible({ timeout: 90_000 });
  const before = await headingColour(page);
  expect(before).not.toBe("rgb(255, 0, 0)");

  await enableSelection(page);
  expect(await clickExposedElement(page, heading)).not.toBeNull();
  await openStylesTab(page);
  const colour = page.getByLabel("Text color value");
  await expect(colour).toBeVisible({ timeout: 15_000 });
  await colour.fill("#ff0000");
  await colour.press("Enter");

  // Painted at once.
  await expect.poll(() => headingColour(page), { timeout: 30_000 }).toBe(
    "rgb(255, 0, 0)",
  );
  // The write is debounced (300 ms) and then queued; give it room to land and
  // to be answered before the reload decides what "stored" means.
  await page.waitForTimeout(3_000);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
  await expect
    .poll(() => headingColour(page).catch(() => "not-rendered"), {
      timeout: 90_000,
      message: "after a reload: the hero heading keeps the colour that was set",
    })
    .toBe("rgb(255, 0, 0)");
});
