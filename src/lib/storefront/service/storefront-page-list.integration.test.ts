// @vitest-environment node
/**
 * The dashboard's Pages list on the real D1 engine (Miniflare) with every
 * migration applied: the active Theme's own pages and the CMS Pages are one
 * list, and each page of it holds exactly the rows that place names.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { listStorefrontPageRows } from "./storefront-page-list";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
let storefrontId = "";
let themeId = "";
const at = (day: number) =>
  `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;

beforeAll(async () => {
  harness = await openMigratedD1("storefront-page-list");
}, 240_000);
afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();

const addFile = (path: string, day: number, content = "") =>
  run(
    `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    randomUUID(),
    storefrontId,
    themeId,
    path,
    content,
    at(day),
  );

async function addCmsPage(title: string, handle: string, day: number) {
  const id = randomUUID();
  await run(
    `INSERT INTO storefront_pages (id, storefront_id, title, handle, status, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'draft', 'author', ?5, ?5)`,
    id,
    storefrontId,
    title,
    handle,
    at(day),
  );
  return id;
}

async function publish(paths: string[], legacy = false) {
  const revisionId = randomUUID();
  const buildId = randomUUID();
  const releaseId = randomUUID();
  const files = paths.map((path) => ({ path }));
  await run(
    `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, snapshot, source_manifest, created_at, updated_at)
     VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?6)`,
    revisionId,
    storefrontId,
    themeId,
    JSON.stringify(legacy ? files : []),
    legacy ? null : JSON.stringify({ version: 1, algorithm: "sha256", files }),
    at(1),
  );
  await run("PRAGMA defer_foreign_keys = ON");
  await harness.d1.batch([
    harness.d1.prepare("PRAGMA defer_foreign_keys = ON"),
    harness.d1
      .prepare(
        `INSERT INTO storefront_theme_builds (id, storefront_id, theme_id, source_revision_id, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'succeeded', ?5, ?5)`,
      )
      .bind(buildId, storefrontId, themeId, revisionId, at(1)),
    harness.d1
      .prepare(
        `INSERT INTO storefront_releases (id, storefront_id, theme_id, source_revision_id, theme_build_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      )
      .bind(releaseId, storefrontId, themeId, revisionId, buildId, at(1)),
    harness.d1
      .prepare(`UPDATE storefronts SET active_release_id = ?1 WHERE id = ?2`)
      .bind(releaseId, storefrontId),
  ]);
}

const list = (
  options: Partial<Parameters<typeof listStorefrontPageRows>[0]> = {},
) =>
  listStorefrontPageRows({
    sortBy: "title",
    sortOrder: "asc",
    page: 1,
    limit: 20,
    ...options,
  });

beforeEach(async () => {
  // One store per deployment: the list reads the first one there is.
  await run(`UPDATE storefronts SET deleted_at = ?1`, at(1));
  storefrontId = randomUUID();
  themeId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?3)`,
    storefrontId,
    `channel-${storefrontId}`,
    at(1),
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, framework, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 'astro', ?3, ?3)`,
    themeId,
    storefrontId,
    at(1),
  );
  await run(
    `UPDATE storefronts SET active_theme_id = ?1 WHERE id = ?2`,
    themeId,
    storefrontId,
  );
});

describe("listStorefrontPageRows", () => {
  it("lists an Astro Theme's own pages, and no endpoint, private or other file", async () => {
    await addFile("src/pages/index.astro", 2);
    await addFile("src/pages/about-us.astro", 3);
    await addFile("src/pages/works/index.astro", 4);
    await addFile("src/pages/works/[slug].astro", 5);
    await addFile("src/pages/api/contact.ts", 6);
    await addFile("src/pages/_draft.astro", 7);
    await addFile("src/components/Hero.astro", 8);
    await publish(["src/pages/index.astro", "src/components/Hero.astro"]);

    const { pages, total } = await list();
    expect(total).toBe(4);
    expect(
      pages.map((row) =>
        row.kind === "theme"
          ? [row.title, row.path, row.dynamic, row.status, row.updatedAt]
          : row,
      ),
    ).toEqual([
      ["About us", "/about-us", false, "draft", at(3)],
      ["Home", "/", false, "published", at(2)],
      ["Works", "/works", false, "draft", at(4)],
      ["Works / [slug]", "/works/[slug]", true, "draft", at(5)],
    ]);
    expect(pages[0]).toMatchObject({ storefrontId, themeId });
  });

  it("reads a TanStack Start Theme's pages by Start's own file convention", async () => {
    await run(
      `UPDATE storefront_themes SET framework = NULL WHERE id = ?1`,
      themeId,
    );
    const page = (path: string) =>
      `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${path}")({ component: Page });\nfunction Page() { return null; }\n`;
    await addFile("src/routes/__root.tsx", 2, "export const Route = {};");
    await addFile("src/routes/index.tsx", 2, page("/"));
    await addFile(
      "src/routes/products/$handle.tsx",
      3,
      page("/products/$handle"),
    );
    await publish(["src/routes/index.tsx"], true);

    const { pages } = await list();
    expect(
      pages.map((row) => row.kind === "theme" && [row.path, row.status]),
    ).toEqual([
      ["/", "published"],
      ["/products/$handle", "draft"],
    ]);
  });

  it("gives a dynamic page the pages it stands for", async () => {
    const mapped = (file: string) =>
      `---\nimport items from "../../data/${file}.json";\nexport function getStaticPaths() { return items.map((item) => ({ params: { slug: item.slug } })); }\n---\n<h1>x</h1>\n`;
    await addFile("src/pages/blog/[slug].astro", 2, "<h1>x</h1>");
    await addFile("src/pages/news/[slug].astro", 2, mapped("missing"));
    await addFile("src/pages/notes/[slug].astro", 2, mapped("notes"));
    await addFile("src/pages/works/[slug].astro", 2, mapped("notes"));
    await addFile(
      "src/data/notes.json",
      2,
      JSON.stringify([{ slug: "oak", title: "Oak house" }]),
    );
    await addFile(
      "src/morph/collections.ts",
      2,
      `export const collections = { works: { label: "Works", path: "/works/[slug]", fields: { title: { type: "text" } } } };`,
    );
    const { pages } = await list();
    expect(
      pages.map((row) => row.kind === "theme" && [row.path, row.children]),
    ).toEqual([
      ["/blog/[slug]", undefined],
      ["/news/[slug]", undefined],
      [
        "/notes/[slug]",
        {
          source: "file",
          file: "src/data/notes.json",
          pages: [{ path: "/notes/oak", title: "Oak house" }],
        },
      ],
      [
        "/works/[slug]",
        { source: "collection", collection: "works", label: "Works" },
      ],
    ]);
  });

  it("pages, sorts and searches Theme pages and CMS Pages as one list", async () => {
    await addFile("src/pages/index.astro", 2);
    await addFile("src/pages/blog.astro", 9);
    await addFile("src/pages/works.astro", 12);
    for (const [title, handle, day] of [
      ["Alpha", "alpha", 3],
      ["Care guide", "care", 5],
      ["Shipping", "shipping", 7],
      ["Zebra", "zebra", 11],
    ] as const)
      await addCmsPage(title, handle, day);

    const all = [
      "Alpha",
      "Blog",
      "Care guide",
      "Home",
      "Shipping",
      "Works",
      "Zebra",
    ];
    for (const limit of [1, 2, 3, 20]) {
      const seen: string[] = [];
      for (let page = 1; page <= Math.ceil(7 / limit) + 1; page += 1) {
        const result = await list({ page, limit });
        expect(result.total).toBe(7);
        expect(result.pages.length).toBeLessThanOrEqual(limit);
        seen.push(...result.pages.map((row) => row.title));
      }
      expect(seen).toEqual(all);
    }
    expect(
      (
        await list({ sortBy: "updatedAt", sortOrder: "desc", limit: 3 })
      ).pages.map((row) => row.title),
    ).toEqual(["Works", "Zebra", "Blog"]);

    const found = await list({ query: "BLOG" });
    expect(found.pages.map((row) => row.title)).toEqual(["Blog"]);
    expect(found.total).toBe(1);
  });

  it("lists the CMS Pages of a store without a Theme", async () => {
    await run(
      `UPDATE storefronts SET active_theme_id = NULL WHERE id = ?1`,
      storefrontId,
    );
    const id = await addCmsPage("About", "about", 3);
    expect((await list()).pages).toEqual([
      {
        kind: "cms",
        id,
        title: "About",
        handle: "about",
        status: "draft",
        updatedAt: at(3),
      },
    ]);
  });
});
