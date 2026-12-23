import { afterEach, expect, it, vi } from "vitest";
import {
  parseEditorToPreviewMessage as command,
  parsePreviewToEditorMessage as report,
  parsePreviewToEditorEnvelope,
  type PreviewToEditorMessage,
} from "./preview-protocol";

import { startViewportFrame } from "./preview-viewport-frame";
const previewDocument = "a".repeat(32);
const target = { previewDocument, frameNavigationEpoch: 2 };
const activate = {
  type: "morph:storefront-preview-activate-viewport-frame",
  ...target,
  requestId: 7,
} as const;
const intent = {
  type: "morph:storefront-preview-scroll-to",
  ...target,
  rootGeneration: 1,
  intentId: 7,
  y: 120.5,
  reason: "outer",
} as const;
const ack = {
  type: "morph:storefront-preview-viewport-frame-active",
  frameNavigationEpoch: 2,
  requestId: 7,
} as const;
const metrics = {
  type: "morph:storefront-preview-scroll-metrics",
  frameNavigationEpoch: 2,
  rootGeneration: 1,
  intentId: 7,
  y: 120.5,
  scrollHeight: 3000,
  innerHeight: 800,
  innerWidth: 900,
  root: "window",
  origin: 0,
  cause: "scroll",
} as const;
it("validates both directions, bounds and document envelope", () => {
  for (const m of [activate, intent]) {
    expect(command(m)).toEqual(m);
    expect(command({ ...m, previewDocument: "bad" })).toBeNull();
    expect(command({ ...m, frameNavigationEpoch: -1 })).toBeNull();
    expect(report(m)).toBeNull();
  }
  for (const m of [ack, metrics]) {
    expect(report(m)).toEqual(m);
    expect(command(m)).toBeNull();
    const security = {
      expectedOrigin: "https://site.test",
      expectedSource: window,
      previewSession: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    };
    const parse = (doc?: string) =>
      parsePreviewToEditorEnvelope(
        new MessageEvent("message", {
          origin: security.expectedOrigin,
          source: window,
          data: {
            ...m,
            previewSession: security.previewSession,
            previewDocument: doc,
          },
        }),
        security,
      );
    expect(parse(previewDocument)?.previewDocument).toBe(previewDocument);
    expect(parse()).toBeNull();
  }
  for (const change of [
    { rootGeneration: undefined },
    { intentId: -1 },
    { y: NaN },
    { y: -1 },
    { y: 3001 },
    { scrollHeight: 1000001 },
    { innerHeight: 0 },
    { innerWidth: Infinity },
    { root: "body" },
    { origin: NaN },
    { cause: "click" },
  ])
    expect(report({ ...metrics, ...change })).toBeNull();
  for (const change of [
    { rootGeneration: -1 },
    { intentId: undefined },
    { y: Infinity },
    { y: -1 },
    { y: 1000001 },
    { reason: "login" },
  ])
    expect(command({ ...intent, ...change })).toBeNull();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
it("stays legacy until targeted activation, retries safely and drops pending work on navigation", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const disposeLegacy = vi.fn();
  const sent: PreviewToEditorMessage[] = [];
  let epoch = 2;
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => epoch,
    disposeLegacy,
    post: (m) => sent.push(m),
  });
  try {
    frame.handle(intent);
    frame.handle({ ...activate, previewDocument: "b".repeat(32) });
    frame.handle({ ...activate, frameNavigationEpoch: 1 });
    tick();
    expect(frame.active).toBe(false);
    expect(sent).toEqual([]);
    expect(scroll).not.toHaveBeenCalled();
    frame.handle(activate);
    frame.handle(activate);
    expect(disposeLegacy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([ack, ack]);
    tick();
    expect(sent[2]).toMatchObject({
      cause: "ready",
      root: "window",
      frameNavigationEpoch: 2,
    });
    document.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("scroll"));
    tick();
    expect(sent).toHaveLength(4);
    frame.handle({ ...intent, y: 1 });
    frame.handle(intent);
    tick();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({
      top: 121,
      behavior: "instant",
    });
    expect(sent.at(-1)).toMatchObject({ rootGeneration: 1, intentId: 7 });
    document.dispatchEvent(new Event("scroll"));
    tick();
    expect(sent.at(-1)).not.toHaveProperty("intentId");
    frame.handle(intent);
    epoch++;
    window.dispatchEvent(new PopStateEvent("popstate"));
    tick();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toMatchObject({
      frameNavigationEpoch: 3,
      cause: "nav",
    });
    frame.handle({ ...activate, frameNavigationEpoch: epoch });
    frame.dispose();
    frames.length = 0;
    frame.handle({ ...activate, frameNavigationEpoch: epoch });
    tick();
    const count = sent.length;
    document.dispatchEvent(new Event("scroll"));
    tick();
    expect(sent.length).toBe(count + 1);
  } finally {
    frame.dispose();
  }
});
it("lets the editor restore the position when the page finishes loading after activation", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const sent: PreviewToEditorMessage[] = [];
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post: (m) => sent.push(m),
  });
  const pageshow = (persisted: boolean) => {
    window.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted }),
    );
    tick();
  };
  try {
    frame.handle(activate);
    tick();
    // The end of every first load.
    pageshow(false);
    expect(sent.at(-1)).toMatchObject({ canRestore: true });
    expect(sent.at(-1)).not.toMatchObject({ cause: "nav" });
    // Back out of the browser's page cache, at the position it had.
    pageshow(true);
    expect(sent.at(-1)).toMatchObject({ canRestore: false, cause: "nav" });
  } finally {
    frame.dispose();
  }
});
it("samples again once a new epoch's structure is posted, so the editor never waits for a scroll", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const sent: PreviewToEditorMessage[] = [];
  let epoch = 2;
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => epoch,
    disposeLegacy: vi.fn(),
    post: (m) => sent.push(m),
  });
  try {
    frame.structurePosted(2);
    frame.handle(activate);
    tick();
    const settled = sent.length;
    frame.structurePosted(2);
    tick();
    expect(sent, "the same epoch's structure again").toHaveLength(settled);
    epoch = 3;
    window.dispatchEvent(new PopStateEvent("popstate"));
    tick();
    expect(sent.at(-1)).toMatchObject({ frameNavigationEpoch: 3, cause: "nav" });
    frame.structurePosted(3);
    tick();
    expect(sent).toHaveLength(settled + 2);
    expect(sent.at(-1)).toMatchObject({
      type: "morph:storefront-preview-scroll-metrics",
      frameNavigationEpoch: 3,
      cause: "nav",
    });
    frame.structurePosted(3);
    tick();
    expect(sent).toHaveLength(settled + 2);
  } finally {
    frame.dispose();
  }
});
it("reports every resize at once but re-resolves the root at most once per batch", () => {
  vi.useFakeTimers();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  let resized: ResizeObserverCallback | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resized = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const query = vi.spyOn(document, "querySelectorAll");
  const resolves = () =>
    query.mock.calls.filter(([selector]) => selector === "body, body *")
      .length;
  const sent: PreviewToEditorMessage[] = [];
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post: (m) => sent.push(m),
  });
  try {
    frame.handle(activate);
    tick();
    const resolved = resolves();
    const reported = sent.length;
    for (let i = 0; i < 4; i++) {
      resized!([], {} as ResizeObserver);
      tick();
    }
    expect(sent).toHaveLength(reported + 4);
    expect(sent.at(-1)).toMatchObject({ cause: "content" });
    expect(resolves(), "no full scan per resize frame").toBe(resolved);
    vi.advanceTimersByTime(120);
    tick();
    expect(resolves()).toBe(resolved + 1);
  } finally {
    frame.dispose();
    vi.useRealTimers();
  }
});
function activeFrame() {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const sent: PreviewToEditorMessage[] = [];
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post: (m) => sent.push(m),
  });
  frame.handle(activate);
  tick();
  return { frame, tick, scroll, sent };
}
it("settles an intent a same-epoch navigation (hash, same-path history) dropped", () => {
  const { frame, tick, scroll, sent } = activeFrame();
  try {
    frame.handle(intent);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    tick();
    expect(scroll).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({
      frameNavigationEpoch: 2,
      cause: "nav",
      intentId: 7,
    });
  } finally {
    frame.dispose();
  }
});
it("does not treat a forwarded Ctrl+wheel zoom as the user taking over", () => {
  const { frame, tick, scroll, sent } = activeFrame();
  try {
    frame.handle(intent);
    window.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true }));
    tick();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({
      top: 121,
      behavior: "instant",
    });
    expect(sent.at(-1)).toMatchObject({ intentId: 7 });
  } finally {
    frame.dispose();
  }
});
it("rechecks the root before applying an intent when a resize lands in between", () => {
  vi.useFakeTimers();
  let resized: ResizeObserverCallback | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resized = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const query = vi.spyOn(document, "querySelectorAll");
  const resolves = () =>
    query.mock.calls.filter(([selector]) => selector === "body, body *")
      .length;
  const { frame, tick } = activeFrame();
  try {
    vi.advanceTimersByTime(200);
    tick();
    const resolved = resolves();
    frame.handle(intent);
    resized!([], {} as ResizeObserver);
    tick();
    expect(resolves(), "the intent's root is rechecked").toBe(resolved + 1);
  } finally {
    frame.dispose();
    vi.useRealTimers();
  }
});
it("settles an intent the user took over, so the editor stops building on it", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const sent: PreviewToEditorMessage[] = [];
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post: (m) => sent.push(m),
  });
  try {
    frame.handle(activate);
    tick();
    frame.handle(intent);
    window.dispatchEvent(new Event("wheel"));
    tick();
    expect(scroll).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({
      type: "morph:storefront-preview-scroll-metrics",
      intentId: 7,
    });
    document.dispatchEvent(new Event("scroll"));
    tick();
    expect(sent.at(-1)).not.toHaveProperty("intentId");
  } finally {
    frame.dispose();
  }
});
it("prefers page scroll, then a single substantial inner scroller, not arbitrary nested panes", async () => {
  const { resolveViewportRoot } = await import("./preview-viewport-frame");
  const html = document.documentElement;
  const box = (width: number) => {
    const e = document.createElement("main");
    e.style.overflowY = "auto";
    Object.defineProperties(e, {
      scrollHeight: { value: 2400 },
      clientHeight: { value: 700 },
      clientWidth: { value: width },
    });
    vi.spyOn(e, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 20, width, 700),
    );
    document.body.appendChild(e);
    return e;
  };
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("innerWidth", 1000);
  const sidebar = box(350);
  expect(resolveViewportRoot()).toBeNull();
  sidebar.remove();
  const main = box(650);
  const height = vi.spyOn(html, "scrollHeight", "get").mockReturnValue(1500);
  expect(resolveViewportRoot()).toBe(window);
  main.setAttribute("data-morph-scroll-root", "");
  expect(resolveViewportRoot()).toBe(main);
  main.removeAttribute("data-morph-scroll-root");
  height.mockReturnValue(816);
  expect(resolveViewportRoot()).toBe(main);
  height.mockReturnValue(800);
  expect(resolveViewportRoot()).toBe(main);
  const other = box(640);
  expect(resolveViewportRoot()).toBeNull();
  other.setAttribute("data-morph-scroll-root", "");
  expect(resolveViewportRoot()).toBe(other);
  main.setAttribute("data-morph-scroll-root", "");
  expect(resolveViewportRoot()).toBeNull();
});
it("tracks real element events and reports uncertainty after a competing pane appears", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = async () => {
    await Promise.resolve();
    frames.splice(0).forEach((fn) => fn(0));
  };
  const pane = () => {
    const e = document.createElement("section");
    e.style.overflowY = "scroll";
    Object.defineProperties(e, {
      clientWidth: { value: innerWidth },
      clientHeight: { value: innerHeight - 40 },
      scrollHeight: { value: 4000 },
    });
    e.scrollTo = vi.fn();
    vi.spyOn(e, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 20, innerWidth, innerHeight - 40),
    );
    document.body.appendChild(e);
    return e;
  };
  const main = pane();
  const post = vi.fn();
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post,
  });
  try {
    frame.handle(activate);
    await tick();
    main.scrollTop = 500;
    main.dispatchEvent(new Event("scroll"));
    await tick();
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        origin: 20,
        y: 500,
        root: "element",
        cause: "scroll",
      }),
    );
    frame.handle(intent);
    main.dispatchEvent(new Event("wheel", { bubbles: true }));
    await tick();
    expect(main.scrollTo).not.toHaveBeenCalled();
    const rival = pane();
    await tick();
    rival.dispatchEvent(new Event("scroll"));
    await tick();
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({ root: "unavailable" }),
    );
    frame.handle(intent);
    await tick();
    expect(rival.scrollTo).not.toHaveBeenCalled();
    frame.handle(intent);
    rival.setAttribute("data-morph-scroll-root", "");
    await tick();
    expect(rival.scrollTo).not.toHaveBeenCalled();
    const rootGeneration = post.mock.calls.at(-1)![0].rootGeneration;
    expect(rootGeneration).toBeGreaterThan(1);
    frame.handle({ ...intent, rootGeneration });
    await tick();
    expect(rival.scrollTo).toHaveBeenCalledWith({
      top: 121,
      behavior: "instant",
    });
  } finally {
    frame.dispose();
  }
});
it("keeps the page where it was across a content refresh unless the user, the editor or a navigation moved it", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
    frames.push(fn),
  );
  const tick = () => frames.splice(0).forEach((fn) => fn(0));
  let y = 802;
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => y);
  const scroll = vi
    .spyOn(window, "scrollTo")
    .mockImplementation(((options: ScrollToOptions) => {
      y = options.top ?? y;
    }) as typeof window.scrollTo);
  // A framework router (TanStack's scroll restoration) scrolls to the top
  // after re-rendering the same location.
  const routerReset = () => {
    y = 0;
  };
  const frame = startViewportFrame({
    identity: () => previewDocument,
    epoch: () => 2,
    disposeLegacy: vi.fn(),
    post: () => {},
  });
  try {
    frame.holdScroll()();
    expect(scroll, "a legacy frame grows to its content").not.toHaveBeenCalled();
    frame.handle(activate);
    tick();

    let release = frame.holdScroll();
    routerReset();
    release();
    expect(y).toBe(802);
    expect(scroll).toHaveBeenLastCalledWith({
      top: 802,
      left: 0,
      behavior: "instant",
    });

    // Overlapping refreshes share the position from before the first.
    const first = frame.holdScroll();
    routerReset();
    const second = frame.holdScroll();
    first();
    expect(y).toBe(802);
    routerReset();
    second();
    expect(y).toBe(802);

    scroll.mockClear();
    frame.holdScroll()();
    expect(scroll, "nothing moved").not.toHaveBeenCalled();

    release = frame.holdScroll();
    window.dispatchEvent(new WheelEvent("wheel"));
    y = 400;
    release();
    expect(y, "the user scrolled during the refresh").toBe(400);

    y = 802;
    release = frame.holdScroll();
    frame.handle({ ...intent, y: 100 });
    tick();
    release();
    expect(y, "the editor's own intent wins").toBe(100);

    y = 802;
    release = frame.holdScroll();
    window.dispatchEvent(new PopStateEvent("popstate"));
    routerReset();
    release();
    expect(y, "a navigation owns its scroll").toBe(0);
  } finally {
    frame.dispose();
  }
});
