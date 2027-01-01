import { describe, expect, it } from "vitest";

import { comparePublished } from "./published-literal";

const PUBLISHED = `const rows = [{ title: "One", n: 1 }, { title: "Two", n: 2 }];
export const P = () => (
  <main>
    <h1 class="big">Hello there</h1>
    <p>Same words</p>
    <p>Say <strong>this</strong> now</p>
    <a href="/old">Go</a>
  </main>
);
`;
const was = (current: string, text: string, published = PUBLISHED) => {
  const start = current.indexOf(text);
  expect(start).toBeGreaterThan(-1);
  return comparePublished(published, current).at(start, start + text.length);
};
const edit = (...pairs: [string, string][]) =>
  pairs.reduce((text, [from, to]) => text.replace(from, to), PUBLISHED);

describe("comparePublished", () => {
  it("knows a changed text, link and value, each by itself", () => {
    const current = edit(
      ["Hello there", "Good morning to you"],
      ['"/old"', '"/a/new-one"'],
      ['"One"', '"First of all"'],
      ['"Two"', '"Second"'],
    );
    expect(was(current, "Good morning to you")).toBe("Hello there");
    expect(was(current, '"/a/new-one"')).toBe('"/old"');
    expect(was(current, '"First of all"')).toBe('"One"');
    expect(was(current, '"Second"')).toBe('"Two"');
    expect(was(current, "Same words")).toBeNull();
  });

  it("brings back an emptied text", () => {
    const current = edit(["Hello there", ""]);
    const at = current.indexOf("</h1>");
    expect(comparePublished(PUBLISHED, current).at(at, at)).toBe("Hello there");
  });

  it("keeps the marks of a formatted text", () => {
    const current = edit(["Say <strong>this</strong> now", "<em>That</em>"]);
    expect(was(current, "<em>That</em>")).toBe("Say <strong>this</strong> now");
  });

  it("finds it below lines written since", () => {
    const current = edit(
      ["    <h1", '    <div class="new">New</div>\n    <h1'],
      ["Hello there", "Hi"],
    );
    const start = current.indexOf("Hi</h1>");
    expect(comparePublished(PUBLISHED, current).at(start, start + 2)).toBe(
      "Hello there",
    );
  });

  it("offers nothing for what was not published", () => {
    const current = edit([
      "    <p>Same words</p>\n",
      "    <p>Same words</p>\n    <p>Copied words</p>\n",
    ]);
    expect(was(current, "Copied words")).toBeNull();
    expect(was(PUBLISHED, "Hello there")).toBeNull();
    expect(
      was("<section><h2>Else</h2></section>", "Else", PUBLISHED),
    ).toBeNull();
  });
});
