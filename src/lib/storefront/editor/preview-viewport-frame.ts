import {
  PREVIEW_SCROLL_LIMIT,
  previewScrollPixel,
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
export function resolveViewportRoot(actual: EventTarget | null = null): Root {
  const html = document.documentElement;
  const page = document.scrollingElement ?? html;
  const locked =
    blocked(html) ||
    (getComputedStyle(html).overflowY === "visible" &&
      document.body &&
      blocked(document.body));

  const marked = document.querySelectorAll<HTMLElement>(
    "[data-morph-scroll-root]",
  );
  if (marked.length)
    return marked.length === 1 &&
      marked[0] instanceof HTMLElement &&
      canScroll(marked[0])
      ? marked[0]
      : null;
  // A 100vh app shell with default body margins overflows by 16px.
  const pageRange = page.scrollHeight - window.innerHeight;
  const substantial = !locked && pageRange > Math.max(16, innerHeight * 0.02);
  if (substantial && !(actual instanceof HTMLElement)) return window;
  let first: HTMLElement | null = null;
  let largest = 0,
    second = 0;
  for (const element of document.querySelectorAll("body, body *")) {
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
  // A real page still beats a sidebar. A competing viewport-sized pane
  // that actually moved leaves two plausible roots until explicitly marked.
  if (substantial)
    return actual === first && largest > innerWidth * innerHeight * 0.5
      ? null
      : window;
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
  let interrupted = false;
  function documentTop(top: number) {
    return root instanceof HTMLElement
      ? top + root.scrollTop - root.getBoundingClientRect().top - root.clientTop
      : top + window.scrollY;
  }
  let frame: number | null = null;
  let pending: Intent | null = null;
  let cause: Cause = "ready";
  let root: Root = null;
  let lastScroller: EventTarget | null = null;
  let dirty = true;
  let observed = new Set<Element>();
  let resize: ResizeObserver | undefined;
  let mutations: MutationObserver | undefined;
  let listeners: AbortController | undefined;
  let generation = 0;
  let rescan: ReturnType<typeof setTimeout> | undefined;
  const bound = (n: number) => Math.min(PREVIEW_SCROLL_LIMIT, Math.max(1, n));
  function sample() {
    frame = null;
    if (!active) return;
    const epoch = options.epoch();
    if (dirty) {
      dirty = false;
      const nextRoot = resolveViewportRoot(lastScroller);
      if (!generation || root !== nextRoot) generation++;
      root = nextRoot;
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
    let intentId: number | undefined;
    if (
      intent &&
      intent.frameNavigationEpoch === epoch &&
      root &&
      intent.rootGeneration === generation
    ) {
      intentId = intent.intentId;
      root.scrollTo({
        top: previewScrollPixel(intent.y),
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
        previewScrollPixel(element?.scrollTop ?? window.scrollY),
      ),
    );
    options.post({
      type: "morph:storefront-preview-scroll-metrics",
      frameNavigationEpoch: epoch,
      rootGeneration: generation,
      ...(intentId === undefined ? {} : { intentId }),
      root: element ? "element" : root ? "window" : "unavailable",
      origin: element
        ? element.getBoundingClientRect().top + element.clientTop
        : 0,
      y,
      scrollHeight,
      innerHeight,
      innerWidth,
      cause,
      canRestore:
        !interrupted &&
        !location.hash &&
        !window.scrollY &&
        (
          performance.getEntriesByType?.("navigation")[0] as
            PerformanceNavigationTiming | undefined
        )?.type !== "back_forward",
    });
  }
  function schedule(next: Cause) {
    if (!active) return;
    if (next !== "scroll") dirty = true;
    if (frame === null || next === "nav") cause = next;
    if (frame === null) frame = requestAnimationFrame(sample);
  }
  function navigation() {
    interrupted = true;
    lastScroller = null;
    pending = null;
    schedule("nav");
  }
  function listen() {
    listeners = new AbortController();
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
          interrupted = true;
          pending = null;
        },
        { ...opts, capture: true },
      );
    if (typeof ResizeObserver !== "undefined")
      resize = new ResizeObserver(() => schedule("content"));
    // Streamed content can mutate every frame. Batch subtree scans, but
    // never apply a command using a root that has not been rechecked.
    mutations = new MutationObserver((records) => {
      if (
        records.some((record) => record.type === "attributes") ||
        (root instanceof HTMLElement && !root.isConnected) ||
        pending
      ) {
        schedule("content");
      } else if (rescan === undefined) {
        rescan = setTimeout(() => {
          rescan = undefined;
          schedule("content");
        }, 120);
      }
    });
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
    documentTop,
    handle(message: EditorToPreviewMessage | null) {
      if (
        message?.type !== "morph:storefront-preview-activate-viewport-frame" &&
        message?.type !== "morph:storefront-preview-sample-pin" &&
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
      } else if (
        active &&
        message.type === "morph:storefront-preview-sample-pin"
      ) {
        const hit = document.elementFromPoint(message.x, message.y);
        const element = root instanceof HTMLElement ? root : null;
        const scrollHeight = bound(
          (element ?? document.scrollingElement ?? document.documentElement)
            .scrollHeight,
        );
        const documentY = documentTop(message.y);
        options.post({
          type: "morph:storefront-preview-pin-sample",
          requestId: message.requestId,
          frameNavigationEpoch: message.frameNavigationEpoch,
          hit:
            !!root &&
            !!hit &&
            (!element || element.contains(hit)) &&
            documentY >= 0 &&
            documentY <= scrollHeight,
          documentY: Math.max(0, Math.min(documentY, scrollHeight)),
          scrollHeight,
        });
      } else if (
        active &&
        message.type === "morph:storefront-preview-scroll-to"
      ) {
        if (rescan !== undefined) dirty = true;
        pending = message;
        schedule("scroll");
      }
      return true;
    },
    dispose() {
      active = false;
      listeners?.abort();
      clearTimeout(rescan);
      rescan = undefined;
      observed.clear();
      root = null;
      lastScroller = null;
      generation++;
      resize?.disconnect();
      mutations?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending = null;
    },
  };
}
