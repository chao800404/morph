import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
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
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { formatEditorCode, formatEditorCodeNow } from "./editor-code-formatter";
import {
  EditorCodeWorkspace,
  type EditorCodeWorkspaceHandle,
} from "./editor-code-workspace";

const mockState = vi.hoisted(() => ({
  focus: vi.fn(),
  formatter: null as null | ((content: string) => string | Promise<string>),
  formatNow: null as null | ((content: string) => string | Promise<string>),
}));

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
  formatEditorCode: vi.fn(async (content: string) =>
    mockState.formatter ? await mockState.formatter(content) : content,
  ),
  formatEditorCodeNow: vi.fn(async (content: string) => ({
    content: mockState.formatNow
      ? await mockState.formatNow(content)
      : mockState.formatter
        ? await mockState.formatter(content)
        : content,
    note: null,
  })),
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
    const pathRef = useRef(path);
    const prevPathRef = useRef(path);
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;

    useEffect(() => {
      if (prevPathRef.current === path) return;
      prevPathRef.current = path;
      pathRef.current = path;
      valueRef.current = defaultValue ?? "";
      setValue(defaultValue ?? "");
    });

    useEffect(() => {
      const model = {
        uri: {
          path: pathRef.current.replace(/^file:\/\//, ""),
          toString: () => pathRef.current,
        },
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
          focus: mockState.focus,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedStore(files: StorefrontThemeFileDTO[], sourceGeneration = 1) {
  const store = useThemeWorkspaceStore.getState();
  store.hydrateFromQuery(SCOPE.storefrontId, SCOPE.themeId, files);
  store.setActiveWorkspace(SCOPE.storefrontId, SCOPE.themeId);
  store.acceptRemoteGeneration(sourceGeneration, SCOPE);
}

function saveStatusText() {
  return screen
    .getAllByRole("status")
    .find((el) => el.tagName === "SPAN")
    ?.textContent;
}

function openMoreActionsMenu() {
  const trigger = screen.getByRole("button", { name: "More actions" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  return trigger;
}

function renderWorkspace(options?: {
  files?: StorefrontThemeFileDTO[];
  onSaveFile?: (
    path: string,
    content: string,
    opts?: { confirmed?: boolean; codeEdit?: boolean },
  ) => Promise<(StorefrontThemeFileDTO & { sourceGeneration?: number }) | null>;
  externalConflictFiles?: Record<
    string,
    { remoteVersion: number; remoteContent: string }
  >;
  workspaceRef?: ReturnType<typeof createRef<EditorCodeWorkspaceHandle | null>>;
  queryClient?: QueryClient;
}) {
  const files = options?.files ?? [FILE_A];
  const queryClient =
    options?.queryClient ??
    new QueryClient({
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
  seedStore(files, 1);
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <EditorCodeWorkspace
          ref={options?.workspaceRef}
          storefrontId={SCOPE.storefrontId}
          themeId={SCOPE.themeId}
          files={files}
          tree={buildFileTree(files)}
          onSaveFile={options?.onSaveFile}
          externalConflictFiles={options?.externalConflictFiles}
        />
      </QueryClientProvider>,
    ),
  };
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
  mockState.focus.mockClear();
  mockState.formatter = null;
  mockState.formatNow = null;
  vi.mocked(formatEditorCode).mockClear();
  vi.mocked(formatEditorCodeNow).mockClear();
  vi.mocked(listStorefrontThemeFiles).mockReset();
  vi.mocked(saveStorefrontThemeFile).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Code toolbar and save workflow unification", () => {
  it("shows one Save button and a More actions menu with Save All then Format file", async () => {
    renderWorkspace({ files: [FILE_A] });

    expect(screen.getByRole("button", { name: /^Save\s*Ctrl\+S$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Format file" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Persist all dirty files" }),
    ).toBeNull();

    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger.getAttribute("title")).toBe("More actions");

    // Keyboard open, check order, and Escape focus return.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });

    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      expect.stringMatching(/^Save All/),
      "Format file",
    ]);

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps Format file focus inside the editor after running from More actions", async () => {
    mockState.formatNow = (content) => `formatted:${content}`;
    renderWorkspace({ files: [FILE_A] });
    const editor = screen.getByRole("textbox", {
      name: "Code editor",
    }) as HTMLTextAreaElement;

    fireEvent.change(editor, { target: { value: "export const a = 2;" } });
    mockState.focus.mockClear();

    openMoreActionsMenu();
    const formatItem = await screen.findByRole("menuitem", {
      name: "Format file",
    });
    fireEvent.click(formatItem);

    await waitFor(() =>
      expect(editor.value).toBe("formatted:export const a = 2;"),
    );
    await waitFor(() => expect(mockState.focus).toHaveBeenCalled());
  });

  it("supports Cmd/Ctrl+Alt+S (including macOS Option+S code KeyS) for Save All", async () => {
    const onSaveFile = vi.fn(async (path: string, content: string) => ({
      ...(path === FILE_A.path ? FILE_A : FILE_B),
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace({ files: [FILE_A, FILE_B], onSaveFile });

    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "export const a = 2;" },
    });
    fireEvent.keyDown(window, {
      metaKey: true,
      altKey: true,
      key: "ß",
      code: "KeyS",
    });

    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(1));
    expect(onSaveFile).toHaveBeenCalledWith(FILE_A.path, "export const a = 2;", {
      confirmed: true,
      codeEdit: true,
    });
    expect(formatEditorCode).not.toHaveBeenCalled();
  });

  it("cancels pending 700ms autosave when Ctrl+S runs before debounce expires and writes once", async () => {
    vi.useFakeTimers();
    const onSaveFile = vi.fn(async (_path: string, content: string) => ({
      ...FILE_A,
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace({ files: [FILE_A], onSaveFile });

    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "export const a = 2;" },
    });

    await act(async () => {
      vi.advanceTimersByTime(400);
      fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(onSaveFile).toHaveBeenCalledWith(FILE_A.path, "export const a = 2;", {
      confirmed: true,
      codeEdit: true,
    });
    expect(listStorefrontThemeFiles).not.toHaveBeenCalled();
  });

  it("coalesces Ctrl+S pressed while autosave is in flight for the exact same write", async () => {
    vi.useFakeTimers();
    const pending = deferred<StorefrontThemeFileDTO & { sourceGeneration: number }>();
    const onSaveFile = vi.fn(() => pending.promise);
    renderWorkspace({ files: [FILE_A], onSaveFile });

    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "export const a = 2;" },
    });

    await act(async () => {
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });
    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(onSaveFile).toHaveBeenLastCalledWith(
      FILE_A.path,
      "export const a = 2;",
      { confirmed: false, codeEdit: true },
    );

    // Trigger Ctrl+S and Save All while the exact same autosave write is in flight.
    await act(async () => {
      fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
      fireEvent.keyDown(window, {
        ctrlKey: true,
        altKey: true,
        key: "s",
        code: "KeyS",
      });
      await Promise.resolve();
    });

    await act(async () => {
      pending.resolve({
        ...FILE_A,
        content: "export const a = 2;",
        version: 2,
        sourceGeneration: 2,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(saveStatusText()).toBe("Saved");
  });

  it("does not resend an already-confirmed clean file, but saves a B->A revert", async () => {
    let version = 1;
    let gen = 1;
    const onSaveFile = vi.fn(async (_path: string, content: string) => {
      version += 1;
      gen += 1;
      return { ...FILE_A, content, version, sourceGeneration: gen };
    });
    renderWorkspace({ files: [FILE_A], onSaveFile });

    // Clean file: Ctrl+S must not write.
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSaveFile).not.toHaveBeenCalled();

    // Edit A -> B and save.
    const editor = screen.getByRole("textbox", { name: "Code editor" });
    fireEvent.change(editor, { target: { value: "export const a = 2;" } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(1));

    // Rapid duplicate Ctrl+S after confirmation must not resend.
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSaveFile).toHaveBeenCalledTimes(1);

    // Revert B -> A must save.
    fireEvent.change(editor, { target: { value: FILE_A.content } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(2));
    expect(onSaveFile).toHaveBeenLastCalledWith(FILE_A.path, FILE_A.content, {
      confirmed: true,
      codeEdit: true,
    });
  });

  it("keeps newer edits typed during async formatting and during an in-flight write", async () => {
    vi.useFakeTimers();
    const formatGate = deferred<string>();
    mockState.formatter = () => formatGate.promise;
    const firstWrite = deferred<StorefrontThemeFileDTO & { sourceGeneration: number }>();
    const onSaveFile = vi
      .fn()
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(async (_path: string, content: string) => ({
        ...FILE_A,
        content,
        version: 3,
        sourceGeneration: 3,
      }));
    renderWorkspace({ files: [FILE_A], onSaveFile });

    const editor = screen.getByRole("textbox", {
      name: "Code editor",
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "v1" } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });

    // Edit while formatter is still running.
    fireEvent.change(editor, { target: { value: "v2" } });
    await act(async () => {
      formatGate.resolve("STALE_FORMATTED_V1");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(editor.value).toBe("v2");
    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(onSaveFile).toHaveBeenLastCalledWith(FILE_A.path, "v2", {
      confirmed: true,
      codeEdit: true,
    });

    // Edit again while the first write is still in flight.
    fireEvent.change(editor, { target: { value: "v3" } });
    await act(async () => {
      firstWrite.resolve({
        ...FILE_A,
        content: "v2",
        version: 2,
        sourceGeneration: 2,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(editor.value).toBe("v3");
    expect(saveStatusText()).toBe("Unsaved");

    // Follow-up autosave saves v3.
    await act(async () => {
      vi.advanceTimersByTime(750);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSaveFile).toHaveBeenCalledTimes(2);
    expect(onSaveFile).toHaveBeenLastCalledWith(FILE_A.path, "v3", {
      confirmed: false,
      codeEdit: true,
    });
  });

  it("Save All continues independent files on partial failure and reports skipped/failed honestly", async () => {
    const toastError = vi.spyOn(toast, "error");
    const toastSuccess = vi.spyOn(toast, "success");
    const fileC: StorefrontThemeFileDTO = {
      ...FILE_B,
      id: "file-c",
      path: "src/components/Gamma.tsx",
      content: "export const c = 1;",
    };
    const onSaveFile = vi.fn(async (path: string, content: string) => {
      if (path === FILE_A.path) {
        throw new Error("boom on Alpha");
      }
      return {
        ...(path === FILE_B.path ? FILE_B : fileC),
        content,
        version: 2,
        sourceGeneration: 2,
      };
    });
    renderWorkspace({
      files: [FILE_A, FILE_B, fileC],
      onSaveFile,
      externalConflictFiles: {
        [fileC.path]: { remoteVersion: 9, remoteContent: "remote gamma" },
      },
    });

    const editor = screen.getByRole("textbox", { name: "Code editor" });
    fireEvent.change(editor, { target: { value: "dirty alpha" } });
    fireEvent.click(screen.getByText("Beta.tsx"));
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).value).toBe(FILE_B.content),
    );
    fireEvent.change(editor, { target: { value: "dirty beta" } });
    fireEvent.click(screen.getByText("Gamma.tsx"));
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).value).toBe(fileC.content),
    );
    fireEvent.change(editor, { target: { value: "dirty gamma" } });

    openMoreActionsMenu();
    const saveAllItem = await screen.findByRole("menuitem", {
      name: /Save All/,
    });
    fireEvent.click(saveAllItem);

    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(2));
    expect(onSaveFile).toHaveBeenNthCalledWith(1, FILE_A.path, "dirty alpha", {
      confirmed: true,
      codeEdit: true,
    });
    expect(onSaveFile).toHaveBeenNthCalledWith(2, FILE_B.path, "dirty beta", {
      confirmed: true,
      codeEdit: true,
    });
    expect(formatEditorCode).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        expect.stringMatching(/1 saved.*1 failed.*1 skipped/),
      ),
    );
    expect(useThemeWorkspaceStore.getState().files[FILE_A.path]?.dirty).toBe(
      true,
    );
  });

  it("does not misreport Save All success when a file returns null (conflict/paused)", async () => {
    const toastWarning = vi.spyOn(toast, "warning");
    const toastSuccess = vi.spyOn(toast, "success");
    const onSaveFile = vi.fn(async () => null);
    renderWorkspace({ files: [FILE_A], onSaveFile });

    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "dirty alpha" },
    });
    openMoreActionsMenu();
    const saveAllItem = await screen.findByRole("menuitem", {
      name: /Save All/,
    });
    fireEvent.click(saveAllItem);

    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(1));
    expect(toastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(toastWarning).toHaveBeenCalled());
  });

  it("keeps flushPendingChanges unconfirmed and skips full tree reload on normal text save", async () => {
    const workspaceRef = createRef<EditorCodeWorkspaceHandle | null>();
    const onSaveFile = vi.fn(async (_path: string, content: string) => ({
      ...FILE_A,
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace({ files: [FILE_A], onSaveFile, workspaceRef });

    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "export const a = 2;" },
    });
    await waitFor(() => expect(workspaceRef.current).not.toBeNull());
    await expect(workspaceRef.current!.flushPendingChanges()).resolves.toBe(
      true,
    );
    expect(onSaveFile).toHaveBeenCalledWith(FILE_A.path, "export const a = 2;", {
      confirmed: false,
      codeEdit: true,
    });
    expect(formatEditorCode).not.toHaveBeenCalled();
    expect(listStorefrontThemeFiles).not.toHaveBeenCalled();
  });

  it("exposes Save, Save All, and Format through the Command Palette with shared rules", async () => {
    mockState.formatNow = (content) => `pal-fmt:${content}`;
    const onSaveFile = vi.fn(async (_path: string, content: string) => ({
      ...FILE_A,
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace({ files: [FILE_A], onSaveFile });

    const editor = screen.getByRole("textbox", {
      name: "Code editor",
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "export const a = 2;" } });

    // Format via Command Palette.
    fireEvent.click(screen.getByRole("button", { name: "Command Palette" }));
    fireEvent.click(await screen.findByText("File: Format"));
    await waitFor(() =>
      expect(editor.value).toBe("pal-fmt:export const a = 2;"),
    );
    expect(onSaveFile).not.toHaveBeenCalled();

    // Save All via Command Palette sends confirmed: true without auto-formatting.
    vi.mocked(formatEditorCode).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Command Palette" }));
    fireEvent.click(await screen.findByText("File: Save All"));
    await waitFor(() => expect(onSaveFile).toHaveBeenCalledTimes(1));
    expect(onSaveFile).toHaveBeenCalledWith(
      FILE_A.path,
      "pal-fmt:export const a = 2;",
      { confirmed: true, codeEdit: true },
    );
    expect(formatEditorCode).not.toHaveBeenCalled();
  });

  it("stops autosave on an unconfirmed write and still lets explicit Save check the server", async () => {
    vi.useFakeTimers();
    const onSaveFile = vi.fn(async (_path: string, content: string) => ({
      ...FILE_A,
      content,
      version: 2,
      sourceGeneration: 2,
    }));
    renderWorkspace({ files: [FILE_A], onSaveFile });

    const editor = screen.getByRole("textbox", { name: "Code editor" });
    fireEvent.change(editor, { target: { value: "export const a = 9;" } });
    // Simulate an unanswered previous write sitting in the workspace store.
    useThemeWorkspaceStore
      .getState()
      .markUnconfirmed(FILE_A.path, "export const a = 9;", SCOPE);

    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });
    expect(onSaveFile).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(window, { ctrlKey: true, key: "s", code: "KeyS" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(onSaveFile).toHaveBeenCalledWith(FILE_A.path, "export const a = 9;", {
      confirmed: true,
      codeEdit: true,
    });
  });
});
