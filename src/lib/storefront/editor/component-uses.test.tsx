// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { act, Children, cloneElement, memo } from "react";
import { createPortal } from "react-dom";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";

import { injectPreviewBindings } from "../ast/inject-preview-bindings";
import {
  COMPONENT_USE_REGISTRY,
  elementOwnText,
  elementRenderPath,
  markComponentUses,
  elementContents,
  createTypedTexts,
  markComponentUsesAround,
} from "./component-uses";
import { resolvePageStandIn } from "./preview-dom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as Record<string, unknown>).CSS ??= { escape: String };

const PATH = "src/routes/index.tsx";
const h = React.createElement;
const LOC = "data-morph-loc";

/** A UI kit as a package has it: nothing of it is the Theme's. */
const kit = {
  Button: ({ children, onSeen, ...rest }: any) => {
    onSeen?.(Object.keys(rest));
    return h("button", { className: "kit" }, h("span", null, children));
  },
  Pair: () => h(React.Fragment, null, h("i", null, "a"), h("b", null, "b")),
  Provider: ({ children }: any) => children,
  Memo: memo(({ label }: any) => h("em", null, label)),
  Dialog: ({ children }: any) =>
    createPortal(h("div", { role: "dialog" }, children), document.body),
  Row: ({ children }: any) =>
    h(
      "div",
      { className: "row" },
      Children.map(children, (child: any) =>
        cloneElement(child, { extra: true }),
      ),
    ),
  Icon: () => h("svg", null, h("path", { d: "M0 0" })),
};

/** The preview copy of a page, as the container's page runs it. */
function page(source: string): (props?: any) => any {
  const { files } = injectPreviewBindings([{ path: PATH, content: source }]);
  const { outputText } = ts.transpileModule(files[0]!.content, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", outputText)(
    (name: string) =>
      name === "kit" ? kit : name === "react" ? React : jsxRuntime,
    module,
    module.exports,
  );
  return module.exports.default;
}

const at = (source: string, text: string, nth = 0) => {
  let offset = -1;
  for (let i = 0; i <= nth; i += 1) offset = source.indexOf(text, offset + 1);
  const before = source.slice(0, offset).split("\n");
  return `${PATH}:${before.length}:${before.at(-1)!.length + 1}`;
};

let root: Root | null = null;
const show = (element: any) => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(element);
  });
  markComponentUses();
  return host;
};
const loc = (selector: string) =>
  document.querySelector(selector)?.getAttribute("data-morph-loc") ?? null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for(COMPONENT_USE_REGISTRY)
  ];
});

describe("where a package's component is used", () => {
  it("is on the outermost element the component draws, and on no other", () => {
    const source = `import { Button } from "kit";
export default () => <main><Button>Buy</Button></main>;
`;
    show(h(page(source)));
    expect(loc("button")).toBe(at(source, "<Button>"));
    expect(loc("button span")).toBeNull();
    expect(loc("main")).toBe(at(source, "<main>"));
  });

  it("gives the component no prop it was not given", () => {
    const seen: string[][] = [];
    const source = `import { Button } from "kit";
export default ({ onSeen }) => <main><Button onSeen={onSeen} id="x">Buy</Button></main>;
`;
    show(h(page(source), { onSeen: (keys: string[]) => seen.push(keys) }));
    expect(seen[0]).toEqual(["id"]);
  });

  it("selects the use for a click anywhere in what it drew", () => {
    const source = `import { Button, Icon } from "kit";
export default () => <main><Button>Buy</Button><Icon /></main>;
`;
    show(h(page(source)));
    const chosen = (selector: string) =>
      resolvePageStandIn(document.querySelector(selector), { routePath: "/" })
        ?.sourceLocation;
    expect(chosen("button span")).toBe(at(source, "<Button>"));
    expect(chosen("path")).toBe(at(source, "<Icon"));
  });

  it("is on each element of a component that draws several", () => {
    const source = `import { Pair } from "kit";
export default () => <main><Pair /></main>;
`;
    show(h(page(source)));
    expect(loc("i")).toBe(at(source, "<Pair"));
    expect(loc("b")).toBe(at(source, "<Pair"));
  });

  it("is the nearest use, and leaves the Theme's own elements theirs", () => {
    const source = `import { Button, Provider } from "kit";
export default () => <Provider><main><Provider><Button>Buy</Button></Provider></main></Provider>;
`;
    show(h(page(source)));
    expect(loc("main")).toBe(at(source, "<main>"));
    expect(loc("button")).toBe(at(source, "<Button>"));
  });

  it("follows memo, a portal, and a parent that clones its children", () => {
    const source = `import { Dialog, Memo, Row, Button } from "kit";
export default () => <main><Memo label="m" /><Dialog><p>In</p></Dialog><Row><Button>Buy</Button></Row></main>;
`;
    show(h(page(source)));
    expect(loc("em")).toBe(at(source, "<Memo"));
    expect(loc("[role=dialog]")).toBe(at(source, "<Dialog"));
    expect(loc(".row")).toBe(at(source, "<Row"));
    // The clone is the parent's: nothing says where it is used.
    expect(loc(".row button")).toBeNull();
  });

  it("works for an element written as a prop, a value or a map's row", () => {
    const source = `import { Button } from "kit";
const kept = <Button>kept</Button>;
const Slot = ({ icon }) => <div>{icon}</div>;
export default ({ on }) => (
  <main>
    <Slot icon={<Button>prop</Button>} />
    {on && <Button>cond</Button>}
    {[1, 2].map((n) => <Button key={n}>{n}</Button>)}
    {kept}
  </main>
);
`;
    show(h(page(source), { on: true }));
    const all = [...document.querySelectorAll("button")].map((button) => [
      button.textContent,
      button.getAttribute("data-morph-loc"),
    ]);
    expect(all).toEqual([
      ["prop", at(source, "<Button>prop")],
      ["cond", at(source, "<Button>cond")],
      ["1", at(source, "<Button key")],
      ["2", at(source, "<Button key")],
      ["kept", at(source, "<Button>kept")],
    ]);
  });

  it("does not change what is served, and hydrates without a warning", () => {
    const source = `import { Button } from "kit";
export default () => <main><Button>Buy</Button></main>;
`;
    const Page = page(source);
    const html = renderToString(h(Page));
    expect(html).toContain('<button class="kit"><span>Buy</span></button>');
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.appendChild(host);
    const errors: unknown[] = [];
    act(() => {
      root = hydrateRoot(host, h(Page), {
        onRecoverableError: (error) => errors.push(error),
      });
    });
    markComponentUses();
    expect(errors).toEqual([]);
    expect(loc("button")).toBe(at(source, "<Button>"));
  });

  it("moves with the source when the page is drawn again", () => {
    const source = `import { Button } from "kit";
export default ({ on }) => (
  <main>
    {on ? <Button>Buy</Button> :
      <Button>Buy</Button>}
  </main>
);
`;
    const Page = page(source);
    show(h(Page, { on: true }));
    const button = document.querySelector("button")!;
    expect(loc("button")).toBe(at(source, "<Button>"));
    act(() => root!.render(h(Page, { on: false })));
    markComponentUsesAround(button.querySelector("span"));
    expect(document.querySelector("button")).toBe(button);
    expect(loc("button")).toBe(at(source, "<Button>", 1));
  });

  it("uses a name the module does not have", () => {
    const source = `import { Button } from "kit";
const __morphUse = "mine";
export default () => <main title={__morphUse}><Button>Buy</Button></main>;
`;
    show(h(page(source)));
    expect(document.querySelector("main")!.title).toBe("mine");
    expect(loc("button")).toBe(at(source, "<Button>"));
  });
});

describe("what drew an element", () => {
  it("names each use and row above it, from the inside out", () => {
    const source = `import { Button } from "kit";
const Card = ({ title }) => <article><h2>{title}</h2></article>;
export default () => (
  <main>
    <Button>Buy</Button>
    {["a", "b"].map((title) => <Card key={title} title={title} />)}
  </main>
);
`;
    show(h(page(source)));
    const second = document.querySelectorAll("h2")[1]!;
    expect(elementRenderPath(second)).toEqual([
      `${at(source, "<h2>")}@0`,
      `${at(source, "<article>")}@0`,
      `${at(source, "<Card")}@1#b`,
      `${at(source, "<main>")}@0`,
    ]);
    expect(elementOwnText(second)).toBe("b");
  });

  it("says where it stands now, however often the page was drawn", () => {
    const row = (line: number, titles: string[]) =>
      h(
        "main",
        { "data-morph-loc": `src/a.tsx:${line}:1` },
        titles.map((title) =>
          h("p", { key: title, "data-morph-loc": `src/a.tsx:${line + 1}:3` }),
        ),
      );
    show(row(1, ["a", "b", "c"]));
    const last = document.querySelectorAll("p")[2]!;
    for (const [line, titles] of [
      [5, ["a", "c"]],
      [6, ["c", "a"]],
      [7, ["a", "b", "c"]],
    ] as const) {
      act(() => root!.render(row(line, [...titles])));
      expect(elementRenderPath(last)).toEqual([
        `src/a.tsx:${line + 1}:3@${titles.indexOf("c" as never)}#c`,
        `src/a.tsx:${line}:1@0`,
      ]);
    }
  });
});

describe("a package's component in an .astro page", () => {
  const loc3 = `${"src/pages/index.astro"}:4:3`;
  const id = `${loc3} 0123abcd ${"a".repeat(64)}`;
  it("is on what stands between the comments", () => {
    document.body.innerHTML = `<main data-morph-loc="src/pages/index.astro:3:1"><!--morph:u ${id}--><svg></svg><style></style><!--/morph:u ${loc3}--><p></p></main>`;
    markComponentUses();
    expect(loc("svg")).toBe(loc3);
    expect(
      document.querySelector("svg")!.getAttribute("data-morph-loc-v"),
    ).toBe("0123abcd");
    expect(loc("style")).toBeNull();
    expect(loc("p")).toBeNull();
  });
  it("is on what an island drew, and claims nothing with one comment lost", () => {
    document.body.innerHTML = `<!--morph:u ${id}--><astro-island><button></button></astro-island><!--/morph:u ${loc3}--><!--morph:u ${id}--><em></em>`;
    markComponentUses();
    expect(loc("astro-island")).toBeNull();
    expect(loc("button")).toBe(loc3);
    expect(loc("em")).toBeNull();
  });
});

describe("a typed text the page's code does not draw", () => {
  let root: Root;
  let typed: ReturnType<typeof createTypedTexts>;
  beforeEach(() => {
    document.body.innerHTML = "<div></div>";
    root = createRoot(document.querySelector("div")!);
    typed = createTypedTexts();
  });
  afterEach(() => act(() => root.unmount()));
  // Whatever the code does to its data, React has what it drew of it.
  const draw = (title: string, name: string) =>
    act(() => root.render(h("p", null, h("b", null, title), "Hi ", name)));
  const title = () => document.querySelector("b")!.firstChild as Text;
  const name = () => document.querySelector("p")!.lastChild as Text;
  const type = (node: Text, text: string) => {
    const before = node.data;
    node.data = text;
    typed.put(node, before);
  };
  const ask = (text: string, replaced: string, selected?: Element) =>
    typed.isUndrawn({ id: 1, text, replaced }, selected);

  it("is put back", () => {
    draw("A", "Ann");
    type(title(), "Typed");
    draw("A", "Ann");
    expect(title().data).toBe("Typed");
    expect(ask("Typed", "A")).toBe(true);
    expect(title().data).toBe("A");
    // Typed letter by letter.
    type(name(), "Ty");
    type(name(), "Typed");
    expect(ask("Typed", "Ann")).toBe(true);
    expect(name().data).toBe("Ann");
  });

  it("says how many other places changed with it", () => {
    const page = (said: string) =>
      act(() =>
        root.render(
          h("p", null, [
            h("b", { key: 1 }, said),
            h("i", { key: 2, title: said }, "x"),
            h("u", { key: 3 }, `More on ${said}`),
            h("s", { key: 4 }, "Shoes"),
          ]),
        ),
      );
    const changed = (text: string) =>
      typed.changedWith({ id: 1, text, replaced: "Shoes" });
    page("Shoes");
    type(title(), "Bo");
    type(title(), "Boots");
    // Nothing was drawn yet.
    expect(changed("Boots")).toBe(0);
    page("Boots");
    expect(changed("Boots")).toBe(2);
    expect(ask("Boots", "Shoes")).toBe(false);
  });

  it("says that the address of its own link changed with it", () => {
    const page = (said: string) =>
      act(() =>
        root.render(
          h("p", null, h("a", { href: `/tags/${said.toLowerCase()}` }, h("b", null, said))),
        ),
      );
    page("Shoes");
    type(title(), "Boots & Co");
    expect(
      typed.changedWith({ id: 1, text: "Boots & Co", replaced: "Shoes" }),
    ).toBe(0);
    page("Boots & Co");
    expect(
      typed.changedWith({ id: 1, text: "Boots & Co", replaced: "Shoes" }),
    ).toBe(1);
  });

  it("is put back to the last text drawn, not one before it", () => {
    draw("A", "First");
    draw("A", "Second");
    type(name(), "Typed");
    expect(ask("Typed", "Second")).toBe(true);
    expect(name().data).toBe("Second");
  });

  it("is put back when it was emptied", () => {
    draw("A", "Ann");
    type(name(), "");
    expect(ask("", "Ann")).toBe(true);
    expect(name().data).toBe("Ann");
    type(name(), "");
    draw("A", "");
    expect(ask("", "Ann")).toBe(false);
  });

  it("is left alone when it is drawn", () => {
    draw("A", "Ann");
    type(title(), "New");
    draw("New", "Ann");
    expect(ask("New", "A")).toBe(false);
    expect(title().data).toBe("New");
  });

  it("is told from every text that was not typed", () => {
    draw("A", "Open");
    // Set by a script of the site, and it holds the letter that was typed.
    name().data = "Saved";
    type(title(), "a");
    draw("a", "Open");
    expect(ask("a", "A")).toBe(false);
    expect(name().data).toBe("Saved");
    // Nor is another write's text put back for this one.
    type(title(), "Cat");
    expect(ask("a", "A")).toBe(false);
    expect(title().data).toBe("Cat");
    expect(ask("Cat", "a")).toBe(true);
  });

  it("is missed where the page was drawn anew with the old one", () => {
    const keyed = (key: string) =>
      act(() => root.render(h("b", { key, [LOC]: "src/a.tsx:1:1" }, "A")));
    keyed("1");
    type(title(), "Typed");
    keyed("2");
    expect(ask("Typed", "A", document.querySelector("b")!)).toBe(false);
    type(title(), "Typed");
    act(() => root.render(h("i")));
    act(() => root.render(h("b", { key: "2", [LOC]: "src/a.tsx:1:1" }, "A")));
    expect(ask("Typed", "A", document.querySelector("b")!)).toBe(true);
  });

  describe("on a served page", () => {
    const serve = (html: string) =>
      typed.served(new DOMParser().parseFromString(html, "text/html"));

    it("is compared with the page sent after it", () => {
      document.body.innerHTML = "<h1>Hello World!</h1><i>Saved</i>";
      const heading = document.querySelector("h1")!;
      serve("<h1>Hello World!</h1><i>Open</i>");
      type(heading.firstChild as Text, "Hello Typed!");
      // The page from before says nothing of it.
      expect(ask("Hello Typed!", "Hello World!")).toBe(false);
      serve("<h1>Hello World!</h1><i>Open</i>");
      expect(ask("Hello Typed!", "Hello World!")).toBe(true);
      expect(document.body.textContent).toBe("Hello World!Saved");
    });

    it("is noticed when it was written to another item of the list", () => {
      document.body.innerHTML = "<i>A</i><i>B</i>";
      const [first, second] = document.querySelectorAll("i");
      type(first!.firstChild as Text, "Typed");
      second!.textContent = "Typed";
      serve("<i>A</i><i>Typed</i>");
      expect(ask("Typed", "A")).toBe(true);
      expect(document.body.textContent).toBe("ATyped");
    });

    it("may be an empty one", () => {
      document.body.innerHTML = "<i>A</i>";
      const node = document.querySelector("i")!.firstChild as Text;
      type(node, "");
      serve("<i></i>");
      expect(ask("", "A")).toBe(false);
      node.data = "A";
      type(node, "");
      serve("<i>A</i>");
      expect(ask("", "A")).toBe(true);
      expect(node.data).toBe("A");
    });
  });
});

it("shows a text of a list's item with that item, not with all of them", () => {
  const card = (title: string) =>
    `<article data-morph-loc="src/a.tsx:3:3"><div data-morph-loc="src/a.tsx:4:5"><h2 data-morph-loc="src/a.tsx:5:7">${title}</h2><p data-morph-loc="src/a.tsx:6:7">About ${title}</p></div></article>`;
  document.body.innerHTML = `<section data-morph-loc="src/a.tsx:1:1"><h1 data-morph-loc="src/a.tsx:2:3">All</h1>${card("One")}${card("Two")}</section>`;
  const texts = (element: Element) =>
    elementContents(element).map(({ text }) => text);
  const [, second] = document.querySelectorAll("article");
  expect(texts(second!.querySelector("p")!)).toEqual(["Two", "About Two"]);
  expect(texts(second!)).toEqual(["Two", "About Two"]);
  // Outside every item, the component as before.
  expect(texts(document.querySelector("h1")!)).toHaveLength(5);
});

it("shows the only item a list has now alone, too", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      h("main", { [LOC]: "src/a.tsx:1:1" }, [
        h("h1", { key: "t", [LOC]: "src/a.tsx:2:1" }, "Title"),
        h("ul", { key: "u", [LOC]: "src/a.tsx:3:1" }, [
          h("li", { key: "one", [LOC]: "src/a.tsx:4:1" }),
        ]),
      ]),
    ),
  );
  expect(
    elementContents(document.querySelector("li")!).map(({ at }) => at),
  ).toEqual(["src/a.tsx:4:1"]);
  act(() => root.unmount());
});

it("reads the paths of a long list in one look at it", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const rows = Array.from({ length: 4000 }, (_, key) =>
    h("i", { key, [LOC]: "src/a.tsx:2:1" }),
  );
  act(() => root.render(h("main", { [LOC]: "src/a.tsx:1:1" }, rows)));
  const last = document.querySelector("i:last-child")!;
  const key = Object.keys(last).find((name) => name.startsWith("__reactFiber$"))!;
  const first = (last as unknown as Record<string, { return: { child: object } }>)[
    key
  ]!.return.child as { sibling: unknown };
  const sibling = first.sibling;
  let looks = 0;
  Object.defineProperty(first, "sibling", {
    configurable: true,
    get: () => ((looks += 1), sibling),
    set() {},
  });
  for (const row of document.querySelectorAll("i")) elementRenderPath(row);
  expect(looks).toBeLessThan(5);
  Object.defineProperty(first, "sibling", { value: sibling, writable: true });
  act(() => root.unmount());
});

it("knows the one item of a list as React has it now", () => {
  const Item = ({ foot }: { foot: boolean }) =>
    h(
      React.Fragment,
      null,
      h("div", { [LOC]: "src/a.tsx:4:1" }),
      foot && h("i", { [LOC]: "src/a.tsx:6:1" }, "foot"),
    );
  const page = (foot: boolean) =>
    h("section", { [LOC]: "src/a.tsx:1:1" }, [
      h("h1", { key: "title", [LOC]: "src/a.tsx:2:1" }, "Title"),
      [h(Item, { key: "one", foot })],
    ]);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const seen = () =>
    elementContents(host.querySelector("section > div")!).map(({ at }) => at);
  act(() => root.render(page(false)));
  // It has nothing of its own, and what stands around it is not the item's.
  expect(seen()).toEqual([]);
  // Now it is only a part of the item, which its first render does not say.
  act(() => root.render(page(true)));
  expect(seen()).toContain("src/a.tsx:6:1");
  act(() => root.unmount());
  host.remove();
});
