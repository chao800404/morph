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
  restoreUndrawnText,
  markComponentUsesAround,
} from "./component-uses";
import { resolvePageStandIn } from "./preview-dom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as Record<string, unknown>).CSS ??= { escape: String };

const PATH = "src/routes/index.tsx";
const h = React.createElement;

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
      `${at(source, "<Card")}@1`,
      `${at(source, "<main>")}@0`,
    ]);
    expect(elementOwnText(second)).toBe("b");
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
  const check = (text: string, replaced: string, rest: unknown[] = []) =>
    restoreUndrawnText(document, { text, replaced }, ...(rest as [never]));
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    document.body.innerHTML = "<div></div>";
    root = createRoot(document.querySelector("div")!);
  });
  afterEach(() => act(() => root.unmount()));
  // Whatever the code does to its data, React has what it drew of it.
  const draw = (title: string, name: string) =>
    act(() => root.render(h("p", null, h("b", null, title), "Hi ", name)));
  const texts = () => [
    document.querySelector("b")!.firstChild as Text,
    document.querySelector("p")!.lastChild as Text,
  ];

  it("is put back, wherever on the page it stands", () => {
    draw("A", "Ann");
    const [title, name] = texts();
    title!.data = "Typed";
    draw("A", "Ann");
    expect(title!.data).toBe("Typed");
    expect(check("Typed", "A")).toBe(true);
    expect(title!.data).toBe("A");
    name!.data = "Typed";
    expect(check("Typed", "Ann")).toBe(true);
    expect(name!.data).toBe("Ann");
  });

  it("is put back to the last text drawn, not one before it", () => {
    draw("A", "First");
    draw("A", "Second");
    const [, name] = texts();
    name!.data = "Typed";
    expect(check("Typed", "Second")).toBe(true);
    expect(name!.data).toBe("Second");
  });

  it("is put back when it was emptied", () => {
    draw("A", "Ann");
    const [, name] = texts();
    name!.data = "";
    expect(check("", "Ann")).toBe(true);
    expect(name!.data).toBe("Ann");
    // An empty text the page has is its own.
    draw("A", "");
    expect(check("", "Ann")).toBe(false);
  });

  it("is left alone when drawn, or when a script wrote something else", () => {
    draw("New", "New");
    expect(check("New", "A")).toBe(false);
    texts()[0]!.data = "Other";
    expect(check("Newer", "A")).toBe(false);
    expect(texts()[0]!.data).toBe("Other");
  });

  it("is missed when the selection shows the old text again", () => {
    draw("A", "Ann");
    const selected = [document.querySelector("b")!];
    expect(check("Typed", "A", [selected])).toBe(true);
    expect(check("Typed", "B", [selected])).toBe(false);
  });

  it("is put back where the page served since does not say it", () => {
    document.body.innerHTML += "<h1>Hello Typed!</h1>";
    const heading = document.querySelector("h1")!;
    const served = (html: string) =>
      new DOMParser().parseFromString(html, "text/html");
    expect(check("Typed", "World")).toBe(false);
    expect(check("Typed", "World", [[], served("<h1>Hello Typed!</h1>")])).toBe(
      false,
    );
    expect(check("Typed", "World", [[], served("<h1>Hello World!</h1>")])).toBe(
      true,
    );
    expect(heading.textContent).toBe("Hello World!");

    // Written to another item of the list.
    document.body.innerHTML = "<i>Typed</i><i>Typed</i>";
    expect(check("Typed", "A", [[], served("<i>A</i><i>Typed</i>")])).toBe(
      true,
    );
    expect(document.body.textContent).toBe("ATyped");
  });
});
