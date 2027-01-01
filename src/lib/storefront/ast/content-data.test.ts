import { describe, expect, it } from "vitest";

import { parseSource } from "../editor/text-promotion";
import {
  contentLoaderFiles,
  holdsYamlText,
  readContentData,
  yamlText,
} from "./content-data";
import { readHtmlRuns, writeHtmlRun } from "./html-text-runs";
import type { Node } from "./text-origin";

const config = (source: string) =>
  (parseSource(source) as unknown as { program: Node }).program;

describe("a content file's texts", () => {
  const page = `---
title: Hex bolts
note: 'It''s strong'
tags: [one, "two"]
price: 49
date: 2027-01-31
draft: false
about: >
  Long
  text
main:
  alt: "A \\"bolt\\""
copy: &x Same
again: *x
---
title: not this
`;
  const texts = (node: Node): [string, string][] =>
    node.type === "StringLiteral"
      ? [[page.slice(node.start, node.end), node.value]]
      : [
          ...(node.properties ?? []).flatMap(({ value }: Node) => texts(value)),
          ...(node.elements ?? []).flatMap(texts),
        ];

  it("stand where they are written, and only texts are followed", () => {
    expect(texts(readContentData("a.md", page)!)).toEqual([
      ["Hex bolts", "Hex bolts"],
      ["'It''s strong'", "It's strong"],
      ["one", "one"],
      ['"two"', "two"],
      [">\n  Long\n  text\n", "Long text\n"],
      ['"A \\"bolt\\""', 'A "bolt"'],
      // `copy` is said again by `again`: to change one is to change both.
    ]);
    const kinds = Object.fromEntries(
      readContentData("a.md", page)!.properties.map((entry: Node) => [
        entry.key.value,
        entry.value.type,
      ]),
    );
    expect(kinds).toMatchObject({
      price: "Unread",
      date: "Unread",
      draft: "Unread",
      copy: "Unread",
      again: "Unread",
    });
    expect(
      readContentData("a.yaml", "b: &b { c: d }\na: { <<: *b }\n")!
        .properties[1].value.type,
    ).toBe("Unread");
    expect(readContentData("a.md", "no front matter")!.properties).toEqual([]);
    expect(readContentData("a.yaml", "a: [1")).toBeNull();
  });

  it("are written so that they read as typed", () => {
    for (const [written, value, expected] of [
      ["Hex bolts", "Round bolts", "Round bolts"],
      ["Hex bolts", "Price: 4 # now", '"Price: 4 # now"'],
      ["Hex bolts", "true", '"true"'],
      ["Hex bolts", "Yes", '"Yes"'],
      ["Hex bolts", "2027-01-01", '"2027-01-01"'],
      ["Hex bolts", "", '""'],
      ["'It''s'", "He's", "'He''s'"],
      ["'It''s'", "a\nb", '"a\\nb"'],
      ['"two"', 'say "hi"', '"say \\"hi\\""'],
      [">\n  Long\n", "Short", '"Short"\n'],
    ] as const) {
      expect(yamlText(written, value)).toBe(expected);
      expect(holdsYamlText(expected, value)).toBe(true);
      const source = page.replace("Hex bolts", () => expected.trimEnd());
      expect(readContentData("a.md", source)!.properties[0].value.value).toBe(
        value,
      );
    }
    expect(holdsYamlText("Hex bolts", "Round")).toBe(false);
    expect(holdsYamlText("|\n      a\n\n        b\n", "a\n\n  b\n")).toBe(true);
    expect(yamlText(">\r\n  Long\r\n", "Short")).toBe('"Short"\r\n');
  });
});

describe("the files of a collection", () => {
  const paths = [
    "src/content/blog/a.md",
    "src/content/docs/b.mdx",
    "src/posts/c.md",
    "src/posts/en/My Post.md",
    "src/posts/c.test.ts",
    "src/data/people.json",
  ];
  const files = (source: string | null, name: string) =>
    contentLoaderFiles(source ? config(source) : null, name, paths);
  const glob = (given: string) =>
    files(
      `const posts = defineCollection({ loader: ${given}, schema });
export const collections = { posts };`,
      "posts",
    );

  it("are those its loader names", () => {
    expect(glob(`glob({ pattern: "**/*.md", base: "./src/posts" })`)).toEqual([
      { path: "src/posts/c.md", id: "c" },
      { path: "src/posts/en/My Post.md", id: "en/My Post" },
    ]);
    expect(glob(`glob({ pattern: "en/*.md", base: "src/posts/" })`)).toEqual([
      { path: "src/posts/en/My Post.md", id: "en/My Post" },
    ]);
    expect(
      glob(`glob({ pattern: ["**/*.{md,mdx}", "!en/**"], base: "src/posts" })`),
    ).toEqual([{ path: "src/posts/c.md", id: "c" }]);
    expect(glob(`file("./src/data/people.json")`)).toEqual([
      { path: "src/data/people.json", id: null },
    ]);
    // Without a loader, its folder.
    for (const source of [
      null,
      `export const collections = { blog: defineCollection({ type: "content" }) };`,
      `export const collections = {};`,
    ]) {
      expect(files(source, "blog")).toEqual([
        { path: "src/content/blog/a.md", id: "a" },
      ]);
    }
  });

  it("are not guessed where the site does not plainly say them", () => {
    for (const given of [
      "fetchFromApi",
      "fetchFromApi()",
      "cached(glob({ pattern: '**/*.md', base: 'src/posts' }))",
      "glob({ pattern, base: 'src/posts' })",
      "glob({ pattern: '**/*.md', base: folder })",
      "glob({ ...given, pattern: '**/*.md' })",
      "glob({ pattern: '**/*', base: 'src/posts' })",
      "file('src/data/people.json', { parser })",
    ]) {
      expect(glob(given), given).toBeNull();
    }
    expect(files(`export const collections = { ...more };`, "blog")).toBeNull();
    const many = Array.from({ length: 501 }, (_, at) => `src/content/a/${at}.md`);
    expect(contentLoaderFiles(null, "a", many)).toBeNull();
  });
});

describe("the texts of a string that holds markup", () => {
  it("are changed one by one, the tags kept", () => {
    const html = 'Equip with <b class="a>b">Screw&amp;Fast</b><br> today';
    const runs = readHtmlRuns(html)!;
    expect(runs.map(({ text, nested }) => [text, nested])).toEqual([
      ["Equip with", false],
      ["Screw&Fast", true],
      ["today", false],
    ]);
    expect(writeHtmlRun(runs[1]!, "A < B")).toBe(
      'Equip with <b class="a>b">A &lt; B</b><br> today',
    );
    expect(writeHtmlRun(runs[0]!, "Build with")).toBe(
      'Build with <b class="a>b">Screw&amp;Fast</b><br> today',
    );
  });

  it("are left alone where the markup is not plain", () => {
    for (const html of [
      "a < b <i>c</i>",
      "<b>open",
      "<b>a</i>",
      "<script>1</script>",
      "&unknown;",
      "Read <xmp>a</xmp>",
    ]) {
      expect(readHtmlRuns(html)).toBeNull();
    }
  });
});
