// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { elementContents } from "./component-uses";

const at = (line: number, file = "home") => `src/${file}.tsx:${line}:1`;
const show = (html: string) => {
  document.body.innerHTML = html.replace(
    /@(\w+):(\d+)/g,
    (_, file, line) => `data-morph-loc="${at(Number(line), file)}"`,
  );
};
const contentsOf = (selector: string) =>
  elementContents(document.querySelector(selector)!);

afterEach(() => document.body.replaceChildren());

const PAGE = `
<div @shell:1><p @shell:2>Around</p>
  <main @home:1>
    <h1 @home:2>Title</h1>
    <i @home:3 aria-hidden="true">✦</i>
    <span @home:4 aria-hidden="true"><img @home:5 src="/a.png"></span>
    <a @home:6 href="/one"><strong @home:7>One</strong><small @home:8>First</small></a>
    <div @home:9></div>
  </main>
</div>`;

describe("elementContents", () => {
  it("lists every text, link and picture in the page's order", () => {
    show(PAGE);
    expect(
      contentsOf("main").map(({ at: place, tag, text, group }) => [
        place,
        tag,
        text,
        group,
      ]),
    ).toEqual([
      [at(2), "h1", "Title", null],
      [at(3), "i", "✦", null],
      [at(5), "img", "", null],
      [at(6), "a", "", 0],
      [at(7), "strong", "One", 0],
      [at(8), "small", "First", 0],
    ]);
  });

  it("lists an icon with its picture, once for one place", () => {
    show(`<main @home:1>
      <svg @home:2 class="x"><title>Fish</title><path d="M1 1"/></svg>
      <svg @home:2><path d="M1 1"/></svg>
    </main>`);
    const [first, second] = contentsOf("main");
    expect(first).toMatchObject({ at: at(2), tag: "svg", text: "" });
    expect(first!.icon).toContain('d="M1 1"');
    expect(first!.icon).not.toMatch(/class=|data-morph/);
    expect(second!.icon).toBe("");
  });

  it("tells a graphic from an icon", () => {
    show(`<main @home:1>
      <svg @home:2 viewBox="0 0 24 24"><path d="M1 1"/></svg>
      <svg @home:3 viewBox="0 0 800 600"><path d="M1 1"/></svg>
    </main>`);
    const [icon, graphic] = contentsOf("main");
    expect(icon).not.toHaveProperty("graphic");
    expect(graphic).toMatchObject({ graphic: true });
  });

  it("lists a title drawn letter by letter, as one group", () => {
    show(`<main @home:1><h1 @home:2 aria-label="Hi">
      <span @home:3 aria-hidden="true"><b @home:4>H</b></span>
      <span @home:5 aria-hidden="true"><b @home:6>i</b><i @home:7>×</i></span>
    </h1><p @home:8>Hello</p></main>`);
    expect(contentsOf("main").map(({ text, group }) => [text, group])).toEqual([
      ["H", 0],
      ["i", 0],
      ["×", 0],
      ["Hello", null],
    ]);
  });

  it("shows one piece with the rest of its component", () => {
    show(PAGE);
    const contents = contentsOf("strong");
    expect(contents.map(({ tag }) => tag)).toEqual([
      "h1",
      "i",
      "img",
      "a",
      "strong",
      "small",
    ]);
    expect(contents.filter(({ selected }) => selected)).toMatchObject([
      { at: at(7) },
    ]);
  });

  it("shows a card's piece with that card, not those beside it", () => {
    show(`<main @home:1><h1 @home:2>Title</h1><nav @home:3>
      <a @home:4 href="/a"><b @home:5>A</b><small @home:6>First</small></a>
      <a @home:7 href="/b"><b @home:8>B</b><small @home:9>Second</small></a>
    </nav></main>`);
    expect(contentsOf("a + a b").map(({ text }) => text)).toEqual([
      "",
      "B",
      "Second",
    ]);
  });

  it("shows an item of a list alone, also when it says nothing", () => {
    show(`<main @home:1><h1 @home:2>Level 1</h1><fieldset @home:3>
      <button @home:4></button><button @home:4></button>
    </fieldset><ul @home:5><li @home:6>One</li><li @home:6>Two</li></ul></main>`);
    expect(
      contentsOf("button + button").filter(({ text }) => text),
    ).toEqual([]);
    expect(contentsOf("li + li").map(({ text }) => text)).toEqual(["Two"]);
  });

  it("lists a symbol that is all a card's picture is", () => {
    show(`<ul @home:1><article @home:2>
      <div @home:3 aria-hidden="true"><span @home:4>🐟</span><span @home:5>🐟</span></div>
      <h2 @home:6>Three lives</h2>
    </article></ul>`);
    expect(contentsOf("article").map(({ text }) => text)).toEqual([
      "🐟",
      "🐟",
      "Three lives",
    ]);
  });

  it("leaves a section's own content to that section", () => {
    show(
      `<main @home:1><h1 @home:2>A</h1><div data-storefront-section-id="hero"><h2 @hero:1>B</h2></div></main>`,
    );
    expect(contentsOf("main").map(({ text }) => text)).toEqual(["A"]);
  });

  it("keeps the selected one among very many", () => {
    show(
      `<main @home:1>${Array.from({ length: 400 }, (_, index) => `<p @home:${index + 2}>${index}</p>`).join("")}</main>`,
    );
    const contents = contentsOf("p:nth-of-type(390)");
    expect(contents).toHaveLength(120);
    expect(contents.some(({ selected }) => selected)).toBe(true);
  });
});

it("says the language of a text that is in another one than the selection", () => {
  document.body.innerHTML = `<main lang="en" data-morph-loc="a.astro:1:1">
<p data-morph-loc="a.astro:2:1">Blog</p>
<div lang="fr"><p data-morph-loc="a.astro:3:1">Blog</p></div>
<div lang=""><p data-morph-loc="a.astro:4:1">Blog</p></div></main>`;
  expect(
    elementContents(document.querySelector("main")!).map(
      ({ language }) => language,
    ),
  ).toEqual([undefined, "fr", ""]);
});
