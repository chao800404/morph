// @vitest-environment node
import { expect, it, vi } from "vitest";

/**
 * The cron trigger in `wrangler.jsonc` reaches the Worker entry's
 * `scheduled()`. Nothing else runs the staff storage sweep, so an entry that
 * stopped calling it would leave expired reservations charged and deleted
 * files in R2 with no test failing. Nothing else fails a Theme build its
 * cut Queue consumer left building either.
 */
const sweep = vi.hoisted(() => vi.fn(async () => {}));
const sweepBuilds = vi.hoisted(() => vi.fn(async () => 0));

vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("@/server/build-sandbox", () => ({ Sandbox: class {} }));
vi.mock("@/server/preview-sandbox", () => ({ PreviewSandbox: class {} }));
vi.mock("@/server/preview-container", () => ({
  PreviewContainer: class {},
  PreviewContainerEgress: class {},
}));
vi.mock("@/server/build-preview-sandbox", () => ({
  BuildPreviewSandbox: class {},
}));
vi.mock("@/server/build-container", () => ({
  BuildContainer: class {},
  BuildContainerEgress: class {},
}));
vi.mock("@/server/build-preview-container", () => ({
  BuildPreviewContainer: class {},
  BuildPreviewContainerEgress: class {},
}));
vi.mock("@cloudflare/sandbox", () => ({ ContainerProxy: class {} }));
vi.mock("@/lib/asset/staff-storage", () => ({ sweepStaffStorage: sweep }));
vi.mock("@/server/theme-build-queue", () => ({
  sweepAbandonedThemeBuilds: sweepBuilds,
  processThemeBuildQueue: vi.fn(),
}));

it("runs the staff storage sweep on every scheduled event, and waits for it", async () => {
  const entry = (await import("./server")).default;
  let finished = false;
  sweep.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    finished = true;
  });
  await entry.scheduled();
  expect(sweep).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledWith();
  expect(finished).toBe(true);
});

it("runs the abandoned build sweep too, and one sweep that throws neither stops the other nor is swallowed", async () => {
  const entry = (await import("./server")).default;
  sweep.mockClear();
  sweepBuilds.mockClear();
  await entry.scheduled();
  expect(sweepBuilds).toHaveBeenCalledTimes(1);

  sweep.mockClear();
  sweepBuilds.mockClear();
  let finished = false;
  sweep.mockRejectedValueOnce(new Error("R2 answered an error"));
  sweepBuilds.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    finished = true;
    return 1;
  });
  await expect(entry.scheduled()).rejects.toThrow("R2 answered an error");
  expect(sweepBuilds).toHaveBeenCalledTimes(1);
  expect(finished).toBe(true);
});
