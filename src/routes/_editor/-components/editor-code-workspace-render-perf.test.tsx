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
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { EditorCodeWorkspace } from "./editor-code-workspace";

const perfState = vi.hoisted(() => ({
  draggableCalls: new Map<string, number>(),
  droppableCalls: new Map<string, number>(),
  optionsRefs: [] as Array<Record<string, unknown> | undefined>,
  emitCursor: null as
    | null
    | ((pos: { lineNumber: number; column: number }) => void),
  disposeCursor: vi.fn(),
}));

vi.mock("@dnd-kit/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/react")>();
  return {
    ...actual,
    useDraggable: (args: Parameters<typeof actual.useDraggable>[0]) => {
      const id = String(args.id);
      perfState.draggableCalls.set(
        id,
        (perfState.draggableCalls.get(id) ?? 0) + 1,
      );
      return actual.useDraggable(args);
    },
    useDroppable: (args: Parameters<typeof actual.useDroppable>[0]) => {
      const id = String(args.id);
      perfState.droppableCalls.set(
        id,
        (perfState.droppableCalls.get(id) ?? 0) + 1,
      );
      return actual.useDroppable(args);
    },
  };
});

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
  formatEditorCodeNow: vi.fn(async (content: string) => ({
    content,
    note: null,
  })),
}));

vi.mock("@monaco-editor/react", () => ({
  default: ({
    path,
    defaultValue,
    options,
    onChange,
    onMount,
    beforeMount,
  }: {
    path: string;
    defaultValue?: string;
    options?: Record<string, unknown>;
    onChange?: (value?: string) => void;
    beforeMount?: (monaco: unknown) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
  }) => {
    perfState.optionsRefs.push(options);
    const [value, setValue] = useState(defaultValue ?? "");
    const valueRef = useRef(value);
    valueRef.current = value;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;

    useEffect(() => {
      const model = {
        uri: {
          path: path.replace(/^file:\/\//, ""),
          toString: () => path,
        },
        getValue: () => valueRef.current,
        setValue: (next: string) => {
          valueRef.current = next;
          setValue(next);
          onChangeRef.current?.(next);
        },
        onDidChangeContent: () => ({ dispose: vi.fn() }),
        getFullModelRange: () => ({}),
        pushEditOperations: () => null,
      };
      const monaco = {
        Uri: { parse: (v: string) => ({ toString: () => v }) },
        editor: {
          getModel: () => model,
          getModels: () => [model],
          getModelMarkers: () => [],
          onDidChangeMarkers: () => ({ dispose: vi.fn() }),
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
          onDidChangeCursorPosition: (
            listener: (e: {
              position: { lineNumber: number; column: number };
            }) => void,
          ) => {
            perfState.emitCursor = (pos) => listener({ position: pos });
            return { dispose: perfState.disposeCursor };
          },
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

const SCOPE = { storefrontId: "store-1", themeId: "theme-1" };

const FILE_A: StorefrontThemeFileDTO = {
  id: "file-a",
  storefrontId: "store-1",
  themeId: "theme-1",
  path: "src/components/Alpha.tsx",
  content: "export const a = 1;",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const FILE_B: StorefrontThemeFileDTO = {
  id: "file-b",
  storefrontId: "store-1",
  themeId: "theme-1",
  path: "src/components/Beta.tsx",
  content: "export const b = 1;",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const PUBLISHED: StorefrontThemeRevisionDTO = {
  id: "rev-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  revisionNumber: 1,
  message: null,
  source: "publish",
  snapshot: [
    {
      path: FILE_A.path,
      mimeType: FILE_A.mimeType,
      isEntry: false,
      content: FILE_A.content,
    },
    {
      path: FILE_B.path,
      mimeType: FILE_B.mimeType,
      isEntry: false,
      content: FILE_B.content,
    },
  ],
  createdBy: null,
  createdAt: "2026-01-01T00:00:00Z",
};

function renderWorkspace(
  onSaveFile?: (
    path: string,
    content: string,
  ) => Promise<(StorefrontThemeFileDTO & { sourceGeneration?: number }) | null>,
) {
  const files = [FILE_A, FILE_B];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(
    storefrontThemeFileQueries.tree(SCOPE.storefrontId, SCOPE.themeId).queryKey,
    {
      files,
      binaryFiles: [],
      textBlobFiles: [],
      tree: buildFileTree(files),
      sourceGeneration: 1,
      latestPublishedRevision: PUBLISHED,
    },
  );
  const store = useThemeWorkspaceStore.getState();
  store.hydrateFromQuery(SCOPE.storefrontId, SCOPE.themeId, files);
  store.setActiveWorkspace(SCOPE.storefrontId, SCOPE.themeId);
  store.acceptRemoteGeneration(1, SCOPE);

  return render(
    <QueryClientProvider client={queryClient}>
      <EditorCodeWorkspace
        storefrontId={SCOPE.storefrontId}
        themeId={SCOPE.themeId}
        files={files}
        tree={buildFileTree(files)}
        onSaveFile={onSaveFile}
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
  perfState.draggableCalls.clear();
  perfState.droppableCalls.clear();
  perfState.optionsRefs.length = 0;
  perfState.emitCursor = null;
  perfState.disposeCursor.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EditorCodeWorkspace Phase 3 render isolation", () => {
  it("updates Ln/Col on cursor moves without re-rendering file tree rows or changing Monaco options", async () => {
    renderWorkspace();
    await waitFor(() => expect(perfState.emitCursor).not.toBeNull());
    expect(screen.getByText("Ln 1, Col 1")).toBeTruthy();

    perfState.draggableCalls.clear();
    perfState.droppableCalls.clear();
    const optionsBefore = perfState.optionsRefs.length;

    act(() => {
      perfState.emitCursor?.({ lineNumber: 12, column: 7 });
      perfState.emitCursor?.({ lineNumber: 18, column: 3 });
    });

    await waitFor(() => expect(screen.getByText("Ln 18, Col 3")).toBeTruthy());
    expect(perfState.draggableCalls.size).toBe(0);
    expect(perfState.droppableCalls.size).toBe(0);
    expect(perfState.optionsRefs.length).toBe(optionsBefore);
  });

  it("keeps Monaco options stable and avoids re-rendering sibling FileRow on dirty/save transitions", async () => {
    const onSaveFile = vi.fn(async (_path: string, content: string) => ({
      ...FILE_A,
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace(onSaveFile);
    await waitFor(() => expect(perfState.optionsRefs.length).toBeGreaterThan(0));

    const firstOptionsRef = perfState.optionsRefs.at(-1);
    perfState.draggableCalls.clear();
    perfState.droppableCalls.clear();

    const editor = screen.getByRole("textbox", { name: "Code editor" });
    fireEvent.change(editor, { target: { value: "export const a = 2;" } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(1));

    // Sibling file row B and untouched folder rows must NOT re-render on A's edit/save.
    expect(perfState.draggableCalls.get(`path:${FILE_B.path}`) ?? 0).toBe(0);
    // Every options object passed to MonacoEditor must keep identical reference.
    for (const ref of perfState.optionsRefs) {
      expect(ref).toBe(firstOptionsRef);
    }
  });

  it("uses unique Command Palette keys so File: Format and Format Document emit no duplicate-key warning", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    renderWorkspace();

    fireEvent.click(screen.getByRole("button", { name: "Command Palette" }));
    expect(await screen.findByText("File: Format")).toBeTruthy();
    expect(screen.getByText("Format Document")).toBeTruthy();

    const duplicateKeyErrors = errorSpy.mock.calls.filter((args) =>
      args.some((arg) =>
        String(arg).includes("Encountered two children with the same key"),
      ),
    );
    expect(duplicateKeyErrors).toHaveLength(0);
  });
});
