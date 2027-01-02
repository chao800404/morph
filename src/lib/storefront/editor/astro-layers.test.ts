import { expect, it } from "vitest";
import { astroLayers, resolveAstroLayer } from "./astro-layers";

it("groups only sibling calls and follows the clicked copy", () => {
  const root = document.createElement("main");
  const key = "Card src/pages/index.astro:2:5 abcdef12";
  root.innerHTML = ["h1", "h2"]
    .map(
      (tag) =>
        "<!--morph:c " +
        key +
        "--><" +
        tag +
        ' data-morph-loc="src/Card.astro:1:1"></' +
        tag +
        "><!--/morph:c " +
        key +
        "-->",
    )
    .join("");
  const first = astroLayers(root);
  expect(first.map((n) => n.label)).toEqual(["Card", "H1"]);
  expect(first[0]?.astroLayer?.count).toBe(2);
  expect(resolveAstroLayer(first[0]!.target.nodeId!, 1)).toBe(
    root.lastElementChild,
  );
  const next = astroLayers(root, root.lastElementChild);
  expect(next.map((n) => n.label)).toEqual(["Card", "H2"]);
  expect(next[1]?.astroLayer?.selected).toBe(true);
  expect(next[1]?.parentId).toBe(next[0]?.id);
});
it("ignores unmatched markers and treats islands as opaque", () => {
  const root = document.createElement("main");
  root.innerHTML =
    '<!--morph:c Bad src/X.astro:2:5 abcdef12--><div data-morph-loc="src/X.astro:2:1"><astro-island><i data-morph-loc="src/X.astro:2:3"></i></astro-island></div>';
  expect(astroLayers(root).map((n) => n.label)).toEqual(["Div", "Island"]);
});

it("separates nested ranges and rejects stale frames", () => {
  const root = document.createElement("main");
  const wrap = (name: string, html: string) => {
    const key =
      name + " src/components/Deck.astro:2:1 abcdef12 0123456789abcdef";
    return "<!--morph:c " + key + "-->" + html + "<!--/morph:c " + key + "-->";
  };
  root.innerHTML = wrap(
    "Grid",
    wrap("UI.Card", '<article data-morph-loc="src/Item.astro:2:1"></article>'),
  );
  expect(
    astroLayers(root, null, "0123456789abcdef").map((n) => n.label),
  ).toEqual(["Grid", "UI.Card", "Article"]);
  expect(
    astroLayers(root, null, "1111111111111111").map((n) => n.label),
  ).toEqual(["Article"]);
});

it("keeps the same copy after element replacement and does not guess after removal", async () => {
  const { restoreAstroCopy } = await import("./astro-layers");
  const root = document.createElement("main");
  const loc = "src/Thing.astro:4:2";
  root.innerHTML = ('<p data-morph-loc="' + loc + '">Item</p>').repeat(5);
  const picked = root.children[3]!;
  astroLayers(root, picked);
  root.innerHTML = root.innerHTML;
  const copies = Array.from(root.children);
  expect(restoreAstroCopy(copies, picked)).toBe(copies[3]);
  expect(restoreAstroCopy(copies.slice(1), picked)).toBeNull();
});

function multiRoot() {
  const root = document.createElement("main");
  const key = "Hero src/Page.astro:2:1 abcdef12";
  root.innerHTML =
    "<!--morph:c " +
    key +
    '--><p data-morph-loc="a"></p><p data-morph-loc="b"></p><!--/morph:c ' +
    key +
    "-->";
  return root;
}
it("has no selection before a click", () => {
  expect(
    astroLayers(multiRoot(), undefined).some((n) => n.astroLayer?.selected),
  ).toBe(false);
});
it("rejects a click from the previous structure", () => {
  const root = multiRoot();
  const old = astroLayers(root)[0]!;
  root.innerHTML = '<div data-morph-loc="new"></div>';
  astroLayers(root);
  expect(resolveAstroLayer(old.target.nodeId!, 0)).toBeNull();
});
it("highlights only the requested multi-root component", () => {
  const root = multiRoot();
  const row = astroLayers(root)[0]!;
  const el = resolveAstroLayer(row.target.nodeId!, 0, true);
  expect(
    astroLayers(root, el)
      .filter((n) => n.astroLayer?.selected)
      .map((n) => n.label),
  ).toEqual(["Hero"]);
});
it("keeps a late selection when capped and signals truncation", () => {
  const root = document.createElement("main");
  root.innerHTML = Array.from(
    { length: 520 },
    (_, i) => '<p data-morph-loc="' + i + '"></p>',
  ).join("");
  const nodes = astroLayers(root, root.lastElementChild);
  expect(nodes.length).toBe(500);
  expect(nodes[0]?.astroLayer?.limited).toBe(true);
  expect(nodes.some((n) => n.astroLayer?.selected)).toBe(true);
});
it("keeps deep selections with bounded IDs", () => {
  const root = document.createElement("main");
  let p: HTMLElement = root;
  for (let i = 0; i < 105; i++) {
    p = p.appendChild(document.createElement("div"));
    p.dataset.morphLoc = String(i);
  }
  expect(
    astroLayers(root, p).some(
      (n) => n.astroLayer?.selected && n.id.length < 175,
    ),
  ).toBe(true);
});
