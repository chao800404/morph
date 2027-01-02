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
// Keep view state independent of click capabilities, which expire on rebuild.
const targets = new Map<
  string,
  { elements: HTMLElement[]; id: string; component: boolean }
>();
let frame: string | undefined;
let generation = 0;
let chosen: { id: string; element: HTMLElement } | undefined;
export function clearAstroLayerChoice() {
  chosen = undefined;
}
export function resolveAstroLayer(
  token: string,
  index: number,
  choose = false,
) {
  const row = targets.get(token);
  const element = row?.elements[index];
  if (choose && row && element)
    chosen = row.component ? { id: row.id, element } : undefined;
  return element ?? null;
}
// A compact key for UI state only. Never use it to resolve clicks or writes.
function viewKey(value: string) {
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36);
}

// Only balanced, sibling-delimited ranges can own DOM nodes. Flatten broken
// ranges rather than guessing which children a browser reparented.
function siblings(parent: Element, nonce?: string): Layer[] {
  const result: Layer[] = [];
  let islandIndex = 0;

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
    const children = island ? [] : siblings(node, nonce);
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
  all = false,
): PreviewEditableNode[] {
  const nodes: Array<{
    -readonly [K in keyof PreviewEditableNode]: PreviewEditableNode[K];
  }> = [];
  targets.clear();
  const version = (frame ??= crypto.randomUUID()) + "." + ++generation;
  if (!selected || chosen?.element !== selected) chosen = undefined;
  const page = viewKey(root.ownerDocument.location?.pathname ?? "/");
  const ids = new Set<string>();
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

    for (const group of groups.values()) {
      const key = group[0]!.key.replace(/ [a-f0-9]{8}$/, "");
      const base = "astro." + viewKey((parentId ?? page) + "|" + key);
      let id = base;
      for (let i = 1; ids.has(id); i++) id = base + "." + i;
      ids.add(id);
      const index = Math.max(0, group.findIndex(contains));
      const current = group[index]!;
      const sectionId = "source:astro-tree";
      const token = version + "." + nodes.length;
      targets.set(token, {
        elements: group.map(first),
        id,
        component: !current.element,
      });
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
          selected: !!selected && current.element === selected,
        },
        target: { sectionId, nodeId: token },
      });
      visit(current.children, id);
    }
  }
  visit(siblings(root, nonce), null);
  const picked =
    chosen &&
    nodes.find(
      (n) =>
        n.id === chosen?.id &&
        targets.get(n.target.nodeId!)?.elements[n.astroLayer!.index] ===
          selected,
    );
  if (picked) {
    for (const n of nodes)
      n.astroLayer = { ...n.astroLayer!, selected: n === picked };
  } else chosen = undefined;
  if (all || nodes.length <= 500) return nodes;
  // Reserve the selected path before filling the remaining preorder prefix.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const keep = new Set<string>();
  let cursor = nodes.find((n) => n.astroLayer?.selected);
  while (cursor && keep.size < 500) {
    keep.add(cursor.id);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  for (const node of nodes) {
    if (keep.size === 500) break;
    keep.add(node.id);
  }
  const visible = nodes.filter((n) => keep.has(n.id));
  for (const n of nodes) if (!keep.has(n.id)) targets.delete(n.target.nodeId!);
  const head = visible[0]!;
  head.astroLayer = { ...head.astroLayer!, limited: true };
  if (head.parentId && !keep.has(head.parentId)) head.parentId = null;
  return visible;
}
