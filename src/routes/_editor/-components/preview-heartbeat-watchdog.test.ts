import { describe, expect, it } from "vitest";
import {
  createPreviewHeartbeat,
  PREVIEW_HEARTBEAT_TIMEOUT_MS,
  PREVIEW_RELOAD_COMMIT_TIMEOUT_MS,
  previewHeartbeatExpiry,
  recordPreviewHeartbeatCheck,
  recordPreviewPong,
  recordPreviewNavigation,
} from "./preview-heartbeat-watchdog";

const KEY = "preview-key-1";
const ready = { phase: "ready", key: KEY, readySequence: 2 } as const;

function heartbeat(now = 0) {
  return createPreviewHeartbeat({ key: KEY, readySequence: 2, now });
}

/** A ping sent at `at`, answered at once (or not at all). */
function ping(hb: ReturnType<typeof heartbeat>, at: number) {
  hb.nextId += 1;
  hb.lastSentAt = at;
  return hb.nextId;
}

const current = (
  overrides: Partial<{
    lifecycle: { phase: string; key: string | null; readySequence: number };
    routeChangeWait: { key: string | null; readySequence: number } | null;
    frameKey: string | null;
  }> = {},
) =>
  ({
    lifecycle: ready,
    routeChangeWait: null,
    frameKey: KEY,
    ...overrides,
  }) as Parameters<typeof previewHeartbeatExpiry>[2];

describe("recording a pong", () => {
  it("caps navigation time at one ping interval, even across repeated loads", () => {
    const hb = heartbeat();
    ping(hb, 5_000);
    recordPreviewNavigation(hb, KEY, 14_999);
    expect(previewHeartbeatExpiry(hb, 15_000, current())).toBeNull();
    recordPreviewNavigation(hb, KEY, 19_998);
    expect(hb.lastPongAt).toBe(0);
    expect(previewHeartbeatExpiry(hb, 19_999, current())?.reason).toBe("unresponsive");
  });

  it("does not extend an expired, foreign or explicitly reloading document", () => {
    const hb = heartbeat();
    ping(hb, 5_000);
    recordPreviewNavigation(hb, "other", 14_999);
    recordPreviewNavigation(hb, KEY, 15_000);
    expect(previewHeartbeatExpiry(hb, 15_000, current())?.reason).toBe("unresponsive");
    const reload = heartbeat();
    recordPreviewPong(reload, { heartbeatId: ping(reload, 1_000), reloading: true }, KEY, 1_000);
    recordPreviewNavigation(reload, KEY, 15_999);
    expect(previewHeartbeatExpiry(reload, 16_000, current())?.reason).toBe("reload-stalled");
  });

  it("dates the reloading mark from its first pong and keeps that date", () => {
    const hb = heartbeat();
    const id = ping(hb, 1_000);
    expect(recordPreviewPong(hb, { heartbeatId: id, reloading: true }, KEY, 1_000)).toBe(true);
    expect(hb.reloadingSince).toBe(1_000);
    const next = ping(hb, 6_000);
    recordPreviewPong(hb, { heartbeatId: next, reloading: true }, KEY, 6_000);
    expect(hb.reloadingSince).toBe(1_000);
    expect(hb.lastPongAt).toBe(6_000);
  });

  it("clears the mark on a plain pong", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    recordPreviewPong(hb, { heartbeatId: ping(hb, 6_000) }, KEY, 6_000);
    expect(hb.reloadingSince).toBeNull();
  });

  it("ignores a pong for another frame or a ping never sent", () => {
    const hb = heartbeat();
    const id = ping(hb, 1_000);
    expect(recordPreviewPong(hb, { heartbeatId: id, reloading: true }, "other", 1_000)).toBe(false);
    expect(recordPreviewPong(hb, { heartbeatId: id + 1, reloading: true }, KEY, 1_000)).toBe(false);
    expect(recordPreviewPong(null, { heartbeatId: id, reloading: true }, KEY, 1_000)).toBe(false);
    expect(hb.reloadingSince).toBeNull();
    expect(hb.lastPongAt).toBe(0);
  });
});

describe("when the heartbeat expires", () => {
  it("gives a reload that has not committed its full time, then reports it stalled as of the first mark", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 5_000), reloading: true }, KEY, 5_000);
    const deadline = 5_000 + PREVIEW_RELOAD_COMMIT_TIMEOUT_MS;
    expect(previewHeartbeatExpiry(hb, deadline - 100, current())).toBeNull();
    expect(previewHeartbeatExpiry(hb, deadline, current())).toEqual({
      reason: "reload-stalled",
      // The healthy period it ended is judged at the first marked pong, so
      // the grace given to the reload cannot refill the recovery budget.
      at: 5_000,
    });
  });

  it("never reports a stall once a plain pong cleared the mark", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 5_000), reloading: true }, KEY, 5_000);
    recordPreviewPong(hb, { heartbeatId: ping(hb, 10_000) }, KEY, 10_000);
    expect(previewHeartbeatExpiry(hb, 60_000, current())).toBeNull();
  });

  it("keeps the liveness rule, and it wins when both have expired", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    // Then the page stops answering.
    ping(hb, 6_000);
    const now = 1_000 + Math.max(PREVIEW_HEARTBEAT_TIMEOUT_MS, PREVIEW_RELOAD_COMMIT_TIMEOUT_MS);
    // The reason is liveness; the healthy period still ended at the mark.
    expect(previewHeartbeatExpiry(hb, now, current())).toEqual({
      reason: "unresponsive",
      at: 1_000,
    });

    const silent = heartbeat(0);
    ping(silent, 1_000);
    expect(previewHeartbeatExpiry(silent, PREVIEW_HEARTBEAT_TIMEOUT_MS - 1, current())).toBeNull();
    expect(previewHeartbeatExpiry(silent, PREVIEW_HEARTBEAT_TIMEOUT_MS, current())).toEqual({
      reason: "unresponsive",
      at: PREVIEW_HEARTBEAT_TIMEOUT_MS,
    });
  });

  it("dates a silent marked document's failure from its first mark (mark at 55 s, silent, expiry at 70 s)", () => {
    const hb = heartbeat(0);
    recordPreviewPong(hb, { heartbeatId: ping(hb, 55_000), reloading: true }, KEY, 55_000);
    ping(hb, 60_000);
    expect(previewHeartbeatExpiry(hb, 69_999, current())).toBeNull();
    expect(previewHeartbeatExpiry(hb, 70_000, current())).toEqual({
      reason: "unresponsive",
      at: 55_000,
    });
  });

  it("counts silence from the first check after the editor's own timers stopped", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000) }, KEY, 1_000);
    ping(hb, 6_000);
    recordPreviewHeartbeatCheck(hb, 6_000);
    recordPreviewHeartbeatCheck(hb, 90_000);
    expect(previewHeartbeatExpiry(hb, 90_000, current())).toBeNull();
    for (let now = 91_000; now < 105_000; now += 1_000) {
      recordPreviewHeartbeatCheck(hb, now);
      expect(previewHeartbeatExpiry(hb, now, current())).toBeNull();
    }
    recordPreviewHeartbeatCheck(hb, 105_000);
    expect(previewHeartbeatExpiry(hb, 105_000, current())).toEqual({
      reason: "unresponsive",
      at: 105_000,
    });
  });

  it("gives a reload its full time after the editor's own timers stopped, and keeps its mark", () => {
    const hb = heartbeat();
    recordPreviewHeartbeatCheck(hb, 1_000);
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    recordPreviewHeartbeatCheck(hb, 90_000);
    recordPreviewPong(hb, { heartbeatId: ping(hb, 90_000), reloading: true }, KEY, 90_000);
    const deadline = 90_000 + PREVIEW_RELOAD_COMMIT_TIMEOUT_MS;
    expect(previewHeartbeatExpiry(hb, deadline - 1, current())).toBeNull();
    expect(previewHeartbeatExpiry(hb, deadline, current())).toEqual({
      reason: "reload-stalled",
      at: 1_000,
    });
  });

  it("says nothing while the frame on screen is another one", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    expect(
      previewHeartbeatExpiry(hb, 60_000, current({ frameKey: "preview-key-2" })),
    ).toBeNull();
    expect(previewHeartbeatExpiry(hb, 60_000, current())).toEqual({
      reason: "reload-stalled",
      at: 1_000,
    });
  });

  it("says nothing for a frame no longer the ready one", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    const late = 60_000;
    for (const lifecycle of [
      // A new document's ready was confirmed: a new round.
      { ...ready, readySequence: 3 },
      { ...ready, phase: "syncing-source" },
      { ...ready, phase: "reconnecting", key: null },
      { ...ready, key: "preview-key-2" },
    ]) {
      expect(previewHeartbeatExpiry(hb, late, current({ lifecycle }))).toBeNull();
    }
    hb.failed = true;
    expect(previewHeartbeatExpiry(hb, late, current())).toBeNull();
  });

  it("leaves a stall to a pending fixed-page wait on the same document, and only to that one", () => {
    const hb = heartbeat();
    recordPreviewPong(hb, { heartbeatId: ping(hb, 1_000), reloading: true }, KEY, 1_000);
    const late = 1_000 + PREVIEW_RELOAD_COMMIT_TIMEOUT_MS;
    expect(
      previewHeartbeatExpiry(
        hb,
        late,
        current({ routeChangeWait: { key: KEY, readySequence: 2 } }),
      ),
    ).toBeNull();
    // A wait left over from another document does not hold it back.
    for (const routeChangeWait of [
      { key: KEY, readySequence: 1 },
      { key: "preview-key-0", readySequence: 2 },
    ]) {
      expect(
        previewHeartbeatExpiry(hb, late, current({ routeChangeWait })),
      ).toEqual({ reason: "reload-stalled", at: 1_000 });
    }
    // Liveness is not the route wait's to decide (dated from the mark).
    ping(hb, 2_000);
    expect(
      previewHeartbeatExpiry(
        hb,
        1_000 + PREVIEW_HEARTBEAT_TIMEOUT_MS,
        current({ routeChangeWait: { key: KEY, readySequence: 2 } }),
      ),
    ).toEqual({ reason: "unresponsive", at: 1_000 });
  });
});
