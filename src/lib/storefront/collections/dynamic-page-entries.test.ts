import { describe, expect, it } from "vitest";
import { parseCollectionsDeclaration } from "./collection-declaration";
import {
  collectionAtRoute,
  jsonEntriesOfAstroPage,
  readJsonPageEntries,
} from "./dynamic-page-entries";

const page = (frontmatter: string, path = "src/pages/works/[slug].astro") => ({
  path,
  content: `---\n${frontmatter}\n---\n<h1>{Astro.props.c.title}</h1>\n`,
});
const IMPORT = `import cases from "../../data/cases.json";`;

describe("the pages under a dynamic page", () => {
  it("are the items of the collection declared at its address, in either spelling", () => {
    const declared = parseCollectionsDeclaration(
      `export const collections = {
        works: { label: "Works", path: "/works/[slug]", fields: { title: { type: "text" } } },
        notes: { label: "Notes", fields: { title: { type: "text" } } },
      };`,
    );
    const works = { key: "works", label: "Works" };
    expect(collectionAtRoute(declared, "/works/[slug]")).toEqual(works);
    expect(collectionAtRoute(declared, "/works/[id]")).toEqual(works);
    expect(collectionAtRoute(declared, "/works/$slug")).toEqual(works);
    expect(collectionAtRoute(declared, "/works")).toBeNull();
    expect(collectionAtRoute(declared, "/blog/[slug]")).toBeNull();
    expect(collectionAtRoute(declared, "/works/[...slug]")).toBeNull();
  });

  it.each([
    `${IMPORT}\nexport function getStaticPaths() { return cases.map((c, i) => ({ params: { slug: c.slug }, props: { c, next: cases[i + 1] } })); }`,
    `${IMPORT}\nexport const getStaticPaths = (async () => cases.map((c) => { return { params: { slug: c.slug } }; })) satisfies GetStaticPaths;`,
  ])("are the entries of the JSON file getStaticPaths maps", (source) => {
    const entries = jsonEntriesOfAstroPage(page(source));
    expect(entries).toEqual({
      file: "src/data/cases.json",
      param: "slug",
      key: "slug",
    });
    expect(
      readJsonPageEntries(
        JSON.stringify([
          { slug: "oak", title: "Oak house" },
          { slug: "a b", name: "" },
          { slug: "x/y" },
          { title: "No address" },
          null,
        ]),
        entries!,
        "/works/[slug]",
      ),
    ).toEqual([
      { path: "/works/oak", title: "Oak house" },
      { path: "/works/a%20b", title: "a b" },
    ]);
  });

  it("are not guessed where the source does not say them plainly", () => {
    const map = "cases.map((c) => ({ params: { slug: c.slug } }))";
    for (const source of [
      `export function getStaticPaths() { return ${map}; }`,
      `${IMPORT}\nexport function getStaticPaths() { return cases.filter((c) => c.live).map((c) => ({ params: { slug: c.slug } })); }`,
      `${IMPORT}\nexport function getStaticPaths() { return cases.map((c) => ({ params: { slug: slugify(c.slug) } })); }`,
      `${IMPORT}\nexport function getStaticPaths() { const list = ${map}; return list; }`,
      `${IMPORT}\nconst other = ${map};`,
      `${IMPORT}\nexport function getStaticPaths( {`,
    ]) {
      expect(jsonEntriesOfAstroPage(page(source)), source).toBeNull();
    }
    const plain = `${IMPORT}\nexport function getStaticPaths() { return ${map}; }`;
    expect(
      jsonEntriesOfAstroPage(page(plain, "src/pages/works/[...slug].astro")),
    ).toBeNull();
    const entries = { file: "a.json", param: "slug", key: "slug" };
    expect(readJsonPageEntries("{", entries, "/a/[slug]")).toEqual([]);
    expect(readJsonPageEntries("{}", entries, "/a/[slug]")).toEqual([]);
  });
});
