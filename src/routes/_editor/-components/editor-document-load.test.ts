import { describe, expect, it, vi } from "vitest";
import { Route } from "../store/$storefrontId/themes/$themeId/editor";
import { VisualEditorPending } from "./visual-editor-pending";

vi.mock("./visual-editor-shell", () => ({ VisualEditorShell: () => null }));
vi.mock("../-queries/storefront-theme.queries", () => ({
  storefrontThemeQueries: { detail: () => ({ queryKey: ["detail"] }) },
}));
vi.mock("../-queries/storefront-theme-files.queries", () => ({
  storefrontThemeFileQueries: { tree: () => ({ queryKey: ["files"] }) },
}));

const wake = vi.hoisted(() => vi.fn());
vi.mock("@/server/storefront/storefront-theme-preview-server.serverFn", () => ({
  wakeThemePreviewServer: wake,
}));
vi.mock("../-queries/theme-preview-server.queries", () => ({
  themePreviewServerQueries: {
    forTheme: (storefrontId: string, themeId: string, options?: unknown) => ({
      queryKey: ["preview", storefrontId, themeId],
      options,
    }),
  },
}));

describe("opening a direct editor URL", () => {
  it("sends the pending editor before loading the theme and its files", () => {
    expect(Route.options.pendingComponent).toBe(VisualEditorPending);
    expect(Route.options.pendingMs).toBe(0);
    expect(Route.options.ssr).toBe(false);
  });

  it("still reads the file tree only after catalog provisioning settles", async () => {
    let finish!: () => void;
    const provision = new Promise<void>((resolve) => { finish = resolve; });
    const queryClient = {
      ensureQueryData: vi.fn(() => provision),
      fetchQuery: vi.fn(async () => ({})),
    };
    const load = Route.options.loader;
    if (typeof load !== "function") throw new Error("Missing editor loader");
    const pending = load({
      params: { storefrontId: "store", themeId: "theme" },
      context: { queryClient },
    } as unknown as Parameters<typeof load>[0]);
    expect(queryClient.ensureQueryData).toHaveBeenCalledWith({ queryKey: ["detail"] });
    expect(queryClient.fetchQuery).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(queryClient.fetchQuery).toHaveBeenCalledWith({ queryKey: ["files"] });
  });

  it("wakes the preview's container as it opens, waiting for nothing and failing on nothing", async () => {
    wake.mockReset().mockRejectedValue(new Error("offline"));
    const queryClient = {
      ensureQueryData: vi.fn(async () => {
        expect(wake).toHaveBeenCalledTimes(1);
        return "detail";
      }),
      fetchQuery: vi.fn(async () => ({})),
      prefetchQuery: vi.fn(async () => undefined),
    };
    const load = Route.options.loader;
    if (typeof load !== "function") throw new Error("Missing editor loader");
    const open = (cause: string) =>
      load({
        cause,
        params: { storefrontId: "store", themeId: "theme" },
        context: { queryClient },
      } as unknown as Parameters<typeof load>[0]);
    expect(await open("enter")).toBe("detail");
    expect(wake).toHaveBeenCalledWith({
      data: { storefrontId: "store", themeId: "theme" },
    });
    // A link only hovered, or an open editor that loads again.
    await open("preload");
    await open("stay");
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("starts the preview in parallel with detailQuery and passes waitForStarterInit, without waiting for detailQuery or files", async () => {
    wake.mockReset().mockResolvedValue(undefined);
    let settle!: (detail: unknown) => void;
    const provision = new Promise((resolve) => { settle = resolve; });
    const queryClient = {
      ensureQueryData: vi.fn(() => provision),
      // The file tree never answers here: the preview does not wait for it.
      fetchQuery: vi.fn(() => new Promise(() => {})),
      prefetchQuery: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
    };
    const load = Route.options.loader;
    if (typeof load !== "function") throw new Error("Missing editor loader");
    void load({
      cause: "enter",
      params: { storefrontId: "store", themeId: "theme" },
      context: { queryClient },
    } as unknown as Parameters<typeof load>[0]);

    // Fires immediately alongside detailQuery without waiting for it to settle.
    expect(queryClient.prefetchQuery).toHaveBeenCalledTimes(1);
    const arg = queryClient.prefetchQuery.mock.calls[0]?.[0] as unknown as {
      queryKey: unknown[];
      options?: { waitForStarterInit?: () => Promise<unknown> };
    };
    expect(arg.queryKey).toEqual(["preview", "store", "theme"]);
    expect(queryClient.fetchQuery).not.toHaveBeenCalled();

    settle({ success: true });
    await vi.waitFor(() =>
      expect(queryClient.fetchQuery).toHaveBeenCalledWith({ queryKey: ["files"] }),
    );
  });

  it("passes a waitForStarterInit callback that resolves with the in-flight detail promise", async () => {
    wake.mockReset().mockResolvedValue(undefined);
    const forThemeSpy = vi.fn((...args: unknown[]) => ({
      queryKey: ["preview", args[0], args[1]],
      options: args[2],
    }));
    const queriesMod = await import("../-queries/theme-preview-server.queries");
    const origForTheme = queriesMod.themePreviewServerQueries.forTheme;
    queriesMod.themePreviewServerQueries.forTheme =
      forThemeSpy as unknown as typeof origForTheme;
    try {
      let settle!: (detail: unknown) => void;
      const provision = new Promise((resolve) => { settle = resolve; });
      const queryClient = {
        ensureQueryData: vi.fn(() => provision),
        fetchQuery: vi.fn(async () => ({})),
        prefetchQuery: vi.fn(async () => undefined),
      };
      const load = Route.options.loader;
      if (typeof load !== "function") throw new Error("Missing editor loader");
      const pending = load({
        cause: "enter",
        params: { storefrontId: "store", themeId: "theme" },
        context: { queryClient },
      } as unknown as Parameters<typeof load>[0]);

      expect(forThemeSpy).toHaveBeenCalledTimes(1);
      const passedOptions = forThemeSpy.mock.calls[0]?.[2] as {
        waitForStarterInit: () => Promise<unknown>;
      };
      const waited = passedOptions.waitForStarterInit();
      settle({ success: true });
      expect(await waited).toEqual({ success: true });
      await pending;
    } finally {
      queriesMod.themePreviewServerQueries.forTheme = origForTheme;
    }
  });

  it.each([
    ["a link only hovered", "preload"],
    ["an open editor that loads again", "stay"],
  ])("starts no preview for %s", async (_name, cause) => {
    wake.mockReset().mockResolvedValue(undefined);
    const queryClient = {
      ensureQueryData: vi.fn(async () => ({ success: true })),
      fetchQuery: vi.fn(async () => ({})),
      prefetchQuery: vi.fn(async () => undefined),
    };
    const load = Route.options.loader;
    if (typeof load !== "function") throw new Error("Missing editor loader");
    await load({
      cause,
      params: { storefrontId: "store", themeId: "theme" },
      context: { queryClient },
    } as unknown as Parameters<typeof load>[0]);
    expect(queryClient.prefetchQuery).not.toHaveBeenCalled();
  });
});
