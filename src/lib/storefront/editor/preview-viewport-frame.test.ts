import { afterEach, expect, it, vi } from "vitest";
import {
  parseEditorToPreviewMessage as command,
  parsePreviewToEditorMessage as report,
  parsePreviewToEditorEnvelope,
  type PreviewToEditorMessage,
} from "./preview-protocol";
import { themePreviewBridgeEntrySource } from "../compiler/theme-preview-bridge-entry";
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
    { y: Infinity },
    { y: -1 },
    { y: 1000001 },
    { reason: "login" },
  ])
    expect(command({ ...intent, ...change })).toBeNull();
});
it("advertises only on the Theme bridge and connects activation and wheel handling", () => {
  const src = themePreviewBridgeEntrySource();
  expect(src).toContain('"viewport-frame"');
  expect(src).toContain("viewportFrame.handle(message)");
  expect(src).toContain("viewportFrame.active && !event.ctrlKey");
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
      top: 120.5,
      behavior: "instant",
    });
    frame.handle(intent);
    epoch++;
    frame.navigation();
    tick();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toMatchObject({
      frameNavigationEpoch: 3,
      cause: "nav",
    });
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
    rival.setAttribute("data-morph-scroll-root", "");
    await tick();
    frame.handle(intent);
    await tick();
    expect(rival.scrollTo).toHaveBeenCalledWith({
      top: 120.5,
      behavior: "instant",
    });
  } finally {
    frame.dispose();
  }
});
