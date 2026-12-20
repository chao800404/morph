export const PREVIEW_IDLE_BACKGROUND_MS = 5 * 60_000;
export const PREVIEW_IDLE_FOREGROUND_MS = 15 * 60_000;
export const PREVIEW_IDLE_ACTIVITY_THROTTLE_MS = 10_000;

export type PreviewIdlePauseReason = "background-idle" | "foreground-idle";

export type PreviewIdleState = Readonly<{
  lastActivityAt: number;
  visible: boolean;
  hiddenSince: number | null;
  paused: boolean;
  pauseReason: PreviewIdlePauseReason | null;
}>;

export type PreviewIdleEvaluation = Readonly<{
  state: PreviewIdleState;
  pause: Readonly<{ reason: PreviewIdlePauseReason; at: number }> | null;
}>;

export function createPreviewIdleState(
  now: number,
  visible: boolean,
): PreviewIdleState {
  return {
    lastActivityAt: now,
    visible,
    hiddenSince: visible ? null : now,
    paused: false,
    pauseReason: null,
  };
}

export function recordPreviewUserActivity(
  state: PreviewIdleState,
  now: number,
): PreviewIdleState {
  if (state.paused) return state;
  if (now <= state.lastActivityAt) return state;
  return {
    ...state,
    lastActivityAt: now,
  };
}

export function setPreviewVisibility(
  state: PreviewIdleState,
  visible: boolean,
  now: number,
  options?: Readonly<{
    backgroundMs?: number;
    foregroundMs?: number;
    busy?: boolean;
  }>,
): PreviewIdleEvaluation {
  if (!visible) {
    const next: PreviewIdleState = state.visible
      ? {
          ...state,
          visible: false,
          hiddenSince: state.hiddenSince ?? now,
        }
      : state;
    return evaluatePreviewIdle(next, now, options);
  }
  const returnedState: PreviewIdleState = {
    ...state,
    visible: true,
  };
  const checked = evaluatePreviewIdle(returnedState, now, options);
  if (checked.pause) {
    return {
      state: { ...checked.state, visible: true, hiddenSince: null },
      pause: checked.pause,
    };
  }
  return {
    state: { ...checked.state, visible: true, hiddenSince: null },
    pause: null,
  };
}

export function evaluatePreviewIdle(
  state: PreviewIdleState,
  now: number,
  options?: Readonly<{
    backgroundMs?: number;
    foregroundMs?: number;
    busy?: boolean;
  }>,
): PreviewIdleEvaluation {
  if (state.paused) return { state, pause: null };
  const backgroundMs = options?.backgroundMs ?? PREVIEW_IDLE_BACKGROUND_MS;
  const foregroundMs = options?.foregroundMs ?? PREVIEW_IDLE_FOREGROUND_MS;
  if (
    !options?.busy &&
    state.hiddenSince !== null &&
    now - state.hiddenSince >= backgroundMs
  ) {
    return {
      state: {
        ...state,
        paused: true,
        pauseReason: "background-idle",
      },
      pause: { reason: "background-idle", at: now },
    };
  }
  if (
    state.visible &&
    !options?.busy &&
    now - state.lastActivityAt >= foregroundMs
  ) {
    return {
      state: {
        ...state,
        paused: true,
        pauseReason: "foreground-idle",
      },
      pause: { reason: "foreground-idle", at: now },
    };
  }
  return { state, pause: null };
}

export function resumePreviewIdle(
  _state: PreviewIdleState,
  now: number,
  visible: boolean,
): PreviewIdleState {
  return createPreviewIdleState(now, visible);
}
