import type { LivePreviewLifecyclePhase } from "./live-preview-lifecycle";

/**
 * The heartbeat a ready Live Preview frame is kept on, and when it has
 * expired.
 *
 * Two things end it. A page that stops answering pings is not live
 * (`unresponsive`). A page that answers but says it is reloading — its bridge
 * saw a hot import fail, and the page's first script began a reload — is up
 * but stale: it confirms no revision again, and if that reload never commits
 * (a navigation held or answered with nothing) the old document would stay
 * up indefinitely. Its reload is given the same time as a route change's
 * (`reload-stalled`). Both end through the lifecycle's one bounded recovery.
 *
 * The heartbeat belongs to one ready round of one frame. Once a new document
 * is confirmed, or the frame is replaced, it says nothing more.
 *
 * Both are judged only over time the editor was running. A browser stops the
 * timers of a background tab, and a computer that sleeps stops them all: the
 * first check afterwards would find an old answer to a ping that nothing had
 * let the page answer. Such a gap starts the wait again.
 */

/** How long a ready frame may go without answering a ping. */
export const PREVIEW_HEARTBEAT_TIMEOUT_MS = 15_000;
export const PREVIEW_HEARTBEAT_INTERVAL_MS = 5_000;
/**
 * How long a document that said it is reloading has to be replaced by the
 * one it reloads into. The same as a source sync's and a route change's wait.
 */
export const PREVIEW_RELOAD_COMMIT_TIMEOUT_MS = 15_000;

export type PreviewHeartbeat = {
  key: string;
  /** The ready round it was started for. */
  readySequence: number;
  nextId: number;
  lastSentAt: number;
  lastPongAt: number;
  navigationUntil: number | null;
  /** When the document first answered that it is reloading, until it answers plainly. */
  reloadingSince: number | null;
  lastCheckedAt: number;
  /** The first check after the editor's own timers had stopped; no wait began before it. */
  resumedAt: number;
  failed: boolean;
};

export function createPreviewHeartbeat(input: {
  key: string;
  readySequence: number;
  now: number;
}): PreviewHeartbeat {
  return {
    key: input.key,
    readySequence: input.readySequence,
    nextId: 0,
    lastSentAt: 0,
    lastPongAt: input.now,
    navigationUntil: null,
    reloadingSince: null,
    lastCheckedAt: input.now,
    resumedAt: input.now,
    failed: false,
  };
}

/**
 * Notes that the heartbeat is being checked, before each check. The checks
 * run every second, so a longer gap than a ping's interval means the editor
 * was not running.
 */
export function recordPreviewHeartbeatCheck(
  heartbeat: PreviewHeartbeat,
  now: number,
): void {
  if (now - heartbeat.lastCheckedAt > PREVIEW_HEARTBEAT_INTERVAL_MS) {
    heartbeat.resumedAt = now;
  }
  heartbeat.lastCheckedAt = now;
}

/**
 * A navigation can commit just before the old document's heartbeat expires.
 * Allow one ping interval for the new bridge to boot. Load proves neither
 * identity nor liveness. Even a redirect loop gets at most one extra interval
 * from the original deadline, and cannot revive a failed heartbeat.
 */
export function recordPreviewNavigation(
  heartbeat: PreviewHeartbeat | null,
  key: string,
  now: number,
): void {
  if (!heartbeat || heartbeat.failed || heartbeat.key !== key || heartbeat.reloadingSince !== null) return;
  const deadline = heartbeat.lastPongAt + PREVIEW_HEARTBEAT_TIMEOUT_MS;
  if (now >= deadline) return;
  heartbeat.navigationUntil = now + PREVIEW_HEARTBEAT_INTERVAL_MS;
}

/**
 * Takes a pong for the heartbeat, when it answers a ping this heartbeat sent
 * to the frame now on screen. Returns whether it was taken.
 */
export function recordPreviewPong(
  heartbeat: PreviewHeartbeat | null,
  pong: Readonly<{ heartbeatId: number; reloading?: true }>,
  frameKey: string | null,
  now: number,
): boolean {
  if (
    !heartbeat ||
    heartbeat.key !== frameKey ||
    pong.heartbeatId > heartbeat.nextId
  ) {
    return false;
  }
  heartbeat.navigationUntil = null;
  heartbeat.lastPongAt = now;
  heartbeat.failed = false;
  heartbeat.reloadingSince =
    pong.reloading === true ? (heartbeat.reloadingSince ?? now) : null;
  return true;
}

export type PreviewHeartbeatExpiry =
  | Readonly<{
      reason: "unresponsive";
      /** Now, or the first marked pong when the document had sent one. */
      at: number;
    }>
  | Readonly<{
      reason: "reload-stalled";
      /**
       * The first marked pong. The frame stopped being healthy then, so the
       * time its reload was given does not count toward the healthy period
       * that would refill the recovery budget.
       */
      at: number;
    }>;

export function previewHeartbeatExpiry(
  heartbeat: PreviewHeartbeat,
  now: number,
  current: Readonly<{
    lifecycle: Readonly<{
      phase: LivePreviewLifecyclePhase;
      key: string | null;
      readySequence: number;
    }>;
    /**
     * A route change still waiting on this frame's reload, if one is. It has
     * a timer of its own for the same reload, and it decides that case.
     */
    routeChangeWait: Readonly<{
      key: string | null;
      readySequence: number;
    }> | null;
    /** The key of the frame on screen. */
    frameKey: string | null;
  }>,
): PreviewHeartbeatExpiry | null {
  const { lifecycle, routeChangeWait } = current;
  if (
    heartbeat.failed ||
    current.frameKey !== heartbeat.key ||
    lifecycle.phase !== "ready" ||
    lifecycle.key !== heartbeat.key ||
    lifecycle.readySequence !== heartbeat.readySequence
  ) {
    return null;
  }
  if (
    heartbeat.lastSentAt > heartbeat.lastPongAt &&
    now - Math.max(heartbeat.lastPongAt, heartbeat.resumedAt) >=
      PREVIEW_HEARTBEAT_TIMEOUT_MS &&
    (heartbeat.navigationUntil === null || now >= heartbeat.navigationUntil)
  ) {
    // Liveness names the failure. A document that had already said it is
    // reloading stopped being healthy at that mark, though, and the budget
    // is judged from there, as for a stall.
    return { reason: "unresponsive", at: heartbeat.reloadingSince ?? now };
  }
  if (
    heartbeat.reloadingSince === null ||
    now - Math.max(heartbeat.reloadingSince, heartbeat.resumedAt) <
      PREVIEW_RELOAD_COMMIT_TIMEOUT_MS
  ) {
    return null;
  }
  if (
    routeChangeWait !== null &&
    routeChangeWait.key === heartbeat.key &&
    routeChangeWait.readySequence === heartbeat.readySequence
  ) {
    return null;
  }
  return { reason: "reload-stalled", at: heartbeat.reloadingSince };
}
