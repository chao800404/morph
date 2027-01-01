import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { splitPageRoots } from "./page-structure";
import {
  collectPreviewEditableNodes,
  findPreviewSelectionRestoreElement,
  resolvePageStandIn,
} from "./preview-dom";

/**
 * The structure of a page that has no Morph section on it: an imported site
 * draws its pages from components of its own. Its elements can be selected on
 * the canvas under the page's route, so the tree lists them under it too.
 */
const LEVELS = `
  <main id="main-content" data-morph-source-file="src/routes/__root.tsx" data-morph-loc="src/routes/__root.tsx:63:7">
    <div data-morph-source-file="src/game/level-select-page.tsx" data-morph-loc="src/game/level-select-page.tsx:25:5">
      <header data-morph-source-file="src/game/GamePageHeader.tsx" data-morph-loc="src/game/GamePageHeader.tsx:9:5">
        <h1 data-morph-loc="src/game/GamePageHeader.tsx:12:7">Levels</h1>
      </header>
      <section data-morph-loc="src/game/level-select-page.tsx:32:9">
        <button data-morph-loc="src/game/level-select-page.tsx:70:15"><b data-morph-loc="src/game/level-select-page.tsx:50:9">1</b></button>
        <button data-morph-loc="src/game/level-select-page.tsx:70:15"><b data-morph-loc="src/game/level-select-page.tsx:50:9">2</b><i data-morph-loc="src/game/level-select-page.tsx:55:9">locked</i></button>
      </section>
      <p data-morph-loc="src/morph/client.tsx:1:1">platform</p>
    </div>
  </main>`;

function page(html: string) {
  document.body.innerHTML = html;
  return collectPreviewEditableNodes(document, { routePath: "/levels" });
}

beforeAll(() => {
  if (typeof CSS === "undefined") {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: { escape: (value: string) => value },
    });
  }
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("a page without sections", () => {
  it("lists its elements under its route, as they nest", () => {
    const nodes = page(LEVELS);
    const byId = new Map(nodes.map((node) => [node.id, node.label]));

    expect(
      nodes.map((node) => [
        node.label,
        node.parentId ? byId.get(node.parentId) : null,
      ]),
    ).toEqual([
      ["Main#main-content", null],
      ["Level Select Page", "Main#main-content"],
      ["Game Page Header", "Level Select Page"],
      ["H1", "Game Page Header"],
      ["Section", "Level Select Page"],
      ["Button ×2", "Section"],
      ["B", "Button ×2"],
      ["I", "Button ×2"],
    ]);
    expect(new Set(nodes.map((node) => node.sectionId))).toEqual(
      new Set(["/levels"]),
    );
  });

  it("lists one item of a list with what is in it: the selected one", () => {
    document.body.innerHTML = LEVELS;
    const unlisted = new Set<Element>();
    const labels = (selected?: Element) =>
      collectPreviewEditableNodes(document, {
        routePath: "/levels",
        selected,
        // Each level is drawn by the same places.
        drawnBy: () => "list",
        unlisted,
      })
        .map(({ label }) => label)
        .slice(5);
    const [one, two] = document.querySelectorAll("button");
    expect(labels()).toEqual(["Button ×2", "B"]);
    expect(unlisted.has(two!)).toBe(true);
    expect(labels(two!.querySelector("i")!)).toEqual(["Button ×2", "B", "I"]);
    expect(unlisted.has(one!)).toBe(true);
  });

  it("counts what one item holds, not what all of them do", () => {
    const cell = '<span data-morph-loc="src/a.tsx:9:9"></span>';
    document.body.innerHTML = [1, 2]
      .map(
        (row) =>
          `<article data-morph-loc="src/a.tsx:1:1"><div data-morph-loc="src/a.tsx:${row + 1}:1">${cell.repeat(3)}</div></article>`,
      )
      .join("");
    expect(
      collectPreviewEditableNodes(document, {
        routePath: "/levels",
        drawnBy: (element: Element) => element.closest("article") && "list",
      } as never).map(({ label }) => label),
    ).toEqual(["Article ×2", "Div", "Span ×3"]);
  });

  it("lists one item of a component that is drawn in two lists", () => {
    const card = (inside: string) =>
      `<article data-morph-loc="src/a.tsx:1:1"><${inside} data-morph-loc="src/a.tsx:2:${inside.length}"></${inside}></article>`;
    document.body.innerHTML =
      `<section data-morph-loc="src/b.tsx:1:1">${card("b")}${card("b")}</section>` +
      `<aside data-morph-loc="src/b.tsx:2:1">${card("em")}${card("em")}</aside>`;
    const labels = (selected?: Element) =>
      collectPreviewEditableNodes(document, {
        routePath: "/levels",
        selected,
        drawnBy: (element: Element) =>
          element.closest("section,aside")!.localName,
      }).map(({ label }) => label);
    expect(labels()).toEqual(["Section", "Article ×4", "B", "Aside"]);
    expect(labels(document.querySelector("aside em")!)).toEqual([
      "Section",
      "Aside",
      "Article ×4",
      "Em",
    ]);
  });

  it("finds a row's element in the item that is selected", () => {
    document.body.innerHTML = LEVELS;
    const [, second] = document.querySelectorAll("b");
    const target = {
      sectionId: "/levels",
      sourceLocation: "src/game/level-select-page.tsx:70:15",
    };
    expect(
      findPreviewSelectionRestoreElement(
        document.documentElement,
        target,
        second,
      ),
    ).toBe(second!.closest("button"));
  });

  it("names each row by what a click on the same element is named", () => {
    for (const node of page(LEVELS)) {
      const element = findPreviewSelectionRestoreElement(
        document.documentElement,
        node.target,
      );
      const clicked = resolvePageStandIn(element, { routePath: "/levels" });
      expect(clicked?.sectionId).toBe(node.sectionId);
      expect(clicked?.sourceLocation).toBe(node.target.sourceLocation);
    }
  });

  it("is the page's own root, not one the layout shares", () => {
    const roots = splitPageRoots({
      editableNodes: page(LEVELS),
      templateSectionIds: new Set(),
      routeSourcePath: "src/routes/levels.tsx",
    });
    expect(roots.before).toEqual(["/levels"]);
    expect([...roots.shared]).toEqual([]);
  });

  it("leaves a page that has a section as it was", () => {
    const nodes = page(
      `<div data-morph-loc="src/routes/index.tsx:5:5"><div data-storefront-section-id="hero"><h1 data-morph-loc="src/components/Hero.tsx:3:3">Hi</h1></div></div>`,
    );
    expect(nodes.map((node) => node.sectionId)).toEqual(["hero"]);
  });

  it("lists nothing before the page asked for is shown", () => {
    document.body.innerHTML = LEVELS;
    expect(collectPreviewEditableNodes(document)).toEqual([]);
    expect(collectPreviewEditableNodes(document, { routePath: null })).toEqual(
      [],
    );
  });
});

describe("one piece of code drawn inside different elements", () => {
  const at = (line: number) => `data-morph-loc="src/levels.tsx:${line}:1"`;
  const LIST = `<section ${at(1)}>
    <a ${at(2)}><b ${at(9)}>1</b><i ${at(10)}>5</i></a>
    <button ${at(3)}><b ${at(9)}>2</b><i ${at(10)}>5</i></button>
    <button class="third" ${at(3)}><b ${at(9)}>3</b><i ${at(10)}>6</i></button>
  </section>`;
  const tree = (selected: string | null, unlisted = new Set<Element>()) => {
    const nodes = collectPreviewEditableNodes(document, {
      routePath: "/levels",
      selected: selected ? document.querySelector(selected) : null,
      drawnBy: (element) =>
        element.parentElement?.closest("button,a")?.tagName ?? "list",
      unlisted,
    });
    const names = new Map(nodes.map(({ id, tagName }) => [id, tagName]));
    return nodes.map(
      ({ tagName, parentId }) =>
        `${parentId ? names.get(parentId) : ""}>${tagName}`,
    );
  };

  it("is listed in the one the selection is in", () => {
    document.body.innerHTML = LIST;
    const first = [">section", "section>a", "a>b", "a>i", "section>button"];
    expect(tree(null)).toEqual(first);
    expect(tree("a i")).toEqual(first);
    expect(tree(".third i")).toEqual([
      ">section",
      "section>a",
      "section>button",
      "button>b",
      "button>i",
    ]);
  });

  it("keeps what such a piece holds inside it", () => {
    const piece = (text: string) =>
      `<span ${at(9)}><b ${at(10)}>${text}</b></span>`;
    document.body.innerHTML = `<section ${at(1)}>
      <a ${at(2)}>${piece("1")}</a><button ${at(3)}>${piece("2")}</button>
    </section>`;
    const rest = ["section>button", "button>span", "span>b"];
    expect(tree("button b")).toEqual([">section", "section>a", ...rest]);
  });

  it("says which elements are listed elsewhere, so that selecting one lists it", () => {
    document.body.innerHTML = LIST;
    const unlisted = new Set<Element>();
    tree(null, unlisted);
    expect(unlisted.has(document.querySelector("button i")!)).toBe(true);
    tree(".third i", unlisted);
    expect(unlisted.has(document.querySelector(".third i")!)).toBe(false);
    expect(unlisted.has(document.querySelector("a i")!)).toBe(true);
  });
});

describe("a row of a list that a page's own component draws", () => {
  const BOARD = `<div data-morph-source-file="src/game/board.tsx" data-morph-loc="src/game/board.tsx:3:5">
    <button data-storefront-field="regions" data-storefront-field-path="regions.0" data-morph-loc="src/game/board.tsx:9:9"><b data-storefront-field="regions" data-storefront-field-path="regions.0.name" data-morph-loc="src/game/board.tsx:10:9">A</b></button>
    <button data-storefront-field="regions" data-storefront-field-path="regions.1" data-morph-loc="src/game/board.tsx:9:9"></button>
    <h2 data-storefront-field="title" data-storefront-field-path="title" data-morph-loc="src/game/board.tsx:5:5">Title</h2>
  </div>`;
  const clicked = (selector: string) =>
    resolvePageStandIn(document.querySelector(selector), {
      routePath: "/play",
    });

  it("is what its source says it is, and no entry of a section", () => {
    document.body.innerHTML = BOARD;
    for (const [selector, at] of [
      ["button", "src/game/board.tsx:9:9"],
      ["button b", "src/game/board.tsx:10:9"],
    ] as const) {
      expect(clicked(selector)).toMatchObject({
        sectionId: "/play",
        sourceLocation: at,
        fieldKey: null,
        fieldPath: null,
      });
    }
    // A field that is not of a row is still named.
    expect(clicked("h2")).toMatchObject({ fieldKey: "title" });
  });

  it("is not numbered in the tree", () => {
    const labels = page(BOARD).map(({ label }) => label);
    expect(labels).toContain("Button ×2");
  });
});
