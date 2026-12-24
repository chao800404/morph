// @vitest-environment node
/**
 * A Theme page's content form, read and saved on the real D1 engine
 * (Miniflare) with every migration applied, for both frameworks, the Astro
 * one through the real `.astro` parser. The server functions the form calls
 * are replaced by the DAL methods they hand over to; everything the form is
 * drawn from, and every check of a save, is the real one.
 */
import { randomUUID } from "node:crypto";
import { env } from "cloudflare:workers";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";
import { readStorefrontPageContent } from "@/lib/storefront/service/storefront-page-content";
import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import { livePreviewPlatformFiles } from "@/lib/test-utils/live-preview-render";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";

const answer = async (write: () => Promise<unknown>) => {
  try {
    const data = await write();
    return data
      ? { success: true, message: "", data }
      : { success: false, message: "not found", error: "NOT_FOUND" };
  } catch (error) {
    return { success: false, message: (error as Error).message };
  }
};
vi.mock("@/server/storefront/storefront-themes.serverFn", () => ({
  ensureStorefrontThemeRouteTemplate: ({ data }: { data: never }) =>
    answer(async () => {
      const made = await storefrontThemeDal.ensureRouteTemplate(data);
      if (!made.ok) throw new Error(made.reason);
      return { ...made.template, createdByThisCall: made.createdByThisCall };
    }),
  updateStorefrontThemeSectionProps: ({ data }: { data: object }) =>
    answer(() =>
      storefrontThemeDal.updateSectionProps({
        ...data,
        createdBy: "author",
      } as never),
    ),
}));

import { changedPageContent, savePageContent } from "./theme-page-content-save";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
let parser: CoreAstroParser;
let storefrontId = "";
let themeId = "";
const NOW = "2026-12-24T00:00:00.000Z";

beforeAll(async () => {
  [harness, parser] = await Promise.all([
    openMigratedD1("theme-page-content"),
    startCoreAstroParser(),
  ]);
  (env as unknown as Record<string, unknown>)[parser.bindingName] =
    parser.binding;
}, 240_000);
afterAll(async () => {
  await Promise.all([harness?.dispose(), parser?.dispose()]);
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();

async function theme(
  framework: "astro" | null,
  files: readonly { path: string; content: string }[],
) {
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, framework, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', ?3, ?4, ?4)`,
    themeId,
    storefrontId,
    framework,
    NOW,
  );
  await run(
    `UPDATE storefronts SET active_theme_id = ?1 WHERE id = ?2`,
    themeId,
    storefrontId,
  );
  for (const file of files) {
    await run(
      `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      randomUUID(),
      storefrontId,
      themeId,
      file.path,
      file.content,
      NOW,
    );
  }
}

beforeEach(async () => {
  await run(`UPDATE storefronts SET deleted_at = ?1`, NOW);
  storefrontId = randomUUID();
  themeId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?3)`,
    storefrontId,
    `channel-${storefrontId}`,
    NOW,
  );
});

const shape = (page: Awaited<ReturnType<typeof readStorefrontPageContent>>) =>
  page?.sections.map((section) => [
    section.label,
    section.fields.map((field) => [
      field.key,
      field.definition.label,
      field.editable,
      field.value,
      field.stored,
    ]),
  ]);

const FIELDS = `export const contentFields = {
  heading: { type: "text", label: "Heading" },
  intro: { type: "textarea", label: "Introduction" },
} as const;\n`;

const ASTRO = [
  {
    path: "src/components/TeamIntro.astro",
    content:
      "---\nconst { heading, intro } = Astro.props;\n---\n<section><h2>{heading}</h2><p>{intro}</p></section>\n",
  },
  { path: "src/components/TeamIntro.fields.ts", content: FIELDS },
  { path: "src/components/Badge.astro", content: "<span>badge</span>\n" },
  {
    path: "src/pages/about.astro",
    content: `---
import { morph } from "@morph/sdk/astro";
import TeamIntro from "../components/TeamIntro.astro";
import Badge from "../components/Badge.astro";
const page = await morph.pages.get("/about");
const { teamIntro, closing } = page;
---
<Badge />
<TeamIntro {...teamIntro} />
<TeamIntro {...closing} heading="Fixed" />
`,
  },
  {
    path: "src/pages/fixed.astro",
    content: `---
import TeamIntro from "../components/TeamIntro.astro";
---
<TeamIntro heading="Written here" />
`,
  },
  { path: "src/pages/plain.astro", content: "<h1>Nothing declared</h1>\n" },
];

const START = [
  ...livePreviewPlatformFiles(),
  {
    path: "src/components/TeamIntro.tsx",
    content: `${FIELDS}export default function TeamIntro({ heading = "Our team", intro }) { return <section><h2>{heading}</h2><p>{intro}</p></section>; }\n`,
  },
  {
    path: "src/routes/about.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import TeamIntro from "../components/TeamIntro";
export const Route = createFileRoute("/about")({ component: About });
function About() {
  return <main><TeamIntro {...content("team-intro")} /></main>;
}
`,
  },
];

describe("a Theme page's content form", () => {
  it("is what an Astro page's components declare, and saves what was typed", async () => {
    await theme("astro", ASTRO);
    const page = (await readStorefrontPageContent("/about"))!;
    expect(page).toMatchObject({
      path: "/about",
      template: null,
      notice: null,
    });
    expect(shape(page)).toEqual([
      [
        "Team intro",
        [
          ["heading", "Heading", true, undefined, false],
          ["intro", "Introduction", true, undefined, false],
        ],
      ],
      [
        "Closing",
        [
          // The page passes its own heading after the content: code's.
          ["heading", "Heading", false, undefined, false],
          ["intro", "Introduction", true, undefined, false],
        ],
      ],
    ]);

    const changes = changedPageContent(page, {
      teamIntro: { heading: "Who we are" },
      closing: { heading: "Not sent", intro: "Come by" },
    });
    expect(await savePageContent(page, changes)).toEqual({ success: true });

    const after = (await readStorefrontPageContent("/about"))!;
    expect(after.template).not.toBeNull();
    expect(
      after.sections.flatMap((section) =>
        section.fields
          .filter((field) => field.stored)
          .map((field) => [section.id, field.key, field.value]),
      ),
    ).toEqual([
      ["teamIntro", "heading", "Who we are"],
      ["closing", "intro", "Come by"],
    ]);

    // The page as it was read first is no longer the page.
    expect(await savePageContent(page, changes)).toMatchObject({
      success: false,
    });
    // A cleared text is an empty text.
    expect(
      await savePageContent(
        after,
        changedPageContent(after, { closing: { intro: "" } }),
      ),
    ).toEqual({ success: true });
    const cleared = (await readStorefrontPageContent("/about"))!;
    expect(cleared.sections[1]!.fields[1]).toMatchObject({
      value: "",
      stored: true,
    });
  });

  it("is what a TanStack Start page's components declare, with the source's own words until changed", async () => {
    await theme(null, START);
    const page = (await readStorefrontPageContent("/about"))!;
    expect(shape(page)).toEqual([
      [
        "Team intro",
        [
          ["heading", "Heading", true, "Our team", false],
          ["intro", "Introduction", true, undefined, false],
        ],
      ],
    ]);
    expect(
      await savePageContent(
        page,
        changedPageContent(page, {
          "team-intro": { heading: "Our team", intro: "Twelve people" },
        }),
      ),
    ).toEqual({ success: true });
    expect(shape(await readStorefrontPageContent("/about"))).toEqual([
      [
        "Team intro",
        [
          ["heading", "Heading", true, "Our team", false],
          ["intro", "Introduction", true, "Twelve people", true],
        ],
      ],
    ]);
  });

  it("fills in a repeated field, from the rows the source starts with", async () => {
    await theme(
      null,
      START.map((file) =>
        file.path === "src/components/TeamIntro.tsx"
          ? {
              ...file,
              content: `export const contentFields = { members: { type: "array", label: "Members", fields: { name: { type: "text" } } } } as const;
export default function TeamIntro({ members = [{ name: "Ann" }] }) { return <ul>{members.map((member) => <li key={member.name}>{member.name}</li>)}</ul>; }\n`,
            }
          : file,
      ),
    );
    const page = (await readStorefrontPageContent("/about"))!;
    expect(shape(page)).toEqual([
      ["Team intro", [["members", "Members", true, [{ name: "Ann" }], false]]],
    ]);
    const members = [{ name: "Ann" }, { id: "morph-1", name: "Bo" }];
    expect(
      await savePageContent(
        page,
        changedPageContent(page, { "team-intro": { members } }),
      ),
    ).toEqual({ success: true });
    const after = (await readStorefrontPageContent("/about"))!;
    expect(after.sections[0]!.fields[0]!.value).toEqual([
      { id: expect.any(String), name: "Ann" },
      { id: "morph-1", name: "Bo" },
    ]);
  });

  it("has nothing to fill in where nothing is declared, and is no page of another address", async () => {
    await theme("astro", ASTRO);
    expect(await readStorefrontPageContent("/plain")).toMatchObject({
      sections: [],
      notice: null,
    });
    // Declared, but the page gives the component its own words.
    expect(await readStorefrontPageContent("/fixed")).toMatchObject({
      sections: [],
      notice: expect.stringContaining("does not read its content"),
    });
    expect(await readStorefrontPageContent("/missing")).toBeNull();
  });
});
