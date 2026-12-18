import {
  PREVIEW_SCROLL_LIMIT,
  type EditorToPreviewMessage,
  type PreviewToEditorMessage,
  type PreviewScrollMetrics,
} from "./preview-protocol";

type Root = Window | HTMLElement | null;
type Cause = PreviewScrollMetrics["cause"];
type Intent = Extract<
  EditorToPreviewMessage,
  { type: "morph:storefront-preview-scroll-to" }
>;
function blocked(element: Element) {
  const style = getComputedStyle(element);
  return ["hidden", "clip"].includes(style.overflowY || style.overflow);
}
function canScroll(element: HTMLElement) {
  if (!element.clientHeight || element.scrollHeight <= element.clientHeight)
    return false;
  const style = getComputedStyle(element);
  return (
    ["auto", "scroll", "overlay"].includes(style.overflowY || style.overflow) &&
    style.visibility !== "hidden"
  );
}

// Resolve only on layout changes. A small independently scrolling widget isn't
// a page. Two comparably sized panes have no unique primary scroll position.
export function resolveViewportRoot(): Root {
  const html = document.documentElement;
  const page = document.scrollingElement ?? html;
  const locked =
    blocked(html) ||
    (getComputedStyle(html).overflowY === "visible" &&
      document.body &&
      blocked(document.body));
  if (!locked && page.scrollHeight > window.innerHeight) return window;
  const marked = document.querySelectorAll<HTMLElement>(
    "[data-morph-scroll-root]",
  );
  if (marked.length)
    return marked.length === 1 &&
      marked[0] instanceof HTMLElement &&
      canScroll(marked[0])
      ? marked[0]
      : null;
  let first: HTMLElement | null = null;
  let largest = 0,
    second = 0;
  for (const element of document.body?.querySelectorAll("*") ?? []) {
    if (!(element instanceof HTMLElement) || !canScroll(element)) continue;
    const rect = element.getBoundingClientRect();
    const area =
      Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) *
      Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
    if (area > largest) {
      second = largest;
      largest = area;
      first = element;
    } else second = Math.max(second, area);
  }
  if (!first) return locked ? null : window;
  // Require a majority of visible area. A runner-up within 20% is ambiguous.
  return largest > innerWidth * innerHeight * 0.5 && second < largest * 0.8
    ? first
    : null;
}

export function startViewportFrame(options: {
  identity: () => string;
  epoch: () => number;
  disposeLegacy: () => void;
  post: (message: PreviewToEditorMessage) => void;
}) {
  let active = false;
  let frame: number | null = null;
  let pending: Intent | null = null;
  let cause: Cause = "ready";
  let root: Root = null;
  let lastScroller: EventTarget | null = null;
  let dirty = true;
  let observed = new Set<Element>();
  let resize: ResizeObserver | undefined;
  let mutations: MutationObserver | undefined;
  const listeners = new AbortController();
  const bound = (n: number) => Math.min(PREVIEW_SCROLL_LIMIT, Math.max(1, n));
  function sample() {
    frame = null;
    if (!active) return;
    const epoch = options.epoch();
    if (dirty) {
      dirty = false;
      root = resolveViewportRoot();
      if (resize) {
        const next = new Set<Element>([document.documentElement]);
        if (document.body) {
          next.add(document.body);
          for (const child of document.body.children) next.add(child);
        }
        if (root instanceof HTMLElement) {
          next.add(root);
          for (const child of root.children) next.add(child);
        }
        for (const e of observed) if (!next.has(e)) resize.unobserve(e);
        for (const e of next) if (!observed.has(e)) resize.observe(e);
        observed = next;
      }
    }
    const intent = pending;
    pending = null;
    if (intent && intent.frameNavigationEpoch === epoch && root) {
      root.scrollTo({
        top: intent.y,
        behavior: intent.reason === "comment" ? "smooth" : "instant",
      });
    }
    const element = root instanceof HTMLElement ? root : null;
    const innerHeight = bound(element?.clientHeight ?? window.innerHeight);
    const innerWidth = bound(element?.clientWidth ?? window.innerWidth);
    const scrollHeight = root
      ? Math.max(
          innerHeight,
          bound(
            (element ?? document.scrollingElement ?? document.documentElement)
              .scrollHeight,
          ),
        )
      : innerHeight;
    const y = Math.max(
      0,
      Math.min(
        scrollHeight - innerHeight,
        element?.scrollTop ?? window.scrollY,
      ),
    );
    options.post({
      type: "morph:storefront-preview-scroll-metrics",
      frameNavigationEpoch: epoch,
      root: element ? "element" : root ? "window" : "unavailable",
      origin: element
        ? element.getBoundingClientRect().top + element.clientTop
        : 0,
      y,
      scrollHeight,
      innerHeight,
      innerWidth,
      cause,
    });
  }
  function schedule(next: Cause) {
    if (!active) return;
    if (next !== "scroll") dirty = true;
    if (frame === null || next === "nav") cause = next;
    if (frame === null) frame = requestAnimationFrame(sample);
  }
  function navigation() {
    lastScroller = null;
    pending = null;
    schedule("nav");
  }
  function listen() {
    const opts = { passive: true, signal: listeners.signal };
    window.addEventListener(
      "scroll",
      (event) => {
        const actual = event.target === document ? window : event.target;
        if (actual === root) {
          schedule("scroll");
        } else if (
          actual !== lastScroller &&
          (actual === window ||
            (actual instanceof HTMLElement && canScroll(actual)))
        ) {
          // A different pane really moved. Re-check layout once on transfer;
          // a nested pane never wins simply because it saw the latest wheel.
          schedule("content");
        }
        lastScroller = actual;
      },
      { ...opts, capture: true },
    );
    window.addEventListener("resize", () => schedule("resize"), opts);
    for (const name of ["popstate", "hashchange", "pageshow"])
      window.addEventListener(name, navigation, opts);
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(
        name,
        () => {
          pending = null;
        },
        { ...opts, capture: true },
      );
    if (typeof ResizeObserver !== "undefined")
      resize = new ResizeObserver(() => schedule("content"));
    mutations = new MutationObserver(() => schedule("content"));
    mutations.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-morph-scroll-root"],
    });
  }
  return {
    get active() {
      return active;
    },
    navigation,
    handle(message: EditorToPreviewMessage | null) {
      if (
        message?.type !== "morph:storefront-preview-activate-viewport-frame" &&
        message?.type !== "morph:storefront-preview-scroll-to"
      )
        return false;
      if (
        message.previewDocument !== options.identity() ||
        message.frameNavigationEpoch !== options.epoch()
      )
        return true;
      if (message.type === "morph:storefront-preview-activate-viewport-frame") {
        if (!active) {
          options.disposeLegacy();
          active = true;
          listen();
        }
        options.post({
          type: "morph:storefront-preview-viewport-frame-active",
          requestId: message.requestId,
          frameNavigationEpoch: message.frameNavigationEpoch,
        });
        schedule("ready");
      } else if (active) {
        pending = message;
        schedule("scroll");
      }
      return true;
    },
    dispose() {
      active = false;
      listeners.abort();
      resize?.disconnect();
      mutations?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      pending = null;
    },
  };
}
