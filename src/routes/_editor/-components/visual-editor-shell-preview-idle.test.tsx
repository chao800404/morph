import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import {
  listStorefrontThemeFiles,
  saveStorefrontThemeFile,
} from "@/server/storefront/storefront-theme-files.serverFn";
import {
  applyThemePreviewFiles,
  startThemePreviewServer,
  stopThemePreviewServer,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  PREVIEW_IDLE_BACKGROUND_MS,
  PREVIEW_IDLE_FOREGROUND_MS,
} from "./preview-idle-guard";
import { VisualEditorShell } from "./visual-editor-shell";

const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const FILE_PATH = "src/components/Hero.tsx";
const ORIGINAL = `export default function Hero() {
  return <section data-morph-node="hero-root" className="p-2">x</section>;
}
`;
const SESSION_A = "aaaaaaaa-1111-4111-8111-111111111111";

const getThemeEditor = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getStorefrontThemeEditor: getThemeEditor,
  }),
);

vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    listStorefrontThemeFiles: vi.fn(),
    saveStorefrontThemeFile: vi.fn(),
    getStorefrontThemeFile: vi.fn(),
  }),
);

vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    startThemePreviewServer: vi.fn(),
    stopThemePreviewServer: vi.fn(),
    applyThemePreviewFiles: vi.fn(),
    touchThemePreviewServer: vi.fn(),
    probeThemePreviewAddress: vi.fn(async () => ({
      success: true,
      message: "ok",
      data: { state: "unknown" },
    })),
  }),
);

vi.mock("./editor-code-language-support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./editor-code-language-support")>()),
  configureThemeTypeScript: vi.fn(),
  disposeThemeWorkspaceModels: vi.fn(),
  ensureThemeWorkspaceModels: vi.fn(),
  registerTailwindCompletionProvider: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("./editor-code-formatter", () => ({
  formatEditorCode: vi.fn(async (content: string) => content),
}));

vi.mock("@/lib/storefront/editor/preview-protocol", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  postEditorToPreviewMessage: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({
    to,
    children,
    ...rest
  }: {
    to?: string;
    children?: React.ReactNode;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const heroFile: StorefrontThemeFileDTO = {
  id: "file-hero",
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path: FILE_PATH,
  content: ORIGINAL,
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-10-11T00:00:00.000Z",
  updatedAt: "2026-10-11T00:00:00.000Z",
} as StorefrontThemeFileDTO;

const context = {
  previewChannel: {
    editorOrigin: "http://localhost:3000",
    sessionId: PREVIEW_SESSION,
  },
  storefront: {
    id: "storefront-1",
    name: "Store",
    domain: null,
    status: "active",
  },
  theme: { id: "theme-1", name: "Theme", sourceGeneration: 1 },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      document: {
        version: 1,
        sections: [{ id: "hero", type: "hero", props: { heading: "Welcome" } }],
      },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

const DEFAULT_SEARCH = {
  template: "index",
  templateId: "template-1",
  routePath: "/about",
  viewport: "mobile",
} as StorefrontThemeEditorSearch;

const THEME_FILES_DATA = {
  files: [heroFile],
  tree: [
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: [
        {
          name: "components",
          path: "src/components",
          isDirectory: true,
          children: [{ name: "Hero.tsx", path: FILE_PATH, isDirectory: false }],
        },
      ],
    },
  ],
  sourceGeneration: 1,
  latestPublishedRevision: null,
};

const frame = () => document.querySelector("iframe");

/**
 * Whether the preview is paused, as the editor's own lifecycle line says it.
 * The page stays on screen through a pause (visual-editor-shell-preview-
 * held-frame.test.tsx), so nothing on screen says so.
 */
const paused = () =>
  vi
    .mocked(console.info)
    .mock.calls.map(([line]) => String(line))
    .filter((line) => line.startsWith("[preview-lifecycle] "))
    .at(-1)
    ?.startsWith("[preview-lifecycle] paused") === true;

/** The author back at the editor: what a person's own pointer does. */
const wakeListeners = new Set<(event: Event) => void>();
async function authorReturns() {
  act(() => {
    for (const listener of [...wakeListeners])
      listener({ isTrusted: true, type: "pointermove" } as Event);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  });
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

function frameReady(targetFrame = frame()) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "morph:storefront-preview-ready",
          servedInstance: {
            kind: "known",
            instance: { session: SESSION_A, serial: 1 },
          },
          previewSession: PREVIEW_SESSION,
          capabilities: ["selection-field-section", "section-presentation-ack-v1"],
        },
        origin: PREVIEW_ORIGIN,
        source: targetFrame?.contentWindow ?? null,
      }),
    );
  });
}

function answerHeartbeat(current: HTMLIFrameElement | undefined) {
  const pings = vi
    .mocked(postEditorToPreviewMessage)
    .mock.calls.map(
      ([, message]) => message as { type: string; heartbeatId?: number },
    )
    .filter((message) => message.type === "morph:storefront-preview-ping");
  const latest = pings.at(-1);
  if (!latest || !current) return;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "morph:storefront-preview-pong",
          heartbeatId: latest.heartbeatId,
          previewSession: PREVIEW_SESSION,
        },
        origin: PREVIEW_ORIGIN,
        source: current.contentWindow,
      }),
    );
  });
}

function dispatchIframeMessage(
  data: Record<string, unknown>,
  options?: { origin?: string; source?: Window | null },
) {
  const current = frame();
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin: options?.origin ?? PREVIEW_ORIGIN,
        source: options && "source" in options ? options.source : (current?.contentWindow ?? null),
      }),
    );
  });
}

async function advanceWithHeartbeats(totalMs: number, stepMs = 5_000) {
  let remaining = totalMs;
  while (remaining > 0) {
    const delta = Math.min(remaining, stepMs);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delta);
    });
    // The newest page: one kept on screen through a pause is not asked.
    answerHeartbeat([...document.querySelectorAll("iframe")].at(-1));
    remaining -= delta;
  }
}

function renderShell(
  search: StorefrontThemeEditorSearch = DEFAULT_SEARCH,
  onSearchChange: ReturnType<typeof vi.fn> = vi.fn(),
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: true,
      message: "Live Preview server ready",
      data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
    } as never,
  );
  client.setQueryData(
    storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
    THEME_FILES_DATA as never,
  );
  const view = render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={search}
        onSearchChange={onSearchChange}
      />
    </QueryClientProvider>,
  );
  return { ...view, client, onSearchChange };
}

async function mountReadyPreview(search?: StorefrontThemeEditorSearch) {
  const baseTime = Date.now();
  vi.useFakeTimers({
    now: baseTime,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const onSearchChange = vi.fn();
  const rendered = renderShell(search, onSearchChange);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  });
  expect(frame()).not.toBeNull();
  frameReady(frame());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  });
  vi.mocked(touchThemePreviewServer).mockClear();
  vi.mocked(startThemePreviewServer).mockClear();
  vi.mocked(stopThemePreviewServer).mockClear();
  return { ...rendered, baseTime };
}

beforeEach(() => {
  setVisibilityState("visible");
  useThemeWorkspaceStore.setState({ workspaces: {} });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: context,
  });
  vi.mocked(startThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server ready",
    data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
  } as never);
  vi.mocked(stopThemePreviewServer).mockResolvedValue({
    success: true,
    message: "stopped",
    data: null,
  } as never);
  vi.mocked(applyThemePreviewFiles).mockImplementation((async (request: {
    data: { files: { path: string }[] };
  }) => ({
    success: true,
    message: "Live Preview files written",
    data: {
      previewId: "preview-1",
      changed: [],
      unchanged: request.data.files.map((file) => file.path),
      skipped: [],
      servedInstance: { session: SESSION_A, serial: 1 },
    },
  })) as never);
  vi.mocked(touchThemePreviewServer).mockImplementation((async () => ({
    success: true,
    message: "Live Preview server checked",
    data: {
      previewId: "preview-1",
      serving: true,
      servedInstance: { session: SESSION_A, serial: 1 },
    },
  })) as never);
  vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
    success: true,
    message: "ok",
    data: THEME_FILES_DATA,
  } as never);
  vi.mocked(saveStorefrontThemeFile).mockReturnValue(
    new Promise(() => {}) as never,
  );
  vi.spyOn(console, "info").mockImplementation(() => {});
  wakeListeners.clear();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      if (type === "pointermove" && typeof listener === "function")
        wakeListeners.add(listener as (event: Event) => void);
      add(type, listener as EventListener, options as AddEventListenerOptions);
    },
  );
  vi.spyOn(window, "removeEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      wakeListeners.delete(listener as (event: Event) => void);
      remove(type, listener as EventListener, options as EventListenerOptions);
    },
  );
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
});

afterEach(() => {
  vi.useRealTimers();
  setVisibilityState("visible");
  vi.restoreAllMocks();
});

describe("VisualEditorShell Live Preview idle protection", () => {
  it("pauses after 15 minutes of foreground inactivity, stops renewal, and never calls stop", async () => {
    await mountReadyPreview();

    await advanceWithHeartbeats(PREVIEW_IDLE_FOREGROUND_MS - 15_000);
    expect(frame()).not.toBeNull();
    expect(paused()).toBe(false);
    const renewalsBeforePause = vi.mocked(touchThemePreviewServer).mock.calls.length;
    expect(renewalsBeforePause).toBeGreaterThan(0);

    await advanceWithHeartbeats(15_000);
    expect(paused()).toBe(true);
    expect(screen.queryAllByText(/Preview syncing\./)).toHaveLength(0);
    expect(screen.getAllByText("The preview is paused. Resume it to edit content.").length).toBeGreaterThan(0);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(stopThemePreviewServer).not.toHaveBeenCalled();

    // No renewal fires after pause.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(vi.mocked(touchThemePreviewServer).mock.calls.length).toBe(
      renewalsBeforePause,
    );
  });

  it("stops renewal during a short background switch without unmounting the iframe", async () => {
    await mountReadyPreview();
    const initialFrame = frame();

    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await advanceWithHeartbeats(PREVIEW_IDLE_BACKGROUND_MS - 30_000);
    expect(touchThemePreviewServer).not.toHaveBeenCalled();
    expect(frame()).toBe(initialFrame);
    expect(paused()).toBe(false);

    setVisibilityState("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(frame()).toBe(initialFrame);
    expect(paused()).toBe(false);
    expect(stopThemePreviewServer).not.toHaveBeenCalled();

    // Renewal resumes cleanly on the next 60s interval.
    await advanceWithHeartbeats(60_000);
    expect(touchThemePreviewServer).toHaveBeenCalledTimes(1);
  });

  it("catches delayed background timers via wall-clock time on visibilitychange, pageshow, and focus", async () => {
    for (const wakeEvent of ["visibilitychange", "pageshow", "focus"] as const) {
      const mounted = await mountReadyPreview();

      setVisibilityState("hidden");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      // Jump wall-clock time past the 5-minute threshold without firing timers.
      vi.setSystemTime(mounted.baseTime + PREVIEW_IDLE_BACKGROUND_MS + 1_000);
      setVisibilityState("visible");
      act(() => {
        if (wakeEvent === "visibilitychange") {
          document.dispatchEvent(new Event("visibilitychange"));
        } else {
          window.dispatchEvent(new Event(wakeEvent));
        }
      });

      // The pause is only noticed with the author here: it wakes at once.
      const phases = vi
        .mocked(console.info)
        .mock.calls.map(([line]) => String(line))
        .filter((line) => line.startsWith("[preview-lifecycle] "));
      expect(phases.at(-1)).toContain("[preview-lifecycle] reconnecting");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
      expect(touchThemePreviewServer).not.toHaveBeenCalled();
      expect(stopThemePreviewServer).not.toHaveBeenCalled();

      mounted.unmount();
      vi.useRealTimers();
    }
  });

  it("counts trusted editor input and verified iframe activity, while ignoring untrusted or spoofed events", async () => {
    const pointerDownListeners: Array<(event: Event) => void> = [];
    const originalAddEventListener = window.addEventListener.bind(window);
    const addListenerSpy = vi
      .spyOn(window, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (String(type) === "pointerdown" && typeof listener === "function") {
          pointerDownListeners.push(listener as (event: Event) => void);
        }
        originalAddEventListener(type, listener, options);
      });
    await mountReadyPreview();

    // Advance 10 minutes; untrusted events and scroll must NOT reset idle.
    await advanceWithHeartbeats(10 * 60_000);
    act(() => {
      window.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      window.dispatchEvent(new Event("scroll"));
    });
    dispatchIframeMessage(
      {
        type: "morph:storefront-preview-user-activity",
        previewSession: PREVIEW_SESSION,
      },
      { origin: "https://evil.example" },
    );
    dispatchIframeMessage({
      type: "morph:storefront-preview-user-activity",
      previewSession: "wrong-session",
    });

    await advanceWithHeartbeats(5 * 60_000);
    expect(paused()).toBe(true);

    // Resume and verify trusted editor pointerdown resets the 15m timer.
    pointerDownListeners.length = 0;
    await authorReturns();
    frameReady([...document.querySelectorAll("iframe")].at(-1));
    // The new page takes the old one's place.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(pointerDownListeners.length).toBeGreaterThan(0);

    await advanceWithHeartbeats(10 * 60_000);
    act(() => {
      for (const listener of pointerDownListeners) {
        listener({ isTrusted: true } as Event);
      }
    });
    await advanceWithHeartbeats(10 * 60_000);
    expect(paused()).toBe(false);
    expect(frame()).not.toBeNull();

    // Verified iframe user-activity also resets the 15m timer.
    dispatchIframeMessage({
      type: "morph:storefront-preview-user-activity",
      previewSession: PREVIEW_SESSION,
    });
    await advanceWithHeartbeats(10 * 60_000);
    expect(paused()).toBe(false);
    expect(frame()).not.toBeNull();

    // Noticed at the next check, up to its interval later.
    await advanceWithHeartbeats(5 * 60_000 + 15_000);
    expect(paused()).toBe(true);
    addListenerSpy.mockRestore();
  });

  it("does not discard an inline edit when the tab is hidden past the deadline", async () => {
    await mountReadyPreview();
    const editing = (value: boolean) => dispatchIframeMessage({
      type: "morph:storefront-preview-inline-text-editing",
      previewSession: PREVIEW_SESSION,
      editing: value,
    });
    editing(true);
    const current = frame();
    setVisibilityState("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await advanceWithHeartbeats(PREVIEW_IDLE_BACKGROUND_MS + 30_000);
    expect(frame()).toBe(current);
    expect(paused()).toBe(false);
    expect(touchThemePreviewServer).not.toHaveBeenCalled();
    editing(false);
    await advanceWithHeartbeats(15_000);
    expect(paused()).toBe(true);
    expect(stopThemePreviewServer).not.toHaveBeenCalled();
  });

  it("defers foreground idle pause during inline editing and IME composition", async () => {
    await mountReadyPreview();

    dispatchIframeMessage({
      type: "morph:storefront-preview-inline-text-editing",
      previewSession: PREVIEW_SESSION,
      editing: true,
    });
    await advanceWithHeartbeats(PREVIEW_IDLE_FOREGROUND_MS + 60_000);
    expect(paused()).toBe(false);
    expect(frame()).not.toBeNull();

    dispatchIframeMessage({
      type: "morph:storefront-preview-inline-text-editing",
      previewSession: PREVIEW_SESSION,
      editing: false,
    });
    act(() => {
      window.dispatchEvent(new Event("compositionstart"));
    });
    await advanceWithHeartbeats(30_000);
    expect(paused()).toBe(false);

    act(() => {
      window.dispatchEvent(new Event("compositionend"));
    });
    await advanceWithHeartbeats(15_000);
    expect(paused()).toBe(true);
  });

  it("ignores stale renewal responses arriving after pause", async () => {
    let resolveTouch: ((value: unknown) => void) | null = null;
    vi.mocked(touchThemePreviewServer).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTouch = resolve;
        }) as never,
    );
    await mountReadyPreview();

    await advanceWithHeartbeats(60_000);
    expect(touchThemePreviewServer).toHaveBeenCalledTimes(1);

    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advanceWithHeartbeats(PREVIEW_IDLE_BACKGROUND_MS);
    expect(paused()).toBe(true);

    await act(async () => {
      resolveTouch?.({
        success: true,
        message: "gone",
        data: { previewId: "preview-1", serving: false },
      });
      await Promise.resolve();
    });
    expect(paused()).toBe(true);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("refuses to wake the preview when signed out", async () => {
    await mountReadyPreview();

    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advanceWithHeartbeats(PREVIEW_IDLE_BACKGROUND_MS + 30_000);
    expect(paused()).toBe(true);

    act(() => {
      useEditorWriteGateStore
        .getState()
        .pause(
          { storefrontId: "storefront-1", themeId: "theme-1" },
          "AUTH_REQUIRED",
          "theme",
        );
    });

    setVisibilityState("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Resume preview" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByTestId("preview-idle-paused")).toBeTruthy();
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(frame()).toBeNull();
  });

  it("preserves unsaved drafts, route, device, and zoom, and mounts one iframe and one renewal timer on resume", async () => {
    const mounted = await mountReadyPreview({
      template: "index",
      templateId: "template-1",
      routePath: "/about",
      viewport: "mobile",
    });

    const draftContent = `${ORIGINAL}// unsaved draft\n`;
    act(() => {
      useThemeWorkspaceStore
        .getState()
        .hydrateFromQuery("storefront-1", "theme-1", [heroFile], 1);
      useThemeWorkspaceStore
        .getState()
        .updateLocalContent(FILE_PATH, draftContent, {
          storefrontId: "storefront-1",
          themeId: "theme-1",
        });
    });

    const canvasScaleBefore =
      document
        .querySelector('[style*="--morph-canvas-scale"]')
        ?.getAttribute("style") ?? null;
    expect(canvasScaleBefore).not.toBeNull();
    const mobileButtonBefore = document.querySelector(
      'button[aria-label*="Mobile"]',
    );
    expect(mobileButtonBefore?.getAttribute("aria-pressed")).toBe("true");

    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.setSystemTime(mounted.baseTime + PREVIEW_IDLE_BACKGROUND_MS + 1_000);
    setVisibilityState("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    // Back at the editor: it wakes by itself.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });

    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    // The page kept on screen, and the one that will take its place.
    const iframes = document.querySelectorAll("iframe");
    expect(iframes).toHaveLength(2);
    expect(iframes[1]?.getAttribute("src") ?? "").toContain(
      `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
    );
    expect(mounted.onSearchChange).not.toHaveBeenCalled();
    expect(
      useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles("storefront-1", "theme-1")[FILE_PATH]?.localContent,
    ).toBe(draftContent);
    expect(
      document
        .querySelector('[style*="--morph-canvas-scale"]')
        ?.getAttribute("style") ?? null,
    ).toBe(canvasScaleBefore);
    expect(
      document
        .querySelector('button[aria-label*="Mobile"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    frameReady(iframes[1]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    vi.mocked(touchThemePreviewServer).mockClear();
    await advanceWithHeartbeats(60_000);
    expect([...document.querySelectorAll("iframe")]).toEqual([iframes[1]]);
    expect(touchThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(stopThemePreviewServer).not.toHaveBeenCalled();
  });
});
