import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import {
  applyThemePreviewFiles,
  startThemePreviewServer,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  PREVIEW_IDLE_BACKGROUND_MS,
  PREVIEW_IDLE_FOREGROUND_MS,
} from "./preview-idle-guard";
import { VisualEditorShell } from "./visual-editor-shell";

/**
 * An idle pause the author does not see: the page they had stays on screen
 * while the preview is stopped and started again, and the new page takes its
 * place only once it is ready.
 */

const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_URL = `${PREVIEW_ORIGIN}/store/1/themes/1/preview`;
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const INSTANCE = {
  session: "aaaaaaaa-1111-4111-8111-111111111111",
  serial: 1,
};

const getThemeEditor = vi.hoisted(() => vi.fn());
const updateSectionProps = vi.hoisted(() =>
  vi.fn(() => new Promise<never>(() => {})),
);

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getStorefrontThemeEditor: getThemeEditor,
    updateStorefrontThemeSectionProps: updateSectionProps,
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
        sections: [
          { id: "hero", type: "hero", props: { heading: "Welcome" } },
          { id: "story", type: "story", props: { heading: "Story" } },
        ],
      },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

const SEARCH = {
  template: "index",
  templateId: "template-1",
  viewport: "mobile",
} as StorefrontThemeEditorSearch;

const HERO = {
  id: "file-hero",
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path: "src/components/Hero.tsx",
  content: `export const contentFields = {
  heading: { type: "text", label: "Heading" },
};
export function Hero({ heading = "Welcome" }) {
  return <section><h1 data-morph-node="heading">{heading}</h1></section>;
}`,
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-12-23T00:00:00.000Z",
  updatedAt: "2026-12-23T00:00:00.000Z",
};
const FILES = {
  files: [HERO],
  tree: [{ name: "Hero.tsx", path: HERO.path, isDirectory: false }],
  sourceGeneration: 1,
  latestPublishedRevision: null,
};

const frames = () => [...document.querySelectorAll("iframe")];
const notice = () => screen.queryByTestId("preview-idle-paused");
const waking = () => screen.queryByTestId("preview-reconnecting");

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** One document per frame, named in all it says, as a current page does. */
const documents = new WeakMap<HTMLIFrameElement, string>();

function fromFrame(target: HTMLIFrameElement, data: Record<string, unknown>) {
  const previewDocument =
    documents.get(target) ?? crypto.randomUUID().replaceAll("-", "");
  documents.set(target, previewDocument);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { previewSession: PREVIEW_SESSION, previewDocument, ...data },
        origin: PREVIEW_ORIGIN,
        source: target.contentWindow,
      }),
    );
  });
}

/** The page answers the editor's latest ping. */
function answerPing(target: HTMLIFrameElement | undefined) {
  const ping = vi
    .mocked(postEditorToPreviewMessage)
    .mock.calls.map(([, message]) => message)
    .filter((message) => message.type === "morph:storefront-preview-ping")
    .at(-1);
  if (target && ping?.type === "morph:storefront-preview-ping")
    fromFrame(target, {
      type: "morph:storefront-preview-pong",
      heartbeatId: ping.heartbeatId,
    });
}

function frameReady(target: HTMLIFrameElement) {
  fromFrame(target, {
    type: "morph:storefront-preview-ready",
    servedInstance: { kind: "known", instance: INSTANCE },
    capabilities: ["selection-field-section", "section-presentation-ack-v1"],
  });
  // The editor asks who is active in the frame before it takes a ready.
  answerPing(target);
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.resolve();
  });
}

/** Lets `ms` pass with the page answering the editor's pings, as a live one does. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 5_000) {
    await settle(Math.min(left, 5_000));
    answerPing(frames().at(-1));
  }
}

/** Window listeners of the editor, to hand them an event a person made. */
const listeners = new Map<string, Set<(event: Event) => void>>();
function person(type: string) {
  act(() => {
    for (const listener of [...(listeners.get(type) ?? [])])
      listener({
        isTrusted: true,
        type,
        key: "a",
        target: document.body,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as Event);
  });
}

async function openReady() {
  vi.useFakeTimers({
    now: Date.now(),
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    { success: true, message: "ready", data: { url: PREVIEW_URL } } as never,
  );
  client.setQueryData(
    storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
    FILES as never,
  );
  const onSearchChange = vi.fn();
  const shell = (search: StorefrontThemeEditorSearch) => (
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={search}
        onSearchChange={onSearchChange}
      />
    </QueryClientProvider>
  );
  const view = render(shell(SEARCH));
  await settle();
  const first = frames()[0]!;
  frameReady(first);
  await settle();
  vi.mocked(startThemePreviewServer).mockClear();
  return {
    first,
    onSearchChange,
    show: (search: StorefrontThemeEditorSearch) => view.rerender(shell(search)),
  };
}

/** A start whose answer the test gives. */
function heldStart() {
  let answer!: (value: unknown) => void;
  vi.mocked(startThemePreviewServer).mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }) as never,
  );
  return async (value: unknown) => {
    answer(value);
    await settle();
  };
}

const STARTED = { success: true, message: "ready", data: { url: PREVIEW_URL } };

beforeEach(() => {
  setVisibility("visible");
  listeners.clear();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      if (typeof listener === "function") {
        const known = listeners.get(type) ?? new Set();
        known.add(listener as (event: Event) => void);
        listeners.set(type, known);
      }
      add(type, listener as EventListener, options as AddEventListenerOptions);
    },
  );
  vi.spyOn(window, "removeEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      listeners.get(type)?.delete(listener as (event: Event) => void);
      remove(type, listener as EventListener, options as EventListenerOptions);
    },
  );
  useThemeWorkspaceStore.setState({ workspaces: {} });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: context,
  });
  vi.mocked(startThemePreviewServer).mockResolvedValue(STARTED as never);
  vi.mocked(applyThemePreviewFiles).mockResolvedValue({
    success: true,
    message: "written",
    data: {
      previewId: "preview-1",
      changed: [],
      unchanged: [],
      skipped: [],
      servedInstance: INSTANCE,
    },
  } as never);
  vi.mocked(touchThemePreviewServer).mockResolvedValue({
    success: true,
    message: "checked",
    data: { previewId: "preview-1", serving: true, servedInstance: INSTANCE },
  } as never);
  vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
    success: true,
    message: "ok",
    data: FILES,
  } as never);
  for (const kind of ["error", "info", "success", "warning"] as const)
    vi.spyOn(toast, kind).mockImplementation(() => "");
});

afterEach(() => {
  vi.useRealTimers();
  setVisibility("visible");
  vi.restoreAllMocks();
});

describe("VisualEditorShell keeps the page on screen through an idle pause", () => {
  it("pauses with the same page on screen and starts nothing until the author is back", async () => {
    const { first } = await openReady();
    const src = first.getAttribute("src");
    await pass(PREVIEW_IDLE_FOREGROUND_MS);

    expect(frames()).toEqual([first]);
    expect(first.getAttribute("src")).toBe(src);
    expect(notice()).toBeNull();
    vi.mocked(touchThemePreviewServer).mockClear();
    await settle(10 * 60_000);
    // The container is left to stop: nothing renews it, nothing starts it.
    expect(touchThemePreviewServer).not.toHaveBeenCalled();
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(frames()).toEqual([first]);
  });

  it.each(["pointermove", "keydown", "wheel"])(
    "wakes by itself on %s, and swaps the pages only when the new one is ready",
    async (type) => {
      const { first } = await openReady();
      await pass(PREVIEW_IDLE_FOREGROUND_MS);
      const answer = heldStart();
      const shield = () => screen.queryByTestId("preview-held-shield");
      expect(
        shield(),
        "a pointer over the page reaches the editor",
      ).not.toBeNull();

      person(type);
      await settle();
      expect(shield(), "and then the page again").toBeNull();
      expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
      expect(frames()).toEqual([first]);
      expect(waking()).not.toBeNull();

      await answer(STARTED);
      expect(frames()).toHaveLength(2);
      // The element is the same one: moved or made again, it would reload.
      expect(frames()[0]).toBe(first);
      const next = frames()[1]!;
      expect(next.className).toContain("opacity-0");
      expect(first.className).not.toContain("opacity-0");

      frameReady(next);
      await settle(3_000);
      expect(frames()).toEqual([next]);
      expect(next.className).not.toContain("opacity-0");
      expect(waking()).toBeNull();
      expect(notice()).toBeNull();
    },
  );

  it("wakes when the author comes back to the tab", async () => {
    const { first } = await openReady();
    setVisibility("hidden");
    await settle(PREVIEW_IDLE_BACKGROUND_MS + 60_000);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(frames()).toEqual([first]);

    setVisibility("visible");
    await settle();
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frames()[0]).toBe(first);
  });

  it("wakes when the pause is only noticed on the way back", async () => {
    // A background tab's timers can be held back past the deadline.
    const { first } = await openReady();
    setVisibility("hidden");
    vi.setSystemTime(Date.now() + PREVIEW_IDLE_BACKGROUND_MS + 1_000);
    setVisibility("visible");
    await settle();
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frames()[0]).toBe(first);
  });

  it("wakes on a click in the page itself and selects the section clicked", async () => {
    const { first, onSearchChange } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    heldStart();

    fromFrame(first, { type: "morph:storefront-preview-user-activity" });
    await settle();
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);

    fromFrame(first, {
      type: "morph:storefront-preview-select-section",
      sectionId: "story",
      componentType: "h2",
      kind: "heading",
      sourceFilePath: null,
      previewBoundary: null,
      elementKey: null,
      fieldKey: "heading",
      field: "heading",
      fieldPath: "heading",
      descendantFields: [],
      tagName: "h2",
      role: null,
      inputType: null,
      styleRevision: 0,
      className: "",
      isSection: false,
      inspectorOverride: null,
      computedStyle: null,
      parentComputedStyle: null,
      sectionComputedStyle: null,
      documentRect: null,
      selectionRevision: 1,
    });
    expect(onSearchChange).toHaveBeenCalledWith({ section: "story" });
  });

  it("keeps what is typed in the panel meanwhile, and shows it in the new page", async () => {
    const { first } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    const answer = heldStart();
    person("pointermove");
    await settle();

    fireEvent.click(screen.getAllByTitle("Select hero; drag to reorder")[0]!);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /^Content$/ }));
    await settle();
    const field = await vi.waitFor(() => screen.getByDisplayValue("Welcome"));
    fireEvent.input(field, { target: { value: "Typed while away" } });
    fireEvent.blur(field);
    await settle(5_000);
    expect(screen.getByDisplayValue("Typed while away")).toBeTruthy();

    vi.mocked(postEditorToPreviewMessage).mockClear();
    await answer(STARTED);
    const next = frames().at(-1)!;
    expect(next).not.toBe(first);
    frameReady(next);
    await settle();
    const route = vi
      .mocked(postEditorToPreviewMessage)
      .mock.calls.map(([, message]) => message)
      .filter(
        (message) => message.type === "morph:storefront-preview-set-route",
      )
      .at(-1);
    if (route?.type !== "morph:storefront-preview-set-route")
      throw new Error("the new page was not asked for its route");
    fromFrame(next, {
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/",
    });
    fromFrame(next, {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: route.routeRequestId,
      routePath: route.routePath ?? "/",
    });
    await settle(1_000);

    const typed = vi
      .mocked(postEditorToPreviewMessage)
      .mock.calls.filter(
        ([, message]) =>
          message.type === "morph:storefront-preview-update-section-props" &&
          message.sectionId === "hero" &&
          message.props?.heading === "Typed while away",
      );
    expect(typed.length).toBeGreaterThan(0);
    expect(typed.every(([target]) => target === next.contentWindow)).toBe(true);
    expect(screen.getByDisplayValue("Typed while away")).toBeTruthy();
  });

  it("does not let text be typed into a page that is about to go", async () => {
    const { first } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    vi.mocked(postEditorToPreviewMessage).mockClear();
    fromFrame(first, {
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    expect(
      vi
        .mocked(postEditorToPreviewMessage)
        .mock.calls.filter(([target]) => target === first.contentWindow)
        .map(([, message]) => message),
    ).toContainEqual(
      expect.objectContaining({
        type: "morph:storefront-preview-finish-inline-text",
        commit: false,
      }),
    );
  });

  it("lets the old page go, and says why, when the preview cannot start", async () => {
    await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    vi.mocked(startThemePreviewServer).mockResolvedValue({
      success: false,
      message: "No capacity",
      data: null,
    } as never);
    person("pointermove");
    await settle(1_000);
    expect(frames()).toEqual([]);
    expect(screen.getByText(/No capacity/)).toBeTruthy();
  });

  it("does not wake for someone signed out, and shows the way back", async () => {
    const { first } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    act(() => {
      useEditorWriteGateStore
        .getState()
        .pause(
          { storefrontId: "storefront-1", themeId: "theme-1" },
          "AUTH_REQUIRED",
          "theme",
        );
    });
    person("pointermove");
    await settle(1_000);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(notice()).not.toBeNull();
    expect(frames()).not.toContain(first);
  });

  it("never shows another page's picture: a page change drops the old one", async () => {
    const { first, show } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    heldStart();
    person("pointermove");
    await settle();
    expect(frames()).toEqual([first]);
    show({ ...SEARCH, routePath: "/about" });
    await settle();
    expect(frames()).not.toContain(first);
  });

  it("drops the old page if it goes anywhere by itself", async () => {
    const { first } = await openReady();
    await pass(PREVIEW_IDLE_FOREGROUND_MS);
    act(() => {
      first.dispatchEvent(new Event("load"));
    });
    expect(frames()).toEqual([]);
    expect(notice()).not.toBeNull();
  });
});
