// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";

import {
  elementOwnText,
  elementRenderPath,
  markComponentUses,
} from "../editor/component-uses";
import { collectPreviewEditableNodes } from "../editor/preview-dom";
import { readComponentElements } from "./component-element-source";
import { injectPreviewBindings } from "./inject-preview-bindings";
import {
  componentComputedTexts,
  holdsTextLiteral,
  mappedRows,
  writeTextLiteral,
} from "./text-origin";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as Record<string, unknown>).CSS ??= { escape: String };

const kit = {
  Button: ({ children }: any) =>
    React.createElement(
      "button",
      null,
      React.createElement("b", null, children),
    ),
};

afterEach(() => {
  document.body.innerHTML = "";
});

/** Draws `src/routes/index.tsx` of `files` as the preview does. */
function draw(files: Record<string, string>) {
  const copies = new Map(
    injectPreviewBindings(
      Object.entries(files).map(([path, content]) => ({ path, content })),
    ).files.map((file) => [file.path, file.content]),
  );
  const modules = new Map<string, any>();
  const load = (path: string): any => {
    if (modules.has(path)) return modules.get(path);
    const module = { exports: {} as any };
    modules.set(path, module.exports);
    const content = copies.get(path)!;
    if (path.endsWith(".json")) {
      const value = JSON.parse(content);
      modules.set(path, { __esModule: true, default: value });
      return modules.get(path);
    }
    const { outputText } = ts.transpileModule(content, {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    new Function("require", "module", "exports", outputText)(
      (name: string) => {
        if (name === "kit") return kit;
        if (name === "react") return React;
        if (name.startsWith("react/")) return jsxRuntime;
        const base = name.replace("@/", "src/");
        return load(
          ["", ".ts", ".tsx"].map((e) => base + e).find((p) => copies.has(p))!,
        );
      },
      module,
      module.exports,
    );
    modules.set(path, module.exports);
    return module.exports;
  };
  const Page = load("src/routes/index.tsx").default;
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => createRoot(host).render(React.createElement(Page)));
  markComponentUses();
  return (selector: string, nth = 0) => {
    const element = document.querySelectorAll<HTMLElement>(selector)[nth]!;
    const location = element.dataset.morphLoc!;
    const [, path, key] = /^(.+?):(\d+:\d+)$/.exec(location)!;
    return componentComputedTexts({
      path: path!,
      key: key!,
      read: (from) => files[from],
      renderPath: elementRenderPath(element),
      shown: elementOwnText(element),
    }).map(({ origin, expression, line }) =>
      origin
        ? {
            path: origin.path,
            start: origin.start,
            written: files[origin.path]!.slice(origin.start, origin.end),
            value: origin.value,
          }
        : { expression, line },
    );
  };
}

const page = (source: string, more: Record<string, string> = {}) =>
  draw({ "src/routes/index.tsx": source, ...more });
const HERE = "src/routes/index.tsx";

describe("where a computed text was written", () => {
  it("is a constant of the module or of the component", () => {
    const of = page(`const title = "Hello";
const site = { name: "Shop", nav: { cta: \`Go\` } } as const;
export default function Page() {
  const inner = 'It\\'s';
  const { nav: { cta } } = site;
  return <main><h1>{title}</h1><h2>{site.name}</h2><h3>{inner}</h3><h4>{cta}</h4></main>;
}
`);
    expect(of("h1")).toMatchObject([{ path: HERE, written: '"Hello"' }]);
    expect(of("h2")[0]).toMatchObject({ written: '"Shop"' });
    expect(of("h3")[0]).toMatchObject({ value: "It's" });
    expect(of("h4")[0]).toMatchObject({ written: "`Go`" });
  });

  it("is the row of a list, also where two rows say the same", () => {
    const source = `const items = [{ t: "One" }, { t: "Same" }, { t: "Same", u: 1 }];
export default () => <ul>{items.map((item) => <li key={item.t + item.u}>{item.t}</li>)}</ul>;
`;
    const of = page(source);
    expect(of("li", 0)[0]).toMatchObject({ value: "One" });
    expect(of("li", 1)[0]).toMatchObject({ start: source.indexOf('"Same"') });
    expect(of("li", 2)[0]).toMatchObject({
      start: source.lastIndexOf('"Same"'),
    });
  });

  it("is the shown row of a sorted list, and none when two say the same", () => {
    const of =
      page(`const items = [{ t: "b" }, { t: "a" }, { t: "x" }, { t: "x" }];
export default () => (
  <ul>
    {[...[1]].map((n) => <i key={n}>{n}</i>)}
    {items.slice().sort((p, q) => (p.t < q.t ? -1 : 1)).map(({ t }, i) => <li key={i}>{t}</li>)}
  </ul>
);
`);
    expect(of("li", 0)[0]).toMatchObject({ value: "a" });
    expect(of("li", 1)[0]).toMatchObject({ value: "b" });
    expect(of("li", 2)).toEqual([{ expression: "t", line: 5 }]);
  });

  it("is the data file it was imported from", () => {
    const of = page(
      `import { site as shop } from "@/data/index.ts";
import words from "@/data/words.json";
import * as all from "@/data/site";
export default () => <main><h1>{shop.name}</h1><h2>{words.hero.title}</h2><h3>{all.site.name}</h3></main>;
`,
      {
        "src/data/index.ts": `export { site } from "@/data/site";\n`,
        "src/data/site.ts": `export const site = { name: "Shop" };\n`,
        "src/data/words.json": `{ "hero": { "title": "Hi" } }\n`,
      },
    );
    expect(of("h1")[0]).toMatchObject({
      path: "src/data/site.ts",
      written: '"Shop"',
    });
    expect(of("h2")[0]).toMatchObject({
      path: "src/data/words.json",
      written: '"Hi"',
    });
    expect(of("h3")[0]).toMatchObject({ path: "src/data/site.ts" });
  });

  it("is the use of a component that gave it, each use its own", () => {
    const of = page(
      `import { memo } from "react";
import Heading from "@/components/heading";
const Box = ({ children }) => <div>{children}</div>;
const Tag = memo(({ children, tone = "Plain" }) => <em><i>{tone}</i><u>{children}</u></em>);
const rows = [{ name: "R1" }, { name: "R2" }];
export default () => (
  <main>
    <Heading title="First" />
    <Box><Heading title={"Second"} /></Box>
    {rows.map((row) => <Heading key={row.name} title={row.name} />)}
    <Tag tone="Loud">
      Read &amp; go
    </Tag>
    <Tag>x</Tag>
  </main>
);
`,
      {
        "src/components/heading.tsx": `const Frame = ({ children }) => <section>{children}</section>;
export default function Heading({ title }: { title: string }) {
  return <Frame><h2>{title}</h2></Frame>;
}
`,
      },
    );
    expect(of("h2", 0)[0]).toMatchObject({ path: HERE, written: '"First"' });
    expect(of("h2", 1)[0]).toMatchObject({ written: '"Second"' });
    expect(of("h2", 2)[0]).toMatchObject({ value: "R1" });
    expect(of("h2", 3)[0]).toMatchObject({ value: "R2" });
    expect(of("u", 0)[0]).toMatchObject({
      written: "Read &amp; go",
      value: "Read & go",
    });
    expect(of("i", 0)[0]).toMatchObject({ written: '"Loud"' });
    // Not given: the default is what it shows.
    expect(of("i", 1)[0]).toMatchObject({ written: '"Plain"' });
  });

  it("is what a condition shows, and what a package's button was given", () => {
    const of = page(`import { Button } from "kit";
const on = false;
const label = "Buy";
export default () => <main><p>{on ? "Yes" : "No"}</p><Button>{label}</Button></main>;
`);
    expect(of("p")[0]).toMatchObject({ written: '"No"' });
    expect(of("button")[0]).toMatchObject({ written: '"Buy"' });
  });

  it("stays read-only, with its line, where no one place says it", () => {
    const of = page(`let changing = "a";
const price = 3;
const name = "N";
const spread = [...["s"], "t"];
const shout = (text) => text.toUpperCase();
export default ({ given = shout("g") }) => (
  <main>
    <h1>{changing}</h1>
    <h2>{\`Only \${price}\`}</h2>
    <h3>{name + "!"}</h3>
    <h4>{shout(name)}</h4>
    <h5>{spread[1]}</h5>
    <h6>{given}</h6>
  </main>
);
`);
    for (const [index, tag] of ["h1", "h2", "h3", "h4", "h5", "h6"].entries()) {
      expect(of(tag)).toEqual([
        { expression: expect.any(String), line: 8 + index },
      ]);
    }
  });

  it("reads the nearest name, not one it hides", () => {
    const of = page(`const title = "outer";
export default () => {
  const title = "inner";
  return <h1>{title}</h1>;
};
`);
    expect(of("h1")[0]).toMatchObject({ value: "inner" });
  });

  it("does not follow a name back into itself", () => {
    expect(
      componentComputedTexts({
        path: "src/x.tsx",
        key: "2:22",
        read: (path) =>
          ({
            "src/x.tsx": `import { a } from "./a";\nexport default () => <h1>{a}</h1>;`,
            "src/a.ts": `export { a } from "./b";`,
            "src/b.ts": `export { a } from "./a";`,
          })[path],
        renderPath: [],
        shown: "x",
      }),
    ).toMatchObject([{ origin: null }]);
  });
});

describe("writing a text where it stands", () => {
  const write = (source: string, kind: any, value: string) => {
    const literal = { start: 2, end: source.length - 1, value: "", kind };
    return writeTextLiteral(source, literal, value).slice(2, -1);
  };
  it("keeps the way it was written, and stays valid", () => {
    expect(write(`= 'a';`, "string", `it's "x" \\`)).toBe(`'it\\'s "x" \\\\'`);
    expect(write(`= "a";`, "string", `it's "x"`)).toBe(`"it's \\"x\\""`);
    expect(write("= `a`;", "template", "a`b${c}")).toBe("`a\\`b\\${c}`");
    expect(write(`: "a"}`, "json", `q"`)).toBe(`"q\\""`);
    expect(write(`="a">`.replace("=", "x="), "attribute", `a"b&`)).toBe(
      `"a&quot;b&amp;"`,
    );
    expect(write(`e>a<`, "jsx", `{a} <b>`)).toBe("&#123;a&#125; &lt;b&gt;");
  });
  it("knows a place that no longer says it", () => {
    const literal = { start: 4, end: 7, value: "b", kind: "string" as const };
    expect(holdsTextLiteral(`a = "b"`, literal)).toBe(true);
    expect(holdsTextLiteral(`a = "c"`, literal)).toBe(false);
    expect(holdsTextLiteral(`a = b+c`, literal)).toBe(false);
  });
});

it("the tree lists the selected item of a list as it was drawn", () => {
  page(`const KINDS = ["one", "two", "three"];
const Cell = () => <span>x</span>;
const Box = ({ children }) => <section>{children}</section>;
function Visual({ kind }) {
  if (kind === "one") return <div className="a"><Cell /><Cell /></div>;
  if (kind === "two") return <div className="b"><Cell /><Cell /><Cell /></div>;
  return <div className="c"><i>fish</i></div>;
}
export default () => (
  <main>
    <Box><h1>A</h1></Box>
    <Box><p>B</p></Box>
    <div>{KINDS.map((kind) => <article key={kind}><Visual kind={kind} /></article>)}</div>
  </main>
);`);
  const tree = (selected?: Element | null) => {
    const nodes = collectPreviewEditableNodes(document, {
      routePath: "/",
      selected,
      drawnBy: (element) =>
        elementRenderPath(element)
          .map((entry) => entry.replace(/@\d+$/, ""))
          .join("|"),
    });
    const depth = (id: string | null): number =>
      id ? 1 + depth(nodes.find((node) => node.id === id)!.parentId) : 0;
    return nodes.map(
      ({ label, parentId }) => "-".repeat(depth(parentId)) + label,
    );
  };
  // Two uses of one wrapper are not items of a list: all they hold is there.
  const around = ["Main", "-Section ×2", "--H1", "--P", "-Div"];
  expect(tree()).toEqual([
    ...around,
    "--Article ×3",
    "---Div",
    "----Span ×2",
  ]);
  expect(tree(document.querySelector(".b span"))).toEqual([
    ...around,
    "--Article ×3",
    "---Div",
    "----Span ×3",
  ]);
  expect(tree(document.querySelector(".c"))).toEqual([
    ...around,
    "--Article ×3",
    "---Div",
    "----I",
  ]);
});

it.each([
  ["a copied and sorted list", "{[...L].sort(byText).map((c) => CARD)}", ""],
  ["Array.from", "{Array.from(L, (c) => CARD)}", ""],
  ["reduce", "{L.reduce((all, c) => [...all, CARD], [])}", ""],
  ["forEach", "{drawn}", "const drawn = []; L.forEach((c) => { drawn.push(CARD); });"],
  ["for of", "{drawn}", "const drawn = []; for (const c of L) drawn.push(CARD);"],
])("finds the texts and the list of %s", (_name, body, code) => {
  const card = "<article key={c.t}><h2>{c.t}</h2></article>";
  const source = `const L = [{ t: "Bb" }, { t: "Aa" }, { t: "Cc" }];
const byText = (a, b) => (a.t < b.t ? -1 : 1);
export default () => {
  ${code.replace("CARD", card)}
  return <ul>${body.replace("CARD", card)}</ul>;
};`;
  const of = page(source);
  for (const [index, element] of [
    ...document.querySelectorAll("h2"),
  ].entries()) {
    const said = element.textContent!;
    expect(of("h2", index)).toMatchObject([
      { path: HERE, start: source.indexOf(`"${said}"`) },
    ]);
  }
  const [card1] = readComponentElements(source)!.filter(
    ({ tag }) => tag === "article",
  );
  expect(card1!.repeated).toBe(true);
  const rows = mappedRows({
    path: HERE,
    key: card1!.key,
    read: () => source,
    renderPath: [],
  });
  // The order a sorted list is drawn in is not the source's.
  if (!body.includes("sort")) {
    expect(rows).toMatchObject({ start: source.indexOf("[{"), whole: true });
  }
});

it.each([
  ["as it is written", "", "L", [0, 1, 2]],
  ["through a variable", "const s = L;", "s", [0, 1, 2]],
  ["copied", "const s = [...L];", "s", [0, 1, 2]],
  ["filtered before", "const s = L.filter((n) => n !== 'a');", "s", null],
  ["sorted before", "const s = [...L].sort();", "s", null],
  ["cut before and copied", "const s = L.slice(1);", "[...s]", null],
  ["sorted where it is", "L.sort();", "L", null],
  ["swapped where it is", "[L[0], L[1]] = [L[1], L[0]];", "L", null],
  // Only the copy is in another order.
  ["beside a sorted copy", "const s = [...L].sort();", "L", [0, 1, 2]],
])(
  "takes the place on the page for the row of a list %s only when it is",
  (_name, code, list, rows) => {
    // Names that are shown nowhere: no text says which one it is.
    const source = `const L = ["b", "a", "c"];
${code}
export default () => <ul>{${list}.map((n) => <li key={n}><hr /></li>)}</ul>;`;
    draw({ [HERE]: source });
    const key = readComponentElements(source)!.find(
      ({ tag }) => tag === "li",
    )!.key;
    const found = [...document.querySelectorAll("li")].map(
      (element) =>
        mappedRows({
          path: HERE,
          key,
          read: () => source,
          renderPath: elementRenderPath(element),
        })!.row,
    );
    expect(found).toEqual(rows ?? found.map(() => null));
  },
);

it("does not take one of several things drawn for a row as the row", () => {
  const source = `const L = ["b", "a"];
export default () => <dl>{L.map((n) => [<dt key="t" />, <dd key="d" />])}</dl>;`;
  draw({ [HERE]: source });
  const element = document.querySelectorAll("dd")[1]!;
  expect(
    mappedRows({
      path: HERE,
      key: readComponentElements(source)!.find(({ tag }) => tag === "dd")!.key,
      read: () => source,
      renderPath: elementRenderPath(element),
    }),
  ).toMatchObject({ row: null, whole: false });
});
