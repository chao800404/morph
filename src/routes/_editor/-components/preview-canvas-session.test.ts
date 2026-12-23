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
it("keeps the position through reloads that follow each other before it is restored", () => {
  const { s, send } = setup();
  const replace = (id: string) => {
    s.ready(id.repeat(32), true);
    s.structure(1, "/");
    const { requestId } = send.mock.lastCall![0] as { requestId: number };
    s.receive({ ...ack, requestId });
  };
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  // Replaced before it reported anything.
  replace("b");
  // Replaced while still too short to scroll that far.
  replace("c");
  s.receive({ ...metrics, y: 0, scrollHeight: 800, canRestore: true });
  // Replaced after the restore was sent and before the page answered it.
  replace("d");
  s.receive({ ...metrics, y: 0, canRestore: true });
  s.flush();
  replace("e");
  s.receive({ ...metrics, y: 0, canRestore: true });
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      previewDocument: "e".repeat(32),
      reason: "restore",
      y: 400,
    }),
  );
  s.dispose();
});
it("does not bring back a position the author left before the next reload", () => {
  const { s, send } = setup();
  s.ready(doc, true);
  s.structure(1, "/");
  s.receive(ack);
  s.receive(metrics);
  s.ready("b".repeat(32), true);
  s.structure(1, "/");
  s.receive({ ...ack, requestId: 2 });
  s.receive({ ...metrics, y: 0, canRestore: true });
  s.to(0, "outer");
  s.flush();
  s.ready("c".repeat(32), true);
  s.structure(1, "/");
  s.receive({
    ...ack,
    requestId: (send.mock.lastCall![0] as { requestId: number }).requestId,
  });
  send.mockClear();
  s.receive({ ...metrics, y: 0, canRestore: true });
  s.flush();
  expect(send).not.toHaveBeenCalled();
  s.dispose();
});
it("uses committed zoom and page geometry for a stable device and a bounded visible frame", () => {
  expect(frameBox("canvas", 816, 900, 0.5)).toBe(1600);
  expect(frameBox("canvas", 816, 900, 2)).toBe(400);
  expect(frameBox("device", 816, 900, 2)).toBe(900);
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
function activeSession() {
  const harness = setup();
  harness.s.ready(doc, true);
  harness.s.structure(1, "/");
  harness.s.receive(ack);
  harness.s.receive(metrics);
  return harness;
}
const navMetrics = {
  ...metrics,
  frameNavigationEpoch: 2,
  y: 0,
  scrollHeight: 5000,
  cause: "nav",
} as const;
it("keeps a route change's metrics that arrive before its structure", () => {
  const { s, send } = activeSession();
  // The bridge posts the nav sample in the next animation frame; the new
  // epoch's structure can follow it.
  s.receive(navMetrics);
  expect(s.metrics).toEqual(metrics);
  s.structure(2, "/two");
  expect(s.metrics).toEqual(navMetrics);
  s.to(900, "outer");
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ frameNavigationEpoch: 2, y: 900 }),
  );
  s.dispose();
});
it("takes a route change's metrics that arrive after its structure", () => {
  const { s } = activeSession();
  s.structure(2, "/two");
  expect(s.metrics).toBeNull();
  s.receive(navMetrics);
  expect(s.metrics).toEqual(navMetrics);
  s.dispose();
});
it("drops early metrics for an epoch that a later navigation skipped, or another document", () => {
  const { s } = activeSession();
  s.receive(navMetrics);
  s.structure(3, "/three");
  expect(s.metrics).toBeNull();
  s.receive({ ...navMetrics, frameNavigationEpoch: 4 });
  s.ready("b".repeat(32), true);
  s.structure(4, "/four");
  expect(s.metrics).toBeNull();
  s.dispose();
});
it("adds consecutive deltas onto the last sent target until the bridge echoes it", () => {
  const { s, send } = activeSession();
  for (const delta of [30, 30, 30]) {
    s.by(delta);
    s.flush();
  }
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ intentId: 4, y: 490 }),
  );
  // A report that does not settle the latest intent is not a new base.
  s.receive({ ...metrics, y: 430, intentId: 3 });
  s.by(10);
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ intentId: 5, y: 500 }),
  );
  // Once settled, the reported position is the base again.
  s.receive({ ...metrics, y: 480, intentId: 5 });
  s.by(10);
  s.flush();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ intentId: 6, y: 490 }),
  );
  s.dispose();
});
it("says when a supported bridge did not acknowledge in time, apart from an old bridge", () => {
  vi.useFakeTimers();
  const { s } = setup();
  try {
    s.ready(doc, false);
    expect(s.legacy).toBe(true);
    expect(s.timedOut).toBe(false);
    s.ready(doc, true);
    s.structure(1, "/");
    vi.advanceTimersByTime(10000);
    expect(s.legacy).toBe(true);
    expect(s.timedOut).toBe(true);
    s.receive(ack);
    expect(s.active).toBe(true);
    expect(s.timedOut).toBe(false);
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
