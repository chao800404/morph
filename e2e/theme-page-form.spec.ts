import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { execLocalD1, queryLocalD1 } from "./helpers/editor-writes-paused";

/**
 * A page of the Theme, filled in from the dashboard's Pages list: the form is
 * what the page's components declare, and a save is there when it is opened
 * again.
 *
 * The page and its component are written into the workspace of the active
 * Theme as a Code save leaves them, and removed again with the Document the
 * form created. Nothing here publishes.
 */

let STOREFRONT_ID = "";
let THEME_ID = "";
const PATH = "/e2e-page-form";
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

const FILES = {
  "src/components/E2eTeam.tsx": `export const contentFields = {
  heading: { type: "text", label: "Heading" },
  intro: { type: "textarea", label: "Introduction" },
  photo: { type: "image", label: "Photo" },
  members: { type: "array", label: "Members", fields: { name: { type: "text", label: "Name" } } },
} as const;
type Props = { heading?: string; intro?: string; photo?: string; members?: { name: string }[] };
export default function E2eTeam({ heading = "Our team", intro, photo, members = [{ name: "Ann" }] }: Props) {
  return <section><h2>{heading}</h2><p>{intro}</p><img src={photo} alt="" />{members.map((member) => <b key={member.name}>{member.name}</b>)}</section>;
}
`,
  "src/routes/e2e-page-form.tsx": `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import E2eTeam from "../components/E2eTeam";
export const Route = createFileRoute("${PATH}")({ component: Page });
function Page() {
  return <main><E2eTeam {...content("team-intro")} /></main>;
}
`,
};

function leaveFiles(files: Readonly<Record<string, string>>) {
  const now = quote(new Date().toISOString());
  const paths = Object.keys(FILES).map(quote).join(", ");
  execLocalD1(
    [
      `DELETE FROM storefront_theme_files WHERE theme_id = ${quote(THEME_ID)} AND path IN (${paths});`,
      ...Object.entries(files).map(
        ([path, content]) =>
          `INSERT INTO storefront_theme_files
             (id, storefront_id, theme_id, path, content, mime_type, is_entry, version, created_at, updated_at)
           VALUES (${quote(randomUUID())}, ${quote(STOREFRONT_ID)}, ${quote(THEME_ID)},
             ${quote(path)}, ${quote(content)}, 'text/typescript', 0, 1, ${now}, ${now});`,
      ),
      `UPDATE storefront_themes SET source_generation = source_generation + 1 WHERE id = ${quote(THEME_ID)};`,
    ].join("\n"),
  );
}

function removeDocument() {
  const owned = `SELECT id FROM storefront_theme_templates WHERE theme_id = ${quote(THEME_ID)} AND route_path = ${quote(PATH)}`;
  execLocalD1(
    `DELETE FROM storefront_theme_template_revisions WHERE template_id IN (${owned});
     DELETE FROM storefront_theme_templates WHERE theme_id = ${quote(THEME_ID)} AND route_path = ${quote(PATH)};`,
  );
}

test.beforeAll(() => {
  const [storefront] = queryLocalD1<{ id: string; themeId: string | null }>(
    `SELECT id, active_theme_id AS themeId FROM storefronts
      WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
  );
  STOREFRONT_ID = storefront?.id ?? "";
  THEME_ID = storefront?.themeId ?? "";
  expect(THEME_ID, "the storefront has an active Theme").not.toBe("");
  leaveFiles(FILES);
});

test.afterAll(() => {
  removeDocument();
  leaveFiles({});
});

async function openForm(page: Page) {
  await page.goto("/dashboard/pages?q=e2e-page", {
    waitUntil: "domcontentloaded",
  });
  // The list is drawn by the server first; a click before the page is ready
  // for one does nothing. One that opened the form is not made again, however
  // late the address follows: the form covers the list.
  await expect(async () => {
    if (!page.url().includes("themePage=")) {
      await page
        .getByRole("cell", { name: PATH, exact: true })
        .click({ timeout: 2_000 });
    }
    await expect(page).toHaveURL(/themePage=/, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  const form = page.getByTestId("theme-page-content");
  await expect(form).toBeVisible({ timeout: 60_000 });
  return form;
}

test("a Theme page is filled in by the fields its components declare", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  let form = await openForm(page);
  await expect(form.getByRole("heading", { name: "Team intro" })).toBeVisible();
  const heading = form.getByRole("textbox", { name: "Heading" });
  await expect(heading).toHaveValue("Our team");
  await heading.fill("Who we are");
  await form.getByRole("textbox", { name: "Introduction" }).fill("Two people");
  await form.getByRole("button", { name: "Add" }).click();
  await form.getByRole("textbox", { name: "Name" }).last().fill("Bo");
  await testInfo.attach("form", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  // The development server's Devtools badge covers the right of the button.
  await page
    .getByRole("button", { name: "Save", exact: true })
    .click({ position: { x: 8, y: 8 } });
  await expect(form).toBeHidden({ timeout: 30_000 });
  await page.waitForURL(
    (url) =>
      url.pathname === "/dashboard/pages" && !url.searchParams.has("themePage"),
  );

  form = await openForm(page);
  await expect(form.getByRole("textbox", { name: "Heading" })).toHaveValue(
    "Who we are",
  );
  await expect(form.getByRole("textbox", { name: "Introduction" })).toHaveValue(
    "Two people",
  );
  const names = form.getByRole("textbox", { name: "Name" });
  await expect(names).toHaveCount(2);
  await expect(names.first()).toHaveValue("Ann");
  await expect(names.last()).toHaveValue("Bo");
});
