/**
 * Where in the Theme's source a component that is not the Theme's own drew an
 * element.
 *
 * Elements written in a Theme file carry their position (`data-morph-loc`).
 * What a package draws does not: a `<Button>` of a UI kit renders markup no
 * Theme file holds. The preview copy of a Theme therefore notes each
 * component's use beside the props of the element it makes
 * (`inject-preview-bindings.ts`, `COMPONENT_USE_REGISTRY`), without giving the
 * component anything it could see. This module puts that position on the
 * outermost elements the component drew, so that everything that finds an
 * element by its position finds these too.
 *
 * React's own link from an element to its fiber is only read, and only in the
 * preview; what it does not say leaves an element as it was.
 */
export const COMPONENT_USE_REGISTRY = "morph.component-uses";

const LOCATION = "data-morph-loc";
/** `src/file.tsx:line:column`, and never the platform's own modules. */
const THEME_LOCATION = /^src\/(?!morph\/)[^:]{1,360}:\d+:\d+$/;
/** An element's chain of components is never this deep in practice. */
const MAX_CLIMB = 400;
const MAX_RENDER_PATH = 32;

type Fiber = {
  tag: number;
  index?: number;
  memoizedProps?: unknown;
  return?: Fiber | null;
  alternate?: Fiber | null;
};

/** HostComponent, HostHoistable, HostSingleton: a fiber that is an element. */
const isHost = (fiber: Fiber) =>
  fiber.tag === 5 || fiber.tag === 26 || fiber.tag === 27;

function fiberOf(element: Element): Fiber | null {
  for (const key of Object.keys(element)) {
    if (key.startsWith("__reactFiber$")) {
      return (element as unknown as Record<string, Fiber>)[key] ?? null;
    }
  }
  return null;
}

function useOf(fiber: Fiber): string | null {
  const uses = (globalThis as Record<symbol, unknown>)[
    Symbol.for(COMPONENT_USE_REGISTRY)
  ] as WeakMap<object, readonly [string, number]> | undefined;
  if (!uses) return null;
  // The link may be to the tree before the last render; the later note wins.
  let latest: readonly [string, number] | undefined;
  for (const candidate of [fiber, fiber.alternate]) {
    const props = candidate?.memoizedProps;
    const use =
      props && typeof props === "object" ? uses.get(props) : undefined;
    if (use && (!latest || use[1] > latest[1])) latest = use;
  }
  return latest && THEME_LOCATION.test(latest[0]) ? latest[0] : null;
}

const ownLocation = (fiber: Fiber): string | null => {
  const props = fiber.memoizedProps as Record<string, unknown> | null;
  const value = props?.[LOCATION];
  return typeof value === "string" ? value : null;
};

/** Elements whose position was put there here, not by their source. */
const marked = new WeakSet<Element>();
/** The same in an `.astro` page, where the page's comments say it. */
const markedByComment = new WeakSet<Element>();

function markElement(element: Element): void {
  if (element.hasAttribute(LOCATION) && !marked.has(element)) return;
  const fiber = fiberOf(element);
  if (!fiber || ownLocation(fiber)) return;
  let use: string | null = null;
  let above = fiber.return;
  for (let step = 0; above && !isHost(above) && step < MAX_CLIMB; step += 1) {
    use = useOf(above);
    if (use) break;
    above = above.return;
  }
  if (use) {
    marked.add(element);
    if (element.getAttribute(LOCATION) !== use) {
      element.setAttribute(LOCATION, use);
    }
  } else if (marked.delete(element)) {
    element.removeAttribute(LOCATION);
  }
}

const COMMENT_USE =
  /^morph:u (src\/[^:]{1,360}:\d+:\d+) ([0-9a-f]{8}) ([0-9a-f]{64})$/;

/**
 * The same for a component of a package used in an `.astro` file, where the
 * page's HTML says it with a comment on each side.
 */
function markBetweenComments(root: Node): void {
  const comments = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  const found: Array<readonly [Comment, RegExpExecArray]> = [];
  while (comments.nextNode()) {
    const comment = comments.currentNode as Comment;
    const use = COMMENT_USE.exec(comment.data);
    if (use) found.push([comment, use]);
  }
  // The innermost use last in document order is the nearest: it goes first.
  for (const [comment, [, location, version, digest]] of found.reverse()) {
    const end = `/morph:u ${location}`;
    const drawn: Element[] = [];
    let next = comment.nextSibling;
    while (next && !(next instanceof Comment && next.data === end)) {
      if (next instanceof Element) drawn.push(next);
      next = next.nextSibling;
    }
    // Without its other side the HTML was changed: nothing is claimed.
    if (!next) continue;
    for (const element of drawn) {
      const targets =
        element.localName === "astro-island"
          ? [...element.children]
          : [element];
      for (const target of targets) {
        if (
          /^(?:script|style|link|template|astro-slot)$/.test(
            target.localName,
          ) ||
          target.hasAttribute(LOCATION)
        ) {
          continue;
        }
        markedByComment.add(target);
        target.setAttribute(LOCATION, location!);
        target.setAttribute(`${LOCATION}-v`, version!);
        target.setAttribute(`${LOCATION}-s`, digest!);
      }
    }
  }
}

/** Marks what components drew, everywhere on the page. */
export function markComponentUses(root: Element | null = document.body): void {
  if (!root) return;
  for (const element of root.querySelectorAll("*")) markElement(element);
  markBetweenComments(root);
}

/** Marks what is around `target` as the page is now, before it is resolved. */
export function markComponentUsesAround(target: EventTarget | null): void {
  let element = target instanceof Element ? target : null;
  for (; element; element = element.parentElement) markElement(element);
}

/**
 * What drew an element, from the inside out: each component use and located
 * element above it, as `position@index` with its place among its siblings (for
 * a list, its row). It lets the editor say which use of a shared component,
 * and which row, a text came from. A hint: the editor reads the source itself.
 */
export function elementRenderPath(element: Element): string[] {
  const path: string[] = [];
  let fiber = fiberOf(element) ?? undefined;
  for (
    let step = 0;
    fiber && step < MAX_CLIMB && path.length < MAX_RENDER_PATH;
    step += 1
  ) {
    const location = isHost(fiber) ? ownLocation(fiber) : useOf(fiber);
    if (location && THEME_LOCATION.test(location)) {
      path.push(`${location}@${fiber.index ?? 0}`);
    }
    fiber = fiber.return ?? undefined;
  }
  return path;
}

/**
 * The element's own text, as the page shows it. What a package's component
 * was given may stand anywhere in what it drew, so there it is all of it.
 */
export function elementOwnText(element: Element): string {
  let text =
    marked.has(element) || markedByComment.has(element)
      ? (element.textContent ?? "")
      : "";
  if (text) return shownText(text);
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) text += node.nodeValue ?? "";
  }
  return shownText(text);
}

const shownText = (text: string) =>
  text
    .replace(/[ \t\r\n\f]+/g, " ")
    .trim()
    .slice(0, 2000);
