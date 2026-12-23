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
  return `${THEME_BUILD_DEADLINE_EXCEEDED}: This build passed its ${minutes}-minute limit and was stopped, so there is nothing to publish. Build again: once packages are installed and archived, the next build restores them and is usually much faster. If it times out every time, install fewer packages or shorten the build steps.`;
}

/**
 * How long after it started a build still "building" is taken for abandoned:
 * its consumer was cut (or died) and nothing will mark it. Past the
 * platform's limit on a consumer, so no consumer can still be running it,
 * with room for the clocks of the row and of the sweep to differ. The
 * Worker's cron fails such a build (`failAbandonedBuilds`,
 * service/theme-build.service.ts).
 */
export const THEME_BUILD_ABANDONED_AFTER_MS = 20 * 60_000;

export const THEME_BUILD_ABANDONED = "THEME_BUILD_ABANDONED";

/** What the author reads on a build that was failed as abandoned. */
export function themeBuildAbandonedMessage(): string {
  const minutes = Math.round(THEME_BUILD_ABANDONED_AFTER_MS / 60_000);
  return `${THEME_BUILD_ABANDONED}: This build had no result ${minutes} minutes after it started: the platform stopped the process running it, so it is marked as failed. The Theme itself may be fine. Build again: once packages are installed and archived, the next build restores them and is usually much faster.`;
}
