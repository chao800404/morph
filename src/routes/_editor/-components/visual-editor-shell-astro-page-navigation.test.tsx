import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { PREVIEW_DOCUMENT_NAVIGATION_TIMEOUT_MS } from "@/lib/storefront/editor/preview-document-navigation";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";
import { livePreviewPlatformFiles } from "@/lib/test-utils/live-preview-render";
import {
  answerFramePings,
  frameEnvelope,
  modelCurrentBridge,
  reloadFrameDocument,
} from "@/lib/test-utils/preview-frame-handshake";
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
  PREVIEW_PAGE_NOT_EDITABLE_MESSAGE,
  PREVIEW_PAGE_OPENING_MESSAGE,
  VisualEditorShell,
} from "./visual-editor-shell";

/**
 * M2 step 3, PR 3 (D3): the editor lists an Astro Theme's own pages, read the
 * way its recorded framework reads them, and a page switch in its preview is
 * a document load the canvas waits on. Nothing from the frame is taken until
 * the new document answers for the page asked for; a page that never answers
 * ends in a clear state, never in "open". A Start Theme keeps what it had.
 *
 * Harness copied from visual-editor-shell-astro-locate.test.tsx; only server
 * functions and the preview transport are mocked.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER = { id: "user-1", name: "Owner", email: "owner@morph.test" };

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());
const saveThemeFile = vi.hoisted(() => vi.fn());
const getThemeFile = vi.hoisted(() => vi.fn());
const getSession = vi.hoisted(() => vi.fn());
const readCollectionEntry = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    updateStorefrontThemeSectionProps: updateSectionProps,
    getStorefrontThemeEditor: getThemeEditor,
    readThemeAstroElements: vi.fn(async () => ({
      success: false,
      error: "ASTRO_ELEMENTS_UNAVAILABLE",
      message: "Not read here.",
    })),
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    listStorefrontThemeFiles: vi.fn(),
    saveStorefrontThemeFile: saveThemeFile,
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
vi.mock(
  "@/server/storefront/storefront-collections.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    readCollectionEntryForDesign: readCollectionEntry,
  }),
);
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
  default: ({
    defaultValue,
    onChange,
  }: {
    defaultValue?: string;
    onChange?: (value?: string) => void;
  }) => {
    const [value, setValue] = useState(defaultValue ?? "");
    return (
      <textarea
        aria-label="Code editor"
        value={value}
        onChange={(event) => {
          setValue(event.currentTarget.value);
          onChange?.(event.currentTarget.value);
        }}
      />
    );
  },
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

const ABOUT_PAGE = "src/pages/about.astro";
const ABOUT_SOURCE = `---
const title = "About";
---
<main>
  <h1>{title}</h1>
</main>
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
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
});
/**
 * The hybrid workspace today's Astro E2E specs use: Astro's pages beside a
 * Starter's Start routes, which the Astro site never renders.
 */
const FILES = [
  file(
    "package.json",
    JSON.stringify({
      dependencies: {
        "@tanstack/react-router": "1.0.0",
        "@tanstack/react-start": "1.0.0",
        astro: "5.0.0",
      },
    }),
  ),
  file("astro.config.mjs", "export default {};\n"),
  file("src/router.tsx", "export const getRouter = () => null;\n"),
  ...livePreviewPlatformFiles().map((entry) =>
    file(entry.path, entry.content ?? ""),
  ),
  file(
    "src/routes/index.tsx",
    'import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <main /> });\n',
  ),
  file(
    "src/routes/guard.tsx",
    'import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/guard")({ component: () => <main /> });\n',
  ),
  file("src/pages/index.astro", "<main>Home</main>\n"),
  file(ABOUT_PAGE, ABOUT_SOURCE),
  file("src/pages/blog/[slug].astro", "<main>Post</main>\n"),
  // A dynamic page under a type prefix: `/pages/about` reads as an address
  // of the shared `page` template.
  file("src/pages/pages/[slug].astro", "<main>Page</main>\n"),
  file(
    "src/pages/feed.xml.ts",
    "export const GET = () => new Response('<rss />');\n",
  ),
];
const treeAt = (sourceGeneration: number) => ({
  files: FILES,
  tree: [
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: FILES.filter((entry) => entry.path.startsWith("src/")).map(
        (entry) => ({
          name: entry.path.split("/").pop()!,
          path: entry.path,
          isDirectory: false,
        }),
      ),
    },
  ],
  sourceGeneration,
  latestPublishedRevision: null,
});

const astroContext = {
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
    framework: "astro",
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
/** The same workspace, recorded as TanStack Start (NULL). */
const startContext = {
  ...astroContext,
  theme: { ...astroContext.theme, framework: null },
} as unknown as StorefrontThemeEditorDTO;

type Posted = { type: string; routeRequestId?: number; routePath?: string };
let log: Posted[] = [];

const currentWindow = () =>
  document.querySelector("iframe")?.contentWindow ?? null;
function fromPreview(data: Record<string, unknown>) {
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
/** Lets work settle; moves the clock when a test has frozen it. */
const tick = (ms = 0) =>
  act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
    else await new Promise((resolve) => setTimeout(resolve, ms));
  });
const routeRequests = () =>
  log.filter(
    (message) => message.type === "morph:storefront-preview-set-route",
  );

/**
 * Renders the editor on `routePath` and brings the frame's first document
 * up. The frame is not answered: each test plays what the frame says next.
 */
async function rendered(
  themeContext: StorefrontThemeEditorDTO,
  routePath: string,
  beforeReady?: () => void,
) {
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: themeContext,
  });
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
    treeAt(3) as never,
  );
  render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={themeContext}
        search={
          {
            template: "index",
            templateId: "template-1",
            routePath,
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={vi.fn()}
        navigatingRoutePath={routePath}
        currentUser={OWNER}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "Pages" }));
  beforeReady?.();
  fromPreview({
    type: "morph:storefront-preview-ready",
    servedInstance: {
      kind: "known",
      instance: { session: SESSION, serial: 1 },
    },
  });
  await tick();
}

/** The frame answers the editor's latest route request. */
function frameAnswers(routePath: string | null) {
  fromPreview({
    type: "morph:storefront-preview-route-applied",
    routeRequestId: routeRequests().at(-1)?.routeRequestId,
    routePath,
  });
}

/** What the bridge reports for a click on a located element of /about. */
/** The element of the page's own source Design took from a click, if any. */
const takenElement = () =>
  document
    .querySelector("[data-astro-element]")
    ?.getAttribute("data-astro-element") ?? null;

function locatedClick(selectionRevision: number) {
  fromPreview({
    type: "morph:storefront-preview-select-section",
    sectionId: `source:${ABOUT_PAGE}`,
    componentType: "h1",
    kind: "heading",
    sourceFilePath: ABOUT_PAGE,
    sourceLocation: `${ABOUT_PAGE}:5:3`,
    sourceVersion: astroPreviewSourceHash(ABOUT_SOURCE),
    previewBoundary: null,
    locatedAt: null,
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: [],
    tagName: "h1",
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
    selectionRevision,
  });
}

const navigationNotice = () =>
  screen.queryByTestId("preview-document-navigation");
const pagesList = () => screen.getByRole("list", { name: "Theme pages" });

const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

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
  getSession.mockReset();
  getSession.mockResolvedValue({ user: { id: OWNER.id } });
  readCollectionEntry.mockReset();
  readCollectionEntry.mockResolvedValue({
    success: true,
    message: "Page sources read",
    data: {
      status: "read",
      sourceGeneration: 3,
      routeFile: "src/pages/blog/[slug].astro",
      jsonFiles: [],
      codeOnly: [],
      entryNotice: null,
      entry: {
        collection: "posts",
        label: "文章",
        slug: "hello",
        writable: true,
        readOnlyReason: null,
        fields: [{ key: "title", definition: { type: "text", label: "標題" } }],
        item: {
          id: "item-1",
          version: 2,
          status: "active",
          siteState: "draft",
          data: { title: "Hello" },
        },
      },
    },
  });
  getThemeFile.mockReset();
  getThemeFile.mockResolvedValue({
    success: true,
    message: "Theme file loaded",
    data: file(ABOUT_PAGE, ABOUT_SOURCE, 1),
  });
  updateSectionProps.mockReset();
  saveThemeFile.mockReset();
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
  vi.mocked(startThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server ready",
    data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
  } as never);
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
  vi.mocked(applyThemePreviewFiles).mockImplementation(
    async (request: unknown) =>
      ({
        success: true,
        message: "Live Preview files written",
        data: {
          previewId: "preview-1",
          changed: [],
          unchanged: (
            request as { data: { files: Array<{ path: string }> } }
          ).data.files.map((entry) => entry.path),
          skipped: [],
          servedInstance: { session: SESSION, serial: 1 },
        },
      }) as never,
  );
  vi.mocked(probeThemePreviewAddress).mockReset();
  vi.mocked(probeThemePreviewAddress).mockResolvedValue({
    success: true,
    message: "ok",
    data: { state: "unknown" },
  } as never);
});

afterEach(() => {
  window.sessionStorage.clear();
  vi.useRealTimers();
});

describe("the page list of an Astro Theme", () => {
  it("lists src/pages, never the Start routes beside them; a pattern is listed but not opened; an endpoint is Code only", async () => {
    await rendered(astroContext, "/");
    frameAnswers("/");
    await tick();

    const pages = within(pagesList());
    expect(pages.getByRole("button", { name: "Home /" })).toBeTruthy();
    expect(pages.getByRole("button", { name: "/about" })).toBeTruthy();
    expect(pages.queryByRole("button", { name: "/guard" })).toBeNull();
    const pattern = pages.getByTitle(
      "/blog/[slug] needs a concrete address to preview. Open its source instead.",
    );
    expect((pattern as HTMLButtonElement).disabled).toBe(true);
    expect(pattern.textContent).toContain("Pattern");
    // The endpoint is not a page; its source still opens.
    expect(pages.queryByRole("button", { name: "/feed.xml" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /API endpoints/ }));
    const endpoints = within(screen.getByLabelText("Theme endpoints"));
    expect(endpoints.getByRole("button", { name: "/feed.xml" })).toBeTruthy();
  });

  it("on TanStack Start the same workspace lists the Start routes, as before", async () => {
    await rendered(startContext, "/");
    frameAnswers("/");
    await tick();

    const pages = within(pagesList());
    expect(pages.getByRole("button", { name: "/guard" })).toBeTruthy();
    expect(pages.queryByRole("button", { name: "/about" })).toBeNull();
  });
});

describe("switching pages in a preview that navigates as documents (D3)", () => {
  it("waits for the new document to answer for the page, pausing canvas clicks until it does", async () => {
    await rendered(astroContext, "/about");

    expect(routeRequests().at(-1)?.routePath).toBe("/about");
    expect(navigationNotice()?.textContent).toContain("Opening /about");

    // A click from the frame before it has answered: it may be the page it
    // is leaving. Nothing opens.
    locatedClick(1);
    await tick();
    expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
      PREVIEW_PAGE_OPENING_MESSAGE,
      expect.anything(),
    );
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();

    // The frame's document said where it is, but has not answered yet.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/about",
    });
    locatedClick(2);
    await tick();
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();

    frameAnswers("/about");
    await tick();
    expect(navigationNotice()).toBeNull();

    locatedClick(3);
    await waitFor(() => expect(takenElement()).toBe(`${ABOUT_PAGE}:5:3`));
    expect(saveThemeFile).not.toHaveBeenCalled();
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("an answer from another page does not open the page asked for", async () => {
    await rendered(astroContext, "/about");

    frameAnswers("/");
    await tick();
    // The frame is on / (a page the editor lists, so it follows there).
    expect(navigationNotice()?.textContent).toContain(
      "Following the preview to /",
    );
    locatedClick(1);
    await tick();
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();
  });

  it("a page that never answers ends in a clear state, and a late answer still opens it", async () => {
    await rendered(astroContext, "/about", () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    expect(navigationNotice()?.getAttribute("role")).toBe("status");

    await tick(PREVIEW_DOCUMENT_NAVIGATION_TIMEOUT_MS + 10);
    const alert = navigationNotice();
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain("did not open /about");
    expect(
      within(alert!).getByRole("button", { name: "Retry Preview" }),
    ).toBeTruthy();

    frameAnswers("/about");
    await tick();
    expect(navigationNotice()).toBeNull();
  });

  it("a frame that answers it has no page to go to is said, not taken as the page", async () => {
    // A bridge from before document navigation: no router, so it answers null.
    await rendered(astroContext, "/about");

    frameAnswers(null);
    await tick();
    expect(navigationNotice()?.getAttribute("role")).toBe("alert");
    expect(navigationNotice()?.textContent).toContain(
      "could not switch to /about",
    );
  });

  it("a Start Theme with no answer shows nothing of it: it keeps exactly what it had", async () => {
    await rendered(startContext, "/guard", () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    expect(routeRequests().at(-1)?.routePath).toBe("/guard");
    await tick(PREVIEW_DOCUMENT_NAVIGATION_TIMEOUT_MS + 10);
    expect(navigationNotice()).toBeNull();
  });
});

/**
 * The author follows a link inside an Astro preview: a new document comes up
 * on another page. The editor follows it there, as it follows a Start
 * router's own navigation, and never sends the frame back. The frame here
 * plays the bridge (theme-preview-bridge-document-navigation.test.ts): the
 * new document answers the editor's first request, which still names the
 * old page, from where it is, then reports.
 */
describe("following a link the author clicks inside an Astro preview", () => {
  let searchChanges: Partial<StorefrontThemeEditorSearch>[] = [];
  let currentSearch = (): Partial<StorefrontThemeEditorSearch> => ({});
  /** The address changing from outside the editor (Back, Forward). */
  let navigateTo = (_next: Partial<StorefrontThemeEditorSearch>) => {};

  /** The editor at `routePath`, whose route follows its own requests. */
  async function routed(
    routePath: string,
    themeContext: StorefrontThemeEditorDTO = astroContext,
  ) {
    searchChanges = [];
    modelCurrentBridge();
    getThemeEditor.mockResolvedValue({
      success: true,
      message: "ok",
      data: themeContext,
    });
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
      treeAt(3) as never,
    );
    function Routed() {
      const [search, setSearch] = useState<StorefrontThemeEditorSearch>({
        template: "index",
        templateId: "template-1",
        routePath,
        viewport: "desktop",
      } as StorefrontThemeEditorSearch);
      currentSearch = () => search;
      navigateTo = (next) => setSearch((current) => ({ ...current, ...next }));
      return (
        <VisualEditorShell
          context={themeContext}
          search={search}
          onSearchChange={(next) => {
            searchChanges.push(next);
            setSearch((current) => ({ ...current, ...next }));
          }}
          navigatingRoutePath={search.routePath}
          currentUser={OWNER}
        />
      );
    }
    render(
      <QueryClientProvider client={client}>
        <Routed />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    documentReady();
    await tick();
    frameAnswers(routePath);
    report(routePath);
    await tick();
  }
  function documentReady() {
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: {
        kind: "known",
        instance: { session: SESSION, serial: 1 },
      },
    });
  }
  const report = (routePath: string) =>
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath,
    });
  /** The link click: a new document, on `routePath`, answering from there. */
  async function linkFollowedTo(routePath: string) {
    reloadFrameDocument();
    documentReady();
    await tick();
    // The editor's request after that ready still names its own page.
    expect(routeRequests().at(-1)?.routePath).toBe("/");
    frameAnswers(routePath);
    report(routePath);
    await tick();
  }
  const routesAskedAfter = (index: number) =>
    routeRequests()
      .slice(index)
      .map((request) => request.routePath ?? "/");
  const commitText = () =>
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Typed",
      originalValue: "Stored",
    });

  it("follows the frame to a listed page, never sending it back, and takes the canvas only after its handshake", async () => {
    await routed("/");
    const before = routeRequests().length;

    await linkFollowedTo("/about");

    // The editor moved to /about; the frame was never asked for / again.
    expect(searchChanges.some((next) => next.routePath === "/about")).toBe(
      true,
    );
    const asked = routesAskedAfter(before);
    expect(asked.at(-1)).toBe("/about");
    expect(asked.slice(asked.indexOf("/about"))).not.toContain("/");

    // Before the frame answers that request: paused.
    locatedClick(1);
    await tick();
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();

    frameAnswers("/about");
    report("/about");
    await tick();
    expect(navigationNotice()).toBeNull();

    locatedClick(2);
    await waitFor(() => expect(takenElement()).toBe(`${ABOUT_PAGE}:5:3`));
  });

  it("follows the frame to an entry's page of a dynamic route: that page, with no Document and its collection entry in the Content tab", async () => {
    await routed("/");
    const before = routeRequests().length;

    // `/blog/hello` is the page `src/pages/blog/[slug].astro` at one address.
    await linkFollowedTo("/blog/hello");

    expect(searchChanges.some((next) => next.routePath === "/blog/hello")).toBe(
      true,
    );
    const asked = routesAskedAfter(before);
    expect(asked.at(-1)).toBe("/blog/hello");
    expect(asked.slice(asked.indexOf("/blog/hello"))).not.toContain("/");
    frameAnswers("/blog/hello");
    report("/blog/hello");
    await tick();
    expect(navigationNotice()).toBeNull();
    // The address reads as a static path, but it is not a missing page and
    // no Document is made for it.
    expect(document.querySelector("[data-editor-page-not-found]")).toBeNull();

    const tab = screen.queryByRole("button", { name: /^Content$/ });
    if (tab) act(() => tab.click());
    const label = await screen.findByText(
      "文章: hello (collection item; changes every page that shows it)",
    );
    expect(label).toBeTruthy();
    expect(readCollectionEntry).toHaveBeenCalledWith({
      data: {
        themeId: "theme-1",
        routePath: "/blog/hello",
        expectedSourceGeneration: 3,
      },
    });
    expect(
      (screen.getByRole("textbox", { name: "標題" }) as HTMLInputElement).value,
    ).toBe("Hello");
    commitText();
    await tick(400);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("an address of a dynamic route under a type prefix does not take the shared type template as its Document", async () => {
    // Review of 164496c: `/pages/about` of `src/pages/pages/[slug].astro`
    // matched the shared `page` template, so its stored sections (and Hide,
    // section writes and bases with them) were offered as this page's own.
    const withPageTemplate = {
      ...astroContext,
      templates: [
        ...astroContext.templates,
        {
          id: "template-page",
          type: "page",
          name: "Page",
          document: {
            version: 1,
            sections: [{ id: "promo", type: "promo", props: {} }],
          },
          draftGeneration: 1,
          version: 1,
        },
      ],
    } as unknown as StorefrontThemeEditorDTO;
    readCollectionEntry.mockResolvedValue({
      success: true,
      message: "Page sources read",
      data: {
        status: "read",
        sourceGeneration: 3,
        routeFile: "src/pages/pages/[slug].astro",
        jsonFiles: [],
        codeOnly: [],
        entryNotice: null,
        entry: null,
      },
    });
    await routed("/", withPageTemplate);
    await linkFollowedTo("/pages/about");
    expect(searchChanges.some((next) => next.routePath === "/pages/about")).toBe(
      true,
    );
    frameAnswers("/pages/about");
    report("/pages/about");
    await tick();
    expect(currentSearch().routePath).toBe("/pages/about");
    expect(document.querySelector("[data-editor-page-not-found]")).toBeNull();
    // The shared template's stored section is not this page's.
    expect(
      document.querySelector('[data-astro-section-row="promo"]'),
    ).toBeNull();
    commitText();
    await tick(400);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("a Start Theme never follows to an address of a dynamic route", async () => {
    await routed("/", startContext);
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/blog/hello",
    });
    await tick();
    expect(searchChanges.some((next) => next.routePath !== undefined)).toBe(
      false,
    );
    expect(readCollectionEntry).not.toHaveBeenCalled();
  });

  it("does not follow to a page it does not list, and takes nothing from it", async () => {
    await routed("/");
    const before = routeRequests().length;

    // An address no page of the Theme is at (a rest parameter or two
    // patterns claiming one address are not followed either:
    // `previewFrameNavigationAddress`).
    await linkFollowedTo("/nowhere/hello");

    expect(searchChanges.some((next) => next.routePath !== undefined)).toBe(
      false,
    );
    expect(routesAskedAfter(before)).toEqual(["/"]);
    expect(navigationNotice()?.textContent).toContain(
      "/nowhere/hello, which is not a page the editor can open",
    );

    locatedClick(1);
    await tick();
    expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
      PREVIEW_PAGE_NOT_EDITABLE_MESSAGE,
      expect.anything(),
    );
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();
    commitText();
    await tick(400);
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
      PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE,
      expect.anything(),
    );
  });

  it("a pick of the page on screen does not replace an unanswered page switch, whatever counts the frame reports", async () => {
    // A document-navigating frame restarts its navigation count with each
    // document, so counts prove nothing about it leaving a page by itself:
    // the pick waits for the answer, as before.
    await routed("/");
    act(() => {
      within(pagesList()).getByRole("button", { name: "/about" }).click();
    });
    await tick();
    expect(currentSearch().routePath).toBe("/about");
    const request = routeRequests().at(-1);
    expect(request?.routePath).toBe("/about");
    // Unanswered: the frame names the page asked for, then another one at
    // a later count.
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/about",
      frameNavigationEpoch: 1,
    });
    await tick();
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/blog/hello",
      frameNavigationEpoch: 2,
    });
    await tick();
    const before = routeRequests().length;

    act(() => {
      within(pagesList()).getByRole("button", { name: "/about" }).click();
    });
    await tick();
    await tick(20);

    expect(routeRequests().slice(before)).toEqual([]);
    expect(routeRequests().at(-1)).toBe(request);
  });

  /**
   * D92-B: opening a page from the list switches the page and keeps the
   * author's mode. The bridge leaves clicks to the Theme until the editor
   * turns selection on (theme-preview-bridge-entry.test.ts, "leaves clicks to
   * the Theme until the editor asks for them"), so what decides whether a link
   * is followed is the selection mode the editor tells the frame.
   */
  describe("opening a page from the list keeps the interaction mode", () => {
    type ModeMessage = Posted & {
      enabled?: boolean;
      restoreTarget?: { sectionId?: string };
    };
    const modeMessages = () =>
      log.filter(
        (message) =>
          message.type === "morph:storefront-preview-set-selection-mode",
      ) as ModeMessage[];
    const selectionToggle = () =>
      screen.getByRole("button", { name: /section selection$/ });
    const isSelecting = () =>
      selectionToggle().getAttribute("aria-pressed") === "true";

    /** A page-list click; the frame then answers for that page. */
    async function openFromList(
      name: string,
      routePath: string,
      { newDocument }: { newDocument: boolean },
    ) {
      act(() => {
        within(pagesList()).getByRole("button", { name }).click();
      });
      await tick();
      expect(searchChanges.some((next) => next.routePath === routePath)).toBe(
        true,
      );
      if (newDocument) {
        reloadFrameDocument();
        documentReady();
        await tick();
      }
      frameAnswers(routePath);
      report(routePath);
      await tick();
      await tick();
    }

    it("on Astro, stays in interact mode, so the frame never takes a link click as a selection", async () => {
      await routed("/");
      expect(isSelecting()).toBe(false);
      const before = modeMessages().length;

      await openFromList("/about", "/about", { newDocument: true });

      // The page switched: the frame was asked for /about and answered.
      expect(routeRequests().at(-1)?.routePath).toBe("/about");
      expect(navigationNotice()).toBeNull();
      // The mode did not: the frame was never told to select.
      expect(isSelecting()).toBe(false);
      expect(
        modeMessages()
          .slice(before)
          .filter((message) => message.enabled === true),
      ).toEqual([]);

      // A link the author then clicks in the frame is followed, not located.
      await linkFollowedFrom("/about", "/");
      expect(searchChanges.at(-1)?.routePath).toBe("/");
      expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(takenElement()).toBeNull();
      expect(isSelecting()).toBe(false);
    });

    it("on Astro, stays in select mode when the author had turned it on", async () => {
      await routed("/");
      act(() => selectionToggle().click());
      await tick();
      expect(isSelecting()).toBe(true);

      await openFromList("/about", "/about", { newDocument: true });

      expect(routeRequests().at(-1)?.routePath).toBe("/about");
      expect(isSelecting()).toBe(true);
      expect(modeMessages().at(-1)?.enabled).toBe(true);
    });

    it("on TanStack Start, a page row still selects the page root and enters select mode, as before", async () => {
      await routed("/", startContext);
      expect(isSelecting()).toBe(false);

      await openFromList("/guard", "/guard", { newDocument: false });

      expect(isSelecting()).toBe(true);
      expect(
        modeMessages().some(
          (message) =>
            message.enabled === true &&
            message.restoreTarget?.sectionId === "/guard",
        ),
      ).toBe(true);
    });

    /**
     * D93-1: whatever the mode, the page left behind takes its selection with
     * it. The Inspector and the page list never keep showing it.
     */
    describe("the selection of the page left behind", () => {
      /** The Inspector's Content tab, as the author would read it. */
      const inspector = () => {
        const tab = screen.queryByRole("button", { name: /^Content$/ });
        if (tab) act(() => tab.click());
        return (
          document.querySelector<HTMLElement>("[data-editor-inspector-panel]")
            ?.textContent ?? ""
        );
      };
      const selectionShown = () => !inspector().includes("Select an element on the canvas");
      const selectionNamed = () =>
        modeMessages().at(-1)?.restoreTarget?.sectionId;

      /** Select mode on, /about opened and its page root selected. */
      async function aboutSelected() {
        await routed("/");
        act(() => selectionToggle().click());
        await tick();
        await openFromList("/about", "/about", { newDocument: true });
        expect(currentSearch().section).toBe("/about");
        expect(selectionShown()).toBe(true);
        expect(selectionNamed()).toBe("/about");
      }

      it("on Astro in interact mode, is cleared and nothing is selected in its place", async () => {
        await aboutSelected();
        act(() => selectionToggle().click());
        await tick();
        expect(isSelecting()).toBe(false);
        // Turning select mode off leaves the selection where it was.
        expect(inspector()).toContain("page/about");
        const before = modeMessages().length;

        await openFromList("Home /", "/", { newDocument: true });

        expect(routeRequests().at(-1)?.routePath).toBe("/");
        expect(isSelecting()).toBe(false);
        expect(currentSearch().section).toBeUndefined();
        expect(selectionShown()).toBe(false);
        expect(inspector()).not.toContain("/about");
        const sent = modeMessages().slice(before);
        expect(sent.filter((message) => message.enabled === true)).toEqual([]);
        expect(
          sent.some((message) => message.restoreTarget?.sectionId === "/about"),
        ).toBe(false);
      });

      it("on Astro in select mode, is replaced by the new page's root", async () => {
        await aboutSelected();
        const before = modeMessages().length;

        await openFromList("Home /", "/", { newDocument: true });

        expect(isSelecting()).toBe(true);
        expect(currentSearch().section).toBe("/");
        expect(inspector()).toContain("page/");
        expect(inspector()).not.toContain("/about");
        const sent = modeMessages().slice(before);
        expect(sent.at(-1)?.restoreTarget?.sectionId).toBe("/");
        expect(
          sent.some((message) => message.restoreTarget?.sectionId === "/about"),
        ).toBe(false);
      });

      it("on Astro, a page-root selection still waiting for its page is not taken later in interact mode", async () => {
        await routed("/");
        act(() => selectionToggle().click());
        await tick();
        // Opened in select mode; its frame has not answered yet.
        act(() => {
          within(pagesList()).getByRole("button", { name: "/about" }).click();
        });
        await tick();
        act(() => selectionToggle().click());
        await tick();
        await openFromList("Home /", "/", { newDocument: true });
        expect(isSelecting()).toBe(false);
        const before = modeMessages().length;

        await openFromList("/about", "/about", { newDocument: true });

        expect(isSelecting()).toBe(false);
        expect(currentSearch().section).toBeUndefined();
        expect(selectionShown()).toBe(false);
        expect(
          modeMessages()
            .slice(before)
            .filter((message) => message.enabled === true),
        ).toEqual([]);
      });

      /** A page-list click whose frame answer is held back. */
      function clickInList(name: string) {
        act(() => {
          within(pagesList()).getByRole("button", { name }).click();
        });
        return tick();
      }
      /** The held answer: a new document on `routePath`, answering. */
      async function lateAnswer(routePath: string) {
        reloadFrameDocument();
        documentReady();
        await tick();
        frameAnswers(routePath);
        report(routePath);
        await tick();
        await tick();
      }

      /** D94-2: a late answer never reopens select mode the author left. */
      it("on Astro, a late answer after select mode was turned off selects nothing", async () => {
        await routed("/");
        act(() => selectionToggle().click());
        await tick();
        await clickInList("/about");
        act(() => selectionToggle().click());
        await tick();
        expect(isSelecting()).toBe(false);
        const before = modeMessages().length;

        await lateAnswer("/about");

        expect(currentSearch().routePath).toBe("/about");
        expect(isSelecting()).toBe(false);
        expect(currentSearch().section).toBeUndefined();
        expect(selectionShown()).toBe(false);
        expect(
          modeMessages()
            .slice(before)
            .filter((message) => message.enabled === true),
        ).toEqual([]);

        // Nothing is left waiting: back in select mode, another answer for
        // the page selects nothing either.
        act(() => selectionToggle().click());
        await tick();
        frameAnswers("/about");
        report("/about");
        await tick();
        await tick();
        expect(currentSearch().section).toBeUndefined();
        expect(selectionShown()).toBe(false);
      });

      it("on Astro, a selection queued for a page the editor has left is dropped", async () => {
        await routed("/");
        act(() => selectionToggle().click());
        await tick();
        await clickInList("/about");
        // Before the frame answers, the address goes back to / (the browser's
        // Back button), and the frame answers there.
        act(() => navigateTo({ routePath: "/", section: undefined }));
        await tick();
        await lateAnswer("/");
        expect(currentSearch().routePath).toBe("/");
        expect(currentSearch().section).toBeUndefined();

        // Forward to /about again, still in select mode: the selection queued
        // for the earlier open is not taken.
        act(() => navigateTo({ routePath: "/about", section: undefined }));
        await tick();
        await lateAnswer("/about");
        expect(currentSearch().routePath).toBe("/about");
        expect(isSelecting()).toBe(true);
        expect(currentSearch().section).toBeUndefined();
        expect(selectionShown()).toBe(false);
      });

      it("on TanStack Start, a late answer still selects the page root and enters select mode, as before", async () => {
        await routed("/", startContext);
        act(() => selectionToggle().click());
        await tick();
        await clickInList("/guard");
        act(() => selectionToggle().click());
        await tick();
        expect(isSelecting()).toBe(false);

        frameAnswers("/guard");
        report("/guard");
        await tick();
        await tick();

        expect(isSelecting()).toBe(true);
        expect(currentSearch().section).toBe("/guard");
        expect(modeMessages().at(-1)?.restoreTarget?.sectionId).toBe("/guard");
      });
    });

    /** The frame, on `from`, follows a link to `to`: a new document there. */
    async function linkFollowedFrom(from: string, to: string) {
      reloadFrameDocument();
      documentReady();
      await tick();
      // The editor's request after that ready still names its own page.
      expect(routeRequests().at(-1)?.routePath).toBe(from);
      frameAnswers(to);
      report(to);
      await tick();
    }
  });
});
