import type { PreviewEditableNode } from "./preview-protocol";

/** What the Sections tree lists of the page, by which contents are grouped. */
export type OutlineNode = Pick<
  PreviewEditableNode,
  "id" | "parentId" | "label" | "kind" | "tagName" | "target"
>;

export type OutlineGroup<Entry> = Readonly<{
  node: OutlineNode;
  items: readonly OutlineItem<Entry>[];
  /** Shown open: the selection is in it, or it is in the selection. */
  open: boolean;
}>;

export type OutlineItem<Entry> =
  Readonly<{ entry: Entry }> | OutlineGroup<Entry>;

type Branch<Entry> = {
  node: OutlineNode | null;
  items: (Readonly<{ entry: Entry }> | Branch<Entry>)[];
};

/** Deeper than this, a group's fields stand in the one around it. */
const MAX_LEVELS = 3;

/**
 * The selection's contents under the same elements, and in the same order, as
 * the Sections tree has them. An element that only wraps another, or holds one
 * content, is left out. Null where the tree does not list what is shown.
 */
export function outlineContents<Entry>(
  entries: readonly Entry[],
  locationOf: (entry: Entry) => string,
  nodes: readonly OutlineNode[],
  selected: string | null | undefined,
): readonly OutlineItem<Entry>[] | null {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const byLocation = new Map<string, OutlineNode>();
  for (const node of nodes) {
    const at = node.target.sourceLocation;
    if (at && !byLocation.has(at)) byLocation.set(at, node);
  }
  const chainOf = (at: string): OutlineNode[] => {
    const chain: OutlineNode[] = [];
    for (
      let node = byLocation.get(at);
      node && !chain.includes(node);
      node = node.parentId ? byId.get(node.parentId) : undefined
    ) {
      chain.unshift(node);
    }
    return chain;
  };
  const chains = entries.map((entry) => chainOf(locationOf(entry)));
  if (chains.some((chain) => chain.length === 0)) return null;

  // An element is a group of its own only for what is inside it.
  const around = new Set(chains.flatMap((chain) => chain.slice(0, -1)));
  const top: Branch<Entry> = { node: null, items: [] };
  const branches = new Map<OutlineNode, Branch<Entry>>();
  entries.forEach((entry, index) => {
    let into = top;
    for (const node of chains[index]!) {
      if (!around.has(node)) break;
      let branch = branches.get(node);
      if (!branch) {
        branch = { node, items: [] };
        branches.set(node, branch);
        into.items.push(branch);
      }
      into = branch;
    }
    into.items.push({ entry });
  });

  const count = (branch: Branch<Entry>): number =>
    branch.items.reduce(
      (sum, item) => sum + ("entry" in item ? 1 : count(item)),
      0,
    );
  const isGroup = (
    item: Branch<Entry>["items"][number],
  ): item is Branch<Entry> => !("entry" in item);
  const inline = (
    branch: Branch<Entry>,
    isLeftOut: (item: Branch<Entry>) => boolean,
  ) => {
    branch.items = branch.items.flatMap((item) =>
      isGroup(item) && isLeftOut(item) ? item.items : [item],
    );
  };
  /** Whether all else in the element is what it says itself. */
  const holdsOnly = (branch: Branch<Entry>, inner: Branch<Entry>) =>
    branch.items.every(
      (item) =>
        item === inner ||
        ("entry" in item &&
          byLocation.get(locationOf(item.entry)) === branch.node),
    );
  const simplify = (branch: Branch<Entry>): void => {
    branch.items.filter(isGroup).forEach(simplify);
    inline(branch, (item) => count(item) === 1 || holdsOnly(branch, item));
  };
  const limit = (branch: Branch<Entry>, level: number): void => {
    while (level >= MAX_LEVELS && branch.items.some(isGroup)) {
      inline(branch, () => true);
    }
    for (const item of branch.items.filter(isGroup)) limit(item, level + 1);
  };
  simplify(top);
  limit(top, 0);

  const path = selected ? chainOf(selected) : [];
  const clicked = path.at(-1);
  const isWhole = !clicked || chains.every((chain) => chain.includes(clicked));
  const finish = (
    items: Branch<Entry>["items"],
  ): readonly OutlineItem<Entry>[] =>
    items.map((item) =>
      "entry" in item
        ? item
        : {
            node: item.node!,
            items: finish(item.items),
            open: isWhole || path.includes(item.node!),
          },
    );
  return finish(top.items);
}
