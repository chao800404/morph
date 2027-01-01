import { describe, expect, it } from "vitest";

import { editAstroElement } from "./astro-element-source";
import { readComponentElements } from "./component-element-source";
import {
  dataItemList,
  editItemList,
  elementItemList,
  type SourceItemEdit,
} from "./source-item-list";

const at = (source: string, text: string) => source.indexOf(text);

const DATA = `const cards = [
  { id: "one", title: "One", tags: ["a", "b"] },
  { id: "two", title: "Two", tags: ["c", "d"] },
  { id: "three", title: "Three", tags: ["e", "f"] },
];
export const after = "After";
`;

describe("a list of data", () => {
  const list = (source: string, ...texts: string[]) =>
    dataItemList(
      "src/data.ts",
      source,
      texts.map((text) => at(source, text)),
    );
  const edited = (edit: SourceItemEdit, source = DATA, text = '"Two"') =>
    editItemList(source, list(source, text)!, edit);

  it("is the innermost one that holds every text shown", () => {
    expect(list(DATA, '"Two"')).toMatchObject({
      kind: "data",
      current: 1,
      items: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
    });
    expect(list(DATA, '"d"')).toMatchObject({
      current: 1,
      items: [{ label: "c" }, { label: "d" }],
    });
    expect(list(DATA, '"Two"', '"c"')?.items).toHaveLength(3);
    expect(list(DATA, '"One"', '"Three"')?.current).toBeNull();
    expect(list(DATA, '"After"')).toBeNull();
  });

  it("moves a row to any place, with everything else as it was", () => {
    const moved = edited({ type: "move", index: 0, to: 2 }, DATA)!;
    expect(moved.source).toBe(`const cards = [
  { id: "two", title: "Two", tags: ["c", "d"] },
  { id: "three", title: "Three", tags: ["e", "f"] },
  { id: "one", title: "One", tags: ["a", "b"] },
];
export const after = "After";
`);
    for (const text of ['"One"', '"Two"', '"Three"', '"After"']) {
      expect(moved.at(at(DATA, text))).toBe(at(moved.source, text));
    }
    expect(
      edited({ type: "move", index: 2, to: 0 }, moved.source)!.source,
    ).toBe(DATA);
  });

  it("copies a row after itself, its id a new one", () => {
    const copied = edited({ type: "duplicate", index: 1 })!;
    expect(copied.source).toContain(
      `{ id: "two", title: "Two", tags: ["c", "d"] },\n  { id: "two-2", title: "Two", tags: ["c", "d"] },\n  { id: "three"`,
    );
    for (const text of ['"One"', '"Three"', '"After"']) {
      expect(copied.at(at(DATA, text))).toBe(at(copied.source, text));
    }
  });

  it("removes a row", () => {
    const removed = edited({ type: "remove", index: 1 })!;
    expect(removed.source).not.toContain("Two");
    expect(removed.at(at(DATA, '"Three"'))).toBe(at(removed.source, '"Three"'));
    expect(removed.at(at(DATA, '"Two"'))).toBeNull();
  });

  it("does not take a name and its value for a list", () => {
    const pairs = `const links = [["Home", "/"], ["About", "/about"]];`;
    const found = list(pairs, '"About"')!;
    expect(found).toMatchObject({
      current: 1,
      items: [
        { label: "Home", copyable: false },
        { label: "About", copyable: false },
      ],
    });
    expect(
      editItemList(pairs, found, { type: "duplicate", index: 0 }),
    ).toBeNull();
    expect(
      editItemList(pairs, found, { type: "move", index: 0, to: 1 })?.source,
    ).toBe(`const links = [["About", "/about"], ["Home", "/"]];`);
  });

  it("is left to Code with a comment or a spread in it", () => {
    expect(list(`const a = ["x", /* first */ "y"];`, '"y"')).toBeNull();
    expect(list(`const a = [...b, "y"];`, '"y"')).toBeNull();
  });

  it("is read from a page's front matter and from JSON", () => {
    const astro = `---\nif (!x) return Astro.redirect("/");\nconst a = ["x", "y"];\n---\n<p>[</p>\n`;
    const page = dataItemList("src/pages/a.astro", astro, [at(astro, '"y"')])!;
    expect(page.items.map(({ start, end }) => astro.slice(start, end))).toEqual(
      ['"x"', '"y"'],
    );
    const json = `{\n  "a": [\n    { "title": "X" },\n    { "title": "Y" }\n  ]\n}\n`;
    const data = dataItemList("src/a.json", json, [at(json, '"Y"')])!;
    expect(data).toMatchObject({ current: 1 });
    expect(
      JSON.parse(
        editItemList(json, data, { type: "move", index: 1, to: 0 })!.source,
      ),
    ).toEqual({ a: [{ title: "Y" }, { title: "X" }] });
  });
});

const PAGE = `export function Page() {
  return (
    <main>
      <h1>Title</h1>
      <div className="grid">
        <article className="card" id="first"><h2>One</h2><a href="#first">Go</a></article>
        <article className="card"><h2>Two</h2></article>
        <article className="card"><h2>Three</h2></article>
        <article className="wide"><h2>Wide</h2></article>
      </div>
    </main>
  );
}
`;

describe("elements written one after another", () => {
  const elements = (source: string) => readComponentElements(source)!;
  const keyOf = (source: string, text: string) =>
    elements(source).find(({ start }) => start === at(source, text))!.key;
  const list = (source: string, text: string) =>
    elementItemList("src/p.tsx", source, elements(source), keyOf(source, text));

  it("is the nearest run of the same kind around the selection", () => {
    expect(list(PAGE, "<h2>Two")).toMatchObject({
      kind: "elements",
      current: 1,
      items: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
    });
    expect(list(PAGE, "<h1>")).toBeNull();
    expect(list(PAGE, "<h2>Wide")).toBeNull();
  });

  it("moves one to any place and follows the selection", () => {
    const found = list(PAGE, "<h2>One")!;
    const moved = editItemList(PAGE, found, { type: "move", index: 0, to: 2 })!;
    expect(
      list(moved.source, "<h2>One")?.items.map(({ label }) => label),
    ).toEqual(["Two", "Three", "One"]);
    for (const text of [
      "<h1>",
      "<h2>One",
      "<h2>Two",
      "<h2>Three",
      "<h2>Wide",
    ]) {
      expect(moved.at(at(PAGE, text))).toBe(at(moved.source, text));
    }
  });

  it("copies one on a line of its own, its id and what says it new", () => {
    const copied = editItemList(
      PAGE,
      list(PAGE, "<h2>One")!,
      { type: "duplicate", index: 0 },
      elements(PAGE),
    )!;
    expect(copied.source).toContain(
      `<a href="#first">Go</a></article>\n        <article className="card" id="first-2"><h2>One</h2><a href="#first-2">Go</a></article>\n        <article className="card"><h2>Two`,
    );
  });

  it("offers no copy when an id could be there twice", () => {
    const source = `const P = () => <ul>\n  <li id={x}>A</li>\n  <li {...rest}>B</li>\n  <li>C</li>\n</ul>;`;
    expect(
      list(source, "<li>C")?.items.map(({ copyable }) => copyable),
    ).toEqual([false, false, true]);
    expect(
      editAstroElement(source, elements(source), keyOf(source, "<li id"), {
        type: "duplicate",
      }),
    ).toEqual({ ok: false, reason: "not-editable" });
  });

  it("takes uses of one component for a list", () => {
    const source = `const P = () => <div>\n  <Card title="A" className="x" />\n  <Card title="B" />\n</div>;`;
    expect(list(source, '<Card title="B"')).toMatchObject({
      current: 1,
      items: [{ label: "A" }, { label: "B" }],
    });
  });
});
