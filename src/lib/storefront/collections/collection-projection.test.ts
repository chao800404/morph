import { describe, expect, it } from "vitest";
import { parseCollectionsDeclaration } from "./collection-declaration";
import {
  COLLECTION_PUBLISHED_ITEM_LIMIT,
  assertCollectionPublishLimits,
  projectCollectionEntries,
  serializeThemeBuildCollections,
  type CollectionEntrySource,
} from "./collection-projection";
import {
  answerCollectionRead,
  storefrontCollectionRead,
} from "./collection-read";

const declaration = parseCollectionsDeclaration(`export const collections = {
  cases: { label: "案例", fields: {
    title: { type: "text", label: "標題" },
    cover: { type: "image", label: "封面" },
  } },
  empty: { label: "Empty", fields: { name: { type: "text", label: "Name" } } },
  broken: { label: "Broken", fields: { x: { type: "nope" } } },
};`);

const entry = (
  slug: string,
  createdAt: string,
  extra: Partial<CollectionEntrySource> = {},
): CollectionEntrySource => ({
  itemId: `item-${slug}`,
  revisionId: `revision-${slug}`,
  collection: "cases",
  slug,
  removed: false,
  data: { title: `T-${slug}` },
  createdAt,
  ...extra,
});

describe("projectCollectionEntries", () => {
  it("orders a list by creation time, then by slug, whatever order the rows came in", () => {
    const same = "2026-12-17T00:00:02.000Z";
    const rows = [
      entry("b", same),
      entry("案例二", same),
      entry("a", same),
      entry("z-first", "2026-12-17T00:00:01.000Z"),
      entry("B", same),
    ];
    const expected = ["z-first", "B", "a", "b", "案例二"];
    for (const order of [rows, [...rows].reverse(), [rows[2], rows[4], rows[0], rows[3], rows[1]]]) {
      expect(
        projectCollectionEntries(order, declaration).cases.map((item) => item.slug),
      ).toEqual(expected);
    }
  });

  it("gives every valid declared collection a key, and no other", () => {
    const projected = projectCollectionEntries(
      [entry("a", "1"), entry("p", "1", { collection: "posts" })],
      declaration,
    );
    expect(Object.keys(projected).sort()).toEqual(["cases", "empty"]);
    expect(projected.empty).toEqual([]);
  });

  it("leaves tombstones out, keeps only declared fields, and resolves media", () => {
    const projected = projectCollectionEntries(
      [
        entry("a", "1", {
          data: {
            undeclared: "LEAK",
            cover: { source: "asset", mediaType: "image", assetId: "asset-1", url: "/assets/asset-1.png" },
            title: "A",
          },
        }),
        entry("gone", "2", { removed: true, data: {} }),
      ],
      declaration,
    );
    expect(projected.cases).toHaveLength(1);
    // Declaration order, not storage order.
    expect(Object.keys(projected.cases[0].data)).toEqual(["title", "cover"]);
    expect(typeof projected.cases[0].data.cover).toBe("string");
    expect(String(projected.cases[0].data.cover)).toContain("/_storefront-media/asset-1");
    expect(JSON.stringify(projected)).not.toContain("LEAK");
  });

  it("keeps only the declared members of a list's rows", () => {
    const withList = parseCollectionsDeclaration(`export const collections = {
  cases: { label: "案例", fields: {
    title: { type: "text", label: "標題" },
    credits: { type: "array", label: "Credits", fields: {
      role: { type: "text", label: "Role" },
      name: { type: "text", label: "Name" },
    } },
  } },
};`);
    expect(withList.collections[0]).toMatchObject({ status: "valid" });
    const projected = projectCollectionEntries(
      [
        entry("a", "2026-12-17T00:00:01.000Z", {
          data: {
            title: "A",
            credits: [
              { name: "N", role: "R", added: "by a newer declaration" },
              { role: "only" },
              "not a row",
            ],
          },
        }),
      ],
      withList,
    );
    expect(projected.cases[0]!.data).toEqual({
      title: "A",
      credits: [{ role: "R", name: "N" }, { role: "only" }, "not a row"],
    });
    // In the declaration's order, so two projections are equal byte for byte.
    expect(JSON.stringify(projected.cases[0]!.data.credits)).toBe(
      '[{"role":"R","name":"N"},{"role":"only"},"not a row"]',
    );
  });

  it("serializes the same entries the same way, and any visible difference differently", () => {
    const base = [entry("a", "1"), entry("b", "2")];
    const one = serializeThemeBuildCollections(projectCollectionEntries(base, declaration));
    expect(serializeThemeBuildCollections(projectCollectionEntries([...base].reverse(), declaration))).toBe(one);
    // Another revision of the same values is the same content.
    expect(
      serializeThemeBuildCollections(
        projectCollectionEntries([entry("a", "1", { revisionId: "other" }), base[1]], declaration),
      ),
    ).toBe(one);
    for (const changed of [
      [base[0]],
      [...base, entry("c", "3")],
      [entry("a2", "1"), base[1]],
      [entry("a", "1", { data: { title: "X" } }), base[1]],
      [entry("a", "1", { removed: true }), base[1]],
    ]) {
      expect(serializeThemeBuildCollections(projectCollectionEntries(changed, declaration))).not.toBe(one);
    }
  });

  it("refuses more published entries than the limit", () => {
    const many = (count: number) =>
      projectCollectionEntries(
        Array.from({ length: count }, (_, index) => entry(`s${index}`, String(index).padStart(4, "0"))),
        declaration,
      );
    expect(() => assertCollectionPublishLimits(many(COLLECTION_PUBLISHED_ITEM_LIMIT))).not.toThrow();
    expect(() => assertCollectionPublishLimits(many(COLLECTION_PUBLISHED_ITEM_LIMIT + 1))).toThrow(
      "COLLECTION_PUBLISHED_LIMIT_EXCEEDED",
    );
  });

  it("refuses two published entries of one collection under the same slug key, naming both", () => {
    const twice = projectCollectionEntries(
      [
        entry("Case-A", "1"),
        entry("b", "2"),
        entry("case-a", "3", { itemId: "item-other", revisionId: "revision-other" }),
      ],
      declaration,
    );
    expect(() => assertCollectionPublishLimits(twice)).toThrow(
      /^COLLECTION_PUBLISH_SLUG_DUPLICATE: Collection "cases".*"Case-A"/,
    );
    // A tombstone is no entry, so the slug it held is free.
    expect(() =>
      assertCollectionPublishLimits(
        projectCollectionEntries(
          [
            entry("a", "1", { removed: true }),
            entry("a", "2", { itemId: "item-other", revisionId: "revision-other" }),
          ],
          declaration,
        ),
      ),
    ).not.toThrow();
  });
});

describe("collection reads", () => {
  const read = (query: string) => storefrontCollectionRead(new URLSearchParams(query));

  it("parses a list read and an entry read, and nothing else as one", () => {
    expect(read("path=/")).toBeNull();
    expect(read("collection=cases")).toEqual({ collection: "cases" });
    expect(read(`collection=cases&entry=${encodeURIComponent("案例二")}`)).toEqual({
      collection: "cases",
      entry: "案例二",
    });
    // NFD input is compared as NFC, as slugs are stored.
    expect(read(`collection=cases&entry=${encodeURIComponent("é")}`)).toEqual({
      collection: "cases",
      entry: "é",
    });
    for (const bad of [
      "collection=cases&collection=posts",
      "collection=__proto__",
      "collection=cases&path=/",
      "collection=cases&scope=page",
      "collection=cases&entry=",
      "collection=cases&entry=a&entry=b",
      "entry=a",
      `collection=cases&entry=${"x".repeat(256)}`,
    ]) {
      expect(read(bad), bad).toBe("invalid");
    }
  });

  it("answers a declared collection, an empty one with an empty list, and refuses an undeclared one", () => {
    const collections = { cases: [{ slug: "a", data: { title: "A" } }], empty: [] };
    expect(answerCollectionRead({ collections }, { collection: "cases" })).toEqual({
      body: { collection: "cases", entries: collections.cases },
    });
    expect(answerCollectionRead({ collections }, { collection: "empty" })).toEqual({
      body: { collection: "empty", entries: [] },
    });
    expect(answerCollectionRead({ collections }, { collection: "cases", entry: "a" })).toEqual({
      body: { collection: "cases", entry: collections.cases[0] },
    });
    expect(answerCollectionRead({ collections }, { collection: "cases", entry: "nope" })).toEqual({
      body: { collection: "cases", entry: null },
    });
    for (const source of [
      { collections },
      {},
      { collections, refusedAll: "NO_SNAPSHOT" },
    ]) {
      const answer = answerCollectionRead(source, {
        collection: source.refusedAll ? "cases" : "posts",
      });
      expect("refused" in answer, JSON.stringify(source)).toBe(true);
    }
    expect(
      answerCollectionRead({ collections }, { collection: "constructor" }),
    ).toHaveProperty("refused");
  });

  it("is self-contained: its source answers the same when evaluated alone", () => {
    const parse = new Function(`return (${storefrontCollectionRead.toString()})`)();
    const answer = new Function(`return (${answerCollectionRead.toString()})`)();
    expect(parse(new URLSearchParams("collection=cases&entry=a"))).toEqual({ collection: "cases", entry: "a" });
    expect(answer({ collections: { cases: [] } }, { collection: "cases" })).toEqual({
      body: { collection: "cases", entries: [] },
    });
  });
});
