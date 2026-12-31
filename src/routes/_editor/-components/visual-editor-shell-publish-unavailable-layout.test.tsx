import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { createLiveFrame, frameEnvelope } from "@/lib/test-utils/preview-frame-handshake";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import { VisualEditorShell } from "./visual-editor-shell";

/**
 * PR #495 round 4 (Codex 3): a Publish that is refused must not have saved
 * anything on the way. Opening the Publish confirmation commits the shared
 * layout's queued edits first (so the confirmation can say whether the
 * layout goes live too), and the publish itself flushes again. On a page
 * the Theme no longer has, or one with no document of its own, that commit
 * used to happen before the refusal: the release was refused and the layout
 * draft had changed anyway.
 *
 * The fixture is the shared-layout one of
 * visual-editor-shell-content-write-accepted-gap-layout.test.tsx: a `hero`
 * the layout renders, stored in the layout's Document, edited from the
 * Inspector. The edit is left waiting in its save debounce (fake timers),
 * which is the queue a flush empties.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const liveFrame = createLiveFrame({
  origin: PREVIEW_ORIGIN,
  session: PREVIEW_SESSION,
});
const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

const posted: Array<Record<string, unknown>> = [];
const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());
const checkPublishScope = vi.hoisted(() => vi.fn());
const checkPublishMedia = vi.hoisted(() => vi.fn());
const publishTemplate = vi.hoisted(() => vi.fn());
const prepareInitialDraft = vi.hoisted(() => vi.fn());
const readSourceGeneration = vi.hoisted(() => vi.fn());
const listThemeFiles = vi.hoisted(() => vi.fn());

vi.mock("@/server/storefront/storefront-themes.serverFn", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  updateStorefrontThemeSectionProps: updateSectionProps,
  getStorefrontThemeEditor: getThemeEditor,
  publishStorefrontThemeTemplate: publishTemplate,
  prepareInitialStorefrontThemeTemplateDraft: prepareInitialDraft,
}));
vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getStorefrontThemeSourceGeneration: readSourceGeneration,
    listStorefrontThemeFiles: listThemeFiles,
  }),
);
vi.mock(
  "@/server/storefront/storefront-publish-check.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    checkStorefrontPublishMedia: checkPublishMedia,
    checkStorefrontPublishScope: checkPublishScope,
  }),
);
vi.mock("@/lib/storefront/editor/preview-protocol", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  postEditorToPreviewMessage: vi.fn((_target: unknown, message: Record<string, unknown>) => {
    posted.push(message);
  }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const heroSource = `export const contentFields = {
  heading: { type: "text", label: "Heading" },
  subheading: { type: "text", label: "Subheading" }
};
export function Hero({ heading = "Welcome", subheading = "Summary" }) {
  return <section><h1>{heading}</h1><p>{subheading}</p></section>;
}`;
const layoutSource = `import { content } from "./morph/content";
import { Hero } from "./components/Hero";
export default function Layout({ children }) {
  return (
    <>
      <Hero {...content("hero")} />
      {children}
    </>
  );
}`;
const rootSource = `import { createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({});`;
const pageSource = (id: string) => `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("${id}")({ component: () => <main /> });`;

const ORIGINAL = "New collection";
const EDITED = "Swapped heading";
const GONE = "/gone-page";

type HeroProps = { heading: string; subheading: string };
let server: { props: HeroProps; generation: number };
/** The Theme's page documents, besides the layout's: set per test. */
let pageTemplates: Array<Record<string, unknown>>;
/** What the live release was built from; none unless a test sets it. */
let activeRelease: Record<string, unknown> | null;

const HOME_TEMPLATE = {
  id: "template-1",
  type: "index",
  name: "Home",
  document: { version: 1, sections: [] },
  draftGeneration: 1,
  version: 1,
};
/** The Document kept for a page that was deleted in Code. */
const ORPHAN_TEMPLATE = {
  id: "template-gone",
  type: "page",
  name: GONE,
  routePath: GONE,
  document: { version: 1, sections: [] },
  draftGeneration: 1,
  version: 1,
};
/** A route's document, the only kind this Theme has: Home has none. */
const ABOUT_TEMPLATE = {
  id: "template-about",
  type: "page",
  name: "/about",
  routePath: "/about",
  document: { version: 1, sections: [] },
  draftGeneration: 1,
  version: 1,
};

const contextNow = (): StorefrontThemeEditorDTO =>
  ({
    previewChannel: { editorOrigin: EDITOR_ORIGIN, sessionId: PREVIEW_SESSION },
    storefront: { id: "storefront-1", name: "Store", domain: null, status: "active" },
    theme: {
      id: "theme-1",
      name: "Theme",
      sourceGeneration: 1,
      ...(activeRelease ? { activeRelease } : {}),
    },
    templates: [
      {
        id: "template-layout",
        type: "layout",
        name: "Layout",
        document: {
          version: 1,
          sections: [{ id: "hero", type: "hero", enabled: true, props: { ...server.props } }],
        },
        draftGeneration: server.generation,
        ...(activeRelease ? { draftRevisionId: "layout-draft-1" } : {}),
        version: 1,
      },
      ...pageTemplates,
    ],
  }) as unknown as StorefrontThemeEditorDTO;

const sourceFile = (path: string, content: string) => ({
  id: "file-" + path,
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path,
  content,
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
});
const leaf = (path: string) => ({
  name: path.split("/").at(-1)!,
  path,
  isDirectory: false,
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

const detailKey = storefrontThemeQueries.detail("storefront-1", "theme-1").queryKey;

function EditorRoute({ search }: { search: StorefrontThemeEditorSearch }) {
  const query = useQuery(storefrontThemeQueries.detail("storefront-1", "theme-1"));
  const context = query.data?.success ? query.data.data : null;
  if (!context) return null;
  return <VisualEditorShell context={context} search={search} onSearchChange={vi.fn()} />;
}

function renderEditor(search: Partial<StorefrontThemeEditorSearch>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  queryClient.setQueryData(detailKey, {
    success: true,
    message: "ok",
    data: contextNow(),
  } as never);
  queryClient.setQueryData(themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey, {
    success: true,
    message: "Live Preview server ready",
    data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
  } as never);
  const files = [
    sourceFile("src/components/Hero.tsx", heroSource),
    sourceFile("morph.theme.json", JSON.stringify({ documentLayout: { source: "src/Layout.tsx" } })),
    sourceFile("src/Layout.tsx", layoutSource),
    sourceFile("src/morph/content.ts", 'export { content, morph, isSectionHidden } from "@morph/sdk";\n'),
    // Routes that read without errors, so a page the source does not have
    // can be told: Home and /about are pages, /gone-page is not.
    sourceFile("src/routes/__root.tsx", rootSource),
    sourceFile("src/routes/index.tsx", pageSource("/")),
    sourceFile("src/routes/about.tsx", pageSource("/about")),
  ];
  queryClient.setQueryData(storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey, {
    files,
    tree: [
      leaf("morph.theme.json"),
      {
        name: "src",
        path: "src",
        isDirectory: true,
        children: [
          leaf("src/Layout.tsx"),
          {
            name: "components",
            path: "src/components",
            isDirectory: true,
            children: [leaf("src/components/Hero.tsx")],
          },
          {
            name: "morph",
            path: "src/morph",
            isDirectory: true,
            children: [leaf("src/morph/content.ts")],
          },
          {
            name: "routes",
            path: "src/routes",
            isDirectory: true,
            children: [
              leaf("src/routes/__root.tsx"),
              leaf("src/routes/index.tsx"),
              leaf("src/routes/about.tsx"),
            ],
          },
        ],
      },
    ],
    sourceGeneration: 1,
    latestPublishedRevision: null,
  } as never);
  render(
    <QueryClientProvider client={queryClient}>
      <EditorRoute
        search={
          {
            template: "index",
            viewport: "desktop",
            section: "hero",
            ...search,
          } as StorefrontThemeEditorSearch
        }
      />
    </QueryClientProvider>,
  );
  liveFrame.ready();
}

function fromPreview(data: Record<string, unknown>) {
  liveFrame.before(data);
  const frame = document.querySelector("iframe");
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: frameEnvelope({ ...data, previewSession: PREVIEW_SESSION }),
        origin: PREVIEW_ORIGIN,
        source: frame?.contentWindow ?? null,
      }),
    );
  });
  liveFrame.after(data);
}

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10);
  });
/** Past the 300 ms save debounce, with the write answered. */
const debounceRuns = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
  await settle();
};

let canvasRevision = 0;
/** The layout's hero selected on the canvas, its Content open. */
async function openLayoutHero() {
  fromPreview({ type: "morph:storefront-preview-structure", nodes: [heroNode] });
  const revision =
    Math.max(
      canvasRevision,
      ...posted.map((m) => (typeof m.selectionRevision === "number" ? m.selectionRevision : 0)),
    ) + 1;
  canvasRevision = revision;
  fromPreview({
    type: "morph:storefront-preview-select-section",
    sectionId: "hero",
    componentType: "hero",
    kind: "section",
    nodeId: "hero",
    sourceFilePath: "src/components/Hero.tsx",
    sourceLocation: null,
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: [],
    tagName: "section",
    role: null,
    inputType: null,
    styleRevision: Math.max(
      0,
      ...posted.map((m) => (typeof m.styleRevision === "number" ? m.styleRevision : 0)),
    ),
    className: "",
    isSection: true,
    inspectorOverride: null,
    computedStyle: null,
    parentComputedStyle: null,
    sectionComputedStyle: null,
    selectionRevision: revision,
  });
  await settle();
  const contentTab = screen.queryByRole("button", { name: /^Content$/ });
  if (contentTab) fireEvent.click(contentTab);
  await settle();
}

/** The author types into the layout's heading; the save waits in its debounce. */
function queueLayoutEdit() {
  const field = screen.getByDisplayValue(ORIGINAL);
  fireEvent.focus(field);
  fireEvent.input(field, { target: { value: EDITED } });
  fireEvent.blur(field);
  expect(updateSectionProps, "queued, not sent").not.toHaveBeenCalled();
}

const publishButton = () =>
  screen.getByRole("button", { name: "Publish" }) as HTMLButtonElement;
const layoutWrites = () =>
  updateSectionProps.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  posted.length = 0;
  canvasRevision = 0;
  useEditorWriteGateStore.setState({ gates: {} });
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(1, scope);
  server = { props: { heading: ORIGINAL, subheading: "Summary" }, generation: 1 };
  pageTemplates = [HOME_TEMPLATE];
  activeRelease = null;
  updateSectionProps.mockReset();
  updateSectionProps.mockImplementation(
    async ({
      data,
    }: {
      data: { templateId: string; props: Partial<HeroProps>; expectedDraftGeneration: number };
    }) => {
      if (data.templateId !== "template-layout") {
        throw new Error("write to " + data.templateId + ", not the layout Document");
      }
      server = { props: { ...server.props, ...data.props }, generation: server.generation + 1 };
      return {
        success: true,
        data: {
          draftGeneration: server.generation,
          droppedProps: [],
          document: {
            version: 1,
            sections: [{ id: "hero", type: "hero", enabled: true, props: { ...server.props } }],
          },
        },
      };
    },
  );
  getThemeEditor.mockReset();
  getThemeEditor.mockImplementation(async () => ({
    success: true,
    message: "ok",
    data: contextNow(),
  }));
  checkPublishScope.mockReset();
  checkPublishScope.mockImplementation(async () => ({
    success: true,
    message: "ok",
    data: { sharedLayout: null, layout: null },
  }));
  checkPublishMedia.mockReset();
  checkPublishMedia.mockImplementation(async () => ({
    success: true,
    message: "ok",
    data: { brokenImages: [] },
  }));
  readSourceGeneration.mockReset();
  for (const step of [publishTemplate, prepareInitialDraft, listThemeFiles]) {
    step.mockReset();
    step.mockImplementation(async () => ({
      success: false,
      error: "NOT_EXPECTED",
      message: "Not expected in this test.",
    }));
  }
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the source a Publish is confirmed against", () => {
  const publishWhileServerIsAt = async (sourceGeneration: number) => {
    readSourceGeneration.mockImplementation(async () => ({
      success: true,
      message: "ok",
      data: { sourceGeneration },
    }));
    renderEditor({ templateId: "template-1" });
    await settle();
    fireEvent.click(publishButton());
    await settle();
    fireEvent.click(
      document.querySelector("[data-publish-confirm]") as HTMLElement,
    );
    await settle();
  };

  it("is asked for by its generation, not by reading every file again", async () => {
    await publishWhileServerIsAt(1);
    expect(readSourceGeneration).toHaveBeenCalledTimes(1);
    expect(listThemeFiles).not.toHaveBeenCalled();
    expect(prepareInitialDraft).toHaveBeenCalled();
  });

  it("is asked for once when nothing is built: no time passes for it to change in", async () => {
    // The live release was built from this very source: a content publish.
    activeRelease = { id: "release-1", sourceGeneration: 1 };
    pageTemplates = [{ ...HOME_TEMPLATE, draftRevisionId: "home-draft-2" }];
    await publishWhileServerIsAt(1);
    expect(publishTemplate).toHaveBeenCalledTimes(1);
    expect(prepareInitialDraft).not.toHaveBeenCalled();
    expect(readSourceGeneration).toHaveBeenCalledTimes(1);
  });

  it("is asked for again when the first answer never came, and refuses without one", async () => {
    activeRelease = { id: "release-1", sourceGeneration: 1 };
    pageTemplates = [{ ...HOME_TEMPLATE, draftRevisionId: "home-draft-2" }];
    readSourceGeneration.mockImplementation(async () => {
      throw new Error("offline");
    });
    renderEditor({ templateId: "template-1" });
    await settle();
    fireEvent.click(publishButton());
    await settle();
    fireEvent.click(
      document.querySelector("[data-publish-confirm]") as HTMLElement,
    );
    await settle();
    expect(readSourceGeneration).toHaveBeenCalledTimes(2);
    expect(publishTemplate).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "Cannot publish: could not confirm the unchanged source after building.",
    );
  });

  it("refuses when someone else wrote the source, and brings their files in", async () => {
    await publishWhileServerIsAt(2);
    expect(toast.error).toHaveBeenCalledWith(
      "Cannot publish: remote source changes detected. Please reload/review files before publishing.",
    );
    expect(listThemeFiles).toHaveBeenCalledTimes(1);
    expect(prepareInitialDraft).not.toHaveBeenCalled();
    expect(publishTemplate).not.toHaveBeenCalled();
  });
});

describe("a Publish that succeeded", () => {
  it("says so at once, while the editor's own data is still being read again", async () => {
    activeRelease = { id: "release-1", sourceGeneration: 1 };
    pageTemplates = [{ ...HOME_TEMPLATE, draftRevisionId: "home-draft-2" }];
    readSourceGeneration.mockImplementation(async () => ({
      success: true,
      message: "ok",
      data: { sourceGeneration: 1 },
    }));
    publishTemplate.mockImplementation(async () => {
      getThemeEditor.mockImplementation(() => new Promise(() => {}));
      return {
        success: true,
        message: "Theme published",
        data: { draftGeneration: 2 },
      };
    });
    const said = vi.spyOn(toast, "success").mockImplementation(() => "");
    renderEditor({ templateId: "template-1" });
    await settle();
    fireEvent.click(publishButton());
    await settle();
    fireEvent.click(
      document.querySelector("[data-publish-confirm]") as HTMLElement,
    );
    await settle();
    expect(publishTemplate).toHaveBeenCalledTimes(1);
    // This store has no domain, so that is what it says.
    expect(toast.warning).toHaveBeenCalledWith(
      "Published, but visitors cannot open the site yet",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Connect a domain" }),
      }),
    );
    expect(said).not.toHaveBeenCalled();
    // Not ready for the next publish until that data is here.
    expect(document.querySelector("button[aria-busy=\"true\"]")).toHaveProperty(
      "disabled",
      true,
    );
  });
});

describe("a queued shared-layout edit and a Publish that cannot go ahead", () => {
  it("control: on a page that can be published, opening Publish commits the queued layout edit first", async () => {
    renderEditor({ templateId: "template-1" });
    await settle();
    await openLayoutHero();
    queueLayoutEdit();

    expect(publishButton().disabled).toBe(false);
    fireEvent.click(publishButton());
    await settle();

    // Sent by the confirmation's own flush, not by the debounce (which has
    // not run): this is the save a refused publish must not make.
    expect(layoutWrites()).toHaveLength(1);
    expect(layoutWrites()[0]).toMatchObject({
      templateId: "template-layout",
      sectionId: "hero",
      props: { heading: EDITED },
    });
    expect(checkPublishScope).toHaveBeenCalled();
  });

  for (const [named, search, templates, reason] of [
    [
      "a page the Theme no longer has, its Document kept",
      { template: "page", routePath: GONE },
      [HOME_TEMPLATE, ORPHAN_TEMPLATE],
      `${GONE} is not a page of this Theme. Go back to Home, or restore the page in Code mode.`,
    ],
    [
      "a page the Theme no longer has, with no Document",
      { template: "page", routePath: GONE },
      [HOME_TEMPLATE],
      `${GONE} is not a page of this Theme. Go back to Home, or restore the page in Code mode.`,
    ],
    [
      "Home with no document of its own",
      {},
      [ABOUT_TEMPLATE],
      "this page has no content of its own yet. Edit a section on it first.",
    ],
  ] as const) {
    it(`${named}: Publish says why it cannot go ahead, and the queued layout edit is not saved by it`, async () => {
      pageTemplates = [...templates];
      renderEditor(search as Partial<StorefrontThemeEditorSearch>);
      await settle();
      await openLayoutHero();
      queueLayoutEdit();

      expect(publishButton().disabled).toBe(true);
      expect(publishButton().title).toBe(`Cannot publish: ${reason}`);
      fireEvent.click(publishButton());
      await settle();

      // No confirmation, no question asked of the server, and no write: the
      // layout's Document is as it was.
      expect(document.querySelector("[data-publish-confirm]")).toBeNull();
      expect(checkPublishScope).not.toHaveBeenCalled();
      expect(checkPublishMedia).not.toHaveBeenCalled();
      expect(layoutWrites()).toEqual([]);
      expect(publishTemplate).not.toHaveBeenCalled();
      expect(prepareInitialDraft).not.toHaveBeenCalled();
      expect(server).toEqual({
        props: { heading: ORIGINAL, subheading: "Summary" },
        generation: 1,
      });

      // The edit is still the author's: it saves on its own, as any edit does.
      await debounceRuns();
      expect(layoutWrites()).toHaveLength(1);
      expect(layoutWrites()[0]).toMatchObject({
        templateId: "template-layout",
        props: { heading: EDITED },
      });
    });
  }
});
