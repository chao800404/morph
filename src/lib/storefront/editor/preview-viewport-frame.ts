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
  // An intent the user took over before it ran. The next report settles it,
  // so the editor stops adding relative input onto a target never reached.
  let dropped: number | undefined;
  let structureEpoch: number | undefined;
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
  // The position before a content refresh. Overlapping refreshes share it;
  // user input, an editor intent or a navigation breaks it.
  let hold: {
    root: Window | HTMLElement;
    x: number;
    y: number;
    count: number;
    broken: boolean;
  } | null = null;
  function position(target: Window | HTMLElement) {
    return target instanceof HTMLElement
      ? { x: target.scrollLeft, y: target.scrollTop }
      : { x: window.scrollX, y: window.scrollY };
  }
  function breakHold() {
    if (hold) hold.broken = true;
  }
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
    let intentId = dropped;
    dropped = undefined;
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
  function schedule(next: Cause, resolve = next !== "scroll") {
    if (!active) return;
    if (resolve) dirty = true;
    if (frame === null || next === "nav") cause = next;
    if (frame === null) frame = requestAnimationFrame(sample);
  }
  // Re-resolving the root scans every element's computed style. Batch it;
  // intents still wait for it (see handle).
  function rescanSoon() {
    if (rescan !== undefined) return;
    rescan = setTimeout(() => {
      rescan = undefined;
      schedule("content");
    }, 120);
  }
  function navigation() {
    breakHold();
    interrupted = true;
    lastScroller = null;
    // A hash or same-path history move keeps the epoch: the editor still
    // waits for this intent to be settled.
    dropped = pending?.intentId ?? dropped;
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
    for (const name of ["popstate", "hashchange"])
      window.addEventListener(name, navigation, opts);
    // Every first load ends with a `pageshow` too, and the editor may have
    // activated the frame before it. Only a page the browser kept is a
    // navigation, with a position of its own.
    window.addEventListener(
      "pageshow",
      (event) => (event.persisted ? navigation() : schedule("content")),
      opts,
    );
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(
        name,
        (event) => {
          // Ctrl+wheel is forwarded to the editor as zoom, which anchors
          // with its own intent; the user is not taking over the page.
          if (event.type === "wheel" && (event as WheelEvent).ctrlKey) return;
          breakHold();
          interrupted = true;
          if (!pending) return;
          dropped = pending.intentId;
          pending = null;
          schedule("scroll");
        },
        { ...opts, capture: true },
      );
    // Sizes can change every frame. The range is reported at once; the
    // root is re-resolved with the batched scan, unless an intent is
    // waiting: it never runs on a root that has not been rechecked.
    if (typeof ResizeObserver !== "undefined")
      resize = new ResizeObserver(() => {
        schedule("content", !!pending);
        rescanSoon();
      });
    // Streamed content can mutate every frame. Batch subtree scans, but
    // never apply a command using a root that has not been rechecked.
    mutations = new MutationObserver((records) => {
      if (
        records.some((record) => record.type === "attributes") ||
        (root instanceof HTMLElement && !root.isConnected) ||
        pending
      ) {
        schedule("content");
      } else rescanSoon();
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
    /** Called after each structure report. Its navigation sample may have
     * reached the editor first and been held there; one more after the
     * structure means the editor never waits for the next scroll. */
    structurePosted(epoch: number) {
      if (epoch === structureEpoch) return;
      structureEpoch = epoch;
      schedule("nav");
    },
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
        breakHold();
        pending = message;
        schedule("scroll");
      }
      return true;
    },
    /** Called before re-rendering the same location for a content edit;
     * call the result once it has rendered. A router's scroll restoration
     * may reset the page to the top on that render. A legacy frame grew to
     * its content and never showed it; a viewport frame would jump on every
     * Inspector keystroke, so the position from before is put back. */
    holdScroll(): () => void {
      if (!active || !root) return () => {};
      if (!hold) hold = { root, ...position(root), count: 0, broken: false };
      const held = hold;
      held.count++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (!held.broken && held.root === root) {
          const now = position(held.root);
          if (now.x !== held.x || now.y !== held.y) {
            held.root.scrollTo({
              top: held.y,
              left: held.x,
              behavior: "instant",
            });
            schedule("scroll");
          }
        }
        if (--held.count === 0 && hold === held) hold = null;
      };
    },
    dispose() {
      hold = null;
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
      dropped = undefined;
    },
  };
}
