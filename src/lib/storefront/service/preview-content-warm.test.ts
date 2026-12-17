import { describe, expect, it, vi } from "vitest";
import {
  WARM_PREVIEW_CONTENT_RECENT_MS,
  warmPreviewContent,
  type WarmPreviewContentPorts,
} from "./preview-content-warm";

const NOW = Date.parse("2026-12-17T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function ports(
  overrides: Partial<WarmPreviewContentPorts> = {},
): WarmPreviewContentPorts {
  return {
    previewAvailable: () => ({ available: true }),
    activeThemeId: vi.fn(async () => "theme-1"),
    previewId: vi.fn(async () => "preview-1"),
    lastEditorSyncAt: vi.fn(async () => ago(60_000)),
    now: () => NOW,
    takeTicket: vi.fn(async () => 7),
    write: vi.fn(async () => ({ applied: true as const })),
    ...overrides,
  };
}
const input = { storefrontId: "storefront-1", userId: "user-1" };

describe("warming a running Live Preview after an admin save", () => {
  it("writes the drafts into the author's own preview of the active Theme, under a new ticket", async () => {
    const used = ports();
    await expect(warmPreviewContent(input, used)).resolves.toEqual({
      status: "applied",
      previewId: "preview-1",
      ticket: 7,
    });
    expect(used.previewId).toHaveBeenCalledWith({
      storefrontId: "storefront-1",
      themeId: "theme-1",
      userId: "user-1",
    });
    expect(used.write).toHaveBeenCalledWith({
      storefrontId: "storefront-1",
      themeId: "theme-1",
      previewId: "preview-1",
      contentTicket: 7,
    });
  });

  const skipped: [string, Partial<WarmPreviewContentPorts>, string][] = [
    [
      "the preview transport is off",
      { previewAvailable: () => ({ available: false, reason: "DISABLED" }) },
      "DISABLED",
    ],
    [
      "the storefront has no active Theme",
      { activeThemeId: async () => null },
      "no-active-theme",
    ],
    [
      "this author never started a preview of it",
      { lastEditorSyncAt: async () => null },
      "no-recent-preview",
    ],
    [
      "the editor last synced the preview too long ago for it to be awake",
      { lastEditorSyncAt: async () => ago(WARM_PREVIEW_CONTENT_RECENT_MS + 1) },
      "no-recent-preview",
    ],
    [
      "the preview was stopped since the editor last synced it",
      // `forgetEditorSync` on stop: the read is null again.
      { lastEditorSyncAt: async () => null },
      "no-recent-preview",
    ],
  ];
  it.each(skipped)(
    "does nothing when %s: no ticket is taken and nothing is written",
    async (_name, override, reason) => {
      const used = ports(override);
      await expect(warmPreviewContent(input, used)).resolves.toEqual({
        status: "skipped",
        reason,
      });
      expect(used.takeTicket).not.toHaveBeenCalled();
      expect(used.write).not.toHaveBeenCalled();
    },
  );

  it("stays inside the container preview's sleepAfter (10 minutes)", () => {
    expect(WARM_PREVIEW_CONTENT_RECENT_MS).toBe(8 * 60_000);
  });

  it("writes into a preview the editor synced just inside the window", async () => {
    const used = ports({
      lastEditorSyncAt: async () => ago(WARM_PREVIEW_CONTENT_RECENT_MS),
    });
    await expect(warmPreviewContent(input, used)).resolves.toMatchObject({
      status: "applied",
    });
  });

  it("says so when the Theme is gone by the time the ticket is taken", async () => {
    const used = ports({ takeTicket: async () => null });
    await expect(warmPreviewContent(input, used)).resolves.toEqual({
      status: "skipped",
      reason: "NOT_FOUND",
    });
    expect(used.write).not.toHaveBeenCalled();
  });

  it("answers a write the preview did not take as failed, with its reason", async () => {
    const used = ports({
      write: async () => ({
        applied: false,
        reason: "PREVIEW_CONTENT_UNCONFIRMABLE",
      }),
    });
    await expect(warmPreviewContent(input, used)).resolves.toEqual({
      status: "failed",
      reason: "PREVIEW_CONTENT_UNCONFIRMABLE",
    });
  });

  it("never throws: whatever a step throws is a failed warm", async () => {
    for (const override of [
      { activeThemeId: async () => Promise.reject(new Error("D1 is down")) },
      { takeTicket: async () => Promise.reject(new Error("D1 is down")) },
      { write: async () => Promise.reject(new Error("D1 is down")) },
    ] as Partial<WarmPreviewContentPorts>[]) {
      await expect(warmPreviewContent(input, ports(override))).resolves.toEqual(
        { status: "failed", reason: "D1 is down" },
      );
    }
  });
});
