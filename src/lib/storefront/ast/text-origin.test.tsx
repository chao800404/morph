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

describe("a text read by a name the code works out", () => {
  const COPY = "src/copy.ts";
  const files = (read: string): Record<string, string> => ({
    [COPY]: `export const COPY = {
  en: { music: "Play", sound: "Play", hint: "Tip", about: (n: number) => n + " items", deep: { a: "b" } },
  fr: { music: "Jouer", sound: "Jouer", hint: "Aide", about: (n: number) => n + " choses", deep: { a: "c" } },
};`,
    [HERE]: `import { COPY } from "@/copy";
const ROWS: Array<{ id: string; label: "music" | "sound" }> = [
  { id: "a", label: "music" }, { id: "b", label: "sound" },
];
export default function Page() {
  const lang = Math.random() > 2 ? "fr" : "en";
  const copy = COPY[lang];
  return <ul>{ROWS.map((row) => <li key={row.id}>{${read}}</li>)}</ul>;
}`,
  });

  it("is the one of the row it is drawn for", () => {
    const own = files("copy[row.label]");
    const of = draw(own);
    const start = own[COPY]!.indexOf('"Play"');
    expect(of("li")).toMatchObject([{ path: COPY, start }]);
    expect(of("li", 1)).toMatchObject([
      { path: COPY, start: own[COPY]!.indexOf('"Play"', start + 1) },
    ]);
  });

  it("is found by its words beside what shows no text", () => {
    // String() is not followed, so any name of the table may be meant.
    const of = draw(files('copy[String("hint")]'));
    expect(of("li")).toMatchObject([{ path: COPY, value: "Tip" }]);
  });
});

describe("a text that is given another value later", () => {
  const show = (change: string, shown = "item.title") =>
    page(`const item: any = { title: "Before", note: "Same" };
${change}
export default function Page() {
  return <b>{${shown}}</b>;
}`)("b")[0];

  it.each([
    ["set", `item.title = "Before";`],
    ["set by its name", `item["title"] = "Before";`],
    ["set by any name", `for (const k of ["title"]) item[k] = "Before";`],
    ["assigned", `Object.assign(item, { title: "Before" });`],
    ["defined", `Object.defineProperty(item, "title", { value: "Before" });`],
    ["reflected", `Reflect.set(item, "title", "Before");`],
  ])("is not taken from where it was first written: %s", (_name, change) => {
    expect(show(change)).toMatchObject({ expression: "item.title" });
  });

  it("is still found when only something else is set", () => {
    expect(show(`item.title = "After";`, "item.note")).toMatchObject({
      value: "Same",
    });
  });
});

describe("a text that is not what is shown in the end", () => {
  const first = (source: string) => page(source)("b")[0];
  const READ = `const read = (text: string): any => [text].join("");\n`;
  it.each([
    ["an answer left out", `function t(skip) { if (skip) return; return "Same"; }`, `t(true) ?? read("Same")`],
    ["no answer at the end", `function t(skip) { if (!skip) return "Same"; }`, `t(true) ?? read("Same")`],
    ["an async answer's other form", `const t = (on) => on && "Same";`, `t(false) || read("Same")`],
    ["a spread that takes its place", `const c = { ...{ title: "Same" }, ...{ title: read("Same") } };`, "c.title"],
    ["set by the name of its module", `import * as d from "@/d"; d.item.title = read("Same");`, "d.item.title"],
  ])("is not taken: %s", (_name, code, shown) => {
    const of = page(
      `${code.startsWith("import") ? code.replace("; ", ";\n" + READ) : READ + code}
export default () => <b>{${shown}}</b>;`,
      { "src/d.ts": `export const item = { title: "Same" };` },
    );
    expect(of("b")[0]).toMatchObject({ expression: expect.any(String) });
  });

  it("offers no markup that another value replaces", () => {
    const of = page(`const live = { __html: "Read <i>live</i>" };
export default () => <b dangerouslySetInnerHTML={{ __html: "Read <i>old</i>", ...live }} />;`);
    expect(of("b")).toEqual([{ expression: expect.any(String), line: 2 }]);
    document.body.innerHTML = "";
    expect(
      first(`export default () => <b dangerouslySetInnerHTML={{ __html: "Read <i>old</i>" }} />;`),
    ).toMatchObject({ value: "Read" });
  });

  it("gives up in time where the ways to it are too many", () => {
    const names = Array.from({ length: 30 }, (_, n) =>
      n === 0 ? `const k0 = "a";` : `const k${n} = flag ? k${n - 1} : k${n - 1};`,
    );
    const before = performance.now();
    expect(
      first(`const flag = Math.random() > 2;
const table = { a: "Same", b: "Other" };
${names.join("\n")}
export default () => <b>{table[k29]}</b>;`),
    ).toMatchObject({ expression: "table[k29]" });
    expect(performance.now() - before).toBeLessThan(8000);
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
    expect(write("= `a`;", "template", "a\r\nb")).toBe("`a\\r\nb`");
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
          .map((entry) => entry.slice(0, entry.lastIndexOf("@")))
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

/** The row each `tag` on the page is said to be of. */
const rowsOf = (files: Record<string, string>, tag: string) => {
  draw(files);
  const key = readComponentElements(files[HERE]!)!.find(
    (element) => element.tag === tag,
  )!.key;
  return [...document.querySelectorAll(tag)].map(
    (element) =>
      mappedRows({
        path: HERE,
        key,
        read: (path) => files[path],
        renderPath: elementRenderPath(element),
      })?.row ?? null,
  );
};

it.each([
  ["as it is written", "", "L.map(ROW)", [0, 1, 2]],
  ["filtered in a variable", "const s = L.filter((n) => n !== 'a');", "s.map(ROW)", [0, 2]],
  ["sorted in a variable", "const s = [...L].sort();", "s.map(ROW)", [1, 0, 2]],
  ["sorted where it is", "L.sort();", "L.map(ROW)", [1, 0, 2]],
  ["swapped where it is", "[L[0], L[1]] = [L[1], L[0]];", "L.map(ROW)", [1, 0, 2]],
  ["turned by a helper", "const flip = (a) => a.reverse(); flip(L);", "L.map(ROW)", [2, 1, 0]],
  ["turned once drawn", "", "L.map(ROW).reverse()", [2, 1, 0]],
  ["cut once drawn", "", "L.map(ROW).slice(1)", [1, 2]],
  ["drawn after another", "", "[<b key='first' />, ...L.map(ROW)]", [0, 1, 2]],
  ["read from its end", "", "L.map((_, i) => { const n = L[L.length - 1 - i]; return <li key={n} />; })", [2, 1, 0]],
  // No value of a row: nothing on the page says which one it is.
  ["keyed by place", "", "[...L].reverse().map((n, i) => <li key={i} />)", [null, null, null]],
  ["without a key", "", "L.map((n) => <li />)", [null, null, null]],
])("knows the row of a list %s by its key", (_name, code, list, rows) => {
  const source = `const L = ["b", "a", "c"];
${code}
export default () => <ul>{${list.replace("ROW", "(n) => <li key={n} />")}}</ul>;`;
  expect(rowsOf({ [HERE]: source }, "li")).toEqual(rows);
});

it("knows a row by the id its component is keyed with, in another file", () => {
  const files = {
    [HERE]: `import { L } from "@/data";
import "@/turn";
const Card = ({ c }) => <article><h2>{c.t}</h2></article>;
export default () => <main>{L.map((c) => <Card key={c.id} c={c} />)}</main>;`,
    "src/data.ts": `export const L = [{ id: 2, t: "Same" }, { id: 1, t: "Same" }];`,
    "src/turn.ts": `import { L } from "@/data";\nL.reverse();`,
  };
  expect(rowsOf(files, "article")).toEqual([1, 0]);
  document.body.innerHTML = "";
  expect(rowsOf(files, "h2")).toEqual([1, 0]);
});

it("does not take one of several things drawn for a row as the row", () => {
  const source = `const L = ["b", "a"];
export default () => <dl>{L.map((n) => [<dt key={n} />, <dd key={n + n} />])}</dl>;`;
  expect(rowsOf({ [HERE]: source }, "dd")).toEqual([null, null]);
});
