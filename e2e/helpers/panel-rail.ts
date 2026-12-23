import type { Page } from "@playwright/test";

export async function openPagesPanel(page: Page) {
  const pages = page.getByRole("button", { name: "Pages", exact: true });
  if ((await pages.getAttribute("aria-pressed")) !== "true") {
    await pages.click();
  }
}
