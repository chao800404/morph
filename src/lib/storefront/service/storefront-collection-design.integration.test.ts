// @vitest-environment node
/**
 * The Design write of one collection entry (collections v1 design §1 B1
 * "同一畫面上怎麼區分兩種寫入", §5 step 7), on the real D1 engine: the server
 * derives the collection and the slug from the page itself, checks every
 * sent field against the page's provenance, and writes the item's draft
 * through the admin's own batch. It never falls back to a page write.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import type { CollectionEntryAnalysis } from "../ast/collection-entry-provenance";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import type {
  CollectionRouteReading,
  ReadCollectionRoute,
} from "../collections/collection-route-reading";
import {
  COLLECTION_ENTRY_UNPROVEN,
  COLLECTION_FIELD_UNPROVEN,
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_READ_ONLY,
  COLLECTION_SOURCE_STALE,
  COLLECTION_THEME_NOT_ACTIVE,
  collectionWriteErrorCode,
} from "../collections/collection-write-errors";
import { storefrontCollectionItemDal as dal } from "../dal/storefront-collection-item.dal";
import {
  CollectionRefusal,
  storefrontCollectionService as service,
} from "./storefront-collection.service";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-collection-design");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();
const first = <T>(sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .first<T>();
const count = async (sql: string, ...args: unknown[]) =>
  (await first<{ n: number }>(sql, ...args))!.n;

let storefrontId = "";
let themeId = "";

const DECLARATION = `export const collections = {
  cases: {
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題" },
      summary: { type: "textarea", label: "摘要" },
      year: { type: "number", label: "年份" },
    },
  },
};
`;

async function declare(source: string) {
  await run(
    "DELETE FROM storefront_theme_files WHERE theme_id = ?1 AND path = ?2",
    themeId,
    COLLECTIONS_DECLARATION_PATH,
  );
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
  await run(
    "UPDATE storefront_themes SET source_generation = source_generation + 1 WHERE id = ?1",
    themeId,
  );
}

const generation = async () =>
  (await first<{ g: number }>(
    "SELECT source_generation AS g FROM storefront_themes WHERE id = ?1",
    themeId,
  ))!.g;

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
  await declare(DECLARATION);
});

const create = (slug: string, data: Record<string, unknown>, publish = false) =>
  service.createItem(storefrontId, {
    collection: "cases",
    slug,
    data: data as never,
    publish,
    createdBy: "merchant",
  });

/** What the page's source proves, as the theme DAL would read it. */
function analysisOf(
  fields: readonly string[] | null,
  extra: Partial<CollectionEntryAnalysis> = {},
): CollectionEntryAnalysis {
  return {
    routeFile: "src/pages/works/[slug].astro",
    entry: fields ? { collection: "cases", param: "slug" } : null,
    fields: fields ?? [],
    jsonFiles: [],
    uses: [],
    ...extra,
  };
}

/** A route reader that answers `/works/<slug>` at the stored generation. */
function reader(
  fields: readonly string[] | null = ["title", "year"],
  override?: (
    input: Parameters<ReadCollectionRoute>[0],
  ) => CollectionRouteReading | null,
  extra: Partial<CollectionEntryAnalysis> = {},
): {
  readRoute: ReadCollectionRoute;
  calls: Parameters<ReadCollectionRoute>[0][];
} {
  const calls: Parameters<ReadCollectionRoute>[0][] = [];
  return {
    calls,
    readRoute: async (input) => {
      calls.push(input);
      const overridden = override?.(input);
      if (overridden) return overridden;
      const stored = await generation();
      if (stored !== input.expectedSourceGeneration) {
        return { status: "stale", sourceGeneration: stored };
      }
      const slug = decodeURIComponent(
        input.routePath.replace(/^\/works\//, "").replace(/\/$/, ""),
      );
      return {
        status: "read",
        sourceGeneration: stored,
        routeFile: "src/pages/works/[slug].astro",
        params: { slug },
        analysis: analysisOf(fields, extra),
      };
    },
  };
}

async function refusal(action: Promise<unknown>): Promise<CollectionRefusal> {
  try {
    await action;
  } catch (error) {
    if (error instanceof CollectionRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const write = async (
  routePath: string,
  fields: Record<string, unknown>,
  expectedDraftVersion: number,
  ports = reader(),
  overrides: Partial<{
    themeId: string;
    expectedSourceGeneration: number;
  }> = {},
) =>
  service.updateItemFields(
    storefrontId,
    {
      themeId: overrides.themeId ?? themeId,
      routePath,
      expectedSourceGeneration:
        overrides.expectedSourceGeneration ?? (await generation()),
      fields: fields as never,
      expectedDraftVersion,
      createdBy: "designer",
    },
    ports,
  );

const revisions = (itemId: string) =>
  count(
    "SELECT COUNT(*) AS n FROM storefront_collection_item_revisions WHERE item_id = ?1",
    itemId,
  );

describe("what Design reads for a page of one entry", () => {
  it("answers the entry, its item and the fields the page proves, in the declaration's order", async () => {
    const a = await create("a", { title: "A", summary: "S", year: 2024 });
    const read = await service.designEntry(
      storefrontId,
      {
        themeId,
        routePath: "/works/a",
        expectedSourceGeneration: await generation(),
      },
      reader(["year", "title"], undefined, {
        jsonFiles: ["src/data/cases.json"],
        uses: [
          {
            start: 1,
            end: 2,
            position: "text",
            value: { kind: "unknown", reason: "one of many", related: true },
          },
          {
            start: 3,
            end: 4,
            position: "text",
            value: { kind: "unknown", reason: "one of many", related: true },
          },
          {
            start: 5,
            end: 6,
            position: "text",
            value: { kind: "unknown", reason: "a page field" },
          },
        ],
      }),
    );
    expect(read).toMatchObject({
      status: "read",
      sourceGeneration: await generation(),
      routeFile: "src/pages/works/[slug].astro",
      jsonFiles: ["src/data/cases.json"],
      codeOnly: ["one of many"],
      entry: {
        collection: "cases",
        label: "案例",
        slug: "a",
        writable: true,
        readOnlyReason: null,
        item: {
          id: a.id,
          version: a.version,
          status: "draft",
          // Only the fields the page proves; `summary` is not shown here.
          data: { title: "A", year: 2024 },
        },
      },
    });
    if (read.status !== "read" || !read.entry) throw new Error("no entry");
    expect(read.entry.fields.map((field) => field.key)).toEqual([
      "title",
      "year",
    ]);
    expect(read.entry.fields[0]!.definition).toMatchObject({
      type: "text",
      label: "標題",
    });
  });

  it("the slug is compared as the admin stores it: NFC, case folded", async () => {
    const two = await create("案例二", { title: "二" });
    const read = await service.designEntry(
      storefrontId,
      {
        themeId,
        routePath: `/works/${encodeURIComponent("案例二")}/`,
        expectedSourceGeneration: await generation(),
      },
      reader(),
    );
    expect(read).toMatchObject({
      status: "read",
      entry: { slug: "案例二", item: { id: two.id } },
    });
  });

  it("no item at the slug is an entry with no item, never another item", async () => {
    await create("a", { title: "A" });
    const read = await service.designEntry(
      storefrontId,
      {
        themeId,
        routePath: "/works/missing",
        expectedSourceGeneration: await generation(),
      },
      reader(),
    );
    expect(read).toMatchObject({
      status: "read",
      entry: { slug: "missing", item: null },
    });
  });

  it("a page that proves no entry has none; a stale generation is said", async () => {
    await create("a", { title: "A" });
    expect(
      await service.designEntry(
        storefrontId,
        {
          themeId,
          routePath: "/works/a",
          expectedSourceGeneration: await generation(),
        },
        reader(null),
      ),
    ).toMatchObject({ status: "read", entry: null });
    expect(
      await service.designEntry(
        storefrontId,
        { themeId, routePath: "/works/a", expectedSourceGeneration: 1 },
        reader(),
      ),
    ).toEqual({ status: "stale", sourceGeneration: await generation() });
  });

  it("another Theme than the storefront's active one reads no entry", async () => {
    await create("a", { title: "A" });
    const other = randomUUID();
    await run(
      `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
       VALUES (?1, ?2, 'Other', 7, ?3, ?3)`,
      other,
      storefrontId,
      NOW,
    );
    const read = await service.designEntry(
      storefrontId,
      { themeId: other, routePath: "/works/a", expectedSourceGeneration: 7 },
      reader(["title"], () => ({
        status: "read",
        sourceGeneration: 7,
        routeFile: "src/pages/works/[slug].astro",
        params: { slug: "a" },
        analysis: analysisOf(["title"]),
      })),
    );
    expect(read).toMatchObject({ status: "read", entry: null });
    if (read.status !== "read") throw new Error("not read");
    expect(read.entryNotice).toMatch(/active Theme/);
  });
});

describe("the Design write of one entry", () => {
  it("writes a new draft revision of that item only", async () => {
    const a = await create(
      "a",
      { title: "A", summary: "kept", year: 2024 },
      true,
    );
    const b = await create("b", { title: "B", year: 2020 }, true);
    const pagesBefore = await count(
      "SELECT COUNT(*) AS n FROM storefront_page_revisions",
    );
    const templatesBefore = await count(
      "SELECT COUNT(*) AS n FROM storefront_theme_template_revisions",
    );
    const ports = reader();

    const saved = await write("/works/a", { title: "A2" }, a.version, ports);

    expect(saved).toEqual({ id: a.id, version: a.version + 1 });
    // The server read the page itself, for the Theme and generation sent.
    expect(ports.calls).toEqual([
      {
        storefrontId,
        themeId,
        routePath: "/works/a",
        expectedSourceGeneration: await generation(),
      },
    ]);
    const after = (await dal.findItem(a.id, storefrontId))!;
    // The fields not sent are kept, the page's unproven ones included.
    expect(after.data).toEqual({ title: "A2", summary: "kept", year: 2024 });
    expect(after.version).toBe(a.version + 1);
    expect(after.slug).toBe("a");
    // A draft: what is marked as published stays the revision it was.
    expect(after.status).toBe("published");
    expect(after.published?.version).toBe(a.version);
    expect(after.hasUnpublishedChanges).toBe(true);
    expect(
      await first<{ by: string }>(
        "SELECT created_by AS by FROM storefront_collection_item_revisions WHERE item_id = ?1 AND version = ?2",
        a.id,
        a.version + 1,
      ),
    ).toEqual({ by: "designer" });
    expect(await revisions(a.id)).toBe(2);
    // Item `b` and every page Document are as they were.
    expect(await revisions(b.id)).toBe(1);
    expect((await dal.findItem(b.id, storefrontId))!.data).toEqual({
      title: "B",
      year: 2020,
    });
    expect(
      await count("SELECT COUNT(*) AS n FROM storefront_page_revisions"),
    ).toBe(pagesBefore);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM storefront_theme_template_revisions",
      ),
    ).toBe(templatesBefore);
  });

  it("`null` unsets a proven field", async () => {
    const a = await create("a", { title: "A", year: 2024 });
    await write("/works/a", { year: null }, a.version);
    expect((await dal.findItem(a.id, storefrontId))!.data).toEqual({
      title: "A",
    });
  });

  const unchanged = async (id: string, version: number) => {
    expect(await revisions(id)).toBe(1);
    expect((await dal.findItem(id, storefrontId))!.version).toBe(version);
  };

  it("refuses a field the page does not prove, though the collection declares it", async () => {
    const a = await create("a", { title: "A", summary: "S" });
    const refused = await refusal(
      write("/works/a", { title: "A2", summary: "S2" }, a.version),
    );
    expect(refused.code).toBe(COLLECTION_FIELD_UNPROVEN);
    expect(refused.errors).toHaveProperty("summary");
    // Nothing of the write is kept, the proven field included.
    await unchanged(a.id, a.version);
  });

  it("refuses a field the page proves but the declaration no longer has", async () => {
    const a = await create("a", { title: "A" });
    const refused = await refusal(
      write("/works/a", { subtitle: "x" }, a.version, reader(["subtitle"])),
    );
    expect(refused.code).toBe("INVALID_FIELD");
    await unchanged(a.id, a.version);
  });

  it("refuses a value the field does not accept", async () => {
    const a = await create("a", { title: "A", year: 2024 });
    const refused = await refusal(
      write("/works/a", { year: "not a number" }, a.version),
    );
    expect(refused.code).toBe("INVALID_FIELD");
    await unchanged(a.id, a.version);
  });

  it("refuses when the page proves no entry, and writes no page Document instead", async () => {
    const a = await create("a", { title: "A" });
    const pagesBefore = await count(
      "SELECT COUNT(*) AS n FROM storefront_page_revisions",
    );
    for (const reading of [
      reader(null),
      reader(["title"], () => ({
        status: "unsupported",
        reason: "/works/a is not a page in the saved Theme source.",
      })),
      reader(["title"], () => ({
        status: "unconfirmable",
        reason: "parser-busy",
        detail: "the .astro parser could not confirm this file",
      })),
      reader(["title"], () => ({ status: "not-found" })),
    ]) {
      const refused = await refusal(
        write("/works/a", { title: "A2" }, a.version, reading),
      );
      expect([COLLECTION_ENTRY_UNPROVEN, "NOT_FOUND"]).toContain(refused.code);
    }
    await unchanged(a.id, a.version);
    expect(
      await count("SELECT COUNT(*) AS n FROM storefront_page_revisions"),
    ).toBe(pagesBefore);
  });

  it("refuses a slug no item has, and an item that was deleted", async () => {
    const a = await create("a", { title: "A" });
    expect(
      (await refusal(write("/works/missing", { title: "x" }, 1))).code,
    ).toBe("NOT_FOUND");
    // A slug that is no slug at all is no item either.
    expect((await refusal(write("/works/a%20b", { title: "x" }, 1))).code).toBe(
      "NOT_FOUND",
    );
    await service.unpublishItem(storefrontId, {
      id: a.id,
      archive: true,
      expectedDraftVersion: a.version,
      createdBy: "merchant",
    });
    // In the trash it holds no slug: the address has no item.
    expect(
      (await refusal(write("/works/a", { title: "x" }, a.version))).code,
    ).toBe("NOT_FOUND");
  });

  it("refuses a stale source generation, before and inside the batch", async () => {
    const a = await create("a", { title: "A" });
    const old = await generation();
    await declare(DECLARATION);
    // The editor's generation is older than the saved source.
    expect(
      (
        await refusal(
          write("/works/a", { title: "x" }, a.version, reader(), {
            expectedSourceGeneration: old,
          }),
        )
      ).code,
    ).toBe(COLLECTION_SOURCE_STALE);
    // The source moves after the page was read and before the declaration
    // is: the provenance read is of another source than the write's basis.
    const moving = reader(["title"], (input) => {
      void input;
      return null;
    });
    const readRoute: ReadCollectionRoute = async (input) => {
      const answer = await moving.readRoute(input);
      await declare(DECLARATION);
      return answer;
    };
    expect(
      (
        await refusal(
          write("/works/a", { title: "x" }, a.version, {
            readRoute,
            calls: [],
          }),
        )
      ).code,
    ).toBe(COLLECTION_SOURCE_STALE);
    await unchanged(a.id, a.version);
  });

  it("refuses a stale draft version", async () => {
    const a = await create("a", { title: "A" });
    await write("/works/a", { title: "A2" }, a.version);
    let caught: unknown;
    try {
      await write("/works/a", { title: "A3" }, a.version);
    } catch (error) {
      caught = error;
    }
    expect(collectionWriteErrorCode(caught)).toBe(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect((await dal.findItem(a.id, storefrontId))!.data).toMatchObject({
      title: "A2",
    });
  });

  it("a draft that moved is said as the conflict before the sent values are judged", async () => {
    const a = await create("a", { title: "A" });
    await write("/works/a", { title: "A2" }, a.version);
    let caught: unknown;
    try {
      // Not a text: judged against the newer draft this would be a
      // validation refusal, of values the author typed over an older one.
      await write("/works/a", { title: 7 }, a.version);
    } catch (error) {
      caught = error;
    }
    expect(collectionWriteErrorCode(caught)).toBe(
      COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
    );
    expect((await dal.findItem(a.id, storefrontId))!.data).toMatchObject({
      title: "A2",
    });
  });

  it("the address must spell the slug exactly, as Astro's own match does", async () => {
    const a = await create("a", { title: "A" });
    // `/works/A` folds to the same slug key as `a`, but Astro serves no
    // page of `a` there.
    const refused = await refusal(write("/works/A", { title: "x" }, a.version));
    expect(refused.code).toBe("NOT_FOUND");
    await unchanged(a.id, a.version);
    const read = await service.designEntry(
      storefrontId,
      {
        themeId,
        routePath: "/works/A",
        expectedSourceGeneration: await generation(),
      },
      reader(),
    );
    expect(read.status === "read" ? read.entry?.item : "not read").toBeNull();
  });

  it("refuses a Theme that is not the storefront's active one", async () => {
    const a = await create("a", { title: "A" });
    const other = randomUUID();
    await run(
      `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
       VALUES (?1, ?2, 'Other', 3, ?3, ?3)`,
      other,
      storefrontId,
      NOW,
    );
    const refused = await refusal(
      write(
        "/works/a",
        { title: "x" },
        a.version,
        reader(["title"], () => ({
          status: "read",
          sourceGeneration: 3,
          routeFile: "src/pages/works/[slug].astro",
          params: { slug: "a" },
          analysis: analysisOf(["title"]),
        })),
        { themeId: other, expectedSourceGeneration: 3 },
      ),
    );
    expect(refused.code).toBe(COLLECTION_THEME_NOT_ACTIVE);
    await unchanged(a.id, a.version);
  });

  it("refuses a collection the admin cannot write, with the admin's reason", async () => {
    const a = await create("a", { title: "A", year: 2024 });
    // `year` holds a value; removing it from the declaration is breaking.
    await declare(DECLARATION.replace(/\s*year: \{[^}]*\},/, ""));
    const refused = await refusal(write("/works/a", { title: "x" }, a.version));
    expect(refused.code).toBe(COLLECTION_READ_ONLY);
    await unchanged(a.id, a.version);
    const read = await service.designEntry(
      storefrontId,
      {
        themeId,
        routePath: "/works/a",
        expectedSourceGeneration: await generation(),
      },
      reader(),
    );
    expect(read).toMatchObject({
      status: "read",
      entry: { writable: false },
    });
    if (read.status !== "read" || !read.entry) throw new Error("no entry");
    expect(read.entry.readOnlyReason).toBeTruthy();
  });
});
