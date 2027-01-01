import { iconMarkup, isIconDrawing } from "./page-icons";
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
  key?: string | null;
  memoizedProps?: unknown;
  child?: Fiber | null;
  sibling?: Fiber | null;
  stateNode?: unknown;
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

/**
 * What is directly below a fiber, kept until the code that asks is done: a
 * list is looked up once, and not from its start again for each of its rows.
 */
let childrenOf: {
  root: Fiber;
  below: Map<Fiber, Readonly<{ first: unknown; all: Set<Fiber> }>>;
} | null = null;

function childrenIn(root: Fiber, above: Fiber): Set<Fiber> {
  if (childrenOf?.root !== root) {
    const kept = { root, below: new Map() };
    childrenOf = kept;
    queueMicrotask(() => {
      if (childrenOf === kept) childrenOf = null;
    });
  }
  const { below } = childrenOf!;
  const known = below.get(above);
  if (known && known.first === above.child) return known.all;
  const all = new Set<Fiber>();
  for (let child = above.child; child; child = child.sibling) all.add(child);
  below.set(above, { first: above.child, all });
  return all;
}

/**
 * A fiber and what is above it, as of the last render. React keeps the tree
 * of the render before, and an element's link may lead into that one, where
 * its position, its place and its key are those of then.
 */
function currentChain(linked: Fiber | null): Fiber[] {
  const chain: Fiber[] = [];
  let fiber = linked;
  while (fiber && chain.length < MAX_CLIMB) {
    chain.push(fiber);
    fiber = fiber.return ?? null;
  }
  const top = chain.at(-1);
  const root = top?.stateNode as { current?: Fiber } | null | undefined;
  let above = root?.current;
  if (!above || (above !== top && above !== top?.alternate)) return chain;
  const current = above;
  chain[chain.length - 1] = above;
  for (let index = chain.length - 2; index >= 0; index -= 1) {
    const said = chain[index]!;
    const children = childrenIn(current, above);
    const other = said.alternate;
    const child = children.has(said)
      ? said
      : other && children.has(other)
        ? other
        : null;
    if (!child) break;
    chain[index] = child;
    above = child;
  }
  return chain;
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

/** Too long a key is not said, as it could not be told from a part of it. */
const keyPart = (key: string | null | undefined): string => {
  const said = key ? `#${encodeURIComponent(key)}` : "";
  return said.length > 1 && said.length <= 100 ? said : "";
};

/**
 * What drew an element, from the inside out: each component use and located
 * element above it, as `position@index` with its place among its siblings, and
 * `#key` after it where the code gives one. It lets the editor say which use of a shared component,
 * and which row, a text came from. A hint: the editor reads the source itself.
 */
export function elementRenderPath(element: Element): string[] {
  const path: string[] = [];
  for (const fiber of currentChain(fiberOf(element))) {
    if (path.length >= MAX_RENDER_PATH) break;
    const location = isHost(fiber) ? ownLocation(fiber) : useOf(fiber);
    if (location && THEME_LOCATION.test(location)) {
      path.push(`${location}@${fiber.index ?? 0}${keyPart(fiber.key)}`);
    }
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
 * What a served page says where `element` stands: another item of the same
 * list may well say what was typed. Null when the place is not known.
 */
function servedTextAt(element: Element, served: Document): string | null {
  const location = element.getAttribute(LOCATION);
  const alike = location
    ? `[${LOCATION}="${CSS.escape(location)}"]`
    : element.localName;
  const shown = [...element.ownerDocument.querySelectorAll(alike)];
  const sent = served.querySelectorAll(alike);
  return shown.length === sent.length
    ? (sent[shown.indexOf(element)]?.textContent ?? "")
    : null;
}

const wordsOf = (text: string) => text.replace(/\s+/g, " ").trim();
const MAX_TYPED = 50;

/** What a reader or a visitor is told by an attribute. */
const SAID_BY =
  "alt,title,aria-label,placeholder,value,href,content".split(",");

/** Everything `element` says by itself, apart from `except`. */
const saidBy = (element: Element, except: Text): string =>
  wordsOf(
    [
      ...[...element.childNodes].flatMap((node) =>
        node.nodeType === Node.TEXT_NODE && node !== except
          ? [(node as Text).data]
          : [],
      ),
      ...SAID_BY.map((name) => element.getAttribute(name) ?? ""),
    ].join(" "),
  );

const linkOf = (node: Text) => {
  const element = node.parentElement?.closest("a[href]");
  return element ? { element, href: element.getAttribute("href") } : null;
};

/** One letter says nothing of where else it is from. */
const MIN_ALIKE = 2;
const MAX_ALIKE = 200;

/** The elements that say `words` too, as they say it now. */
function placesSaying(words: string, except: Text): Map<Element, string> {
  const found = new Map<Element, string>();
  if (words.length < MIN_ALIKE) return found;
  for (const element of except.ownerDocument.querySelectorAll("body, body *")) {
    if (found.size >= MAX_ALIKE) break;
    if (/^(?:script|style|template|noscript)$/.test(element.localName)) {
      continue;
    }
    const said = saidBy(element, except);
    if (said.includes(words)) found.set(element, said);
  }
  return found;
}

/** One text written to the source, and the text it took the place of. */
export type WrittenText = Readonly<{
  id: number;
  text: string;
  replaced: string;
}>;

export type TypedTexts = Readonly<{
  /** `node` shows a text typed in the editor, where it said `own`. */
  put(node: Text, own: string): void;
  /** The page has been brought up to date with one a server sent. */
  served(page: Document): void;
  /**
   * Whether the page's own code draws another text where this one was typed.
   * That text is put back then: React leaves a text alone that is to it
   * unchanged, so what was typed would stand there until the page is opened
   * again, as if it had been written. Only what was typed is looked at, as
   * any other text may be one that the site's own scripts have set.
   */
  isUndrawn(written: WrittenText, selected?: Element | null): boolean;
  /**
   * How many other elements that said the old text say the written one now:
   * the page takes them from the same place. Asked before `isUndrawn`.
   */
  changedWith(written: WrittenText): number;
}>;

/** Keeps which texts of the page are typed ones, to ask what is drawn there. */
export function createTypedTexts(): TypedTexts {
  type Typed = {
    own: string;
    shown: string;
    at: string;
    /** What else said the page's own text when it was typed over. */
    alike: ReadonlyMap<Element, string>;
    /** The link it is in, and where that led. */
    link: Readonly<{ element: Element; href: string | null }> | null;
    /** How many pages had been served when it was typed. */
    pages: number;
  };
  const typed = new Map<Text, Typed>();
  let pages = 0;
  let page: Document | null = null;
  const placeOf = (element: Element | null) =>
    element ? elementRenderPath(element).join("|") : "";

  return {
    put(node, own) {
      const held = typed.get(node);
      typed.delete(node);
      if (node.data === own) return;
      typed.set(node, {
        // Typed further, it still stands where the page's own text was.
        own: held?.shown === own ? held.own : own,
        shown: node.data,
        at: placeOf(node.parentElement),
        alike:
          held?.shown === own ? held.alike : placesSaying(wordsOf(own), node),
        link: held?.shown === own ? held.link : linkOf(node),
        pages,
      });
      for (const [first] of typed) {
        if (typed.size <= MAX_TYPED) break;
        typed.delete(first);
      }
    },
    served(next) {
      pages += 1;
      page = next;
    },
    changedWith({ text }) {
      const wanted = wordsOf(text);
      const changed = new Set<Element>();
      for (const [node, { shown, own, alike, link }] of typed) {
        if (!node.isConnected || wordsOf(shown) !== wanted) continue;
        // `/tags/shoes` made of the text `Shoes` leads elsewhere now.
        if (
          link?.element.isConnected &&
          link.element.getAttribute("href") !== link.href
        ) {
          changed.add(link.element);
        }
        for (const [element, before] of alike) {
          const said = saidBy(element, node);
          if (
            element.isConnected &&
            said !== before &&
            (wanted ? said.includes(wanted) : !said.includes(wordsOf(own)))
          ) {
            changed.add(element);
          }
        }
      }
      return changed.size;
    },
    isUndrawn({ text, replaced }, selected = null) {
      const [wanted, old] = [wordsOf(text), wordsOf(replaced)];
      let found = false;
      let wasDrawnAnew = false;
      for (const [node, entry] of typed) {
        if (wordsOf(entry.shown) !== wanted) continue;
        const parent = node.parentElement;
        if (!node.isConnected || !parent) {
          typed.delete(node);
          wasDrawnAnew ||= entry.at !== "" && entry.at === placeOf(selected);
          continue;
        }
        // The page has had the last word on it since.
        if (node.data !== entry.shown) {
          typed.delete(node);
          continue;
        }
        const drawn = textsDrawn(node);
        let right: string | null = null;
        if (drawn.length > 0) {
          if (!drawn.some((said) => wordsOf(said) === wanted)) {
            right =
              drawn.find((said) => wordsOf(said) === old) ??
              (drawn.includes(entry.own) ? entry.own : drawn[0]!);
          }
        } else if (
          page &&
          pages > entry.pages &&
          !parent.closest("astro-island")
        ) {
          const said = wordsOf(
            servedTextAt(parent, page) ?? page.body?.textContent ?? "",
          );
          const own = wordsOf(entry.own);
          if (wanted ? !said.includes(wanted) : own && said.includes(own)) {
            right = entry.own;
          }
        } else {
          // Not known yet: another check may ask again.
          continue;
        }
        typed.delete(node);
        if (right === null) continue;
        node.data = right;
        found = true;
      }
      // Drawn anew, the page shows its own text already.
      return (
        found ||
        (wasDrawnAnew &&
          old !== "" &&
          selected !== null &&
          Array.from(selected.childNodes).some(
            (node) =>
              node.nodeType === Node.TEXT_NODE &&
              wordsOf((node as Text).data) === old,
          ))
      );
    },
  };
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
  /** An icon, as an image of it; empty when it cannot be shown alone. */
  icon?: string;
  /** The drawing is no icon: it is large, it moves or it holds a photo. */
  graphic?: true;
  /** Its language, where it is not the selection's; empty for none. */
  language?: string;
  selected?: true;
}>;

/** The language the page says an element is in. */
export const elementLanguage = (element: Element): string => {
  const language = element.closest("[lang]")?.getAttribute("lang")?.trim() ?? "";
  return language.length <= 40 ? language : "";
};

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
/** Icons drawn for one report; the others are named only. */
const MAX_ICONS = 40;
const SECTION = "[data-storefront-section-id],[data-morph-section]";
const MEDIA = /^(?:img|video|source|iframe)$/;
const fileAt = (element: Element) =>
  element.getAttribute(LOCATION)?.replace(/:\d+:\d+$/, "") ?? null;

/** Whether the code gives it, or the component that is it, a key. */
const hasKey = (element: Element): boolean => {
  for (const [depth, fiber] of currentChain(fiberOf(element)).entries()) {
    if (depth > 0 && isHost(fiber)) return false;
    if (fiber.key) return true;
    // One of several that a component draws is not all of its item.
    if (fiber.index || fiber.sibling) return false;
  }
  return false;
};

/**
 * Whether it is an item of a list: the same place of the source draws another
 * one beside it, or it has a key, as the only one a list shows now.
 */
const isListItem = (element: Element): boolean => {
  const place = element.getAttribute(LOCATION);
  if (place !== null && hasKey(element)) return true;
  return (
    place !== null &&
    [...(element.parentElement?.children ?? [])].some(
      (other) => other !== element && other.getAttribute(LOCATION) === place,
    )
  );
};

/** Whether it stands beside others of its kind, as cards written one by one. */
const isOneOfSeveral = (element: Element): boolean =>
  [...(element.parentElement?.children ?? [])].some(
    (other) =>
      other !== element &&
      other.localName === element.localName &&
      (/^(?:a|button|li|article)$/.test(element.localName) ||
        (element.className !== "" && other.className === element.className)),
  );

/**
 * The texts, links and pictures inside an element, in the page's order. For
 * one that holds nothing further, those of the component it is written in,
 * itself among them: the editor shows it with what stands around it. In an
 * item of a list or a card among others that is the item, as it is when the
 * item is selected.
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
      const icon = element.localName === "svg";
      const text = icon ? "" : elementOwnText(element);
      const media = icon || MEDIA.test(element.localName);
      const empty = isEmptyText(element);
      if (!text && !media && !empty && element.localName !== "a") return [];
      // All that is seen is listed, also what is hidden from a screen reader:
      // a symbol drawn as decoration is content to whoever edits the page.
      return [[element, text] as const];
    });

  let root = selected;
  let found = read(root);
  // An item of a list is a whole: what stands around it is not the item's.
  if (
    !isListItem(selected) &&
    !found.some(([element]) => element !== selected)
  ) {
    const file = fileAt(selected);
    for (
      let above = selected.parentElement;
      file && above && above.closest(SECTION) === section;
      above = above.parentElement
    ) {
      const from = fileAt(above);
      if (from === file) root = above;
      else if (from) break;
      if (
        isListItem(above) ||
        // A card, not the one text of a menu's entry.
        (from === file && isOneOfSeveral(above) && read(above).length > 1)
      ) {
        break;
      }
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
  const language = elementLanguage(selected);
  let icons = 0;
  return found.slice(from, from + MAX_CONTENTS).map(([element, text]) => {
    const place = element.getAttribute(LOCATION)!;
    const nth = seen.get(place) ?? 0;
    seen.set(place, nth + 1);
    places?.set(contentId(place, nth), element);
    const version = element.getAttribute(`${LOCATION}-v`);
    return {
      at: place,
      ...(version ? { version } : {}),
      ...(elementLanguage(element) === language
        ? {}
        : { language: elementLanguage(element) }),
      tag: element.localName,
      text,
      path: elementRenderPath(element),
      group: groupOf(element),
      ...(isEmptyText(element) ? { empty: true as const } : {}),
      ...(/^(?:img|video)$/.test(element.localName) && isUnseen(element)
        ? { hidden: true as const }
        : {}),
      // One place of the source is one icon, however often it is drawn.
      ...(element.localName === "svg"
        ? {
            icon:
              element === selected || (nth === 0 && (icons += 1) <= MAX_ICONS)
                ? iconMarkup(element)
                : "",
            ...(isIconDrawing(element) ? {} : { graphic: true as const }),
          }
        : {}),
      ...(element === selected ? { selected: true as const } : {}),
    };
  });
}
