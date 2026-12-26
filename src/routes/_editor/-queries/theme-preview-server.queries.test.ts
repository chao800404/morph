import { beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_STARTER_INITIALIZING_ERROR } from "@/lib/storefront/editor/preview-serving";

const startThemePreviewServer = vi.hoisted(() => vi.fn());
vi.mock("@/server/storefront/storefront-theme-preview-server.serverFn", () => ({
  startThemePreviewServer,
}));

import { themePreviewServerQueries } from "./theme-preview-server.queries";

describe("themePreviewServerQueries.forTheme with waitForStarterInit", () => {
  beforeEach(() => {
    startThemePreviewServer.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("calls startThemePreviewServer once with deferIfStarterUninitialized=true for initialized themes", async () => {
    const okResult = {
      success: true,
      data: { readyMs: 100, timings: {}, kind: "cloudflare-sandbox" },
    };
    startThemePreviewServer.mockResolvedValueOnce(okResult);
    const waitForStarterInit = vi.fn(() => new Promise<undefined>(() => {}));

    const opts = themePreviewServerQueries.forTheme("sf-1", "th-1", {
      waitForStarterInit,
    });
    const res = await opts.queryFn!({} as never);

    expect(res).toBe(okResult);
    expect(startThemePreviewServer).toHaveBeenCalledExactlyOnceWith({
      data: {
        storefrontId: "sf-1",
        themeId: "th-1",
        deferIfStarterUninitialized: true,
      },
    });
    expect(waitForStarterInit).not.toHaveBeenCalled();
  });

  it("waits for starter init and retries once without defer flag when PREVIEW_STARTER_INITIALIZING is returned", async () => {
    const deferred = {
      success: false,
      error: PREVIEW_STARTER_INITIALIZING_ERROR,
      message: "Preparing",
    };
    const okResult = {
      success: true,
      data: { readyMs: 200, timings: {}, kind: "cloudflare-sandbox" },
    };
    startThemePreviewServer
      .mockResolvedValueOnce(deferred)
      .mockResolvedValueOnce(okResult);
    const waitForStarterInit = vi.fn(async () => ({ success: true }));

    const opts = themePreviewServerQueries.forTheme("sf-1", "th-1", {
      waitForStarterInit,
    });
    const res = await opts.queryFn!({} as never);

    expect(res).toBe(okResult);
    expect(waitForStarterInit).toHaveBeenCalledTimes(1);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(2);
    expect(startThemePreviewServer).toHaveBeenNthCalledWith(1, {
      data: {
        storefrontId: "sf-1",
        themeId: "th-1",
        deferIfStarterUninitialized: true,
      },
    });
    expect(startThemePreviewServer).toHaveBeenNthCalledWith(2, {
      data: { storefrontId: "sf-1", themeId: "th-1" },
    });
  });

  it("does not retry when detail read fails after PREVIEW_STARTER_INITIALIZING", async () => {
    const deferred = {
      success: false,
      error: PREVIEW_STARTER_INITIALIZING_ERROR,
      message: "Preparing",
    };
    startThemePreviewServer.mockResolvedValueOnce(deferred);
    const waitForStarterInit = vi.fn(async () => ({ success: false }));

    const opts = themePreviewServerQueries.forTheme("sf-1", "th-1", {
      waitForStarterInit,
    });
    const res = await opts.queryFn!({} as never);

    expect(res).toBe(deferred);
    expect(waitForStarterInit).toHaveBeenCalledTimes(1);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
  });

  it.each(["NOT_FOUND", "THEME_EMPTY"])(
    "does not wait or retry when initial call returns %s",
    async (error) => {
      const failure = { success: false, error, message: "failed" };
      startThemePreviewServer.mockResolvedValueOnce(failure);
      const waitForStarterInit = vi.fn(async () => ({ success: true }));

      const opts = themePreviewServerQueries.forTheme("sf-1", "th-1", {
        waitForStarterInit,
      });
      const res = await opts.queryFn!({} as never);

      expect(res).toBe(failure);
      expect(waitForStarterInit).not.toHaveBeenCalled();
      expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    },
  );
});
