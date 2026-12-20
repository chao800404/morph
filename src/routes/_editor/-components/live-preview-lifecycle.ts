import {
  samePreviewCompileFailure,
  type PreviewCompileFailure,
} from "@/lib/storefront/editor/preview-compile-failure";

export type LivePreviewLifecyclePhase =
  | "starting-server"
  | "loading-frame"
  | "syncing-source"
  | "ready"
  | "reconnecting"
  | "failed"
  /**
   * The runtime is serving, but the Theme does not compile: the frame's page
   * could not load its own modules. Not a failure of the preview, so nothing
   * here reconnects or times out — reconnecting would compile the same source
   * and fail the same way.
   *
   * Held for the frame that reported it. The preview bridge is a module graph
   * of its own and can come up beside a Theme that did not, so its signals
   * from that frame say nothing about the Theme and are ignored. What ends
   * the phase is a new frame: the editor loads one once newer source has been
   * written into the preview, or when the author refreshes.
   */
  | "theme-error"
  | "paused";

export type LivePreviewLifecycleState = Readonly<{
  phase: LivePreviewLifecyclePhase;
  key: string | null;
  readySequence: number;
  automaticRecoveryAttempts: number;
  recoveryId: number;
  message: string | null;
  /** Which Theme files would not compile, while the phase is `theme-error`. */
  compileFailure: PreviewCompileFailure | null;
  /** When the current uninterrupted healthy period began, if there is one. */
  readySince: number | null;
  /** Counts route changes, so each one's start is asked for once. */
  routeChangeId: number;
  /**
   * A page was added or deleted and the start that lays it out under the
   * running server has not answered yet. The frame stays on screen for it.
   */
  routeChangePending: boolean;
}>;

/**
 * How long a preview must have been healthy for its next failure to count as
 * a new episode rather than a continuing one.
 *
 * The container sleeps after ten minutes idle, so an author who steps away
 * comes back to a preview that has to be reconnected — routine, not a fault,
 * and not something to spend a one-per-session budget on. A preview that dies
 * seconds after coming up is the opposite: reconnecting it again would be a
 * loop, and each turn of that loop wakes a container.
 *
 * A minute sits between the two by orders of magnitude, which is the only
 * property this threshold needs.
 */
export const LIVE_PREVIEW_HEALTHY_EPISODE_MS = 60_000;

export type LivePreviewLifecycleEvent =
  | Readonly<{ type: "reset" }>
  | Readonly<{ type: "server-ready"; key: string }>
  | Readonly<{ type: "server-failed"; message: string }>
  | Readonly<{ type: "frame-signal"; key: string }>
  | Readonly<{ type: "frame-ready"; key: string }>
  | Readonly<{ type: "source-confirmed"; key: string; at: number }>
  | Readonly<{ type: "source-failed"; key: string; message: string }>
  | Readonly<{
      type: "automatic-recovery";
      key: string;
      message: string;
      at: number;
    }>
  /**
   * The frame's document cannot come up: a module it needed was refused by
   * an interruption of the preview runtime. Same bounded recovery as any
   * other failure, but only for a frame still on its way or showing — a
   * preview that already failed or is reconnecting has nothing to reload.
   */
  | Readonly<{
      type: "frame-interrupted";
      key: string;
      message: string;
      at: number;
    }>
  /**
   * The frame's document cannot come up because Vite would not compile one of
   * the Theme's files. Accepted for the current frame whatever it has said
   * before: its bridge can report ready beside a Theme that failed, and Vite
   * reloads a page in place when an update breaks it.
   */
  | Readonly<{
      type: "frame-compile-failed";
      key: string;
      failure: PreviewCompileFailure;
    }>
  | Readonly<{ type: "recovery-request-finished"; recoveryId: number }>
  | Readonly<{ type: "manual-recovery" }>
  | Readonly<{
      type: "pause";
      reason: "background-idle" | "foreground-idle";
    }>
  | Readonly<{ type: "resume" }>
  /**
   * A page was added to or deleted from the Theme while its preview is
   * serving, and the preview can take that without a new server
   * (`previewKeepsFrameAcrossRouteChange`). The frame is kept, with its key
   * and its ready round: the start lays the route files out under the
   * running dev server, the page takes the framework's own reload once it
   * is told the files were written, and the reloaded document announces
   * itself to the editor as any new document does. With no frame to keep,
   * it is a reconnect as before.
   */
  | Readonly<{ type: "route-change" }>
  /**
   * That start answered. `reused` when it kept the dev server; when it had
   * to replace it (or failed), the frame is reconnected as before.
   */
  | Readonly<{ type: "route-change-finished"; id: number; reused: boolean }>;

export const initialLivePreviewLifecycleState: LivePreviewLifecycleState = {
  phase: "starting-server",
  key: null,
  readySequence: 0,
  automaticRecoveryAttempts: 0,
  recoveryId: 0,
  message: null,
  compileFailure: null,
  readySince: null,
  routeChangeId: 0,
  routeChangePending: false,
};

/**
 * Whether the preview a start answered for takes a page add or delete under
 * its running server: the full Start preview in a container, whose start
 * lays the route files out and keeps its dev server. Every other preview
 * (client-only, another framework's, the local transport) restarts its
 * server for a new route, so its frame is reconnected.
 */
export function previewKeepsFrameAcrossRouteChange(
  answer:
    | Readonly<{ kind?: unknown; previewRuntime?: unknown }>
    | null
    | undefined,
): boolean {
  return (
    answer?.kind === "cloudflare-sandbox" && answer.previewRuntime === "start"
  );
}

/**
 * Whether a route change now would keep the frame: there is one, and its
 * page has announced itself. The `route-change` event answers the same way.
 *
 * A frame still loading is not kept. Its page notes where the dev server's
 * broadcasts stand only when its bridge starts; a route change begun before
 * that can have its reload broadcast first, and the page, loaded from the
 * route tree as it was, would then never be handed it. That frame is
 * reconnected, as a page add or delete always was.
 */
export function routeChangeKeepsFrame(
  state: LivePreviewLifecycleState,
): boolean {
  return (
    state.key !== null &&
    (state.phase === "syncing-source" || state.phase === "ready")
  );
}

/**
 * What becomes of the page a route change still owed to open (an added
 * page) once a recovery has taken that route change over, so its answer is
 * no longer waited for: opened when a document is up to show it, dropped
 * when the preview has failed and none is coming (it would otherwise be
 * opened by whatever document came up much later), and waited for until
 * then.
 */
export function interruptedRouteChangeGoTo(
  state: LivePreviewLifecycleState,
): "wait" | "open" | "drop" {
  if (
    state.phase === "failed" ||
    state.phase === "theme-error" ||
    state.phase === "paused"
  )
    return "drop";
  return state.key !== null &&
    state.readySequence > 0 &&
    (state.phase === "syncing-source" || state.phase === "ready")
    ? "open"
    : "wait";
}

/**
 * What a route change's wait for the kept frame's reload does when its time
 * runs out, judged when the timer fires rather than from the last render:
 *
 * - `settle`: a new document's ready was dispatched for the frame, or the
 *   frame is no longer the one waited on (replaced, or a recovery is under
 *   way). Nothing is owed any more.
 * - `give-up`: the automatic recovery failed this frame in this ready round,
 *   whatever was reported after (a late compile diagnostic, say). Reconnecting
 *   here would reset that recovery's budget and undo its decision.
 * - `reconnect`: still the frame and round waited on, and no new document
 *   came up. As before, including for a failure of another cause or a
 *   compile error on that frame.
 *
 * `lifecycle` is the state as dispatched so far, `frameKey` the key of the
 * frame mounted on screen, and `automaticFailure` the frame and round the
 * automatic recovery last failed (`trackAutomaticFailure`). The same answer
 * applies when the frame replies that it could not take the change.
 */
export function routeChangeReloadTimeout(input: {
  wait: Readonly<{ key: string | null; readySequence: number }>;
  lifecycle: LivePreviewLifecycleState;
  frameKey: string | null;
  automaticFailure: LivePreviewAutomaticFailure | null;
}): "settle" | "give-up" | "reconnect" {
  const { wait, lifecycle, automaticFailure } = input;
  if (
    lifecycle.key !== wait.key ||
    input.frameKey !== wait.key ||
    lifecycle.readySequence !== wait.readySequence
  ) {
    return "settle";
  }
  if (
    automaticFailure !== null &&
    automaticFailure.key === wait.key &&
    automaticFailure.readySequence === wait.readySequence
  ) {
    return "give-up";
  }
  return "reconnect";
}

/** A frame, and its ready round, that the automatic recovery failed. */
export type LivePreviewAutomaticFailure = Readonly<{
  key: string;
  readySequence: number;
}>;

/**
 * Which frame and round the automatic recovery has failed, carried from one
 * event to the next: set when an automatic recovery (or an interruption,
 * which takes the same recovery) is what moved the preview into `failed`,
 * kept while the frame and its round stay the same whatever else is
 * reported, and dropped once either moves on. Such an event arriving once
 * the preview has already failed of another cause spent no attempt, so it
 * records nothing.
 */
export function trackAutomaticFailure(
  previous: LivePreviewAutomaticFailure | null,
  event: LivePreviewLifecycleEvent,
  before: LivePreviewLifecycleState,
  state: LivePreviewLifecycleState,
): LivePreviewAutomaticFailure | null {
  if (
    (event.type === "automatic-recovery" ||
      event.type === "frame-interrupted") &&
    before.phase !== "failed" &&
    state.phase === "failed" &&
    state.key !== null
  ) {
    return { key: state.key, readySequence: state.readySequence };
  }
  return previous !== null &&
    previous.key === state.key &&
    previous.readySequence === state.readySequence
    ? previous
    : null;
}

/**
 * Where the frame is sent before a deleted page's files leave the preview:
 * the home page when the frame is showing the page being deleted, so the
 * framework's reload does not land on an address that no longer exists.
 * Null when the frame can stay where it is.
 */
export function routeChangeFrameDestination(input: {
  framedRoutePath: string | null | undefined;
  deletedRoutePath: string;
}): "/" | null {
  const framed = input.framedRoutePath || "/";
  return framed === input.deletedRoutePath && framed !== "/" ? "/" : null;
}

/**
 * One owner for the Live Preview lifecycle.
 *
 * Events carrying a key are ignored when they belong to an iframe that has
 * already been replaced. This is the same stale-answer rule used by source
 * revision acknowledgements, applied to readiness and failures as well.
 */
export function reduceLivePreviewLifecycle(
  state: LivePreviewLifecycleState,
  event: LivePreviewLifecycleEvent,
): LivePreviewLifecycleState {
  const next = reduce(state, event);
  // The failed files describe the phase that names them, and no other.
  return next.phase !== "theme-error" && next.compileFailure !== null
    ? { ...next, compileFailure: null }
    : next;
}

function reduce(
  state: LivePreviewLifecycleState,
  event: LivePreviewLifecycleEvent,
): LivePreviewLifecycleState {
  switch (event.type) {
    case "reset":
      return {
        ...initialLivePreviewLifecycleState,
        recoveryId: state.recoveryId,
        routeChangeId: state.routeChangeId,
      };
    case "pause":
      if (state.phase === "paused") return state;
      return {
        ...state,
        phase: "paused",
        key: null,
        readySequence: 0,
        readySince: null,
        message: null,
        compileFailure: null,
        routeChangePending: false,
      };
    case "server-ready":
      if (state.phase === "paused") return state;
      // A reconnect in progress is ended only by its own request finishing
      // (or a reset). The shell's server-state effect dispatches this after
      // every commit, from the phase that commit rendered; when a restart was
      // dispatched in between, that answer belongs to the frame the restart
      // replaces. Taking it here would leave "reconnecting" before any render
      // committed it, so the recovery request would never be sent.
      if (state.phase === "reconnecting") return state;
      // A preview that already failed stays failed until something actually
      // changes for it. The server query keeps holding its last successful
      // answer, so this event arrives again on every render; treating it as
      // news would restart the very frame that just gave up, clear the
      // message explaining why, and take the retry away from the author
      // before they could reach it.
      if (
        state.key === event.key &&
        (state.phase === "loading-frame" ||
          state.phase === "syncing-source" ||
          state.phase === "ready" ||
          state.phase === "failed" ||
          state.phase === "theme-error")
      ) {
        return state;
      }
      return {
        ...state,
        phase: "loading-frame",
        key: event.key,
        readySequence: 0,
        message: null,
      };
    case "server-failed":
      // The same stale answer as above: the reconnect's own request decides.
      if (state.phase === "reconnecting" || state.phase === "paused")
        return state;
      if (
        state.phase === "failed" &&
        state.key === null &&
        state.message === event.message
      ) {
        return state;
      }
      return {
        ...state,
        phase: "failed",
        key: null,
        message: event.message,
        readySince: null,
      };
    case "frame-signal":
      if (state.key !== event.key || state.phase !== "loading-frame") {
        return state;
      }
      return {
        ...state,
        phase: "syncing-source",
        readySequence: 1,
        message: null,
        readySince: null,
      };
    case "frame-ready":
      if (state.key !== event.key || state.phase === "theme-error") {
        return state;
      }
      return {
        ...state,
        phase: "syncing-source",
        readySequence: state.readySequence + 1,
        message: null,
        readySince: null,
      };
    case "source-confirmed":
      if (state.key !== event.key || state.phase === "theme-error") {
        return state;
      }
      return {
        ...state,
        phase: "ready",
        message: null,
        // Every acknowledged source revision confirms again, so the period is
        // dated from becoming healthy, not from the latest proof of it.
        readySince: state.phase === "ready" ? state.readySince : event.at,
      };
    case "source-failed":
      // A Theme that does not compile cannot take an update either; the
      // compile error is the more specific of the two answers.
      if (state.key !== event.key || state.phase === "theme-error") {
        return state;
      }
      if (state.phase === "failed" && state.message === event.message) {
        return state;
      }
      return {
        ...state,
        phase: "failed",
        message: event.message,
        readySince: null,
      };
    case "automatic-recovery": {
      if (state.key !== event.key) return state;
      // Judged now rather than on the way in, because how long the preview
      // stayed healthy is only known once it stops being healthy.
      const wasHealthyLongEnough =
        state.readySince !== null &&
        event.at - state.readySince >= LIVE_PREVIEW_HEALTHY_EPISODE_MS;
      if (state.automaticRecoveryAttempts >= 1 && !wasHealthyLongEnough) {
        return {
          ...state,
          phase: "failed",
          message: event.message,
          readySince: null,
        };
      }
      return {
        ...state,
        phase: "reconnecting",
        key: null,
        readySequence: 0,
        readySince: null,
        automaticRecoveryAttempts: wasHealthyLongEnough
          ? 1
          : state.automaticRecoveryAttempts + 1,
        recoveryId: state.recoveryId + 1,
        message: event.message,
        routeChangePending: false,
      };
    }
    case "frame-interrupted":
      if (
        state.phase !== "loading-frame" &&
        state.phase !== "syncing-source" &&
        state.phase !== "ready" &&
        // A page that reloaded itself after a compile error loads its
        // modules again, and an interruption can break that load as well.
        state.phase !== "theme-error"
      ) {
        return state;
      }
      return reduceLivePreviewLifecycle(state, {
        type: "automatic-recovery",
        key: event.key,
        message: event.message,
        at: event.at,
      });
    case "frame-compile-failed":
      if (
        state.key !== event.key ||
        state.phase === "starting-server" ||
        state.phase === "reconnecting"
      ) {
        return state;
      }
      if (
        state.phase === "theme-error" &&
        state.compileFailure &&
        samePreviewCompileFailure(state.compileFailure, event.failure)
      ) {
        return state;
      }
      return {
        ...state,
        phase: "theme-error",
        message: null,
        compileFailure: event.failure,
        readySince: null,
      };
    case "recovery-request-finished":
      if (
        state.phase !== "reconnecting" ||
        state.recoveryId !== event.recoveryId
      ) {
        return state;
      }
      return {
        ...state,
        phase: "starting-server",
        message: null,
      };
    case "resume":
    case "manual-recovery":
      // Async editor operations can request recovery after this tab paused.
      // Only the explicit resume action may leave the paused state.
      if ((state.phase === "paused") !== (event.type === "resume")) return state;
      return {
        ...state,
        phase: "reconnecting",
        key: null,
        readySequence: 0,
        readySince: null,
        automaticRecoveryAttempts: 0,
        recoveryId: state.recoveryId + 1,
        message: null,
        routeChangePending: false,
      };
    case "route-change":
      if (state.phase === "paused") return state;
      if (!routeChangeKeepsFrame(state)) {
        return reduce(state, { type: "manual-recovery" });
      }
      return {
        ...state,
        routeChangeId: state.routeChangeId + 1,
        routeChangePending: true,
      };
    case "route-change-finished":
      if (!state.routeChangePending || state.routeChangeId !== event.id) {
        return state;
      }
      return event.reused
        ? { ...state, routeChangePending: false }
        : reduce(state, { type: "manual-recovery" });
  }
}

export function livePreviewLifecycleLabel(
  phase: LivePreviewLifecyclePhase,
): string | null {
  switch (phase) {
    case "starting-server":
      return "Starting Live Preview…";
    case "loading-frame":
      return "Loading React preview…";
    case "syncing-source":
      return "Syncing Theme source…";
    case "reconnecting":
      return "Reconnecting Live Preview…";
    case "ready":
    case "failed":
    case "theme-error":
    case "paused":
      return null;
  }
}
