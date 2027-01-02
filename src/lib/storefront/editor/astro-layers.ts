import type { PreviewEditableNode } from "./preview-protocol";

type Layer = {
  key: string;
  label: string;
  element?: HTMLElement;
  children: Layer[];
};
// The element may be disconnected by the time the mutation observer runs.
// This hint is scoped to that old DOM object and never becomes a write key.
const previousCopies = new WeakMap<Element, { count: number; index: number }>();
export function restoreAstroCopy(
  copies: ArrayLike<Element>,
  previous?: Element | null,
) {
  const hint = previous && previousCopies.get(previous);
  if (!hint) return copies[0] ?? null;
  return copies.length === hint.count ? (copies[hint.index] ?? null) : null;
}
const targets = new Map<string, HTMLElement[]>();
export function resolveAstroLayer(id: string, index: number) {
  return targets.get(id)?.[index] ?? null;
}

// Only balanced, sibling-delimited ranges can own DOM nodes. Flatten broken
// ranges rather than guessing which children a browser reparented.
function siblings(parent: Element, nonce?: string, depth = 0): Layer[] {
  const result: Layer[] = [];
  let islandIndex = 0;
  if (depth > 100) return result;
  const stack: Layer[] = [];
  const append = (layer: Layer) =>
    (stack.at(-1)?.children ?? result).push(layer);
  for (const node of parent.childNodes) {
    if (node.nodeType === 8) {
      const match =
        /^(\/?)morph:c ([\w$.]+) (src\/.+\.astro:\d+:\d+ [a-f0-9]{8})(?: ([a-f0-9]{16}))?$/.exec(
          node.nodeValue ?? "",
        );
      if (!match || match[4] !== nonce) continue;
      const key = match[2] + " " + match[3];
      if (!match[1]) stack.push({ key, label: match[2]!, children: [] });
      else if (stack.at(-1)?.key === key) {
        const layer = stack.pop()!;
        if (
          layer.children.length === 1 &&
          layer.children[0]?.element?.localName === "astro-island"
        ) {
          layer.element = layer.children[0].element;
          layer.children = [];
        }
        if (layer.element || layer.children.length) append(layer);
      } else
        while (stack.length)
          for (const child of stack.pop()!.children) append(child);
      continue;
    }
    if (!(node instanceof HTMLElement)) continue;
    if (node.matches("[data-storefront-section-id][data-morph-section-hidden]"))
      continue;
    const tag = node.localName;
    if (
      [
        "head",
        "script",
        "style",
        "template",
        "noscript",
        "link",
        "meta",
        "title",
      ].includes(tag)
    )
      continue;
    const island = tag === "astro-island";
    const children = island ? [] : siblings(node, nonce, depth + 1);
    const loc = node.dataset.morphLoc;
    if (!loc && !island) {
      for (const child of children) append(child);
      continue;
    }
    append({
      key: loc ?? "island-" + islandIndex++,
      label: island ? "Island" : tag.charAt(0).toUpperCase() + tag.slice(1),
      element: node,
      children,
    });
  }
  while (stack.length) for (const child of stack.pop()!.children) append(child);
  return result;
}

function first(layer: Layer): HTMLElement {
  while (!layer.element) layer = layer.children[0]!;
  return layer.element;
}
export function astroLayers(
  root: Element,
  selected?: Element | null,
  nonce?: string,
): PreviewEditableNode[] {
  const nodes: PreviewEditableNode[] = [];
  targets.clear();
  const loc = selected?.getAttribute("data-morph-loc");
  if (selected && loc && root.contains(selected)) {
    const copies = Array.from(root.querySelectorAll("[data-morph-loc]")).filter(
      (el) => el.getAttribute("data-morph-loc") === loc,
    );
    previousCopies.set(selected, {
      count: copies.length,
      index: copies.indexOf(selected),
    });
  }
  const contains = (layer: Layer): boolean =>
    layer.element
      ? !!selected && layer.element.contains(selected)
      : layer.children.some(contains);
  function visit(layers: Layer[], parentId: string | null) {
    const groups = new Map<string, Layer[]>();
    for (const layer of layers) {
      const group = groups.get(layer.key);
      if (group) group.push(layer);
      else groups.set(layer.key, [layer]);
    }
    let ordinal = 0;
    for (const group of groups.values()) {
      const id = (parentId ?? "astro") + "." + ordinal++;
      if (nodes.length >= 500 || id.length > 175) return;
      const index = Math.max(0, group.findIndex(contains));
      const current = group[index]!;
      const sectionId = "source:astro-tree";
      targets.set(id, group.map(first));
      nodes.push({
        id,
        parentId,
        sectionId,
        label: current.label.slice(0, 200),
        kind: "custom",
        tagName:
          current.element &&
          /^[a-z][a-z0-9-]{0,31}$/.test(current.element.localName)
            ? current.element.localName
            : null,
        astroLayer: {
          count: group.length,
          index,
          selected: current.element === selected,
        },
        target: { sectionId, nodeId: id },
      });
      visit(current.children, id);
    }
  }
  visit(siblings(root, nonce), null);
  return nodes;
}
