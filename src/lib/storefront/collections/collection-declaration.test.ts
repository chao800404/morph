import { describe, expect, it } from "vitest";

import { isContentFieldsSidecarPath } from "@/lib/storefront/ast/theme-content-fields-declaration";
import { starterThemeWorkspaceFiles } from "@/lib/storefront/starter-theme-files";
import { STARTER_FILES_SHIPPED } from "@/lib/storefront/starter-theme-upgrade-review";
import {
  COLLECTIONS_DECLARATION_PATH,
  declaredCollection,
  parseCollectionsDeclaration,
} from "./collection-declaration";

const VALID = `
export const collections = {
  cases: {
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題" },
      cover: { type: "image", label: "封面" },
      summary: { type: "textarea", label: "摘要" },
    },
  },
};
`;

describe("parseCollectionsDeclaration", () => {
  it("reads a valid declaration", () => {
    const result = parseCollectionsDeclaration(VALID);
    expect(result).toEqual({
      file: "valid",
      collections: [
        {
          key: "cases",
          status: "valid",
          declaration: {
            key: "cases",
            label: "案例",
            path: "/works/[slug]",
            fields: {
              title: { type: "text", label: "標題" },
              cover: { type: "image", label: "封面" },
              summary: { type: "textarea", label: "摘要" },
            },
          },
        },
      ],
    });
  });

  it("accepts `as const` and `satisfies` wrappers and all ten field types", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        all: {
          label: "All",
          fields: {
            a: { type: "text" },
            b: { type: "textarea" },
            c: { type: "url" },
            d: { type: "link" },
            e: { type: "image" },
            f: { type: "video" },
            g: { type: "number", min: 0, max: 10 },
            h: { type: "boolean" },
            i: { type: "select", options: [{ label: "One", value: "1" }] },
            j: { type: "array", fields: { name: { type: "text" } } },
          },
        },
      } as const satisfies Record<string, unknown>;
    `);
    expect(result.file).toBe("valid");
    const all = declaredCollection(result, "all");
    expect(all?.status).toBe("valid");
    expect(
      all?.status === "valid" ? Object.keys(all.declaration.fields) : [],
    ).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
  });

  it("answers absent for a Theme without the file", () => {
    expect(parseCollectionsDeclaration(null)).toEqual({
      file: "absent",
      collections: [],
    });
    expect(parseCollectionsDeclaration(undefined).file).toBe("absent");
  });

  it("isolates a wrong field definition to its own collection", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        cases: {
          label: "案例",
          fields: { title: { type: "text" } },
        },
        news: {
          label: "News",
          fields: { body: { type: "richtext" } },
        },
      };
    `);
    expect(result.file).toBe("valid");
    expect(declaredCollection(result, "cases")).toMatchObject({
      status: "valid",
    });
    const news = declaredCollection(result, "news");
    expect(news).toMatchObject({ status: "invalid" });
    expect(
      news?.status === "invalid" ? news.diagnostics.join(" ") : "",
    ).toContain('The definition of field "body" is invalid');
  });

  it.each([
    [
      "a variable",
      `const f = {}; export const collections = { a: { label: "A", fields: f }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a call",
      `export const collections = { a: make(), b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "no label",
      `export const collections = { a: { fields: { t: { type: "text" } } }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "no fields",
      `export const collections = { a: { label: "A" }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "empty fields",
      `export const collections = { a: { label: "A", fields: {} }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "an unknown property",
      `export const collections = { a: { label: "A", order: 1, fields: { t: { type: "text" } } }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a bad path",
      `export const collections = { a: { label: "A", path: "works", fields: { t: { type: "text" } } }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a bad field name",
      `export const collections = { a: { label: "A", fields: { "1x": { type: "text" } } }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a list declared with of",
      `export const collections = { a: { label: "A", fields: { rows: { type: "array", of: "./Row" } } }, b: { label: "B", fields: { t: { type: "text" } } } };`,
    ],
  ])(
    "refuses a collection declared with %s and keeps the other",
    (_name, source) => {
      const result = parseCollectionsDeclaration(source);
      expect(result.file).toBe("valid");
      expect(declaredCollection(result, "a")).toMatchObject({
        status: "invalid",
      });
      expect(declaredCollection(result, "b")).toMatchObject({
        status: "valid",
      });
    },
  );

  it("refuses a field declared twice, in that collection only", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        a: {
          label: "A",
          fields: { title: { type: "text" }, title: { type: "textarea" } },
        },
        b: { label: "B", fields: { t: { type: "text" } } },
      };
    `);
    const a = declaredCollection(result, "a");
    expect(a).toMatchObject({ status: "invalid" });
    expect(a?.status === "invalid" ? a.diagnostics[0] : "").toContain(
      '"fields.title" is declared more than once',
    );
    expect(declaredCollection(result, "b")).toMatchObject({ status: "valid" });
  });

  it("refuses a row field declared twice", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        a: {
          label: "A",
          fields: {
            rows: { type: "array", fields: { n: { type: "text" }, n: { type: "url" } } },
          },
        },
      };
    `);
    expect(declaredCollection(result, "a")).toMatchObject({
      status: "invalid",
      diagnostics: ['"fields.rows.fields.n" is declared more than once.'],
    });
  });

  it("refuses a collection declared twice and keeps the others", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        a: { label: "A", fields: { t: { type: "text" } } },
        a: { label: "A2", fields: { t: { type: "text" } } },
        b: { label: "B", fields: { t: { type: "text" } } },
      };
    `);
    expect(
      result.collections.map((entry) => [entry.key, entry.status]),
    ).toEqual([
      ["a", "invalid"],
      ["b", "valid"],
    ]);
  });

  it("refuses a bad collection name in place", () => {
    const result = parseCollectionsDeclaration(`
      export const collections = {
        "bad name": { label: "A", fields: { t: { type: "text" } } },
        b: { label: "B", fields: { t: { type: "text" } } },
      };
    `);
    expect(
      result.collections.map((entry) => [entry.key, entry.status]),
    ).toEqual([
      ["bad name", "invalid"],
      ["b", "valid"],
    ]);
  });

  it("answers the whole file invalid for a syntax error, with its position", () => {
    const result = parseCollectionsDeclaration(
      `export const collections = {\n  cases: { label: "案例", fields: { title: { type: "text" } }\n};\n`,
    );
    expect(result.file).toBe("invalid");
    expect(result.collections).toEqual([]);
    expect(result.file === "invalid" ? result.error : null).toMatchObject({
      line: 3,
      column: expect.any(Number),
    });
  });

  it.each([
    ["no collections export", `export const other = {};`],
    ["an export that is not an object", `export const collections = [];`],
    [
      "a spread member",
      `const more = {}; export const collections = { ...more, a: { label: "A", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a computed key",
      `const k = "a"; export const collections = { [k]: { label: "A", fields: { t: { type: "text" } } } };`,
    ],
    [
      "a default export",
      `export default { a: { label: "A", fields: { t: { type: "text" } } } };`,
    ],
  ])("answers the whole file invalid for %s", (_name, source) => {
    const result = parseCollectionsDeclaration(source);
    expect(result.file).toBe("invalid");
    expect(result.collections).toEqual([]);
  });

  it("reads an empty declaration as no collections", () => {
    expect(
      parseCollectionsDeclaration(`export const collections = {};`),
    ).toEqual({
      file: "valid",
      collections: [],
    });
  });
});

describe("the declaration path", () => {
  it("is not a component fields sidecar", () => {
    expect(isContentFieldsSidecarPath(COLLECTIONS_DECLARATION_PATH)).toBe(
      false,
    );
  });

  // Design §2: a Starter upgrade manages a named list of files. This path
  // must never be on it, or an upgrade would overwrite the merchant's
  // declaration.
  it("is not a file a Starter upgrade manages", () => {
    expect(STARTER_FILES_SHIPPED.flatMap((entry) => entry.paths)).not.toContain(
      COLLECTIONS_DECLARATION_PATH,
    );
    const starter = starterThemeWorkspaceFiles().map((file) => file.path);
    expect(starter.length).toBeGreaterThan(0);
    expect(starter).not.toContain(COLLECTIONS_DECLARATION_PATH);
  });
});
