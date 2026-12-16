import { describe, expect, it } from "vitest";

import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import type { CollectionDeclaration } from "./collection-declaration";
import {
  COLLECTION_SCHEMA_BREAKING,
  collectionSchemaUsageOf,
  judgeCollectionSchemaChange,
} from "./collection-schema-compat";

const declaration = (
  fields: Record<string, ThemeContentFieldDefinition>,
  extra: Partial<CollectionDeclaration> = {},
): CollectionDeclaration => ({ key: "cases", label: "案例", fields, ...extra });

const unused = collectionSchemaUsageOf([]);
const usedBy = (...data: Record<string, unknown>[]) =>
  collectionSchemaUsageOf(
    data.map((entry, index) => ({ itemId: `item-${index}`, data: entry })),
  );

const select = (...values: string[]): ThemeContentFieldDefinition => ({
  type: "select",
  options: values.map((value) => ({ label: value, value })),
});

describe("judgeCollectionSchemaChange", () => {
  it("answers unchanged for the same declaration in another key order", () => {
    expect(
      judgeCollectionSchemaChange(
        declaration({ a: { type: "text", label: "A" }, b: { type: "url" } }),
        declaration({ b: { type: "url" }, a: { label: "A", type: "text" } }),
        unused,
      ),
    ).toEqual({ compatible: true, changed: false });
  });

  it.each<[string, CollectionDeclaration, CollectionDeclaration]>([
    [
      "a new field",
      declaration({ a: { type: "text" } }),
      declaration({ a: { type: "text" }, b: { type: "image" } }),
    ],
    [
      "a label and a description",
      declaration({ a: { type: "text", label: "A" } }),
      declaration({ a: { type: "text", label: "B", description: "d" } }),
    ],
    [
      "the collection's label and path",
      declaration({ a: { type: "text" } }),
      declaration(
        { a: { type: "text" } },
        { label: "Cases", path: "/w/[slug]" },
      ),
    ],
    [
      "a new select option",
      declaration({ a: select("x") }),
      declaration({ a: select("x", "y") }),
    ],
    [
      "text to textarea",
      declaration({ a: { type: "text" } }),
      declaration({ a: { type: "textarea" } }),
    ],
    [
      "textarea to text",
      declaration({ a: { type: "textarea" } }),
      declaration({ a: { type: "text" } }),
    ],
    [
      "number limits",
      declaration({ a: { type: "number", min: 0, max: 5 } }),
      declaration({ a: { type: "number", min: 1, max: 3, step: 1 } }),
    ],
    [
      "a new row field",
      declaration({ a: { type: "array", fields: { n: { type: "text" } } } }),
      declaration({
        a: {
          type: "array",
          fields: { n: { type: "text" }, m: { type: "url" } },
        },
      }),
    ],
  ])(
    "accepts %s even when the field is in use",
    (_name, accepted, declared) => {
      expect(
        judgeCollectionSchemaChange(
          accepted,
          declared,
          usedBy({ a: "x" }, { a: "x" }),
        ),
      ).toEqual({ compatible: true, changed: true });
    },
  );

  it("accepts removing a field nothing in use holds", () => {
    expect(
      judgeCollectionSchemaChange(
        declaration({ a: { type: "text" }, b: { type: "text" } }),
        declaration({ a: { type: "text" } }),
        usedBy({ a: "x" }, { a: "y", b: null }),
      ),
    ).toEqual({ compatible: true, changed: true });
  });

  it("refuses removing a field in use and counts the items", () => {
    const verdict = judgeCollectionSchemaChange(
      declaration({ a: { type: "text" }, b: { type: "text" } }),
      declaration({ a: { type: "text" } }),
      usedBy({ b: "x" }, { b: "y" }, { a: "z" }),
    );
    expect(verdict).toMatchObject({
      compatible: false,
      code: COLLECTION_SCHEMA_BREAKING,
      problems: [{ fieldKey: "b", kind: "field-removed-in-use", affected: 2 }],
    });
    expect(verdict.compatible ? "" : verdict.message).toContain(
      COLLECTION_SCHEMA_BREAKING,
    );
  });

  it("treats a rename as a removal: refused while the old name is in use", () => {
    const accepted = declaration({ title: { type: "text" } });
    const declared = declaration({ heading: { type: "text" } });
    expect(
      judgeCollectionSchemaChange(accepted, declared, usedBy({ title: "x" })),
    ).toMatchObject({ compatible: false });
    expect(judgeCollectionSchemaChange(accepted, declared, unused)).toEqual({
      compatible: true,
      changed: true,
    });
  });

  it("refuses removing a select option an item uses, accepts one none uses", () => {
    const accepted = declaration({ a: select("x", "y", "z") });
    const declared = declaration({ a: select("x") });
    expect(
      judgeCollectionSchemaChange(accepted, declared, usedBy({ a: "y" })),
    ).toMatchObject({
      compatible: false,
      problems: [{ fieldKey: "a", kind: "option-removed-in-use", affected: 1 }],
    });
    expect(
      judgeCollectionSchemaChange(accepted, declared, usedBy({ a: "x" })),
    ).toEqual({ compatible: true, changed: true });
  });

  it.each<[string, ThemeContentFieldDefinition, ThemeContentFieldDefinition]>([
    ["text to number", { type: "text" }, { type: "number" }],
    ["text to url", { type: "text" }, { type: "url" }],
    ["url to link", { type: "url" }, { type: "link" }],
    ["image to video", { type: "image" }, { type: "video" }],
    [
      "text to a list",
      { type: "text" },
      { type: "array", fields: { n: { type: "text" } } },
    ],
  ])("refuses a type change, %s, in use or not", (_name, before, after) => {
    expect(
      judgeCollectionSchemaChange(
        declaration({ a: before }),
        declaration({ a: after }),
        unused,
      ),
    ).toMatchObject({
      compatible: false,
      problems: [{ fieldKey: "a", kind: "type-changed" }],
    });
  });

  it.each<[string, ThemeContentFieldDefinition]>([
    ["a row field removed", { type: "array", fields: { m: { type: "text" } } }],
    [
      "a row field's type changed",
      { type: "array", fields: { n: { type: "number" } } },
    ],
  ])("refuses %s", (_name, after) => {
    expect(
      judgeCollectionSchemaChange(
        declaration({ a: { type: "array", fields: { n: { type: "text" } } } }),
        declaration({ a: after }),
        unused,
      ),
    ).toMatchObject({
      compatible: false,
      problems: [{ fieldKey: "a", kind: "list-rows-changed" }],
    });
  });

  it("names every problem, not only the first", () => {
    const verdict = judgeCollectionSchemaChange(
      declaration({ a: { type: "text" }, b: { type: "text" } }),
      declaration({ a: { type: "number" } }),
      usedBy({ b: "x" }),
    );
    expect(
      verdict.compatible ? [] : verdict.problems.map((p) => p.kind),
    ).toEqual(["type-changed", "field-removed-in-use"]);
  });
});

describe("collectionSchemaUsageOf", () => {
  it("counts items, not revisions", () => {
    const usage = collectionSchemaUsageOf([
      { itemId: "one", data: { a: "x" } },
      { itemId: "one", data: { a: "y" } },
      { itemId: "two", data: { a: "x" } },
      { itemId: "three", data: {} },
    ]);
    expect(usage.itemsWithField("a")).toBe(2);
    expect(usage.itemsWithValue("a", "x")).toBe(2);
    expect(usage.itemsWithValue("a", "y")).toBe(1);
    expect(usage.itemsWithField("b")).toBe(0);
  });
});
