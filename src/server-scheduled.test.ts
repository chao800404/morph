// @vitest-environment node
import { expect, it, vi } from "vitest";

/**
 * The cron trigger in `wrangler.jsonc` reaches the Worker entry's
 * `scheduled()`. Nothing else runs the staff storage sweep, so an entry that
 * stopped calling it would leave expired reservations charged and deleted
 * files in R2 with no test failing.
 */
const sweep = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("@/server/build-sandbox", () => ({ Sandbox: class {} }));
vi.mock("@/server/preview-sandbox", () => ({ PreviewSandbox: class {} }));
vi.mock("@/server/build-preview-sandbox", () => ({
  BuildPreviewSandbox: class {},
}));
vi.mock("@cloudflare/sandbox", () => ({ ContainerProxy: class {} }));
vi.mock("@/lib/asset/staff-storage", () => ({ sweepStaffStorage: sweep }));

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
