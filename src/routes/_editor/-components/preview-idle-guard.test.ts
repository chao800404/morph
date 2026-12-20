import { describe, expect, it } from "vitest";
import {
  createPreviewIdleState,
  evaluatePreviewIdle,
  PREVIEW_IDLE_ACTIVITY_THROTTLE_MS,
  PREVIEW_IDLE_BACKGROUND_MS,
  PREVIEW_IDLE_FOREGROUND_MS,
  recordPreviewUserActivity,
  resumePreviewIdle,
  setPreviewVisibility,
} from "./preview-idle-guard";

describe("preview-idle-guard", () => {
  it("exports tunable initial thresholds (5m background, 15m foreground)", () => {
    expect(PREVIEW_IDLE_BACKGROUND_MS).toBe(5 * 60_000);
    expect(PREVIEW_IDLE_FOREGROUND_MS).toBe(15 * 60_000);
    expect(PREVIEW_IDLE_ACTIVITY_THROTTLE_MS).toBe(10_000);
  });

  it("pauses after 15 minutes of foreground inactivity and resets on activity", () => {
    let state = createPreviewIdleState(1_000, true);
    expect(evaluatePreviewIdle(state, 1_000 + PREVIEW_IDLE_FOREGROUND_MS - 1)).toEqual({
      state,
      pause: null,
    });

    // Trusted human activity resets the foreground clock.
    state = recordPreviewUserActivity(state, 1_000 + 10 * 60_000);
    expect(
      evaluatePreviewIdle(state, 1_000 + PREVIEW_IDLE_FOREGROUND_MS),
    ).toEqual({ state, pause: null });

    const due = 1_000 + 10 * 60_000 + PREVIEW_IDLE_FOREGROUND_MS;
    const result = evaluatePreviewIdle(state, due);
    expect(result.pause).toEqual({ reason: "foreground-idle", at: due });
    expect(result.state.paused).toBe(true);
    expect(result.state.pauseReason).toBe("foreground-idle");
  });

  it("defers foreground idle pause while busy (IME, drag, or active inline edit)", () => {
    const state = createPreviewIdleState(0, true);
    const deferred = evaluatePreviewIdle(state, PREVIEW_IDLE_FOREGROUND_MS + 60_000, {
      busy: true,
    });
    expect(deferred.pause).toBeNull();
    expect(deferred.state.paused).toBe(false);
    // Once no longer busy, if still past the deadline without new activity, pause triggers.
    const after = evaluatePreviewIdle(
      deferred.state,
      PREVIEW_IDLE_FOREGROUND_MS + 60_001,
      { busy: false },
    );
    expect(after.pause?.reason).toBe("foreground-idle");
  });

  it("does not pause on a short background switch (<5m) and clears hiddenSince on return", () => {
    let state = createPreviewIdleState(0, true);
    const hidden = setPreviewVisibility(state, false, 10_000);
    expect(hidden.pause).toBeNull();
    state = hidden.state;
    expect(state.hiddenSince).toBe(10_000);

    // Return after 4m59s — must NOT pause.
    const returned = setPreviewVisibility(
      state,
      true,
      10_000 + PREVIEW_IDLE_BACKGROUND_MS - 1,
    );
    expect(returned.pause).toBeNull();
    expect(returned.state.paused).toBe(false);
    expect(returned.state.hiddenSince).toBeNull();
    expect(returned.state.visible).toBe(true);
  });

  it("pauses immediately on wall-clock delta when returning after >=5m even if background timers were throttled", () => {
    let state = createPreviewIdleState(0, true);
    const hidden = setPreviewVisibility(state, false, 5_000);
    state = hidden.state;

    // No timer fired while hidden; user returns 12 minutes later.
    const returnedAt = 5_000 + 12 * 60_000;
    const returned = setPreviewVisibility(state, true, returnedAt);
    expect(returned.pause).toEqual({
      reason: "background-idle",
      at: returnedAt,
    });
    expect(returned.state.paused).toBe(true);
    expect(returned.state.pauseReason).toBe("background-idle");
    expect(returned.state.visible).toBe(true);
  });

  it("does not pause immediately when hidden if already paused, and never auto-resumes on stray activity", () => {
    let state = createPreviewIdleState(0, true);
    const paused = evaluatePreviewIdle(state, PREVIEW_IDLE_FOREGROUND_MS);
    expect(paused.pause?.reason).toBe("foreground-idle");
    state = paused.state;

    // Activity while paused does not clear paused state.
    const afterActivity = recordPreviewUserActivity(
      state,
      PREVIEW_IDLE_FOREGROUND_MS + 1_000,
    );
    expect(afterActivity.paused).toBe(true);

    // Re-evaluating while paused produces no duplicate pause signal.
    expect(
      evaluatePreviewIdle(afterActivity, PREVIEW_IDLE_FOREGROUND_MS + 60_000)
        .pause,
    ).toBeNull();

    // Explicit resume resets paused state and restarts the idle clock.
    const resumed = resumePreviewIdle(
      afterActivity,
      PREVIEW_IDLE_FOREGROUND_MS + 120_000,
      true,
    );
    expect(resumed.paused).toBe(false);
    expect(resumed.pauseReason).toBeNull();
    expect(resumed.lastActivityAt).toBe(PREVIEW_IDLE_FOREGROUND_MS + 120_000);
    expect(resumed.hiddenSince).toBeNull();
  });

  it("pauses after 5m while still hidden even if foreground activity was recent", () => {
    let state = createPreviewIdleState(0, true);
    state = recordPreviewUserActivity(state, 100_000);
    state = setPreviewVisibility(state, false, 100_000).state;
    expect(evaluatePreviewIdle(state, 100_000 + PREVIEW_IDLE_BACKGROUND_MS - 1).pause).toBeNull();
    const res = evaluatePreviewIdle(state, 100_000 + PREVIEW_IDLE_BACKGROUND_MS);
    expect(res.pause).toEqual({
      reason: "background-idle",
      at: 100_000 + PREVIEW_IDLE_BACKGROUND_MS,
    });
  });

  it("does not move lastActivityAt backwards when clock jumps or duplicate activity fires", () => {
    const state = createPreviewIdleState(5_000, true);
    expect(recordPreviewUserActivity(state, 4_000).lastActivityAt).toBe(5_000);
  });
});
