// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  astroCollectionLoaders,
  collectionsSchemaFileContent,
} from "./astro-collection-loaders";

const config = (body: string, path = "src/content.config.ts") => [
  { path: "src/pages/index.astro", content: "<p />" },
  {
    path,
    content: `import { defineCollection } from "astro:content";
import { morphLoader } from "@morph/sdk/astro";
${body}
`,
  },
];

describe("an Astro content config's Morph collections", () => {
  it("reads the collections loaded with morphLoader", () => {
    expect(
      astroCollectionLoaders(
        config(`import { glob } from "astro/loaders";
import { z } from "astro/zod";
const cases = defineCollection({ loader: morphLoader("cases") });
const notes = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/notes" }),
  schema: z.object({ title: z.string() }),
});
export const collections = { cases, notes, posts: defineCollection({ "loader": morphLoader("posts") }) };`),
      ),
    ).toEqual({ ok: true, collections: ["cases", "posts"] });
  });

  it("asks nothing of a Theme without a content config, or one that does not use morphLoader", () => {
    expect(astroCollectionLoaders([{ path: "src/pages/index.astro", content: "" }])).toEqual({
      ok: true,
      collections: [],
    });
    expect(
      astroCollectionLoaders([
        {
          path: "src/content.config.ts",
          content: `import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";
export const collections = { notes: defineCollection({ loader: glob({ pattern: "*.md" }), schema: z.object({}) }) };`,
        },
      ]),
    ).toEqual({ ok: true, collections: [] });
    // Astro reports its own syntax error.
    expect(
      astroCollectionLoaders([{ path: "src/content.config.ts", content: "export const = ;" }]),
    ).toEqual({ ok: true, collections: [] });
  });

  it("refuses a schema beside morphLoader", () => {
    for (const body of [
      `import { z } from "astro/zod";
export const collections = { cases: defineCollection({ loader: morphLoader("cases"), schema: z.object({ title: z.string() }) }) };`,
      `export const collections = { cases: defineCollection({ "schema": undefined, loader: morphLoader("cases") }) };`,
    ]) {
      const result = astroCollectionLoaders(config(body));
      expect(result).toMatchObject({ ok: false, code: "COLLECTION_SCHEMA_DUPLICATE" });
      expect((result as { message: string }).message).toContain(
        "src/morph/collections.ts",
      );
    }
  });

  it("refuses a morphLoader call it cannot prove", () => {
    for (const body of [
      // The name is not a literal.
      `const name = "cases"; export const collections = { cases: defineCollection({ loader: morphLoader(name) }) };`,
      "export const collections = { cases: defineCollection({ loader: morphLoader(`cases`) }) };",
      // Not the loader of a defineCollection.
      `const loader = morphLoader("cases"); export const collections = { cases: defineCollection({ loader }) };`,
      `const wrap = (l) => l; export const collections = { cases: defineCollection({ loader: wrap(morphLoader("cases")) }) };`,
      `const load = morphLoader; export const collections = { cases: defineCollection({ loader: load("cases") }) };`,
      // A member that could hold a schema.
      `const more = {}; export const collections = { cases: defineCollection({ loader: morphLoader("cases"), ...more }) };`,
      `const key = "schema"; export const collections = { cases: defineCollection({ loader: morphLoader("cases"), [key]: 1 }) };`,
      // Not Astro's defineCollection.
      `const other = (value) => value; export const collections = { cases: other({ loader: morphLoader("cases") }) };`,
    ]) {
      expect(astroCollectionLoaders(config(body)), body).toMatchObject({
        ok: false,
        code: "COLLECTION_LOADER_UNPROVEN",
      });
    }
    for (const content of [
      `import * as sdk from "@morph/sdk/astro"; import { defineCollection } from "astro:content";
export const collections = { cases: defineCollection({ loader: sdk.morphLoader("cases") }) };`,
      `const { morphLoader } = await import("@morph/sdk/astro"); export const collections = {};`,
      `export { morphLoader } from "@morph/sdk/astro";`,
      `import { morphLoader } from "@morph/sdk/astro"; export const = ;`,
    ]) {
      expect(
        astroCollectionLoaders([{ path: "src/content.config.ts", content }]),
        content,
      ).toMatchObject({ ok: false, code: "COLLECTION_LOADER_UNPROVEN" });
    }
  });

  it("reads an aliased import as what it imports", () => {
    expect(
      astroCollectionLoaders([
        {
          path: "src/content.config.mjs",
          content: `import { defineCollection as define } from "astro:content";
import { morphLoader as fromMorph, morph } from "@morph/sdk/astro";
export const collections = { cases: define({ loader: fromMorph("cases") }) };`,
        },
      ]),
    ).toEqual({ ok: true, collections: ["cases"] });
  });
});

describe("a build's collection schema data", () => {
  it("holds each valid collection's field types and nothing else", () => {
    const content = collectionsSchemaFileContent(`export const collections = {
  cases: {
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題", maxLength: 80 },
      year: { type: "number", label: "年份", min: 1990 },
      featured: { type: "boolean", label: "精選" },
      cover: { type: "image", label: "封面" },
    },
  },
  broken: { label: "壞的", fields: {} },
};`);
    expect(JSON.parse(content)).toEqual({
      collections: {
        cases: {
          fields: {
            title: { type: "text" },
            year: { type: "number" },
            featured: { type: "boolean" },
            cover: { type: "image" },
          },
        },
      },
    });
    expect(JSON.parse(collectionsSchemaFileContent(null))).toEqual({
      collections: {},
    });
  });
});
