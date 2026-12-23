import { openRailPanel } from "./editor-panel-rail.test-helper";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { INSTANCE_REPLAY_CONFIRM_TIMEOUT_MS } from "@/lib/storefront/editor/preview-instance-content";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import { livePreviewPlatformFiles } from "@/lib/test-utils/live-preview-render";
import {
  answerFramePings,
  disablePresentationAcks,
  enablePresentationAcks,
  frameEnvelope,
  LIVE_FRAME_CAPABILITIES,
  modelCurrentBridge,
  reloadFrameDocument,
} from "@/lib/test-utils/preview-frame-handshake";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import {
  applyThemePreviewFiles,
  confirmThemePreviewContent,
  probeThemePreviewAddress,
  startThemePreviewServer,
  syncThemePreviewContent,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import { VisualEditorShell } from "./visual-editor-shell";

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER = { id: "user-1", name: "Owner", email: "owner@morph.test" };

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());
const saveThemeFile = vi.hoisted(() => vi.fn());
const createThemePage = vi.hoisted(() => vi.fn());
const syncAddedPage = vi.hoisted(() => vi.fn());
const deleteThemePage = vi.hoisted(() => vi.fn());
const getThemeFile = vi.hoisted(() => vi.fn());
const getSession = vi.hoisted(() => vi.fn());
const readRouteBindings = vi.hoisted(() => vi.fn());
const ensureRouteTemplate = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    updateStorefrontThemeSectionProps: updateSectionProps,
    getStorefrontThemeEditor: getThemeEditor,
    readThemeRouteBindings: readRouteBindings,
    ensureStorefrontThemeRouteTemplate: ensureRouteTemplate,
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    listStorefrontThemeFiles: vi.fn(),
    saveStorefrontThemeFile: saveThemeFile,
    createStorefrontThemePage: createThemePage,
    syncAddedPagePreview: syncAddedPage,
    deleteStorefrontThemePage: deleteThemePage,
    getStorefrontThemeFile: getThemeFile,
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    startThemePreviewServer: vi.fn(),
    applyThemePreviewFiles: vi.fn(),
    touchThemePreviewServer: vi.fn(),
    probeThemePreviewAddress: vi.fn(),
    syncThemePreviewContent: vi.fn(),
    confirmThemePreviewContent: vi.fn(),
  }),
);
vi.mock(
  "@/server/storefront/storefront-preview-media.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    signThemePreviewMedia: vi.fn(),
  }),
);
vi.mock("@/server/auth/getSession", () => ({ getSession }));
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
vi.mock("@monaco-editor/react", () => ({
  default: () => <textarea aria-label="Code editor" readOnly value="" />,
}));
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

const ROUTE_PATH = "/";
const ROUTE_FILE = "src/routes/index.tsx";
const HOME_SOURCE = `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/")({ component: HomeRoute });
function HomeRoute() {
  return <main />;
}
`;

const file = (path: string, content: string, version = 1) => ({
  id: `file-${path}`,
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path,
  content,
  mimeType: "text/typescript",
  isEntry: false,
  version,
  createdAt: "2026-10-31T00:00:00.000Z",
  updatedAt: "2026-10-31T00:00:00.000Z",
});

const FILES = [
  file(
    "package.json",
    JSON.stringify({
      dependencies: {
        "@tanstack/react-router": "1.0.0",
        "@tanstack/react-start": "1.0.0",
      },
    }),
  ),
  file("src/router.tsx", "export const getRouter = () => null;\n"),
  ...livePreviewPlatformFiles().map((entry) =>
    file(entry.path, entry.content ?? ""),
  ),
  file(ROUTE_FILE, HOME_SOURCE),
];

const treeAt = (sourceGeneration: number, extraFiles: ReturnType<typeof file>[] = []) => {
  const allFiles = [...FILES, ...extraFiles];
  return {
    files: allFiles,
    tree: [
      {
        name: "src",
        path: "src",
        isDirectory: true,
        children: allFiles
          .filter((entry) => entry.path.startsWith("src/"))
          .map((entry) => ({
            name: entry.path.split("/").pop()!,
            path: entry.path,
            isDirectory: false,
          })),
      },
    ],
    sourceGeneration,
    latestPublishedRevision: null,
  };
};

const startContext = {
  previewChannel: { editorOrigin: EDITOR_ORIGIN, sessionId: PREVIEW_SESSION },
  storefront: {
    id: "storefront-1",
    name: "Store",
    domain: null,
    status: "active",
  },
  theme: {
    id: "theme-1",
    name: "Theme",
    sourceGeneration: 3,
    framework: "tanstack-start",
  },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      document: { version: 1, sections: [] },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

type Posted = {
  type: string;
  routeRequestId?: number;
  styleRevision?: number;
  fixedPage?: { added: boolean; routePath: string };
};

let log: Posted[] = [];
const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

/** Now on the frame's clock: time origin plus monotonic time. */
const frameNow = () => performance.timeOrigin + performance.now();

const currentWindow = () =>
  document.querySelector("iframe")?.contentWindow ?? null;

/**
 * A message from the frame on screen. A ready says when its document began
 * loading, as a current bridge does: now, unless the test names a time
 * (`documentStartedAt: null` for a bridge that names none).
 */
function fromPreview(message: Record<string, unknown>) {
  const { documentStartedAt, ...rest } = message;
  const data =
    message.type !== "morph:storefront-preview-ready"
      ? message
      : documentStartedAt === null
        ? rest
        : { ...rest, documentStartedAt: documentStartedAt ?? frameNow() };
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: frameEnvelope({ ...data, previewSession: PREVIEW_SESSION }),
        origin: PREVIEW_ORIGIN,
        source: currentWindow(),
      }),
    );
  });
  answerFramePings({ origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION });
}

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

type SyncAsked = {
  opId: string;
  attempt: number;
  routePath: string;
  sourcePath: string;
  sourceGeneration: number;
};
/** What the last preview sync was asked for. */
const lastSyncAsked = () =>
  (syncAddedPage.mock.calls.at(-1)?.[0] as { data: SyncAsked }).data;
/** A preview sync's answer to what it was asked, with `previewSync` as its outcome. */
const syncAnswer = (asked: SyncAsked, previewSync: unknown) => ({
  success: true,
  message: "Preview sync answered",
  data: {
    opId: asked.opId,
    attempt: asked.attempt,
    routePath: asked.routePath,
    sourcePath: asked.sourcePath,
    sourceGeneration: asked.sourceGeneration,
    previewSync,
  },
});
const PAGE_ADD_STORAGE_KEY = "morph:page-add-preview:storefront-1:theme-1";

const panel = () => {
  const label = screen
    .getAllByText(/^Pages$/i)
    .find((node) => node.closest("aside") !== null);
  if (!label) throw new Error("Pages panel not found");
  return label.closest("aside") as HTMLElement;
};

async function mountWarmStartEditor(
  options: {
    /** The Theme files the editor loads, when not the ones at generation 3. */
    tree?: ReturnType<typeof treeAt>;
    /** Keeps what the mount itself asked the router for. */
    keepSearchCalls?: boolean;
    /**
     * The source generation the running preview's start served, when not
     * the one the editor loads the Theme at.
     */
    startGeneration?: number;
    /** The page the editor is on when it mounts, when not the home page. */
    routePath?: string;
    /** Leaves the Theme files to be read by the editor's own request. */
    withoutTree?: boolean;
    /**
     * The source generation a start asked for from here on serves, when not
     * the one the running preview's start served.
     */
    nextStartGeneration?: number;
    /** The running preview's start states no generation (an older Worker). */
    withoutStartGeneration?: boolean;
    /** What the editor loads, when not a Theme with a home page alone. */
    context?: StorefrontThemeEditorDTO;
    /**
     * The frame names what it can do on ready, as a current bridge does, and
     * answers each section presentation it is sent.
     */
    liveFrame?: boolean;
  } = {},
) {
  modelCurrentBridge();
  const serverData = {
    kind: "cloudflare-sandbox",
    previewRuntime: "start",
    attemptId: "server-attempt-1",
    timings: { reusedProcess: true },
    ...(options.withoutStartGeneration
      ? {}
      : {
          sourceGeneration:
            options.startGeneration ??
            (options.tree ?? treeAt(3)).sourceGeneration,
        }),
  };
  vi.mocked(startThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server ready",
    data: {
      url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
      ...serverData,
      ...(options.nextStartGeneration !== undefined
        ? { sourceGeneration: options.nextStartGeneration }
        : {}),
    },
  } as never);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: true,
      message: "Live Preview server ready",
      data: {
        url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
        ...serverData,
      },
    } as never,
  );
  if (!options.withoutTree) {
    client.setQueryData(
      storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
      (options.tree ?? treeAt(3)) as never,
    );
  }
  const onSearchChange = vi.fn();
  const shellAt = (routePath: string) => (
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={options.context ?? startContext}
        search={
          {
            template: "index",
            templateId: "template-1",
            routePath,
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={onSearchChange}
        navigatingRoutePath={routePath}
        currentUser={OWNER}
      />
    </QueryClientProvider>
  );
  const mountedRoute = options.routePath ?? ROUTE_PATH;
  const { rerender } = render(shellAt(mountedRoute));
  openRailPanel("Pages");
  /** The router landed the editor on `routePath`, as the route would. */
  const openRoute = async (routePath: string) => {
    rerender(shellAt(routePath));
    await flush();
  };
  await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
  if (options.liveFrame) {
    enablePresentationAcks({ origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION });
  }
  fromPreview({
    type: "morph:storefront-preview-ready",
    ...(options.liveFrame ? { capabilities: [...LIVE_FRAME_CAPABILITIES] } : {}),
    servedInstance: {
      kind: "known",
      instance: { session: SESSION, serial: 1 },
    },
  });
  await flush();
  const routeRequest = log
    .filter((entry) => entry.type === "morph:storefront-preview-set-route")
    .at(-1);
  fromPreview({
    type: "morph:storefront-preview-route-applied",
    routeRequestId: routeRequest?.routeRequestId,
    routePath: mountedRoute,
  });
  fromPreview({
    type: "morph:storefront-preview-structure",
    nodes: [],
    routePath: mountedRoute,
  });
  await flush();
  vi.mocked(startThemePreviewServer).mockClear();
  if (!options.keepSearchCalls) onSearchChange.mockClear();
  log = [];
  return { onSearchChange, client, openRoute };
}

beforeEach(() => {
  log = [];
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(3, scope);
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockReset();
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: startContext,
  });
  getSession.mockReset();
  getSession.mockResolvedValue({ user: { id: OWNER.id } });
  getThemeFile.mockReset();
  getThemeFile.mockResolvedValue({
    success: true,
    message: "Theme file loaded",
    data: file(ROUTE_FILE, HOME_SOURCE, 1),
  });
  updateSectionProps.mockReset();
  ensureRouteTemplate.mockReset();
  readRouteBindings.mockReset();
  readRouteBindings.mockResolvedValue({
    success: false,
    message: "not read in this test",
    error: "ROUTE_BINDINGS_UNAVAILABLE",
  });
  saveThemeFile.mockReset();
  createThemePage.mockReset();
  // The fixtures below state a sync's outcome beside the create answer it
  // follows (`previewSync`). The editor reads it only from the sync's own
  // answer, which this gives; an add with none stated falls back.
  syncAddedPage.mockReset();
  syncAddedPage.mockImplementation(async ({ data }: { data: SyncAsked }) => {
    const created = (await createThemePage.mock.results.at(-1)?.value) as
      | { data?: { previewSync?: unknown } }
      | undefined;
    return syncAnswer(
      data,
      created?.data?.previewSync ?? {
        status: "fallback",
        reason: "preview-warm-fallback",
        syncMs: 1,
      },
    );
  });
  sessionStorage.clear();
  deleteThemePage.mockReset();
  vi.mocked(postEditorToPreviewMessage).mockReset();
  vi.mocked(postEditorToPreviewMessage).mockImplementation(
    (_target, message) => {
      log.push(message as Posted);
    },
  );
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.mocked(listStorefrontThemeFiles).mockReset();
  vi.mocked(listStorefrontThemeFiles).mockImplementation(
    async () => ({ success: true, message: "ok", data: treeAt(3) }) as never,
  );
  vi.mocked(startThemePreviewServer).mockReset();
  vi.mocked(touchThemePreviewServer).mockReset();
  vi.mocked(touchThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server checked",
    data: {
      previewId: "preview-1",
      serving: true,
      servedInstance: { session: SESSION, serial: 1 },
    },
  } as never);
  vi.mocked(applyThemePreviewFiles).mockReset();
  vi.mocked(syncThemePreviewContent).mockReset();
  vi.mocked(confirmThemePreviewContent).mockReset();
  vi.mocked(probeThemePreviewAddress).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("VisualEditorShell warm add-page delta", () => {
  it("applies warm add with one create and one preview sync, without a second startThemePreviewServer call, and navigates once the canvas confirms", async () => {
    const { onSearchChange } = await mountWarmStartEditor();
    const addedRoute = "/warm-added";
    const addedSource = "src/routes/warm-added.tsx";

    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: 4,
        pageWriteMs: 42,
        previewSync: {
          status: "applied",
          attemptId: "warm-attempt-1",
          sourceGeneration: 4,
          verifiedFixedPage: {
            routePath: addedRoute,
            added: true,
            sourceGeneration: 4,
          },
          timings: { reusedProcess: true },
          syncMs: 210,
        },
      },
    });

    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: addedRoute },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));

    await waitFor(() =>
      expect(
        log.some(
          (entry) =>
            entry.type === "morph:storefront-preview-theme-files-written" &&
            entry.fixedPage?.added === true &&
            entry.fixedPage?.routePath === addedRoute,
        ),
      ).toBe(true),
    );
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(createThemePage.mock.calls[0]![0]).toMatchObject({
      data: {
        routePath: addedRoute,
        expectedSourceGeneration: 3,
        warmPreviewSync: "separate",
      },
    });
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(lastSyncAsked()).toMatchObject({
      routePath: addedRoute,
      sourcePath: addedSource,
      sourceGeneration: 4,
      attempt: expect.any(Number),
      opId: (
        createThemePage.mock.calls[0]![0] as { data: { writeAttemptId: string } }
      ).data.writeAttemptId,
    });
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(onSearchChange).not.toHaveBeenCalled();

    const written = log
      .filter(
        (entry) => entry.type === "morph:storefront-preview-theme-files-written",
      )
      .at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: written.styleRevision,
      fixedPageApplied: true,
    });
    await flush();

    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath: addedRoute }),
      ),
    );
    expect(startThemePreviewServer).not.toHaveBeenCalled();
  });

  /** A warm add taken as far as the canvas confirming it and the switch being asked for. */
  async function warmAddConfirmed() {
    const { onSearchChange } = await mountWarmStartEditor();
    const addedRoute = "/warm-added";
    const addedSource = "src/routes/warm-added.tsx";
    const pageTimings = () =>
      vi
        .mocked(console.info)
        .mock.calls.filter(([label]) => label === "[preview-page-timing]")
        .map(([, json]) => JSON.parse(String(json)) as Record<string, unknown>);

    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: 4,
        pageWriteMs: 42,
        previewSync: {
          status: "applied",
          attemptId: "warm-attempt-1",
          sourceGeneration: 4,
          verifiedFixedPage: {
            routePath: addedRoute,
            added: true,
            sourceGeneration: 4,
          },
          timings: { reusedProcess: true },
          syncMs: 210,
        },
      },
    });

    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: addedRoute },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
    await waitFor(() =>
      expect(
        log.some(
          (entry) =>
            entry.type === "morph:storefront-preview-theme-files-written",
        ),
      ).toBe(true),
    );
    const written = log
      .filter(
        (entry) => entry.type === "morph:storefront-preview-theme-files-written",
      )
      .at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: written.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath: addedRoute }),
      ),
    );

    return { addedRoute, pageTimings };
  }

  it("logs when the frame first reports the added page, after the switch", async () => {
    const { addedRoute, pageTimings } = await warmAddConfirmed();

    // The route change is settled and the switch asked for; the frame has
    // not reported the page yet, so nothing claims it has.
    expect(pageTimings()).toHaveLength(1);
    expect(pageTimings()[0]).toMatchObject({ op: "add" });
    expect(pageTimings()[0]).not.toHaveProperty("structureReportedMs");
    // The page's path is the author's text: no timing line carries it.
    expect(pageTimings()[0]).not.toHaveProperty("routePath");

    // A report from the page the frame is still on is not the added page.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: ROUTE_PATH,
    });
    await flush();
    expect(pageTimings()).toHaveLength(1);

    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: addedRoute,
    });
    await flush();
    expect(pageTimings()).toHaveLength(2);
    const reported = pageTimings()[1]!;
    expect(reported).toMatchObject({
      op: "add",
      phase: "structure-reported",
    });
    expect(reported).not.toHaveProperty("routePath");
    expect(JSON.stringify(pageTimings())).not.toContain(addedRoute);
    expect(reported.appliedToStructureReportedMs).toEqual(expect.any(Number));
    expect(reported.structureReportedMs).toEqual(expect.any(Number));
    expect(reported.structureReportedMs as number).toBeGreaterThanOrEqual(
      reported.appliedToStructureReportedMs as number,
    );

    // Said once: a later report of the same page adds no line.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: addedRoute,
    });
    await flush();
    expect(pageTimings()).toHaveLength(2);
  });

  it("does not count the added page reported by a document loaded after the add", async () => {
    const { addedRoute, pageTimings } = await warmAddConfirmed();
    expect(pageTimings()).toHaveLength(1);

    // The frame loads a new document: its report is that document coming
    // up, not the kept one reaching the added page.
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: {
        kind: "known",
        instance: { session: SESSION, serial: 1 },
      },
    });
    await flush();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: addedRoute,
    });
    await flush();

    expect(pageTimings()).toHaveLength(1);
  });

  it("rejects late applied confirmation when a newer generation supersedes the warm add and triggers safe recovery without navigating to the stale route", async () => {
    const { onSearchChange } = await mountWarmStartEditor();
    const addedRoute = "/warm-raced";
    const addedSource = "src/routes/warm-raced.tsx";

    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: 4,
        pageWriteMs: 38,
        previewSync: {
          status: "applied",
          attemptId: "warm-attempt-race",
          sourceGeneration: 4,
          verifiedFixedPage: {
            routePath: addedRoute,
            added: true,
            sourceGeneration: 4,
          },
          timings: { reusedProcess: true },
          syncMs: 195,
        },
      },
    });

    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: addedRoute },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));

    await waitFor(() =>
      expect(
        log.some(
          (entry) =>
            entry.type === "morph:storefront-preview-theme-files-written" &&
            entry.fixedPage?.routePath === addedRoute,
        ),
      ).toBe(true),
    );
    expect(startThemePreviewServer).not.toHaveBeenCalled();

    // Another tab or newer write advances accepted sourceGeneration past 4 before
    // this frame finishes applying generation 4's HMR confirmation.
    act(() => {
      useThemeWorkspaceStore.getState().acceptRemoteGeneration(5, scope);
    });

    const written = log
      .filter(
        (entry) => entry.type === "morph:storefront-preview-theme-files-written",
      )
      .at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: written.styleRevision,
      fixedPageApplied: true,
    });
    await flush();

    expect(onSearchChange).not.toHaveBeenCalled();
    await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalledTimes(1));
  });

  it("keeps the committed page without re-creating it and recovers preview only when warm preview sync fails", async () => {
    await mountWarmStartEditor();
    const addedRoute = "/warm-failed";
    const addedSource = "src/routes/warm-failed.tsx";

    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: 4,
        pageWriteMs: 40,
        previewSync: {
          status: "failed",
          reason: "SSR_VERIFY_FAILED",
          syncMs: 300,
        },
      },
    });

    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: addedRoute },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));

    await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalledTimes(1));
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(
      useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(scope),
    ).toBe(4);
    expect(toast.success).toHaveBeenCalledWith(`Added ${addedRoute}`);
    expect(toast.warning).toHaveBeenCalledWith(
      "Page added, but Live Preview sync failed; retrying preview…",
    );
  });

  describe("commit-first page switch", () => {
    const addedRoute = "/commit-first";
    const addedSource = "src/routes/commit-first.tsx";
    const treeKey = () =>
      storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey;

    const appliedResponse = (generation = 4) => ({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: generation,
        file: file(addedSource, HOME_SOURCE, 1),
        pageWriteMs: 40,
        previewSync: {
          status: "applied",
          attemptId: "warm-attempt-commit-first",
          sourceGeneration: generation,
          verifiedFixedPage: {
            routePath: addedRoute,
            added: true,
            sourceGeneration: generation,
          },
          timings: { reusedProcess: true },
          syncMs: 200,
        },
      },
    });

    const submitAdd = () => {
      fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
      const dialog = screen.getByRole("dialog", { name: "Add page" });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
        target: { value: addedRoute },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
    };

    const confirmCanvas = async () => {
      await waitFor(() =>
        expect(
          log.some(
            (entry) =>
              entry.type === "morph:storefront-preview-theme-files-written" &&
              entry.fixedPage?.routePath === addedRoute,
          ),
        ).toBe(true),
      );
      const written = log
        .filter(
          (entry) =>
            entry.type === "morph:storefront-preview-theme-files-written",
        )
        .at(-1)!;
      fromPreview({
        type: "morph:storefront-preview-theme-files-applied",
        styleRevision: written.styleRevision,
        fixedPageApplied: true,
      });
      await flush();
    };

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const heldPaths = (client: QueryClient) =>
      (
        client.getQueryData(treeKey()) as
          | ReturnType<typeof treeAt>
          | undefined
      )?.files.map((entry) => entry.path) ?? [];
    const heldGeneration = (client: QueryClient) =>
      (client.getQueryData(treeKey()) as ReturnType<typeof treeAt> | undefined)
        ?.sourceGeneration;

    it("closes the dialog on submit, lists the page from the response and switches once the canvas confirms, while the full file list is still unread", async () => {
      const { onSearchChange, client } = await mountWarmStartEditor();
      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        () => new Promise(() => {}) as never,
      );
      const create = deferred<ReturnType<typeof appliedResponse>>();
      createThemePage.mockReturnValue(create.promise);

      submitAdd();
      // The dialog is gone and the sidebar says so before the server answers.
      expect(screen.queryByRole("dialog", { name: "Add page" })).toBeNull();
      expect(within(panel()).getByText("Adding…")).toBeTruthy();
      expect(heldPaths(client)).not.toContain(addedSource);

      create.resolve(appliedResponse());
      await confirmCanvas();

      expect(heldPaths(client)).toContain(addedSource);
      expect(heldGeneration(client)).toBe(4);
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath: addedRoute }),
        ),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
      expect(startThemePreviewServer).not.toHaveBeenCalled();
    });

    it("does not switch before the canvas confirms the same operation", async () => {
      const { onSearchChange } = await mountWarmStartEditor();
      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        () => new Promise(() => {}) as never,
      );
      createThemePage.mockResolvedValue(appliedResponse());

      submitAdd();
      await waitFor(() =>
        expect(
          log.some(
            (entry) =>
              entry.type === "morph:storefront-preview-theme-files-written",
          ),
        ).toBe(true),
      );
      await flush();
      expect(onSearchChange).not.toHaveBeenCalled();
    });

    it("keeps the committed page when the background list arrives late from before the write", async () => {
      const { onSearchChange, client } = await mountWarmStartEditor();
      const late = deferred<unknown>();
      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        () => late.promise as never,
      );
      createThemePage.mockResolvedValue(appliedResponse());

      submitAdd();
      await confirmCanvas();
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath: addedRoute }),
        ),
      );

      // A list read at generation 3 (before the write) answers last.
      late.resolve({ success: true, message: "ok", data: treeAt(3) });
      await flush();
      await flush();

      expect(heldPaths(client)).toContain(addedSource);
      expect(heldGeneration(client)).toBe(4);
      expect(startThemePreviewServer).not.toHaveBeenCalled();
    });

    it("keeps the committed page and does not fail the preview when the background refresh fails", async () => {
      const { onSearchChange, client } = await mountWarmStartEditor();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: false,
        message: "boom",
        error: "LIST_FAILED",
      } as never);
      createThemePage.mockResolvedValue(appliedResponse());

      submitAdd();
      await confirmCanvas();
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath: addedRoute }),
        ),
      );
      await flush();

      expect(heldPaths(client)).toContain(addedSource);
      expect(heldGeneration(client)).toBe(4);
      expect(startThemePreviewServer).not.toHaveBeenCalled();
    });

    it("does not overwrite a newer list another tab has already put in the cache, and still lets the full list decide", async () => {
      const { client } = await mountWarmStartEditor();
      const otherTabSource = "src/routes/other-tab.tsx";
      const bothPages = treeAt(5, [
        file(addedSource, HOME_SOURCE, 1),
        file(otherTabSource, HOME_SOURCE, 1),
      ]);
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: bothPages,
      } as never);
      const create = deferred<ReturnType<typeof appliedResponse>>();
      createThemePage.mockReturnValue(create.promise);

      submitAdd();
      // Another tab's later write was read back into this tab first.
      act(() => {
        client.setQueryData(treeKey(), bothPages as never);
      });
      create.resolve(appliedResponse(4));
      await flush();
      await flush();

      expect(heldGeneration(client)).toBe(5);
      expect(heldPaths(client)).toEqual(
        expect.arrayContaining([addedSource, otherTabSource]),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
    });

    it("falls back to the full list when the response does not carry the file", async () => {
      const { client } = await mountWarmStartEditor();
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
      } as never);
      const response = appliedResponse();
      createThemePage.mockResolvedValue({
        ...response,
        data: { ...response.data, file: undefined },
      });

      submitAdd();
      await confirmCanvas();
      await waitFor(() => expect(heldPaths(client)).toContain(addedSource));
      expect(listStorefrontThemeFiles).toHaveBeenCalled();
    });

    const sentWriteAttemptId = () =>
      (
        createThemePage.mock.calls[0]?.[0] as
          | { data?: { writeAttemptId?: unknown } }
          | undefined
      )?.data?.writeAttemptId;

    /** The read-back after a lost create: the page row as `receipt` left it. */
    const readBackWithPage = (receipt: () => string | undefined) =>
      vi.mocked(listStorefrontThemeFiles).mockImplementation((async () => {
        const lastWriteAttemptId = receipt();
        return {
          success: true,
          message: "ok",
          data: treeAt(4, [
            {
              ...file(addedSource, HOME_SOURCE, 1),
              ...(lastWriteAttemptId ? { lastWriteAttemptId } : {}),
            },
          ]),
        };
      }) as never);

    it("reads the workspace back when the response is lost and adopts the page that did land", async () => {
      await mountWarmStartEditor();
      readBackWithPage(() => sentWriteAttemptId() as string | undefined);
      createThemePage.mockRejectedValue(new Error("Worker exceeded CPU limit"));

      submitAdd();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(`Added ${addedRoute}`),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
      expect(sentWriteAttemptId()).toEqual(
        expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        ),
      );
      expect(
        useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(scope),
      ).toBe(4);
      expect(toast.error).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(within(panel()).queryByText("Adding…")).toBeNull(),
      );
    });

    // Another tab can add the same path while this tab's answer is lost. The
    // row then carries that tab's receipt (or none), and its generation is not
    // this tab's to take.
    it.each([
      ["another attempt's receipt", () => "00000000-0000-4000-8000-0000000000bb"],
      ["no receipt", () => undefined],
    ])(
      "does not adopt the generation or call the page added when the landed row has %s",
      async (_label, receipt) => {
        await mountWarmStartEditor();
        readBackWithPage(receipt);
        createThemePage.mockRejectedValue(
          new Error("Worker exceeded CPU limit"),
        );

        submitAdd();
        await waitFor(() =>
          expect(toast.error).toHaveBeenCalledWith(
            expect.stringContaining(
              `${addedRoute} exists, but it may have been added elsewhere`,
            ),
            expect.anything(),
          ),
        );
        expect(toast.success).not.toHaveBeenCalled();
        expect(createThemePage).toHaveBeenCalledTimes(1);
        expect(
          useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(scope),
        ).toBe(3);
        await waitFor(() =>
          expect(within(panel()).queryByText("Adding…")).toBeNull(),
        );
      },
    );

    it("does not call a lost write added or resend it when the read-back does not show the page", async () => {
      await mountWarmStartEditor();
      createThemePage.mockRejectedValue(new Error("Worker exceeded CPU limit"));

      submitAdd();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining(`Could not confirm that ${addedRoute} was added`),
          expect.anything(),
        ),
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(createThemePage).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(within(panel()).queryByText("Adding…")).toBeNull(),
      );
    });

    it("says it could not confirm when the read-back itself fails", async () => {
      await mountWarmStartEditor();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(listStorefrontThemeFiles).mockRejectedValue(new Error("offline"));
      createThemePage.mockRejectedValue(new Error("offline"));

      submitAdd();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining("Could not confirm"),
          expect.anything(),
        ),
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(createThemePage).toHaveBeenCalledTimes(1);
    });
  });
});

describe("page add status and canvas shield", () => {
  const SHIELD_NOTICE =
    "This page's preview is still being prepared. Editing it is paused until the preview shows it.";

  const appliedResponse = (routePath: string, generation = 4) => {
    const sourcePath = `src/routes${routePath}.tsx`;
    return {
      success: true,
      message: "Page added",
      data: {
        sourcePath,
        routePath,
        sourceGeneration: generation,
        file: file(sourcePath, HOME_SOURCE, 1),
        pageWriteMs: 40,
        previewSync: {
          status: "applied",
          attemptId: `warm-attempt-${routePath}`,
          sourceGeneration: generation,
          verifiedFixedPage: { routePath, added: true, sourceGeneration: generation },
          timings: { reusedProcess: true },
          syncMs: 200,
        },
      },
    };
  };

  const submitAdd = (routePath: string) => {
    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: routePath },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
  };

  const writtenFor = (routePath: string) =>
    log
      .filter(
        (entry) =>
          entry.type === "morph:storefront-preview-theme-files-written" &&
          entry.fixedPage?.routePath === routePath,
      )
      .at(-1);

  const routeRequests = () =>
    log.filter((entry) => entry.type === "morph:storefront-preview-set-route");

  const shield = () => document.querySelector("[data-page-add-preview-shield]");
  const frameInert = () =>
    document.querySelector("iframe")?.closest("[inert]") !== null &&
    document.querySelector("iframe")?.closest("[inert]") !== undefined;
  const pageRow = (routePath: string) =>
    within(panel())
      .getAllByRole("listitem")
      .find((item) => within(item).queryByText(routePath) !== null) ?? null;

  /** Added on the warm path, the tree applied, and the editor on the page. */
  async function addedAndOpened(routePath = "/shielded") {
    const mounted = await mountWarmStartEditor();
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    createThemePage.mockResolvedValue(appliedResponse(routePath));
    submitAdd(routePath);
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    return { ...mounted, routePath };
  }

  async function confirmTree(routePath: string) {
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
  }

  it("lists the committed page with its preview status while the canvas holds", async () => {
    const { routePath } = await addedAndOpened();
    expect(toast.success).toHaveBeenCalledWith(`Added ${routePath}`);
    await waitFor(() =>
      expect(within(pageRow(routePath)!).getByText("Preparing preview")).toBeTruthy(),
    );
    expect(within(panel()).queryByText("Adding…")).toBeNull();
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  it("keeps the shield up through load, a stale answer, a generic ready and the tree ack alone, and lifts it on the matching route answer and report", async () => {
    const { routePath, onSearchChange, openRoute } = await addedAndOpened();
    const requestBefore = routeRequests().at(-1)?.routeRequestId;

    // The route tree is applied: that alone proves nothing is displayed.
    await confirmTree(routePath);
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath }),
      ),
    );
    await openRoute(routePath);
    expect(shield()).toBeTruthy();
    expect(within(shield() as HTMLElement).getByText("Page added · Preparing preview")).toBeTruthy();
    expect(frameInert()).toBe(true);

    // An iframe load event.
    fireEvent.load(document.querySelector("iframe")!);
    await flush();
    expect(shield()).toBeTruthy();

    // An answer to a request sent before this add, naming the page.
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: requestBefore ?? 0,
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();

    // The answer to the request for the page, from the round a generic ready
    // then ended, and that round's report.
    const sentForPage = routeRequests().at(-1)!;
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
    });
    await flush();
    expect(shield()).toBeTruthy();
    const afterReady = routeRequests().at(-1)!;
    expect(afterReady.routeRequestId).not.toBe(sentForPage.routeRequestId);
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: sentForPage.routeRequestId,
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();

    // A structure report alone.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();

    // The current frame answers the latest request for the page.
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: afterReady.routeRequestId,
      routePath,
    });
    await flush();
    await waitFor(() => expect(shield()).toBeNull());
    expect(frameInert()).toBe(false);
    expect(within(panel()).queryByText("Preparing preview")).toBeNull();
  });

  it("does not lift the shield on a route answer without the page's structure report", async () => {
    const { routePath, openRoute } = await addedAndOpened();
    await confirmTree(routePath);
    await openRoute(routePath);
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: routeRequests().at(-1)!.routeRequestId,
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: ROUTE_PATH,
    });
    await flush();
    expect(shield()).toBeTruthy();
  });

  it("drops a frame edit sent while the page is shielded and writes nothing", async () => {
    const { routePath, openRoute } = await addedAndOpened();
    await confirmTree(routePath);
    await openRoute(routePath);
    // The frame is on the page (its report), but has not answered for it.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    await flush();
    fromPreview({
      type: "morph:storefront-preview-commit-section-reorder",
      draggedSectionId: "hero",
      targetSectionId: "footer",
    });
    await flush();
    expect(toast.info).toHaveBeenCalledWith(SHIELD_NOTICE, expect.anything());
    expect(saveThemeFile).not.toHaveBeenCalled();
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(shield()).toBeTruthy();
  });

  it("disables Design undo and redo in the toolbar while shielded", async () => {
    const { routePath, openRoute } = await addedAndOpened();
    await confirmTree(routePath);
    await openRoute(routePath);
    expect(
      screen.getByRole("button", { name: "Undo" }).getAttribute("data-design-history-paused"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "Redo" }).getAttribute("data-design-history-paused"),
    ).toBe("true");
  });

  it("ends in Preview failed when the preview cannot start, keeps the row, and retries preview without creating again", async () => {
    const { openRoute } = await mountWarmStartEditor();
    const routePath = "/failed-preview";
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    const response = appliedResponse(routePath);
    createThemePage.mockResolvedValue({
      ...response,
      data: {
        ...response.data,
        previewSync: { status: "failed", reason: "SSR_VERIFY_FAILED", syncMs: 300 },
      },
    });
    vi.mocked(startThemePreviewServer).mockResolvedValue({
      success: false,
      message: "Container did not start",
    } as never);

    submitAdd(routePath);
    await waitFor(() =>
      expect(within(pageRow(routePath)!).getByText("Preview failed")).toBeTruthy(),
    );
    await openRoute(routePath);
    expect(within(shield() as HTMLElement).getByText("Page added · Preview failed")).toBeTruthy();
    const startsBefore = vi.mocked(startThemePreviewServer).mock.calls.length;

    fireEvent.click(
      within(shield() as HTMLElement).getByRole("button", { name: "Retry preview" }),
    );
    await flush();
    await waitFor(() =>
      expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBeGreaterThan(
        startsBefore,
      ),
    );
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(pageRow(routePath)).toBeTruthy();
  });

  it("retires the attempt when the author leaves the shielded page", async () => {
    const { routePath, openRoute } = await addedAndOpened();
    await confirmTree(routePath);
    await openRoute(routePath);
    expect(shield()).toBeTruthy();

    await openRoute(ROUTE_PATH);
    expect(shield()).toBeNull();
    // Coming back is an ordinary visit: nothing is owed for an old attempt,
    // and the row does not turn to Preview failed later.
    await openRoute(routePath);
    expect(shield()).toBeNull();
    expect(within(panel()).queryByText("Preparing preview")).toBeNull();
  });

  it("retires the attempt when the page leaves the source, as a delete in Code does", async () => {
    const { client, openRoute } = await mountWarmStartEditor();
    const routePath = "/code-deleted";
    const sourcePath = "src/routes/code-deleted.tsx";
    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue(appliedResponse(routePath));
    submitAdd(routePath);
    await waitFor(() =>
      expect(within(pageRow(routePath)!).getByText("Preparing preview")).toBeTruthy(),
    );

    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(5),
    } as never);
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(pageRow(routePath)).toBeNull());
    await openRoute(routePath);
    expect(shield()).toBeNull();
  });

  it("retires the first add when a second one supersedes it", async () => {
    const { onSearchChange } = await mountWarmStartEditor();
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    createThemePage.mockResolvedValueOnce(appliedResponse("/first", 4));
    submitAdd("/first");
    await waitFor(() => expect(writtenFor("/first")).toBeTruthy());
    const firstWritten = writtenFor("/first")!;

    createThemePage.mockResolvedValueOnce(appliedResponse("/second", 5));
    submitAdd("/second");
    await waitFor(() => expect(writtenFor("/second")).toBeTruthy());
    await waitFor(() =>
      expect(within(pageRow("/second")!).getByText("Preparing preview")).toBeTruthy(),
    );

    // The first add's tree ack arrives late.
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: firstWritten.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    expect(onSearchChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ routePath: "/first" }),
    );
    expect(within(pageRow("/first")!).queryByText("Preparing preview")).toBeNull();
    expect(within(pageRow("/second")!).getByText("Preparing preview")).toBeTruthy();
  });

  /**
   * The shared layout's Header and Footer are the only sections an added
   * page has. The frame confirmed them for the page the editor was on, and a
   * confirmation names the page it was given for.
   */
  describe("layout sections the frame confirmed for the page the editor was on", () => {
    const LAYOUT_PATH = "src/layouts/StorefrontLayout.tsx";
    /** The Theme at generation 3, its layout rendering a header and a footer. */
    const layoutTree = (extraFiles: ReturnType<typeof file>[] = []) => {
      const tree = treeAt(3, [
        ...extraFiles,
        file(
          "src/hero/Hero.tsx",
          `type HeroProps = { heading?: string };
export default function Hero({ heading = "Hero default" }: HeroProps) {
  return <section><h2>{heading}</h2></section>;
}
`,
        ),
        file(
          "src/hero/Hero.fields.ts",
          `export const contentFields = {
  heading: { type: "text", label: "Hero heading" },
} as const;
`,
        ),
      ]);
      return {
        ...tree,
        files: tree.files.map((entry) =>
          entry.path === LAYOUT_PATH
            ? file(
                LAYOUT_PATH,
                `import type { ReactNode } from "react";
import { content } from "../morph/content";
import Hero from "../hero/Hero";
export default function StorefrontLayout({ children }: { children?: ReactNode }) {
  return (
    <div>
      <Hero {...content("header")} />
      {children}
      <Hero {...content("footer")} />
    </div>
  );
}`,
              )
            : entry,
        ),
      };
    };
    const layoutContext = {
      ...startContext,
      templates: [
        ...startContext.templates,
        {
          id: "template-layout",
          type: "layout",
          name: "Layout",
          document: {
            version: 1,
            sections: ["header", "footer"].map((id) => ({
              id,
              type: "Hero",
              enabled: true,
              props: { heading: `Stored ${id}` },
            })),
          },
          draftGeneration: 1,
          version: 1,
        },
      ],
    } as unknown as StorefrontThemeEditorDTO;

    const SYNCING = /Preview syncing\. Content writes are paused/;
    const syncing = () => screen.queryAllByText(SYNCING).length > 0;
    const liveReady = () =>
      fromPreview({
        type: "morph:storefront-preview-ready",
        capabilities: [...LIVE_FRAME_CAPABILITIES],
        servedInstance: {
          kind: "known",
          instance: { session: SESSION, serial: 1 },
        },
      });
    /** The sections sent a token naming `routePath`, since `from`. */
    const presentedFor = (routePath: string, from: number) =>
      (
        log.slice(from) as Array<
          Posted & {
            sectionId?: string;
            presentationToken?: { routePath?: string };
          }
        >
      )
        .filter(
          (entry) =>
            entry.type === "morph:storefront-preview-update-section-props" &&
            entry.presentationToken?.routePath === routePath,
        )
        .map((entry) => entry.sectionId)
        .sort();

    /**
     * The frame's second document is up and every section of the home page
     * is confirmed there; then the page is added on the warm path, its tree
     * is applied and the editor is on it. Returns where the log stood.
     */
    async function addedInRoundTwo(routePath: string) {
      getThemeEditor.mockResolvedValue({
        success: true,
        message: "ok",
        data: layoutContext,
      });
      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        async () =>
          ({ success: true, message: "ok", data: layoutTree() }) as never,
      );
      const { onSearchChange, openRoute } = await mountWarmStartEditor({
        tree: layoutTree(),
        context: layoutContext,
        liveFrame: true,
      });
      await waitFor(() => expect(syncing()).toBe(false));

      // The frame's document reloads: ready round 2, on the home page.
      reloadFrameDocument();
      liveReady();
      await flush();
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: routeRequests().at(-1)?.routeRequestId,
        routePath: ROUTE_PATH,
      });
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: ROUTE_PATH,
      });
      await flush();
      await waitFor(() =>
        expect(presentedFor(ROUTE_PATH, 0)).toEqual(["footer", "header"]),
      );
      await waitFor(() => expect(syncing()).toBe(false));

      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        () => new Promise(() => {}) as never,
      );
      createThemePage.mockResolvedValue(appliedResponse(routePath));
      submitAdd(routePath);
      await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
      await confirmTree(routePath);
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath }),
        ),
      );
      await openRoute(routePath);
      return log.length;
    }

    const reportsPage = async (routePath: string) => {
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath,
      });
      await flush();
    };
    const answersRoute = async (routePath: string) => {
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: routeRequests().at(-1)!.routeRequestId,
        routePath,
      });
      await flush();
    };

    const ABOUT_FILE = file(
      "src/routes/about.tsx",
      `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/about")({ component: AboutRoute });
function AboutRoute() {
  return <main />;
}
`,
    );
    /** Every section sent a token since `from`, one entry per post. */
    const tokenPosts = (from: number) =>
      (
        log.slice(from) as Array<
          Posted & { sectionId?: string; presentationToken?: unknown }
        >
      )
        .filter(
          (entry) =>
            entry.type === "morph:storefront-preview-update-section-props" &&
            entry.presentationToken !== undefined,
        )
        .map((entry) => entry.sectionId)
        .sort();
    const aboutTheme = () => {
      getThemeEditor.mockResolvedValue({
        success: true,
        message: "ok",
        data: layoutContext,
      });
      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        async () =>
          ({
            success: true,
            message: "ok",
            data: layoutTree([ABOUT_FILE]),
          }) as never,
      );
    };

    /**
     * A document that replaces the frame's (ready round 2) while the editor
     * is on `/about`. It boots on `/`, as every frame does, and then comes to
     * the editor's page: the one replay armed for it (read first, then every
     * bound section once) is what brings it up to date, whichever of its
     * route answer and its report of the page arrives first.
     */
    describe("a replacement document's content replay owns its round", () => {
      type Order = "route answer first" | "page report first";
      async function replacementDocument(read: "delayed" | "completed") {
        aboutTheme();
        const mounted = await mountWarmStartEditor({
          tree: layoutTree([ABOUT_FILE]),
          context: layoutContext,
          liveFrame: true,
          routePath: "/about",
        });
        await waitFor(() => expect(syncing()).toBe(false));

        let finishRead = () => {};
        if (read === "delayed") {
          getThemeEditor.mockImplementation(
            () =>
              new Promise((resolve) => {
                finishRead = () =>
                  resolve({ success: true, message: "ok", data: layoutContext });
              }),
          );
        }
        const reads = getThemeEditor.mock.calls.length;
        const from = log.length;
        reloadFrameDocument();
        liveReady();
        await flush();
        await waitFor(() =>
          expect(getThemeEditor.mock.calls.length).toBeGreaterThan(reads),
        );
        // A completed read has answered before the frame says where it is.
        await flush();
        await flush();
        await reportsPage(ROUTE_PATH);
        return { ...mounted, from, finishRead };
      }
      const arrives = async (order: Order) => {
        if (order === "route answer first") {
          await answersRoute("/about");
          await reportsPage("/about");
        } else {
          await reportsPage("/about");
          await answersRoute("/about");
        }
        await flush();
      };

      it("the route answer posts nothing before the read answers, then every section once", async () => {
        const { from, finishRead } = await replacementDocument("delayed");
        await arrives("route answer first");
        expect(tokenPosts(from)).toEqual([]);

        await act(async () => {
          finishRead();
        });
        await waitFor(() =>
          expect(tokenPosts(from)).toEqual(["footer", "header"]),
        );
        await waitFor(() => expect(syncing()).toBe(false));
        await flush();
        expect(tokenPosts(from)).toEqual(["footer", "header"]);
      });

      it("the route answer posts every section once when the read has already answered", async () => {
        const { from } = await replacementDocument("completed");
        expect(tokenPosts(from)).toEqual([]);
        await arrives("route answer first");
        await waitFor(() =>
          expect(tokenPosts(from)).toEqual(["footer", "header"]),
        );
        await waitFor(() => expect(syncing()).toBe(false));
        await flush();
        expect(tokenPosts(from)).toEqual(["footer", "header"]);
      });

      // The report of the page is not the replay's word for "on the route",
      // and what it re-sends is as before this replay had a say: the page
      // becomes ready, and the route answer adds only the replay's batch.
      for (const read of ["delayed", "completed"] as const) {
        it(`becomes ready when the page is reported before the route is answered (read ${read})`, async () => {
          const { from, finishRead } = await replacementDocument(read);
          await arrives("page report first");
          await act(async () => {
            finishRead();
          });
          await waitFor(() => expect(syncing()).toBe(false));
          await flush();
          const sent = tokenPosts(from);
          expect(new Set(sent)).toEqual(new Set(["footer", "header"]));
          await flush();
          expect(tokenPosts(from)).toEqual(sent);
        });
      }

      /** The shell's timers on a faked clock that also moves with real time. */
      const fakeClock = () => {
        vi.useFakeTimers({
          toFake: [
            "setTimeout",
            "clearTimeout",
            "setInterval",
            "clearInterval",
            "Date",
          ],
          shouldAdvanceTime: true,
        });
        onTestFinished(() => {
          vi.useRealTimers();
        });
      };
      const replayWaitRunsOut = () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(
            INSTANCE_REPLAY_CONFIRM_TIMEOUT_MS + 500,
          );
        });

      it("a route answer that comes after the replay's wait ran out still makes the page ready, the page reported first", async () => {
        fakeClock();
        const { from } = await replacementDocument("completed");
        await reportsPage("/about");
        await replayWaitRunsOut();
        await answersRoute("/about");
        await waitFor(() =>
          expect(new Set(tokenPosts(from))).toEqual(
            new Set(["footer", "header"]),
          ),
        );
        await waitFor(() => expect(syncing()).toBe(false));
      });

      it("a route answer that comes after the replay gave up, the read still out, sends no copy the replay held back", async () => {
        fakeClock();
        const { from, finishRead } = await replacementDocument("delayed");
        await replayWaitRunsOut();
        expect(toast.warning).toHaveBeenCalled();
        await answersRoute("/about");
        await reportsPage("/about");
        await flush();
        expect(tokenPosts(from)).toEqual([]);

        // Given up is final, as it was: the read answering sends nothing.
        await act(async () => {
          finishRead();
        });
        await flush();
        await flush();
        expect(tokenPosts(from)).toEqual([]);
      });

      it("a replay that gave up holds back only its own page: a page added later in the round, its route answered first, gets the layout sections and becomes ready", async () => {
        fakeClock();
        const { onSearchChange, openRoute } =
          await replacementDocument("completed");
        await reportsPage("/about");
        await replayWaitRunsOut();
        expect(toast.warning).toHaveBeenCalled();
        await waitFor(() => expect(syncing()).toBe(false));

        vi.mocked(listStorefrontThemeFiles).mockImplementation(
          () => new Promise(() => {}) as never,
        );
        createThemePage.mockResolvedValue(appliedResponse("/new"));
        submitAdd("/new");
        await waitFor(() => expect(writtenFor("/new")).toBeTruthy());
        await confirmTree("/new");
        await waitFor(() =>
          expect(onSearchChange).toHaveBeenCalledWith(
            expect.objectContaining({ routePath: "/new" }),
          ),
        );
        await openRoute("/new");
        const from = log.length;
        await answersRoute("/new");
        await reportsPage("/new");
        await waitFor(() => expect(shield()).toBeNull());
        await waitFor(() =>
          expect(presentedFor("/new", from)).toEqual(["footer", "header"]),
        );
        await waitFor(() => expect(syncing()).toBe(false));
      });
    });

    it("in the first ready round, a page the frame reports and never answers for still gets its layout sections", async () => {
      aboutTheme();
      const { openRoute } = await mountWarmStartEditor({
        tree: layoutTree([ABOUT_FILE]),
        context: layoutContext,
        liveFrame: true,
      });
      await waitFor(() => expect(syncing()).toBe(false));

      const from = log.length;
      await openRoute("/about");
      await reportsPage("/about");
      await waitFor(() =>
        expect(presentedFor("/about", from)).toEqual(["footer", "header"]),
      );
      await waitFor(() => expect(syncing()).toBe(false));

      // A late answer replays the page, as it always has, and it stays ready.
      await answersRoute("/about");
      await flush();
      await waitFor(() => expect(syncing()).toBe(false));
    });

    it("in the first ready round, what the frame refuses of the page report's re-send is sent again by the route answer's replay", async () => {
      aboutTheme();
      const { openRoute } = await mountWarmStartEditor({
        tree: layoutTree([ABOUT_FILE]),
        context: layoutContext,
        liveFrame: true,
      });
      await waitFor(() => expect(syncing()).toBe(false));

      // The frame answers these itself: not applied.
      disablePresentationAcks();
      const from = log.length;
      await openRoute("/about");
      await reportsPage("/about");
      await waitFor(() =>
        expect(presentedFor("/about", from)).toEqual(["footer", "header"]),
      );
      const refused = (
        log.slice(from) as Array<
          Posted & { presentationToken?: { operationId: string } }
        >
      ).filter(
        (entry) =>
          entry.type === "morph:storefront-preview-update-section-props" &&
          entry.presentationToken !== undefined,
      );
      for (const post of refused) {
        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: post.presentationToken!.operationId,
          token: post.presentationToken,
          status: "not-applied",
          reason: "section-missing",
        });
      }
      await flush();
      expect(syncing()).toBe(true);

      // The route answer's whole-page replay is the recovery, as on main.
      enablePresentationAcks({ origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION });
      const beforeAnswer = log.length;
      await answersRoute("/about");
      await waitFor(() =>
        expect(presentedFor("/about", beforeAnswer)).toEqual([
          "footer",
          "header",
        ]),
      );
      await waitFor(() => expect(syncing()).toBe(false));
    });

    it("an added page with only layout sections, in a later ready round: they are presented for it and it becomes ready once they are confirmed", async () => {
      const from = await addedInRoundTwo("/new");
      await reportsPage("/new");
      await answersRoute("/new");
      await waitFor(() => expect(shield()).toBeNull());
      await waitFor(() =>
        expect(presentedFor("/new", from)).toEqual(["footer", "header"]),
      );
      await waitFor(() => expect(syncing()).toBe(false));
    });

    it("does the same when the frame answers the route before it reports the page", async () => {
      const from = await addedInRoundTwo("/new");
      await answersRoute("/new");
      await reportsPage("/new");
      await waitFor(() => expect(shield()).toBeNull());
      await waitFor(() =>
        expect(presentedFor("/new", from)).toEqual(["footer", "header"]),
      );
      await waitFor(() => expect(syncing()).toBe(false));
    });
  });
});

describe("early Added: the page is listed before its preview sync answers", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const created = (routePath: string, generation = 4) => {
    const sourcePath = `src/routes${routePath}.tsx`;
    return {
      success: true,
      message: "Page added",
      data: {
        sourcePath,
        routePath,
        sourceGeneration: generation,
        file: file(sourcePath, HOME_SOURCE, 1),
        pageWriteMs: 40,
      },
    };
  };
  const applied = (routePath: string, generation = 4) => ({
    status: "applied",
    attemptId: `warm-attempt-${routePath}`,
    sourceGeneration: generation,
    verifiedFixedPage: { routePath, added: true, sourceGeneration: generation },
    timings: { reusedProcess: true },
    syncMs: 200,
  });

  const submitAdd = (routePath: string) => {
    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: routePath },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
  };
  const writtenFor = (routePath: string) =>
    log
      .filter(
        (entry) =>
          entry.type === "morph:storefront-preview-theme-files-written" &&
          entry.fixedPage?.routePath === routePath,
      )
      .at(-1);
  const routeRequests = () =>
    log.filter((entry) => entry.type === "morph:storefront-preview-set-route");
  const shield = () => document.querySelector("[data-page-add-preview-shield]");
  const pageRow = (routePath: string) =>
    within(panel())
      .getAllByRole("listitem")
      .find((item) => within(item).queryByText(routePath) !== null) ?? null;
  const preparing = (routePath: string) =>
    within(pageRow(routePath)!).queryByText("Preparing preview");

  /** A page added, its create answered and its preview sync still out. */
  async function addedWithSyncHeld(routePath = "/early") {
    const mounted = await mountWarmStartEditor();
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    createThemePage.mockResolvedValue(created(routePath));
    const sync = deferred<unknown>();
    syncAddedPage.mockReturnValue(sync.promise);
    submitAdd(routePath);
    await waitFor(() => expect(syncAddedPage).toHaveBeenCalledTimes(1));
    return { ...mounted, routePath, sync, asked: lastSyncAsked() };
  }

  it("says Added and lists the page with its preview status while the sync is still out", async () => {
    const { routePath, sync, asked, onSearchChange } = await addedWithSyncHeld();

    expect(toast.success).toHaveBeenCalledWith(`Added ${routePath}`);
    await waitFor(() => expect(preparing(routePath)).toBeTruthy());
    expect(within(panel()).queryByText("Adding…")).toBeNull();
    expect(
      useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(scope),
    ).toBe(4);
    // Nothing of the preview has been announced or started yet.
    expect(writtenFor(routePath)).toBeUndefined();
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(onSearchChange).not.toHaveBeenCalled();
    expect(asked).toMatchObject({
      routePath,
      sourcePath: "src/routes/early.tsx",
      sourceGeneration: 4,
    });

    // The sync's answer is what announces the warm apply.
    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath }),
      ),
    );
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
  });

  it("shields the page the author opens while the sync is still out, and lifts only on the frame's proof", async () => {
    const { routePath, sync, asked, openRoute } = await addedWithSyncHeld();
    await openRoute(routePath);
    expect(shield()).toBeTruthy();

    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    // The sync's answer alone lifts nothing.
    expect(shield()).toBeTruthy();
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    expect(shield()).toBeTruthy();
    const request = routeRequests().at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath,
    });
    await flush();
    await waitFor(() => expect(shield()).toBeNull());
  });

  it("does not lift the shield on a kept frame's answer for the URL before the page's tree is applied there", async () => {
    const { routePath, sync, asked, openRoute } = await addedWithSyncHeld();
    await openRoute(routePath);
    expect(shield()).toBeTruthy();

    // The kept frame still has a route at this URL (a page deleted earlier
    // and added again): it answers the request the open sent, and reports
    // that old page's structure.
    const early = routeRequests().at(-1)!;
    expect(early).toBeTruthy();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: early.routeRequestId,
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();
    expect(preparing(routePath)).toBeTruthy();

    // The sync answers and the frame applies the tree written for this add.
    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    const afterTree = routeRequests().at(-1)!;
    expect(afterTree.routeRequestId).not.toBe(early.routeRequestId);

    // The request sent before the tree was applied still proves nothing.
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: early.routeRequestId,
      routePath,
    });
    await flush();
    expect(shield()).toBeTruthy();

    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: afterTree.routeRequestId,
      routePath,
    });
    await flush();
    await waitFor(() => expect(shield()).toBeNull());
  });

  it.each([
    ["that was already loading when the frame was told", () => frameNow() - 60_000],
    ["of a bridge that does not say when it began loading", () => null],
  ])(
    "does not lift the shield on a document %s, and lifts on one that began after",
    async (_label, startedAt) => {
      const { routePath, sync, asked, openRoute } = await addedWithSyncHeld();
      await openRoute(routePath);
      expect(shield()).toBeTruthy();
      const proveLatest = async () => {
        const request = routeRequests().at(-1)!;
        fromPreview({
          type: "morph:storefront-preview-structure",
          nodes: [],
          routePath,
        });
        fromPreview({
          type: "morph:storefront-preview-route-applied",
          routeRequestId: request.routeRequestId,
          routePath,
        });
        await flush();
        return request;
      };

      await act(async () => {
        sync.resolve(syncAnswer(asked, applied(routePath)));
      });
      await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());

      // The frame was reloading by itself, on the old tree, when it was
      // told: that document comes up now. It still has the old route at
      // this URL and proves it.
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
        documentStartedAt: startedAt(),
      });
      await flush();
      const early = await proveLatest();
      expect(shield()).toBeTruthy();
      expect(preparing(routePath)).toBeTruthy();

      // The reload the frame was told to take: this document began after.
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
      });
      await flush();
      const fresh = await proveLatest();
      expect(fresh.routeRequestId).not.toBe(early.routeRequestId);
      await waitFor(() => expect(shield()).toBeNull());
    },
  );

  it.each([
    ["is lost", (sync: ReturnType<typeof deferred<unknown>>) => sync.reject(new Error("offline"))],
    [
      "is refused",
      (sync: ReturnType<typeof deferred<unknown>>) =>
        sync.resolve({ success: false, message: "no", error: "NOT_FOUND" }),
    ],
  ])(
    "falls back to a preview-only start when the sync answer %s",
    async (_label, settle) => {
      const { routePath, sync } = await addedWithSyncHeld();
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await act(async () => {
        settle(sync);
      });
      await waitFor(() =>
        expect(startThemePreviewServer).toHaveBeenCalledTimes(1),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
      expect(syncAddedPage).toHaveBeenCalledTimes(1);
      expect(writtenFor(routePath)).toBeUndefined();
      expect(preparing(routePath)).toBeTruthy();
    },
  );

  it.each([
    [
      "names another add",
      (asked: SyncAsked) => ({
        ...asked,
        opId: "00000000-0000-4000-8000-0000000000ff",
      }),
    ],
    [
      "names another attempt",
      (asked: SyncAsked) => ({ ...asked, attempt: asked.attempt + 7 }),
    ],
    [
      "is for an older generation",
      (asked: SyncAsked) => ({ ...asked, sourceGeneration: 3 }),
    ],
  ])(
    "does not take an applied answer that %s: the shield stays and the preview is started instead",
    async (_label, foreign) => {
      const { routePath, sync, asked, openRoute } = await addedWithSyncHeld();
      await openRoute(routePath);
      expect(shield()).toBeTruthy();

      const named = foreign(asked);
      await act(async () => {
        sync.resolve(
          syncAnswer(named, applied(routePath, named.sourceGeneration)),
        );
      });
      await flush();

      expect(writtenFor(routePath)).toBeUndefined();
      expect(shield()).toBeTruthy();
      expect(preparing(routePath)).toBeTruthy();
      await waitFor(() =>
        expect(startThemePreviewServer).toHaveBeenCalledTimes(1),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
    },
  );

  describe("the document on screen has no route for the added page the author is on", () => {
    const SHIELD_NOTICE =
      "This page's preview is still being prepared. Editing it is paused until the preview shows it.";
    const frameInert = () =>
      (document.querySelector("iframe")?.closest("[inert]") ?? null) !== null;
    /** The pages the editor asked the router for, in order. */
    const pagesAsked = (onSearchChange: ReturnType<typeof vi.fn>) =>
      onSearchChange.mock.calls
        .map(([next]) => next as Record<string, unknown>)
        .filter((next) => "routePath" in next || "templateId" in next)
        .map((next) => (next.routePath as string | undefined) ?? "/");
    const requestedRoute = (request: Posted) =>
      (request as Posted & { routePath?: string | null }).routePath ?? "/";

    /**
     * The author is on the added page, its preview sync still out. The
     * document on screen was built before the page: its router matches
     * nothing for it, so it answers the page's request from Home and
     * reports Home, as a bridge without an unmatched answer does.
     */
    async function oldDocumentAnswersHome(
      routePath = "/n",
      /** What a bridge that asks its route tree adds to the answer. */
      said: { routeMatched?: false } = {},
    ) {
      const added = await addedWithSyncHeld(routePath);
      await added.openRoute(routePath);
      expect(shield()).toBeTruthy();
      const early = routeRequests().at(-1)!;
      expect(requestedRoute(early)).toBe(routePath);
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: ROUTE_PATH,
      });
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: early.routeRequestId,
        routePath: ROUTE_PATH,
        status: "applied",
        ...said,
      });
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: ROUTE_PATH,
      });
      await flush();
      await flush();
      return { ...added, early };
    }
    const pickHome = async () => {
      act(() => {
        screen.getByTitle("Preview /").click();
      });
      await flush();
    };
    const applyTree = async (routePath: string) => {
      fromPreview({
        type: "morph:storefront-preview-theme-files-applied",
        styleRevision: writtenFor(routePath)!.styleRevision,
        fixedPageApplied: true,
      });
      await flush();
    };
    const newDocument = async () => {
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
      });
      await flush();
    };

    it.each([
      ["applies the page's tree", applyTree, {}],
      ["comes up in a new document that has it", newDocument, {}],
      [
        "applies the page's tree, the first answer having said the route is not in its tree",
        applyTree,
        { routeMatched: false as const },
      ],
    ])(
      "stays on the page through that answer, and opens it once when the frame %s",
      async (_label, arm, said) => {
        const { routePath, sync, asked, onSearchChange, early } =
          await oldDocumentAnswersHome("/n", said);

        // Home's answer and report are not the author leaving the page.
        expect(pagesAsked(onSearchChange)).toEqual([]);
        expect(shield()).toBeTruthy();
        expect(preparing(routePath)).toBeTruthy();
        expect(frameInert()).toBe(true);
        // Nothing the frame sends from Home is written as this page's.
        fromPreview({
          type: "morph:storefront-preview-commit-section-reorder",
          draggedSectionId: "hero",
          targetSectionId: "footer",
        });
        await flush();
        expect(toast.info).toHaveBeenCalledWith(SHIELD_NOTICE, expect.anything());
        expect(saveThemeFile).not.toHaveBeenCalled();
        expect(updateSectionProps).not.toHaveBeenCalled();

        // The preview takes the page; the frame on screen is armed for it.
        await act(async () => {
          sync.resolve(syncAnswer(asked, applied(routePath)));
        });
        await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
        const before = routeRequests().length;
        await arm(routePath);
        const sent = routeRequests().slice(before);
        expect(sent.map(requestedRoute)).toEqual([routePath]);
        expect(sent[0]!.routeRequestId).not.toBe(early.routeRequestId);
        expect(shield()).toBeTruthy();

        fromPreview({
          type: "morph:storefront-preview-route-applied",
          routeRequestId: sent[0]!.routeRequestId,
          routePath,
          status: "applied",
        });
        fromPreview({
          type: "morph:storefront-preview-structure",
          nodes: [],
          routePath,
        });
        await flush();
        await waitFor(() => expect(shield()).toBeNull());
        expect(frameInert()).toBe(false);
        expect(routeRequests().slice(before)).toHaveLength(1);
        // At no point was the editor taken to Home.
        expect(pagesAsked(onSearchChange)).toEqual([]);
        expect(createThemePage).toHaveBeenCalledTimes(1);
        // One action: the one sync, and, for a tree applied in the frame
        // on screen, no preview started over for it.
        expect(syncAddedPage).toHaveBeenCalledTimes(1);
        if (arm === applyTree) {
          expect(startThemePreviewServer).not.toHaveBeenCalled();
        }
      },
    );

    it("the author picks Home while waiting: the page's tree, a new document and the old request's answer do not take the editor back", async () => {
      const { routePath, sync, asked, onSearchChange, openRoute, early } =
        await oldDocumentAnswersHome();
      // The preview has taken the page and the frame was told; its reload
      // is still to come, and would open the page.
      await act(async () => {
        sync.resolve(syncAnswer(asked, applied(routePath)));
      });
      await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
      expect(pagesAsked(onSearchChange)).toEqual([]);

      await pickHome();
      expect(new Set(pagesAsked(onSearchChange))).toEqual(new Set(["/"]));
      await openRoute(ROUTE_PATH);
      expect(shield()).toBeNull();

      await applyTree(routePath);
      await newDocument();
      const afterReady = routeRequests().at(-1)!;
      expect(requestedRoute(afterReady)).toBe("/");
      // The answer to the request the open sent, from a tree that has the
      // page now.
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: early.routeRequestId,
        routePath,
        status: "applied",
      });
      await flush();
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: afterReady.routeRequestId,
        routePath: ROUTE_PATH,
        status: "applied",
      });
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: ROUTE_PATH,
      });
      await flush();
      await flush();

      expect(new Set(pagesAsked(onSearchChange))).toEqual(new Set(["/"]));
      expect(shield()).toBeNull();
      expect(
        routeRequests()
          .filter((request) => request.routeRequestId! > early.routeRequestId!)
          .map(requestedRoute),
      ).not.toContain(routePath);
    });

    it("the author picks Home and the page's tree is applied before the router lands there: the editor still ends on Home", async () => {
      const { routePath, sync, asked, onSearchChange, openRoute } =
        await oldDocumentAnswersHome();
      await act(async () => {
        sync.resolve(syncAnswer(asked, applied(routePath)));
      });
      await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());

      await pickHome();
      expect(new Set(pagesAsked(onSearchChange))).toEqual(new Set(["/"]));
      // The frame's reload answers while the editor is still on the page.
      await applyTree(routePath);
      await openRoute(ROUTE_PATH);
      await flush();

      expect(new Set(pagesAsked(onSearchChange))).toEqual(new Set(["/"]));
      expect(shield()).toBeNull();
    });
  });

  it("ignores an earlier add's late answer once a newer page is owed", async () => {
    const { onSearchChange } = await mountWarmStartEditor();
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    const firstSync = deferred<unknown>();
    const secondSync = deferred<unknown>();
    syncAddedPage
      .mockReturnValueOnce(firstSync.promise)
      .mockReturnValueOnce(secondSync.promise);

    createThemePage.mockResolvedValueOnce(created("/first", 4));
    submitAdd("/first");
    await waitFor(() => expect(syncAddedPage).toHaveBeenCalledTimes(1));
    const firstAsked = lastSyncAsked();

    createThemePage.mockResolvedValueOnce(created("/second", 5));
    submitAdd("/second");
    await waitFor(() => expect(syncAddedPage).toHaveBeenCalledTimes(2));
    const secondAsked = lastSyncAsked();
    expect(secondAsked.opId).not.toBe(firstAsked.opId);
    await waitFor(() => expect(preparing("/second")).toBeTruthy());

    await act(async () => {
      firstSync.resolve(syncAnswer(firstAsked, applied("/first", 4)));
    });
    await flush();
    expect(writtenFor("/first")).toBeUndefined();
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    expect(preparing("/second")).toBeTruthy();
    expect(onSearchChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ routePath: "/first" }),
    );

    await act(async () => {
      secondSync.resolve(syncAnswer(secondAsked, applied("/second", 5)));
    });
    await waitFor(() => expect(writtenFor("/second")).toBeTruthy());
    expect(writtenFor("/first")).toBeUndefined();
    expect(createThemePage).toHaveBeenCalledTimes(2);
  });

  describe("what the add's trace lines carry", () => {
    const TRACE_KEYS = [
      "opId",
      "attempt",
      "phase",
      "sinceConfirmMs",
      "serverSyncMs",
    ];
    const traceLines = () =>
      vi
        .mocked(console.info)
        .mock.calls.filter(([label]) => label === "[preview-page-add]")
        .map(([, json]) => JSON.parse(String(json)) as Record<string, unknown>);

    it("keeps to the add's ids, its page and timings when the sync answers", async () => {
      const { sync, asked } = await addedWithSyncHeld();
      await act(async () => {
        sync.resolve(
          syncAnswer(asked, {
            status: "failed",
            reason: "SSR_VERIFY_FAILED: /src/routes/customer-jane-doe.tsx",
            syncMs: 300,
          }),
        );
      });
      await flush();

      const lines = traceLines();
      expect(lines.map((line) => line.phase)).toEqual([
        "created",
        "sync-sent",
        "sync-answered",
      ]);
      for (const line of lines) {
        expect(TRACE_KEYS).toEqual(expect.arrayContaining(Object.keys(line)));
      }
      expect(lines.at(-1)).toMatchObject({ serverSyncMs: 300 });
      expect(JSON.stringify(lines)).not.toMatch(/customer-jane-doe|SSR_VERIFY/);
      // The page's path is the author's text: the add is named by its id.
      expect(JSON.stringify(lines)).not.toContain("/early");
    });

    it("says a file list that could not be read back by its error name, not its message", async () => {
      await mountWarmStartEditor();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(listStorefrontThemeFiles).mockRejectedValue(
        new TypeError("fetch failed: https://shop.example/files?token=abc123"),
      );
      createThemePage.mockResolvedValue(created("/early"));
      syncAddedPage.mockReturnValue(new Promise(() => {}));
      submitAdd("/early");
      await waitFor(() =>
        expect(
          warn.mock.calls.some(([first]) =>
            String(first).startsWith("[page-add] could not read the file list back"),
          ),
        ).toBe(true),
      );
      const said = warn.mock.calls
        .filter(([first]) => String(first).startsWith("[page-add]"))
        .map((call) =>
          call
            .map((part) =>
              part instanceof Error ? `${part.name}: ${part.message}` : String(part),
            )
            .join(" "),
        );
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("TypeError");
      expect(said[0]).not.toMatch(/token=|shop\.example/);
    });

    it.each([
      [
        "is lost",
        (sync: ReturnType<typeof deferred<unknown>>) =>
          sync.reject(
            new TypeError("fetch failed: https://shop.example/sync?token=abc123"),
          ),
        "TypeError",
      ],
      [
        "is refused",
        (sync: ReturnType<typeof deferred<unknown>>) =>
          sync.resolve({
            success: false,
            message: "No page at src/routes/customer-jane-doe.tsx",
            error: "NOT_FOUND",
          }),
        "NOT_FOUND",
      ],
    ])(
      "says a sync that %s by its error name or code, not its message",
      async (_label, settle, named) => {
        const { sync } = await addedWithSyncHeld();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await act(async () => {
          settle(sync);
        });
        await flush();

        const said = warn.mock.calls
          .filter(([first]) => String(first).startsWith("[page-add]"))
          .map((call) =>
            call
              .map((part) =>
                part instanceof Error
                  ? `${part.name}: ${part.message}`
                  : String(part),
              )
              .join(" "),
          );
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(named);
        expect(said[0]).not.toMatch(/token=|shop\.example|customer-jane-doe/);
        expect(JSON.stringify(traceLines())).not.toMatch(
          /token=|shop\.example|customer-jane-doe/,
        );
      },
    );
  });

  it("retries the preview only: no second create and no second sync", async () => {
    const { routePath, sync, asked, openRoute } = await addedWithSyncHeld();
    vi.mocked(startThemePreviewServer).mockResolvedValue({
      success: false,
      message: "Container did not start",
    } as never);
    await act(async () => {
      sync.resolve(
        syncAnswer(asked, { status: "failed", reason: "SSR_VERIFY_FAILED", syncMs: 300 }),
      );
    });
    await waitFor(() =>
      expect(within(pageRow(routePath)!).getByText("Preview failed")).toBeTruthy(),
    );
    expect(toast.warning).toHaveBeenCalledWith(
      "Page added, but Live Preview sync failed; retrying preview…",
    );
    await openRoute(routePath);
    const startsBefore = vi.mocked(startThemePreviewServer).mock.calls.length;
    fireEvent.click(
      within(shield() as HTMLElement).getByRole("button", { name: "Retry preview" }),
    );
    await flush();
    await waitFor(() =>
      expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBeGreaterThan(
        startsBefore,
      ),
    );
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
  });

  describe("reloaded before the sync answered", () => {
    const routePath = "/reloaded";
    const sourcePath = "src/routes/reloaded.tsx";
    const OP = "00000000-0000-4000-8000-0000000000c3";
    const storedOp = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        opId: OP,
        routePath,
        sourceGeneration: 4,
        at: Date.now(),
        ...over,
      });

    // The preview a reloaded editor starts is built from storage: a file
    // sync it sends finds nothing to change.
    beforeEach(() => {
      vi.mocked(applyThemePreviewFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: { changed: [] },
      } as never);
    });

    it("keeps what is owed for the tab while the sync is out, and drops it once the page is shown", async () => {
      const added = await addedWithSyncHeld();
      const kept = JSON.parse(sessionStorage.getItem(PAGE_ADD_STORAGE_KEY)!) as {
        opId: string;
        routePath: string;
        sourceGeneration: number;
      };
      expect(kept).toMatchObject({
        opId: added.asked.opId,
        routePath: added.routePath,
        sourceGeneration: 4,
      });

      await act(async () => {
        added.sync.resolve(syncAnswer(added.asked, applied(added.routePath)));
      });
      await waitFor(() => expect(writtenFor(added.routePath)).toBeTruthy());
      fromPreview({
        type: "morph:storefront-preview-theme-files-applied",
        styleRevision: writtenFor(added.routePath)!.styleRevision,
        fixedPageApplied: true,
      });
      await flush();
      await added.openRoute(added.routePath);
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: added.routePath,
      });
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: routeRequests().at(-1)!.routeRequestId,
        routePath: added.routePath,
      });
      await flush();
      await waitFor(() => expect(shield()).toBeNull());
      expect(sessionStorage.getItem(PAGE_ADD_STORAGE_KEY)).toBeNull();
    });

    it("lists the committed page once, sends no create and no sync, and recovers the preview only", async () => {
      useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
      sessionStorage.setItem(PAGE_ADD_STORAGE_KEY, storedOp());
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
      } as never);

      const { onSearchChange, openRoute } = await mountWarmStartEditor({
        tree: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
        keepSearchCalls: true,
      });

      // From storage, once; still owed its preview.
      expect(
        within(panel())
          .getAllByRole("listitem")
          .filter((item) => within(item).queryByText(routePath) !== null),
      ).toHaveLength(1);
      await waitFor(() => expect(preparing(routePath)).toBeTruthy());
      // The editor opens the page the add was going to open.
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath }),
        ),
      );
      await openRoute(routePath);
      expect(shield()).toBeTruthy();

      const request = routeRequests().at(-1)!;
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath,
      });
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: request.routeRequestId,
        routePath,
      });
      await flush();
      await waitFor(() => expect(shield()).toBeNull());

      expect(createThemePage).not.toHaveBeenCalled();
      expect(syncAddedPage).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(PAGE_ADD_STORAGE_KEY)).toBeNull();
    });

    it("lifts a restored shield only in a frame the editor launched from a start that served the page's generation", async () => {
      useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
      sessionStorage.setItem(PAGE_ADD_STORAGE_KEY, storedOp());
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
      } as never);

      // The preview on screen is of a start that read the source before the
      // page was added.
      const { client, onSearchChange, openRoute } = await mountWarmStartEditor({
        tree: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
        keepSearchCalls: true,
        startGeneration: 3,
      });
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath }),
        ),
      );
      await openRoute(routePath);
      expect(shield()).toBeTruthy();
      const proveLatest = async () => {
        const request = routeRequests().at(-1)!;
        fromPreview({
          type: "morph:storefront-preview-structure",
          nodes: [],
          routePath,
        });
        fromPreview({
          type: "morph:storefront-preview-route-applied",
          routeRequestId: request.routeRequestId,
          routePath,
        });
        await flush();
        return request;
      };

      const stale = await proveLatest();
      expect(shield()).toBeTruthy();

      // A start that served the page's generation answers while the frame
      // stays. A document the frame then loads by itself was not launched
      // from that answer: it may have begun loading before it, on the old
      // tree. Its proofs do not count.
      const startKey = themePreviewServerQueries.forTheme(
        "storefront-1",
        "theme-1",
      ).queryKey;
      const startedAtPage = (current: unknown, url?: string) => {
        const answer = current as { data: Record<string, unknown> };
        return {
          ...answer,
          data: {
            ...answer.data,
            sourceGeneration: 4,
            ...(url ? { url } : {}),
          },
        };
      };
      // Any start asked from here on answers the same.
      vi.mocked(startThemePreviewServer).mockResolvedValue(
        startedAtPage(client.getQueryData(startKey)) as never,
      );
      await act(async () => {
        client.setQueryData(startKey, (current: unknown) =>
          startedAtPage(current) as never,
        );
      });
      // The query tells the editor of its new answer in a later task.
      await flush();
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
      });
      await flush();
      const unlaunched = await proveLatest();
      expect(unlaunched.routeRequestId).not.toBe(stale.routeRequestId);
      expect(shield()).toBeTruthy();

      // The editor frames the preview anew from that start: this document
      // was launched after the answer.
      const frameBefore = document.querySelector("iframe");
      await act(async () => {
        client.setQueryData(startKey, (current: unknown) =>
          startedAtPage(
            current,
            `${PREVIEW_ORIGIN}/store/1/themes/1/preview-relaunched`,
          ) as never,
        );
      });
      await flush();
      await waitFor(() =>
        expect(document.querySelector("iframe")).not.toBe(frameBefore),
      );
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
      });
      await flush();
      const fresh = await proveLatest();
      expect(fresh.routeRequestId).not.toBe(unlaunched.routeRequestId);
      await waitFor(() => expect(shield()).toBeNull());
      expect(createThemePage).not.toHaveBeenCalled();
      expect(syncAddedPage).not.toHaveBeenCalled();
    });

    it("lifts a shield restored on the page's own URL, under a frame already up, without a new document", async () => {
      useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
      sessionStorage.setItem(PAGE_ADD_STORAGE_KEY, storedOp());
      // The editor reloaded on the added page. Its preview is up, from a
      // start that served the page's generation, before its file list is.
      let listed!: (value: unknown) => void;
      vi.mocked(listStorefrontThemeFiles).mockReturnValue(
        new Promise((resolve) => {
          listed = resolve;
        }) as never,
      );
      await mountWarmStartEditor({
        withoutTree: true,
        routePath,
        startGeneration: 4,
      });
      expect(shield()).toBeNull();

      await act(async () => {
        listed({
          success: true,
          message: "ok",
          data: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
        });
      });
      await waitFor(() => expect(shield()).toBeTruthy());

      // The request the frame was sent on its ready is older than the
      // attempt: the page is asked for again, and that answer lifts it.
      await waitFor(() => expect(routeRequests().at(-1)).toBeTruthy());
      const request = routeRequests().at(-1)!;
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath,
      });
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: request.routeRequestId,
        routePath,
      });
      await flush();
      await waitFor(() => expect(shield()).toBeNull());
      expect(createThemePage).not.toHaveBeenCalled();
      expect(syncAddedPage).not.toHaveBeenCalled();
    });

    it.each([
      ["served an older generation than the page's", 3],
      ["states no generation", null],
    ])(
      "asks for the preview start again when the one it holds %s, and lifts in the frame of the new one",
      async (_label, heldGeneration) => {
        useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
        sessionStorage.setItem(PAGE_ADD_STORAGE_KEY, storedOp());
        vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
          success: true,
          message: "ok",
          data: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
        } as never);

        // The editor was left and opened again in the same tab: the start
        // answer it still holds is from before the page was added.
        const { client, openRoute } = await mountWarmStartEditor({
          tree: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
          keepSearchCalls: true,
          nextStartGeneration: 4,
          ...(heldGeneration === null ? {} : { startGeneration: heldGeneration }),
          ...(heldGeneration === null ? { withoutStartGeneration: true } : {}),
        });
        const startKey = themePreviewServerQueries.forTheme(
          "storefront-1",
          "theme-1",
        ).queryKey;
        // Asked again, once, by the restore itself.
        await waitFor(() =>
          expect(
            (client.getQueryData(startKey) as { data: { sourceGeneration?: number } })
              .data.sourceGeneration,
          ).toBe(4),
        );
        await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
        await flush();
        log = [];
        reloadFrameDocument();
        fromPreview({
          type: "morph:storefront-preview-ready",
          servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
        });
        await flush();
        await openRoute(routePath);
        await waitFor(() => expect(routeRequests().at(-1)).toBeTruthy());
        expect(shield()).toBeTruthy();
        const request = routeRequests().at(-1)!;
        fromPreview({
          type: "morph:storefront-preview-structure",
          nodes: [],
          routePath,
        });
        fromPreview({
          type: "morph:storefront-preview-route-applied",
          routeRequestId: request.routeRequestId,
          routePath,
        });
        await flush();
        await waitFor(() => expect(shield()).toBeNull());
        expect(createThemePage).not.toHaveBeenCalled();
        expect(syncAddedPage).not.toHaveBeenCalled();
      },
    );

    it("restores nothing for a page the Theme no longer lists", async () => {
      sessionStorage.setItem(PAGE_ADD_STORAGE_KEY, storedOp());

      const { onSearchChange } = await mountWarmStartEditor({
        keepSearchCalls: true,
      });
      await flush();

      expect(within(panel()).queryByText("Preparing preview")).toBeNull();
      expect(onSearchChange).not.toHaveBeenCalledWith(
        expect.objectContaining({ routePath }),
      );
      expect(sessionStorage.getItem(PAGE_ADD_STORAGE_KEY)).toBeNull();
      expect(createThemePage).not.toHaveBeenCalled();
      expect(syncAddedPage).not.toHaveBeenCalled();
    });

    it("restores nothing from a record older than an attempt may run", async () => {
      // The editor holds the Theme at the generation the page was added at,
      // as it does after a reload.
      useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
      sessionStorage.setItem(
        PAGE_ADD_STORAGE_KEY,
        storedOp({ at: Date.now() - 24 * 60 * 60 * 1_000 }),
      );

      await mountWarmStartEditor({
        tree: treeAt(4, [file(sourcePath, HOME_SOURCE, 1)]),
      });
      await flush();

      expect(within(panel()).queryByText("Preparing preview")).toBeNull();
      expect(sessionStorage.getItem(PAGE_ADD_STORAGE_KEY)).toBeNull();
      expect(createThemePage).not.toHaveBeenCalled();
    });
  });
});

describe("a route change's wait for the kept frame's reload, when it runs out", () => {
  // Faked from before the mount, so the wait's timer and the heartbeat run
  // on this clock; it also moves with real time, which `waitFor` needs.
  beforeEach(() => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
        "performance",
      ],
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const address = { origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION };
  const frameElement = () => document.querySelector("iframe");
  /** Lets `ms` pass a second at a time, the frame answering as a live page. */
  async function live(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      answerFramePings(address);
    }
  }
  /** Lets `ms` pass with nothing answered. */
  async function silence(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /**
   * Adds a page down one of the two ways a kept frame is told its files
   * were written: in the add's own answer (warm), or after the route
   * change's start answered (announced). Returns once the wait is armed.
   */
  async function addPage(path: "warm" | "announced") {
    const addedRoute = `/${path}-wait`;
    const addedSource = `src/routes/${path}-wait.tsx`;
    // A start asked after the add serves the Theme with the page in it.
    vi.mocked(startThemePreviewServer).mockResolvedValue({
      success: true,
      message: "Live Preview server ready",
      data: {
        url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
        kind: "cloudflare-sandbox",
        previewRuntime: "start",
        attemptId: "server-attempt-1",
        timings: { reusedProcess: true },
        sourceGeneration: 4,
      },
    } as never);
    vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: treeAt(4, [file(addedSource, HOME_SOURCE, 1)]),
    } as never);
    createThemePage.mockResolvedValue({
      success: true,
      message: "Page added",
      data: {
        sourcePath: addedSource,
        routePath: addedRoute,
        sourceGeneration: 4,
        pageWriteMs: 40,
        ...(path === "warm"
          ? {
              previewSync: {
                status: "applied",
                attemptId: "warm-attempt-wait",
                sourceGeneration: 4,
                verifiedFixedPage: {
                  routePath: addedRoute,
                  added: true,
                  sourceGeneration: 4,
                },
                timings: { reusedProcess: true },
                syncMs: 200,
              },
            }
          : {}),
      },
    });
    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: addedRoute },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
    await waitFor(() =>
      expect(
        log.some(
          (entry) => entry.type === "morph:storefront-preview-theme-files-written",
        ),
      ).toBe(true),
    );
    return vi.mocked(startThemePreviewServer).mock.calls.length;
  }

  /** The frame on screen comes up and confirms the editor's route. */
  async function frameUp() {
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
    });
    await flush();
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: log
        .filter((entry) => entry.type === "morph:storefront-preview-set-route")
        .at(-1)?.routeRequestId,
      routePath: ROUTE_PATH,
    });
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: ROUTE_PATH,
    });
    await flush();
  }

  it("keeps waiting through a document that proves no tree for the added page, then reconnects and lifts the shield in the new frame", async () => {
    const { onSearchChange, openRoute } = await mountWarmStartEditor();
    const kept = frameElement();
    await addPage("warm");
    const addedRoute = "/warm-wait";

    // The kept frame comes up in a document that was already loading when
    // it was told of the page: nothing says it has the page's tree.
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
      documentStartedAt: frameNow() - 60_000,
    });
    await flush();
    await live(2_000);
    // The wait is not ended by it: the page is not opened in that document.
    expect(onSearchChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ routePath: addedRoute }),
    );
    expect(frameElement()).toBe(kept);

    // It runs out: the preview is framed anew from a start at the page's
    // generation.
    await live(15_000);
    await flush();
    await waitFor(() => expect(frameElement()).not.toBe(kept));
    expect(startThemePreviewServer).toHaveBeenCalled();
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
    });
    await flush();
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath: addedRoute }),
      ),
    );
    await openRoute(addedRoute);
    expect(document.querySelector("[data-page-add-preview-shield]")).toBeTruthy();
    const request = log
      .filter((entry) => entry.type === "morph:storefront-preview-set-route")
      .at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: addedRoute,
    });
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath: addedRoute,
    });
    await flush();
    await waitFor(() =>
      expect(document.querySelector("[data-page-add-preview-shield]")).toBeNull(),
    );
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  for (const path of ["warm", "announced"] as const) {
    describe(`(${path})`, () => {
      it("reconnects a frame that never announced its new document", async () => {
        await mountWarmStartEditor();
        const kept = frameElement();
        await addPage(path);
        await live(16_000);
        await flush();
        // Reconnected: a new frame replaces the kept one.
        expect(frameElement()).not.toBe(kept);
      });

      it("does not reconnect when the new document's ready was confirmed as the wait ran out", async () => {
        await mountWarmStartEditor();
        const kept = frameElement();
        await addPage(path);
        // Confirmed, and the wait runs out, before React renders the new round.
        act(() => {
          reloadFrameDocument();
          fromPreview({
            type: "morph:storefront-preview-ready",
            servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
          });
          vi.advanceTimersByTime(16_000);
        });
        await flush();
        await live(2_000);
        // Not reconnected: the kept frame, now showing its new document.
        expect(frameElement()).toBe(kept);
      });

      it("does not override an automatic failure the wait ran into", async () => {
        await mountWarmStartEditor();
        // One automatic reconnect spent: the frame stops answering.
        await silence(17_000);
        await flush();
        expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(frameElement()).toBeTruthy());
        await frameUp();
        await live(3_000);
        // The new frame stops answering too, a few seconds before the add.
        await silence(5_000);
        const kept = frameElement();
        const started = await addPage(path);
        // Its liveness failure, then the wait's end, before React renders.
        act(() => {
          vi.advanceTimersByTime(16_000);
        });
        await flush();
        await flush();
        expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBe(started);
        expect(frameElement()).toBe(kept);
        expect(screen.getByText(/Live Preview stopped responding/)).toBeTruthy();
      });

      /** One automatic reconnect spent, then the new frame fails the same way while its add's wait runs. */
      async function automaticFailureDuringWait() {
        await mountWarmStartEditor();
        await silence(17_000);
        await flush();
        expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(frameElement()).toBeTruthy());
        await frameUp();
        await live(3_000);
        await silence(5_000);
        const kept = frameElement();
        const started = await addPage(path);
        // The liveness failure lands; the wait has a few seconds left.
        await silence(12_000);
        await flush();
        expect(screen.getByText(/Live Preview stopped responding/)).toBeTruthy();
        return { kept, started };
      }

      it("keeps giving up after a late compile diagnostic from that frame", async () => {
        const { kept, started } = await automaticFailureDuringWait();
        const diagnostic = (data: Record<string, unknown>) =>
          act(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: frameEnvelope({ ...data, previewSession: PREVIEW_SESSION }),
                origin: PREVIEW_ORIGIN,
                source: currentWindow(),
              }),
            );
          });
        diagnostic({
          type: "morph:storefront-preview-diagnostic",
          kind: "progress",
          reached: ["script"],
          resources: 0,
          elapsedMs: 10,
        });
        diagnostic({
          type: "morph:storefront-preview-diagnostic",
          kind: "script-failed",
          failures: [{ path: `/__morph-theme-preview__/${ROUTE_FILE}`, status: 500 }],
          failedScripts: [`/__morph-theme-preview__/${ROUTE_FILE}`],
          elapsedMs: 120,
        });
        await flush();
        await silence(5_000);
        await flush();
        await flush();
        expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBe(started);
        expect(frameElement()).toBe(kept);
      });

      it("gives up on that frame's failure reply too, instead of reconnecting at once", async () => {
        const { kept, started } = await automaticFailureDuringWait();
        const written = log
          .filter(
            (entry) => entry.type === "morph:storefront-preview-theme-files-written",
          )
          .at(-1)!;
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: frameEnvelope({
                type: "morph:storefront-preview-theme-files-failed",
                styleRevision: written.styleRevision,
                previewSession: PREVIEW_SESSION,
              }),
              origin: PREVIEW_ORIGIN,
              source: currentWindow(),
            }),
          );
        });
        await flush();
        await flush();
        expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBe(started);
        expect(frameElement()).toBe(kept);
        // And the wait is over: its timer does nothing later either.
        await silence(5_000);
        await flush();
        expect(frameElement()).toBe(kept);
      });

      it("still reconnects at once on a healthy frame's failure reply", async () => {
        await mountWarmStartEditor();
        const kept = frameElement();
        await addPage(path);
        const written = log
          .filter(
            (entry) => entry.type === "morph:storefront-preview-theme-files-written",
          )
          .at(-1)!;
        fromPreview({
          type: "morph:storefront-preview-theme-files-failed",
          styleRevision: written.styleRevision,
        });
        await flush();
        await flush();
        expect(frameElement()).not.toBe(kept);
      });

      it("still reconnects when an interruption is reported after the source read failed during the wait", async () => {
        const { client } = await mountWarmStartEditor();
        const kept = frameElement();
        await addPage(path);
        // The Theme source cannot be read: the preview fails, of that cause.
        vi.mocked(listStorefrontThemeFiles).mockRejectedValue(
          new Error("source read failed"),
        );
        await act(async () => {
          await client
            .refetchQueries({
              queryKey: storefrontThemeFileQueries.tree("storefront-1", "theme-1")
                .queryKey,
            })
            .catch(() => {});
        });
        await flush();
        expect(screen.getByText(/could not load the Theme source/)).toBeTruthy();
        // Then the page reports an interrupted load, which takes no recovery
        // from a preview that has already failed.
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: frameEnvelope({
                type: "morph:storefront-preview-diagnostic",
                kind: "script-failed",
                failures: [{ path: `/__morph-theme-preview__/${ROUTE_FILE}`, status: 503 }],
                failedScripts: [`/__morph-theme-preview__/${ROUTE_FILE}`],
                elapsedMs: 120,
                previewSession: PREVIEW_SESSION,
              }),
              origin: PREVIEW_ORIGIN,
              source: currentWindow(),
            }),
          );
        });
        await flush();
        expect(frameElement()).toBe(kept);
        // No automatic attempt was spent, so the wait's end reconnects.
        await silence(16_000);
        await flush();
        await flush();
        expect(frameElement()).not.toBe(kept);
      });
    });
  }
});

describe("a page added while the preview's start is still in flight", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const startKey = themePreviewServerQueries.forTheme(
    "storefront-1",
    "theme-1",
  ).queryKey;
  /** A preview start's answer, having read the source at `sourceGeneration`. */
  const startAnswer = (sourceGeneration: number | null) => ({
    success: true,
    message: "Live Preview server ready",
    data: {
      url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
      kind: "cloudflare-sandbox",
      previewRuntime: "start",
      attemptId: "server-attempt-1",
      timings: { reusedProcess: true },
      ...(sourceGeneration === null ? {} : { sourceGeneration }),
    },
  });
  const created = (routePath: string, generation = 4) => {
    const sourcePath = `src/routes${routePath}.tsx`;
    return {
      success: true,
      message: "Page added",
      data: {
        sourcePath,
        routePath,
        sourceGeneration: generation,
        file: file(sourcePath, HOME_SOURCE, 1),
        pageWriteMs: 40,
      },
    };
  };
  const applied = (routePath: string, generation = 4) => ({
    status: "applied",
    attemptId: `warm-attempt-${routePath}`,
    sourceGeneration: generation,
    verifiedFixedPage: { routePath, added: true, sourceGeneration: generation },
    timings: { reusedProcess: true },
    syncMs: 200,
  });
  const submitAdd = (routePath: string) => {
    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: routePath },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
  };
  const writtenFor = (routePath: string) =>
    log
      .filter(
        (entry) =>
          entry.type === "morph:storefront-preview-theme-files-written" &&
          entry.fixedPage?.routePath === routePath,
      )
      .at(-1);
  const routeRequests = () =>
    log.filter((entry) => entry.type === "morph:storefront-preview-set-route");
  const requestedRoute = (request: Posted) =>
    (request as Posted & { routePath?: string | null }).routePath ?? "/";
  const shield = () => document.querySelector("[data-page-add-preview-shield]");
  const pageRow = (routePath: string) =>
    within(panel())
      .getAllByRole("listitem")
      .find((item) => within(item).queryByText(routePath) !== null) ?? null;
  /** The pages the editor asked the router for, in order. */
  const pagesAsked = (onSearchChange: ReturnType<typeof vi.fn>) =>
    onSearchChange.mock.calls
      .map(([next]) => next as Record<string, unknown>)
      .filter((next) => "routePath" in next || "templateId" in next)
      .map((next) => (next.routePath as string | undefined) ?? "/");
  const phases = () =>
    vi
      .mocked(console.info)
      .mock.calls.filter(([label]) => label === "[preview-page-add]")
      .map(([, json]) => (JSON.parse(String(json)) as { phase: string }).phase);

  // What the preview's own file sync is answered: nothing to change.
  beforeEach(() => {
    vi.mocked(applyThemePreviewFiles).mockResolvedValue({
      success: true,
      message: "ok",
      data: { changed: [] },
    } as never);
  });

  /**
   * The editor as it opens: its preview start asked for and not answered
   * yet (`start`), so no frame is up. A start asked after that one answers
   * at `laterStartGeneration`.
   */
  async function mountWithStartInFlight(laterStartGeneration = 4) {
    modelCurrentBridge();
    const start = deferred<unknown>();
    vi.mocked(startThemePreviewServer)
      .mockReturnValueOnce(start.promise as never)
      .mockResolvedValue(startAnswer(laterStartGeneration) as never);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
      treeAt(3) as never,
    );
    const onSearchChange = vi.fn();
    const shellAt = (routePath: string) => (
      <QueryClientProvider client={client}>
        <VisualEditorShell
          context={startContext}
          search={
            {
              template: "index",
              templateId: "template-1",
              routePath,
              viewport: "desktop",
            } as StorefrontThemeEditorSearch
          }
          onSearchChange={onSearchChange}
          navigatingRoutePath={routePath}
          currentUser={OWNER}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(shellAt(ROUTE_PATH));
    openRailPanel("Pages");
    const openRoute = async (routePath: string) => {
      rerender(shellAt(routePath));
      await flush();
    };
    await flush();
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(document.querySelector("iframe")).toBeNull();
    onSearchChange.mockClear();
    log = [];
    return { onSearchChange, client, openRoute, start };
  }

  /**
   * A page added while the start is out: committed and listed, and the
   * editor taken to it. Nothing has been asked of the preview for it.
   */
  async function addedDuringStart(
    routePath = "/t1210",
    options: { laterStartGeneration?: number } = {},
  ) {
    const mounted = await mountWithStartInFlight(options.laterStartGeneration);
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    createThemePage.mockResolvedValue(created(routePath));
    submitAdd(routePath);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(`Added ${routePath}`),
    );
    await waitFor(() =>
      expect(mounted.onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath }),
      ),
    );
    await mounted.openRoute(routePath);
    await flush();
    expect(shield()).toBeTruthy();
    expect(syncAddedPage).not.toHaveBeenCalled();
    // The start that was out is the one still waited for: no other is asked.
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual(["created"]);
    return { ...mounted, routePath };
  }

  /** The start that was in flight answers, having read the source before the add. */
  const answerStart = async (
    start: { resolve: (value: unknown) => void },
    sourceGeneration: number | null = 3,
  ) => {
    await act(async () => {
      start.resolve(startAnswer(sourceGeneration));
    });
    await flush();
  };
  /** The frame the editor mounted announces its document. */
  const frameUp = async () => {
    await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
    });
    await flush();
  };
  /** A document without the page answers its request from Home. */
  const answerFromHome = async () => {
    const request = routeRequests().at(-1)!;
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: ROUTE_PATH,
    });
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath: ROUTE_PATH,
      status: "applied",
      routeMatched: false,
    });
    await flush();
    return request;
  };
  /** The frame answers the latest request with the page, and reports it. */
  const showPage = async (routePath: string) => {
    const request = routeRequests().at(-1)!;
    expect(requestedRoute(request)).toBe(routePath);
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath,
      status: "applied",
    });
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
    await flush();
  };
  const pickHome = async (openRoute: (routePath: string) => Promise<void>) => {
    act(() => {
      screen.getByTitle("Preview /").click();
    });
    await flush();
    await openRoute(ROUTE_PATH);
  };

  it("syncs the saved page once when the start answers from before the add, and shows it under the frame that start gave", async () => {
    const { routePath, start, onSearchChange } = await addedDuringStart();
    const sync = deferred<unknown>();
    syncAddedPage.mockReturnValue(sync.promise);

    await answerStart(start);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    const asked = lastSyncAsked();
    expect(asked).toMatchObject({
      routePath,
      sourcePath: "src/routes/t1210.tsx",
      sourceGeneration: 4,
      opId: (
        createThemePage.mock.calls[0]![0] as { data: { writeAttemptId: string } }
      ).data.writeAttemptId,
    });

    // The frame comes up in a document of the old tree: it has no such page.
    await frameUp();
    const early = await answerFromHome();
    // (This harness's frame names no capabilities, so the editor has asked
    // once what is serving it: nothing to do with the page.)
    const startsAsked = vi.mocked(startThemePreviewServer).mock.calls.length;
    expect(requestedRoute(early)).toBe(routePath);
    expect(shield()).toBeTruthy();
    expect(pagesAsked(onSearchChange)).not.toContain("/");

    // The running preview takes the page; the frame applies its tree.
    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    expect(routeRequests().at(-1)!.routeRequestId).not.toBe(early.routeRequestId);
    await showPage(routePath);
    await waitFor(() => expect(shield()).toBeNull());

    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    // No other start was asked for the page: the one that was out served it.
    expect(vi.mocked(startThemePreviewServer).mock.calls.length).toBe(startsAsked);
    expect(within(panel()).queryByText("Preview failed")).toBeNull();
    expect(pagesAsked(onSearchChange)).not.toContain("/");
    expect(phases()).toEqual(["created", "sync-sent", "sync-answered", "shown"]);
  });

  it("does the same when the start states no generation", async () => {
    const { start } = await addedDuringStart();
    await answerStart(start, null);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more when the start answers with the page's generation", async () => {
    const { routePath, start, onSearchChange } = await addedDuringStart();
    await answerStart(start, 4);
    await frameUp();
    await showPage(routePath);
    await waitFor(() => expect(shield()).toBeNull());
    expect(syncAddedPage).not.toHaveBeenCalled();
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(pagesAsked(onSearchChange)).not.toContain("/");
  });

  it("shows the page in a frame started anew when the sync answers before the first frame is up", async () => {
    const { routePath, start, onSearchChange } = await addedDuringStart();
    await answerStart(start);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    // The sync (answered `fallback` by this harness) leaves the preview to
    // a start from storage, which has the page.
    await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalledTimes(2));
    await flush();
    await frameUp();
    await showPage(routePath);
    await waitFor(() => expect(shield()).toBeNull());
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(within(panel()).queryByText("Preview failed")).toBeNull();
    expect(pagesAsked(onSearchChange)).not.toContain("/");
  });

  it("warm: a preview that is up takes the add with one sync, and a later start answer from before the add sends no other", async () => {
    const { client, onSearchChange, openRoute } = await mountWarmStartEditor();
    const routePath = "/t1210b";
    vi.mocked(listStorefrontThemeFiles).mockImplementation(
      () => new Promise(() => {}) as never,
    );
    createThemePage.mockResolvedValue(created(routePath));
    const sync = deferred<unknown>();
    syncAddedPage.mockReturnValue(sync.promise);
    submitAdd(routePath);
    await waitFor(() => expect(syncAddedPage).toHaveBeenCalledTimes(1));
    const asked = lastSyncAsked();

    // The start's answer is told again, as of before the add.
    await act(async () => {
      client.setQueryData(startKey, {
        ...(client.getQueryData(startKey) as object),
      } as never);
    });
    await flush();
    expect(syncAddedPage).toHaveBeenCalledTimes(1);

    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await waitFor(() => expect(writtenFor(routePath)).toBeTruthy());
    fromPreview({
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision: writtenFor(routePath)!.styleRevision,
      fixedPageApplied: true,
    });
    await flush();
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ routePath }),
      ),
    );
    await openRoute(routePath);
    await showPage(routePath);
    await waitFor(() => expect(shield()).toBeNull());
    expect(createThemePage).toHaveBeenCalledTimes(1);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
  });

  it("the author picks Home while the start is out: its answer sends no sync and the editor stays on Home", async () => {
    const { routePath, start, onSearchChange, openRoute } =
      await addedDuringStart();
    await pickHome(openRoute);
    expect(shield()).toBeNull();
    onSearchChange.mockClear();

    await answerStart(start);
    await frameUp();
    const request = routeRequests().at(-1)!;
    expect(requestedRoute(request)).toBe("/");
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath: ROUTE_PATH,
      status: "applied",
    });
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: ROUTE_PATH,
    });
    await flush();
    await flush();

    expect(syncAddedPage).not.toHaveBeenCalled();
    expect(pagesAsked(onSearchChange)).not.toContain(routePath);
    expect(routeRequests().map(requestedRoute)).not.toContain(routePath);
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  it("the author picks Home while the sync is out: its answer does not take the editor or the canvas back", async () => {
    const { routePath, start, onSearchChange, openRoute } =
      await addedDuringStart();
    const sync = deferred<unknown>();
    syncAddedPage.mockReturnValue(sync.promise);
    await answerStart(start);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    const asked = lastSyncAsked();
    await frameUp();
    await answerFromHome();

    await pickHome(openRoute);
    expect(shield()).toBeNull();
    onSearchChange.mockClear();
    const before = routeRequests().length;

    await act(async () => {
      sync.resolve(syncAnswer(asked, applied(routePath)));
    });
    await flush();
    await flush();

    expect(pagesAsked(onSearchChange)).not.toContain(routePath);
    expect(routeRequests().slice(before).map(requestedRoute)).not.toContain(
      routePath,
    );
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "is answered as failed",
      (asked: SyncAsked): Promise<unknown> =>
        Promise.resolve(
          syncAnswer(asked, {
            status: "failed",
            reason: "SSR_VERIFY_FAILED",
            syncMs: 300,
          }),
        ),
    ],
    [
      "is refused",
      (): Promise<unknown> =>
        Promise.resolve({
          success: false,
          message: "Sign in to preview this theme.",
          error: "UNAUTHORIZED",
        }),
    ],
  ])(
    "says Preview failed with Retry at once when the sync %s, keeping the page",
    async (_label, answer) => {
      const { routePath, start } = await addedDuringStart();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      syncAddedPage.mockImplementation(({ data }: { data: SyncAsked }) =>
        answer(data),
      );
      await answerStart(start);
      expect(syncAddedPage).toHaveBeenCalledTimes(1);
      await flush();

      // At once: no timer ran, and no other start was asked in its place.
      expect(within(pageRow(routePath)!).getByText("Preview failed")).toBeTruthy();
      expect(
        within(shield() as HTMLElement).getByText("Page added · Preview failed"),
      ).toBeTruthy();
      expect(
        within(shield() as HTMLElement).getByRole("button", {
          name: "Retry preview",
        }),
      ).toBeTruthy();
      expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
      expect(createThemePage).toHaveBeenCalledTimes(1);

      // Retry asks for the preview only.
      fireEvent.click(
        within(shield() as HTMLElement).getByRole("button", {
          name: "Retry preview",
        }),
      );
      await flush();
      await waitFor(() =>
        expect(startThemePreviewServer).toHaveBeenCalledTimes(2),
      );
      expect(createThemePage).toHaveBeenCalledTimes(1);
      expect(syncAddedPage).toHaveBeenCalledTimes(1);
    },
  );

  it("sends no second sync for a second ready or another start answer from before the add", async () => {
    const { client, start } = await addedDuringStart();
    const sync = deferred<unknown>();
    syncAddedPage.mockReturnValue(sync.promise);
    await answerStart(start);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);

    await frameUp();
    await answerFromHome();
    // The frame loads another document by itself.
    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: { kind: "known", instance: { session: SESSION, serial: 1 } },
    });
    await flush();
    // The start's answer is told again, still of before the add.
    await act(async () => {
      client.setQueryData(startKey, startAnswer(3) as never);
    });
    await flush();
    await act(async () => {
      client.setQueryData(startKey, startAnswer(null) as never);
    });
    await flush();

    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  it("sends no second sync when the start asked after the first one's answer is from before the add too", async () => {
    // The harness answers the sync `fallback`: the preview is started from
    // storage, and that start still states the old generation.
    const { start } = await addedDuringStart("/t1210", {
      laterStartGeneration: 3,
    });
    await answerStart(start);
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalledTimes(2));
    await flush();
    await frameUp();
    await flush();
    expect(syncAddedPage).toHaveBeenCalledTimes(1);
    expect(createThemePage).toHaveBeenCalledTimes(1);
  });

  describe("the page is deleted while the start is out", () => {
    const deletePage = async (routePath: string, generation: number) => {
      deleteThemePage.mockResolvedValue({
        success: true,
        message: "Page deleted",
        data: {
          routePath,
          sourcePath: `src/routes${routePath}.tsx`,
          sourceGeneration: generation,
        },
      });
      vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
        success: true,
        message: "ok",
        data: treeAt(generation),
      } as never);
      fireEvent.click(
        within(panel()).getByRole("button", { name: `Delete page ${routePath}` }),
      );
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", {
          name: "Delete page",
        }),
      );
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(`Deleted ${routePath}`),
      );
      await waitFor(() => expect(pageRow(routePath)).toBeNull());
    };

    it("its answer sends no sync for the deleted page and does not open it", async () => {
      const { routePath, start, onSearchChange, openRoute } =
        await addedDuringStart("/gone");
      await deletePage(routePath, 5);
      await openRoute(ROUTE_PATH);
      onSearchChange.mockClear();

      await answerStart(start);
      await frameUp();
      await flush();

      expect(syncAddedPage).not.toHaveBeenCalled();
      expect(pagesAsked(onSearchChange)).not.toContain(routePath);
      expect(routeRequests().map(requestedRoute)).not.toContain(routePath);
      expect(createThemePage).toHaveBeenCalledTimes(1);
    });

    it("added again at the same path: the answer syncs the second add once, and never the first", async () => {
      const { routePath, start, onSearchChange, openRoute } =
        await addedDuringStart("/again");
      const firstOp = (
        createThemePage.mock.calls[0]![0] as { data: { writeAttemptId: string } }
      ).data.writeAttemptId;
      await deletePage(routePath, 5);
      await openRoute(ROUTE_PATH);
      onSearchChange.mockClear();

      vi.mocked(listStorefrontThemeFiles).mockImplementation(
        () => new Promise(() => {}) as never,
      );
      createThemePage.mockResolvedValue(created(routePath, 6));
      submitAdd(routePath);
      await waitFor(() => expect(createThemePage).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(onSearchChange).toHaveBeenCalledWith(
          expect.objectContaining({ routePath }),
        ),
      );
      await openRoute(routePath);
      await flush();
      expect(syncAddedPage).not.toHaveBeenCalled();

      await answerStart(start);
      expect(syncAddedPage).toHaveBeenCalledTimes(1);
      const asked = lastSyncAsked();
      expect(asked.sourceGeneration).toBe(6);
      expect(asked.opId).not.toBe(firstOp);
      expect(asked.opId).toBe(
        (createThemePage.mock.calls[1]![0] as { data: { writeAttemptId: string } })
          .data.writeAttemptId,
      );
      expect(pagesAsked(onSearchChange)).not.toContain("/");
    });
  });
});
