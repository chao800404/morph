/**
 * The whole time of one Theme build.
 *
 * A build runs in a Queue consumer (src/server/theme-build-queue.ts), and
 * Cloudflare ends a consumer's invocation after 15 minutes of wall clock:
 * "Consumer duration (wall clock time): 15 minutes"
 * (https://developers.cloudflare.com/queues/platform/limits/, read
 * 2026-12-17; the page gives no way to raise it, unlike CPU time). A build
 * cut there is not marked failed by anyone: its row stays as it was and the
 * redelivered message finds a build that is no longer queued and leaves it.
 *
 * So the build ends itself first. The runner is given one deadline; every
 * step in the container gets the lesser of its own timeout and what is left,
 * and a build that runs out is refused under `THEME_BUILD_DEADLINE_EXCEEDED`
 * with its container destroyed. The steps keep their own timeouts
 * (sandbox-build-timeouts.test.ts): those are hang detectors for one
 * command, this is the bound of the whole.
 */
export const QUEUE_CONSUMER_WALL_CLOCK_LIMIT_MS = 15 * 60_000;

/**
 * What the runner may spend, from its start to its result. The three minutes
 * under the platform's limit are for what the consumer does around it: the
 * source and content it reads before, and after it the artifact it stores
 * (read from the container file by file) and the row it marks.
 */
export const THEME_BUILD_DEADLINE_MS = 12 * 60_000;

export const THEME_BUILD_DEADLINE_EXCEEDED = "THEME_BUILD_DEADLINE_EXCEEDED";

/** A step was asked for after the build's deadline, or ran out of it. */
export class ThemeBuildDeadlineError extends Error {
  readonly code = THEME_BUILD_DEADLINE_EXCEEDED;
  constructor() {
    super(`${THEME_BUILD_DEADLINE_EXCEEDED}: the build's deadline has passed`);
    this.name = "ThemeBuildDeadlineError";
  }
}

export type ThemeBuildDeadline = Readonly<{
  /** Whether the deadline has passed. */
  exceeded(): boolean;
  /**
   * The time a step may take: its own timeout, or what is left of the
   * build, whichever is less. Throws `ThemeBuildDeadlineError` when nothing
   * is left, so no step starts after the deadline.
   */
  bound(timeoutMs: number): number;
}>;

/** A deadline at `at` (epoch milliseconds), read from `now`. */
export function themeBuildDeadline(
  at: number,
  now: () => number = Date.now,
): ThemeBuildDeadline {
  return {
    exceeded: () => now() >= at,
    bound(timeoutMs) {
      const left = at - now();
      if (left <= 0) throw new ThemeBuildDeadlineError();
      return Math.min(timeoutMs, left);
    },
  };
}

/** What the author reads when a build ran out of its whole time. */
export function themeBuildDeadlineMessage(deadlineMs: number): string {
  const minutes = Math.round(deadlineMs / 60_000);
  return `${THEME_BUILD_DEADLINE_EXCEEDED}: 這次建置超過了 ${minutes} 分鐘的總時限，已經停止，沒有產生可發布的結果。請重新建置：套件已經安裝並封存時，下一次建置會直接還原，通常會快很多。如果每次都超時，請減少安裝的套件或縮短建置步驟。`;
}
