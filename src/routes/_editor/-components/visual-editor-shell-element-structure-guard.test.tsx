import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveThemeRouteSections,
  themeRouteStructureLock,
} from "@/lib/storefront/compiler/theme-route-sections";
import {
  DESIGN_ELEMENT_SECTIONS_MESSAGE,
  DESIGN_ELEMENT_UNSAVED_MESSAGE,
} from "@/lib/storefront/compiler/design-element-operation";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import {
  postEditorToPreviewMessage,
  type PreviewEditableNode,
} from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import { livePreviewPlatformFiles } from "@/lib/test-utils/live-preview-render";
import {
  answerFramePings,
  frameEnvelope,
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
import { VisualEditorShell } from "./visual-editor-shell";

/**
 * Design's ordinary element edits and the route's section structure
 * (handoff/2026-10-31/guard-d-reorder-removal.md D3 and R3;
 * server-structure-guard-proposal.md, user decisions E).
 *
 * The open route renders two sections inside a plain wrapper `<div>` and two
 * ordinary elements after it; the locked route reads its one section through
 * its loader. The layers-panel Delete and the canvas sibling reorder run
 * through the shell's real handlers; only server functions and the preview
 * transport are mocked, so these tests show what the shell sends, not what
 * the database accepts (storefront-theme-files-design-element.test.ts covers
 * the server on real SQL). Sections are read with the real analysis,
 * `deriveThemeRouteSections`, never with component names.
 *
 * 830b51c reproduced the two refusals below as saves that removed or swapped
 * the sections. An edit that deletes or moves a section call site, or an
 * element containing one, is refused before anything is sent; an edit of
 * ordinary elements only is still saved, on a locked route too.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());
const saveThemeFile = vi.hoisted(() => vi.fn());
let lastSectionsPanelProps: ComponentProps<
  typeof import("./editor-sections-panel").EditorSectionsPanel
> | null = null;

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
    saveStorefrontThemeFile: saveThemeFile,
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
// The real panel; its props are recorded so a test can reach the shell's own
// delete handler with a node, as the panel's confirmed Delete does.
vi.mock("./editor-sections-panel", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./editor-sections-panel")>();
  const RealPanel = actual.EditorSectionsPanel;
  return {
    ...actual,
    EditorSectionsPanel: (props: ComponentProps<typeof RealPanel>) => {
      lastSectionsPanelProps = props;
      return <RealPanel {...props} />;
    },
  };
});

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
type Fixture = Readonly<{
  routePath: string;
  routeFile: string;
  templateId: string;
  source: string;
  at: Readonly<Record<string, string>>;
}>;

// Line numbers matter: the tests name elements by `line:column` of their
// opening tag, as the preview does for unmarked elements.
const OPEN: Fixture = {
  routePath: "/guard",
  routeFile: "src/routes/guard.tsx",
  templateId: "template-guard",
  source: `import { createFileRoute } from "@tanstack/react-router";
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
`,
  at: {
    wrapper: "13:7",
    hero: "14:9",
    banner: "15:9",
    note: "17:7",
    fine: "18:7",
  },
};

/** A route whose section comes from its loader: its structure is locked. */
const LOCKED: Fixture = {
  routePath: "/guard-locked",
  routeFile: "src/routes/guard-locked.tsx",
  templateId: "template-guard-locked",
  source: `import { createFileRoute } from "@tanstack/react-router";
import GuardHero from "../components/sections/GuardHero";
import { getGuardPage } from "../server/guard";

export const Route = createFileRoute("/guard-locked")({
  loader: () => getGuardPage(),
  component: GuardLockedRoute,
});

function GuardLockedRoute() {
  const page = Route.useLoaderData();
  return (
    <main>
      <GuardHero {...page.hero} />
      <p className="note">Plain note</p>
      <small className="fine">Fine print</small>
    </main>
  );
}
`,
  at: { hero: "14:7", note: "15:7", fine: "16:7" },
};
const LOCKED_DATA = `import { createServerFn } from "@tanstack/react-start";
import { morph } from "../morph/content";

export const getGuardPage = createServerFn().handler(() =>
  morph.pages.get("/guard-locked"),
);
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
  file(
    "src/routes/index.tsx",
    'import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <main /> });\n',
  ),
  file("src/components/sections/GuardHero.tsx", sectionComponent("GuardHero")),
  file(
    "src/components/sections/GuardBanner.tsx",
    sectionComponent("GuardBanner"),
  ),
  file("src/server/guard.ts", LOCKED_DATA),
  file(OPEN.routeFile, OPEN.source),
  file(LOCKED.routeFile, LOCKED.source),
];
const TREE = {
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
  sourceGeneration: 3,
  latestPublishedRevision: null,
};

const pageTemplate = (fixture: Fixture) => ({
  id: fixture.templateId,
  type: "page",
  name: fixture.routePath,
  routePath: fixture.routePath,
  document: { version: 1, sections: [] },
  draftRevisionId: null,
  publishedRevisionId: null,
  draftGeneration: 1,
  version: 1,
});
const context = {
  previewChannel: { editorOrigin: EDITOR_ORIGIN, sessionId: PREVIEW_SESSION },
  storefront: {
    id: "storefront-1",
    name: "Store",
    domain: null,
    status: "active",
  },
  theme: { id: "theme-1", name: "Theme", sourceGeneration: 3 },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      document: { version: 1, sections: [] },
      draftGeneration: 1,
      version: 1,
    },
    pageTemplate(OPEN),
    pageTemplate(LOCKED),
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
const tick = (ms = 20) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** The route's sections, as the real analysis reads them from `source`. */
function sectionIds(fixture: Fixture, source: string) {
  const files = FILES.map((entry) =>
    entry.path === fixture.routeFile ? { ...entry, content: source } : entry,
  );
  return deriveThemeRouteSections(files, fixture.routeFile).sections.map(
    (section) => section.slotId,
  );
}

/** Renders the fixture's page and brings the frame up on it. */
async function settled(fixture: Fixture) {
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
    TREE as never,
  );
  render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={
          {
            template: "page",
            templateId: fixture.templateId,
            routePath: fixture.routePath,
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={vi.fn()}
        navigatingRoutePath={fixture.routePath}
      />
    </QueryClientProvider>,
  );
  await frameUp(fixture);
  await waitFor(() =>
    expect(lastSectionsPanelProps?.onDeleteEditableNode).toBeTypeOf("function"),
  );
}

/** The frame on screen comes up on the fixture's page, as a live one does. */
async function frameUp(fixture: Fixture) {
  await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
  fromPreview({
    type: "morph:storefront-preview-ready",
    servedInstance: {
      kind: "known",
      instance: { session: SESSION, serial: 1 },
    },
  });
  await tick(0);
  const request = log
    .filter((message) => message.type === "morph:storefront-preview-set-route")
    .at(-1);
  fromPreview({
    type: "morph:storefront-preview-route-applied",
    routeRequestId: request?.routeRequestId,
    routePath: fixture.routePath,
  });
  fromPreview({
    type: "morph:storefront-preview-structure",
    nodes: [],
    routePath: fixture.routePath,
  });
}

const sentSaves = () =>
  saveThemeFile.mock.calls.map(
    ([request]) =>
      (
        request as {
          data: {
            path: string;
            content: string;
            operation?: string;
            designElement?: unknown;
          };
        }
      ).data,
  );
const localContent = (fixture: Fixture) =>
  useThemeWorkspaceStore
    .getState()
    .getWorkspaceFiles("storefront-1", "theme-1")[fixture.routeFile]
    ?.localContent ?? fixture.source;

/**
 * A layers-panel row for a route-file element under the route's own root, as
 * the Live preview reports it (guard-d-reorder-removal.md D3): its section is
 * the route source itself.
 */
const routeElement = (fixture: Fixture, key: string): PreviewEditableNode => ({
  id: `route:${key}`,
  parentId: null,
  sectionId: fixture.routeFile,
  label: key,
  kind: "custom",
  tagName: "div",
  target: {
    sectionId: fixture.routeFile,
    sourceLocation: `${fixture.routeFile}:${fixture.at[key]}`,
    isSection: false,
  },
});

/** The panel's confirmed Delete; resolves with the shell's own answer. */
async function deleteFromPanel(fixture: Fixture, key: string) {
  let result: unknown;
  await act(async () => {
    result = await lastSectionsPanelProps!.onDeleteEditableNode!(
      routeElement(fixture, key),
    );
  });
  return result as { success: boolean; message?: string };
}

function siblingReorderFromFrame(
  fixture: Fixture,
  dragged: string,
  target: string,
) {
  fromPreview({
    type: "morph:storefront-preview-commit-sibling-reorder",
    sectionId: fixture.routeFile,
    sourceFilePath: fixture.routeFile,
    draggedNodeId: fixture.at[dragged],
    targetNodeId: fixture.at[target],
  });
}

const warned = (message: string) =>
  vi.mocked(toast.warning).mock.calls.some((call) => call[0] === message);

/** The move the frame proposed, shown in editor chrome (W1 change 1). */
const proposalBar = () =>
  document.querySelector("[data-frame-reorder-proposal]");
async function pressProposal(name: "Apply" | "Cancel") {
  await waitFor(() => expect(proposalBar()).not.toBeNull());
  const button = Array.from(
    proposalBar()!.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === name);
  expect(button, `no ${name} button`).toBeDefined();
  await act(async () => {
    button!.click();
  });
}

beforeEach(() => {
  log = [];
  lastSectionsPanelProps = null;
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(3, {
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
  saveThemeFile.mockReset();
  saveThemeFile.mockImplementation(
    async (request: { data: { path: string; content: string } }) => ({
      success: true,
      message: "saved",
      data: {
        ...file(request.data.path, request.data.content, 2),
        sourceGeneration: 4,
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
    async () => ({ success: true, message: "ok", data: TREE }) as never,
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

describe("Design element operations and the route's section structure", () => {
  it("precondition: the open route has two sections and no lock; the loader route has one and is locked", () => {
    expect(sectionIds(OPEN, OPEN.source)).toEqual(["hero", "banner"]);
    expect(themeRouteStructureLock(FILES, OPEN.routeFile)).toBeNull();
    expect(sectionIds(LOCKED, LOCKED.source)).toHaveLength(1);
    expect(themeRouteStructureLock(FILES, LOCKED.routeFile)).toMatch(
      /route loader/,
    );
  });

  // Reproduced by 830b51c: this delete reached the save and removed both.
  it("deleting a wrapper that contains sections is refused: nothing is sent, the route and its sections are unchanged", async () => {
    await settled(OPEN);
    const result = await deleteFromPanel(OPEN, "wrapper");

    expect(result).toEqual({
      success: false,
      message: DESIGN_ELEMENT_SECTIONS_MESSAGE,
    });
    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
    expect(sectionIds(OPEN, localContent(OPEN))).toEqual(["hero", "banner"]);
  });

  // Reproduced by 830b51c: this message reached the save and swapped them.
  it("a sibling reorder message naming two section call sites is refused: nothing is sent, the order is unchanged", async () => {
    // Not a message the bridge produces for this page (a section root reorders
    // through the section list, guard-d-reorder-removal.md R1); the shell no
    // longer takes the iframe's file path and keys as an ordinary reorder (R3).
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "hero", "banner");
    await waitFor(() =>
      expect(warned(DESIGN_ELEMENT_SECTIONS_MESSAGE)).toBe(true),
    );

    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
    expect(sectionIds(OPEN, localContent(OPEN))).toEqual(["hero", "banner"]);
  });

  it("reordering the wrapper that contains sections with an ordinary sibling is refused", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "wrapper", "note");
    await waitFor(() =>
      expect(warned(DESIGN_ELEMENT_SECTIONS_MESSAGE)).toBe(true),
    );

    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
  });

  for (const fixture of [OPEN, LOCKED]) {
    const label =
      fixture === LOCKED ? "on the locked loader route" : "on the open route";

    it(`deleting an ordinary element is saved as a Design element edit, sections unchanged, ${label}`, async () => {
      await settled(fixture);
      const sectionsBefore = sectionIds(fixture, fixture.source);
      const result = await deleteFromPanel(fixture, "note");

      expect(result).toEqual({ success: true });
      expect(sentSaves()).toHaveLength(1);
      const [saved] = sentSaves();
      expect(saved?.path).toBe(fixture.routeFile);
      expect(saved?.operation).toBe("design-element");
      expect(saved?.designElement).toEqual({
        kind: "remove-element",
        targetKey: fixture.at.note,
      });
      expect(saved!.content).not.toContain("Plain note");
      expect(sectionIds(fixture, saved!.content)).toEqual(sectionsBefore);
    });

    it(`reordering two ordinary siblings is saved as a Design element edit once applied, sections unchanged, ${label}`, async () => {
      await settled(fixture);
      const sectionsBefore = sectionIds(fixture, fixture.source);
      siblingReorderFromFrame(fixture, "note", "fine");
      await pressProposal("Apply");
      await waitFor(() => expect(sentSaves()).toHaveLength(1));

      const [saved] = sentSaves();
      expect(saved?.operation).toBe("design-element");
      expect(saved?.designElement).toEqual({
        kind: "swap-siblings",
        firstKey: fixture.at.note,
        secondKey: fixture.at.fine,
      });
      expect(saved!.content.indexOf("Fine print")).toBeLessThan(
        saved!.content.indexOf("Plain note"),
      );
      expect(sectionIds(fixture, saved!.content)).toEqual(sectionsBefore);
    });
  }

  it("deleting the loader-bound section call site of the locked route is refused", async () => {
    await settled(LOCKED);
    const result = await deleteFromPanel(LOCKED, "hero");

    expect(result.success).toBe(false);
    expect(result.message).toBe(DESIGN_ELEMENT_SECTIONS_MESSAGE);
    expect(sentSaves()).toEqual([]);
    expect(localContent(LOCKED)).toBe(LOCKED.source);
  });
});

describe("when a Design element edit does not land", () => {
  const scope = { storefrontId: "storefront-1", themeId: "theme-1" };
  const refusal = {
    success: false,
    error: "DESIGN_ELEMENT_TOUCHES_SECTIONS",
    message: DESIGN_ELEMENT_SECTIONS_MESSAGE,
  };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }
  const workspaceFile = (fixture: Fixture) =>
    useThemeWorkspaceStore
      .getState()
      .getWorkspaceFiles(scope.storefrontId, scope.themeId)[fixture.routeFile];

  it("a refusal that comes back after the author edited the file again keeps the newer edit", async () => {
    const answer = deferred<unknown>();
    saveThemeFile.mockImplementation(() => answer.promise);
    await settled(OPEN);
    let result: { success: boolean; message?: string } | undefined;
    const deleting = act(async () => {
      result = (await lastSectionsPanelProps!.onDeleteEditableNode!(
        routeElement(OPEN, "note"),
      )) as typeof result;
    });
    await waitFor(() => expect(sentSaves()).toHaveLength(1));
    // While the refusal is on its way, the author types into the same file.
    const newer = `${sentSaves()[0]!.content}// typed while the save was out\n`;
    act(() =>
      useThemeWorkspaceStore
        .getState()
        .updateLocalContent(OPEN.routeFile, newer, scope),
    );
    answer.resolve(refusal);
    await deleting;

    expect(result).toEqual({
      success: false,
      message: DESIGN_ELEMENT_SECTIONS_MESSAGE,
    });
    expect(localContent(OPEN)).toBe(newer);
  });

  it("a refusal of the latest edit takes it back, leaving the file clean", async () => {
    saveThemeFile.mockImplementation(async () => refusal);
    await settled(OPEN);
    const result = await deleteFromPanel(OPEN, "note");

    expect(result.success).toBe(false);
    expect(localContent(OPEN)).toBe(OPEN.source);
    expect(workspaceFile(OPEN)?.saveState).toBe("clean");
  });

  it("a reorder whose save got no answer keeps the reorder and marks it unconfirmed", async () => {
    saveThemeFile.mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    });
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await pressProposal("Apply");
    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalled());

    expect(sentSaves()).toHaveLength(1);
    const sent = sentSaves()[0]!.content;
    // The outcome is unknown: it may have landed. Nothing is taken back.
    expect(localContent(OPEN)).toBe(sent);
    expect(workspaceFile(OPEN)?.unconfirmedContent).toBe(sent);
  });

  it("is not computed on a file with unsaved changes: refused before sending, the changes kept", async () => {
    await settled(OPEN);
    const draft = OPEN.source.replace("Fine print", "Fine print, edited");
    act(() =>
      useThemeWorkspaceStore
        .getState()
        .updateLocalContent(OPEN.routeFile, draft, scope),
    );
    const result = await deleteFromPanel(OPEN, "note");

    expect(result).toEqual({
      success: false,
      message: DESIGN_ELEMENT_UNSAVED_MESSAGE,
    });
    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(draft);
  });
});

/**
 * W1 change 1 (handoff/2026-12-01/w1-spec-frame-writes.md): a reorder dropped
 * in the preview that rewrites Theme source is a proposal. The frame's message
 * alone writes nothing; only Apply in editor chrome commits, and exactly the
 * move shown.
 */
describe("a source-writing sibling reorder from the preview frame", () => {
  const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

  it("writes nothing by itself: it is shown as a proposal in editor chrome", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    await tick(400);

    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
    expect(proposalBar()?.textContent).toContain("Apply");
  });

  it("Apply writes exactly the move that was shown, once", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await pressProposal("Apply");
    await waitFor(() => expect(sentSaves()).toHaveLength(1));
    await tick(200);

    expect(sentSaves()).toHaveLength(1);
    expect(sentSaves()[0]?.designElement).toEqual({
      kind: "swap-siblings",
      firstKey: OPEN.at.note,
      secondKey: OPEN.at.fine,
    });
    expect(proposalBar()).toBeNull();
  });

  // The bridge swaps the frame's elements on each drop, so the same two
  // dropped twice show the source order again, which no single swap is
  // (codex-review-w1-diff.md P2 1). Nothing is left to apply, and the frame
  // is replaced so it shows the stored order whatever it held.
  it("a second drop withdraws the move and puts the frame back: nothing to apply, nothing written", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    const frameBefore = document.querySelector("iframe");
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).toBeNull());
    await tick(300);

    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
    expect(
      vi
        .mocked(toast.info)
        .mock.calls.some((call) => String(call[0]).includes("One move at a time")),
    ).toBe(true);
  });

  it("after a withdrawn pair, a new single drop is proposed and Apply writes exactly it", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).toBeNull());
    // The frame put back on the source order is a new one.
    await frameUp(OPEN);
    await tick(50);
    siblingReorderFromFrame(OPEN, "fine", "note");
    await pressProposal("Apply");
    await waitFor(() => expect(sentSaves()).toHaveLength(1));

    expect(sentSaves()[0]?.designElement).toEqual({
      kind: "swap-siblings",
      firstKey: OPEN.at.fine,
      secondKey: OPEN.at.note,
    });
  });

  it("Cancel writes nothing, removes the proposal and puts the frame back on the source order", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    const frameBefore = document.querySelector("iframe");
    await pressProposal("Cancel");
    await tick(300);

    expect(proposalBar()).toBeNull();
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(sentSaves()).toEqual([]);
    expect(localContent(OPEN)).toBe(OPEN.source);
  });

  it("is cancelled by any change to the file it would rewrite", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    const frameBefore = document.querySelector("iframe");
    const edited = `${OPEN.source}// typed in Code\n`;
    act(() =>
      useThemeWorkspaceStore
        .getState()
        .updateLocalContent(OPEN.routeFile, edited, scope),
    );
    await waitFor(() => expect(proposalBar()).toBeNull());
    await tick(300);

    expect(sentSaves().filter((save) => save.designElement)).toEqual([]);
    // The frame is put back as on Cancel.
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
  });

  it("an Enter pressed elsewhere does not apply it", async () => {
    await settled(OPEN);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await tick(300);

    expect(sentSaves()).toEqual([]);
    expect(proposalBar()).not.toBeNull();
  });
});

/**
 * codex-review-w1-diff-r2.md: the frame shows every drop at once, refused or
 * not. A refused drop puts the frame back on the source order as a withdrawn
 * proposal does, and no frame is replaced under an open inline edit: its
 * text would be lost. The frame is put back once the edit is over.
 */
describe("putting the frame back after a drop", () => {
  const inlineEditing = (editing: boolean) =>
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing,
    });

  it("a refused sibling drop puts the frame back on the source order", async () => {
    await settled(OPEN);
    const frameBefore = document.querySelector("iframe");
    siblingReorderFromFrame(OPEN, "hero", "banner");
    await waitFor(() =>
      expect(warned(DESIGN_ELEMENT_SECTIONS_MESSAGE)).toBe(true),
    );
    await tick(50);

    expect(proposalBar()).toBeNull();
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(sentSaves()).toEqual([]);
  });

  it("a second drop while text is open on the canvas withdraws the move and says so, but replaces the frame only once the edit is over", async () => {
    await settled(OPEN);
    inlineEditing(true);
    siblingReorderFromFrame(OPEN, "note", "fine");
    await waitFor(() => expect(proposalBar()).not.toBeNull());
    const frameBefore = document.querySelector("iframe");
    siblingReorderFromFrame(OPEN, "fine", "note");
    await waitFor(() => expect(proposalBar()).toBeNull());
    await tick(50);

    expect(
      vi
        .mocked(toast.info)
        .mock.calls.some((call) =>
          String(call[0]).includes("One move at a time"),
        ),
    ).toBe(true);
    // The open edit's frame stays.
    expect(document.querySelector("iframe")).toBe(frameBefore);

    inlineEditing(false);
    await tick(50);
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(sentSaves()).toEqual([]);
  });

  it("a refused drop while text is open on the canvas keeps the frame until the edit is over", async () => {
    await settled(OPEN);
    inlineEditing(true);
    const frameBefore = document.querySelector("iframe");
    siblingReorderFromFrame(OPEN, "hero", "banner");
    await waitFor(() =>
      expect(warned(DESIGN_ELEMENT_SECTIONS_MESSAGE)).toBe(true),
    );
    await tick(50);
    expect(document.querySelector("iframe")).toBe(frameBefore);

    inlineEditing(false);
    await tick(50);
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
  });
});

/** codex-review-w1-diff-r3.md: the remaining refusal, and drops while a reset is held. */
describe("drops the frame cannot be shown back yet, and section library source", () => {
  const inlineEditing = (editing: boolean) =>
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing,
    });
  const said = (text: string) =>
    [
      ...vi.mocked(toast.info).mock.calls,
      ...vi.mocked(toast.warning).mock.calls,
    ].some((call) => String(call[0]).includes(text));

  it("a drop in section library source is refused and puts the frame back", async () => {
    await settled(OPEN);
    const frameBefore = document.querySelector("iframe");
    fromPreview({
      type: "morph:storefront-preview-commit-sibling-reorder",
      sectionId: "hero",
      sourceFilePath: "src/components/sections/GuardHero.tsx",
      draggedNodeId: "8:5",
      targetNodeId: "9:7",
    });
    await waitFor(() => expect(said("is section library source")).toBe(true));
    await tick(50);

    expect(proposalBar()).toBeNull();
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(sentSaves()).toEqual([]);
  });

  it("while a reset waits for an open inline edit, a valid drop is refused, said, and the reset still happens after the edit", async () => {
    await settled(OPEN);
    inlineEditing(true);
    const frameBefore = document.querySelector("iframe");
    // Refused: the frame is to be put back, once the edit is over.
    siblingReorderFromFrame(OPEN, "hero", "banner");
    await waitFor(() =>
      expect(warned(DESIGN_ELEMENT_SECTIONS_MESSAGE)).toBe(true),
    );
    // A valid move now: no proposal while the canvas shows the earlier drop.
    siblingReorderFromFrame(OPEN, "note", "fine");
    await tick(50);
    expect(proposalBar()).toBeNull();
    expect(said("Finish editing the text first")).toBe(true);
    expect(document.querySelector("iframe")).toBe(frameBefore);

    inlineEditing(false);
    await tick(50);
    expect(document.querySelector("iframe")).not.toBe(frameBefore);
    expect(proposalBar()).toBeNull();
    expect(sentSaves()).toEqual([]);
  });
});
