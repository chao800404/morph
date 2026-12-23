import { openRailPanel } from "./editor-panel-rail.test-helper";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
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
  probeThemePreviewAddress,
  startThemePreviewServer,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE,
  VisualEditorShell,
  type EditorNavigationGuard,
} from "./visual-editor-shell";
import {
  answerFramePings,
  enablePresentationAcks,
  frameEnvelope,
  LIVE_FRAME_CAPABILITIES,
  modelCurrentBridge,
  reloadFrameDocument,
  sendFrameReady,
} from "@/lib/test-utils/preview-frame-handshake";

/**
 * The author moving inside the preview frame — a `<Link>`, back, forward —
 * and the editor following.
 *
 * The frame names the route it is on in every structure report. A report that
 * does not name the editor's route is set aside, as before; when the editor
 * is asking the frame for nothing (the latest set-route, sent to this frame
 * in this ready round, is answered, and no switch of its own is waiting or
 * under way), and the report names exactly one static Theme page, the editor
 * switches there through the switch a page row asks for. The report the frame
 * sends after that switch's own set-route is answered is the one taken.
 *
 * The harness plays the router: `onSearchChange` asks the shell's leave guard
 * first, as `useBlocker` does, and moves the location only when the guard
 * lets it. A test can hold the load, so `search` stays where it was while the
 * router is heading elsewhere. The frame is played by messages on `window`
 * that pass the transport's origin, source and session checks.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    updateStorefrontThemeSectionProps: updateSectionProps,
    getStorefrontThemeEditor: getThemeEditor,
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    listStorefrontThemeFiles: vi.fn(),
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
  }),
);
vi.mock(
  "@/server/storefront/storefront-preview-media.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    signThemePreviewMedia: vi.fn(),
  }),
);
vi.mock("./editor-media-picker-popover", () => ({
  EditorMediaPickerPopover: () => null,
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
// Code Mode mounts the Code workspace; Monaco itself is not what is tested.
vi.mock("@monaco-editor/react", () => ({
  default: () => <textarea aria-label="Code editor" />,
}));
vi.mock("./editor-code-language-support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./editor-code-language-support")>()),
  configureThemeTypeScript: vi.fn(),
  disposeThemeWorkspaceModels: vi.fn(),
  ensureThemeWorkspaceModels: vi.fn(),
  registerTailwindCompletionProvider: vi.fn(() => ({ dispose: vi.fn() })),
}));

const context = {
  previewChannel: { editorOrigin: EDITOR_ORIGIN, sessionId: PREVIEW_SESSION },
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

const homeSearch = {
  template: "index",
  templateId: "template-1",
  viewport: "desktop",
} as StorefrontThemeEditorSearch;

const routeSource = (id: string, options = "{ component: () => <main /> }") =>
  `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${id}")(${options});\n`;
const file = (path: string, content: string) => ({
  id: `file-${path}`,
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path,
  content,
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-10-17T00:00:00.000Z",
  updatedAt: "2026-10-17T00:00:00.000Z",
});
/**
 * Two static pages besides Home, and one of each kind of route the editor
 * must not follow to: a dynamic page, a pathless layout, a layout and a
 * handler-only route. `/nowhere` is in no file at all.
 *
 * `/shop` is a layout because a route nests under it (`shop/cart.tsx`); a
 * directory route file with a component and nothing under it
 * (`company/route.tsx`) is the page at its path, as TanStack Router serves
 * it (PR #495 round 4, Codex 4: `/shop` here used to be such a file, and was
 * taken for a layout by its name alone).
 */
const FILES = [
  file("src/routes/index.tsx", routeSource("/")),
  file("src/routes/b.tsx", routeSource("/b")),
  file("src/routes/c.tsx", routeSource("/c")),
  file("src/routes/products/$handle.tsx", routeSource("/products/$handle")),
  file("src/routes/deals/_promo.tsx", routeSource("/deals/_promo")),
  file("src/routes/shop/route.tsx", routeSource("/shop")),
  file("src/routes/shop/cart.tsx", routeSource("/shop/cart")),
  file("src/routes/company/route.tsx", routeSource("/company")),
  file(
    "src/routes/api.tsx",
    routeSource(
      "/api",
      "{ server: { handlers: { GET: () => new Response('ok') } } }",
    ),
  ),
];
const tree = () => ({
  files: FILES,
  tree: [
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: [
        {
          name: "routes",
          path: "src/routes",
          isDirectory: true,
          children: FILES.map((entry) => ({
            name: entry.path.slice("src/routes/".length),
            path: entry.path,
            isDirectory: false,
          })),
        },
      ],
    },
  ],
  sourceGeneration: 1,
  latestPublishedRevision: null,
});

const heroNode = {
  id: "hero:node:heading",
  parentId: null,
  sectionId: "hero",
  label: "Heading",
  kind: "heading",
  tagName: "h1",
  target: {
    sectionId: "hero",
    nodeId: "hero:node:heading",
    elementKey: "heading",
    fieldKey: "heading",
    fieldPath: "heading",
    isSection: false,
  },
};
/** The one element a page's report lists, told apart by its tag. */
const pageNode = (routePath: string, tagName: string) => ({
  id: `${routePath}:node:title`,
  parentId: null,
  sectionId: routePath,
  label: "Title",
  kind: "heading",
  tagName,
  target: {
    sectionId: routePath,
    nodeId: `${routePath}:node:title`,
    elementKey: "title",
    isSection: false,
  },
});

type Posted = {
  type: string;
  routePath?: string | null;
  routeRequestId?: number;
  navigationIntent?: "author" | "frame-follow";
  followEpoch?: number;
  selectionRevision?: number;
  sectionId?: string | null;
  nodeId?: string | null;
};
let log: Posted[] = [];

type Harness = {
  /** Every change the shell asked the router for, in order. */
  asked: Array<Partial<StorefrontThemeEditorSearch>>;
  /** The location the shell is showing now. */
  search: () => StorefrontThemeEditorSearch;
  /** Holds the next load: `search` stays put until `finishLoad`. */
  holdLoads: () => void;
  /** Finishes the held load; later ones are not held. */
  finishLoad: () => void;
  /**
   * Holds the router's call to the guard for the next page switch, as a
   * router still resolving the navigation does; `runGuard` makes it.
   */
  deferGuard: () => void;
  /** Makes the held guard call; resolves with the guard's answer. */
  runGuard: () => Promise<boolean>;
};

function renderRouted(initial: StorefrontThemeEditorSearch = homeSearch) {
  const harness = { asked: [] } as unknown as Harness;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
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
    tree() as never,
  );
  const guardRef: { current: EditorNavigationGuard | null } = { current: null };
  let holding = false;
  let deferringGuard = false;
  let heldGuard: (() => Promise<boolean>) | null = null;
  harness.deferGuard = () => {
    deferringGuard = true;
  };
  harness.runGuard = () => {
    const ask = heldGuard;
    heldGuard = null;
    if (!ask) throw new Error("no guard call is held");
    return ask();
  };

  function Routed() {
    const [search, setSearch] = useState(initial);
    const [heading, setHeading] = useState(initial);
    harness.search = () => search;
    harness.holdLoads = () => {
      holding = true;
    };
    harness.finishLoad = () => {
      holding = false;
      act(() => setSearch(heading));
    };
    const onSearchChange = (next: Partial<StorefrontThemeEditorSearch>) => {
      harness.asked.push(next);
      const merged = { ...heading, ...next };
      // Like the route's search middleware: Home carries no path.
      if (merged.routePath === "/") delete merged.routePath;
      const go = () => {
        setHeading(merged);
        if (!holding) setSearch(merged);
      };
      const switchesPage =
        (merged.routePath ?? "/") !== (heading.routePath ?? "/") ||
        merged.templateId !== heading.templateId;
      if (!switchesPage || !guardRef.current) {
        go();
        return;
      }
      const guard = guardRef.current;
      const ask = () =>
        guard("switch-page").then((blocked) => {
          if (!blocked) go();
          return blocked;
        });
      if (deferringGuard) {
        deferringGuard = false;
        heldGuard = ask;
        return;
      }
      // As `useBlocker` does: the location moves only once the guard says so.
      void ask();
    };
    return (
      <VisualEditorShell
        context={context}
        search={search}
        onSearchChange={onSearchChange}
        navigatingRoutePath={heading.routePath || "/"}
        navigationGuardRef={guardRef}
      />
    );
  }

  render(
    <QueryClientProvider client={client}>
      <Routed />
    </QueryClientProvider>,
  );
  return harness;
}

const currentWindow = () =>
  document.querySelector("iframe")?.contentWindow ?? null;
const event = (data: Record<string, unknown>) =>
  new MessageEvent("message", {
    data: frameEnvelope({ ...data, previewSession: PREVIEW_SESSION }),
    origin: PREVIEW_ORIGIN,
    source: currentWindow(),
  });
function fromPreview(data: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(event(data));
  });
  answerFramePings({ origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION });
}
/** Delivered outside act: React has not committed what the handler set. */
function fromPreviewUncommitted(data: Record<string, unknown>) {
  window.dispatchEvent(event(data));
  answerFramePings(
    { origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION },
    { committed: false },
  );
}
const report = (routePath: string | undefined, nodes: unknown[] = []) =>
  fromPreview({
    type: "morph:storefront-preview-structure",
    nodes,
    ...(routePath === undefined ? {} : { routePath }),
  });
const applied = (routeRequestId: number | undefined, routePath: string) =>
  fromPreview({
    type: "morph:storefront-preview-route-applied",
    routeRequestId,
    routePath,
  });

/** Lets work settle; moves the clock when a test has frozen it. */
const tick = (ms = 20) =>
  act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
    else await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** The style revision the editor last sent the frame; 0 before any. */
const latestStyleRevision = () =>
  Number(
    log
      .map((message) => (message as { styleRevision?: unknown }).styleRevision)
      .filter((revision) => revision !== undefined)
      .at(-1) ?? 0,
  );
const routeRequests = () =>
  log.filter(
    (message) => message.type === "morph:storefront-preview-set-route",
  );
const latestRequest = () => routeRequests().at(-1);
/** The routes the shell asked the router to switch to. */
const routesAsked = (harness: Harness) =>
  harness.asked
    .filter((next) => "routePath" in next)
    .map((next) => next.routePath);
const shownRoute = (harness: Harness) => harness.search().routePath ?? "/";

/**
 * Renders on `initial`, brings the frame up and lets it answer the editor's
 * route request: the editor is asking it for nothing.
 */
async function settled(initial: StorefrontThemeEditorSearch = homeSearch) {
  const harness = renderRouted(initial);
  await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
  sendFrameReady(
    { origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION },
    LIVE_FRAME_CAPABILITIES,
    {
      servedInstance: {
        kind: "known",
        instance: { session: SESSION, serial: 1 },
      },
    },
  );
  await tick(0);
  const request = latestRequest();
  // Precondition: the frame was sent the route on screen.
  expect(request?.routePath ?? "/").toBe(initial.routePath ?? "/");
  applied(request?.routeRequestId, initial.routePath ?? "/");
  report(initial.routePath ?? "/");
  // Allow the frame's post-commit presentation acknowledgements to settle
  // before tests issue a write or guarded navigation.
  await tick(10);
  return harness;
}

/** The frame answers the editor's latest request from `routePath`. */
async function frameAnswers(routePath: string, nodes: unknown[] = []) {
  const request = latestRequest();
  expect(request?.routePath ?? "/").toBe(routePath);
  applied(request?.routeRequestId, routePath);
  report(routePath, nodes);
  await tick(0);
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
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(1, {
    storefrontId: "storefront-1",
    themeId: "theme-1",
  });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockReset();
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: context,
  });
  updateSectionProps.mockReset();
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
    async () => ({ success: true, message: "ok", data: tree() }) as never,
  );
  vi.mocked(startThemePreviewServer).mockReset();
  vi.mocked(startThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server ready",
    data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
  } as never);
  vi.mocked(touchThemePreviewServer).mockReset();
  vi.mocked(touchThemePreviewServer).mockImplementation(
    async () =>
      ({
        success: true,
        message: "Live Preview server checked",
        data: {
          previewId: "preview-1",
          serving: true,
          servedInstance: { session: SESSION, serial: 1 },
        },
      }) as never,
  );
  vi.mocked(applyThemePreviewFiles).mockReset();
  vi.mocked(applyThemePreviewFiles).mockImplementation(
    async (request: unknown) => {
      const files = (request as { data: { files: Array<{ path: string }> } })
        .data.files;
      return {
        success: true,
        message: "Live Preview files written",
        data: {
          previewId: "preview-1",
          changed: [],
          unchanged: files.map((entry) => entry.path),
          skipped: [],
          servedInstance: { session: SESSION, serial: 1 },
        },
      } as never;
    },
  );
  vi.mocked(probeThemePreviewAddress).mockReset();
  vi.mocked(probeThemePreviewAddress).mockResolvedValue({
    success: true,
    message: "ok",
    data: { state: "unknown" },
  } as never);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("following the author's navigation inside the preview frame", () => {
  it("does not take the report a frame sends with its ready as a navigation", async () => {
    // A current bridge: each document names itself and answers the editor's
    // pings (C5 option A), so a reload in the frame is a confirmed new document.
    modelCurrentBridge();
    // On a page that is not the one every frame boots on.
    const harness = await settled({ ...homeSearch, routePath: "/b" });
    expect(shownRoute(harness)).toBe("/b");
    const before = routeRequests().length;

    // The frame reloads itself: ready, and at once the report of the page it
    // booted on — both before the editor has sent this round's request. The
    // last request it knows of was answered, but by the frame's last round.
    reloadFrameDocument();
    enablePresentationAcks({
      origin: PREVIEW_ORIGIN,
      session: PREVIEW_SESSION,
    });
    fromPreviewUncommitted({
      type: "morph:storefront-preview-ready",
      capabilities: [...LIVE_FRAME_CAPABILITIES],
      servedInstance: {
        kind: "known",
        instance: { session: SESSION, serial: 1 },
      },
    });
    fromPreviewUncommitted({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/",
    });
    await act(async () => {});
    await tick(0);

    // Precondition: this round's request went out after the boot report.
    expect(routeRequests().length).toBeGreaterThan(before);
    expect(routesAsked(harness)).toEqual([]);
    expect(shownRoute(harness)).toBe("/b");
    // And the frame is sent back to the page the editor shows.
    expect(latestRequest()?.routePath).toBe("/b");
  });

  it("switches once to the static page a <Link> took the frame to, and selects there", async () => {
    const harness = await settled();
    const requestsBefore = routeRequests().length;

    // The author follows a link inside the frame; its DOM settles in steps.
    report("/b");
    report("/b");
    await tick(0);
    report("/b");
    await tick(0);

    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/b");
    // The switch's own request, the way a page row's switch sends one.
    expect(routeRequests().length).toBe(requestsBefore + 1);
    expect(latestRequest()?.routePath).toBe("/b");

    // Its answer, then the report it is followed by, which is taken.
    await frameAnswers("/b", [pageNode("/b", "h3")]);
    expect(routesAsked(harness)).toEqual(["/b"]);
    const row = await screen.findByText("h3");
    log = [];
    act(() => {
      row.closest("button")?.click();
    });
    await tick(0);
    const ask = log.find(
      (message) =>
        message.type === "morph:storefront-preview-set-selection-mode" &&
        message.selectionRevision !== undefined,
    );
    expect(ask, "the selection the tree row asks the frame for").toBeTruthy();
    expect(harness.asked.at(-1)).toEqual({ section: "/b" });
  });

  it("follows back and forward the same way", async () => {
    const harness = await settled();
    report("/b");
    await tick(0);
    await frameAnswers("/b");

    // Back, to Home.
    report("/");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b", "/"]);
    expect(shownRoute(harness)).toBe("/");
    await frameAnswers("/");

    // Forward, to /b again.
    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b", "/", "/b"]);
    expect(shownRoute(harness)).toBe("/b");
    await frameAnswers("/b");
    expect(routesAsked(harness)).toEqual(["/b", "/", "/b"]);
  });

  it("takes an index route's trailing slash as its page", async () => {
    const harness = await settled();
    report("/c/");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/c"]);
  });

  it("follows to a directory route file that serves its path", async () => {
    const harness = await settled();
    report("/company");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/company"]);
    expect(shownRoute(harness)).toBe("/company");
  });

  describe("does not follow", () => {
    it("while the frame has not answered the editor's own switch", async () => {
      const harness = await settled();
      // A page row's switch: the editor sends /c and the frame has not
      // arrived. A report from the page it is leaving is not a navigation.
      openRailPanel("Pages");
      const row = await screen.findByTitle("Preview /c");
      act(() => row.click());
      await tick(0);
      expect(shownRoute(harness)).toBe("/c");
      expect(latestRequest()?.routePath).toBe("/c");

      // The page row asks for /c itself, and its pending switch asks again
      // while the guard decides; only /c is ever asked for.
      const asked = routesAsked(harness).length;
      expect(new Set(routesAsked(harness))).toEqual(new Set(["/c"]));

      report("/");
      await tick(0);
      report("/b");
      await tick(0);
      expect(routesAsked(harness)).toHaveLength(asked);
      expect(shownRoute(harness)).toBe("/c");

      // Once answered, the editor follows again.
      await frameAnswers("/c");
      report("/b");
      await tick(0);
      expect(routesAsked(harness).slice(asked)).toEqual(["/b"]);
    });

    it("while a switch of the editor's own is waiting for the router", async () => {
      const harness = await settled();
      harness.holdLoads();
      openRailPanel("Pages");
      const row = await screen.findByTitle("Preview /c");
      act(() => row.click());
      await tick(0);
      // The router is heading to /c; the editor still shows Home.
      expect(new Set(routesAsked(harness))).toEqual(new Set(["/c"]));
      expect(shownRoute(harness)).toBe("/");

      report("/b");
      await tick(0);
      expect(new Set(routesAsked(harness))).toEqual(new Set(["/c"]));
      harness.finishLoad();
      await tick(0);
      expect(shownRoute(harness)).toBe("/c");
      expect(new Set(routesAsked(harness))).toEqual(new Set(["/c"]));
    });

    it.each([
      ["a dynamic route", "/products/$handle"],
      ["a route in no file", "/nowhere"],
      ["a pathless layout", "/deals"],
      ["a layout", "/shop"],
      ["a handler-only route", "/api"],
    ])("to %s", async (_label, routePath) => {
      const harness = await settled();
      report(routePath);
      await tick(0);
      expect(routesAsked(harness)).toEqual([]);
      expect(shownRoute(harness)).toBe("/");
    });

    it("a report that names no route", async () => {
      const harness = await settled({ ...homeSearch, routePath: "/b" });
      report(undefined);
      await tick(0);
      expect(routesAsked(harness)).toEqual([]);
      expect(shownRoute(harness)).toBe("/b");
    });
  });

  it("stays where it is when the leave guard keeps the author on the page", async () => {
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "The heading is too long.",
    });
    const harness = await settled();
    // An edit on Home still waiting out its debounce.
    report("/", [heroNode]);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    // Frozen from here, so the edit is sent by the switch, not the debounce.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Hello",
      originalValue: "Welcome",
    });
    await tick(0);
    const requestsBefore = routeRequests().length;

    report("/b");
    await tick(0);
    // W1 change 3: the frame moving alone neither navigates nor sends the
    // edit; the author is told, and only their click goes there.
    expect(routesAsked(harness)).toEqual([]);
    expect(updateSectionProps).not.toHaveBeenCalled();
    act(() => {
      screen.getByRole("button", { name: "Go there" }).click();
    });
    await tick(0);
    // The switch was asked for, the save it waited on failed, and the author
    // chose to stay.
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    act(() => {
      screen.getByRole("button", { name: "Stay here" }).click();
    });
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // The frame is sent back to the page the author stayed on.
    expect(routeRequests().length).toBe(requestsBefore + 1);
    expect(latestRequest()?.routePath ?? "/").toBe("/");

    // A report from /b still on its way is not asked about again, and
    // neither is the frame's answer from Home and what follows it.
    report("/b");
    await tick(0);
    await frameAnswers("/");
    report("/");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(shownRoute(harness)).toBe("/");
  });

  it("does not send the frame anywhere when the leave guard keeps the author from a page-list switch", async () => {
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "The heading is too long.",
    });
    const harness = await settled();
    report("/", [heroNode]);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Hello",
      originalValue: "Welcome",
    });
    await tick(0);
    const requestsBefore = routeRequests().length;
    // The editor's own switch: the frame never left Home.
    openRailPanel("Pages");
    act(() => {
      screen.getByTitle("Preview /c").click();
    });
    await tick(0);
    act(() => {
      screen.getByRole("button", { name: "Stay here" }).click();
    });
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().length).toBe(requestsBefore);
  });

  describe("in Code Mode", () => {
    it("does not follow, and follows once the author is back in Design", async () => {
      const harness = await settled();
      act(() => {
        screen.getByRole("button", { name: /^Code$/ }).click();
      });
      await tick(0);
      report("/b");
      await tick(0);
      report("/b");
      await tick(0);
      expect(routesAsked(harness)).toEqual([]);
      expect(shownRoute(harness)).toBe("/");

      log = [];
      await act(async () => {
        screen.getByRole("button", { name: /^Design$/ }).click();
      });
      await tick(0);
      // Back in Design, the frame is asked where it is.
      expect(
        log.filter(
          (message) =>
            message.type === "morph:storefront-preview-request-structure",
        ),
      ).not.toHaveLength(0);
      report("/b");
      await tick(0);
      expect(routesAsked(harness)).toEqual(["/b"]);
      expect(shownRoute(harness)).toBe("/b");
    });

    it("does nothing new when the frame is still on the page the editor shows", async () => {
      const harness = await settled();
      act(() => {
        screen.getByRole("button", { name: /^Code$/ }).click();
      });
      await tick(0);
      await act(async () => {
        screen.getByRole("button", { name: /^Design$/ }).click();
      });
      await tick(0);
      report("/", [heroNode]);
      await tick(0);
      expect(routesAsked(harness)).toEqual([]);
      expect(shownRoute(harness)).toBe("/");
    });
  });
});

/**
 * The author moves on twice inside the frame faster than the editor's switch
 * for the first move lands.
 *
 * While the router is still loading the first page, the switch goes where
 * the frame is now: nothing has been sent to the frame yet, and nothing
 * pulls it back. Once the first page is on screen, its set-route is out; the
 * frame is sent back to it, and while it is on its way nothing it reports is
 * taken as this page's (`visual-editor-shell-frame-mismatch-writes.test.tsx`).
 */
describe("a fast /b then /c inside the frame", () => {
  it("while the router is still loading /b: ends on /c, and the frame is not sent back", async () => {
    const harness = await settled();
    harness.holdLoads();
    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    // The frame is on /c before the router has loaded /b.
    report("/c");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b", "/c"]);
    // A report repeated meanwhile asks for nothing more.
    report("/c");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b", "/c"]);
    harness.finishLoad();
    await tick(0);
    expect(shownRoute(harness)).toBe("/c");
    // No set-route ever named /b.
    expect(
      routeRequests().map((request) => request.routePath ?? "/"),
    ).not.toContain("/b");
    expect(latestRequest()?.routePath).toBe("/c");
    await frameAnswers("/c");
    expect(routesAsked(harness)).toEqual(["/b", "/c"]);
    expect(shownRoute(harness)).toBe("/c");
  });

  it("after /b is on screen, before the frame answers it: ends on /b and sends the frame back to /b", async () => {
    const harness = await settled();
    report("/b");
    await tick(0);
    expect(shownRoute(harness)).toBe("/b");
    const pullBack = latestRequest();
    expect(pullBack?.routePath).toBe("/b");
    // The frame reached /c; the editor's request for /b is unanswered.
    report("/c");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/b");
    expect(latestRequest()).toBe(pullBack);
    // The frame, sent to /b, answers from there.
    await frameAnswers("/b");
    expect(routesAsked(harness)).toEqual(["/b"]);
  });

  it("back to Home while the router is still loading /b: ends on /b and sends the frame to /b", async () => {
    const harness = await settled();
    harness.holdLoads();
    report("/b");
    await tick(0);
    // The frame is back on the page the editor still shows: that report is
    // this page's, and the switch under way is not undone.
    report("/");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    harness.finishLoad();
    await tick(0);
    expect(shownRoute(harness)).toBe("/b");
    expect(latestRequest()?.routePath).toBe("/b");
  });

  it("a canvas selection the frame reports from /c on its way back is not taken", async () => {
    const harness = await settled();
    report("/b");
    await tick(0);
    report("/c");
    await tick(0);
    expect(shownRoute(harness)).toBe("/b");
    const asked = harness.asked.length;
    // Before the frame is back on /b, the author clicks an element of /c.
    fromPreview({
      type: "morph:storefront-preview-select-section",
      sectionId: "c-only-section",
      componentType: "custom",
      kind: "heading",
      nodeId: "c-only-section:node:title",
      sourceFilePath: null,
      sourceLocation: null,
      elementKey: "title",
      fieldKey: "title",
      field: "title",
      fieldPath: "title",
      descendantFields: [],
      tagName: "h2",
      role: null,
      inputType: null,
      styleRevision: latestStyleRevision(),
      className: "",
      isSection: false,
      inspectorOverride: null,
      computedStyle: null,
      parentComputedStyle: null,
      sectionComputedStyle: null,
      selectionRevision: 10_000,
    });
    await tick(0);
    expect(harness.asked.slice(asked)).toEqual([]);
    expect(harness.search().section).toBeUndefined();
  });
});

/**
 * The author picks, in the page list, the page the editor already shows,
 * while the frame is on another one.
 *
 * The order is fixed: the frame went to /b by itself and the editor's switch
 * there is still loading (the router heads to /b, `search` is still Home);
 * the author then picks Home. That pick replaces the load, so the editor's
 * route never changes and the route sync that answers a switch never runs.
 * The pick itself is what sends the frame back, once, as the author's own
 * navigation. Each set-route is read from what the editor posts.
 */
describe("the author picks the page the editor shows while the frame is elsewhere", () => {
  const frameOn = (routePath: string, frameNavigationEpoch: number) =>
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
      frameNavigationEpoch,
    });
  /** The frame on /b by itself, the editor's switch there still loading. */
  async function followStillLoading() {
    const harness = await settled();
    harness.holdLoads();
    frameOn("/b", 7);
    await tick(0);
    // Precondition: the router heads to /b, the editor still shows Home, and
    // nothing has been sent to the frame for the move.
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/");
    return harness;
  }
  const pickHome = async () => {
    openRailPanel("Pages");
    act(() => {
      screen.getByTitle("Preview /").click();
    });
    await tick(0);
  };

  it("sends the frame back to Home once, as the author's navigation", async () => {
    const harness = await followStillLoading();
    const before = routeRequests().length;

    await pickHome();

    expect(shownRoute(harness)).toBe("/");
    const sent = routeRequests().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.routePath ?? "/").toBe("/");
    expect(sent[0]!.navigationIntent).toBe("author");
    expect(sent[0]!).not.toHaveProperty("followEpoch");

    // The frame answers from Home; nothing more is sent or asked.
    await frameAnswers("/");
    await tick(0);
    expect(routeRequests().slice(before)).toHaveLength(1);
    expect(routesAsked(harness).filter((path) => path === "/b")).toHaveLength(
      1,
    );
  });

  it("the superseded load to /b finishing after the pick does not take the canvas back to /b", async () => {
    const harness = await followStillLoading();
    const before = routeRequests().length;
    await pickHome();
    expect(routeRequests().slice(before)).toHaveLength(1);

    // The load the pick replaced finishes now.
    harness.finishLoad();
    await tick(0);
    await tick(0);

    expect(shownRoute(harness)).toBe("/");
    expect(routesAsked(harness).filter((path) => path === "/b")).toHaveLength(
      1,
    );
    const sent = routeRequests().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent.map((request) => request.routePath ?? "/")).not.toContain(
      "/b",
    );
    // The frame, sent Home, answers from there.
    await frameAnswers("/");
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toHaveLength(1);
  });

  it("a late /b report from the frame, after the author's set-route, is not followed", async () => {
    const harness = await followStillLoading();
    const before = routeRequests().length;
    await pickHome();
    const authorRequest = latestRequest();
    expect(routeRequests().slice(before)).toEqual([authorRequest]);

    // Sent by the frame before it took the author's set-route.
    frameOn("/b", 7);
    await tick(0);
    frameOn("/b", 7);
    await tick(0);
    expect(routesAsked(harness).filter((path) => path === "/b")).toHaveLength(
      1,
    );
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toEqual([authorRequest]);
    expect(
      routeRequests()
        .slice(before)
        .filter((request) => request.navigationIntent === "frame-follow"),
    ).toEqual([]);

    // Then its answer, from Home, and the report that follows it.
    applied(authorRequest!.routeRequestId, "/");
    frameOn("/", 8);
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toEqual([authorRequest]);
    expect(routesAsked(harness).filter((path) => path === "/b")).toHaveLength(
      1,
    );
  });

  it("sends nothing when the frame is already on Home", async () => {
    const harness = await settled();
    const before = routeRequests().length;
    await pickHome();
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toEqual([]);
  });

  it("without a pick, nothing sends the frame back from a page the editor does not follow to", async () => {
    const harness = await settled();
    const before = routeRequests().length;
    frameOn("/products/$handle", 3);
    await tick(0);
    frameOn("/products/$handle", 3);
    await tick(20);
    expect(routesAsked(harness)).toEqual([]);
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toEqual([]);
  });

  it("sends nothing while a page switch waits on a save", async () => {
    let finishSave!: (value: unknown) => void;
    updateSectionProps.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    const harness = await settled();
    // An edit on Home still waiting out its debounce.
    report("/", [heroNode]);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Hello",
      originalValue: "Welcome",
    });
    await tick(0);
    const before = routeRequests().length;
    // The frame goes to /b. Since W1 change 3 that alone neither switches
    // nor sends; the author's Go there does, and the switch there waits on
    // the save of Home.
    frameOn("/b", 4);
    await tick(0);
    expect(routesAsked(harness)).toEqual([]);
    expect(updateSectionProps).not.toHaveBeenCalled();
    act(() => {
      screen.getByRole("button", { name: "Go there" }).click();
    });
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(shownRoute(harness)).toBe("/");

    await pickHome();
    expect(routeRequests().slice(before)).toEqual([]);
    expect(finishSave).toBeTypeOf("function");
  });
});

/**
 * The author picks the page the editor shows while the editor's latest
 * request to the frame is still unanswered, and the frame, in the same
 * ready round, has left that request's page by itself.
 *
 * The frame went to /b; the editor followed and asked the frame for /b (R1,
 * a frame-follow request). Before answering, the frame went on to /c with a
 * later navigation count: it was on /b and left it. That report is set
 * aside (R1 is unanswered), and before this change a pick of /b sent
 * nothing either, so the frame stayed on /c. The pick now replaces R1 with
 * the author's own request; R1's late answer is no longer the latest.
 */
describe("the frame answers that its router has no route for the page asked for", () => {
  /** The author on /c; the frame, whose router lacks /c, answers from Home. */
  async function unmatchedAnswer() {
    const harness = await settled();
    openRailPanel("Pages");
    act(() => {
      screen.getByTitle("Preview /c").click();
    });
    await tick(0);
    expect(shownRoute(harness)).toBe("/c");
    const request = latestRequest()!;
    expect(request.routePath).toBe("/c");
    const asked = routesAsked(harness).length;
    report("/");
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath: "/",
      status: "applied",
      routeMatched: false,
    });
    report("/");
    await tick(0);
    report("/");
    await tick(0);
    return { harness, request, asked };
  }

  it("stays on the page: the answer and the reports from Home are not followed", async () => {
    const { harness, request, asked } = await unmatchedAnswer();
    expect(shownRoute(harness)).toBe("/c");
    expect(routesAsked(harness).slice(asked)).toEqual([]);
    expect(latestRequest()).toBe(request);
  });

  it("writes nothing the frame sends from the page it stayed on", async () => {
    const { harness } = await unmatchedAnswer();
    vi.mocked(toast.info).mockClear();
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "From Home",
      originalValue: "Welcome",
    });
    await tick(400);
    expect(toast.info).toHaveBeenCalledWith(
      PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE,
      expect.anything(),
    );
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(shownRoute(harness)).toBe("/c");
  });

  it("the same answer without that word is the frame's own move, followed as before", async () => {
    const harness = await settled();
    openRailPanel("Pages");
    act(() => {
      screen.getByTitle("Preview /c").click();
    });
    await tick(0);
    const request = latestRequest()!;
    const asked = routesAsked(harness).length;
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: request.routeRequestId,
      routePath: "/",
      status: "applied",
    });
    report("/");
    await tick(0);
    expect(routesAsked(harness).slice(asked)).toEqual(["/"]);
  });
});

describe("an author pick replaces a route request the frame has left", () => {
  const frameOn = (
    routePath: string,
    frameNavigationEpoch: number,
    nodes: unknown[] = [],
  ) =>
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes,
      routePath,
      frameNavigationEpoch,
    });
  const pick = async (routePath: string) => {
    openRailPanel("Pages");
    act(() => {
      screen.getByTitle(`Preview ${routePath}`).click();
    });
    await tick(0);
  };
  /** The editor on /b, its frame-follow R1 for /b unanswered, the frame on /b. */
  async function followUnanswered() {
    const harness = await settled();
    frameOn("/b", 7);
    await tick(0);
    expect(shownRoute(harness)).toBe("/b");
    const r1 = latestRequest();
    expect(r1).toMatchObject({
      routePath: "/b",
      navigationIntent: "frame-follow",
      followEpoch: 7,
    });
    return { harness, r1: r1! };
  }
  /** As above, then the frame leaves /b by itself for /c. */
  async function frameLeftUnansweredFollow() {
    const { harness, r1 } = await followUnanswered();
    frameOn("/c", 8);
    await tick(0);
    // Precondition: set aside, as before; nothing more asked or sent.
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/b");
    expect(latestRequest()).toBe(r1);
    return { harness, r1 };
  }

  it("sends the frame back to the page picked, once, as the author's navigation", async () => {
    const { harness, r1 } = await frameLeftUnansweredFollow();
    const before = routeRequests().length;

    await pick("/b");

    expect(shownRoute(harness)).toBe("/b");
    const sent = routeRequests().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      routePath: "/b",
      navigationIntent: "author",
    });
    expect(sent[0]).not.toHaveProperty("followEpoch");
    expect(sent[0]!.routeRequestId!).toBeGreaterThan(r1.routeRequestId!);
    expect(routesAsked(harness)).toEqual(["/b", "/b"]);

    // A second pick before anything more from the frame sends nothing.
    await pick("/b");
    expect(routeRequests().slice(before)).toHaveLength(1);
  });

  it("the old request's late answer and the frame's /c report do not take the editor to /c", async () => {
    const { harness, r1 } = await frameLeftUnansweredFollow();
    const before = routeRequests().length;
    await pick("/b");
    const r2 = latestRequest()!;
    expect(routeRequests().slice(before)).toEqual([r2]);

    // R1 reaches the bridge after the frame moved on: superseded, from /c,
    // and the report the bridge sends with it (no navigation since).
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: r1.routeRequestId,
      routePath: "/c",
      status: "superseded",
    });
    frameOn("/c", 8);
    await tick(0);
    await tick(20);
    expect(shownRoute(harness)).toBe("/b");
    expect(routesAsked(harness)).not.toContain("/c");
    expect(routeRequests().slice(before)).toEqual([r2]);

    // The author's request lands the frame on /b, reported before it is
    // answered, as the bridge does; nothing more is sent.
    frameOn("/b", 9);
    applied(r2.routeRequestId, "/b");
    await tick(0);
    await tick(20);
    expect(shownRoute(harness)).toBe("/b");
    expect(routeRequests().slice(before)).toEqual([r2]);
    expect(routesAsked(harness)).not.toContain("/c");
  });

  it("an edit from the frame stays refused until the frame is back, then is written once", async () => {
    // The same order, on Home, whose document takes a write: the frame went
    // to /b and the editor followed; it came back Home and the editor
    // followed again (R2, unanswered); the frame went on to /c.
    const harness = await settled();
    frameOn("/", 3);
    await tick(0);
    frameOn("/b", 4);
    await tick(0);
    frameOn("/b", 4);
    applied(latestRequest()!.routeRequestId, "/b");
    await tick(0);
    frameOn("/", 5);
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    const r2 = latestRequest()!;
    expect(r2).toMatchObject({
      routePath: null,
      navigationIntent: "frame-follow",
      followEpoch: 5,
    });
    frameOn("/c", 6);
    await tick(0);
    expect(latestRequest()).toBe(r2);
    expect(routesAsked(harness)).toEqual(["/b", "/"]);

    const before = routeRequests().length;
    await pick("/");
    const r3 = latestRequest()!;
    expect(routeRequests().slice(before)).toEqual([r3]);
    expect(r3).toMatchObject({ routePath: null, navigationIntent: "author" });

    // The frame, still on /c, commits an edit before taking the pick.
    vi.mocked(toast.info).mockClear();
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "From /c",
      originalValue: "Welcome",
    });
    await tick(400);
    expect(toast.info).toHaveBeenCalledWith(
      PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE,
      expect.anything(),
    );
    expect(updateSectionProps).not.toHaveBeenCalled();

    // R2's late answer changes nothing.
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: r2.routeRequestId,
      routePath: "/c",
      status: "superseded",
    });
    frameOn("/c", 6);
    await tick(20);
    expect(shownRoute(harness)).toBe("/");
    expect(routeRequests().slice(before)).toEqual([r3]);
    expect(updateSectionProps).not.toHaveBeenCalled();

    // Back on Home (reported, then answered): an edit there is taken, once.
    frameOn("/", 7, [heroNode]);
    applied(r3.routeRequestId, "/");
    await tick(20);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    updateSectionProps.mockResolvedValue({ success: true, message: "ok" });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "On Home",
      originalValue: "Welcome",
    });
    await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
    await tick(400);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    const written = JSON.stringify(updateSectionProps.mock.calls[0]);
    expect(written).toContain("On Home");
    expect(written).not.toContain("From /c");
  });

  describe("sends nothing", () => {
    it("without a pick: the frame's own reports never replace the request", async () => {
      const { harness, r1 } = await frameLeftUnansweredFollow();
      const before = routeRequests().length;
      frameOn("/c", 8);
      await tick(0);
      frameOn("/", 9);
      await tick(20);
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(r1);
      expect(shownRoute(harness)).toBe("/b");
      expect(routesAsked(harness)).toEqual(["/b"]);
    });

    it("when the frame names another page with no later navigation count", async () => {
      const { r1 } = await followUnanswered();
      // A stale report: another page, the count it was on /b with.
      frameOn("/c", 7);
      await tick(0);
      const before = routeRequests().length;
      await pick("/b");
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(r1);
    });

    it("when the frame never reached the requested page", async () => {
      const harness = await settled();
      frameOn("/", 3);
      await tick(0);
      // The author's own switch to /b, sent while the frame was on Home.
      await pick("/b");
      expect(shownRoute(harness)).toBe("/b");
      const request = latestRequest();
      expect(request).toMatchObject({
        routePath: "/b",
        navigationIntent: "author",
      });
      // Before the frame answers, it names Home and then /c with later
      // counts: it is not on /b and never was, so it left nothing.
      frameOn("/", 4);
      await tick(0);
      frameOn("/c", 5);
      await tick(0);
      const before = routeRequests().length;
      await pick("/b");
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(request);
    });

    it("for a frame that gives no navigation count", async () => {
      const harness = await settled();
      report("/b");
      await tick(0);
      expect(shownRoute(harness)).toBe("/b");
      const r1 = latestRequest();
      report("/c");
      await tick(0);
      const before = routeRequests().length;
      await pick("/b");
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(r1);
    });

    it("for a later count reported by another window than the preview frame", async () => {
      const { r1 } = await followUnanswered();
      // The preview frame names /c with no later count ...
      frameOn("/c", 7);
      await tick(0);
      // ... and another window names it with one.
      const other = document.createElement("iframe");
      document.body.appendChild(other);
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: frameEnvelope({
              type: "morph:storefront-preview-structure",
              nodes: [],
              routePath: "/c",
              frameNavigationEpoch: 8,
              previewSession: PREVIEW_SESSION,
            }),
            origin: PREVIEW_ORIGIN,
            source: other.contentWindow,
          }),
        );
      });
      await tick(0);
      const before = routeRequests().length;
      await pick("/b");
      other.remove();
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(r1);
    });

    it("in a new ready round, for the frame's count from the round before", async () => {
      const { harness } = await followUnanswered();
      reloadFrameDocument();
      sendFrameReady(
        { origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION },
        LIVE_FRAME_CAPABILITIES,
        {
          servedInstance: {
            kind: "known",
            instance: { session: SESSION, serial: 1 },
          },
        },
      );
      await tick(0);
      // The new round's own request, for the page on screen, sent before
      // the reloaded frame named any page.
      const roundRequest = latestRequest();
      expect(roundRequest?.routePath).toBe("/b");
      // The reloaded frame names /c with a count above the one the old
      // round saw it on /b with.
      frameOn("/c", 8);
      await tick(0);
      const before = routeRequests().length;
      await pick("/b");
      expect(routeRequests().slice(before)).toEqual([]);
      expect(latestRequest()).toBe(roundRequest);
      expect(shownRoute(harness)).toBe("/b");
    });
  });
});

describe("frame-follow navigationIntent and followEpoch", () => {
  it("preserves the structure frameNavigationEpoch across async route load and sends frame-follow", async () => {
    const harness = await settled();
    harness.holdLoads();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/b",
      frameNavigationEpoch: 7,
    });
    await tick(0);
    // Same-page structure re-report or higher epoch during async load must not
    // overwrite the captured followEpoch for the pending /b switch.
    harness.finishLoad();
    await tick(0);
    expect(latestRequest()).toMatchObject({
      routePath: "/b",
      navigationIntent: "frame-follow",
      followEpoch: 7,
    });
  });

  it("retires a superseded route request without blocking subsequent follow back to /", async () => {
    const harness = await settled();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/b",
      frameNavigationEpoch: 2,
    });
    await tick(0);
    const req = latestRequest();
    expect(req?.routePath).toBe("/b");
    expect(req?.navigationIntent).toBe("frame-follow");
    expect(req?.followEpoch).toBe(2);

    // Frame navigated back to / before /b set-route arrived -> bridge answers superseded
    fromPreview({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: req!.routeRequestId!,
      routePath: "/",
      status: "superseded",
    });
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/",
      frameNavigationEpoch: 3,
    });
    await tick(0);
    expect(shownRoute(harness)).toBe("/");
    expect(latestRequest()).toMatchObject({
      routePath: null,
      navigationIntent: "frame-follow",
      followEpoch: 3,
    });
  });
});

/**
 * W1 change 3 (handoff/2026-12-01/w1-spec-frame-writes.md): following the
 * frame never sends, blurs or finishes anything by itself. While anything is
 * unsaved the editor stays and offers Go there; only that click runs the
 * leave guard's flush.
 */
describe("the frame moving while something is unsaved", () => {
  const promptShown = () =>
    screen.queryByText("The preview moved to /b.") !== null;
  const finishRequests = () =>
    log.filter(
      (message) =>
        message.type === "morph:storefront-preview-finish-inline-text",
    );

  it("an edit waiting out its debounce: no flush, no navigation, the prompt is shown", async () => {
    updateSectionProps.mockResolvedValue({
      success: true,
      data: { draftGeneration: 2, droppedProps: [] },
    });
    const harness = await settled();
    report("/", [heroNode]);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Hello",
      originalValue: "Welcome",
    });
    await tick(0);

    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual([]);
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(shownRoute(harness)).toBe("/");
    expect(promptShown()).toBe(true);

    // The author's click is what saves and goes.
    act(() => {
      screen.getByRole("button", { name: "Go there" }).click();
    });
    await tick(0);
    await tick(0);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/b");
  });

  it("text open for typing on the canvas: not finished, no navigation, the prompt is shown", async () => {
    const harness = await settled();
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    await tick(0);

    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual([]);
    expect(finishRequests()).toEqual([]);
    expect(promptShown()).toBe(true);
  });

  it("Inspector text typed and not yet committed: not blurred, no navigation, the prompt is shown", async () => {
    const harness = await settled();
    const field = document.createElement("input");
    document.querySelector("[data-morph-editor]")!.appendChild(field);
    act(() => {
      field.focus();
      field.value = "typed";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual([]);
    expect(document.activeElement).toBe(field);
    expect(promptShown()).toBe(true);
    field.remove();
  });

  // codex-review-w1-diff-r2.md: a content stage made by something else (here
  // a canvas commit, saved) while a blur-only field holds typed text does
  // not count as that field's text being stored.
  it("Inspector text typed and not committed stays unsaved when other content is staged and saved meanwhile", async () => {
    updateSectionProps.mockResolvedValue({
      success: true,
      data: { draftGeneration: 2, droppedProps: [] },
    });
    const harness = await settled();
    report("/", [heroNode]);
    openRailPanel("Sections");
    const heading = await screen.findByText("h1");
    act(() => {
      heading.closest("button")?.click();
    });
    const field = document.createElement("input");
    field.value = "Stored";
    document.querySelector("[data-morph-editor]")!.appendChild(field);
    act(() => {
      field.focus();
      field.value = "Stored, typed";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Hello",
      originalValue: "Welcome",
    });
    await tick(400);
    await tick(0);
    // Precondition: the canvas commit was staged and written.
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field);

    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual([]);
    expect(promptShown()).toBe(true);
    field.remove();
  });

  it("Inspector text typed and then put back as it was: follows as before", async () => {
    const harness = await settled();
    const field = document.createElement("input");
    field.value = "Stored";
    document.querySelector("[data-morph-editor]")!.appendChild(field);
    act(() => {
      field.focus();
      field.value = "Stored, typed";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.value = "Stored";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(promptShown()).toBe(false);
    field.remove();
  });

  it("an edit that became unsaved before the router asks: the guard refuses the frame's switch before finishing anything", async () => {
    const harness = await settled();
    harness.deferGuard();
    report("/b");
    await tick(0);
    // Nothing was unsaved when the editor followed.
    expect(routesAsked(harness)).toEqual(["/b"]);

    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    await tick(0);
    let blocked: boolean | undefined;
    // Not awaited: a guard that asked about the open edit would wait for
    // the author, and that wait is the failure.
    void harness.runGuard().then((answer) => {
      blocked = answer;
    });
    await tick(50);

    expect(blocked).toBe(true);
    expect(finishRequests()).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(shownRoute(harness)).toBe("/");
    expect(promptShown()).toBe(true);
  });

  it("follows as before when nothing is unsaved", async () => {
    const harness = await settled();
    report("/b");
    await tick(0);
    expect(routesAsked(harness)).toEqual(["/b"]);
    expect(shownRoute(harness)).toBe("/b");
    expect(promptShown()).toBe(false);
  });
});

/**
 * W1 change 4: the idle sign-out counts input the editor itself observed.
 * Frame messages alone do not keep the session alive, except the pointer and
 * wheel reports, at most once a minute (the accepted fallback: the editor
 * document sees no pointer movement inside the frame).
 */
describe("the idle timer and the preview frame", () => {
  const ACTIVITY = "morph:authenticated-user-activity";
  function countActivity() {
    const counted = { n: 0 };
    const listener = () => {
      counted.n += 1;
    };
    window.addEventListener(ACTIVITY, listener);
    return counted;
  }
  const pointer = (phase: "down" | "up") =>
    fromPreview({
      type: "morph:storefront-preview-pointer",
      phase,
      pointerId: 1,
      screenX: 10,
      screenY: 10,
    });

  it("a frame's selection, inline commit or reorder does not count", async () => {
    await settled();
    report("/", [heroNode]);
    await tick(0);
    const counted = countActivity();
    fromPreview({
      type: "morph:storefront-preview-select-section",
      sectionId: "hero",
      componentType: "hero",
      kind: "heading",
      nodeId: "hero:node:heading",
      sourceFilePath: null,
      sourceLocation: null,
      elementKey: "heading",
      fieldKey: "heading",
      field: "heading",
      fieldPath: "heading",
      descendantFields: [],
      tagName: "h1",
      role: null,
      inputType: null,
      styleRevision: latestStyleRevision(),
      className: "",
      isSection: false,
      inspectorOverride: null,
      computedStyle: null,
      parentComputedStyle: null,
      sectionComputedStyle: null,
      selectionRevision: 10_000,
    });
    fromPreview({
      type: "morph:storefront-preview-commit-array-item-reorder",
      sectionId: "hero",
      draggedFieldPath: "items.0",
      targetFieldPath: "items.1",
    });
    fromPreview({
      type: "morph:storefront-preview-commit-section-reorder",
      draggedSectionId: "hero",
      targetSectionId: "hero",
    });
    await tick(0);
    expect(counted.n).toBe(0);
  });

  it("a frame's pointer reports count at most once a minute", async () => {
    await settled();
    const counted = countActivity();
    pointer("down");
    pointer("up");
    pointer("down");
    pointer("up");
    await tick(0);
    expect(counted.n).toBe(1);
  });

  it("the pointer entering the preview, or the preview taking focus, counts", async () => {
    await settled();
    const counted = countActivity();
    const frame = document.querySelector("iframe")!;
    act(() => {
      frame.dispatchEvent(new Event("pointerenter"));
    });
    expect(counted.n).toBe(1);
    act(() => {
      frame.dispatchEvent(new Event("focus"));
    });
    expect(counted.n).toBe(2);
  });
});
