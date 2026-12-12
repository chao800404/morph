import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

import { EDITOR_PATH, previewFrame, saveEditedSource } from "./helpers";
import { editHero, openEditor, signedInPage } from "./native-acceptance";
import {
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
} from "./native-compat";
import {
  AUTHOR_BADGE_ALIAS,
  AUTHOR_BADGE_PATH,
  AUTHOR_BADGE_TEST_ID,
} from "../src/lib/storefront/compat/native-official-theme";

/**
 * Category A, design section 7 steps 1-2: Live Preview runs the Theme's own
 * `vite.config.ts`.
 *
 * On the seeded Starter, Code saves the author's own `vite.config.ts` and
 * `wrangler.jsonc`, a badge module, and a route that imports the badge
 * through the config's own `resolve.alias` and shows its own `define`. The
 * badge renders only when the author's config is the one the preview runs:
 * under Morph's platform config the import does not resolve.
 *
 * 1. The route shows the badge with the config's tag.
 * 2. Saving `vite.config.ts` in Code with a changed tag restarts the preview
 *    (no file sync applies a config), and the route shows the new tag.
 * 3. A Design text edit of the home page's hero shows in Live Preview, and
 *    the author's badge still shows the saved tag afterwards.
 *
 * Needs the Start preview runtime and the native build switched on
 * (`MORPH_NATIVE_START_BUILD=1` in `.dev.vars`); with it off the preview is
 * refused with `NATIVE_START_BUILD_UNAVAILABLE` and this test fails. On the
 * local sidecar transport the sidecar must also be started with
 * `MORPH_LOCAL_NATIVE_PREVIEW_TRUSTED=1` (in `.dev.vars`, or exported for the
 * runner, whose children inherit it); without it the preview is refused with
 * `NATIVE_PREVIEW_LOCAL_UNTRUSTED`, by design. Not
 * wired into a CI job yet. The container target verifies the exact title.
 */
const PREVIEW_RUNTIME = process.env.MORPH_E2E_PREVIEW_RUNTIME;

test.skip(!EDITOR_PATH, "Set E2E_EDITOR_PATH to a seeded editor store.");
test.skip(
  PREVIEW_RUNTIME !== "start",
  "The author's config runs only in the Start preview runtime.",
);

const scope = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
const ROUTE = "/author-config";
const ROUTE_PATH = `src/routes${ROUTE}.tsx`;

const ownViteConfig = (tag: string) => `import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig({
  resolve: {
    alias: {
      ${JSON.stringify(AUTHOR_BADGE_ALIAS)}: fileURLToPath(new URL("./${AUTHOR_BADGE_PATH}", import.meta.url)),
    },
  },
  define: {
    __AUTHOR_BUILD_TAG__: JSON.stringify(${JSON.stringify(tag)}),
  },
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
});
`;
const OWN_WRANGLER = `{
  // The author's own deployment config.
  "name": "author-config",
  "compatibility_date": "2025-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "main": "@tanstack/react-start/server-entry",
}
`;
const BADGE = `declare const __AUTHOR_BUILD_TAG__: string;

export function AuthorBadge() {
  return <p data-testid="${AUTHOR_BADGE_TEST_ID}">{__AUTHOR_BUILD_TAG__}</p>;
}
`;
const AUTHOR_ROUTE = `import { createFileRoute } from "@tanstack/react-router";
import { AuthorBadge } from "${AUTHOR_BADGE_ALIAS}";

export const Route = createFileRoute(${JSON.stringify(ROUTE)})({
  component: () => <AuthorBadge />,
});
`;
const OWN_PATHS = ["vite.config.ts", "wrangler.jsonc", AUTHOR_BADGE_PATH, ROUTE_PATH];

async function openRoute(page: Page, routePath: string) {
  const url = new URL(EDITOR_PATH!, "http://placeholder");
  url.searchParams.set("routePath", routePath);
  await page.goto(`${url.pathname}${url.search}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
}

/** Code, the editor's own way in, then a root file from its explorer. */
async function openInCode(page: Page, fileName: string) {
  await page.getByRole("button", { name: "Code", exact: true }).click();
  await expect(
    page
      .locator(".monaco-editor")
      .first()
      .or(page.getByText("Select a file from the explorer to begin editing.")),
  ).toBeVisible({ timeout: 30_000 });
  await page
    .locator("span.truncate", {
      hasText: new RegExp(`^${fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    })
    .first()
    .click();
}

test.describe("Live Preview runs the Theme's own vite.config", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(10 * 60_000);

  test.afterAll(async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const removed = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    await page.context().close();
  });

  test("renders the badge only the author's config produces, and restarts on a saved config", async ({
    page,
  }) => {
    const first = `author-config:${randomUUID()}`;
    const second = `author-config:${randomUUID()}`;

    await page.goto("/", { waitUntil: "domcontentloaded" });
    const cleared = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(cleared.success, JSON.stringify(cleared)).toBe(true);
    const saved = await writeThemeFiles(page, scope!, [
      { path: "vite.config.ts", content: ownViteConfig(first) },
      { path: "wrangler.jsonc", content: OWN_WRANGLER },
      { path: AUTHOR_BADGE_PATH, content: BADGE },
      { path: ROUTE_PATH, content: AUTHOR_ROUTE },
    ]);
    expect(saved.success, JSON.stringify(saved)).toBe(true);

    // 1. The author's alias resolves and its define is in effect.
    await openRoute(page, ROUTE);
    const badge = previewFrame(page).getByTestId(AUTHOR_BADGE_TEST_ID);
    await expect(badge).toHaveText(first, { timeout: 180_000 });

    // 2. Saved through Code: the editor restarts the preview, which runs the
    //    changed config.
    //    `vite.config.ts` is not a route, so the Pages panel has no "Open"
    //    button for it (A-1 E2E 0474bac timed out waiting for one): it is
    //    opened from Code's file explorer, where it sits at the root.
    await openInCode(page, "vite.config.ts");
    await saveEditedSource(page, "vite.config.ts", (source) =>
      source.replace(first, second),
    );
    await expect(
      previewFrame(page).getByTestId(AUTHOR_BADGE_TEST_ID),
    ).toHaveText(second, { timeout: 180_000 });

    // 3. One Design text edit on this own-config Theme: the home page's hero,
    //    which the Starter reads the official way (`morph.pages.get` through
    //    its content module, `@morph/sdk/start` underneath). `editHero` waits
    //    until Live Preview shows it. Then the author's config is still the
    //    one serving: its badge, with the saved tag, on its route.
    const heroText = `native-design-${randomUUID()}`;
    await openEditor(page);
    await editHero(page, heroText);
    await openRoute(page, ROUTE);
    await expect(
      previewFrame(page).getByTestId(AUTHOR_BADGE_TEST_ID),
    ).toHaveText(second, { timeout: 180_000 });
  });
});
