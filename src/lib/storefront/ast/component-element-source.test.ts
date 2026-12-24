import { describe, expect, it } from "vitest";

import {
  editAstroElement,
  type AstroElement,
  type AstroElementEdit,
} from "./astro-element-source";
import { readComponentElements } from "./component-element-source";

const page = (jsx: string) => `import { Link } from "@tanstack/react-router";

function Page({ items, open, rest }) {
  return (
${jsx}
  );
}
`;

const read = (source: string) => readComponentElements(source)!;

/** The elements, by what their source begins with. */
const at = (source: string, start: string): AstroElement => {
  const found = read(source).find((element) =>
    source.startsWith(start, element.start),
  );
  if (!found) throw new Error(`no ${start}`);
  return found;
};

function edit(source: string, start: string, change: AstroElementEdit) {
  const result = editAstroElement(
    source,
    read(source),
    at(source, start).key,
    change,
  );
  if (result.ok && result.elements) {
    expect(result.elements, "carried over as a new read says").toEqual(
      read(result.source),
    );
  }
  return result;
}

const literal = (element: AstroElement, name: "class" | "href" | "src") => {
  const attribute = element.attributes[name];
  return attribute.state === "literal" ? attribute.value : attribute.state;
};

describe("the elements of a component's source", () => {
  it("are where the preview says they are, with their own text", () => {
    const source = page(
      `    <main>\n      <h1 className="big">Hello   &amp;\n        you</h1>\n    </main>`,
    );
    const heading = at(source, "<h1");
    expect(heading.key).toBe("6:7");
    expect(heading.texts.map((text) => text.value)).toEqual(["Hello & you"]);
    expect(literal(heading, "class")).toBe("big");
    expect(at(source, "<main").texts).toEqual([]);
  });

  it("read a Link as the link it draws", () => {
    const source = page(
      `    <p>\n      <Link to="/about">About</Link>\n      <a href="/x">X</a>\n    </p>`,
    );
    expect(at(source, "<Link").renders).toBe("a");
    expect(literal(at(source, "<Link"), "href")).toBe("/about");
    expect(literal(at(source, "<a"), "href")).toBe("/x");
  });

  it("offer nothing an expression or a spread gives", () => {
    const source = page(
      `    <p className={open ? "a" : "b"}>\n      <a {...rest} href="/x">{open}</a>\n      <b dangerouslySetInnerHTML={rest}></b>\n    </p>`,
    );
    expect(literal(at(source, "<p"), "class")).toBe("dynamic");
    expect(literal(at(source, "<a"), "href")).toBe("dynamic");
    expect(at(source, "<a").texts).toEqual([]);
    expect(at(source, "<b").texts).toEqual([]);
  });

  it("are a list's only inside its loop, not for being in a component", () => {
    const source = page(
      `    <ul>\n      {items.map((item) => <li key={item}>Row</li>)}\n      {open && <em>Open</em>}\n    </ul>`,
    )
      .replace("function Page(", "const Page = (")
      .replace(") {\n  return", ") => {\n  return");
    expect(at(source, "<ul")).toMatchObject({ repeated: false });
    expect(at(source, "<li")).toMatchObject({
      repeated: true,
      removable: false,
    });
    expect(at(source, "<em")).toMatchObject({
      repeated: false,
      conditional: true,
      removable: false,
    });
  });

  it("are none where the file cannot be read", () => {
    expect(readComponentElements("const = <p>")).toBeNull();
  });
});

describe("a change of a component's element", () => {
  const source = page(
    `    <main>\n      <p>One</p>\n      <Link to="/about">About</Link>\n      <img src="/a.png" />\n    </main>`,
  );

  it("replaces its text alone, and what JSX would read is escaped", () => {
    expect(
      edit(source, "<p", { type: "text", index: 0, value: "a < {b} & c" }),
    ).toMatchObject({
      ok: true,
      source: source.replace("One", "a &lt; &#123;b&#125; &amp; c"),
    });
  });

  it("writes a link where the element says it", () => {
    const change = (value: string) =>
      ({ type: "attribute", name: "href", value }) as const;
    expect(edit(source, "<Link", change("/new"))).toMatchObject({
      source: source.replace('to="/about"', 'to="/new"'),
    });
    const bare = source.replace(' to="/about"', "");
    expect(edit(bare, "<Link", change("/new"))).toMatchObject({
      source: bare.replace("<Link", '<Link to="/new"'),
    });
  });

  it("writes a class as className", () => {
    expect(
      edit(source, "<p", { type: "attribute", name: "class", value: "x" }),
    ).toMatchObject({ source: source.replace("<p>", '<p className="x">') });
  });

  it("takes an element out with its line, or changes places with the next", () => {
    expect(edit(source, "<p", { type: "remove" })).toMatchObject({
      source: source.replace("      <p>One</p>\n", ""),
      key: null,
    });
    expect(
      edit(source, "<p", { type: "move", direction: "down" }),
    ).toMatchObject({
      source: source.replace(
        '<p>One</p>\n      <Link to="/about">About</Link>',
        '<Link to="/about">About</Link>\n      <p>One</p>',
      ),
      key: "7:7",
    });
  });

  it("does not take out what the component returns", () => {
    expect(edit(source, "<main", { type: "remove" })).toMatchObject({
      ok: false,
    });
  });
});
