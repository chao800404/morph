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
});
