import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import {
  ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE,
  ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE,
} from "@/lib/storefront/editor/astro-section-visibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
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
  confirmThemePreviewContent,
  probeThemePreviewAddress,
  startThemePreviewServer,
  syncThemePreviewContent,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { ASTRO_BASIS_UNCONFIRMED_MESSAGE } from "@/lib/storefront/editor/astro-basis-presentation";
import {
  ASTRO_SELECTION_RECHECK_TIMEOUT_MS,
  ASTRO_SELECTION_RECHECKING_MESSAGE,
} from "@/lib/storefront/editor/astro-design-focus";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  PREVIEW_PRESENTATION_BASIS_MESSAGE,
  SOURCE_LOCATION_STALE_MESSAGE,
  VisualEditorShell,
} from "./visual-editor-shell";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";
import {
  SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE,
} from "./editor-sections-panel";

/**
 * Astro L1.5a (docs/astro-theme-plan.md 3.6.2): on an Astro Theme the canvas
 * only locates. A click the preview reports with a source location opens
 * that place in Code, checked against the file the editor holds; it is never
 * a Design selection, and nothing is written. A location from another version
 * of the file opens nothing and says why.
 *
 * Harness copied from visual-editor-shell-design-element-resend.test.tsx;
 * only server functions and the preview transport are mocked.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER = { id: "user-1", name: "Owner", email: "owner@morph.test" };

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());
const saveThemeFile = vi.hoisted(() => vi.fn());
const createThemePage = vi.hoisted(() => vi.fn());
const deleteThemePage = vi.hoisted(() => vi.fn());
const getThemeFile = vi.hoisted(() => vi.fn());
const getSession = vi.hoisted(() => vi.fn());
const readRouteBindings = vi.hoisted(() => vi.fn());
const readAstroElements = vi.hoisted(() => vi.fn());
const ensureRouteTemplate = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    updateStorefrontThemeSectionProps: updateSectionProps,
    getStorefrontThemeEditor: getThemeEditor,
    readThemeRouteBindings: readRouteBindings,
    readThemeAstroElements: readAstroElements,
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
    // Called only by the basis-ack cases, which say what they answer.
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
// Code mode, as visual-editor-shell-source-conflict-retry.test.tsx mounts it:
// Monaco is a textarea; language services and formatting are inert.
// Keyed by the model path, as Monaco shows another model when the file
// changes: a jump while Code is already open shows the new file.
function MockMonaco({
  defaultValue,
  onChange,
}: {
  defaultValue?: string;
  onChange?: (value?: string) => void;
}) {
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
}
vi.mock("@monaco-editor/react", () => ({
  default: ({
    path,
    defaultValue,
    onChange,
  }: {
    path?: string;
    defaultValue?: string;
    onChange?: (value?: string) => void;
  }) => (
    <MockMonaco key={path} defaultValue={defaultValue} onChange={onChange} />
  ),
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

const sectionComponent = (name: string) => `export const contentFields = {
  title: { type: "text", label: "${name} title" },
} as const;

export default function ${name}({ title = "${name} default" }: { title?: string }) {
  return (
    <section>
      <h2>{title}</h2>
    </section>
  );
}
`;

// The OPEN fixture of visual-editor-shell-element-structure-guard.test.tsx.
// Line numbers matter: elements are named by `line:column` of their opening
// tag, as the preview does for unmarked elements.
const ROUTE_PATH = "/guard";
const ROUTE_FILE = "src/routes/guard.tsx";
const TEMPLATE_ID = "template-guard";
const SOURCE = `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import GuardHero from "../components/sections/GuardHero";
import GuardBanner from "../components/sections/GuardBanner";

export const Route = createFileRoute("/guard")({
  component: GuardRoute,
});

function GuardRoute() {
  return (
    <main>
      <div className="stack">
        <GuardHero {...content("hero")} />
        <GuardBanner {...content("banner")} />
      </div>
      <p className="note">Plain note</p>
      <small className="fine">Fine print</small>
    </main>
  );
}
`;
const ASTRO_PAGE = "src/pages/index.astro";
const ASTRO_SOURCE = `---
const title = "Astro home";
---
<main>
  <h1>{title}</h1>
  <p class="lead">Lead</p>
</main>
`;

/** What the server's parser reads from `source`: its <h1> and its <p>. */
function elementsOf(source: string): AstroElement[] {
  const absent = { state: "absent" } as const;
  const read = (tag: string, end: string) => {
    const start = source.indexOf(`<${tag}`);
    const before = source.slice(0, start).split("\n");
    const openingEnd = source.indexOf(">", start) + 1;
    const inner = source.slice(openingEnd, source.indexOf(end, start));
    const quoted = /class=("[^"]*")/.exec(source.slice(start, openingEnd));
    const at = quoted ? start + quoted.index : 0;
    return {
      key: `${before.length}:${before.at(-1)!.length + 1}`,
      tag,
      start,
      nameEnd: start + 1 + tag.length,
      openingEnd,
      end: source.indexOf(end, start) + end.length,
      selfClosing: false,
      attributes: {
        class: quoted
          ? {
              state: "literal" as const,
              nameStart: at,
              start: at + 6,
              end: at + 6 + quoted[1]!.length,
              value: quoted[1]!.slice(1, -1),
            }
          : absent,
        style: absent,
        href: absent,
        src: absent,
        alt: absent,
        "data-ga-event": absent,
      },
      texts: inner.includes("{")
        ? []
        : [{ start: openingEnd, end: openingEnd + inner.length, value: inner }],
      repeated: false,
      conditional: false,
      removable: true,
      before: null,
      after: null,
    };
  };
  return [read("h1", "</h1>"), read("p", "</p>")];
}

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
  file(
    "src/routes/index.tsx",
    'import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <main /> });\n',
  ),
  file("src/components/sections/GuardHero.tsx", sectionComponent("GuardHero")),
  file(
    "src/components/sections/GuardBanner.tsx",
    sectionComponent("GuardBanner"),
  ),
  file(ROUTE_FILE, SOURCE),
  file(ASTRO_PAGE, ASTRO_SOURCE),
  // A static page no template type covers: its content is its own Document,
  // which does not exist until the first write (M2 PR 3, Codex review P2).
  file("src/pages/about.astro", ASTRO_SOURCE),
  // The Astro section component and its `.fields.ts` declaration (M2 PR 3):
  // the Inspector's field types and labels come from the declaration only.
  file(
    "src/components/Hero.astro",
    "---\nconst { title, subtitle } = Astro.props;\n---\n<section><h1>{title}</h1><p>{subtitle}</p></section>\n",
  ),
  file(
    "src/components/Hero.fields.ts",
    'export const contentFields = {\n  title: { type: "text", label: "Hero title" },\n  subtitle: { type: "textarea", label: "Hero subtitle" },\n} as const;\n',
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

const context = {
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
    {
      id: TEMPLATE_ID,
      type: "page",
      name: ROUTE_PATH,
      routePath: ROUTE_PATH,
      document: { version: 1, sections: [] },
      draftRevisionId: null,
      publishedRevisionId: null,
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

type Posted = { type: string; routeRequestId?: number };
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
/** Lets queued effects and messages run; not a wait for anything to finish. */
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** The editor moved to another of its pages (search changed), as the router does. */
let showEditorPage: (page: {
  template: "index" | "page";
  templateId: string;
  routePath: string | undefined;
}) => void = () => {
  throw new Error("settled() has not rendered the shell");
};
/** The editor was given a newer read of the Theme (another tab wrote). */
let showEditorContext: (context: StorefrontThemeEditorDTO) => void = () => {
  throw new Error("settled() has not rendered the shell");
};

/** Renders the route's page, signed in as OWNER, and brings the frame up. */
async function settled(
  themeContext: StorefrontThemeEditorDTO = context,
  page: {
    template: "index" | "page";
    templateId: string;
    /** Absent as the editor URL leaves Home's (no `routePath` at all). */
    routePath: string | undefined;
  } = { template: "page", templateId: TEMPLATE_ID, routePath: ROUTE_PATH },
  capabilities?: string[],
  /** Basis-ack cases only: more start data, and the ready's stamp. */
  extra: {
    serverData?: Record<string, unknown>;
    servedContent?: { ticket: number; instance: string };
    /** D3 Hide: the page's marker nonce, as a document-navigation ready names it. */
    boundaryNonce?: string;
  } = {},
) {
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
        ...extra.serverData,
      },
    } as never,
  );
  client.setQueryData(
    storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
    treeAt(3) as never,
  );
  const onSearchChange = vi.fn();
  let shownPage = page;
  let shownContext = themeContext;
  const shellOn = (shown: typeof page) => (
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={shownContext}
        search={
          {
            template: shown.template,
            templateId: shown.templateId,
            routePath: shown.routePath,
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={onSearchChange}
        navigatingRoutePath={shown.routePath}
        currentUser={OWNER}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(shellOn(page));
  showEditorPage = (next) => {
    shownPage = next;
    rerender(shellOn(next));
  };
  showEditorContext = (next) => {
    shownContext = next;
    rerender(shellOn(shownPage));
  };
  await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
  fromPreview({
    type: "morph:storefront-preview-ready",
    servedInstance: {
      kind: "known",
      instance: { session: SESSION, serial: 1 },
    },
    ...(capabilities ? { capabilities } : {}),
    ...(extra.servedContent ? { servedContent: extra.servedContent } : {}),
    ...(extra.boundaryNonce ? { boundaryNonce: extra.boundaryNonce } : {}),
  });
  await flush();
  const request = log
    .filter((message) => message.type === "morph:storefront-preview-set-route")
    .at(-1);
  fromPreview({
    type: "morph:storefront-preview-route-applied",
    routeRequestId: request?.routeRequestId,
    routePath: page.routePath ?? "/",
  });
  fromPreview({
    type: "morph:storefront-preview-structure",
    nodes: [],
    routePath: page.routePath ?? "/",
  });
  await flush();
  // For a case that changes what Core answered after the page came up.
  return client;
}

const scope = { storefrontId: "storefront-1", themeId: "theme-1" };
const stored = (content = SOURCE) => ({
  success: true,
  message: "Theme file loaded",
  data: file(ROUTE_FILE, content, 1),
});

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
    data: context,
  });
  getSession.mockReset();
  getSession.mockResolvedValue({ user: { id: OWNER.id } });
  getThemeFile.mockReset();
  getThemeFile.mockResolvedValue(stored());
  updateSectionProps.mockReset();
  ensureRouteTemplate.mockReset();
  readRouteBindings.mockReset();
  readRouteBindings.mockResolvedValue({
    success: false,
    message: "not read in this test",
    error: "ROUTE_BINDINGS_UNAVAILABLE",
  });
  saveThemeFile.mockReset();
  readAstroElements.mockReset();
  readAstroElements.mockImplementation(
    async (request: { data: { source: string } }) => ({
      success: true,
      message: "Astro elements read",
      data: { elements: elementsOf(request.data.source) },
    }),
  );
  saveThemeFile.mockImplementation(
    async (request: { data: { path: string; content: string } }) => ({
      success: true,
      message: "saved",
      data: {
        ...file(request.data.path, request.data.content, 2),
        sourceGeneration: 5,
      },
    }),
  );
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
  vi.useRealTimers();
});

/** What the preview's bridge reports for a click on a located element. */
function locatedClick(
  selectionRevision: number,
  location: string,
  sourceVersion: string,
  tagName: string,
) {
  fromPreview({
    type: "morph:storefront-preview-select-section",
    sectionId: `source:${ASTRO_PAGE}`,
    componentType: tagName,
    kind: "heading",
    sourceFilePath: ASTRO_PAGE,
    sourceLocation: location,
    sourceVersion,
    previewBoundary: null,
    locatedAt: null,
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: [],
    tagName,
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

const elementPanel = () =>
  document.querySelector<HTMLElement>("[data-astro-element]");
const clickLead = (selectionRevision = 1, version = ASTRO_SOURCE) =>
  locatedClick(
    selectionRevision,
    `${ASTRO_PAGE}:6:3`,
    astroPreviewSourceHash(version),
    "p",
  );

describe("an Astro canvas click edits the page's own source", () => {
  it("in Design selects the element and offers its own text, writing nothing yet", async () => {
    await settled();
    clickLead();

    await waitFor(() => expect(elementPanel()).not.toBeNull());
    const text = await within(elementPanel()!).findByRole("textbox", {
      name: "Text",
    });
    expect((text as HTMLInputElement).value).toBe("Lead");
    expect(readAstroElements).toHaveBeenCalledWith({
      data: {
        storefrontId: "storefront-1",
        themeId: "theme-1",
        path: ASTRO_PAGE,
        source: ASTRO_SOURCE,
      },
    });
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(saveThemeFile).not.toHaveBeenCalled();
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("saves only the changed literal, through the file save", async () => {
    await settled();
    clickLead();
    const text = await screen.findByRole("textbox", { name: "Text" });
    fireEvent.change(text, { target: { value: "Try {this} & more" } });
    expect(saveThemeFile).not.toHaveBeenCalled();
    fireEvent.blur(text);

    await waitFor(() => expect(saveThemeFile).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
    expect(saveThemeFile.mock.calls[0]![0].data).toMatchObject({
      path: ASTRO_PAGE,
      content: ASTRO_SOURCE.replace(
        ">Lead<",
        ">Try &#123;this&#125; &amp; more<",
      ),
    });
    // Carried over, not parsed again.
    expect(readAstroElements).toHaveBeenCalledTimes(1);
    expect(
      ((await screen.findByRole("textbox", { name: "Text" })) as HTMLInputElement)
        .value,
    ).toBe("Try {this} & more");
  });

  it("a click on the page from before that edit is followed to the source held now", async () => {
    await settled();
    clickLead();
    const text = await screen.findByRole("textbox", { name: "Text" });
    fireEvent.change(text, { target: { value: "Changed" } });
    fireEvent.blur(text);

    clickLead(2);
    await flush();
    expect(vi.mocked(toast.info)).not.toHaveBeenCalledWith(
      SOURCE_LOCATION_STALE_MESSAGE,
      expect.anything(),
    );
    expect(
      ((await screen.findByRole("textbox", { name: "Text" })) as HTMLInputElement)
        .value,
    ).toBe("Changed");
  });

  it("offers no input for text an expression renders", async () => {
    await settled();
    locatedClick(
      1,
      `${ASTRO_PAGE}:5:3`,
      astroPreviewSourceHash(ASTRO_SOURCE),
      "h1",
    );
    await waitFor(() =>
      expect(elementPanel()?.textContent).toContain("No text of its own"),
    );
    expect(within(elementPanel()!).queryByRole("textbox")).toBeNull();
  });

  it("is selected again on the way back from Code, and no other element is", async () => {
    await settled();
    clickLead();
    await waitFor(() => expect(elementPanel()).not.toBeNull());
    const mode = (name: string) =>
      fireEvent.click(
        within(document.querySelector("header")!).getByRole("button", { name }),
      );
    mode("Code");
    await waitFor(() => expect(elementPanel()).toBeNull());
    mode("Design");
    await flush();
    expect(elementPanel()).toBeNull();
    // The frame's answer to what Design asked for, not a click.
    clickLead(3);
    await waitFor(() => expect(elementPanel()).not.toBeNull());

    mode("Code");
    await waitFor(() => expect(elementPanel()).toBeNull());
    mode("Design");
    await flush();
    locatedClick(
      5,
      `${ASTRO_PAGE}:5:3`,
      astroPreviewSourceHash(ASTRO_SOURCE),
      "h1",
    );
    await flush();
    expect(elementPanel()).toBeNull();
  });

  it("deletes the element from the source and lets the selection go", async () => {
    await settled();
    clickLead();
    await screen.findByRole("textbox", { name: "Text" });
    fireEvent.click(screen.getByRole("button", { name: "Delete element" }));
    await waitFor(() => expect(saveThemeFile).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
    expect(saveThemeFile.mock.calls[0]![0].data.content).toBe(
      ASTRO_SOURCE.replace('  <p class="lead">Lead</p>\n', ""),
    );
    expect(elementPanel()).toBeNull();
  });

  it("says why when the file cannot be read, and still opens it in Code", async () => {
    readAstroElements.mockResolvedValue({
      success: false,
      error: "ASTRO_ELEMENTS_UNAVAILABLE",
      message: "This file has a syntax error. Fix it in Code.",
    });
    await settled();
    clickLead();
    await waitFor(() =>
      expect(elementPanel()?.textContent).toContain("syntax error"),
    );
    fireEvent.click(
      within(elementPanel()!).getByRole("button", { name: "Open in Code" }),
    );
    const editor = await screen.findByRole(
      "textbox",
      { name: "Code editor" },
      { timeout: 15_000 },
    );
    expect((editor as HTMLTextAreaElement).value).toBe(ASTRO_SOURCE);
    expect(saveThemeFile).not.toHaveBeenCalled();
  });
});

describe("an Astro canvas click only locates what it cannot hold (L1.5a)", () => {
  it("a location from another version of the file opens nothing, and says why", async () => {
    await settled();

    locatedClick(1, `${ASTRO_PAGE}:5:3`, "00000000", "h1");
    await flush();

    expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
      SOURCE_LOCATION_STALE_MESSAGE,
      expect.anything(),
    );
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
    expect(saveThemeFile).not.toHaveBeenCalled();
  });

  it("a location that is not the clicked element opens nothing", async () => {
    await settled();

    // Line 6 starts a <p>, not the reported <h1>.
    locatedClick(
      1,
      `${ASTRO_PAGE}:6:3`,
      astroPreviewSourceHash(ASTRO_SOURCE),
      "h1",
    );
    await flush();

    expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
      SOURCE_LOCATION_STALE_MESSAGE,
      expect.anything(),
    );
    expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
  });
});

describe("Start-only page and section structure stays off on an Astro Theme", () => {
  /** The same workspace, recorded as TanStack Start (NULL). */
  const startContext = {
    ...context,
    theme: { ...context.theme, framework: null },
  } as unknown as StorefrontThemeEditorDTO;
  const panel = () =>
    screen.getByRole("heading", { name: /^(Sections|Pages)$/ }).closest("aside")!;

  it("shows the unavailable state, and offers no Add/Delete page or Add section", async () => {
    await settled();

    const sections = within(panel());
    expect(
      await sections.findByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    expect(sections.queryByRole("button", { name: "Add page" })).toBeNull();
    expect(
      sections.queryByRole("button", { name: /^Delete page / }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sections" }));
    expect(sections.queryByRole("button", { name: "Add section" })).toBeNull();
    expect(sections.queryByText("Sections needing binding")).toBeNull();
    expect(sections.queryByRole("button", { name: /^Bind / })).toBeNull();
  });

  it("on TanStack Start the same workspace still offers them", async () => {
    getThemeEditor.mockResolvedValue({
      success: true,
      message: "ok",
      data: startContext,
    });
    await settled(startContext);

    const sections = within(panel());
    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    expect(
      await sections.findByRole("button", { name: "Add page" }),
    ).toBeTruthy();
    expect(
      sections.getByRole("button", { name: `Delete page ${ROUTE_PATH}` }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sections" }));
    expect(sections.getByRole("button", { name: "Add section" })).toBeTruthy();
    expect(
      sections.queryByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeNull();
  });
  it("starts the Start preview while the new route's files are still being read", async () => {
    getThemeEditor.mockResolvedValue({ success: true, data: startContext });
    const serverData = {
      kind: "cloudflare-sandbox",
      previewRuntime: "start",
      timings: { reusedProcess: true },
    };
    vi.mocked(startThemePreviewServer).mockResolvedValue({
      success: true,
      message: "Live Preview server ready",
      data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`, ...serverData },
    } as never);
    await settled(startContext, undefined, undefined, { serverData });
    await flush();
    const frameBeforeAdd = document.querySelector("iframe");
    expect(frameBeforeAdd).not.toBeNull();
    vi.mocked(startThemePreviewServer).mockClear();
    createThemePage.mockResolvedValue({
      success: true,
      data: { routePath: "/overlap-check", sourceGeneration: 4 },
    });
    let finishRead: (
      value: Awaited<ReturnType<typeof listStorefrontThemeFiles>>,
    ) => void = () => {
      throw new Error("The file read was not requested");
    };
    vi.mocked(listStorefrontThemeFiles).mockReturnValue(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add page" }));
    const dialog = screen.getByRole("dialog", { name: "Add page" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Path" }), {
      target: { value: "/overlap-check" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add page" }));
    try {
      await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalled());
      expect(document.querySelector("iframe")).toBe(frameBeforeAdd);
      expect(
        screen.queryByRole("button", { name: "/overlap-check", hidden: true }),
      ).toBeNull();
    } finally {
      await act(async () => {
        finishRead({ success: true, message: "ok", data: treeAt(4) } as never);
      });
    }
  });

  it("holds initial preview sync when the frame is ready before deleted files are read", async () => {
    modelCurrentBridge();
    const home = {
      template: "index" as const,
      templateId: "template-1",
      routePath: "/",
    };
    getThemeEditor.mockResolvedValue({ success: true, data: startContext });
    await settled(startContext, home);
    await flush();
    vi.mocked(startThemePreviewServer).mockClear();
    deleteThemePage.mockResolvedValue({
      success: true,
      data: { routePath: ROUTE_PATH, sourceGeneration: 4 },
    });
    let finishRead: (
      value: Awaited<ReturnType<typeof listStorefrontThemeFiles>>,
    ) => void = () => {
      throw new Error("The file read was not requested");
    };
    vi.mocked(listStorefrontThemeFiles).mockReturnValue(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    log = [];

    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    fireEvent.click(
      within(panel()).getByRole("button", { name: `Delete page ${ROUTE_PATH}` }),
    );
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete page" }));
    const sourceUpdates = () =>
      log.filter(
        (entry) => entry.type === "morph:storefront-preview-update-theme-files",
      );
    try {
      await waitFor(() => expect(startThemePreviewServer).toHaveBeenCalled());
      await flush();
      expect(document.querySelector("iframe")).not.toBeNull();
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: {
          kind: "known",
          instance: { session: SESSION, serial: 2 },
        },
      });
      await flush();
      expect(sourceUpdates()).toHaveLength(0);
    } finally {
      await act(async () => {
        finishRead({
          success: true,
          message: "ok",
          data: {
            ...treeAt(4),
            files: FILES.filter((entry) => entry.path !== ROUTE_FILE),
          },
        } as never);
      });
    }
    await waitFor(() => expect(sourceUpdates()).toHaveLength(1));
    expect(JSON.stringify(sourceUpdates()[0])).not.toContain(ROUTE_FILE);
  });
});

describe("an Astro click is checked against Core's binding view (M2 PR-F)", () => {
  const NONCE = "0123456789abcdef";
  const SRC = "a".repeat(64);
  const DIGEST = "c".repeat(64);
  const MARKER = `${NONCE}:2:${SRC}:30:60`;
  const HOME = { template: "index" as const, templateId: "template-1", routePath: "/" };
  const V2_READY = ["astro-identity-v2", "section-presentation-ack-v1"];

  const bindingView = (overrides: Record<string, unknown> = {}) => ({
    success: true,
    message: "Route bindings read",
    data: {
      routePath: "/",
      routeFile: ASTRO_PAGE,
      sourceGeneration: 3,
      routeSourceDigest: SRC,
      boundaryRule: 2,
      status: { kind: "confirmed" },
      instances: [
        {
          identity: { rule: 2, src: SRC, start: 30, end: 60 },
          componentDigest: DIGEST,
          componentPath: "src/components/Hero.astro",
          componentName: "Hero",
          section: "hero",
          componentRef: "src/components/Hero.astro#default",
          sectionType: "hero",
          declaredFields: ["title"],
          claims: [{ slot: "hero", field: "title" }],
        },
      ],
      ...overrides,
    },
  });

  /** A located click on the page's <h1> that names a v2 boundary instance. */
  function boundaryClick(
    selectionRevision: number,
    sourceDigest = DIGEST,
    /** The file version the frame located in; another one is stale. */
    sourceVersion = astroPreviewSourceHash(ASTRO_SOURCE),
    /** The v2 boundary the click lands in; another instance's for a sibling. */
    marker = MARKER,
  ) {
    fromPreview({
      type: "morph:storefront-preview-select-section",
      sectionId: `source:${ASTRO_PAGE}`,
      componentType: "h1",
      kind: "heading",
      sourceFilePath: ASTRO_PAGE,
      sourceLocation: `${ASTRO_PAGE}:5:3`,
      sourceVersion,
      previewBoundary: { marker, selectable: true, reason: null },
      sourceDigest,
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

  const hinted = (pattern: RegExp) =>
    vi
      .mocked(toast.info)
      .mock.calls.some(
        ([text, options]) =>
          typeof text === "string" &&
          pattern.test(text) &&
          (options as { id?: string } | undefined)?.id ===
            "astro-design-status",
      );

  it("reads the view for the page and the workspace's source generation", async () => {
    readRouteBindings.mockResolvedValue(bindingView());
    await settled(context, HOME, V2_READY);

    await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
    expect(readRouteBindings.mock.calls[0]![0]).toEqual({
      data: {
        storefrontId: "storefront-1",
        themeId: "theme-1",
        routePath: "/",
        expectedSourceGeneration: 3,
      },
    });
  });

  // M2 PR 3 (D2): on a frame without the basis path (no astro-basis-ack-v1,
  // an older preview) a confirmed click cannot be presented as a write
  // basis, so the section is not selected: only the element of the page's own
  // source is. The Design selection of a basis frame is "the basis
  // acknowledgement" › "D2" below.
  it("on a frame without the basis path, a click on an instance Core confirmed selects the source element only, writes nothing, and says nothing more", async () => {
    readRouteBindings.mockResolvedValue(bindingView());
    await settled(context, HOME, V2_READY);
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
    await flush();

    boundaryClick(1);
    await waitFor(() => expect(elementPanel()).not.toBeNull());
    expect(
      document.querySelector("[data-astro-inspector-content]"),
    ).toBeNull();
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(hinted(/./)).toBe(false);
  });

  it("a frame digest other than Core's asks for a preview reload (class A)", async () => {
    readRouteBindings.mockResolvedValue(bindingView());
    await settled(context, HOME, V2_READY);
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
    await flush();

    boundaryClick(1, "e".repeat(64));
    await flush();

    expect(hinted(/Reload the preview/)).toBe(true);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("a view refused for a missing parser binding says this environment has none", async () => {
    readRouteBindings.mockResolvedValue(
      bindingView({
        status: {
          kind: "refused",
          class: "temporarily-unconfirmable",
          reason: "parser-binding-missing",
          detail: "the .astro parser could not confirm this file",
        },
        instances: [],
      }),
    );
    await settled(context, HOME, V2_READY);
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
    await flush();

    boundaryClick(1);
    await flush();

    expect(hinted(/no \.astro analysis service/)).toBe(true);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("a frame older than the v2 identity asks for a reload", async () => {
    readRouteBindings.mockResolvedValue(bindingView());
    await settled(context, HOME);
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
    await flush();

    boundaryClick(1);
    await flush();

    expect(hinted(/Reload the preview/)).toBe(true);
  });

  it("a new document re-reads the view", async () => {
    // Each document names itself, so a reload is a new document's ready.
    modelCurrentBridge();
    readRouteBindings.mockResolvedValue(bindingView());
    await settled(context, HOME, V2_READY);
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(1));
    await flush();

    reloadFrameDocument();
    fromPreview({
      type: "morph:storefront-preview-ready",
      servedInstance: {
        kind: "known",
        instance: { session: SESSION, serial: 1 },
      },
      capabilities: V2_READY,
    });
    await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(2));
  });

  it("a TanStack Start Theme never reads a binding view", async () => {
    const startContext = {
      ...context,
      theme: { ...context.theme, framework: null },
    } as unknown as StorefrontThemeEditorDTO;
    getThemeEditor.mockResolvedValue({
      success: true,
      message: "ok",
      data: startContext,
    });
    await settled(startContext, HOME, V2_READY);
    await flush();

    expect(readRouteBindings).not.toHaveBeenCalled();
    // Nor shows any Astro Design status (Q2).
    expect(document.querySelector("[data-astro-design-notice]")).toBeNull();
    expect(document.querySelector("[data-astro-section-status]")).toBeNull();
    expect(document.querySelector("[data-astro-design-status-bar]")).toBeNull();
  });

  /**
   * Option B (handoff/2026-11-24/astro-presentation-ack-options.md): on a
   * frame that names astro-basis-ack-v1 and is refreshed by reload, a
   * confirmed click asks the document to acknowledge its basis — the
   * boundary, in the snapshot Core wrote and confirmed — at Core's draft
   * generation. Nothing is written.
   */
  describe("the basis acknowledgement", () => {
    const INSTANCE = "0b1f5a52-3c1e-4f43-9d0e-6c0f2f1f9a11";
    const BASIS_READY = [...V2_READY, "astro-basis-ack-v1"];
    const START_DATA = {
      contentRefresh: "reload",
      contentTicket: 7,
      draftGenerations: { "template-1": 4 },
    };
    const basisPosts = () =>
      log.filter(
        (message) =>
          message.type === "morph:storefront-preview-confirm-section-basis",
      ) as unknown as Array<{
        type: string;
        presentationToken: Record<string, unknown> & { operationId: string };
      }>;
    const consoleSaid = (pattern: RegExp) =>
      [
        ...vi.mocked(console.info).mock.calls,
        ...vi.mocked(console.warn).mock.calls,
      ].some((call) => call.some((part) => typeof part === "string" && pattern.test(part)));
    /** The intake took an `applied` answer for `op` (its trace line). */
    const acceptedLine = (op: string) =>
      consoleSaid(new RegExp(` ack accepted op=${op} .*status=applied`));
    /**
     * The hint moved out of a toast (lead decision Q2): it is said at the top
     * of the Inspector and as a badge on the section's row. A toast with this
     * text is the old surface, which no case may see any more.
     */
    const toastedBasisHint = () =>
      vi
        .mocked(toast.info)
        .mock.calls.some(([text]) => text === ASTRO_BASIS_UNCONFIRMED_MESSAGE);
    const inspectorPanel = () =>
      document.querySelector<HTMLElement>("[data-editor-inspector-panel]")!;
    /** The Inspector's Content tab, whose top holds the Astro notice. */
    const openInspectorContent = () =>
      fireEvent.click(
        within(inspectorPanel()).getByRole("button", {
          name: "Content",
          hidden: true,
        }),
      );
    const inspectorNotice = () => {
      openInspectorContent();
      return inspectorPanel().querySelector("[data-astro-design-notice]");
    };
    const sectionStatus = () =>
      document.querySelector("[data-astro-section-status]");
    /** The basis hint, on the selected section, in both places (Q2). */
    const unconfirmedHint = () => {
      const notice = inspectorNotice();
      const row = sectionStatus();
      return (
        notice?.getAttribute("data-astro-design-notice") === "unconfirmed" &&
        (notice.textContent ?? "").includes(ASTRO_BASIS_UNCONFIRMED_MESSAGE) &&
        row?.getAttribute("data-astro-section-status") === "unconfirmed" &&
        (row.textContent ?? "").includes("Reload preview")
      );
    };
    /** One instance of Core's view; `bindingView` overrides whole arrays. */
    const heroInstance = (overrides: Record<string, unknown> = {}) => ({
      identity: { rule: 2, src: SRC, start: 30, end: 60 },
      componentDigest: DIGEST,
      componentPath: "src/components/Hero.astro",
      componentName: "Hero",
      section: "hero",
      componentRef: "src/components/Hero.astro#default",
      sectionType: "hero",
      declaredFields: ["title"],
      claims: [{ slot: "hero", field: "title" }],
      ...overrides,
    });
    afterEach(() => {
      // Every case: the hint is never a toast any more.
      expect(toastedBasisHint()).toBe(false);
    });

    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(startThemePreviewServer).mockResolvedValue({
        success: true,
        message: "Live Preview server ready",
        data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`, ...START_DATA },
      } as never);
      vi.mocked(syncThemePreviewContent).mockReset();
      // A write's sync, where a case does not say what Core wrote: refused,
      // so nothing new is recorded as the basis.
      vi.mocked(syncThemePreviewContent).mockResolvedValue({
        success: false,
        error: "PREVIEW_CONTENT_SYNC_FAILED",
        message: "not synced in this case",
      } as never);
      vi.mocked(confirmThemePreviewContent).mockReset();
      vi.mocked(confirmThemePreviewContent).mockResolvedValue({
        success: true,
        message: "Live Preview content confirmed",
        data: { ticket: 7, instance: INSTANCE },
      } as never);
    });

    it("asks Core once which instance reads the start's snapshot, then posts a basis token for a confirmed click", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledWith({
          data: { storefrontId: "storefront-1", themeId: "theme-1", ticket: 7 },
        }),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      boundaryClick(1);
      await flush();

      const posts = basisPosts();
      expect(posts).toHaveLength(1);
      expect(posts[0]!.presentationToken).toMatchObject({
        templateId: "template-1",
        routePath: "/",
        sectionId: "hero",
        documentBasis: { kind: "existing", draftGeneration: 4 },
        overlayRevision: 0,
        basis: {
          kind: "astro-boundary",
          identity: MARKER,
          servedContent: { ticket: 7, instance: INSTANCE },
        },
      });
      expect(updateSectionProps).not.toHaveBeenCalled();

      // The frame acknowledges it; the editor takes it. Said positively:
      // an answer refused by any ordinary guard (unverified document, no
      // pending token, token mismatch, not latest), or never reaching the
      // intake, has no accepted line (review finding 5).
      const op = posts[0]!.presentationToken.operationId;
      expect(acceptedLine(op)).toBe(false);
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: op,
        token: posts[0]!.presentationToken,
        status: "applied",
      });
      await flush();
      expect(acceptedLine(op)).toBe(true);
      expect(consoleSaid(new RegExp(` ack rejected op=${op} `))).toBe(false);
      expect(consoleSaid(/basis ack held/)).toBe(false);
      expect(consoleSaid(/guard=basis-unconfirmed/)).toBe(false);
      expect(unconfirmedHint()).toBe(false);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("holds the ack when Core's basis moved between the token and its answer", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      const client = await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      boundaryClick(1);
      await flush();
      const posts = basisPosts();
      expect(posts).toHaveLength(1);
      const op = posts[0]!.presentationToken.operationId;

      // Core answers that it wrote a newer snapshot (ticket 8) for this
      // editor before the frame's answer arrives: the document the token
      // names is now older than Core's latest.
      act(() => {
        client.setQueryData(
          themePreviewServerQueries.forTheme("storefront-1", "theme-1")
            .queryKey,
          {
            success: true,
            message: "Live Preview server ready",
            data: {
              url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
              ...START_DATA,
              contentTicket: 8,
              draftGenerations: { "template-1": 5 },
            },
          } as never,
        );
      });
      await flush();

      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: op,
        token: posts[0]!.presentationToken,
        status: "applied",
      });
      await flush();

      expect(
        consoleSaid(new RegExp(`basis ack held op=${op} reason=other-ticket`)),
      ).toBe(true);
      expect(consoleSaid(/guard=basis-unconfirmed/)).toBe(true);
      expect(acceptedLine(op)).toBe(false);
      expect(unconfirmedHint()).toBe(true);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("a document naming another snapshot than Core's latest gets no token, and says reload", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        // Rendered before the start's snapshot was read (ticket 6 < 7).
        servedContent: { ticket: 6, instance: INSTANCE },
      });
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();
      expect(vi.mocked(confirmThemePreviewContent)).not.toHaveBeenCalled();

      boundaryClick(1);
      await flush();

      expect(basisPosts()).toHaveLength(0);
      expect(unconfirmedHint()).toBe(true);
    });

    it("a page whose stamp names another instance than Core confirmed gets no token", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      // Core names another instance than the page's stamp.
      vi.mocked(confirmThemePreviewContent).mockResolvedValue({
        success: true,
        message: "Live Preview content confirmed",
        data: { ticket: 7, instance: "11111111-2222-3333-4444-555555555555" },
      } as never);
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      boundaryClick(1);
      await flush();

      expect(basisPosts()).toHaveLength(0);
      expect(unconfirmedHint()).toBe(true);
    });

    /** A new document of the same frame (a reload), stamped `servedContent`. */
    const reloadWith = async (
      servedContent: {
        ticket: number;
        instance: string;
      },
      /** The page the new document shows; another one after a followed link. */
      framePath = "/",
    ) => {
      reloadFrameDocument();
      fromPreview({
        type: "morph:storefront-preview-ready",
        servedInstance: {
          kind: "known",
          instance: { session: SESSION, serial: 1 },
        },
        capabilities: BASIS_READY,
        servedContent,
      });
      await flush();
      const request = log
        .filter(
          (message) => message.type === "morph:storefront-preview-set-route",
        )
        .at(-1);
      fromPreview({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: request?.routeRequestId,
        routePath: framePath,
      });
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: framePath,
      });
      await flush();
    };
    const RESTARTED = "22222222-3333-4444-5555-666666666666";
    const confirmedBy = (instance: string) =>
      ({
        success: true,
        message: "Live Preview content confirmed",
        data: { ticket: 7, instance },
      }) as never;

    // Review finding 2: the dev server restarted and stamped a new instance
    // into the same snapshot; the reloaded page names it with Core's ticket.
    it("a reloaded page naming Core's ticket from a restarted dev server is asked about once more, then gets its token", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      vi.mocked(confirmThemePreviewContent)
        .mockResolvedValueOnce(confirmedBy(INSTANCE))
        .mockResolvedValueOnce(confirmedBy(RESTARTED));
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(1));
      await flush();

      await reloadWith({ ticket: 7, instance: RESTARTED });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(2),
      );
      expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenLastCalledWith({
        data: { storefrontId: "storefront-1", themeId: "theme-1", ticket: 7 },
      });
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(2));
      await flush();

      boundaryClick(1);
      await flush();

      const posts = basisPosts();
      expect(posts).toHaveLength(1);
      expect(posts[0]!.presentationToken).toMatchObject({
        basis: { servedContent: { ticket: 7, instance: RESTARTED } },
      });
      expect(unconfirmedHint()).toBe(false);
    });

    it("asks once per ticket and page instance: a page Core still does not confirm is not asked about again", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      // Core keeps naming the instance from before the restart.
      vi.mocked(confirmThemePreviewContent).mockResolvedValue(
        confirmedBy(INSTANCE),
      );
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1),
      );
      await flush();

      await reloadWith({ ticket: 7, instance: RESTARTED });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(2),
      );
      await flush();
      await reloadWith({ ticket: 7, instance: RESTARTED });
      await flush();
      expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(2);

      // Still refused: the page's instance is not the one Core named.
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(3));
      await flush();
      boundaryClick(1);
      await flush();
      expect(basisPosts()).toHaveLength(0);
      expect(unconfirmedHint()).toBe(true);
    });

    /** Core's answer to the ready-time confirm waits for `answer()`. */
    const confirmHeldUntilAnswered = () => {
      const held = { answer: (_value: unknown) => {} };
      vi.mocked(confirmThemePreviewContent).mockImplementation(
        () =>
          new Promise((resolve) => {
            held.answer = resolve;
          }) as never,
      );
      return held;
    };

    // Review finding 2: the click comes while the ready-time confirm is in
    // flight, so its token is refused for want of Core's answer. The hint
    // must not outlive that answer.
    it("a click refused while Core's confirm is in flight is asked about again on Core's answer", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      const confirm = confirmHeldUntilAnswered();
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      // Core has not said yet which instance reads the start's snapshot.
      boundaryClick(1);
      await flush();
      expect(basisPosts()).toHaveLength(0);
      expect(unconfirmedHint()).toBe(true);

      await act(async () => {
        confirm.answer(confirmedBy(INSTANCE));
      });
      await waitFor(() => expect(basisPosts()).toHaveLength(1));
      expect(basisPosts()[0]!.presentationToken).toMatchObject({
        sectionId: "hero",
        basis: {
          kind: "astro-boundary",
          identity: MARKER,
          servedContent: { ticket: 7, instance: INSTANCE },
        },
      });
      expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    // Review finding 2, second case: the page reloads with the same stamp
    // before Core answers. The (ticket, instance) was already asked, so the
    // new document asks nothing; it waits for that same answer instead of
    // being refused before it.
    it("a reload while that confirm is still unanswered waits for it, then asks for the basis", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      const confirm = confirmHeldUntilAnswered();
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(1));
      await flush();
      boundaryClick(1);
      await flush();
      expect(basisPosts()).toHaveLength(0);

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalledTimes(2));
      await flush();
      expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1);
      expect(sectionStatus()?.getAttribute("data-astro-section-status")).toBe(
        "checking",
      );
      expect(basisPosts()).toHaveLength(0);

      await act(async () => {
        confirm.answer(confirmedBy(INSTANCE));
      });
      await waitFor(() => expect(basisPosts()).toHaveLength(1));
      expect(basisPosts()[0]!.presentationToken).toMatchObject({
        sectionId: "hero",
        basis: { servedContent: { ticket: 7, instance: INSTANCE } },
      });
      expect(unconfirmedHint()).toBe(false);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("a frame without the basis capability (every Start frame) is never sent one", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      await settled(context, HOME, V2_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      boundaryClick(1);
      await flush();

      expect(vi.mocked(confirmThemePreviewContent)).not.toHaveBeenCalled();
      expect(basisPosts()).toHaveLength(0);
      expect(unconfirmedHint()).toBe(false);
      expect(inspectorNotice()).toBeNull();
      expect(sectionStatus()).toBeNull();
    });

    /** Comes up on the start's confirmed snapshot; clicks the hero once. */
    const selectHero = async (
      themeContext: StorefrontThemeEditorDTO = context,
    ) => {
      modelCurrentBridge();
      await settled(themeContext, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();
      boundaryClick(1);
      await flush();
      const posts = basisPosts();
      expect(posts).toHaveLength(1);
      return posts[0]!.presentationToken;
    };

    // Review finding 8 ("silent not-applied"): the frame answering that it
    // does not hold the boundary is said like every other unconfirmed basis.
    it("a not-applied basis answer is said on the section, not left silent", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      expect(unconfirmedHint()).toBe(false);

      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "not-applied",
        reason: "section-missing",
      });
      await flush();

      expect(unconfirmedHint()).toBe(true);
      expect(sectionStatus()?.textContent).toContain("hero");
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    // Review finding 8: the hint must be cleared by the frame's accepted
    // `applied` itself (`basis-acknowledged`), not by a new click, which
    // resets the hint on its own. Reachable without a click: the token
    // issued again on Core's confirm answer (finding 2) is posted while the
    // section still says it can't be edited, and only its `applied` may
    // clear that.
    it("the accepted applied answer to a token issued again on Core's answer is what clears the hint", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      const confirm = confirmHeldUntilAnswered();
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalledTimes(1),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();
      boundaryClick(1);
      await flush();
      expect(unconfirmedHint()).toBe(true);

      await act(async () => {
        confirm.answer(confirmedBy(INSTANCE));
      });
      await waitFor(() => expect(basisPosts()).toHaveLength(1));
      // Posted, not yet acknowledged: still said, and no click follows.
      expect(unconfirmedHint()).toBe(true);
      const token = basisPosts()[0]!.presentationToken;

      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();

      expect(acceptedLine(token.operationId)).toBe(true);
      expect(unconfirmedHint()).toBe(false);
      expect(inspectorNotice()).toBeNull();
      expect(sectionStatus()).toBeNull();
    });

    // Owner decision D2 (2026-11-26), M2 PR 3: in Design, a click on a
    // section Core confirmed selects it and opens the Inspector, as on
    // TanStack Start. It no longer jumps to Code; "open in Code" is an
    // explicit action. Nothing is written by the click itself.
    it("D2: a confirmed click in Design selects the section and opens its declared field in the Inspector, not Code", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();

      expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
      openInspectorContent();
      const field = await within(inspectorPanel()).findByRole(
        "textbox",
        { name: /title/i },
        { timeout: 15_000 },
      );
      expect(field).toBeTruthy();
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    /** The frame answers `applied` for `token`. */
    const ackBasis = async (token: { operationId: string }) => {
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();
    };
    const astroContent = () =>
      inspectorPanel().querySelector<HTMLElement>(
        "[data-astro-inspector-content]",
      );
    const heroTitleField = async () => {
      openInspectorContent();
      return (await within(inspectorPanel()).findByRole(
        "textbox",
        { name: "Hero title" },
        { timeout: 15_000 },
      )) as HTMLInputElement;
    };
    const switchToCode = () =>
      fireEvent.click(
        within(document.querySelector("header")!).getByRole("button", {
          name: "Code",
        }),
      );
    const switchToDesign = () =>
      fireEvent.click(
        within(document.querySelector("header")!).getByRole("button", {
          name: "Design",
        }),
      );

    it("D2: in Code mode a confirmed click stays a locate (L1.5a): Code stays shown and nothing is written", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      await settled(context, HOME, BASIS_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() =>
        expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
      );
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();
      switchToCode();
      await flush();

      boundaryClick(1);
      // Code stays shown (the click is not a Design selection there); which
      // file it opens is the L1.5a case above, from Design. The canvas
      // is not on screen in Code, so no basis is asked of it here.
      await flush();
      expect(
        screen.getByRole("textbox", { name: "Code editor" }),
      ).toBeTruthy();
      expect(updateSectionProps).not.toHaveBeenCalled();
      // Codex review P3: the locate stored no selection, so back in Design
      // the Inspector offers no input for the section.
      switchToDesign();
      await flush();
      openInspectorContent();
      expect(astroContent()).toBeNull();
      expect(basisPosts()).toHaveLength(0);
    });

    // Codex review P3: on a frame without the basis path (an older preview)
    // a confirmed click only locates; Design then has no selection whose
    // inputs could never be sent.
    it("D2: a locate-only click on a frame without the basis path leaves no selection for Design to show inputs for", async () => {
      modelCurrentBridge();
      readRouteBindings.mockResolvedValue(bindingView());
      await settled(context, HOME, V2_READY, {
        serverData: START_DATA,
        servedContent: { ticket: 7, instance: INSTANCE },
      });
      await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
      await flush();

      boundaryClick(1);
      await waitFor(() => expect(elementPanel()).not.toBeNull());
      openInspectorContent();
      expect(astroContent()).toBeNull();
      expect(
        within(inspectorPanel()).queryByRole("textbox", { name: "Hero title" }),
      ).toBeNull();
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("D2: the selection opens the Inspector on its Content tab", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      await selectHero();

      const contentTab = within(inspectorPanel()).getByRole("button", {
        name: "Content",
        hidden: true,
      });
      await waitFor(() =>
        expect(contentTab.getAttribute("aria-pressed")).toBe("true"),
      );
      expect(astroContent()).not.toBeNull();
    });

    it("D2: Open in Code is an explicit action of the selected section", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      await ackBasis(token);
      openInspectorContent();
      expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();

      fireEvent.click(
        within(astroContent()!).getByRole("button", { name: "Open in Code" }),
      );

      const editor = await screen.findByRole(
        "textbox",
        { name: "Code editor" },
        { timeout: 15_000 },
      );
      expect((editor as HTMLTextAreaElement).value).toBe(ASTRO_SOURCE);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("D2: a declared field Core does not prove, or a proven one .fields.ts does not declare, gets no input", async () => {
      readRouteBindings.mockResolvedValue(
        bindingView({
          instances: [
            heroInstance({
              declaredFields: ["title", "subtitle"],
              // subtitle declared but not proven here; eyebrow proven but
              // declared nowhere.
              claims: [
                { slot: "hero", field: "title" },
                { slot: "hero", field: "eyebrow" },
              ],
            }),
          ],
        }),
      );
      const token = await selectHero();
      await ackBasis(token);

      expect(await heroTitleField()).toBeTruthy();
      const content = within(astroContent()!);
      expect(content.queryByRole("textbox", { name: "Hero subtitle" })).toBeNull();
      expect(content.queryByRole("textbox", { name: /eyebrow/i })).toBeNull();
      // Structure stays off: the sections panel still offers none of it.
      expect(screen.queryByRole("button", { name: "Add section" })).toBeNull();
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    /**
     * M2 PR 3, the first Astro write: the Inspector input goes through the
     * #399 gate, whose proof on an Astro frame is the section's acknowledged
     * basis token, and is sent with the identity the token named and Core's
     * component digest. Core verifies both and both CASes again.
     */
    // D3 Hide (Codex review finding 9): the eye of a stored section is
    // proven by a visibility basis issued from Core's records (the stored
    // Document and Core's one instance), never from a selection, and its
    // write carries Core's identity and digest.
    describe("the eye of a stored Astro section", () => {
      const visibilityContext = (enabled: boolean) =>
        ({
          ...context,
          templates: context.templates.map((template) =>
            template.id === "template-1"
              ? {
                  ...template,
                  draftGeneration: 4,
                  document: {
                    version: 1,
                    sections: [
                      {
                        id: "hero",
                        type: "hero",
                        enabled,
                        props: { title: "Stored title" },
                      },
                    ],
                  },
                }
              : template,
          ),
        }) as unknown as StorefrontThemeEditorDTO;
      const PLANNED = {
        hide: { status: "planned", sections: { hero: { supported: true } } },
      };
      const pageSections = () =>
        within(screen.getByRole("list", { name: "Page sections" }));
      const comeUp = async (
        enabled: boolean,
        view: Record<string, unknown> = PLANNED,
      ) => {
        const themeContext = visibilityContext(enabled);
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: themeContext,
        });
        readRouteBindings.mockResolvedValue(bindingView(view));
        modelCurrentBridge();
        await settled(themeContext, HOME, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
          boundaryNonce: NONCE,
        });
        await waitFor(() =>
          expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
        );
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();
      };
      const sentData = (call: number) =>
        (updateSectionProps.mock.calls[call]![0] as { data: unknown }).data;

      it("a shown section's basis names Core's instance and asks for its boundary; Hide is sent with Core's identity", async () => {
        updateSectionProps.mockResolvedValue({
          success: true,
          message: "Section updated",
          data: {
            draftGeneration: 5,
            droppedProps: [],
            document: {
              version: 1,
              sections: [
                { id: "hero", type: "hero", enabled: false, props: {} },
              ],
            },
          },
        });
        await comeUp(true);

        await waitFor(() => expect(basisPosts()).toHaveLength(1));
        const token = basisPosts()[0]!.presentationToken;
        expect(token).toMatchObject({
          templateId: "template-1",
          routePath: "/",
          sectionId: "hero",
          documentBasis: { kind: "existing", draftGeneration: 4 },
          basis: {
            kind: "astro-boundary",
            identity: MARKER,
            servedContent: { ticket: 7, instance: INSTANCE },
            expect: "shown",
          },
        });
        // Asked once: later messages do not post it again.
        fromPreview({
          type: "morph:storefront-preview-structure",
          nodes: [],
          routePath: "/",
        });
        await flush();
        expect(basisPosts()).toHaveLength(1);
        await ackBasis(token);

        fireEvent.click(
          pageSections().getByRole("button", { name: "Hide section hero" }),
        );
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          templateId: "template-1",
          sectionId: "hero",
          props: { enabled: false },
          expectedDraftGeneration: 4,
          routePath: "/",
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      it("a hidden section's basis asks for its hidden mount, and Show is sent on it whatever the plan says", async () => {
        updateSectionProps.mockResolvedValue({
          success: true,
          message: "Section updated",
          data: {
            draftGeneration: 5,
            droppedProps: [],
            document: {
              version: 1,
              sections: [
                { id: "hero", type: "hero", enabled: true, props: {} },
              ],
            },
          },
        });
        await comeUp(false, {
          hide: { status: "unavailable", detail: "parser busy" },
        });

        await waitFor(() => expect(basisPosts()).toHaveLength(1));
        const token = basisPosts()[0]!.presentationToken;
        expect(token.basis).toMatchObject({ identity: MARKER, expect: "hidden" });
        await ackBasis(token);

        fireEvent.click(
          pageSections().getByRole("button", { name: "Show section hero" }),
        );
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          sectionId: "hero",
          props: { enabled: true },
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      it("before the frame acknowledges the basis, the eye is held and nothing is sent", async () => {
        await comeUp(true);
        await waitFor(() => expect(basisPosts()).toHaveLength(1));

        fireEvent.click(
          pageSections().getByRole("button", { name: "Hide section hero" }),
        );
        await flush();
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      it("an eye Core's plan refuses stays off and says why; nothing is sent", async () => {
        await comeUp(true, {
          hide: {
            status: "planned",
            sections: {
              hero: {
                supported: false,
                reason: "early-computation",
                message: "its content is read before the page renders.",
                detail: "x",
              },
            },
          },
        });
        const eye = await pageSections().findByRole("button", {
          name: "Hide section hero",
        });
        await waitFor(() =>
          expect((eye as HTMLButtonElement).disabled).toBe(true),
        );
        expect(
          screen.getByText(
            "This section can't be hidden on this page: its content is read before the page renders. Nothing was changed.",
          ),
        ).toBeTruthy();
        fireEvent.click(eye);
        await flush();
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      it.each([
        [
          "SECTION_SOURCE_UNCONFIRMABLE",
          "hide-plan-unavailable",
          ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE,
        ],
        [
          "SECTION_SOURCE_UNCONFIRMED",
          "section-visibility-mixed",
          ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE,
        ],
      ])(
        "Core refusing the Hide (%s, %s) is said for that action",
        async (error, reason, said) => {
          updateSectionProps.mockResolvedValue({
            success: false,
            error,
            errors: { reason: [reason] },
            message: `${error}: raw server words`,
            data: null,
          });
          await comeUp(true);
          await waitFor(() => expect(basisPosts()).toHaveLength(1));
          await ackBasis(basisPosts()[0]!.presentationToken);

          fireEvent.click(
            pageSections().getByRole("button", { name: "Hide section hero" }),
          );
          await waitFor(() =>
            expect(vi.mocked(toast.error)).toHaveBeenCalledWith(said, {
              id: "section-visibility-refused",
            }),
          );
        },
      );

      it("no visibility basis is issued on a ready that names no marker nonce", async () => {
        const themeContext = visibilityContext(true);
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: themeContext,
        });
        readRouteBindings.mockResolvedValue(bindingView(PLANNED));
        modelCurrentBridge();
        await settled(themeContext, HOME, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
        });
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();
        expect(basisPosts()).toHaveLength(0);
      });
    });

    describe("an Inspector write of a confirmed Astro section", () => {
      const WRITE_CONTEXT = {
        ...context,
        templates: context.templates.map((template) =>
          template.id === "template-1"
            ? {
                ...template,
                draftGeneration: 4,
                document: {
                  version: 1,
                  sections: [
                    {
                      id: "hero",
                      type: "hero",
                      enabled: true,
                      props: {
                        title: "Stored title",
                        subtitle: "Stored subtitle",
                      },
                    },
                  ],
                },
              }
            : template,
        ),
      } as unknown as StorefrontThemeEditorDTO;
      const answered = (draftGeneration: number, title: string) => ({
        success: true,
        message: "Section updated",
        data: {
          draftGeneration,
          droppedProps: [],
          document: {
            version: 1,
            sections: [
              {
                id: "hero",
                type: "hero",
                enabled: true,
                props: { title, subtitle: "Stored subtitle" },
              },
            ],
          },
        },
      });
      /** Long enough for the input's debounce to have sent it, if it may. */
      const pastDebounce = () =>
        act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });
      const sentData = (call: number) =>
        (updateSectionProps.mock.calls[call]![0] as { data: unknown }).data;
      const writeSelected = async () => {
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: WRITE_CONTEXT,
        });
        readRouteBindings.mockResolvedValue(bindingView());
        return selectHero(WRITE_CONTEXT);
      };

      it("keeps the unsaved Inspector input mounted across left panel changes", async () => {
        await writeSelected();
        const field = await heroTitleField();
        fireEvent.change(field, { target: { value: "Still typing" } });
        for (const name of ["AI assistant", "Pages", "Comments", "Settings", "Sections"]) {
          fireEvent.click(screen.getByRole("button", { name }));
          if (name === "AI assistant") {
            expect(screen.getByText("Not connected")).toBeTruthy();
            expect(screen.getByRole("button", { name: "Send prompt" })).toHaveProperty("disabled", true);
          }
          expect(await heroTitleField()).toBe(field);
          expect(field.value).toBe("Still typing");
        }
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      it("an input before the basis is acknowledged is held; the frame's applied releases it", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "New title"));
        const token = await writeSelected();

        const field = await heroTitleField();
        fireEvent.change(field, { target: { value: "New title" } });
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();
        expect(field.value).toBe("New title");

        await ackBasis(token);
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
      });

      it("with the basis acknowledged, it is sent once with the token's identity and Core's digest, at the generations it was made on", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "New title"));
        const token = await writeSelected();
        await ackBasis(token);

        fireEvent.change(await heroTitleField(), {
          target: { value: "New title" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toEqual({
          storefrontId: "storefront-1",
          themeId: "theme-1",
          templateId: "template-1",
          sectionId: "hero",
          props: { title: "New title" },
          expectedDraftGeneration: 4,
          expectedSourceGeneration: 3,
          routePath: "/",
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      it("an answered basis is not waited on again once the write moves the generation: no re-send and no cannot-confirm notice", async () => {
        // Every timer the shell starts is on the faked clock, which also
        // moves with real time, so the frame's message pump and waits run.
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
        updateSectionProps.mockResolvedValue(answered(5, "New title"));
        const token = await writeSelected();
        await ackBasis(token);
        fireEvent.change(await heroTitleField(), {
          target: { value: "New title" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        await flush();

        // The section is clicked again before the page has reloaded onto the
        // write: the frame answers for the snapshot it still shows, which
        // the editor's copy is now ahead of. Answered, and not ready.
        const issued = basisPosts().length;
        boundaryClick(2);
        await waitFor(() => expect(basisPosts().length).toBe(issued + 1));
        const again = basisPosts().at(-1)!.presentationToken;
        await ackBasis(again);
        expect(acceptedLine(again.operationId)).toBe(true);
        const posted = log.length;

        // Both of the ack watch's waits (8 s to the re-send, 8 s more to the
        // notice) pass. The basis is renewed by the reloaded page's own
        // confirmation, which this frame has not sent: nothing is owed here.
        for (const wait of [8_500, 8_500, 1_000]) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(wait);
          });
        }
        expect(consoleSaid(/ack wait expired/)).toBe(false);
        expect(
          screen.queryByTestId("preview-presentation-unconfirmable"),
        ).toBeNull();
        expect(
          log
            .slice(posted)
            .filter((message) => /section-props|section-basis/.test(message.type)),
        ).toEqual([]);
      });

      it("Core writing a newer snapshot after the ack holds the input, and the draft is kept", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "New title"));
        const client = await settledThenAcked();
        act(() => {
          client.setQueryData(
            themePreviewServerQueries.forTheme("storefront-1", "theme-1")
              .queryKey,
            {
              success: true,
              message: "Live Preview server ready",
              data: {
                url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
                ...START_DATA,
                contentTicket: 8,
                draftGenerations: { "template-1": 5 },
              },
            } as never,
          );
        });
        await flush();

        const field = await heroTitleField();
        fireEvent.change(field, { target: { value: "Typed on a stale page" } });
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();
        expect(field.value).toBe("Typed on a stale page");
      });

      /** The write context up, the hero selected and its basis acknowledged. */
      async function settledThenAcked() {
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: WRITE_CONTEXT,
        });
        readRouteBindings.mockResolvedValue(bindingView());
        modelCurrentBridge();
        const client = await settled(WRITE_CONTEXT, HOME, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
        });
        await waitFor(() =>
          expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
        );
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();
        boundaryClick(1);
        await flush();
        expect(basisPosts()).toHaveLength(1);
        await ackBasis(basisPosts()[0]!.presentationToken);
        return client;
      }

      it("a write Core refuses keeps the draft and is not sent again on its own", async () => {
        updateSectionProps.mockResolvedValue({
          success: false,
          error: "SECTION_SOURCE_UNCONFIRMABLE",
          message:
            "SECTION_SOURCE_UNCONFIRMABLE: this section can't be confirmed right now",
        });
        await settledThenAcked();

        const field = await heroTitleField();
        fireEvent.change(field, { target: { value: "Refused title" } });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        await pastDebounce();
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(1);
        expect(field.value).toBe("Refused title");
      });

      it("after a write the next input waits for the reloaded page's new ack; only that ack releases it", async () => {
        updateSectionProps.mockResolvedValueOnce(answered(5, "First"));
        updateSectionProps.mockResolvedValueOnce(answered(6, "Second"));
        // Core's answer to the sync the first write asks for: it wrote the
        // snapshot holding it (ticket 8, generation 5), read by INSTANCE.
        vi.mocked(syncThemePreviewContent).mockResolvedValue({
          success: true,
          message: "Live Preview content synced",
          data: {
            ticket: 8,
            sentTicket: 8,
            draftGenerations: { "template-1": 5 },
            instance: INSTANCE,
          },
        } as never);
        await settledThenAcked();

        const field = await heroTitleField();
        fireEvent.change(field, { target: { value: "First" } });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        await flush();

        // Typed again before the page shows the first write.
        fireEvent.change(await heroTitleField(), {
          target: { value: "Second" },
        });
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(1);

        // Core wrote and confirmed the first write's snapshot (the sync
        // above); the page reloads onto it.
        await waitFor(() =>
          expect(vi.mocked(syncThemePreviewContent)).toHaveBeenCalled(),
        );
        await flush();
        await reloadWith({ ticket: 8, instance: INSTANCE });
        await waitFor(() =>
          expect(basisPosts().length).toBeGreaterThanOrEqual(2),
        );
        await flush();
        // The latest token is the one the frame's answer is taken for.
        const reissued = basisPosts().at(-1)!.presentationToken;
        expect(reissued).toMatchObject({
          documentBasis: { kind: "existing", draftGeneration: 5 },
          basis: { servedContent: { ticket: 8, instance: INSTANCE } },
        });
        await pastDebounce();
        // The new token alone is not the proof; its applied is.
        expect(updateSectionProps).toHaveBeenCalledTimes(1);

        await ackBasis(reissued);
        const trace = () =>
          [
            ...vi.mocked(console.info).mock.calls,
            ...vi.mocked(console.warn).mock.calls,
          ]
            .map((call) => call.filter((part) => typeof part === "string").join(" "))
            .filter((line) => line.includes("[preview-presentation]"))
            .slice(-25)
            .concat(
              [
                ...vi.mocked(toast.error).mock.calls,
                ...vi.mocked(toast.warning).mock.calls,
              ].map((call) => `toast: ${String(call[0])}`),
            )
            .join(" | ");
        await waitFor(() =>
          expect(updateSectionProps, trace()).toHaveBeenCalledTimes(2),
        );
        expect(sentData(1)).toMatchObject({
          sectionId: "hero",
          props: { title: "Second" },
          expectedDraftGeneration: 5,
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      /** WRITE_CONTEXT with the hero holding `props` at `draftGeneration`. */
      const contextWithHero = (
        draftGeneration: number,
        props: Record<string, unknown>,
      ) =>
        ({
          ...WRITE_CONTEXT,
          templates: WRITE_CONTEXT.templates.map((template) =>
            template.id === "template-1"
              ? {
                  ...template,
                  draftGeneration,
                  document: {
                    version: 1,
                    sections: [
                      { id: "hero", type: "hero", enabled: true, props },
                    ],
                  },
                }
              : template,
          ),
        }) as unknown as StorefrontThemeEditorDTO;
      /** Comes up on `themeContext` at `page`, selects the hero, acks it. */
      async function upAndAcked(
        themeContext: StorefrontThemeEditorDTO = WRITE_CONTEXT,
        page: Parameters<typeof settled>[1] = HOME,
        view: ReturnType<typeof bindingView> = bindingView(),
      ) {
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: themeContext,
        });
        readRouteBindings.mockResolvedValue(view);
        modelCurrentBridge();
        const client = await settled(themeContext, page, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
        });
        await waitFor(() =>
          expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
        );
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();
        boundaryClick(1);
        await flush();
        expect(basisPosts()).toHaveLength(1);
        await ackBasis(basisPosts()[0]!.presentationToken);
        return client;
      }

      // Codex review P1 (superseded proof): a click again on the same
      // section in the same round issues a new latest token and drops the
      // section's acknowledgement. The token the input was staged with is
      // then no proof, whatever the frame and Core still say of it.
      it("a re-click in the same round makes the input's proof stale: held through the new token's not-applied, sent on a later applied", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "Re-clicked"));
        await upAndAcked();

        fireEvent.change(await heroTitleField(), {
          target: { value: "Re-clicked" },
        });
        // Within the input's debounce: a new token, not answered yet.
        boundaryClick(2);
        await flush();
        expect(basisPosts()).toHaveLength(2);
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();

        const second = basisPosts()[1]!.presentationToken;
        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: second.operationId,
          token: second,
          status: "not-applied",
          reason: "section-missing",
        });
        await flush();
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();
        expect((await heroTitleField()).value).toBe("Re-clicked");

        // Only the section's latest token, applied, proves it again.
        boundaryClick(3);
        await flush();
        await ackBasis(basisPosts()[2]!.presentationToken);
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          props: { title: "Re-clicked" },
          expectedDraftGeneration: 4,
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      // Codex review P1 (proof at dispatch): an input proven at generation 4
      // and queued behind a write still out must not go on that write's
      // generation (5) before the page shows it. Checked where it is sent,
      // after the queue and the snapshot read; refused with the basis
      // message, the draft kept.
      it("a second input queued behind an unanswered write is not sent on that write's generation before the page shows it", async () => {
        let answerFirst: (value: unknown) => void = () => {};
        updateSectionProps.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerFirst = resolve;
            }),
        );
        updateSectionProps.mockResolvedValue(answered(6, "Second"));
        await upAndAcked();

        fireEvent.change(await heroTitleField(), {
          target: { value: "First" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        // Typed while the first write is out; the page still shows 4.
        fireEvent.change(await heroTitleField(), {
          target: { value: "Second" },
        });
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(1);

        await act(async () => {
          answerFirst(answered(5, "First"));
        });
        await flush();
        await pastDebounce();

        expect(updateSectionProps).toHaveBeenCalledTimes(1);
        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
          PREVIEW_PRESENTATION_BASIS_MESSAGE,
          expect.anything(),
        );
        expect((await heroTitleField()).value).toBe("Second");
      });

      /** Core proves both declared fields of the hero. */
      const bothFieldsView = () =>
        bindingView({
          instances: [
            heroInstance({
              declaredFields: ["title", "subtitle"],
              claims: [
                { slot: "hero", field: "title" },
                { slot: "hero", field: "subtitle" },
              ],
            }),
          ],
        });
      const heroSubtitleField = () =>
        within(inspectorPanel()).getByRole("textbox", {
          name: "Hero subtitle",
        }) as HTMLTextAreaElement;

      // Codex review P2 (two tabs): another tab saved the title and this
      // editor accepted that Document. An input the author has not touched
      // shows the accepted value before it can be typed into, so nothing is
      // staged over B's title at the new generation; one being typed keeps
      // what the author typed.
      it("an untouched input shows the newer Document the editor accepted; a held one keeps what is typed", async () => {
        await upAndAcked(WRITE_CONTEXT, HOME, bothFieldsView());
        openInspectorContent();
        expect((await heroTitleField()).value).toBe("Stored title");

        // Held here: typed, still on its debounce.
        fireEvent.change(heroSubtitleField(), { target: { value: "Mine" } });
        const fromB = contextWithHero(5, {
          title: "Title from B",
          subtitle: "Stored subtitle",
        });
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: fromB,
        });
        act(() => showEditorContext(fromB));
        await flush();

        expect((await heroTitleField()).value).toBe("Title from B");
        expect(heroSubtitleField().value).toBe("Mine");
        // The page still shows generation 4: nothing goes yet.
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      // Codex review P2 (static route without its own Document): the
      // editor borrowed Home's template to load /about, whose content is
      // /about's own Document, not created yet. The basis is the route's
      // own (a new document, as Core's snapshot holds none for it), and the
      // first write goes through the route ensure the Start path uses, onto
      // the document as this editor created it.
      it("a static route without its own Document: the basis is the route's own, and the first write creates it through the route ensure", async () => {
        const ABOUT = {
          template: "page" as const,
          templateId: "template-1",
          routePath: "/about",
        };
        ensureRouteTemplate.mockResolvedValue({
          success: true,
          message: "Route template ready",
          data: {
            id: "template-about",
            draftGeneration: 1,
            createdByThisCall: true,
          },
        });
        updateSectionProps.mockResolvedValue({
          success: true,
          message: "Section updated",
          data: {
            draftGeneration: 2,
            droppedProps: [],
            document: {
              version: 1,
              sections: [
                {
                  id: "hero",
                  type: "hero",
                  enabled: true,
                  props: { title: "About title" },
                },
              ],
            },
          },
        });
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: context,
        });
        readRouteBindings.mockResolvedValue(
          bindingView({ routePath: "/about", routeFile: "src/pages/about.astro" }),
        );
        modelCurrentBridge();
        await settled(context, ABOUT, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
        });
        await waitFor(() =>
          expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
        );
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();

        boundaryClick(1);
        await flush();
        expect(basisPosts()).toHaveLength(1);
        const token = basisPosts()[0]!.presentationToken;
        expect(token).toMatchObject({
          routePath: "/about",
          documentBasis: { kind: "new-document" },
        });
        expect(token.templateId).not.toBe("template-1");
        await ackBasis(token);

        fireEvent.change(await heroTitleField(), {
          target: { value: "About title" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(ensureRouteTemplate).toHaveBeenCalledWith({
          data: {
            storefrontId: "storefront-1",
            themeId: "theme-1",
            routePath: "/about",
          },
        });
        expect(sentData(0)).toMatchObject({
          templateId: "template-about",
          sectionId: "hero",
          props: { title: "About title" },
          expectedDraftGeneration: 1,
          expectedSourceGeneration: 3,
          routePath: "/about",
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      // Codex review P2 (global Undo): the first value of a field the hero
      // did not store is undone by a reset. That reset is a write of an
      // Astro section like any other: sent under a current basis proof with
      // its identity and Core's digest, never identity-free.
      it("Undo of the first value of an unset field resets it with the identity and digest of a current basis", async () => {
        const unset = contextWithHero(4, { subtitle: "Stored subtitle" });
        updateSectionProps.mockResolvedValueOnce(answered(5, "First"));
        updateSectionProps.mockResolvedValueOnce({
          success: true,
          message: "Section updated",
          data: {
            draftGeneration: 6,
            droppedProps: [],
            document: {
              version: 1,
              sections: [
                {
                  id: "hero",
                  type: "hero",
                  enabled: true,
                  props: { subtitle: "Stored subtitle" },
                },
              ],
            },
          },
        });
        vi.mocked(syncThemePreviewContent).mockResolvedValue({
          success: true,
          message: "Live Preview content synced",
          data: {
            ticket: 8,
            sentTicket: 8,
            draftGenerations: { "template-1": 5 },
            instance: INSTANCE,
          },
        } as never);
        await upAndAcked(unset);

        fireEvent.change(await heroTitleField(), {
          target: { value: "First" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(vi.mocked(syncThemePreviewContent)).toHaveBeenCalled(),
        );
        await flush();
        await reloadWith({ ticket: 8, instance: INSTANCE });
        await waitFor(() =>
          expect(basisPosts().length).toBeGreaterThanOrEqual(2),
        );
        await ackBasis(basisPosts().at(-1)!.presentationToken);

        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled"),
          ).toBe(false),
        );
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(2));
        expect(sentData(1)).toMatchObject({
          sectionId: "hero",
          resetProps: ["title"],
          expectedDraftGeneration: 5,
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      // Codex review P2 (re-derive keeps the old source baseline): an
      // unrelated source save moves the workspace to generation 4 while the
      // instance and its digest stay. The selection is confirmed again in
      // Core's view of 4; an input after the new ack is staged at 4.
      it("an input after a re-derive on an unrelated source save is staged at the new source generation", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "After save"));
        await upAndAcked();

        readRouteBindings.mockResolvedValue(bindingView({ sourceGeneration: 4 }));
        act(() => {
          useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
        });
        await waitFor(() => expect(basisPosts()).toHaveLength(2));
        await ackBasis(basisPosts()[1]!.presentationToken);

        fireEvent.change(await heroTitleField(), {
          target: { value: "After save" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          props: { title: "After save" },
          expectedSourceGeneration: 4,
          identity: MARKER,
        });
      });

      const unconfirmedCount = () =>
        document
          .querySelector("[data-editor-unconfirmed-saves]")
          ?.getAttribute("data-editor-unconfirmed-saves") ?? null;
      const LEGACY_REFUSAL = {
        success: false,
        error: "SECTION_SOURCE_UNCONFIRMABLE",
        message:
          "SECTION_SOURCE_UNCONFIRMABLE: preview-identity-legacy: the write carries no v2 instance identity; reload the preview",
      };
      /** Typed, sent, and its answer lost: held as unanswered. */
      const lostWrite = async () => {
        fireEvent.change(await heroTitleField(), {
          target: { value: "Lost answer" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy(),
        );
        expect(unconfirmedCount()).not.toBeNull();
      };

      // Re-review N1: the resend of an unanswered Astro write is exactly the
      // write first sent, identity and Core's digest included, so Core
      // answers it as any write (landed, or refused by its CAS), never as an
      // identity-free legacy write.
      it("the resend of an unanswered Astro write carries the identity and digest it was first sent with", async () => {
        updateSectionProps
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValueOnce(answered(5, "Lost answer"));
        await upAndAcked();
        await lostWrite();

        // The read-back shows nothing landed: sent once more, as first sent.
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(2));
        expect(sentData(1)).toEqual(sentData(0));
        expect(sentData(1)).toMatchObject({
          identity: MARKER,
          componentDigest: DIGEST,
          expectedDraftGeneration: 4,
        });
        await waitFor(() => expect(unconfirmedCount()).toBeNull());
      });

      // Re-review N1, the backstop: should Core still refuse a resend as
      // preview-identity-legacy, that answers the resend only. It is read
      // back once (as a resend refused out of date is): landed is taken as
      // landed; not landed ends the unanswered hold, so no later press sends
      // it again and other writes are not held behind it.
      it("a resend refused as legacy whose write did not land is settled once: a second press sends nothing more", async () => {
        updateSectionProps
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValueOnce(LEGACY_REFUSAL);
        await upAndAcked();
        await lostWrite();

        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(unconfirmedCount()).toBeNull());

        // A second press, if offered, sends nothing again.
        const again = screen.queryByRole("button", { name: "Try again" });
        if (again) fireEvent.click(again);
        await pastDebounce();
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(2);
        expect(unconfirmedCount()).toBeNull();
      });

      it("a resend refused as legacy whose write did land is taken as landed by that one read-back", async () => {
        const landed = contextWithHero(5, {
          title: "Lost answer",
          subtitle: "Stored subtitle",
        });
        updateSectionProps
          .mockRejectedValueOnce(new Error("offline"))
          .mockImplementationOnce(async () => {
            // The first write had landed after all; the read after this
            // refusal shows it.
            getThemeEditor.mockResolvedValue({
              success: true,
              message: "ok",
              data: landed,
            });
            return LEGACY_REFUSAL;
          });
        await upAndAcked();
        await lostWrite();

        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(unconfirmedCount()).toBeNull());
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      });

      /**
       * Container run inspector-write-run-01 on 226d1de: Home as its editor
       * URL names it (no routePath), so the page's Document lists the hero
       * as a bound section, and the page-level readiness (#399) expected it
       * presented as an overlay, at the props revision the frame was last
       * posted. An Astro frame never gets an overlay token, so the page
       * stayed "waiting" and the input was held for ever. Lead decision
       * (option b, with Codex): on an Astro basis frame the page is the
       * sections with basis tokens, each counted by its own latest token.
       */
      const HOME_URL = {
        template: "index" as const,
        templateId: "template-1",
        routePath: undefined,
      };
      const BANNER_MARKER = `${NONCE}:2:${SRC}:70:100`;
      const heroAndBanner = () =>
        bindingView({
          instances: [
            heroInstance(),
            heroInstance({
              identity: { rule: 2, src: SRC, start: 70, end: 100 },
              section: "banner",
              claims: [{ slot: "banner", field: "title" }],
            }),
          ],
        });

      it("on an Astro frame the page's bound hero needs no overlay: an input held before the ack is sent once the basis is applied", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "Held then sent"));
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: WRITE_CONTEXT,
        });
        readRouteBindings.mockResolvedValue(bindingView());
        modelCurrentBridge();
        await settled(WRITE_CONTEXT, HOME_URL, BASIS_READY, {
          serverData: START_DATA,
          servedContent: { ticket: 7, instance: INSTANCE },
        });
        await waitFor(() =>
          expect(vi.mocked(confirmThemePreviewContent)).toHaveBeenCalled(),
        );
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();
        boundaryClick(1);
        await flush();
        expect(basisPosts()).toHaveLength(1);
        const token = basisPosts()[0]!.presentationToken;

        // Typed before the ack: held, and posted to the frame, which moves
        // the hero's props revision past the token's 0.
        fireEvent.change(await heroTitleField(), {
          target: { value: "Held then sent" },
        });
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();

        await ackBasis(token);
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          sectionId: "hero",
          props: { title: "Held then sent" },
          expectedDraftGeneration: 4,
          identity: MARKER,
          componentDigest: DIGEST,
        });
      });

      it("on an Astro frame an input waits while another section's newer basis on the page is unacknowledged", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "Waits for banner"));
        await upAndAcked(WRITE_CONTEXT, HOME_URL, heroAndBanner());

        boundaryClick(2, DIGEST, undefined, BANNER_MARKER);
        await flush();
        expect(basisPosts()).toHaveLength(2);
        const banner = basisPosts()[1]!.presentationToken;
        expect(banner).toMatchObject({ sectionId: "banner" });
        // Back on the hero, acknowledged; the banner's basis still is not.
        boundaryClick(3);
        await flush();
        await ackBasis(basisPosts()[2]!.presentationToken);

        fireEvent.change(await heroTitleField(), {
          target: { value: "Waits for banner" },
        });
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();

        await ackBasis(banner);
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          sectionId: "hero",
          props: { title: "Waits for banner" },
          identity: MARKER,
        });
      });

      it("on an Astro frame another section's answered write holds the input until the page shows it", async () => {
        updateSectionProps.mockResolvedValueOnce({
          success: true,
          message: "Section updated",
          data: {
            draftGeneration: 5,
            droppedProps: [],
            document: {
              version: 1,
              sections: [
                {
                  id: "hero",
                  type: "hero",
                  enabled: true,
                  props: { title: "Stored title", subtitle: "Stored subtitle" },
                },
                {
                  id: "banner",
                  type: "hero",
                  enabled: true,
                  props: { title: "Banner title" },
                },
              ],
            },
          },
        });
        await upAndAcked(WRITE_CONTEXT, HOME_URL, heroAndBanner());

        boundaryClick(2, DIGEST, undefined, BANNER_MARKER);
        await flush();
        await ackBasis(basisPosts()[1]!.presentationToken);
        fireEvent.change(await heroTitleField(), {
          target: { value: "Banner title" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({ sectionId: "banner" });
        await flush();

        // The page still shows generation 4; the banner's write made 5.
        boundaryClick(3);
        await flush();
        await ackBasis(basisPosts().at(-1)!.presentationToken);
        fireEvent.change(await heroTitleField(), {
          target: { value: "Hero on a stale page" },
        });
        await pastDebounce();
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(1);
      });

      // Rebase checkpoint (#479): a Live Preview whose content snapshot
      // cannot be read answers its content reads 503 and stamps no
      // `morph-content` on the page. Such a page is unreadable, never empty
      // content: a confirmed click gets no basis token, an input is held,
      // and nothing is written.
      it("a page with no content stamp (an unreadable snapshot) is no basis: a confirmed click writes nothing", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "On no stamp"));
        getThemeEditor.mockResolvedValue({
          success: true,
          message: "ok",
          data: WRITE_CONTEXT,
        });
        readRouteBindings.mockResolvedValue(bindingView());
        modelCurrentBridge();
        await settled(WRITE_CONTEXT, HOME, BASIS_READY, {
          serverData: START_DATA,
        });
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();

        boundaryClick(1);
        await flush();
        expect(basisPosts()).toHaveLength(0);
        fireEvent.change(await heroTitleField(), {
          target: { value: "On no stamp" },
        });
        await pastDebounce();
        await pastDebounce();
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      // Re-review N2: a sibling's basis the frame answered not-applied is
      // answered, not awaited. It stays the sibling's latest token, but it is
      // not part of the page the hero's input waits for; a click on the
      // sibling issues a new token as before.
      it("on an Astro frame a sibling's not-applied basis does not hold the hero's input", async () => {
        updateSectionProps.mockResolvedValue(answered(5, "Not held by banner"));
        await upAndAcked(WRITE_CONTEXT, HOME_URL, heroAndBanner());

        boundaryClick(2, DIGEST, undefined, BANNER_MARKER);
        await flush();
        const banner = basisPosts()[1]!.presentationToken;
        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: banner.operationId,
          token: banner,
          status: "not-applied",
          reason: "section-missing",
        });
        await flush();
        boundaryClick(3);
        await flush();
        await ackBasis(basisPosts()[2]!.presentationToken);

        fireEvent.change(await heroTitleField(), {
          target: { value: "Not held by banner" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        expect(sentData(0)).toMatchObject({
          sectionId: "hero",
          props: { title: "Not held by banner" },
          identity: MARKER,
        });
      });

      /**
       * The dispatch-time recheck (Codex review P1), one cause at a time:
       * the hero's input is proven and queued behind the banner's write,
       * which is still out; then the cause happens; then the banner's write
       * is refused (an answer that moves no generation), and the hero's
       * write reaches its dispatch. It must not leave.
       */
      const heroQueuedBehindBanner = async () => {
        let answerBanner: (value: unknown) => void = () => {};
        updateSectionProps.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerBanner = resolve;
            }),
        );
        updateSectionProps.mockResolvedValue(answered(5, "Queued hero"));
        const client = await upAndAcked(WRITE_CONTEXT, HOME_URL, heroAndBanner());
        boundaryClick(2, DIGEST, undefined, BANNER_MARKER);
        await flush();
        await ackBasis(basisPosts()[1]!.presentationToken);
        fireEvent.change(await heroTitleField(), {
          target: { value: "Banner out" },
        });
        await waitFor(() => expect(updateSectionProps).toHaveBeenCalledTimes(1));
        boundaryClick(3);
        await flush();
        await ackBasis(basisPosts().at(-1)!.presentationToken);
        fireEvent.change(await heroTitleField(), {
          target: { value: "Queued hero" },
        });
        await pastDebounce();
        expect(updateSectionProps).toHaveBeenCalledTimes(1);
        return {
          client,
          answerBanner: async () => {
            await act(async () => {
              answerBanner({
                success: false,
                error: "SECTION_SOURCE_UNCONFIRMABLE",
                message:
                  "SECTION_SOURCE_UNCONFIRMABLE: parser-unavailable: not this time",
              });
            });
            await flush();
            await pastDebounce();
          },
        };
      };
      const notSentAtDispatch = () => {
        expect(updateSectionProps).toHaveBeenCalledTimes(1);
        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
          PREVIEW_PRESENTATION_BASIS_MESSAGE,
          expect.anything(),
        );
      };

      it("dispatch recheck: a re-click on the section while its write is queued", async () => {
        const queued = await heroQueuedBehindBanner();
        boundaryClick(4);
        await flush();
        await queued.answerBanner();
        notSentAtDispatch();
      });

      it("dispatch recheck: the section's ack withdrawn while its write is queued", async () => {
        const queued = await heroQueuedBehindBanner();
        const hero = basisPosts().at(-1)!.presentationToken;
        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: hero.operationId,
          token: hero,
          status: "not-applied",
          reason: "section-missing",
        });
        await flush();
        await queued.answerBanner();
        notSentAtDispatch();
      });

      it("dispatch recheck: a frame reload while the write is queued", async () => {
        const queued = await heroQueuedBehindBanner();
        await reloadWith({ ticket: 7, instance: INSTANCE });
        await queued.answerBanner();
        notSentAtDispatch();
      });

      it("dispatch recheck: Core's record moving while the write is queued", async () => {
        const queued = await heroQueuedBehindBanner();
        act(() => {
          queued.client.setQueryData(
            themePreviewServerQueries.forTheme("storefront-1", "theme-1")
              .queryKey,
            {
              success: true,
              message: "Live Preview server ready",
              data: {
                url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview`,
                ...START_DATA,
                contentTicket: 8,
                draftGenerations: { "template-1": 4 },
              },
            } as never,
          );
        });
        await flush();
        await queued.answerBanner();
        notSentAtDispatch();
      });
    });

    // Lead decision Q3: after a frame reload the selection is not kept from
    // the old document; it is matched again, exactly, in Core's view read
    // for the new one.
    it("after a reload the selection is re-derived from Core's new view, and its basis asked again", async () => {
      // Review finding 10: the second view is set only once the click was
      // answered, so the case does not depend on how many reads the first
      // settle makes.
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      expect(token).toMatchObject({ sectionId: "hero" });
      // The view read for the new document binds the same instance to
      // another slot: the selection follows Core, not the old frame.
      readRouteBindings.mockResolvedValue(
        bindingView({
          instances: [
            heroInstance({
              section: "hero-2",
              claims: [{ slot: "hero-2", field: "title" }],
            }),
          ],
        }),
      );
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();
      expect(acceptedLine(token.operationId)).toBe(true);

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() => expect(basisPosts()).toHaveLength(2));

      const reissued = basisPosts()[1]!.presentationToken;
      expect(reissued).toMatchObject({
        sectionId: "hero-2",
        routePath: "/",
        documentBasis: { kind: "existing", draftGeneration: 4 },
        basis: {
          kind: "astro-boundary",
          identity: MARKER,
          servedContent: { ticket: 7, instance: INSTANCE },
        },
      });
      expect(readRouteBindings.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(unconfirmedHint()).toBe(false);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("after a reload whose view no longer has the instance, the selection clears with the hint", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      // The source edit that caused the reload moved the instance.
      readRouteBindings.mockResolvedValue(
        bindingView({
          instances: [
            heroInstance({
              identity: { rule: 2, src: SRC, start: 31, end: 61 },
            }),
          ],
        }),
      );
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(inspectorNotice()?.textContent ?? "").toContain(
          "Couldn't restore your selection. Select the section again.",
        ),
      );

      const notice = inspectorNotice()!;
      expect(notice.getAttribute("data-astro-design-notice")).toBe(
        "unconfirmed",
      );
      expect(notice.textContent).toContain("Reload the preview");
      // No section is selected, so no row carries a badge, and nothing is
      // asked of the new document.
      expect(sectionStatus()).toBeNull();
      expect(basisPosts()).toHaveLength(1);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    // Hints review finding 4: a re-read that fails keeps the query's last
    // view as its data (TanStack Query keeps data on a failed refetch). That
    // view was read for the old document, so it must never be taken as the
    // new document's: the re-derive fails closed as for no view.
    it("after a reload whose view re-read fails, the selection clears and no basis is asked of the new document", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      readRouteBindings.mockRejectedValue(new Error("binding view read failed"));
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();
      expect(acceptedLine(token.operationId)).toBe(true);

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(readRouteBindings.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      await waitFor(() =>
        expect(inspectorNotice()?.textContent ?? "").toContain(
          "Couldn't restore your selection. Select the section again.",
        ),
      );

      expect(inspectorNotice()!.getAttribute("data-astro-design-notice")).toBe(
        "unconfirmed",
      );
      expect(sectionStatus()).toBeNull();
      expect(basisPosts()).toHaveLength(1);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    // Finding 4, the click path: after a failed re-read the kept data is not
    // a view either, so a new click is not matched against it. It is
    // confirmed again only by a view read that succeeds.
    it("a click after a failed view re-read is not matched against the earlier view", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      readRouteBindings.mockRejectedValue(new Error("binding view read failed"));
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(readRouteBindings.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      await flush();

      // A revision well past any the editor minted: an author click.
      boundaryClick(100);
      await flush();

      expect(basisPosts()).toHaveLength(1);
      expect(updateSectionProps).not.toHaveBeenCalled();
      // That refused click selected the page's own element, and no section.
      expect(elementPanel()).not.toBeNull();
      expect(astroContent()).toBeNull();

      // Only a read that succeeds, for the next document, confirms a click
      // again.
      readRouteBindings.mockResolvedValue(bindingView());
      const reads = readRouteBindings.mock.calls.length;
      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(readRouteBindings.mock.calls.length).toBeGreaterThan(reads),
      );
      await flush();
      // The frame counts on from the editor's own request after the reload.
      boundaryClick(200);
      await waitFor(() => expect(basisPosts()).toHaveLength(2));
      expect(basisPosts()[1]!.presentationToken).toMatchObject({
        sectionId: "hero",
        basis: { servedContent: { ticket: 7, instance: INSTANCE } },
      });
    });

    // Hints review finding 5: the workspace's source generation moves on
    // after the frame's ready was answered (the store saw the new
    // generation later than the frame). The kept selection was matched
    // against the old source's view; it is matched again in the view of the
    // source the workspace now holds, not kept as it was.
    describe("when the workspace's source generation moves on without a new ready", () => {
      const selectedThenNewGeneration = async (
        viewOfNewSource: ReturnType<typeof bindingView>,
      ) => {
        readRouteBindings.mockResolvedValue(bindingView());
        const token = await selectHero();
        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: token.operationId,
          token,
          status: "applied",
        });
        await flush();
        expect(acceptedLine(token.operationId)).toBe(true);
        readRouteBindings.mockResolvedValue(viewOfNewSource);
        act(() => {
          useThemeWorkspaceStore.getState().setBaseSourceGeneration(4, scope);
        });
        await waitFor(() =>
          expect(readRouteBindings).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({ expectedSourceGeneration: 4 }),
            }),
          ),
        );
        await flush();
      };

      it("a selection the new source no longer has clears with the hint", async () => {
        await selectedThenNewGeneration(
          bindingView({
            sourceGeneration: 4,
            instances: [
              heroInstance({ identity: { rule: 2, src: SRC, start: 31, end: 61 } }),
            ],
          }),
        );

        await waitFor(() =>
          expect(inspectorNotice()?.textContent ?? "").toContain(
            "Couldn't restore your selection. Select the section again.",
          ),
        );
        expect(basisPosts()).toHaveLength(1);
        expect(updateSectionProps).not.toHaveBeenCalled();
      });

      it("a selection the new source still has is confirmed again and its basis asked again", async () => {
        await selectedThenNewGeneration(bindingView({ sourceGeneration: 4 }));

        await waitFor(() => expect(basisPosts()).toHaveLength(2));
        expect(basisPosts()[1]!.presentationToken).toMatchObject({
          sectionId: "hero",
          basis: { servedContent: { ticket: 7, instance: INSTANCE } },
        });
        expect(unconfirmedHint()).toBe(false);
        expect(updateSectionProps).not.toHaveBeenCalled();
      });
    });

    // Review finding 3: the author followed a link in the frame. The new
    // document is another page (the editor's page is unchanged, so the
    // route effect does not deselect), and Core's view of the editor's page
    // would still match the kept identity.
    it("after a reload onto another page, the selection clears and nothing says it can't be edited", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      });
      await flush();

      await reloadWith({ ticket: 7, instance: INSTANCE }, "/about");
      await waitFor(() =>
        expect(readRouteBindings.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      await flush();

      // No basis asked of a frame that does not show the section.
      expect(basisPosts()).toHaveLength(1);
      expect(sectionStatus()).toBeNull();
      expect(inspectorNotice()).toBeNull();
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("a section-missing answer from a frame on another page is not said as can't be edited", async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      // In this round the frame now names another page.
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: "/about",
      });
      await flush();

      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "not-applied",
        reason: "section-missing",
      });
      await flush();

      expect(unconfirmedHint()).toBe(false);
      expect(sectionStatus()).toBeNull();
    });

    // Review finding 7: every author click other than a confirmed one
    // deselects, including the clicks the locate path stops early.
    /** The hero selected, with the not-applied hint on it. */
    const heroWithHint = async () => {
      readRouteBindings.mockResolvedValue(bindingView());
      const token = await selectHero();
      fromPreview({
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "not-applied",
        reason: "section-missing",
      });
      await flush();
      expect(unconfirmedHint()).toBe(true);
    };

    it("a click while the frame shows another page leaves no status behind", async () => {
      await heroWithHint();
      fromPreview({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: "/about",
      });
      await flush();

      // A revision well past any the editor minted: an author click.
      boundaryClick(100);
      await flush();

      expect(inspectorNotice()).toBeNull();
      expect(sectionStatus()).toBeNull();
      expect(basisPosts()).toHaveLength(1);
    });

    it("a click whose location is from another file version leaves no status behind", async () => {
      await heroWithHint();

      boundaryClick(100, DIGEST, "00000000");
      await flush();

      expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
        SOURCE_LOCATION_STALE_MESSAGE,
        expect.anything(),
      );
      expect(inspectorNotice()).toBeNull();
      expect(sectionStatus()).toBeNull();
      expect(basisPosts()).toHaveLength(1);
    });

    it("the frame's answer to the editor's own request is not a click and keeps the status", async () => {
      await heroWithHint();

      // Revision 0 is never newer than the editor's own.
      boundaryClick(0);
      await flush();

      expect(unconfirmedHint()).toBe(true);
    });

    // Review finding 6: "Checking…" is bounded. A view read for the new
    // document that never answers clears the selection, with the hint, once
    // the bound has passed.
    it("a view read that never answers stops saying Checking after the bound, and clears the selection", async () => {
      // Every timer the shell starts is on the faked clock, which also moves
      // with real time, so the frame's message pump and the waits run.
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
      readRouteBindings.mockResolvedValue(bindingView());
      await selectHero();
      readRouteBindings.mockImplementation(() => new Promise(() => {}));

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(sectionStatus()?.getAttribute("data-astro-section-status")).toBe(
          "checking",
        ),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ASTRO_SELECTION_RECHECK_TIMEOUT_MS);
      });

      expect(sectionStatus()).toBeNull();
      const notice = inspectorNotice();
      expect(notice?.getAttribute("data-astro-design-notice")).toBe(
        "unconfirmed",
      );
      expect(notice?.textContent ?? "").toContain(
        "Couldn't restore your selection. Select the section again.",
      );
      expect(basisPosts()).toHaveLength(1);
      expect(updateSectionProps).not.toHaveBeenCalled();
    });

    it("while Core's view is read again for the new document, the section says it is checking", async () => {
      let answerView: (value: unknown) => void = () => {};
      readRouteBindings.mockResolvedValue(bindingView());
      await selectHero();
      readRouteBindings.mockImplementation(
        () =>
          new Promise((resolve) => {
            answerView = resolve;
          }),
      );

      await reloadWith({ ticket: 7, instance: INSTANCE });
      await waitFor(() =>
        expect(sectionStatus()?.getAttribute("data-astro-section-status")).toBe(
          "checking",
        ),
      );
      expect(inspectorNotice()?.getAttribute("data-astro-design-notice")).toBe(
        "checking",
      );
      expect(basisPosts()).toHaveLength(1);

      await act(async () => {
        answerView(bindingView());
      });
      await waitFor(() => expect(basisPosts()).toHaveLength(2));
      expect(sectionStatus()).toBeNull();
    });

    /**
     * Review finding 1: every Astro click opens Code, and the Inspector and
     * the sections panel are inside the Design surface, which Code makes
     * aria-hidden, inert and invisible. The same notice (one focus state) is
     * said in a status bar outside both mode surfaces while Code is shown.
     *
     * jsdom ignores `inert`, so a query cannot prove the author sees it; the
     * cases check that no ancestor of the bar is inert or aria-hidden.
     */
    // M2 PR 3 (D2): a confirmed click in Design no longer lands in Code; a
    // refused one still does. The cases that select the hero open Code
    // through the selection's explicit "Open in Code" action instead.
    describe("in Code mode, where a refused Astro click or Open in Code lands", () => {
      const statusBar = () =>
        document.querySelector<HTMLElement>("[data-astro-design-status-bar]");
      const outsideHiddenSurfaces = (element: Element) =>
        element.closest('[inert], [aria-hidden="true"]') === null;
      /** The selection's explicit action (D2): Code is shown after it. */
      const openInCode = async () => {
        openInspectorContent();
        fireEvent.click(
          within(
            inspectorPanel().querySelector<HTMLElement>(
              "[data-astro-inspector-content]",
            )!,
          ).getByRole("button", { name: "Open in Code" }),
        );
        await screen.findByRole(
          "textbox",
          { name: "Code editor" },
          { timeout: 15_000 },
        );
      };

      it("a hint said at the click is in the status bar, in the node mounted before it, outside the hidden Design surface", async () => {
        modelCurrentBridge();
        readRouteBindings.mockResolvedValue(bindingView());
        await settled(context, HOME, BASIS_READY, {
          serverData: START_DATA,
          // Rendered before the start's snapshot: the click is refused.
          servedContent: { ticket: 6, instance: INSTANCE },
        });
        await waitFor(() => expect(readRouteBindings).toHaveBeenCalled());
        await flush();

        // Mounted, and empty, before anything is said.
        const bar = statusBar();
        expect(bar).not.toBeNull();
        expect(bar!.getAttribute("role")).toBe("status");
        expect(bar!.getAttribute("aria-live")).toBe("polite");
        expect(bar!.textContent).toBe("");

        // D2: the instance is confirmed, so the click selects it in Design
        // (its basis is what is refused, said in the Inspector); Code is
        // reached through the selection's "Open in Code".
        boundaryClick(1);
        await flush();
        expect(screen.queryByRole("textbox", { name: "Code editor" })).toBeNull();
        expect(bar!.textContent).toBe("");
        await openInCode();

        expect(statusBar()).toBe(bar);
        expect(bar!.getAttribute("data-astro-design-status-bar")).toBe(
          "unconfirmed",
        );
        expect(bar!.textContent).toContain(
          "This section can't be edited in Design right now.",
        );
        expect(bar!.textContent).toContain(ASTRO_BASIS_UNCONFIRMED_MESSAGE);
        expect(bar!.textContent).toContain("hero");
        expect(outsideHiddenSurfaces(bar!)).toBe(true);
        // The Design copy is still kept, under the surface Code hides.
        expect(inspectorPanel().closest("[inert]")).not.toBeNull();
        expect(basisPosts()).toHaveLength(0);
      });

      it("a not-applied answer that arrives in Code is said in the bar as an update", async () => {
        readRouteBindings.mockResolvedValue(bindingView());
        const token = await selectHero();
        await openInCode();
        const bar = statusBar()!;
        expect(bar.textContent).toBe("");

        fromPreview({
          type: "morph:storefront-preview-section-presentation-ack",
          operationId: token.operationId,
          token,
          status: "not-applied",
          reason: "section-missing",
        });
        await flush();

        expect(statusBar()).toBe(bar);
        expect(bar.getAttribute("data-astro-design-status-bar")).toBe(
          "unconfirmed",
        );
        expect(bar.textContent).toContain(ASTRO_BASIS_UNCONFIRMED_MESSAGE);
        expect(outsideHiddenSurfaces(bar)).toBe(true);
      });

      it("Checking… after a reload is said in the bar while Code is shown", async () => {
        let answerView: (value: unknown) => void = () => {};
        readRouteBindings.mockResolvedValue(bindingView());
        await selectHero();
        await openInCode();
        readRouteBindings.mockImplementation(
          () =>
            new Promise((resolve) => {
              answerView = resolve;
            }),
        );
        const bar = statusBar()!;

        await reloadWith({ ticket: 7, instance: INSTANCE });
        await waitFor(() =>
          expect(bar.getAttribute("data-astro-design-status-bar")).toBe(
            "checking",
          ),
        );
        expect(bar.textContent).toContain(
          "Checking whether this section can be edited in Design…",
        );
        expect(bar.textContent).toContain(ASTRO_SELECTION_RECHECKING_MESSAGE);
        expect(outsideHiddenSurfaces(bar)).toBe(true);

        await act(async () => {
          answerView(bindingView());
        });
        await waitFor(() => expect(basisPosts()).toHaveLength(2));
        expect(statusBar()).toBe(bar);
        expect(bar.textContent).toBe("");
      });

      // Codex review P3: a click in Code is a locate only, so it no longer
      // selects the section again (it used to, with a second basis token).
      // Like any other click it clears the old hint, and selects nothing.
      it("a click in Code is a locate only: it clears the old hint from the bar and selects nothing", async () => {
        await heroWithHint();
        await openInCode();
        const bar = statusBar()!;
        expect(bar.textContent).toContain(ASTRO_BASIS_UNCONFIRMED_MESSAGE);

        // A confirmed click on the section, in Code: located, not selected.
        // Past the revision leaving Design took.
        boundaryClick(3);
        await flush();

        expect(basisPosts()).toHaveLength(1);
        expect(statusBar()).toBe(bar);
        expect(bar.getAttribute("data-astro-design-status-bar")).toBe("none");
        expect(bar.textContent).toBe("");
      });

      it("a page change clears the old hint from the bar", async () => {
        await heroWithHint();
        await openInCode();
        const bar = statusBar()!;
        expect(bar.textContent).toContain(ASTRO_BASIS_UNCONFIRMED_MESSAGE);

        act(() =>
          showEditorPage({
            template: "page",
            templateId: TEMPLATE_ID,
            routePath: ROUTE_PATH,
          }),
        );
        await flush();

        expect(statusBar()).toBe(bar);
        expect(bar.textContent).toBe("");
        expect(sectionStatus()).toBeNull();
      });

      it("back in Design the bar is quiet, and the Inspector and section row say it", async () => {
        await heroWithHint();
        await openInCode();
        const bar = statusBar()!;
        expect(bar.textContent).toContain(ASTRO_BASIS_UNCONFIRMED_MESSAGE);

        fireEvent.click(
          within(document.querySelector("header")!).getByRole("button", {
            name: "Design",
          }),
        );
        await waitFor(() => expect(bar.textContent).toBe(""));

        expect(unconfirmedHint()).toBe(true);
        expect(inspectorPanel().closest("[inert]")).toBeNull();
      });
    });
  });
});
