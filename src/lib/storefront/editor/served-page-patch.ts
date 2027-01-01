/**
 * Brings a server-rendered page up to date without loading it again.
 *
 * The page as the server sent it before a write is compared with the page as
 * it sends it now, and only what differs between those two is changed on the
 * live one. Comparing the live page itself with the new one would undo what
 * the site's own scripts did since: a dark mode class, an open menu, a widget
 * added to the body.
 *
 * Nothing is changed until all of it is known to have a place on the live
 * page. Null is the answer to everything else, and the page is then loaded
 * again as it always was: a script that differs (one inserted afterwards does
 * not run as one in a fresh document does), a part the site's scripts have
 * rebuilt, an island given another component.
 */
export function planServedPagePatch(
  before: Document,
  after: Document,
  live: Document,
): (() => void) | null {
  const steps: (() => void)[] = [];
  try {
    // `isEqualNode` does not look into templates.
    if (templatesOf(before) !== templatesOf(after)) return null;
    patchElement(
      before.documentElement,
      after.documentElement,
      live.documentElement,
      steps,
    );
  } catch (error) {
    if (error instanceof CannotPatch) return null;
    throw error;
  }
  return () => {
    for (const step of steps) step();
  };
}

class CannotPatch extends Error {}

const ISLAND = "ASTRO-ISLAND";
/**
 * Where something is written, which the preview says on its elements and in
 * comments around them. It changes with every write to the file.
 */
const isLocation = (attribute: string) =>
  /^data-(?:morph|astro-source)-/.test(attribute);
const MARKER = /^\/?morph:/;

const templatesOf = (page: Document) =>
  Array.from(page.querySelectorAll("template"), (item) => item.innerHTML).join(
    "\0",
  );

const isBlank = (node: Node) => node.nodeType === 3 && !node.nodeValue?.trim();

/** Scripts that are data: read by others, never run. */
const isData = (script: Element) =>
  /json$/i.test(script.getAttribute("type") ?? "");

const hasScript = (node: Node) =>
  node.nodeType === 1 &&
  [node as Element, ...(node as Element).querySelectorAll("script")].some(
    (element) => element.tagName === "SCRIPT" && !isData(element),
  );

function patchElement(
  old: Element,
  next: Element,
  live: Element,
  steps: (() => void)[],
): void {
  if (old.isEqualNode(next)) return;
  if (old.tagName === "SCRIPT" && !isData(old)) throw new CannotPatch();
  // Shown only where scripts are off, and read as text where they are on.
  if (old.tagName === "NOSCRIPT") return;
  // One still waiting for its component shows what the server sent.
  if (old.tagName === ISLAND && !live.hasAttribute("ssr")) {
    patchIsland(old, next, live, steps);
    return;
  }
  patchAttributes(old, next, live, steps);
  patchChildren(old, next, live, steps);
}

function patchAttributes(
  old: Element,
  next: Element,
  live: Element,
  steps: (() => void)[],
): void {
  const names = new Set([
    ...old.getAttributeNames(),
    ...next.getAttributeNames(),
  ]);
  for (const name of names) {
    const from = old.getAttribute(name);
    const to = next.getAttribute(name);
    if (from === to) continue;
    if (name === "class") {
      // The site's scripts may have added classes of their own.
      const had = (from ?? "").split(/\s+/).filter(Boolean);
      const has = (to ?? "").split(/\s+/).filter(Boolean);
      steps.push(() => {
        live.classList.remove(...had.filter((token) => !has.includes(token)));
        live.classList.add(...has.filter((token) => !had.includes(token)));
      });
    } else if (to === null) {
      steps.push(() => live.removeAttribute(name));
    } else {
      steps.push(() => live.setAttribute(name, to));
    }
  }
}

/**
 * A component running on the page owns what is inside it. It is given its new
 * props, which Astro has it render, and the markup passed to it, which it
 * leaves alone.
 */
function patchIsland(
  old: Element,
  next: Element,
  live: Element,
  steps: (() => void)[],
): void {
  const names = new Set([
    ...old.getAttributeNames(),
    ...next.getAttributeNames(),
  ]);
  for (const name of names) {
    const from = old.getAttribute(name);
    const to = next.getAttribute(name);
    if (from === to || name === "props" || name === "uid") continue;
    if (!isLocation(name) || to === null) {
      throw new CannotPatch();
    }
    steps.push(() => live.setAttribute(name, to));
  }
  const [oldSlots, nextSlots] = [slotsOf(old), slotsOf(next)];
  if (oldSlots.length !== nextSlots.length) throw new CannotPatch();
  const liveSlots = slotsOf(live);
  oldSlots.forEach((slot, index) => {
    const nextSlot = nextSlots[index]!;
    if (slot.isEqualNode(nextSlot)) return;
    if (
      liveSlots.length !== oldSlots.length ||
      slot.getAttribute("name") !== nextSlot.getAttribute("name") ||
      slot.getAttribute("name") !== liveSlots[index]!.getAttribute("name")
    ) {
      throw new CannotPatch();
    }
    patchChildren(slot, nextSlot, liveSlots[index]!, steps);
  });
  const props = next.getAttribute("props");
  if (props !== null && props !== old.getAttribute("props")) {
    steps.push(() => live.setAttribute("props", props));
  }
}

const slotsOf = (island: Element) =>
  Array.from(island.querySelectorAll("astro-slot")).filter(
    (slot) => slot.closest("astro-island") === island,
  );

function patchChildren(
  old: Element,
  next: Element,
  live: Element,
  steps: (() => void)[],
): void {
  const from = Array.from(old.childNodes);
  const to = Array.from(next.childNodes);
  if (
    from.length === to.length &&
    from.every((node, index) => node.isEqualNode(to[index]!))
  ) {
    return;
  }
  const places = liveNodesOf(from, live);
  const pair = (fromIndex: number, toIndex: number) => {
    const node = from[fromIndex]!;
    const now = to[toIndex]!;
    if (node.isEqualNode(now)) return;
    const place = places[fromIndex];
    if (!place) throw new CannotPatch();
    if (node.nodeType === 1) {
      patchElement(node as Element, now as Element, place as Element, steps);
    } else {
      const text = now.nodeValue;
      steps.push(() => {
        place.nodeValue = text;
      });
    }
  };

  if (
    from.length === to.length &&
    from.every((node, index) => node.nodeName === to[index]!.nodeName)
  ) {
    from.forEach((_, index) => pair(index, index));
    return;
  }

  // Something was added, removed or replaced: what stands unchanged before
  // and after it stays, and only the nodes between are exchanged.
  const shorter = Math.min(from.length, to.length);
  let head = 0;
  while (head < shorter && sameBesideLocation(from[head]!, to[head]!)) head++;
  let tail = 0;
  while (
    tail < shorter - head &&
    sameBesideLocation(from.at(-1 - tail)!, to.at(-1 - tail)!)
  ) {
    tail++;
  }
  for (let index = 0; index < head; index++) pair(index, index);
  for (let index = 1; index <= tail; index++) {
    pair(from.length - index, to.length - index);
  }
  const removed = from.slice(head, from.length - tail);
  const added = to.slice(head, to.length - tail);
  if ([...removed, ...added].some(hasScript)) throw new CannotPatch();
  const gone = removed.flatMap((node, index) => {
    const place = places[head + index];
    if (!place && !isBlank(node)) throw new CannotPatch();
    return place ? [place] : [];
  });
  // Before what follows, else after what precedes, else the only content.
  const following = places.slice(from.length - tail).find(Boolean) ?? null;
  const preceding = places.slice(0, head).filter(Boolean).at(-1) ?? null;
  if (!following && !preceding && head + tail > 0) throw new CannotPatch();
  steps.push(() => {
    const fresh = added.map((node) =>
      live.ownerDocument.importNode(node, true),
    );
    const first = gone[0];
    if (first) (first as ChildNode).before(...fresh);
    else if (following) (following as ChildNode).before(...fresh);
    else if (preceding) (preceding as ChildNode).after(...fresh);
    else for (const node of fresh) live.appendChild(node);
    for (const node of gone) (node as ChildNode).remove();
  });
}

/**
 * The live node each served one is, in order. What the page or the editor
 * added among them is passed over; null for one that is not there.
 */
function liveNodesOf(served: readonly Node[], live: Element): (Node | null)[] {
  const nodes = Array.from(live.childNodes);
  let at = 0;
  return served.map((node) => {
    const index = nodes.findIndex(
      (candidate, position) => position >= at && isLiveNodeOf(node, candidate),
    );
    if (index < 0) return null;
    at = index + 1;
    return nodes[index]!;
  });
}

function isLiveNodeOf(served: Node, live: Node): boolean {
  if (served.nodeName !== live.nodeName) return false;
  if (served.nodeType === 8) return served.nodeValue === live.nodeValue;
  // No page is served with a text of no characters: it was emptied since.
  if (served.nodeType !== 1)
    return live.nodeValue === "" || isBlank(served) === isBlank(live);
  return ["data-morph-loc", "id", "data-vite-dev-id"].every((name) => {
    const own = (served as Element).getAttribute(name);
    return own === null || own === (live as Element).getAttribute(name);
  });
}

function sameBesideLocation(left: Node, right: Node): boolean {
  if (left.nodeName !== right.nodeName) return false;
  return left.isEqualNode(right) || withoutLocation(left, right);
}

function withoutLocation(left: Node, right: Node): boolean {
  const [one, other] = [left, right].map((node) => {
    const copy = node.cloneNode(true);
    const walker = copy.ownerDocument!.createTreeWalker(copy, 1 | 128);
    for (let item: Node | null = copy; item; item = walker.nextNode()) {
      if (item.nodeType === 8) {
        if (MARKER.test(item.nodeValue ?? "")) item.nodeValue = "";
      } else if (item.nodeType === 1) {
        for (const name of (item as Element).getAttributeNames()) {
          if (isLocation(name)) (item as Element).removeAttribute(name);
        }
      }
    }
    return copy;
  });
  return one!.isEqualNode(other!);
}
