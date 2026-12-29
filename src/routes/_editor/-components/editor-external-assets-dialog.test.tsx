// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  acquire: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/server/storefront/storefront-theme-external-assets.serverFn", () => ({
  inspectThemeExternalAssets: mocks.inspect,
  acquireThemeExternalAssets: mocks.acquire,
}));
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}));

import { EditorExternalAssetsDialog } from "./editor-external-assets-dialog";

function renderDialog(onOpenChange = vi.fn(), onUpdated = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    onOpenChange,
    onUpdated,
    ...render(
      <QueryClientProvider client={qc}>
        <EditorExternalAssetsDialog
          open
          onOpenChange={onOpenChange}
          storefrontId="sf-1"
          themeId="th-1"
          onUpdated={onUpdated}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("EditorExternalAssetsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders a concentrated plain-language summary without storage jargon and confirms in one click", async () => {
    mocks.inspect.mockResolvedValue({
      success: true,
      data: {
        sourceGeneration: 7,
        hasDemand: true,
        status: "needs_confirmation",
        origins: [
          {
            origin: "https://images.unsplash.com",
            hostname: "images.unsplash.com",
            purposes: ["image-dimensions"],
            assetCount: 5,
            cachedCount: 0,
            newCount: 5,
            knownBytes: 0,
            estimatedAddedBytes: 600 * 1024,
            sampleRedactedUrls: ["https://images.unsplash.com/photo-1"],
          },
        ],
        requiredOrigins: ["https://images.unsplash.com"],
        cachedCount: 0,
        newCount: 5,
        totalCachedBytes: 0,
        estimatedAddedBytes: 600 * 1024,
        warnings: [],
        precheckMs: 1.2,
      },
    });
    mocks.acquire.mockResolvedValue({
      success: true,
      data: {
        status: "updated",
        revisionId: "rev-2",
        revisionNumber: 2,
        sourceGeneration: 8,
        acquiredCount: 5,
        updatedCount: 0,
        unchangedCount: 0,
        r2Puts: 5,
        skippedDedup: 0,
        acquireMs: 120,
      },
    });

    const { onOpenChange, onUpdated } = renderDialog();
    await screen.findByText("images.unsplash.com");
    // Saved is saved: a slow refresh behind the dialog does not hold it open.
    mocks.inspect.mockReturnValue(new Promise(() => {}));
    expect(screen.getByText("Image dimensions")).toBeTruthy();

    // Plain user-friendly language: no Cloudflare, R2, SHA-256, or inputHash jargon.
    const body = document.body.textContent ?? "";
    expect(body).not.toMatch(/Cloudflare|\bR2\b|SHA-256|inputHash/i);

    fireEvent.click(screen.getByRole("button", { name: /Confirm and save/i }));
    await waitFor(() => {
      expect(mocks.acquire).toHaveBeenCalledWith({
        data: {
          storefrontId: "sf-1",
          themeId: "th-1",
          expectedSourceGeneration: 7,
          approvedOrigins: ["https://images.unsplash.com"],
          mode: "confirm_missing",
        },
      });
    });
    await waitFor(() => {
      expect(onUpdated).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("shows Refresh cached assets when assets are already saved and handles OCC conflict clearly", async () => {
    mocks.inspect.mockResolvedValue({
      success: true,
      data: {
        sourceGeneration: 4,
        hasDemand: true,
        status: "cached",
        origins: [
          {
            origin: "https://images.unsplash.com",
            hostname: "images.unsplash.com",
            purposes: ["image-optimization"],
            assetCount: 2,
            cachedCount: 2,
            newCount: 0,
            knownBytes: 240_000,
            estimatedAddedBytes: 0,
            sampleRedactedUrls: [],
          },
        ],
        requiredOrigins: ["https://images.unsplash.com"],
        cachedCount: 2,
        newCount: 0,
        totalCachedBytes: 240_000,
        estimatedAddedBytes: 0,
        warnings: [],
        precheckMs: 0.8,
      },
    });
    mocks.acquire.mockResolvedValue({
      success: false,
      error: "SOURCE_GENERATION_CONFLICT",
      message: "This theme was updated elsewhere. Reload and try again.",
    });

    renderDialog();
    const refreshBtn = await screen.findByRole("button", {
      name: /Refresh cached assets/i,
    });
    fireEvent.click(refreshBtn);
    await screen.findByText(/updated elsewhere/i);
    // The next confirmation is of the list as it is now.
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(2));
  });

  it("shows a font file host as saved once its files are", async () => {
    const host = (hostname: string, cachedCount: number) => ({
      origin: `https://${hostname}`,
      hostname,
      purposes: ["web-font"],
      assetCount: cachedCount,
      cachedCount,
      newCount: 0,
      knownBytes: cachedCount * 1024,
      estimatedAddedBytes: 0,
      companion: true,
      sampleRedactedUrls: [],
    });
    mocks.inspect.mockResolvedValue({
      success: true,
      data: {
        sourceGeneration: 7,
        hasDemand: true,
        status: "cached",
        origins: [host("saved.example", 1), host("pending.example", 0)],
        requiredOrigins: [],
        cachedCount: 1,
        newCount: 0,
        totalCachedBytes: 1024,
        estimatedAddedBytes: 0,
        warnings: [],
        precheckMs: 1,
      },
    });
    renderDialog();
    const row = async (name: string) =>
      (await screen.findByText(name)).closest("tr")!.textContent;
    expect(await row("saved.example")).not.toContain("Needs confirmation");
    expect(await row("pending.example")).toContain("Needs confirmation");
  });

  it("surfaces additional origins discovered in font stylesheets before committing", async () => {
    mocks.inspect.mockResolvedValue({
      success: true,
      data: {
        sourceGeneration: 2,
        hasDemand: true,
        status: "needs_confirmation",
        origins: [
          {
            origin: "https://fonts.googleapis.com",
            hostname: "fonts.googleapis.com",
            purposes: ["web-font"],
            assetCount: 1,
            cachedCount: 0,
            newCount: 1,
            knownBytes: 0,
            estimatedAddedBytes: 8192,
            sampleRedactedUrls: [],
          },
        ],
        requiredOrigins: ["https://fonts.googleapis.com"],
        cachedCount: 0,
        newCount: 1,
        totalCachedBytes: 0,
        estimatedAddedBytes: 8192,
        warnings: [],
        precheckMs: 0.5,
      },
    });
    mocks.acquire.mockResolvedValue({
      success: true,
      data: {
        status: "needs_additional_origins",
        sourceGeneration: 2,
        pendingOrigins: ["https://cdn-fonts.other.example"],
        acquiredCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        r2Puts: 0,
        skippedDedup: 0,
        acquireMs: 50,
      },
    });

    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: /Confirm and save/i }),
    );
    const matches = await screen.findAllByText(/cdn-fonts\.other\.example/);
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByRole("button", { name: /Confirm additional sources/i }),
    ).toBeTruthy();
  });
});
