import { describe, expect, it } from "vitest";
import { SANDBOX_BUILD_TIMEOUT_MS } from "./cloudflare-sandbox-vite-theme-build-runner";
import { SANDBOX_START_BUDGET_MS } from "./sandbox-build-start";
import {
  THEME_DEPENDENCY_ARCHIVE_TIMEOUT_MS,
  THEME_DEPENDENCY_INSTALL_TIMEOUT_MS,
  THEME_ROOT_SCRIPT_TIMEOUT_MS,
} from "./sandbox-toolchain";
import {
  QUEUE_CONSUMER_WALL_CLOCK_LIMIT_MS,
  THEME_BUILD_ABANDONED,
  THEME_BUILD_ABANDONED_AFTER_MS,
  THEME_BUILD_DEADLINE_EXCEEDED,
  THEME_BUILD_DEADLINE_MS,
  themeBuildAbandonedMessage,
  ThemeBuildDeadlineError,
  themeBuildDeadline,
  themeBuildDeadlineMessage,
} from "./theme-build-deadline";

/**
 * The kill thresholds of a build in its container. Each is a hang detector:
 * changing one is an edit made here on purpose.
 *
 * Measured on a real site (2026-12-17 trial, local Docker): `npm ci` about
 * 5 minutes, `astro build` about 75 seconds. The earlier 600 s and 120 s
 * left the install a factor of two and the build less than one.
 */
describe("the time a container build is given", () => {
  it("is 20 minutes for the install and 10 for the build", () => {
    expect(THEME_DEPENDENCY_INSTALL_TIMEOUT_MS).toBe(1_200_000);
    expect(SANDBOX_BUILD_TIMEOUT_MS).toBe(600_000);
  });

  it("gives the install, which downloads, no less than the build, and either more than storing an archive or starting a container", () => {
    expect(THEME_DEPENDENCY_INSTALL_TIMEOUT_MS).toBeGreaterThanOrEqual(
      SANDBOX_BUILD_TIMEOUT_MS,
    );
    expect(SANDBOX_BUILD_TIMEOUT_MS).toBeGreaterThanOrEqual(
      THEME_DEPENDENCY_ARCHIVE_TIMEOUT_MS,
    );
    expect(SANDBOX_BUILD_TIMEOUT_MS).toBeGreaterThanOrEqual(
      SANDBOX_START_BUDGET_MS,
    );
  });

  it("gives a Theme's own root script 5 minutes", () => {
    expect(THEME_ROOT_SCRIPT_TIMEOUT_MS).toBe(300_000);
  });
});

/**
 * A build runs in a Queue consumer (theme-build-queue.ts), and Cloudflare
 * ends a consumer's invocation after 15 minutes of wall clock
 * (https://developers.cloudflare.com/queues/platform/limits/). A build cut
 * there is never marked failed, so the build ends itself first: one deadline
 * for the whole run, each step given the lesser of its own time and what is
 * left.
 */
describe("the deadline of a whole build", () => {
  it("is below the platform's limit on a Queue consumer, with time left to store the result", () => {
    expect(QUEUE_CONSUMER_WALL_CLOCK_LIMIT_MS).toBe(15 * 60_000);
    expect(THEME_BUILD_DEADLINE_MS).toBe(12 * 60_000);
    expect(THEME_BUILD_DEADLINE_MS).toBeLessThanOrEqual(
      QUEUE_CONSUMER_WALL_CLOCK_LIMIT_MS - 3 * 60_000,
    );
  });

  it("gives a step its own time or what is left, whichever is less", () => {
    let now = 1_000;
    const deadline = themeBuildDeadline(1_000 + 100_000, () => now);
    expect(deadline.bound(60_000)).toBe(60_000);
    now += 70_000;
    expect(deadline.exceeded()).toBe(false);
    expect(deadline.bound(60_000)).toBe(30_000);
  });

  it("gives no step any time once it has passed", () => {
    let now = 0;
    const deadline = themeBuildDeadline(100, () => now);
    now = 100;
    expect(deadline.exceeded()).toBe(true);
    expect(() => deadline.bound(60_000)).toThrow(ThemeBuildDeadlineError);
  });

  // A build still "building" after this was cut with its consumer; the cron
  // fails it (theme-build.service.ts `failAbandonedBuilds`). Past the
  // platform's limit, so a consumer that is still running is never failed
  // under it.
  it("calls a build abandoned only after no consumer can still be running it", () => {
    expect(THEME_BUILD_ABANDONED_AFTER_MS).toBe(20 * 60_000);
    expect(THEME_BUILD_ABANDONED_AFTER_MS).toBeGreaterThan(
      QUEUE_CONSUMER_WALL_CLOCK_LIMIT_MS,
    );
    expect(THEME_BUILD_ABANDONED_AFTER_MS).toBeGreaterThan(THEME_BUILD_DEADLINE_MS);
    expect(THEME_BUILD_ABANDONED).toBe("THEME_BUILD_ABANDONED");
    expect(themeBuildAbandonedMessage()).toMatch(/^THEME_BUILD_ABANDONED: /);
    expect(themeBuildAbandonedMessage()).toContain("Build again");
  });

  it("says so, under its own code", () => {
    expect(THEME_BUILD_DEADLINE_EXCEEDED).toBe("THEME_BUILD_DEADLINE_EXCEEDED");
    const message = themeBuildDeadlineMessage(THEME_BUILD_DEADLINE_MS);
    expect(message).toMatch(/^THEME_BUILD_DEADLINE_EXCEEDED: /);
    expect(message).toContain("12-minute");
    expect(message).toContain("Build again");
  });
});
