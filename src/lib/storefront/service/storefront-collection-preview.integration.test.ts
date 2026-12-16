// @vitest-environment node
/**
 * The draft collection entries a Live Preview reads (collections v1 design,
 * B2 "Live Preview 讀草稿", B3 "Live Preview 遇到破壞性 schema"), on the real
 * D1 engine (Miniflare).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import { createThemePreviewContentSnapshot } from "../compiler/theme-preview-content";
import { storefrontCollectionDraftDal } from "../dal/storefront-collection-draft.dal";
import {
  applyPreviewMediaUrls,
  collectPreviewMediaAssetIds,
} from "../preview-media-references";
import { readDraftCollections } from "./storefront-collection-preview";
import { storefrontCollectionService as service } from "./storefront-collection.service";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-collection-preview");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();

let storefrontId = "";
let themeId = "";

beforeEach(async () => {
  storefrontId = randomUUID();
  themeId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?4, ?4)`,
    storefrontId,
    `channel-${storefrontId}`,
    themeId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 1, ?3, ?3)`,
    themeId,
    storefrontId,
    NOW,
  );
});

/** Saves the workspace draft of the declaration, as a Code save would. */
async function declare(source: string | null) {
  await run(
    "DELETE FROM storefront_theme_files WHERE theme_id = ?1 AND path = ?2",
    themeId,
    COLLECTIONS_DECLARATION_PATH,
  );
  if (source !== null) {
    await run(
      `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      randomUUID(),
      storefrontId,
      themeId,
      COLLECTIONS_DECLARATION_PATH,
      source,
      NOW,
    );
  }
  await run(
    "UPDATE storefront_themes SET source_generation = source_generation + 1 WHERE id = ?1",
    themeId,
  );
}

const CASES = `cases: { label: "案例", fields: {
  title: { type: "text", label: "標題" },
  cover: { type: "image", label: "封面" },
  summary: { type: "textarea", label: "摘要" },
} },`;
const NEWS = `news: { label: "News", fields: { title: { type: "text" } } },`;
const file = (...collections: string[]) =>
  `export const collections = {\n${collections.join("\n")}\n};\n`;

const create = (
  collection: string,
  slug: string,
  data: Record<string, unknown>,
  publish = false,
) =>
  service.createItem(storefrontId, {
    collection,
    slug,
    data: data as never,
    publish,
    createdBy: "merchant",
  });

const save = (
  id: string,
  slug: string,
  data: Record<string, unknown>,
  expectedDraftVersion: number,
) =>
  service.saveItem(storefrontId, {
    id,
    slug,
    data: data as never,
    publish: false,
    expectedDraftVersion,
    confirmSlugChange: false,
    createdBy: "merchant",
  });

const drafts = (theme = themeId) =>
  readDraftCollections(
    { storefrontId, themeId: theme },
    {
      overview: (id) => service.overview(id),
      listDraftEntries: (id) => storefrontCollectionDraftDal.listDraftEntries(id),
    },
  );

describe("the draft collections of a Live Preview", () => {
  it("holds a key for every declared collection, empty when it has no item, and none without a declaration", async () => {
    expect(await drafts()).toEqual({});
    await declare(file(CASES, NEWS));
    expect(await drafts()).toEqual({ cases: [], news: [] });
  });

  it("reads every item's current draft: never published, published with a newer draft, and unpublished", async () => {
    await declare(file(CASES, NEWS));
    await create("cases", "案例二", { title: "Never published" });
    const live = await create("cases", "a", { title: "Published" }, true);
    await save(live.id, "a", { title: "Edited after publish" }, 1);
    const off = await create("cases", "off", { title: "Taken down" }, true);
    await service.unpublishItem(storefrontId, {
      id: off.id,
      archive: false,
      expectedDraftVersion: 1,
      createdBy: "merchant",
    });
    await create("news", "n", { title: "News" });

    const collections = await drafts();
    expect(collections?.news).toEqual([{ slug: "n", data: { title: "News" } }]);
    expect(
      [...(collections?.cases ?? [])].sort((a, b) =>
        a.slug < b.slug ? -1 : 1,
      ),
    ).toEqual([
      { slug: "a", data: { title: "Edited after publish" } },
      { slug: "off", data: { title: "Taken down" } },
      { slug: "案例二", data: { title: "Never published" } },
    ]);
  });

  it("leaves out an archived item", async () => {
    await declare(file(CASES, NEWS));
    const gone = await create("cases", "gone", { title: "Gone" });
    await create("cases", "kept", { title: "Kept" });
    await service.unpublishItem(storefrontId, {
      id: gone.id,
      archive: true,
      expectedDraftVersion: 1,
      createdBy: "merchant",
    });
    expect(await drafts()).toEqual({
      cases: [{ slug: "kept", data: { title: "Kept" } }],
      news: [],
    });
  });

  it("projects by the workspace declaration: a field it no longer declares is not read", async () => {
    await declare(file(CASES));
    await create("cases", "a", { title: "A" });
    // `summary` holds no value, so removing it is compatible.
    await declare(
      file(`cases: { label: "案例", fields: { title: { type: "text" } } },`),
    );
    expect(await drafts()).toEqual({
      cases: [{ slug: "a", data: { title: "A" } }],
    });
  });

  it("refuses only the collection whose declaration breaks its stored items; the others stay readable", async () => {
    await declare(file(CASES, NEWS));
    await create("cases", "a", { title: "A", summary: "S" });
    await create("news", "n", { title: "News" });
    await declare(
      file(
        `cases: { label: "案例", fields: { title: { type: "number" } } },`,
        NEWS,
      ),
    );
    const collections = await drafts();
    // No key: the read is refused, never answered empty or by the old fields.
    expect(collections).toEqual({
      news: [{ slug: "n", data: { title: "News" } }],
    });
    // Changing the declaration back restores it.
    await declare(file(CASES, NEWS));
    expect((await drafts())?.cases).toEqual([
      { slug: "a", data: { title: "A", summary: "S" } },
    ]);
  });

  it("leaves out a collection declared wrongly, one the Theme removed, and all of them when the file cannot be parsed", async () => {
    await declare(file(CASES, NEWS));
    await create("cases", "a", { title: "A" });
    await create("news", "n", { title: "News" });
    await declare(
      file(CASES, `news: { label: "News", fields: { body: { type: "richtext" } } },`),
    );
    expect(Object.keys((await drafts()) ?? {})).toEqual(["cases"]);
    await declare(file(NEWS));
    expect(Object.keys((await drafts()) ?? {})).toEqual(["news"]);
    await declare("export const collections = {");
    expect(await drafts()).toEqual({});
  });

  it("holds no collection data for a Theme that is not the storefront's own", async () => {
    await declare(file(CASES));
    await create("cases", "a", { title: "A" });
    expect(await drafts(randomUUID())).toBeNull();
  });

  it("names a draft entry's library media, so the snapshot's media signing covers it", async () => {
    await declare(file(CASES));
    const assetId = "11111111-1111-4111-8111-111111111111";
    await create("cases", "a", {
      title: "A",
      cover: {
        src: {
          source: "asset",
          mediaType: "image",
          assetId,
          url: `/assets/${assetId}.png`,
        },
        alt: "Cover",
      },
    });
    const snapshot = await createThemePreviewContentSnapshot({
      templates: [],
      pages: [],
      collections: await drafts(),
    });
    expect([...collectPreviewMediaAssetIds(snapshot)]).toEqual([assetId]);
    const signed = applyPreviewMediaUrls(
      snapshot,
      new Map([[assetId, "https://cms.example/_preview-media/signed"]]),
    );
    expect(JSON.stringify(signed.collections)).toContain(
      "https://cms.example/_preview-media/signed",
    );
    expect(JSON.stringify(signed.collections)).not.toContain("/assets/");
  });
});
