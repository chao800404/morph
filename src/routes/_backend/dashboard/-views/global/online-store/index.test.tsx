import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { packages, inspect, acquire, storefront } = vi.hoisted(() => ({
  packages: vi.fn(),
  inspect: vi.fn(),
  acquire: vi.fn(),
  storefront: {
    id: "s1",
    name: "Online Store",
    activeThemeId: "t1",
    activeReleaseId: null as string | null,
    activeReleaseCapturedAt: null,
    status: "published",
    preferences: {},
  },
}));
vi.mock("@/server/storefront/storefronts.serverFn", () => ({
  getStorefront: async () => ({ success: true, data: { ...storefront } }),
  recaptureStorefront: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-theme-preview-server.serverFn", () => ({
  getThemePackagesState: packages,
}));
vi.mock(
  "@/server/storefront/storefront-theme-external-assets.serverFn",
  () => ({
    inspectThemeExternalAssets: inspect,
    acquireThemeExternalAssets: acquire,
  }),
);
vi.mock("@/server/get-config", () => ({
  getConfig: () => ({ client: { collections: { global: [], settings: [] } } }),
}));
vi.mock("@/lib/config/navigation", () => ({ findCollection: () => undefined }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string }) => (
    <a href={to} aria-label={(rest as { "aria-label"?: string })["aria-label"]}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ preloadRoute: vi.fn() }),
}));

import OnlineStoreOverview from "./index";

const answer = (state: string) => ({
  success: true,
  data: { state, installKey: "k" },
});
const needs = (newCount: number) => ({
  success: true,
  data: {
    sourceGeneration: 7,
    hasDemand: newCount > 0,
    requiredOrigins: newCount > 0 ? ["https://img.example.com"] : [],
    newCount,
  },
});
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const editorLinks = () =>
  screen
    .queryAllByRole("link")
    .filter((link) => link.getAttribute("href")?.endsWith("/editor"));
const show = async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OnlineStoreOverview />
    </QueryClientProvider>,
  );
  await pass(50);
};

describe("the online store page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    packages.mockReset();
    inspect.mockReset().mockResolvedValue(needs(0));
    acquire.mockReset();
    storefront.activeReleaseId = null;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the editor closed while the site's packages are installed, and opens it by itself", async () => {
    packages
      .mockResolvedValueOnce(answer("installing"))
      .mockResolvedValue(answer("ready"));
    await show();
    expect(screen.getByRole("status").textContent).toContain(
      "Preparing your site",
    );
    expect(editorLinks()).toHaveLength(0);
    expect(
      screen
        .getByRole("button", { name: "Customize theme" })
        .hasAttribute("disabled"),
    ).toBe(true);

    await pass(4_100);
    expect(editorLinks()).toHaveLength(2);
    expect(screen.queryByRole("status")).toBeNull();
    await pass(30_000);
    expect(packages).toHaveBeenCalledTimes(2);
  });

  it("does not open for a moment before the first answer", async () => {
    let tell = (_: unknown) => {};
    packages.mockReturnValue(new Promise((resolve) => (tell = resolve)));
    await show();
    expect(editorLinks()).toHaveLength(0);
    expect(screen.queryByText(/Preparing your site/)).toBeNull();
    tell(answer("ready"));
    await pass(50);
    expect(editorLinks()).toHaveLength(2);
  });

  it.each(["missing", "ready"])(
    "does not hold it closed when they are %s",
    async (state) => {
      packages.mockResolvedValue(answer(state));
      await show();
      expect(editorLinks()).toHaveLength(2);
    },
  );

  it("says why a site cannot be shown, and leaves its code reachable", async () => {
    packages.mockResolvedValue({
      success: true,
      data: {
        state: "missing",
        installKey: null,
        refusal: "Uses astro 5.0.5.",
      },
    });
    await show();
    expect(screen.getByRole("alert").textContent).toContain(
      "Uses astro 5.0.5.",
    );
    expect(editorLinks()).toHaveLength(2);
  });

  it("does not hold it closed when it cannot be told", async () => {
    packages.mockRejectedValue(new Error("offline"));
    await show();
    expect(editorLinks()).toHaveLength(2);
  });

  it("says Published only of a site that is", async () => {
    packages.mockResolvedValue(answer("ready"));
    await show();
    expect(screen.getByText("Not published")).toBeTruthy();
    cleanup();
    storefront.activeReleaseId = "r1";
    await show();
    expect(screen.getByText("Published")).toBeTruthy();
  });

  describe("images and fonts the site needs from other hosts", () => {
    const save = () => screen.queryByRole("button", { name: "Allow and save" });
    beforeEach(() => packages.mockResolvedValue(answer("ready")));

    it("names them, and saves them once the owner says so", async () => {
      inspect.mockResolvedValueOnce(needs(2)).mockResolvedValue(needs(0));
      let saved = (_: unknown) => {};
      acquire.mockReturnValue(new Promise((resolve) => (saved = resolve)));
      await show();
      expect(screen.getByText("img.example.com")).toBeTruthy();
      expect(acquire).not.toHaveBeenCalled();

      fireEvent.click(save()!);
      await pass(50);
      expect(acquire.mock.calls[0]![0].data).toEqual({
        storefrontId: "s1",
        themeId: "t1",
        expectedSourceGeneration: 7,
        approvedOrigins: ["https://img.example.com"],
        mode: "confirm_missing",
      });
      // The editor would open on pages that still lack them.
      expect(editorLinks()).toHaveLength(0);

      saved({ success: true, data: { status: "updated", revisionNumber: 2 } });
      await pass(50);
      expect(screen.queryByText("img.example.com")).toBeNull();
      expect(editorLinks()).toHaveLength(2);
    });

    it("says why they were not saved, and can be tried again", async () => {
      inspect.mockResolvedValue(needs(2));
      acquire.mockResolvedValue({ success: false, message: "Host is down." });
      await show();
      fireEvent.click(save()!);
      await pass(50);
      expect(screen.getByRole("alert").textContent).toBe("Host is down.");
      expect(save()!.hasAttribute("disabled")).toBe(false);
      expect(editorLinks()).toHaveLength(2);
    });

    it("asks nothing of a site that needs none, or is published", async () => {
      await show();
      expect(save()).toBeNull();
      cleanup();
      inspect.mockReset();
      storefront.activeReleaseId = "r1";
      await show();
      expect(inspect).not.toHaveBeenCalled();
    });
  });
});
