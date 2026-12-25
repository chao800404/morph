import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { forwardRef } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { saveStorefrontThemeFile } from "@/server/storefront/storefront-theme-files.serverFn";
import { readThemeRouteBindings } from "@/server/storefront/storefront-themes.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import type { EditorCodeWorkspaceHandle } from "./editor-code-workspace";
import { VisualEditorShell } from "./visual-editor-shell";

vi.mock("@/server/storefront/storefront-themes.serverFn", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readThemeRouteBindings: vi.fn(),
}));

vi.mock("@/server/storefront/storefront-theme-files.serverFn", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveStorefrontThemeFile: vi.fn(),
}));

vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    applyThemePreviewFiles: vi.fn(async () => ({
      success: true,
      message: "ok",
      data: { previewId: "p1", changed: [], unchanged: [], skipped: [] },
    })),
    touchThemePreviewServer: vi.fn(async () => ({
      success: false,
      message: "not used",
    })),
    probeThemePreviewAddress: vi.fn(async () => ({
      success: true,
      message: "ok",
      data: { state: "unknown" },
    })),
  }),
);

vi.mock("@/lib/storefront/editor/preview-protocol", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  postEditorToPreviewMessage: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const ABOUT = "src/pages/about.astro";
const ORIGINAL = `---\nconst title = "About";\n---\n<h1>{title}</h1>\n`;
const EDITED = `---\nconst title = "About";\n---\n<h1>{title}</h1>\n\n`;
const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

vi.mock("./editor-code-workspace", () => ({
  EditorCodeWorkspace: forwardRef<
    EditorCodeWorkspaceHandle,
    {
      onSaveFile?: (
        path: string,
        content: string,
        options?: { codeEdit?: boolean },
      ) => Promise<unknown>;
    }
  >(function MockEditorCodeWorkspace(props, _ref) {
    return (
      <button
        type="button"
        onClick={() => void props.onSaveFile?.(ABOUT, EDITED, { codeEdit: true })}
      >
        Save about.astro
      </button>
    );
  }),
}));

const context = {
  previewChannel: {
    editorOrigin: "http://localhost:3000",
    sessionId: "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e",
  },
  storefront: { id: "storefront-1", name: "Store", domain: null, status: "active" },
  theme: { id: "theme-1", name: "Theme", framework: "astro", sourceGeneration: 1 },
  templates: [
    {
      id: "template-1",
      type: "page",
      name: "About",
      document: { version: 1, sections: [] },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

beforeEach(() => {
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(1, scope);
  useEditorWriteGateStore.setState({ gates: {} });
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.mocked(readThemeRouteBindings).mockReset();
  vi.mocked(readThemeRouteBindings).mockResolvedValue({
    success: true,
    message: "Route bindings read",
    data: {
      routePath: "/about",
      routeFile: ABOUT,
      sourceGeneration: 1,
      routeSourceDigest: "abc",
      boundaryRule: 1,
      status: { kind: "confirmed" },
      instances: [],
    },
  } as never);
  vi.mocked(saveStorefrontThemeFile).mockReset();
  vi.mocked(saveStorefrontThemeFile).mockResolvedValue({
    success: true,
    message: "Theme file saved",
    data: {
      id: "file-about",
      storefrontId: "storefront-1",
      themeId: "theme-1",
      path: ABOUT,
      content: EDITED,
      mimeType: "text/plain",
      isEntry: false,
      version: 2,
      sourceGeneration: 2,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderAstroShell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: false,
      message: "offline",
    } as never,
  );
  client.setQueryData(storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey, {
    files: [
      {
        id: "file-about",
        storefrontId: "storefront-1",
        themeId: "theme-1",
        path: ABOUT,
        content: ORIGINAL,
        mimeType: "text/plain",
        isEntry: false,
        version: 1,
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
    ],
    tree: [
      {
        name: "src",
        path: "src",
        isDirectory: true,
        children: [
          {
            name: "pages",
            path: "src/pages",
            isDirectory: true,
            children: [{ name: "about.astro", path: ABOUT, isDirectory: false }],
          },
        ],
      },
    ],
    sourceGeneration: 1,
    latestPublishedRevision: null,
  } as never);
  render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={
          {
            template: "page",
            templateId: "template-1",
            routePath: "/about",
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("Astro route bindings query while in Code mode", () => {
  it("does not re-read route bindings during Code-mode saves, and reads the latest generation on returning to Design", async () => {
    renderAstroShell();
    await waitFor(() => expect(readThemeRouteBindings).toHaveBeenCalledTimes(1));

    act(() => {
      screen.getByRole("button", { name: "Code" }).click();
    });
    const saveButton = await screen.findByRole("button", { name: "Save about.astro" });
    vi.mocked(readThemeRouteBindings).mockClear();

    act(() => {
      saveButton.click();
    });
    await waitFor(() => expect(saveStorefrontThemeFile).toHaveBeenCalledTimes(1));
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(readThemeRouteBindings).not.toHaveBeenCalled();

    act(() => {
      screen.getByRole("button", { name: "Design" }).click();
    });
    await waitFor(() =>
      expect(readThemeRouteBindings).toHaveBeenCalledWith({
        data: {
          storefrontId: "storefront-1",
          themeId: "theme-1",
          routePath: "/about",
          expectedSourceGeneration: 2,
        },
      }),
    );
  }, 30_000);
});
