import { it, expect, vi } from "vitest";
import {
  createCanvasSession,
  frameBox,
  pinAnchor,
  pinTop,
} from "./preview-canvas-session";
import {
  parseEditorToPreviewMessage,
  parsePreviewToEditorMessage,
} from "@/lib/storefront/editor/preview-protocol";
const doc = "a".repeat(32);
const ack = {
  type: "morph:storefront-preview-viewport-frame-active",
  frameNavigationEpoch: 1,
  requestId: 1,
} as const;
const metrics = {
  type: "morph:storefront-preview-scroll-metrics",
  frameNavigationEpoch: 1,
  rootGeneration: 1,
  y: 400,
  innerHeight: 800,
  innerWidth: 700,
  origin: 0,
  scrollHeight: 3000,
  root: "window",
  cause: "scroll",
} as const;
function setup() {
  const send = vi.fn(),
    paint = vi.fn();
  const s = createCanvasSession(send, paint);
  return { s, send, paint };
}
it("keeps legacy until a verified current document and epoch acknowledge; rejects stale work", () => {
  const { s, send, paint } = setup();
  s.ready(null, false);
  s.structure(1, "/");
  expect(send).not.toHaveBeenCalled();
  s.ready(doc, false);
  s.structure(1, "/");
  expect(send).not.toHaveBeenCalled();
  s.ready(doc, true);
  s.structure(1, "/");
  expect(send).toHaveBeenCalledWith({
    type: "morph:storefront-preview-activate-viewport-frame",
    requestId: 1,
    previewDocument: doc,
    frameNavigationEpoch: 1,
  });
  s.receive(metrics);
  s.receive({ ...ack, requestId: 0 });
  expect(s.active).toBe(false);
  expect(paint).not.toHaveBeenCalledWith(metrics);
  s.receive(ack);
  expect(s.active).toBe(true);
  s.receive(metrics);
  expect(s.metrics).toEqual(metrics);
  s.structure(2, "/two");
  s.receive(metrics);
  expect(s.metrics).toBeNull();
  s.ready("b".repeat(32), true);
  s.receive(ack);
  expect(s.active).toBe(false);
  s.dispose();
});
it("does not echo reports; targets editor scroll, reconciles clamp and cancels on navigation", () => {
  const { s, send } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  expect(send).toHaveBeenCalledTimes(1);
  s.by(50);
  s.by(50);
  s.flush();
  expect(send).toHaveBeenLastCalledWith({
    type: "morph:storefront-preview-scroll-to",
    previewDocument: doc,
    frameNavigationEpoch: 1,
    rootGeneration: 1,
    intentId: 2,
    y: 500,
    reason: "outer",
  });
  s.receive({ ...metrics, y: 475 });
  s.by(80);
  s.structure(2, "/new");
  s.flush();
  expect(send).toHaveBeenCalledTimes(2);
  s.dispose();
});
it("restores only a reachable position on a verified same-page replacement", () => {
  const { s, send } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  s.ready("b".repeat(32), true);
  s.structure(1, "/");
  s.receive({ ...ack, requestId: 2 });
  s.receive({ ...metrics, y: 0, scrollHeight: 800, canRestore: true });
  s.flush();
  expect(send).toHaveBeenCalledTimes(2);
  s.receive({ ...metrics, y: 0, canRestore: true });
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ reason: "restore", y: 400 }),
  );
  s.dispose();
});
it("uses committed zoom and page geometry for a stable device and a bounded visible frame", () => {
  expect(frameBox("canvas", 848, 900, 0.5)).toBe(1600);
  expect(frameBox("canvas", 848, 900, 2)).toBe(400);
  expect(frameBox("device", 848, 900, 2)).toBe(900);
  expect(pinTop(pinAnchor(400, 3000), 30, 6000)).toBe(400);
  expect(pinTop(null, 30, 6000)).toBe(1800);
});
it("validates pin sampling in both directions", () => {
  const request = {
    type: "morph:storefront-preview-sample-pin",
    previewDocument: doc,
    requestId: 2,
    frameNavigationEpoch: 1,
    x: 50,
    y: 150,
  };
  const sample = {
    type: "morph:storefront-preview-pin-sample",
    requestId: 2,
    frameNavigationEpoch: 1,
    documentY: 550,
    scrollHeight: 3000,
    hit: true,
  };
  expect(parseEditorToPreviewMessage(request)).toEqual(request);
  expect(parseEditorToPreviewMessage({ ...request, y: Infinity })).toBeNull();
  expect(parsePreviewToEditorMessage(sample)).toEqual(sample);
  expect(
    parsePreviewToEditorMessage({ ...sample, documentY: 3100 }),
  ).toBeNull();
});
it("keeps the document point under the pointer when zooming", () => {
  const { s, send } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  s.zoomAt(200, 1, 2);
  s.flush();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ y: 500 }));
  s.dispose();
});
it("cancels a pin sample and activation across a navigation", () => {
  const { s } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.structure(2, "/new");
  s.receive(ack);
  expect(s.active).toBe(false);
  s.receive({ ...ack, frameNavigationEpoch: 2, requestId: 2 });
  const place = vi.fn();
  s.sample(20, 50, place);
  s.structure(3, "/other");
  s.receive({
    type: "morph:storefront-preview-pin-sample",
    requestId: 3,
    frameNavigationEpoch: 2,
    documentY: 100,
    scrollHeight: 200,
    hit: true,
  });
  expect(place).not.toHaveBeenCalled();
  s.dispose();
});

it("stops retrying without acknowledgement and stays legacy", () => {
  vi.useFakeTimers();
  const { s, send } = setup();
  try {
    s.ready(doc, true);
    s.structure(1, "/");
    vi.advanceTimersByTime(10000);
    expect(s.legacy).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    s.dispose();
    vi.useRealTimers();
  }
});
it("never redirects queued work or echoes fractional reports", () => {
  const { s, send } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  s.by(12);
  s.receive({ ...metrics, rootGeneration: 2, y: 100.5 });
  s.flush();
  expect(send).toHaveBeenCalledTimes(1);
  s.by(1);
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ intentId: 2, rootGeneration: 2, y: 102 }),
  );
  s.receive({ ...metrics, rootGeneration: 2, y: 102, intentId: 2 });
  s.flush();
  expect(send).toHaveBeenCalledTimes(2);
  s.dispose();
});
