import { describe, expect, it } from "vitest";
import { SANDBOX_BUILD_TIMEOUT_MS } from "./cloudflare-sandbox-vite-theme-build-runner";
import { SANDBOX_START_BUDGET_MS } from "./sandbox-build-start";
import {
  THEME_DEPENDENCY_ARCHIVE_TIMEOUT_MS,
  THEME_DEPENDENCY_INSTALL_TIMEOUT_MS,
} from "./sandbox-toolchain";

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

  // No bound in this repository stands outside these. The build container
  // sleeps after 10 idle minutes, but a command in flight counts as activity
  // (@cloudflare/containers `isActivityExpired`). The one outer limit is the
  // platform's: a build runs in a Queue consumer (theme-build-queue.ts), whose
  // invocation Cloudflare bounds by wall clock. That number is not ours to
  // set and is not asserted here.
});
