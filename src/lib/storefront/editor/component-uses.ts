import { isEmptyTextElement } from "./preview-empty-text-layout";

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

function fiberOf(element: Node): Fiber | null {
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

/** What React has in a text it drew; empty when that is not known. */
function textsDrawn(node: Text): readonly string[] {
  const fiber = fiberOf(node);
  if (fiber) {
    // The link may be to the tree before the last render.
    return [fiber.memoizedProps, fiber.alternate?.memoizedProps].filter(
      (said) => typeof said === "string",
    );
  }
  const parent = node.parentElement;
  const key =
    parent &&
    Object.keys(parent).find((name) => name.startsWith("__reactProps$"));
  const children =
    key &&
    (parent as unknown as Record<string, { children?: unknown }>)[key]
      ?.children;
  return typeof children === "string" || typeof children === "number"
    ? [String(children)]
    : [];
}

/**
 * What a served page says where `node` stands: another item of the same list
 * may well say what was typed. All of its text, when the place is not known.
 */
function servedTextAt(node: Text, page: Document, served: Document): string {
  const parent = node.parentElement!;
  const location = parent.getAttribute("data-morph-loc");
  const alike = location
    ? `[data-morph-loc="${CSS.escape(location)}"]`
    : parent.localName;
  const shown = [...page.querySelectorAll(alike)];
  const sent = served.querySelectorAll(alike);
  return (
    (shown.length === sent.length ? sent[shown.indexOf(parent)] : served.body)
      ?.textContent ?? ""
  );
}

/** What was typed, and the text it took the place of. */
export type WrittenText = Readonly<{ text: string; replaced: string }>;

const wordsOf = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Puts a typed text that the page's own code does not draw back to what it
 * does, and says whether there was one. React leaves a text alone that is to
 * it unchanged, so what was typed would stand there until the page is opened
 * again, as if it had been written.
 *
 * All of the page is looked at: the text may stand in a component of a
 * package, and another element may have been selected since. `served` is the
 * page as a server sent it after the write; it says what no component draws.
 * `selected` is asked last, for a page that has drawn itself anew and shows
 * the old text again.
 */
export function restoreUndrawnText(
  page: Document,
  { text, replaced }: WrittenText,
  selected: Iterable<Element> = [],
  served: Document | null = null,
): boolean {
  const [typed, old] = [wordsOf(text), wordsOf(replaced)];
  if (!page.body || typed === old) return false;
  const says = (said: string) =>
    typed ? wordsOf(said).includes(typed) : !wordsOf(said);
  const walker = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
  let found = false;
  let shown = false;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!says(node.data) || node.parentElement?.closest("script,style")) {
      continue;
    }
    const drawn = textsDrawn(node);
    if (drawn.length > 0) {
      const before = drawn.find((said) => old && wordsOf(said).includes(old));
      // An empty text may be one the page has always had.
      if (drawn.some(says) || (!typed && before === undefined)) {
        shown = true;
        continue;
      }
      node.data = before ?? drawn[0]!;
      found = true;
    } else if (
      typed &&
      old &&
      served?.body &&
      !node.parentElement?.closest("astro-island") &&
      !says(servedTextAt(node, page, served))
    ) {
      node.data = node.data.replace(text.trim(), () => replaced.trim());
      found = true;
    } else {
      shown = true;
    }
  }
  if (found || shown || !typed || !old) return found;
  return [...selected].some((element) =>
    Array.from(element.childNodes).some(
      (node) =>
        node.nodeType === Node.TEXT_NODE &&
        wordsOf((node as Text).data) === old,
    ),
  );
}

/** One place inside the selected element that shows content. */
export type ElementContent = Readonly<{
  /** `file:line:column`, and the version of the file it belongs to. */
  at: string;
  version?: string;
  tag: string;
  /** Its own text as the page shows it. */
  text: string;
  /** What drew it (`elementRenderPath`). */
  path: readonly string[];
  /** Which card, link or button it is in, when it is in one. */
  group: number | null;
  /** It is there for a text and says none: one may have been taken away. */
  empty?: true;
  /** A picture or a film that cannot be seen on the page at the moment. */
  hidden?: true;
  selected?: true;
}>;

/** Of any tag when React was given an empty string to draw. */
const isEmptyText = (element: Element): boolean =>
  isEmptyTextElement(element) ||
  (element.childNodes.length === 0 &&
    (fiberOf(element)?.memoizedProps as { children?: unknown } | undefined)
      ?.children === "");

const isUnseen = (element: Element): boolean => {
  const view = element.ownerDocument.defaultView;
  if (!view) return false;
  if (view.getComputedStyle(element).visibility === "hidden") return true;
  for (let at: Element | null = element; at; at = at.parentElement) {
    const { display, opacity } = view.getComputedStyle(at);
    if (display === "none" || (opacity !== "" && Number(opacity) === 0)) {
      return true;
    }
  }
  return false;
};

/** One of the contents, among those drawn by the same place of the source. */
export const contentId = (at: string, nth: number) => `${at}#${nth}`;

const MAX_CONTENTS = 120;
const SECTION = "[data-storefront-section-id],[data-morph-section]";
const MEDIA = /^(?:img|video|source|iframe)$/;
const fileAt = (element: Element) =>
  element.getAttribute(LOCATION)?.replace(/:\d+:\d+$/, "") ?? null;

/**
 * The texts, links and pictures inside an element, in the page's order. For
 * one that holds nothing further, those of the component it is written in,
 * itself among them: the editor shows it with what stands around it.
 */
export function elementContents(
  selected: Element,
  /** Takes each one's element, by its place and which of that place it is. */
  places?: Map<string, Element>,
): ElementContent[] {
  const section = selected.closest(SECTION);
  const read = (root: Element): readonly (readonly [Element, string])[] =>
    [root, ...root.querySelectorAll(`[${LOCATION}]`)].flatMap((element) => {
      if (
        !element.hasAttribute(LOCATION) ||
        element.closest(SECTION) !== section ||
        element.parentElement?.closest("svg")
      ) {
        return [];
      }
      const text = elementOwnText(element);
      const media = MEDIA.test(element.localName);
      const empty = isEmptyText(element);
      if (!text && !media && !empty && element.localName !== "a") return [];
      // Decoration says nothing to a reader; a picture may still be changed.
      // Letters are read on the page even when hidden from a screen reader:
      // a title drawn letter by letter is.
      const hidden =
        media || empty || /[\p{L}\p{N}]/u.test(text)
          ? null
          : element.closest('[aria-hidden="true"]');
      return hidden && !hidden.contains(selected) && root.contains(hidden)
        ? []
        : [[element, text] as const];
    });

  let root = selected;
  let found = read(root);
  if (!found.some(([element]) => element !== selected)) {
    const file = fileAt(selected);
    for (
      let above = selected.parentElement;
      file && above && above.closest(SECTION) === section;
      above = above.parentElement
    ) {
      const from = fileAt(above);
      if (from === file) root = above;
      else if (from) break;
    }
    if (root !== selected) found = read(root);
  }

  const groups: Element[] = [];
  const groupOf = (element: Element): number | null => {
    let group: Element | null = null;
    for (
      let above: Element | null = element;
      above && above !== root;
      above = above.parentElement
    ) {
      if (
        /^(?:a|button|li|article)$/.test(above.localName) ||
        // The pieces of a heading, not a heading that is one text.
        (above !== element && /^h[1-6]$/.test(above.localName))
      ) {
        group = above;
      }
    }
    if (!group) return null;
    if (!groups.includes(group)) groups.push(group);
    return groups.indexOf(group);
  };
  const at = found.findIndex(([element]) => element === selected);
  const from = Math.max(
    0,
    Math.min(at - MAX_CONTENTS / 2, found.length - MAX_CONTENTS),
  );
  places?.clear();
  const seen = new Map<string, number>();
  return found.slice(from, from + MAX_CONTENTS).map(([element, text]) => {
    const place = element.getAttribute(LOCATION)!;
    const nth = seen.get(place) ?? 0;
    seen.set(place, nth + 1);
    places?.set(contentId(place, nth), element);
    const version = element.getAttribute(`${LOCATION}-v`);
    return {
      at: place,
      ...(version ? { version } : {}),
      tag: element.localName,
      text,
      path: elementRenderPath(element),
      group: groupOf(element),
      ...(isEmptyText(element) ? { empty: true as const } : {}),
      ...(/^(?:img|video)$/.test(element.localName) && isUnseen(element)
        ? { hidden: true as const }
        : {}),
      ...(element === selected ? { selected: true as const } : {}),
    };
  });
}
