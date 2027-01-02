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
