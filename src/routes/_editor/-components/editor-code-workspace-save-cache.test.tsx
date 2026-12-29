import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StorefrontThemeFileDTO,
  StorefrontThemeRevisionDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import { buildFileTree } from "@/lib/storefront/theme-file-tree";
import {
  listStorefrontThemeFiles,
  saveStorefrontThemeFile,
} from "@/server/storefront/storefront-theme-files.serverFn";
import { writeThemePublicTextFile } from "../-queries/theme-binary-files";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { EditorCodeWorkspace } from "./editor-code-workspace";

vi.mock("../-queries/theme-binary-files", () => ({
  writeThemeBinaryFile: vi.fn(),
  writeThemePublicTextFile: vi.fn(),
}));

vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/server/storefront/storefront-theme-files.serverFn")
    >()),
    listStorefrontThemeFiles: vi.fn(),
    saveStorefrontThemeFile: vi.fn(),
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

vi.mock("@monaco-editor/react", () => ({
  default: ({
    path,
    defaultValue,
    onChange,
    onMount,
    beforeMount,
  }: {
    path: string;
    defaultValue?: string;
    onChange?: (value?: string) => void;
    beforeMount?: (monaco: unknown) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
  }) => {
    const [value, setValue] = useState(defaultValue ?? "");
    const valueRef = useRef(value);
    valueRef.current = value;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;

    useEffect(() => {
      const model = {
        uri: { path: path.replace(/^file:\/\//, ""), toString: () => path },
        getValue: () => valueRef.current,
        setValue: (next: string) => {
          valueRef.current = next;
          setValue(next);
          onChangeRef.current?.(next);
        },
        onDidChangeContent: () => ({ dispose: () => {} }),
        getFullModelRange: () => ({}),
        pushEditOperations: () => null,
      };
      const monaco = {
        Uri: { parse: (v: string) => ({ toString: () => v }) },
        editor: {
          getModel: () => model,
          getModels: () => [model],
          deltaDecorations: vi.fn((_old: string[], next: unknown[]) =>
            next.map((_d, i) => String(i)),
          ),
        },
      };
      beforeMount?.(monaco);
      onMount?.(
        {
          getModel: () => model,
          getAction: () => undefined,
          onDidChangeModel: () => ({ dispose: vi.fn() }),
          deltaDecorations: monaco.editor.deltaDecorations,
          revealPositionInCenter: vi.fn(),
          setPosition: vi.fn(),
          focus: vi.fn(),
        },
        monaco,
      );
    }, []);

    return (
      <textarea
        aria-label="Code editor"
        value={value}
        onChange={(e) => {
          valueRef.current = e.currentTarget.value;
          setValue(e.currentTarget.value);
          onChange?.(e.currentTarget.value);
        }}
      />
    );
  },
}));

const HERO_PATH = "src/components/Hero.tsx";
const heroFile: StorefrontThemeFileDTO = {
  id: "file-hero",
  storefrontId: "store-1",
  themeId: "theme-1",
  path: HERO_PATH,
  content: "export const a = 1;",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const published: StorefrontThemeRevisionDTO = {
  id: "rev-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  revisionNumber: 1,
  message: null,
  source: "publish",
  snapshot: [{ path: HERO_PATH, mimeType: "text/typescript", isEntry: false, content: heroFile.content }],
  createdBy: null,
  createdAt: "2026-01-01T00:00:00Z",
};

function renderWorkspace(
  queryClient: QueryClient,
  files: StorefrontThemeFileDTO[],
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <EditorCodeWorkspace
        storefrontId="store-1"
        themeId="theme-1"
        files={files}
        tree={buildFileTree(files)}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  vi.mocked(listStorefrontThemeFiles).mockReset();
  vi.mocked(saveStorefrontThemeFile).mockReset();
  vi.mocked(writeThemePublicTextFile).mockReset();
  vi.mocked(listStorefrontThemeFiles).mockResolvedValue({
    success: true,
    message: "ok",
    data: {
      files: [heroFile],
      binaryFiles: [],
      textBlobFiles: [],
      tree: buildFileTree([heroFile]),
      sourceGeneration: 2,
      latestPublishedRevision: published,
    },
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EditorCodeWorkspace single-file save cache behavior", () => {
  it("patches cached files, tree size, and sourceGeneration without refetching listStorefrontThemeFiles for an existing non-public text file", async () => {
    const updatedContent = "export const a = 123456789;";
    vi.mocked(saveStorefrontThemeFile).mockResolvedValue({
      success: true,
      message: "Theme file saved",
      data: {
        ...heroFile,
        content: updatedContent,
        version: 2,
        sourceGeneration: 2,
      },
    } as never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const treeKey = storefrontThemeFileQueries.tree("store-1", "theme-1").queryKey;
    queryClient.setQueryData(treeKey, {
      files: [heroFile],
      binaryFiles: [],
      textBlobFiles: [],
      tree: buildFileTree([heroFile]),
      sourceGeneration: 1,
      latestPublishedRevision: published,
    });
    // Mount an active observer for the tree query just like VisualEditorShell does.
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {});
    const observerPromise = queryClient.fetchQuery({
      ...storefrontThemeFileQueries.tree("store-1", "theme-1"),
      staleTime: Infinity,
    });
    await observerPromise;
    vi.mocked(listStorefrontThemeFiles).mockClear();

    useThemeWorkspaceStore.getState().hydrateFromQuery(
      "store-1",
      "theme-1",
      [heroFile],
      1,
    );

    renderWorkspace(queryClient, [heroFile]);
    const editor = await screen.findByLabelText("Code editor");
    fireEvent.change(editor, { target: { value: updatedContent } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    await waitFor(() =>
      expect(saveStorefrontThemeFile).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(
        (queryClient.getQueryData(treeKey) as { sourceGeneration: number })
          .sourceGeneration,
      ).toBe(2),
    );
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    const cached = queryClient.getQueryData(treeKey) as {
      files: StorefrontThemeFileDTO[];
      tree: ReturnType<typeof buildFileTree>;
      sourceGeneration: number;
      latestPublishedRevision: typeof published;
    };
    expect(cached.files[0]!.content).toBe(updatedContent);
    expect(cached.files[0]!.version).toBe(2);
    expect(
      cached.tree[0]!.children![0]!.children![0]!.size,
    ).toBe(updatedContent.length);
    expect(cached.latestPublishedRevision).toBe(published);
    expect(listStorefrontThemeFiles).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("still invalidates and refetches listStorefrontThemeFiles when saving a file not in cached files (new file)", async () => {
    const newPath = "src/components/NewCard.tsx";
    const newFile: StorefrontThemeFileDTO = {
      ...heroFile,
      id: "file-new",
      path: newPath,
      content: "export const Card = () => null;",
      version: 1,
    };
    vi.mocked(saveStorefrontThemeFile).mockResolvedValue({
      success: true,
      message: "Theme file saved",
      data: {
        ...newFile,
        content: "export const Card = () => <div />;",
        version: 2,
        sourceGeneration: 2,
      },
    } as never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const treeKey = storefrontThemeFileQueries.tree("store-1", "theme-1").queryKey;
    queryClient.setQueryData(treeKey, {
      files: [heroFile],
      binaryFiles: [],
      textBlobFiles: [],
      tree: buildFileTree([heroFile]),
      sourceGeneration: 1,
      latestPublishedRevision: published,
    });
    useThemeWorkspaceStore.getState().hydrateFromQuery(
      "store-1",
      "theme-1",
      [heroFile, newFile],
      1,
    );

    // Watch invalidations on the tree query directly (active or inactive).
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderWorkspace(queryClient, [newFile]);
    const editor = await screen.findByLabelText("Code editor");
    fireEvent.change(editor, { target: { value: "export const Card = () => <div />;" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    await waitFor(() =>
      expect(saveStorefrontThemeFile).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ path: newPath }),
        }),
      ),
    );
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: storefrontThemeFileQueries.all(),
      }),
    );
  });

  it("still invalidates all theme file queries when saving a public text file", async () => {
    const publicPath = "public/robots.txt";
    const publicFile: StorefrontThemeFileDTO = {
      ...heroFile,
      id: "file-pub",
      path: publicPath,
      content: "User-agent: *",
      mimeType: "text/plain",
      version: 1,
    };
    vi.mocked(writeThemePublicTextFile).mockResolvedValue({
      success: true,
      message: "ok",
      data: {
        ...publicFile,
        content: "User-agent: *\nDisallow:",
        version: 2,
        sourceGeneration: 2,
      },
    } as never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const treeKey = storefrontThemeFileQueries.tree("store-1", "theme-1").queryKey;
    queryClient.setQueryData(treeKey, {
      files: [heroFile],
      binaryFiles: [
        {
          id: "file-pub",
          storefrontId: "store-1",
          themeId: "theme-1",
          path: publicPath,
          encoding: "binary",
          blobDigest: "d1",
          sizeBytes: 13,
          mimeType: "text/plain",
          isEntry: false,
          version: 1,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      textBlobFiles: [],
      tree: buildFileTree([heroFile]),
      sourceGeneration: 1,
      latestPublishedRevision: published,
    });
    useThemeWorkspaceStore.getState().hydrateFromQuery(
      "store-1",
      "theme-1",
      [heroFile, publicFile],
      1,
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderWorkspace(queryClient, [publicFile]);
    const editor = await screen.findByLabelText("Code editor");
    fireEvent.change(editor, { target: { value: "User-agent: *\nDisallow:" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    await waitFor(() =>
      expect(writeThemePublicTextFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: publicPath }),
      ),
    );
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: storefrontThemeFileQueries.all(),
      }),
    );
  });

  it("still invalidates all theme file queries in shell mode when saving a newly created file that onSaveFile appended to tree cache", async () => {
    const newPath = "src/components/ShellNew.tsx";
    const newFile: StorefrontThemeFileDTO = {
      ...heroFile,
      id: "file-shell-new",
      path: newPath,
      content: "export const ShellNew = () => null;",
      version: 1,
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const treeKey = storefrontThemeFileQueries.tree("store-1", "theme-1").queryKey;
    queryClient.setQueryData(treeKey, {
      files: [heroFile],
      binaryFiles: [],
      textBlobFiles: [],
      tree: buildFileTree([heroFile]),
      sourceGeneration: 1,
      latestPublishedRevision: published,
    });
    useThemeWorkspaceStore.getState().hydrateFromQuery(
      "store-1",
      "theme-1",
      [heroFile, newFile],
      1,
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onSaveFile = vi.fn(async (path: string, content: string) => {
      const saved = { ...newFile, path, content, version: 2, sourceGeneration: 2 };
      // Mirror visual-editor-shell.tsx appending the new file before returning.
      queryClient.setQueryData(treeKey, (old) =>
        old
          ? {
              ...old,
              files: [...old.files, saved],
              sourceGeneration: 2,
            }
          : old,
      );
      return saved;
    });

    render(
      <QueryClientProvider client={queryClient}>
        <EditorCodeWorkspace
          storefrontId="store-1"
          themeId="theme-1"
          files={[newFile]}
          tree={buildFileTree([newFile])}
          onSaveFile={onSaveFile}
        />
      </QueryClientProvider>,
    );
    const editor = await screen.findByLabelText("Code editor");
    fireEvent.change(editor, { target: { value: "export const ShellNew = () => <div />;" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    await waitFor(() =>
      expect(onSaveFile).toHaveBeenCalledWith(
        newPath,
        "export const ShellNew = () => <div />;",
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: storefrontThemeFileQueries.all(),
      }),
    );
  });
});
