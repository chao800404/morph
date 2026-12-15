import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";

const setThemePreviewRuntime = vi.fn();
const setThemeFramework = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastInfo = vi.fn();

vi.mock("@/server/storefront/storefront-theme-preview-server.serverFn", () => ({
  setThemePreviewRuntime: (args: unknown) => setThemePreviewRuntime(args),
  setThemeFramework: (args: unknown) => setThemeFramework(args),
}));
vi.mock("sonner", () => ({
  toast: {
    success: (message: string) => toastSuccess(message),
    error: (message: string) => toastError(message),
    info: (message: string) => toastInfo(message),
  },
}));

import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import { EditorPreviewRuntimeMenu } from "./editor-preview-runtime-menu";

function editorContext(
  theme: Partial<StorefrontThemeEditorDTO["theme"]>,
  previewRuntimeDefault?: "client" | "start",
): StorefrontThemeEditorDTO {
  return {
    storefront: {
      id: "storefront-1",
      name: "Store",
      domain: null,
      status: "published",
      activeReleaseId: null,
    },
    theme: {
      id: "theme-1",
      name: "Default",
      status: "draft",
      releaseGeneration: 1,
      framework: null,
      previewRuntime: null,
      activeRelease: null,
      ...theme,
    },
    templates: [],
    ...(previewRuntimeDefault ? { previewRuntimeDefault } : {}),
  };
}

function renderMenu(context: StorefrontThemeEditorDTO) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const detailKey = storefrontThemeQueries.detail(
    context.storefront.id,
    context.theme.id,
  ).queryKey;
  queryClient.setQueryData(detailKey, {
    success: true,
    message: "Storefront theme editor fetched",
    data: context,
  } as never);
  const onRuntimeChanged = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <EditorPreviewRuntimeMenu
        context={context}
        onRuntimeChanged={onRuntimeChanged}
      />
    </QueryClientProvider>,
  );
  const cachedTheme = () =>
    (
      queryClient.getQueryData(detailKey) as {
        data: StorefrontThemeEditorDTO;
      }
    ).data.theme;
  const cachedRecord = () => cachedTheme().previewRuntime;
  const contextIsStale = () =>
    queryClient.getQueryState(detailKey)?.isInvalidated === true;
  return { cachedRecord, cachedTheme, contextIsStale, onRuntimeChanged };
}

function openMenu() {
  fireEvent.pointerDown(
    screen.getByRole("button", { name: /Live Preview runtime/ }),
    { button: 0, ctrlKey: false },
  );
}

const choose = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("menuitemradio", { name }));

const checked = (name: string | RegExp) =>
  screen.getByRole("menuitemradio", { name }).getAttribute("aria-checked");

const saved = (previewRuntime: "client" | "start" | null) => ({
  success: true,
  message: "Live Preview runtime saved",
  data: { previewRuntime },
});

beforeEach(() => {
  vi.clearAllMocks();
  useEditorWriteGateStore.setState({ gates: {} });
});
afterEach(cleanup);

describe("EditorPreviewRuntimeMenu", () => {
  it("shows a runtime inherited from the deployment as not recorded", () => {
    renderMenu(editorContext({}, "start"));
    expect(
      screen.getByRole("button", { name: "Live Preview runtime: Full Start" }),
    ).toBeTruthy();
    openMenu();
    expect(screen.getByTestId("preview-runtime-source").textContent).toBe(
      "Full Start, the deployment default. Not recorded for this Theme.",
    );
    expect(checked("Deployment default (Full Start)")).toBe("true");
    expect(checked("Full Start")).toBe("false");
  });

  it("shows the client-only default when the deployment says nothing", () => {
    renderMenu(editorContext({}));
    openMenu();
    expect(screen.getByTestId("preview-runtime-source").textContent).toBe(
      "Client-only, the deployment default. Not recorded for this Theme.",
    );
    expect(checked("Deployment default (Client-only)")).toBe("true");
  });

  it("shows a runtime the Theme records as recorded, over the deployment's", () => {
    renderMenu(editorContext({ previewRuntime: "client" }, "start"));
    openMenu();
    expect(screen.getByTestId("preview-runtime-source").textContent).toBe(
      "Client-only, recorded for this Theme.",
    );
    expect(checked("Client-only")).toBe("true");
    // What clearing the record would fall back to.
    expect(
      screen.getByRole("menuitemradio", {
        name: "Deployment default (Full Start)",
      }),
    ).toBeTruthy();
  });

  it("records the choice against what it saw, updates the context, then restarts the preview", async () => {
    setThemePreviewRuntime.mockResolvedValue(saved("start"));
    const { cachedRecord, onRuntimeChanged } = renderMenu(editorContext({}));
    openMenu();
    choose("Full Start");

    await waitFor(() => expect(onRuntimeChanged).toHaveBeenCalledTimes(1));
    expect(setThemePreviewRuntime).toHaveBeenCalledWith({
      data: {
        storefrontId: "storefront-1",
        themeId: "theme-1",
        previewRuntime: "start",
        expectedPreviewRuntime: null,
      },
    });
    expect(cachedRecord()).toBe("start");
    expect(toastSuccess).toHaveBeenCalled();
  });

  it("clears the record back to the deployment default, and restarts when that changes the runtime", async () => {
    setThemePreviewRuntime.mockResolvedValue(saved(null));
    const { cachedRecord, onRuntimeChanged } = renderMenu(
      editorContext({ previewRuntime: "client" }, "start"),
    );
    openMenu();
    choose("Deployment default (Full Start)");

    await waitFor(() => expect(onRuntimeChanged).toHaveBeenCalledTimes(1));
    expect(setThemePreviewRuntime).toHaveBeenCalledWith({
      data: {
        storefrontId: "storefront-1",
        themeId: "theme-1",
        previewRuntime: null,
        expectedPreviewRuntime: "client",
      },
    });
    expect(cachedRecord()).toBeNull();
  });

  it("does not restart a preview whose runtime the change leaves as it was", async () => {
    // Inherited client, recorded client: the same runtime either way.
    setThemePreviewRuntime.mockResolvedValue(saved("client"));
    const { cachedRecord, onRuntimeChanged } = renderMenu(editorContext({}));
    openMenu();
    choose("Client-only");

    await waitFor(() => expect(cachedRecord()).toBe("client"));
    expect(toastSuccess).toHaveBeenCalledWith(
      "Live Preview runtime saved. It still uses Client-only.",
    );
    expect(onRuntimeChanged).not.toHaveBeenCalled();
  });

  it("on a conflict shows what the Theme records now, restarts nothing and sends nothing again", async () => {
    setThemePreviewRuntime.mockResolvedValue({
      success: false,
      message: "The Live Preview runtime was changed elsewhere.",
      error: "PREVIEW_RUNTIME_CONFLICT",
      previewRuntime: "client",
    });
    const { cachedRecord, onRuntimeChanged } = renderMenu(editorContext({}));
    openMenu();
    choose("Full Start");

    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1));
    expect(cachedRecord()).toBe("client");
    expect(onRuntimeChanged).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(setThemePreviewRuntime).toHaveBeenCalledTimes(1);
  });

  it("does not restart the preview when the server refuses", async () => {
    setThemePreviewRuntime.mockResolvedValue({
      success: false,
      message: "Only a TanStack Start Theme can use the full Start preview.",
      error: "PREVIEW_RUNTIME_UNSUPPORTED",
    });
    const { cachedRecord, onRuntimeChanged } = renderMenu(editorContext({}));
    openMenu();
    choose("Full Start");

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Only a TanStack Start Theme can use the full Start preview.",
      ),
    );
    expect(onRuntimeChanged).not.toHaveBeenCalled();
    expect(cachedRecord()).toBeNull();
  });

  describe("a switch off Start that the Theme's files refuse", () => {
    // The server's two option-B answers get the editor's own wording, built
    // from the codes and the paths the answer carries, in place of the
    // generic error toast; the menu keeps it until the next choice.
    it("names the files that need the full Start preview, and switches nothing", async () => {
      setThemePreviewRuntime.mockResolvedValue({
        success: false,
        message: "server text",
        error: "PREVIEW_RUNTIME_START_REQUIRED",
        paths: ["src/morph/content.ts", "src/routes/index.tsx"],
      });
      const { cachedRecord, onRuntimeChanged } = renderMenu(
        editorContext({ previewRuntime: "start" }),
      );
      openMenu();
      choose("Client-only");

      const expected =
        "This Theme stays on Full Start: src/morph/content.ts and src/routes/index.tsx need the full Start preview to run. Nothing was switched.";
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expected));
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(onRuntimeChanged).not.toHaveBeenCalled();
      expect(cachedRecord()).toBe("start");

      openMenu();
      expect(screen.getByTestId("preview-runtime-refusal").textContent).toBe(
        expected,
      );
    });

    it("names a single file in the singular", async () => {
      setThemePreviewRuntime.mockResolvedValue({
        success: false,
        message: "server text",
        error: "PREVIEW_RUNTIME_START_REQUIRED",
        paths: ["src/morph/content.ts"],
      });
      renderMenu(editorContext({ previewRuntime: "start" }));
      openMenu();
      choose("Client-only");

      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith(
          "This Theme stays on Full Start: src/morph/content.ts needs the full Start preview to run. Nothing was switched.",
        ),
      );
    });

    it("says the author's code was kept when the files changed under the switch, and asks to check and switch again", async () => {
      setThemePreviewRuntime.mockResolvedValue({
        success: false,
        message: "server text",
        error: "PREVIEW_RUNTIME_SOURCE_CHANGED",
        sourceGeneration: 9,
      });
      const { cachedRecord, onRuntimeChanged } = renderMenu(
        editorContext({ previewRuntime: "start" }),
      );
      openMenu();
      choose("Client-only");

      const expected =
        "The Theme's code changed while the runtime was being switched, so nothing was switched. Your code was kept as saved. Check it, then switch the runtime again.";
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expected));
      expect(onRuntimeChanged).not.toHaveBeenCalled();
      expect(cachedRecord()).toBe("start");

      openMenu();
      expect(screen.getByTestId("preview-runtime-refusal").textContent).toBe(
        expected,
      );
    });

    it("clears the refusal once a later choice is saved", async () => {
      setThemePreviewRuntime.mockResolvedValueOnce({
        success: false,
        message: "server text",
        error: "PREVIEW_RUNTIME_SOURCE_CHANGED",
        sourceGeneration: 9,
      });
      renderMenu(editorContext({ previewRuntime: "start" }));
      openMenu();
      choose("Client-only");
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));

      setThemePreviewRuntime.mockResolvedValueOnce(saved("client"));
      openMenu();
      choose("Client-only");
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));

      openMenu();
      expect(screen.queryByTestId("preview-runtime-refusal")).toBeNull();
    });
  });

  it("sends nothing for what the Theme already records", () => {
    const { onRuntimeChanged } = renderMenu(
      editorContext({ previewRuntime: "start" }),
    );
    openMenu();
    choose("Full Start");
    expect(setThemePreviewRuntime).not.toHaveBeenCalled();
    expect(onRuntimeChanged).not.toHaveBeenCalled();
  });

  it("is not offered for an Astro Theme", () => {
    renderMenu(editorContext({ framework: "astro" }, "start"));
    expect(
      screen.queryByRole("button", { name: /Live Preview runtime/ }),
    ).toBeNull();
  });
});

describe("recording the site as Astro, from the runtime menu", () => {
  const ITEM = "Record this site as Astro…";
  const available = (
    theme: Partial<StorefrontThemeEditorDTO["theme"]> = {},
  ): StorefrontThemeEditorDTO => ({
    ...editorContext(theme),
    astroThemesAvailable: true,
  });
  const item = () => screen.queryByRole("menuitem", { name: ITEM });
  const confirm = () =>
    fireEvent.click(screen.getByRole("button", { name: "Record as Astro" }));

  it("is not offered where the editor context does not say Astro Themes are available", () => {
    renderMenu(editorContext({}));
    openMenu();
    expect(item()).toBeNull();
  });

  it("is not offered where the context says they are not", () => {
    renderMenu({ ...editorContext({}), astroThemesAvailable: false });
    openMenu();
    expect(item()).toBeNull();
  });

  it("is not offered for a Theme that already records a framework", () => {
    renderMenu(available({ framework: "tanstack-start" }));
    openMenu();
    expect(item()).toBeNull();
  });

  it("asks before it sends anything, and says there is no way back", async () => {
    renderMenu(available());
    openMenu();
    fireEvent.click(item()!);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("This cannot be switched back.");
    expect(setThemeFramework).not.toHaveBeenCalled();
  });

  it("sends nothing when the author cancels", async () => {
    const { cachedTheme, onRuntimeChanged } = renderMenu(available());
    openMenu();
    fireEvent.click(item()!);
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(setThemeFramework).not.toHaveBeenCalled();
    expect(cachedTheme().framework).toBeNull();
    expect(onRuntimeChanged).not.toHaveBeenCalled();
  });

  it("records Astro against a Theme recording none, then shows it, reads the context again and restarts the preview", async () => {
    setThemeFramework.mockResolvedValue({
      success: true,
      message: "Site recorded as Astro",
      data: { framework: "astro", previewRuntime: null },
    });
    const { cachedTheme, contextIsStale, onRuntimeChanged } = renderMenu(
      available({ previewRuntime: "start" }),
    );
    openMenu();
    fireEvent.click(item()!);
    await screen.findByRole("alertdialog");
    confirm();
    await waitFor(() => expect(onRuntimeChanged).toHaveBeenCalledTimes(1));
    expect(setThemeFramework).toHaveBeenCalledTimes(1);
    expect(setThemeFramework).toHaveBeenCalledWith({
      data: {
        storefrontId: "storefront-1",
        themeId: "theme-1",
        framework: "astro",
        expectedFramework: null,
      },
    });
    expect(cachedTheme()).toMatchObject({
      framework: "astro",
      previewRuntime: null,
    });
    expect(contextIsStale()).toBe(true);
    expect(toastSuccess).toHaveBeenCalledWith(
      "This site is now recorded as Astro. Restarting the preview.",
    );
    expect(setThemePreviewRuntime).not.toHaveBeenCalled();
  });

  it("shows what the Theme records when it already records a framework, and restarts nothing", async () => {
    setThemeFramework.mockResolvedValue({
      success: false,
      message:
        "This site already records a framework. Showing the current one.",
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "tanstack-start",
    });
    const { cachedTheme, onRuntimeChanged } = renderMenu(
      available({ previewRuntime: "start" }),
    );
    openMenu();
    fireEvent.click(item()!);
    await screen.findByRole("alertdialog");
    confirm();
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1));
    expect(cachedTheme()).toMatchObject({
      framework: "tanstack-start",
      previewRuntime: "start",
    });
    expect(onRuntimeChanged).not.toHaveBeenCalled();
    expect(setThemeFramework).toHaveBeenCalledTimes(1);
  });

  it("says so when the server refuses it as unavailable, and changes nothing", async () => {
    setThemeFramework.mockResolvedValue({
      success: false,
      message: "Astro Themes are not available on this deployment.",
      error: "THEME_FRAMEWORK_UNAVAILABLE",
    });
    const { cachedTheme, contextIsStale, onRuntimeChanged } =
      renderMenu(available());
    openMenu();
    fireEvent.click(item()!);
    await screen.findByRole("alertdialog");
    confirm();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Astro Themes are not available on this deployment.",
      ),
    );
    expect(cachedTheme().framework).toBeNull();
    expect(contextIsStale()).toBe(false);
    expect(onRuntimeChanged).not.toHaveBeenCalled();
  });
});
