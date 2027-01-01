import { describe, expect, it } from "vitest";

import { componentComputedTexts, writeTextLiteral } from "./text-origin";
import { editAstroElement } from "./astro-element-source";
import { readComponentElements } from "./component-element-source";

const PATH = "src/home.tsx";
const computed = (
  source: string,
  tag: string,
  shown: string,
  render = true,
) => {
  const key = readComponentElements(source)!.find((e) => e.tag === tag)!.key;
  return componentComputedTexts({
    path: PATH,
    key,
    read: (path) => (path === PATH ? source : undefined),
    renderPath: render ? [`${PATH}:${key}@0`] : [],
    shown,
  });
};

describe("a text that was emptied", () => {
  const source = `const title = "Levels";
export const Home = () => <a><strong>{title}</strong></a>;
`;

  it("is still found where it was written, and filled again", () => {
    const [text] = computed(source, "strong", "Levels");
    const emptied = writeTextLiteral(source, text!.origin!, "");
    expect(emptied).toContain(`const title = "";`);
    const [empty] = computed(emptied, "strong", "");
    expect(empty!.origin).toMatchObject({ value: "", kind: "string" });
    expect(writeTextLiteral(emptied, empty!.origin!, "Levels")).toBe(source);
  });

  it("is found beside one that still says something", () => {
    const two = `const a = "";
const b = "Two";
export const Home = () => <p>{a}{b}</p>;
`;
    expect(
      computed(two, "p", "Two").map(({ origin }) => origin?.value),
    ).toEqual(["", "Two"]);
  });

  it("is not claimed when it could be either of two", () => {
    const two = `const rows = [{ t: "" }, { t: "" }];
export const Home = () => <ul>{rows.map((row) => <li>{row.t}</li>)}</ul>;
`;
    expect(computed(two, "li", "", false)).toEqual([]);
  });

  it("is not claimed of an element whose expressions say no text", () => {
    const none = `export const Home = ({ on }) => <div>{on}{" "}<b>x</b></div>;
`;
    expect(computed(none, "div", "")).toEqual([]);
  });

  it("leaves a component's child something to fill again", () => {
    const given = `const Card = ({ children }) => <p>{children}</p>;
export const Home = () => <Card>Levels</Card>;
`;
    const start = given.indexOf("Levels");
    expect(
      writeTextLiteral(
        given,
        { start, end: start + 6, value: "Levels", kind: "jsx" },
        "",
      ),
    ).toContain(`<Card>{""}</Card>`);
  });

  it("is emptied and filled in the element's own markup", () => {
    const own = `export const Home = () => <strong>Levels</strong>;
`;
    const edit = (from: string, value: string) => {
      const elements = readComponentElements(from)!;
      const result = editAstroElement(from, elements, elements[0]!.key, {
        type: "text",
        index: 0,
        value,
      });
      return result.ok ? result.source : null;
    };
    const emptied = edit(own, "")!;
    expect(emptied).toContain("<strong></strong>");
    expect(edit(emptied, "Levels")).toBe(own);
  });
});
