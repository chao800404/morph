import {
  clearLocalCodeDraft,
  loadLocalCodeDrafts,
  reconcileLocalCodeDrafts,
  saveLocalCodeDraft,
} from "@/lib/storefront/editor/editor-local-draft-storage";
import { EditorStartPages } from "./editor-start-pages";
import {
  planDropMoves,
  planThemeFileMove,
} from "@/lib/storefront/ast/theme-file-move";
import {
  folderMoveDestination,
  isPinnedThemeFolder,
  movePendingFolderPaths,
  PINNED_THEME_FOLDERS,
  pendingFolderStorageKey,
  readPendingFolders,
  removePendingFolderPaths,
  withPendingFolders,
  writePendingFolders,
} from "@/lib/storefront/editor/pending-theme-folders";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  themeFileWritePrecondition,
  unconfirmedPaths,
  useThemeWorkspaceStore,
} from "@/lib/storefront/store/theme-workspace-store";
import { cn } from "@/lib/utils";
import type {
  StorefrontThemeBinaryFileDTO,
  StorefrontThemeFileDTO,
  StorefrontThemeFileTreeNode,
  StorefrontThemeUtf8BlobFileDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  BinaryFileIcon,
  EditorCodeBinaryFile,
} from "./editor-code-binary-file";
import { writeThemeBinaryFile, writeThemePublicTextFile } from "../-queries/theme-binary-files";
import { isEditablePublicTextPath } from "@/lib/storefront/editor/public-text-file";
import { isThemePublicPath } from "@/lib/storefront/theme-public-files";
import { patchSavedThemeFileInTreeData } from "@/lib/storefront/theme-file-tree";
import {
  isEditorWritePaused,
  refusalOfThemeBinaryWrite,
} from "@/lib/storefront/editor/editor-write-gate";
import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import {
  scanPublicUrlReferences,
  type PublicUrlScan,
} from "@/lib/storefront/editor/public-url-references";
import { PublicUrlReview } from "@/components/theme-public/public-url-review";
import {
  PublicUrlMoveDialog,
  type PublicUrlMoveReviewState,
} from "@/components/theme-public/public-url-move-dialog";
import type { PublicUrlRewriteRequest } from "@/lib/storefront/editor/public-url-move-batch";
import { reviewPublicUrlMove } from "@/lib/storefront/editor/public-url-move-review";
import {
  THEME_PUBLIC_ACCEPT,
  THEME_SOURCE_ASSET_ACCEPT,
  isThemeSourceAssetPath,
  themePublicUrlPath,
} from "@/lib/storefront/theme-public-files";
import {
  checkPublicFileWrite,
  suggestPublicAssetPath,
} from "@/lib/storefront/editor/public-file-operations";
import {
  applyStarterThemeWorkspace,
  applyThemeManifestMigrationServerFn,
  rollbackStorefrontThemeRevision,
  deleteStorefrontThemeFile,
  previewStarterThemeWorkspace,
  saveStorefrontThemeFile,
  saveStorefrontThemeFilesBatch,
} from "@/server/storefront/storefront-theme-files.serverFn";
// Types only: the editor component and Monaco itself come from the bundled
// runtime, loaded on demand (editor-code-monaco-loader.ts).
import type { Monaco, OnMount } from "@monaco-editor/react";
import { useEditorCodeMonaco } from "./editor-code-monaco-loader";
import { EditorCodeMonacoStatus } from "./editor-code-monaco-status";
import { PointerActivationConstraints } from "@dnd-kit/dom";
import {
  DragDropProvider,
  PointerSensor,
  useDraggable,
  useDroppable,
} from "@dnd-kit/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlignLeft,
  ArrowUpCircle,
  AlertCircle,
  Braces,
  ChevronDown,
  ChevronRight,
  Code2,
  Command as CommandIcon,
  Copy,
  Files,
  FilePlus2,
  FolderPlus,
  FolderSync,
  ListChecks,
  PanelBottomOpen,
  Search as SearchIcon,
  SaveAll,
  Trash2,
  DownloadCloud,
  FileCode2,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  MoreHorizontal,
  Paintbrush,
  History,
  Images as ImagesIcon,
  Package,
  Upload,
  PackagePlus,
  Save,
  X,
} from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import {
  configureThemeJson,
  configureThemeTypeScript,
  collectThemeImportProtectionEditorDiagnostics,
  collectThemeRouteDiagnostics,
  disposeThemeWorkspaceModels,
  ensureThemeWorkspaceModels,
  getThemeModelUri,
  readThemeModelPath,
  GENERATED_ROUTE_TREE_PATH,
  renderGeneratedRouteTreeSource,
  createJsxTagDecorations,
  registerTailwindCompletionProvider,
  registerTanStackRouteCompletionProvider,
} from "./editor-code-language-support";
import {
  extractThemeDependencyNames,
  preloadGeneratedThemePackageDeclarations,
} from "./editor-code-package-types";
import { collectThemeContentFieldsDiagnostics } from "@/lib/storefront/ast/theme-content-fields-diagnostics";
import { contentFieldsComponentPath } from "@/lib/storefront/ast/theme-content-fields-declaration";
import { isFormattablePath } from "./editor-code-format-config";
import { formatEditorCode, formatEditorCodeNow } from "./editor-code-formatter";
import { prepareDuplicateThemeFile } from "@/lib/storefront/editor/duplicate-theme-file";
import {
  prepareNewThemeFile,
  type NewThemeFile,
} from "@/lib/storefront/editor/new-theme-file";
import { prepareNewThemeFolder } from "@/lib/storefront/editor/new-theme-folder";
import { RESTORE_THEME_CONTENT_MODULE_COMMAND } from "@/lib/storefront/ast/theme-content-module";
import { THEME_CONTENT_MODULE_PATH } from "@/lib/storefront/theme-content-slots";
import { STARTER_THEME_CONTENT_MODULE_SOURCE } from "@/lib/storefront/starter-theme-v3-files";
import { prepareThemeFileRename } from "@/lib/storefront/editor/rename-theme-file";
import { planRollbackBufferReset } from "@/lib/storefront/editor/rollback-buffers";
import {
  createSentCodeWrites,
  draftAfterConfirmedWrite,
  draftAfterLostWriteSettled,
  syncBufferToServer,
} from "@/lib/storefront/editor/code-save-confirmation";
import {
  buildCodeSaveWriteKey,
  canCoalesceInFlightCodeWrite,
  getFormatFileDisabledReason,
  isAlreadyConfirmedCodeWrite,
  summarizeSaveAllResults,
} from "@/lib/storefront/editor/code-save-coordinator";
import { planThemeFileCopies } from "@/lib/storefront/editor/theme-file-copy";
import {
  EditorCodeCommandCenter,
  type EditorCodeCommand,
} from "./editor-code-command-center";
import { EditorSourceImport } from "./editor-source-import";
import { EditorLocalSyncDialog } from "./editor-local-sync-dialog";
import {
  replaceEditorCodeMatches,
  type EditorCodeSearchMatch,
  type EditorCodeSearchOptions,
} from "./editor-code-search";
import { EditorCodeAssetsPanel } from "./editor-code-assets-panel";
import type { SelectedAsset } from "@/components/asset/asset-tile";
import { CopyAssetToPublicForm } from "@/components/theme-public/copy-asset-to-public-form";
import { copyAssetToThemePublic } from "@/server/storefront/theme-public-asset-copy.serverFn";
import { EditorCodeHistoryPanel } from "./editor-code-history-panel";
import { EditorCodeSearchPanel } from "./editor-code-search-panel";
import {
  EditorCodeStatusPanel,
  type EditorCodeDiagnostic,
} from "./editor-code-status-panel";
import { EditorThemeDependenciesDialog } from "./editor-theme-dependencies";
import {
  EditorExternalAssetsDialog,
  EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX,
} from "./editor-external-assets-dialog";
import { usePanelResize } from "./use-panel-resize";

const DEFAULT_CODE_SIDEBAR_WIDTH = 280;
const MIN_CODE_SIDEBAR_WIDTH = 220;
const MAX_CODE_SIDEBAR_WIDTH = 520;
const CODE_SIDEBAR_WIDTH_VARIABLE = "--editor-code-sidebar-width";

const CODE_SIDEBAR_STYLE: React.CSSProperties = {
  width: `var(${CODE_SIDEBAR_WIDTH_VARIABLE}, ${DEFAULT_CODE_SIDEBAR_WIDTH}px)`,
};

type EditorCodeWorkspaceProps = {
  storefrontId: string;
  themeId: string;
  files: StorefrontThemeFileDTO[];
  tree: StorefrontThemeFileTreeNode[];
  /**
   * Binary files under `public/`, as metadata. Listed in the tree and shown
   * read-only; nothing here opens them as source or writes them.
   */
  binaryFiles?: readonly StorefrontThemeBinaryFileDTO[];
  /**
   * Large non-`public/` UTF-8 text data files stored in R2 (`encoding = 'utf8-blob'`).
   * Listed in the tree and loaded on demand read-only without blocking initial editor load.
   */
  textBlobFiles?: readonly StorefrontThemeUtf8BlobFileDTO[];
  initialActiveFilePath?: string;
  jumpLocation?: { filePath: string; line?: number; column?: number };
  externalConflictFiles?: Record<
    string,
    { remoteVersion: number; remoteContent: string }
  >;
  onResolveConflict?: (
    path: string,
    resolution: "reload" | "force_mine",
  ) => void;
  /** Recreates the preview after a file-tree or toolchain change. */
  onRestartPreview?: () => void;
  /** Opens the editor's Starter upgrade review (`EditorStarterUpgradeNotice`). */
  onReviewStarterUpgrade?: () => void;
  onThemeFilesMoved?: (
    moves: ReadonlyArray<{ from: string; to: string }>,
  ) => void;
  onDirtyFilesChange?: (dirtyPaths: string[]) => void;
  onSaveFile?: (
    path: string,
    content: string,
    options?: {
      /** The author asked for this save; see `saveThemeFileSequentially`. */
      confirmed?: boolean;
      /**
       * The author typed in this file in Code since its last save of their
       * own landed: the text is theirs. Code saving text it holds only
       * because another part of the editor wrote it is not.
       */
      codeEdit?: boolean;
    },
  ) => Promise<StorefrontThemeFileDTO | null>;
  /**
   * The author typed in a file. Called for their edits only, not for a
   * model the workspace rewrote itself, and without the content: whoever
   * listens needs to know someone is still editing, not what was typed.
   */
  onAuthorInput?: () => void;
  /** Applies transient Monaco buffers to the running React preview. */
  onPreviewFilesChange?: (
    files: Array<{ path: string; content: string }>,
    /** Files to send even though this tab has not changed them. */
    options?: { resend?: readonly string[] },
  ) => void;
  onBuildPreview?: () => void;
  externalDiagnostics?: unknown;
  dependencySourceRevisionId?: string;
  /**
   * The Theme's recorded framework (`StorefrontThemeEditorDTO`; NULL reads
   * as TanStack Start). TanStack Router's file routes — their Problems, the
   * generated route tree and `Link to=` completion — are Start's alone: an
   * Astro Theme has no `src/routes/__root.tsx` and never needs one.
   */
  framework?: string | null;
};

export type EditorCodeSaveAllOptions = {
  confirmed?: boolean;
  /**
   * Files not to save, by path, while what Code holds for them is still
   * exactly the given text: a Design structure edit the caller checks before
   * sending (see the shell's `saveSourceConflicts`). Once the author changes
   * such a file in Code, it no longer matches and is saved as theirs.
   */
  leave?: ReadonlyMap<string, string>;
};

export type EditorCodeWorkspaceHandle = {
  /** `confirmed`: the author asked for this save (see `onSaveFile`). */
  saveAll: (options?: EditorCodeSaveAllOptions) => Promise<boolean>;
  /** Flushes Monaco drafts before a consumer changes authoring mode. */
  flushPendingChanges: () => Promise<boolean>;
  /**
   * Whether any Monaco draft differs from its saved baseline, now. Read
   * directly rather than through the dirty-path summary, which reaches the
   * shell a render later than a save that just landed.
   */
  hasUnsavedDrafts: () => boolean;
};

type PublicUrlReviewState = {
  changes: ReadonlyArray<{ from: string; to: string | null }>;
  scan: PublicUrlScan;
};

type StarterThemeBootstrapPlan = {
  sourceGeneration: number;
  files: Array<{ path: string; operation: "create" | "update" }>;
  deletions: Array<{ path: string }>;
};

function getFileIcon(filename: string) {
  if (filename.endsWith(".tsx") || filename.endsWith(".ts")) {
    return <FileCode2 className="size-3.5 text-blue-500 shrink-0" />;
  }
  if (filename.endsWith(".css")) {
    return <Paintbrush className="size-3.5 text-cyan-500 shrink-0" />;
  }
  if (filename.endsWith(".json")) {
    return <FileJson className="size-3.5 text-amber-500 shrink-0" />;
  }
  return <FileText className="size-3.5 text-muted-foreground shrink-0" />;
}

function getLanguage(path: string): string {
  if (path.endsWith(".tsx") || path.endsWith(".ts")) return "typescript";
  if (path.endsWith(".jsx") || path.endsWith(".js")) return "javascript";
  if (path.endsWith(".css")) return "css";
  if (
    path.endsWith(".json") ||
    path.endsWith(".jsonc") ||
    path.endsWith(".webmanifest")
  )
    return "json";
  if (path.endsWith(".xml")) return "xml";
  if (path.endsWith(".html")) return "html";
  return "plaintext";
}

const EMPTY_BINARY_FILES: readonly StorefrontThemeBinaryFileDTO[] = [];
const EMPTY_TEXT_BLOB_FILES: readonly StorefrontThemeUtf8BlobFileDTO[] = [];
const MAX_EDITOR_TEXT_BLOB_PREVIEW_BYTES = 10 * 1024 * 1024;

const GENERATED_ROUTE_TREE_NODE: StorefrontThemeFileTreeNode = {
  name: "routeTree.gen.ts",
  path: GENERATED_ROUTE_TREE_PATH,
  isDirectory: false,
  mimeType: "text/typescript",
};

/**
 * Puts formatted text into the open file as one edit, so Undo takes it back
 * and the cursor stays on its line.
 */
function replaceEditorText(
  editor: Parameters<OnMount>[0] | null,
  text: string,
) {
  const model = editor?.getModel?.();
  if (!editor || !model) return;
  if (typeof editor.executeEdits !== "function") {
    model.setValue?.(text);
    return;
  }
  const position = editor.getPosition();
  editor.pushUndoStop();
  editor.executeEdits("format", [{ range: model.getFullModelRange(), text }]);
  editor.pushUndoStop();
  if (position) editor.setPosition(position);
}

function sortFileTreeNodes(
  nodes: readonly StorefrontThemeFileTreeNode[],
): StorefrontThemeFileTreeNode[] {
  return [...nodes].sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) {
      return left.isDirectory ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
}

/**
 * Adds the platform-generated route tree to Explorer as a read-only view.
 * `routeTree.gen.ts` is deliberately not part of the persisted file list; the
 * fixed Theme build toolchain owns that artifact. Showing the virtual file in
 * Explorer still gives route authors the same discoverability as VS Code.
 */
function withGeneratedRouteTree(
  tree: readonly StorefrontThemeFileTreeNode[],
  enabled: boolean,
): StorefrontThemeFileTreeNode[] {
  if (!enabled) return [...tree];

  const addToDirectory = (
    nodes: readonly StorefrontThemeFileTreeNode[],
    directoryPath: string,
  ): StorefrontThemeFileTreeNode[] => {
    const directory = nodes.find(
      (node) => node.isDirectory && node.path === directoryPath,
    );
    if (!directory) return [...nodes];
    return sortFileTreeNodes(
      nodes.map((node) =>
        node === directory
          ? {
              ...node,
              children: sortFileTreeNodes([
                ...(node.children ?? []).filter(
                  (child) => child.path !== GENERATED_ROUTE_TREE_PATH,
                ),
                GENERATED_ROUTE_TREE_NODE,
              ]),
            }
          : node,
      ),
    );
  };

  const withSrc = addToDirectory(tree, "src");
  if (withSrc.some((node) => node.path === "src" && node.isDirectory)) {
    return withSrc;
  }
  return sortFileTreeNodes([
    ...tree,
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: [GENERATED_ROUTE_TREE_NODE],
    },
  ]);
}

/**
 * A folder row: draggable like a file, and a drop target for both.
 *
 * Pointer-based rather than native drag and drop, matching the sections tree:
 * native drag events carry their own image and cannot be driven from a test,
 * and this list already lives beside one that works this way.
 *
 * Declared here, not inside the workspace: a component declared in a render
 * body is a new component on every render, so React remounts everything
 * under it — and a context menu open on a row closed itself whenever the
 * workspace re-rendered, as it does while a preview restarts.
 */
const ACCEPT_ALL_DROPS = () => true;

function FolderRow({
  node,
  disabled,
  children,
}: {
  node: StorefrontThemeFileTreeNode;
  disabled: boolean;
  children: React.ReactNode;
}) {
  const dragData = useMemo(() => ({ path: node.path }), [node.path]);
  const dropData = useMemo(() => ({ folder: node.path }), [node.path]);
  const { ref: dragRef, isDragging } = useDraggable({
    id: `path:${node.path}`,
    data: dragData,
    disabled,
  });
  const { ref: dropRef, isDropTarget } = useDroppable({
    id: `folder:${node.path}`,
    data: dropData,
    accept: ACCEPT_ALL_DROPS,
  });
  // Stable callback ref: an inline arrow detaches and re-attaches both
  // `@dnd-kit/react` refs on every render, triggering O(N^2) signal + DOM
  // attribute scans across the entire file tree during saves and typing.
  const mergedRef = useCallback(
    (element: HTMLDivElement | null) => {
      dragRef(element);
      dropRef(element);
    },
    [dragRef, dropRef],
  );

  return (
    <div
      ref={mergedRef}
      // The header alone is the drop zone. Wrapping the whole subtree would
      // make dropping on any descendant mean "into this folder" and would
      // highlight everything under it, which says nothing about where the
      // file is going.
      //
      // The attribute names the row for anything that needs to address it
      // precisely — a drop target is a position, and a label is not one.
      data-file-tree-folder={node.path}
      data-drop-target={isDropTarget ? "true" : undefined}
      className={cn(
        "rounded-sm",
        isDragging && "opacity-50",
        isDropTarget && "bg-primary/10 ring-1 ring-primary/40",
      )}
    >
      {children}
    </div>
  );
}

/** A file row, draggable onto a folder; declared here for the same reason. */
function FileRow({
  path,
  disabled,
  children,
}: {
  path: string;
  disabled: boolean;
  children: React.ReactNode;
}) {
  const dragData = useMemo(() => ({ path }), [path]);
  const { ref, isDragging } = useDraggable({
    id: `path:${path}`,
    data: dragData,
    disabled,
  });
  return (
    <div
      ref={ref}
      data-file-tree-file={path}
      className={cn(isDragging && "opacity-50")}
    >
      {children}
    </div>
  );
}

/**
 * A row that cannot be dragged: the generated route tree. Not a disabled
 * draggable — that marks the row `aria-disabled`, and it still opens when
 * clicked.
 */
function StaticFileRow({
  path,
  children,
}: {
  path: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return <div data-file-tree-file={path}>{children}</div>;
}

const MONACO_BASE_EDITOR_OPTIONS = {
  fontSize: 13,
  fontFamily: "var(--font-mono, Menlo, Monaco, Consolas, monospace)",
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  lineNumbers: "on",
  renderLineHighlight: "all",
  tabSize: 2,
  wordWrap: "on",
  automaticLayout: true,
  padding: { top: 12, bottom: 12 },
  autoClosingBrackets: "always",
  autoClosingQuotes: "always",
  autoSurround: "languageDefined",
  formatOnPaste: true,
  formatOnType: true,
  parameterHints: {
    enabled: true,
    cycle: true,
  },
  quickSuggestions: {
    other: true,
    comments: false,
    strings: true,
  },
  quickSuggestionsDelay: 80,
  acceptSuggestionOnEnter: "smart",
  acceptSuggestionOnCommitCharacter: true,
  suggestSelection: "first",
  snippetSuggestions: "inline",
  tabCompletion: "on",
  suggestOnTriggerCharacters: true,
  inlayHints: { enabled: "on" },
} as const;

type CursorPosition = { line: number; column: number };
type CursorPositionStore = {
  get: () => CursorPosition;
  set: (next: CursorPosition) => void;
  subscribe: (listener: () => void) => () => void;
};

function createCursorPositionStore(): CursorPositionStore {
  let current: CursorPosition = { line: 1, column: 1 };
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next) => {
      if (current.line === next.line && current.column === next.column) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Isolated footer readout so cursor/selection moves do not re-render
 * `EditorCodeWorkspaceContent`, the Explorer file tree, or Monaco options.
 */
function EditorCursorPositionStatus({
  store,
}: {
  store: CursorPositionStore;
}) {
  const position = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <span className="ml-auto px-1.5">
      Ln {position.line}, Col {position.column}
    </span>
  );
}

type ExplorerMenuFlags = Readonly<{
  createPending: boolean;
  movePending: boolean;
  binaryWritePending: boolean;
  deletePending: boolean;
  deleteFolderPending: boolean;
  copyPending: boolean;
  hasCopiedPaths: boolean;
}>;

type ExplorerRowActions = {
  selectExplorerPath: (path: string, event: React.MouseEvent<HTMLElement>) => void;
  toggleFolder: (path: string) => void;
  handleOpenFile: (path: string) => void;
  startCreatingIn: (path: string) => void;
  startCreatingFolder: (path: string) => void;
  startUpload: (path: string) => void;
  canUploadInto: (path: string) => boolean;
  handleCopyPaths: (paths: string[]) => void;
  handlePasteInto: (path: string) => void;
  handleDeleteFolder: (path: string) => void;
  startRenamingFile: (path: string) => void;
  startReplace: (path: string) => void;
  handleDeleteFile: (path: string) => void;
  handleDuplicateFile: (path: string) => void;
  renderCreateInput: (depth: number, parentPath: string) => React.ReactNode;
  renderFolderCreateInput: (
    depth: number,
    parentPath: string,
  ) => React.ReactNode;
  renderRenameInput: (path: string, depth: number) => React.ReactNode;
};

function isPathInsideFolder(
  target: string | null,
  folderPath: string,
): boolean {
  return (
    target !== null &&
    (target === folderPath || target.startsWith(`${folderPath}/`))
  );
}

const MemoizedExplorerFileLeaf = memo(function MemoizedExplorerFileLeaf({
  path,
  name,
  encoding,
  depth,
  isActive,
  isDirty,
  isSelected,
  isGenerated,
  isRenaming,
  inlineValue,
  menuFlags,
  actionsRef,
  renameJustStartedRef,
}: {
  path: string;
  name: string;
  encoding?: "utf8" | "binary" | "utf8-blob";
  depth: number;
  isActive: boolean;
  isDirty: boolean;
  isSelected: boolean;
  isGenerated: boolean;
  isRenaming: boolean;
  inlineValue: string;
  menuFlags: ExplorerMenuFlags;
  actionsRef: React.RefObject<ExplorerRowActions>;
  renameJustStartedRef: React.RefObject<boolean>;
}) {
  void inlineValue;
  const isBinary = encoding === "binary";
  if (isRenaming) {
    // Keep the editing control outside the inner FileRow component so
    // keystrokes do not remount it and drop focus.
    return (
      <div data-file-tree-file={path}>
        {actionsRef.current.renderRenameInput(path, depth)}
      </div>
    );
  }
  const Row = isGenerated ? StaticFileRow : FileRow;
  return (
    <Row path={path} disabled={menuFlags.movePending}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            onClick={(event) => {
              actionsRef.current.selectExplorerPath(path, event);
              actionsRef.current.handleOpenFile(path);
            }}
            className={cn(
              "flex cursor-pointer items-center justify-between rounded-sm px-2 py-1 text-xs select-none transition-colors",
              isActive || isSelected
                ? "bg-accent text-accent-foreground font-medium"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
            style={{ paddingLeft: depth * 12 + 18 }}
          >
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              {isBinary ? <BinaryFileIcon path={path} /> : getFileIcon(name)}
              <span className="truncate">{name}</span>
              {isGenerated ? (
                <span className="shrink-0 text-[9px] text-muted-foreground/70">
                  generated
                </span>
              ) : null}
            </div>
            {isDirty ? (
              <span className="size-1.5 rounded-full bg-primary shrink-0" />
            ) : null}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(event) => {
            if (renameJustStartedRef.current) {
              event.preventDefault();
              renameJustStartedRef.current = false;
            }
          }}
        >
          {isGenerated ? (
            <ContextMenuItem disabled>
              <FileCode2 className="size-3.5" />
              Generated by TanStack Router
            </ContextMenuItem>
          ) : isBinary ? (
            <>
              <ContextMenuItem
                onClick={() => actionsRef.current.handleCopyPaths([path])}
              >
                <Copy className="size-3.5" />
                Copy
              </ContextMenuItem>
              <ContextMenuItem
                disabled={menuFlags.movePending}
                onClick={() => actionsRef.current.startRenamingFile(path)}
              >
                <FileText className="size-3.5" />
                Rename
              </ContextMenuItem>
              <ContextMenuItem
                disabled={menuFlags.binaryWritePending}
                onClick={() => actionsRef.current.startReplace(path)}
              >
                <Upload className="size-3.5" />
                Replace…
              </ContextMenuItem>
              <ContextMenuItem
                variant="destructive"
                disabled={menuFlags.deletePending}
                onClick={() => actionsRef.current.handleDeleteFile(path)}
              >
                <Trash2 className="size-3.5" />
                Delete
              </ContextMenuItem>
            </>
          ) : (
            <>
              <ContextMenuItem
                onClick={() => actionsRef.current.handleCopyPaths([path])}
              >
                <Copy className="size-3.5" />
                Copy
              </ContextMenuItem>
              <ContextMenuItem
                disabled={menuFlags.createPending}
                onClick={() => actionsRef.current.handleDuplicateFile(path)}
              >
                <Copy className="size-3.5" />
                Duplicate
              </ContextMenuItem>
              <ContextMenuItem
                disabled={menuFlags.movePending}
                onClick={() => actionsRef.current.startRenamingFile(path)}
              >
                <FileText className="size-3.5" />
                Rename
              </ContextMenuItem>
              <ContextMenuItem
                variant="destructive"
                disabled={menuFlags.deletePending}
                onClick={() => actionsRef.current.handleDeleteFile(path)}
              >
                <Trash2 className="size-3.5" />
                Delete File
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </Row>
  );
});

const MemoizedExplorerFolderBranch = memo(
  function MemoizedExplorerFolderBranch({
    node,
    depth,
    isCollapsed,
    isSelected,
    creatingMode,
    activeFilePath,
    dirtyPathSet,
    selectedPathSet,
    collapsedFolders,
    renamingPath,
    creatingInFolder,
    creatingFolderIn,
    inlineValue,
    menuFlags,
    actionsRef,
    createJustStartedRef,
    createInputRef,
    renameJustStartedRef,
  }: {
    node: StorefrontThemeFileTreeNode;
    depth: number;
    isCollapsed: boolean;
    isSelected: boolean;
    creatingMode: "file" | "folder" | null;
    activeFilePath: string;
    dirtyPathSet: Set<string>;
    selectedPathSet: Set<string>;
    collapsedFolders: Record<string, boolean>;
    renamingPath: string | null;
    creatingInFolder: string | null;
    creatingFolderIn: string | null;
    inlineValue: string;
    menuFlags: ExplorerMenuFlags;
    actionsRef: React.RefObject<ExplorerRowActions>;
    createJustStartedRef: React.RefObject<boolean>;
    createInputRef: React.RefObject<HTMLInputElement | null>;
    renameJustStartedRef: React.RefObject<boolean>;
  }) {
    const pinned = isPinnedThemeFolder(node.path);
    return (
      <div className="select-none">
        <FolderRow node={node} disabled={menuFlags.movePending || pinned}>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div
                onClick={(event) => {
                  actionsRef.current.selectExplorerPath(node.path, event);
                  actionsRef.current.toggleFolder(node.path);
                }}
                className={cn(
                  "flex cursor-pointer items-center gap-1.5 rounded-sm px-2 py-1 text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors",
                  isSelected && "bg-accent text-accent-foreground",
                )}
                style={{ paddingLeft: `${depth * 12 + 8}px` }}
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3 shrink-0" />
                ) : (
                  <ChevronDown className="size-3 shrink-0" />
                )}
                {isCollapsed ? (
                  <Folder className="size-3.5 text-amber-500/80 shrink-0" />
                ) : (
                  <FolderOpen className="size-3.5 text-amber-500 shrink-0" />
                )}
                <span className="font-medium truncate">{node.name}</span>
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent
              onCloseAutoFocus={(event) => {
                if (createJustStartedRef.current) {
                  // Focus goes to the input this menu opened, not back to
                  // the folder row.
                  event.preventDefault();
                  createJustStartedRef.current = false;
                  createInputRef.current?.focus();
                }
              }}
            >
              <ContextMenuItem
                disabled={menuFlags.createPending}
                onClick={() => actionsRef.current.startCreatingIn(node.path)}
              >
                <FilePlus2 className="size-3.5" />
                New File
              </ContextMenuItem>
              <ContextMenuItem
                disabled={menuFlags.createPending}
                onClick={() =>
                  actionsRef.current.startCreatingFolder(node.path)
                }
              >
                <FolderPlus className="size-3.5" />
                New Folder
              </ContextMenuItem>
              {actionsRef.current.canUploadInto(node.path) ? (
                <ContextMenuItem
                  disabled={menuFlags.binaryWritePending}
                  onClick={() => actionsRef.current.startUpload(node.path)}
                >
                  <Upload className="size-3.5" />
                  Upload Files…
                </ContextMenuItem>
              ) : null}
              <ContextMenuItem
                onClick={() => actionsRef.current.handleCopyPaths([node.path])}
              >
                <Copy className="size-3.5" />
                Copy
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!menuFlags.hasCopiedPaths || menuFlags.copyPending}
                onClick={() => actionsRef.current.handlePasteInto(node.path)}
              >
                <Files className="size-3.5" />
                Paste
              </ContextMenuItem>
              {pinned ? null : (
                <ContextMenuItem
                  variant="destructive"
                  disabled={
                    menuFlags.deleteFolderPending || menuFlags.deletePending
                  }
                  onClick={() =>
                    actionsRef.current.handleDeleteFolder(node.path)
                  }
                >
                  <Trash2 className="size-3.5" />
                  Delete Folder
                </ContextMenuItem>
              )}
            </ContextMenuContent>
          </ContextMenu>
        </FolderRow>
        {creatingMode === "file"
          ? actionsRef.current.renderCreateInput(depth + 1, node.path)
          : creatingMode === "folder"
            ? actionsRef.current.renderFolderCreateInput(depth + 1, node.path)
            : null}
        {!isCollapsed && node.children ? (
          <div>
            {node.children.map((child) =>
              child.isDirectory ? (
                <MemoizedExplorerFolderBranch
                  key={child.path}
                  node={child}
                  depth={depth + 1}
                  isCollapsed={Boolean(collapsedFolders[child.path])}
                  isSelected={selectedPathSet.has(child.path)}
                  creatingMode={
                    creatingInFolder === child.path
                      ? "file"
                      : creatingFolderIn === child.path
                        ? "folder"
                        : null
                  }
                  activeFilePath={
                    isPathInsideFolder(activeFilePath, child.path)
                      ? activeFilePath
                      : ""
                  }
                  dirtyPathSet={dirtyPathSet}
                  selectedPathSet={selectedPathSet}
                  collapsedFolders={collapsedFolders}
                  renamingPath={
                    isPathInsideFolder(renamingPath, child.path)
                      ? renamingPath
                      : null
                  }
                  creatingInFolder={
                    isPathInsideFolder(creatingInFolder, child.path)
                      ? creatingInFolder
                      : null
                  }
                  creatingFolderIn={
                    isPathInsideFolder(creatingFolderIn, child.path)
                      ? creatingFolderIn
                      : null
                  }
                  inlineValue={
                    isPathInsideFolder(creatingInFolder, child.path) ||
                    isPathInsideFolder(creatingFolderIn, child.path) ||
                    isPathInsideFolder(renamingPath, child.path)
                      ? inlineValue
                      : ""
                  }
                  menuFlags={menuFlags}
                  actionsRef={actionsRef}
                  createJustStartedRef={createJustStartedRef}
                  createInputRef={createInputRef}
                  renameJustStartedRef={renameJustStartedRef}
                />
              ) : (
                <MemoizedExplorerFileLeaf
                  key={child.path}
                  path={child.path}
                  name={child.name}
                  encoding={child.encoding}
                  depth={depth + 1}
                  isActive={activeFilePath === child.path}
                  isDirty={
                    child.path !== GENERATED_ROUTE_TREE_PATH &&
                    dirtyPathSet.has(child.path)
                  }
                  isSelected={selectedPathSet.has(child.path)}
                  isGenerated={child.path === GENERATED_ROUTE_TREE_PATH}
                  isRenaming={renamingPath === child.path}
                  inlineValue={renamingPath === child.path ? inlineValue : ""}
                  menuFlags={menuFlags}
                  actionsRef={actionsRef}
                  renameJustStartedRef={renameJustStartedRef}
                />
              ),
            )}
          </div>
        ) : null}
      </div>
    );
  },
);

const EditorCodeWorkspaceContent = forwardRef<
  EditorCodeWorkspaceHandle,
  EditorCodeWorkspaceProps
>(function EditorCodeWorkspace(
  {
    storefrontId,
    themeId,
    files: sourceFiles,
    tree,
    binaryFiles = EMPTY_BINARY_FILES,
    textBlobFiles = EMPTY_TEXT_BLOB_FILES,
    initialActiveFilePath,
    jumpLocation,
    externalConflictFiles,
    onResolveConflict,
    onRestartPreview,
    onReviewStarterUpgrade,
    onThemeFilesMoved,
    onDirtyFilesChange,
    onSaveFile,
    onAuthorInput,
    onPreviewFilesChange: onSourcePreviewFilesChange,
    onBuildPreview,
    externalDiagnostics,
    dependencySourceRevisionId,
    framework = null,
  }: EditorCodeWorkspaceProps,
  ref,
) {
  const queryClient = useQueryClient();
  /** Whether this Theme's routes are TanStack Router file routes. */
  const startRoutes = (framework ?? "tanstack-start") === "tanstack-start";
  /** For the completion provider, registered once per editor mount. */
  const startRoutesRef = useRef(startRoutes);
  startRoutesRef.current = startRoutes;
  const [openedPublicText, setOpenedPublicText] = useState<Record<string, StorefrontThemeFileDTO>>({});
  const files = useMemo(() => [
    ...sourceFiles,
    ...Object.values(openedPublicText).filter((file) =>
      file.storefrontId === storefrontId && file.themeId === themeId &&
      binaryFiles.some((binary) => binary.path === file.path) &&
      !sourceFiles.some((source) => source.path === file.path)),
  ], [sourceFiles, openedPublicText, binaryFiles, storefrontId, themeId]);
  const onPreviewFilesChange = useCallback((entries: Array<{ path: string; content: string }>, options?: { resend?: readonly string[] }) => {
    const sourceEntries = entries.filter((file) => !isThemePublicPath(file.path));
    if (options) onSourcePreviewFilesChange?.(sourceEntries, options);
    else onSourcePreviewFilesChange?.(sourceEntries);
  }, [onSourcePreviewFilesChange]);
  const binaryFileByPath = useMemo(
    () => new Map(binaryFiles.map((file) => [file.path, file])),
    [binaryFiles],
  );
  const textBlobFileByPath = useMemo(
    () => new Map(textBlobFiles.map((file) => [file.path, file])),
    [textBlobFiles],
  );
  /** Binary files at or under any of `paths`. */
  const binaryFilesUnder = useCallback(
    (paths: readonly string[]) =>
      binaryFiles.filter((file) =>
        paths.some(
          (path) => file.path === path || file.path.startsWith(`${path}/`),
        ),
      ),
    [binaryFiles],
  );
  const textBlobFilesUnder = useCallback(
    (paths: readonly string[]) =>
      textBlobFiles.filter((file) =>
        paths.some(
          (path) => file.path === path || file.path.startsWith(`${path}/`),
        ),
      ),
    [textBlobFiles],
  );
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  /** The folder the next chosen files go into. */
  const uploadFolderRef = useRef("public");
  /** The binary file the next chosen file replaces. */
  const replaceTargetRef = useRef<StorefrontThemeBinaryFileDTO | null>(null);
  // Derived from the mount callback this file already imports, so the editor
  // and namespace are typed without taking a direct dependency on
  // `monaco-editor` just to name them.
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  // Starts loading the bundled Monaco when the workspace mounts. Until it is
  // ready the editor pane shows its state; drafts stay where they are.
  const { state: monacoLoad, retry: retryMonacoLoad } = useEditorCodeMonaco();
  const MonacoEditor =
    monacoLoad.status === "ready" ? monacoLoad.runtime.Editor : null;
  const completionProviderRef = useRef<{ dispose: () => void } | null>(null);
  const routeCompletionProviderRef = useRef<{ dispose: () => void } | null>(
    null,
  );
  const themeRouteFilesRef = useRef<Array<{ path: string; content: string }>>(
    [],
  );
  const jsxTagDecorationsRef = useRef<ReturnType<
    typeof createJsxTagDecorations
  > | null>(null);
  const editorDisposablesRef = useRef<Array<{ dispose: () => void }>>([]);

  // Find initial active file (default to Hero.tsx or index.tsx)
  const defaultFile = useMemo(() => {
    return (
      files.find((f) => f.path === "src/components/Hero.tsx") ??
      files.find((f) => f.isEntry) ??
      files[0]
    );
  }, [files]);

  const [activeFilePath, setActiveFilePath] = useState<string>(
    jumpLocation?.filePath ?? defaultFile?.path ?? "src/components/Hero.tsx",
  );
  const [openTabs, setOpenTabs] = useState<string[]>([
    jumpLocation?.filePath ?? defaultFile?.path ?? "src/components/Hero.tsx",
  ]);
  const workspaceScope = useMemo(
    () => ({ storefrontId, themeId }),
    [storefrontId, themeId],
  );
  const activeFileDirty = useThemeWorkspaceStore((state) =>
    Boolean(state.files[activeFilePath]?.dirty),
  );
  const activeFileConflict = useThemeWorkspaceStore(
    (state) => state.files[activeFilePath]?.conflict,
  );
  const activeServerContent = useThemeWorkspaceStore(
    (state) => state.files[activeFilePath]?.serverContent ?? null,
  );
  const updateWorkspaceLocal = useThemeWorkspaceStore(
    (state) => state.updateLocalContent,
  );
  const markWorkspaceSaving = useThemeWorkspaceStore(
    (state) => state.markSaving,
  );
  const markWorkspaceSaved = useThemeWorkspaceStore((state) => state.markSaved);
  const markWorkspaceError = useThemeWorkspaceStore((state) => state.markError);
  const markWorkspaceConflict = useThemeWorkspaceStore(
    (state) => state.markConflict,
  );
  const discardWorkspaceLocal = useThemeWorkspaceStore(
    (state) => state.discardLocalChanges,
  );
  const [collapsedFolders, setCollapsedFolders] = useState<
    Record<string, boolean>
  >({});
  const codeSurfaceRef = useRef<HTMLDivElement>(null);
  const sidebarResize = usePanelResize({
    initialWidth: DEFAULT_CODE_SIDEBAR_WIDTH,
    defaultWidth: DEFAULT_CODE_SIDEBAR_WIDTH,
    minWidth: MIN_CODE_SIDEBAR_WIDTH,
    maxWidth: MAX_CODE_SIDEBAR_WIDTH,
    edge: "left",
    cssVariable: CODE_SIDEBAR_WIDTH_VARIABLE,
    surfaceRef: codeSurfaceRef,
    storageKey: "morph:editor-code-sidebar-width",
  });
  /** Folder the inline create input is anchored to; "" is the workspace root. */
  const pendingFolderKey = pendingFolderStorageKey(storefrontId, themeId);
  const [pendingFolders, setPendingFolders] = useState<string[]>(() =>
    readPendingFolders(pendingFolderKey),
  );
  // A short distance before a drag begins, so opening a file with a click that
  // moves a pixel does not start dragging it somewhere instead.
  const dragSensors = useMemo(
    () => [
      PointerSensor.configure({
        activationConstraints: [
          new PointerActivationConstraints.Distance({ value: 6 }),
        ],
      }),
    ],
    [],
  );
  const [creatingInFolder, setCreatingInFolder] = useState<string | null>(null);
  const [newFilePath, setNewFilePath] = useState("");
  const [creatingFolderIn, setCreatingFolderIn] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameName, setRenameName] = useState("");
  const [sideView, setSideView] = useState<
    "explorer" | "search" | "history" | "assets"
  >("explorer");
  const [selectedRevisionNumber, setSelectedRevisionNumber] = useState<
    number | null
  >(null);
  // Opening the history for a file the author asked about from the canvas.
  // Picking the revision as well as the panel matters: the list is long and
  // the entry that still has the file is the whole reason they clicked.
  const fileHistoryRequest = useThemeWorkspaceStore(
    (state) => state.fileHistoryRequest,
  );
  const handledFileHistoryRequestRef = useRef<number | null>(null);
  const [commandCenterMode, setCommandCenterMode] = useState<
    "closed" | "files" | "commands"
  >("closed");
  const [dependenciesDialogOpen, setDependenciesDialogOpen] = useState(false);
  const [externalAssetsDialogOpen, setExternalAssetsDialogOpen] = useState(false);
  const [externalAssetsPrompted, setExternalAssetsPrompted] = useState(false);
  useEffect(() => {
    try {
      const key = `${EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX}${themeId}`;
      if (window.sessionStorage.getItem(key) === "1") {
        window.sessionStorage.removeItem(key);
        setExternalAssetsPrompted(true);
        setExternalAssetsDialogOpen(true);
      }
    } catch {
      // sessionStorage unavailable
    }
  }, [themeId]);
  const [localSyncDialogOpen, setLocalSyncDialogOpen] = useState(false);
  const [bottomPanelOpen, setBottomPanelOpen] = useState(false);
  const [bottomPanelTab, setBottomPanelTab] = useState<"problems" | "output">(
    "problems",
  );
  const [diagnostics, setDiagnostics] = useState<EditorCodeDiagnostic[]>([]);
  const [outputLines, setOutputLines] = useState<string[]>([
    "Theme workspace ready.",
  ]);
  const cursorPositionStoreRef = useRef<CursorPositionStore | null>(null);
  if (!cursorPositionStoreRef.current) {
    cursorPositionStoreRef.current = createCursorPositionStore();
  }
  const cursorPositionStore = cursorPositionStoreRef.current;
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [copiedPaths, setCopiedPaths] = useState<string[]>([]);
  const [searchRevision, setSearchRevision] = useState(0);
  const [routeDiagnosticsRevision, setRouteDiagnosticsRevision] = useState(0);
  // Reconfigures TypeScript with the latest files/scope. Held in a ref so the
  // code-split declaration payload can re-apply it on arrival without a state
  // update, which would re-render the tree mid-interaction.
  const reconfigureTypeScriptRef = useRef<() => void>(() => {});
  const searchRevisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const routeDiagnosticsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [pendingConfirmation, setPendingConfirmation] = useState<
    | { kind: "close-file"; path: string }
    | { kind: "delete-file"; path: string; review?: PublicUrlReviewState }
    | {
        kind: "delete-folder";
        path: string;
        fileCount: number;
        review?: PublicUrlReviewState;
      }
    | null
  >(null);
  /**
   * A move that changes `public/` URLs, held for the author to review before
   * anything is written: what changes, what names it, and the safer choice
   * of copying and keeping the old URLs working.
   */
  const [binaryMoveReview, setBinaryMoveReview] = useState<
    | (PublicUrlMoveReviewState & {
        moves: ReadonlyArray<{ from: string; to: string }>;
        onDone?: () => void;
      })
    | null
  >(null);
  const [starterBootstrapPlan, setStarterBootstrapPlan] =
    useState<StarterThemeBootstrapPlan | null>(null);
  const [starterBootstrapDialogOpen, setStarterBootstrapDialogOpen] =
    useState(false);
  const [dirtyPaths, setDirtyPaths] = useState<string[]>(() =>
    useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
  );
  const draftContentsRef = useRef<Record<string, string>>({});
  const draftDirtyRef = useRef<Record<string, boolean>>({});
  const draftRevisionRef = useRef<Record<string, number>>({});
  const localDraftTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  const restoredLocalDraftsScopeRef = useRef<string | null>(null);
  /**
   * Files the author typed in, here, since their last own save landed or
   * their draft was dropped; see `onSaveFile`'s `codeEdit`.
   */
  const authorEditedPathsRef = useRef(new Set<string>());
  /** Saves sent and not yet answered; see `code-save-confirmation`. */
  const sentWritesRef = useRef(createSentCodeWrites());
  const autoSaveTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const previewDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const autoSaveFileRef = useRef<((path: string) => Promise<void>) | null>(
    null,
  );
  const combinedDirtyPathsRef = useRef(dirtyPaths);
  const suppressModelChangeRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const pendingSavePromiseRef = useRef<Promise<unknown> | null>(null);
  const inFlightWriteRef = useRef<{
    key: string;
    path: string;
    content: string;
    confirmed: boolean;
    promise: Promise<
      | "saved"
      | "already-confirmed"
      | "held"
      | "skipped"
      | "deferred"
      | "failed"
    >;
  } | null>(null);
  const [activeSaveWorkflowCount, setActiveSaveWorkflowCount] = useState(0);
  const formatJustTriggeredRef = useRef(false);
  const beginSaveWorkflow = useCallback(() => {
    setActiveSaveWorkflowCount((count) => count + 1);
  }, []);
  const endSaveWorkflow = useCallback(() => {
    setActiveSaveWorkflowCount((count) => (count > 0 ? count - 1 : 0));
  }, []);
  const renameJustStartedRef = useRef(false);
  /**
   * An inline create input opened from a folder's menu. The menu hands focus
   * back to its trigger as it closes, which would blur — and so cancel — the
   * input it just opened; see the folder menu's `onCloseAutoFocus`.
   */
  const createJustStartedRef = useRef(false);
  /** The inline create input open now, to hand focus to once the menu has closed. */
  const createInputRef = useRef<HTMLInputElement>(null);
  const selectedPathsRef = useRef(selectedPaths);
  selectedPathsRef.current = selectedPaths;
  themeRouteFilesRef.current = files.map((file) => ({
    path: file.path,
    content:
      draftContentsRef.current[file.path] ??
      useThemeWorkspaceStore.getState().files[file.path]?.localContent ??
      file.content,
  }));

  const appendOutput = useCallback((message: string) => {
    const timestamp = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    setOutputLines((current) => [
      ...current.slice(-199),
      `[${timestamp}] ${message}`,
    ]);
  }, []);

  const handleEditorWillMount = useCallback(
    (monaco: Monaco) => {
      configureThemeJson(monaco);
      configureThemeTypeScript(
        monaco,
        extractThemeDependencyNames(files),
        workspaceScope,
        files.map((file) => ({
          path: file.path,
          content:
            draftContentsRef.current[file.path] ??
            useThemeWorkspaceStore.getState().files[file.path]?.localContent ??
            file.content,
        })),
      );
      ensureThemeWorkspaceModels(
        monaco,
        workspaceScope,
        files.map((file) => ({
          path: file.path,
          content:
            draftContentsRef.current[file.path] ??
            useThemeWorkspaceStore.getState().files[file.path]?.localContent ??
            file.content,
        })),
      );
    },
    [files, workspaceScope],
  );

  // The real route tree is produced by the fixed Theme build toolchain. Keep
  // the editor's virtual model in sync after a route is created, renamed, or
  // removed so the generated file and path completions never lag behind the
  // persisted workspace snapshot.
  const syncWorkspaceTypeScript = useCallback(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    const workspaceModels = files.map((file) => ({
      path: file.path,
      content:
        draftContentsRef.current[file.path] ??
        useThemeWorkspaceStore.getState().files[file.path]?.localContent ??
        file.content,
    }));
    configureThemeTypeScript(
      monaco,
      extractThemeDependencyNames(files),
      workspaceScope,
      workspaceModels,
    );
    ensureThemeWorkspaceModels(monaco, workspaceScope, workspaceModels);
  }, [files, workspaceScope]);

  reconfigureTypeScriptRef.current = syncWorkspaceTypeScript;

  useEffect(() => {
    syncWorkspaceTypeScript();
  }, [syncWorkspaceTypeScript, routeDiagnosticsRevision]);

  // The generated package declarations are a multi-megabyte chunk fetched
  // separately from the workspace bundle. Monaco mounts immediately using the
  // synthetic fallback types, then this re-applies the configuration through a
  // ref so the real declarations take effect without re-rendering the tree.
  useEffect(() => {
    let cancelled = false;
    preloadGeneratedThemePackageDeclarations()
      .then(() => {
        if (!cancelled) reconfigureTypeScriptRef.current();
      })
      .catch(() => {
        // Keep the synthetic fallback types; completions stay usable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshDiagnostics = useCallback(
    (monaco: Monaco) => {
      const workspacePrefix = getThemeModelUri(workspaceScope, "");
      const next: EditorCodeDiagnostic[] = [];
      const markers =
        typeof monaco.editor.getModelMarkers === "function"
          ? monaco.editor.getModelMarkers({})
          : [];
      for (const marker of markers) {
        const uri = marker.resource.toString();
        if (!uri.startsWith(workspacePrefix)) continue;
        const path = files.find((file) =>
          marker.resource.path.endsWith(`/${file.path}`),
        )?.path;
        if (!path) continue;
        const severity =
          marker.severity === monaco.MarkerSeverity.Error
            ? "error"
            : marker.severity === monaco.MarkerSeverity.Warning
              ? "warning"
              : "info";
        next.push({
          id: `${uri}:${marker.startLineNumber}:${marker.startColumn}:${marker.message}`,
          path,
          line: marker.startLineNumber,
          column: marker.startColumn,
          endLine: marker.endLineNumber,
          endColumn: marker.endColumn,
          message: marker.message,
          source: marker.source,
          severity,
        });
      }
      if (startRoutes) {
        next.push(
          ...collectThemeRouteDiagnostics(
            files.map((file) => ({
              path: file.path,
              content:
                draftContentsRef.current[file.path] ??
                useThemeWorkspaceStore.getState().files[file.path]
                  ?.localContent ??
                file.content,
            })),
          ),
        );
      }
      next.push(
        ...collectThemeImportProtectionEditorDiagnostics(
          files.map((file) => ({
            path: file.path,
            content:
              draftContentsRef.current[file.path] ??
              useThemeWorkspaceStore.getState().files[file.path]
                ?.localContent ??
              file.content,
          })),
          { startImportProtection: startRoutes },
        ),
      );
      next.push(
        ...collectThemeContentFieldsDiagnostics(
          files.map((file) => ({
            path: file.path,
            content:
              draftContentsRef.current[file.path] ??
              useThemeWorkspaceStore.getState().files[file.path]
                ?.localContent ??
              file.content,
          })),
        ),
      );
      next.sort((left, right) => {
        if (left.severity !== right.severity) {
          return left.severity === "error"
            ? -1
            : right.severity === "error"
              ? 1
              : 0;
        }
        return left.path.localeCompare(right.path) || left.line - right.line;
      });
      setDiagnostics(next);
    },
    [files, startRoutes, workspaceScope],
  );

  useEffect(() => {
    const monaco = monacoRef.current;
    if (monaco) refreshDiagnostics(monaco);
  }, [refreshDiagnostics, routeDiagnosticsRevision]);

  /**
   * Set below, where the handler is defined; read on mount, which happens
   * first. The opener outlives any one render, so it cannot close over a
   * particular version of the handler.
   */
  const handleOpenLocationRef = useRef<
    ((path: string, line?: number, column?: number) => void) | null
  >(null);

  const handleEditorDidMount = useCallback<OnMount>(
    (editor, monaco) => {
      editorRef.current = editor;
      monacoRef.current = monaco;
      completionProviderRef.current?.dispose();
      completionProviderRef.current = registerTailwindCompletionProvider(
        monaco,
        () => themeRouteFilesRef.current,
      );
      routeCompletionProviderRef.current?.dispose();
      routeCompletionProviderRef.current =
        registerTanStackRouteCompletionProvider(monaco, () =>
          startRoutesRef.current ? themeRouteFilesRef.current : [],
        );
      jsxTagDecorationsRef.current?.dispose();
      jsxTagDecorationsRef.current = createJsxTagDecorations(editor);
      editorDisposablesRef.current.forEach((disposable) =>
        disposable.dispose(),
      );
      editorDisposablesRef.current = [];
      // Monaco can find a definition in another file but cannot show it: one
      // editor holds one model, and opening a different file is the embedder's
      // to do. Without this, a go-to-definition across files resolves and then
      // silently does nothing.
      //
      // Registered here so it is disposed with the rest on remount — a second
      // registration would leave the first one answering for a workspace that
      // is no longer on screen.
      if (typeof monaco.editor.registerEditorOpener === "function") {
        editorDisposablesRef.current.push(
          monaco.editor.registerEditorOpener({
            openCodeEditor: (
              _source: unknown,
              resource: { toString(): string },
              selectionOrPosition?: unknown,
            ) => {
              // Every URI Monaco is asked to open arrives here, including the
              // TypeScript lib files. Only this workspace's own models name a
              // file the explorer can show.
              const path = readThemeModelPath(
                workspaceScope,
                resource.toString(),
              );
              if (!path) return false;
              // A position or a whole range, depending on what the caller
              // resolved; the range's start is the place to land either way.
              const target = selectionOrPosition as
                | {
                    lineNumber?: number;
                    column?: number;
                    startLineNumber?: number;
                    startColumn?: number;
                  }
                | undefined;
              const line = target?.startLineNumber ?? target?.lineNumber ?? 1;
              const column = target?.startColumn ?? target?.column ?? 1;
              handleOpenLocationRef.current?.(path, line, column);
              return true;
            },
          }),
        );
      }
      if (typeof monaco.editor.onDidChangeMarkers === "function") {
        editorDisposablesRef.current.push(
          monaco.editor.onDidChangeMarkers(() => refreshDiagnostics(monaco)),
        );
      }
      if (typeof editor.onDidChangeCursorPosition === "function") {
        editorDisposablesRef.current.push(
          editor.onDidChangeCursorPosition((event) =>
            cursorPositionStore.set({
              line: event.position.lineNumber,
              column: event.position.column,
            }),
          ),
        );
      }
      refreshDiagnostics(monaco);
      if (jumpLocation?.line && jumpLocation.filePath === activeFilePath) {
        editor.revealPositionInCenter({
          lineNumber: jumpLocation.line,
          column: jumpLocation.column ?? 1,
        });
        editor.setPosition({
          lineNumber: jumpLocation.line,
          column: jumpLocation.column ?? 1,
        });
        editor.focus();
      }
    },
    [activeFilePath, cursorPositionStore, jumpLocation, refreshDiagnostics],
  );

  useEffect(
    () => () => {
      completionProviderRef.current?.dispose();
      completionProviderRef.current = null;
      routeCompletionProviderRef.current?.dispose();
      routeCompletionProviderRef.current = null;
      jsxTagDecorationsRef.current?.dispose();
      jsxTagDecorationsRef.current = null;
      editorDisposablesRef.current.forEach((disposable) =>
        disposable.dispose(),
      );
      editorDisposablesRef.current = [];
      if (searchRevisionTimerRef.current) {
        clearTimeout(searchRevisionTimerRef.current);
      }
      if (routeDiagnosticsTimerRef.current) {
        clearTimeout(routeDiagnosticsTimerRef.current);
      }
      if (monacoRef.current) {
        disposeThemeWorkspaceModels(monacoRef.current, workspaceScope);
      }
    },
    [workspaceScope],
  );

  useEffect(() => {
    if (externalDiagnostics === null || externalDiagnostics === undefined)
      return;
    const message =
      typeof externalDiagnostics === "string"
        ? externalDiagnostics
        : JSON.stringify(externalDiagnostics, null, 2);
    appendOutput(`Build diagnostics\n${message}`);
    setBottomPanelTab("output");
    setBottomPanelOpen(true);
  }, [appendOutput, externalDiagnostics]);

  useEffect(() => {
    if (initialActiveFilePath) {
      setActiveFilePath(initialActiveFilePath);
      setOpenTabs((prev) =>
        prev.includes(initialActiveFilePath)
          ? prev
          : [...prev, initialActiveFilePath],
      );
    }
  }, [initialActiveFilePath]);

  useEffect(() => {
    if (jumpLocation?.filePath) {
      setActiveFilePath(jumpLocation.filePath);
      setOpenTabs((prev) =>
        prev.includes(jumpLocation.filePath)
          ? prev
          : [...prev, jumpLocation.filePath],
      );

      // Read before the timer rather than inside it: the position is what it
      // was when the jump was requested, and a narrowing on a property cannot
      // be carried into a callback that runs later anyway.
      const lineNumber = jumpLocation.line;
      const column = jumpLocation.column ?? 1;
      if (editorRef.current && lineNumber) {
        setTimeout(() => {
          editorRef.current?.revealPositionInCenter({ lineNumber, column });
          editorRef.current?.setPosition({ lineNumber, column });
          editorRef.current?.focus();
        }, 50);
      }
    }
  }, [jumpLocation]);

  // Auto-fallback if current activeFilePath does not exist in loaded workspace files
  const generatedRouteTreeFile = useMemo(() => {
    const hasThemeRoutes = files.some((file) =>
      file.path.replace(/\\/g, "/").startsWith("src/routes/"),
    );
    // A non-Start Theme's leftover `src/routes/` is not a TanStack route
    // tree: nothing generates one for it.
    if (!startRoutes || !hasThemeRoutes) return null;
    const sourceFiles = files.map((file) => ({
      path: file.path,
      content:
        draftContentsRef.current[file.path] ??
        useThemeWorkspaceStore.getState().files[file.path]?.localContent ??
        file.content,
    }));
    return {
      path: GENERATED_ROUTE_TREE_PATH,
      content: renderGeneratedRouteTreeSource(sourceFiles),
      mimeType: "text/typescript",
      generated: true as const,
    };
  }, [files, routeDiagnosticsRevision, startRoutes]);

  useEffect(() => {
    if (
      openTabs.length > 0 &&
      files.length > 0 &&
      !files.some((f) => f.path === activeFilePath) &&
      // A binary or R2-backed text blob file is shown read-only; it is not a missing source file.
      !binaryFileByPath.has(activeFilePath) &&
      !textBlobFileByPath.has(activeFilePath) &&
      !(activeFilePath === GENERATED_ROUTE_TREE_PATH && generatedRouteTreeFile)
    ) {
      const fallback = defaultFile?.path ?? files[0].path;
      setActiveFilePath(fallback);
      setOpenTabs((prev) =>
        prev.includes(fallback) ? prev : [...prev, fallback],
      );
    }
  }, [
    files,
    activeFilePath,
    binaryFileByPath,
    textBlobFileByPath,
    defaultFile,
    generatedRouteTreeFile,
    openTabs.length,
  ]);

  const activeFile = useMemo(() => {
    return (
      files.find((f) => f.path === activeFilePath) ??
      (activeFilePath === GENERATED_ROUTE_TREE_PATH
        ? generatedRouteTreeFile
        : null)
    );
  }, [activeFilePath, files, generatedRouteTreeFile]);
  const activeFileIsGenerated = activeFilePath === GENERATED_ROUTE_TREE_PATH;
  const activePublicTextMetadata = binaryFileByPath.get(activeFilePath);
  const activeTextBlobMetadata = textBlobFileByPath.get(activeFilePath);
  const textBlobQuery = useQuery({
    ...storefrontThemeFileQueries.file(
      storefrontId,
      themeId,
      activeFilePath,
      activeTextBlobMetadata
        ? `${activeTextBlobMetadata.blobDigest}:${activeTextBlobMetadata.version}`
        : undefined,
    ),
    enabled: Boolean(
      activeTextBlobMetadata &&
        activeTextBlobMetadata.sizeBytes <= MAX_EDITOR_TEXT_BLOB_PREVIEW_BYTES,
    ),
  });
  const publicTextQuery = useQuery({
    ...storefrontThemeFileQueries.file(storefrontId, themeId, activeFilePath,
      activePublicTextMetadata ? `${activePublicTextMetadata.blobDigest}:${activePublicTextMetadata.version}` : undefined),
    enabled: Boolean(activePublicTextMetadata && isEditablePublicTextPath(activeFilePath)),
  });
  useEffect(() => {
    const loaded = publicTextQuery.data;
    if (!loaded || !activePublicTextMetadata || !isEditablePublicTextPath(loaded.path)) return;
    // A replacement during the read must refresh metadata, not attach new
    // bytes to the old file/version shown by the explorer.
    if (loaded.id !== activePublicTextMetadata.id || loaded.version !== activePublicTextMetadata.version) {
      void queryClient.invalidateQueries({ queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId).queryKey });
      return;
    }
    const current = useThemeWorkspaceStore.getState().getWorkspaceFiles(storefrontId, themeId)[loaded.path];
    if (current?.serverExists && current.serverFileId === loaded.id && current.serverVersion > loaded.version) return;
    setOpenedPublicText((previous) => previous[loaded.path] === loaded ? previous : { ...previous, [loaded.path]: loaded });
    useThemeWorkspaceStore.getState().hydrateFromQuery(storefrontId, themeId,
      [...sourceFiles, loaded], undefined, binaryFiles.map((file) => file.path));
  }, [publicTextQuery.data, activePublicTextMetadata, sourceFiles, binaryFiles, storefrontId, themeId, queryClient]);

  // Monaco can swap the model without remounting the React editor. Refresh the
  // semantic tag decorations after that transition so a hot reload or a tab
  // switch cannot leave the JSX depth colors missing until a full page reload.
  useEffect(() => {
    jsxTagDecorationsRef.current?.update();
  }, [activeFilePath, activeFile?.content]);

  const getFileBaseline = useCallback(
    (path: string) => {
      if (path === GENERATED_ROUTE_TREE_PATH) {
        return generatedRouteTreeFile?.content ?? "";
      }
      const workspaceFile = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        path
      ];
      return (
        workspaceFile?.serverContent ??
        files.find((file) => file.path === path)?.content ??
        ""
      );
    },
    [files, generatedRouteTreeFile],
  );

  const getInitialEditorContent = useCallback(
    (path: string) => {
      if (path === GENERATED_ROUTE_TREE_PATH) {
        return generatedRouteTreeFile?.content ?? "";
      }
      if (draftContentsRef.current[path] !== undefined) {
        return draftContentsRef.current[path];
      }
      const workspaceFile = useThemeWorkspaceStore.getState().files[path];
      return (
        workspaceFile?.localContent ??
        files.find((file) => file.path === path)?.content ??
        ""
      );
    },
    [files, generatedRouteTreeFile],
  );

  const getCurrentEditorContent = useCallback(
    (path: string) => {
      if (draftContentsRef.current[path] !== undefined) {
        return draftContentsRef.current[path];
      }
      if (path === activeFilePath) {
        // Monaco swaps models after the render that opens a file, so in that
        // render the current model is still the previous file's: read it only
        // when its URI is this file's.
        const model = editorRef.current?.getModel?.();
        const monaco = monacoRef.current;
        const modelContent =
          model &&
          monaco &&
          model.uri?.toString() ===
            monaco.Uri.parse(getThemeModelUri(workspaceScope, path)).toString()
            ? model.getValue?.()
            : undefined;
        if (typeof modelContent === "string") return modelContent;
      }
      return getInitialEditorContent(path);
    },
    [activeFilePath, getInitialEditorContent, workspaceScope],
  );

  const syncCombinedDirtyPaths = useCallback(
    (storePaths: string[]) => {
      const localPaths = Object.entries(draftDirtyRef.current)
        .filter(([, dirty]) => dirty)
        .map(([path]) => path);
      const next = [
        ...storePaths,
        ...localPaths.filter((path) => !storePaths.includes(path)),
      ];
      const previous = combinedDirtyPathsRef.current;
      if (
        next.length === previous.length &&
        next.every((path, index) => path === previous[index])
      ) {
        return;
      }
      combinedDirtyPathsRef.current = next;
      setDirtyPaths(next);
      onDirtyFilesChange?.(next);
    },
    [onDirtyFilesChange],
  );

  const applyDraftContent = useCallback(
    (path: string, value: string) => {
      draftContentsRef.current[path] = value;
      draftRevisionRef.current[path] =
        (draftRevisionRef.current[path] ?? 0) + 1;
      draftDirtyRef.current[path] = value !== getFileBaseline(path);

      const monaco = monacoRef.current;
      if (monaco) {
        const uri = monaco.Uri.parse(getThemeModelUri(workspaceScope, path));
        const model = monaco.editor.getModel(uri);
        if (model && model.getValue() !== value) {
          suppressModelChangeRef.current = true;
          model.setValue(value);
          suppressModelChangeRef.current = false;
        }
      }
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
    },
    [getFileBaseline, syncCombinedDirtyPaths, workspaceScope],
  );

  const searchFiles = useMemo(
    () =>
      files.map((file) => ({
        path: file.path,
        content: getCurrentEditorContent(file.path),
      })),
    // `searchRevision` is a debounced view-only signal. Monaco remains the
    // owner of every transient buffer; the full contents never enter React
    // state while the person types.
    [files, getCurrentEditorContent, searchRevision],
  );

  useEffect(() => {
    const model = editorRef.current?.getModel?.();
    if (!model || activeServerContent === null) return;
    const sync = syncBufferToServer({
      serverContent: activeServerContent,
      buffer: model.getValue(),
      draftDirty: activeFileDirty || Boolean(draftDirtyRef.current[activeFilePath]),
      // The editor shell records a save's answer before the save call returns
      // here, so this can run before `saveMutation.onSuccess` has had a say.
      ownWriteAwaitingAnswer: sentWritesRef.current.awaitsAnswer(
        activeFilePath,
        activeServerContent,
      ),
    });
    if (sync === "keep-later-edits") {
      // The new baseline is the author's own write; what the buffer shows
      // now is what they did after sending it, unsaved against that baseline.
      draftDirtyRef.current[activeFilePath] = true;
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      return;
    }
    if (sync !== "replace") return;

    // Remote reloads update the model only at the source boundary. Never
    // replace an in-progress transient draft.
    suppressModelChangeRef.current = true;
    model.setValue(activeServerContent);
    suppressModelChangeRef.current = false;
    draftContentsRef.current[activeFilePath] = activeServerContent;
    draftDirtyRef.current[activeFilePath] = false;
  }, [
    activeFileDirty,
    activeFilePath,
    activeServerContent,
    syncCombinedDirtyPaths,
    workspaceScope,
  ]);

  const saveMutation = useMutation({
    mutationFn: async (variables: {
      path: string;
      content: string;
      draftRevision: number;
      silent?: boolean;
      confirmed?: boolean;
    }) => {
      const { path, content, confirmed } = variables;
      // Captured before `onSaveFile` runs because the shell updates
      // `storefrontThemeFileQueries.tree(...)` before returning to `onSuccess`.
      const treeKey = storefrontThemeFileQueries.tree(
        storefrontId,
        themeId,
      ).queryKey;
      const existedInTreeCache =
        !isThemePublicPath(path) &&
        Boolean(
          queryClient
            .getQueryData(treeKey)
            ?.files?.some((file) => file.path === path),
        );
      // Answered in `onSettled`, which receives this same object.
      sentWritesRef.current.sent(variables);
      markWorkspaceSaving(path, workspaceScope);
      if (onSaveFile) {
        const saved = await onSaveFile(path, content, {
          confirmed,
          codeEdit: authorEditedPathsRef.current.has(path),
        });
        return saved ? { saved, existedInTreeCache } : null;
      }

      const state = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        path
      ];
      const res = await sendEditorWrite(workspaceScope, "theme", () =>
        isEditablePublicTextPath(path) ? writeThemePublicTextFile({
          storefrontId, themeId, path, content,
          precondition: themeFileWritePrecondition(state),
          expectedSourceGeneration: useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(workspaceScope),
        }) : saveStorefrontThemeFile({
          data: {
            storefrontId,
            themeId,
            path,
            content,
            ...themeFileWritePrecondition(state),
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
          },
        }),
      );
      if (!res.success) {
        if (res.error === "SOURCE_GENERATION_CONFLICT") {
          // The same persistent state the editor shell shows and resolves;
          // the local edit stays, unsaved, until it is saved or discarded.
          useThemeWorkspaceStore
            .getState()
            .markSourceConflict(path, workspaceScope);
          await queryClient.invalidateQueries({
            queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
              .queryKey,
          });
          return null;
        }
        throw new Error(res.message);
      }
      return { saved: res.data, existedInTreeCache };
    },
    onSuccess: (outcome, variables) => {
      const saved = outcome?.saved;
      if (!saved) return;
      const existedInTreeCache = outcome.existedInTreeCache;
      // This answer confirms the write it belongs to, never an undo, redo
      // or typing that came after the write was sent. Decided before the
      // baseline moves, so the sync effect sees the outcome.
      const draft = draftAfterConfirmedWrite({
        sent: variables.content,
        saved: saved.content,
        draft: draftContentsRef.current[saved.path],
      });
      if (draft === "clean") {
        draftDirtyRef.current[saved.path] = false;
        // What the author typed is saved, and nothing newer is waiting.
        authorEditedPathsRef.current.delete(saved.path);
        const draftTimer = localDraftTimersRef.current.get(saved.path);
        if (draftTimer) {
          clearTimeout(draftTimer);
          localDraftTimersRef.current.delete(saved.path);
        }
        void clearLocalCodeDraft(storefrontId, themeId, saved.path);
      } else if (draft === "dirty") {
        draftDirtyRef.current[saved.path] = true;
      }
      markWorkspaceSaved(saved, workspaceScope);
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      const treeKey = storefrontThemeFileQueries.tree(
        storefrontId,
        themeId,
      ).queryKey;
      let patchedTree = false;
      if (existedInTreeCache && !isThemePublicPath(saved.path)) {
        const currentTree = queryClient.getQueryData(treeKey);
        const patched = patchSavedThemeFileInTreeData(currentTree, saved);
        if (patched.patched) {
          queryClient.setQueryData(treeKey, patched.data);
          patchedTree = true;
        }
      }
      if (patchedTree) {
        // Keep the tree cache hot for existing non-public text file saves;
        // invalidate only dependent non-tree queries (inactive unless open).
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.file(
            storefrontId,
            themeId,
            saved.path,
          ).queryKey,
        });
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.contentAudit(
            storefrontId,
            themeId,
          ).queryKey,
        });
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.manifestMigrationPreview(
            storefrontId,
            themeId,
          ).queryKey,
        });
        queryClient.invalidateQueries({
          queryKey: [
            "storefront-theme-files",
            storefrontId,
            themeId,
            "rollback-preview",
          ],
        });
      } else {
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.all(),
        });
      }
      if (!variables.silent) toast.success(`Saved ${saved.path}`);
      // The editor shell's save boundary has already written the complete
      // workspace into the running preview and asked Vite to apply its native
      // HMR payload. Recreating the iframe here discards component state and
      // makes switching back to Design look like a page reload. Standalone
      // consumers without that boundary still need the full restart hook.
      // A Theme's own build configuration never reaches a running preview by
      // sync; saving it starts the preview again, fenced like every start.
      // With the shell's save boundary that restart is the boundary's: it
      // records the intent for every save path (undo, redo, resends too) and
      // keeps it until a start answers for the committed generation.
      if (
        !onSaveFile ||
        isThemePublicPath(saved.path)
      ) {
        onRestartPreview?.();
      }
    },
    onSettled: (_saved, error, variables) => {
      const file = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        variables.path
      ];
      // No answer came, and the store holds it as unconfirmed: whether it
      // landed is found out later, and that finding confirms only this write.
      if (error && file?.unconfirmedContent === variables.content) {
        sentWritesRef.current.lost(variables);
      } else {
        sentWritesRef.current.answered(variables);
      }
    },
    onError: (err, variables) => {
      if (isEditorWritePaused(err)) {
        useThemeWorkspaceStore
          .getState()
          .markAuthPaused(variables.path, workspaceScope);
        return;
      }
      const fileState = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        variables.path
      ];
      if (
        fileState?.saveState === "dirty" ||
        fileState?.saveState === "conflict"
      ) {
        return;
      }
      const message =
        err instanceof Error ? err.message : "Failed to save file";
      markWorkspaceError(variables.path, message, workspaceScope);
      toast.error(message);
    },
  });

  const starterBootstrapPreviewMutation = useMutation({
    mutationFn: async () => {
      const result = await previewStarterThemeWorkspace({
        data: { storefrontId, themeId },
      });
      if (!result.success) throw new Error(result.message);
      return result.data as StarterThemeBootstrapPlan;
    },
    onSuccess: (plan) => {
      setStarterBootstrapPlan(plan);
      setStarterBootstrapDialogOpen(true);
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to prepare the starter theme",
      );
    },
  });

  /**
   * The workspace's source history, and what one entry would restore.
   *
   * Both are read only while the panel is open: history is a place someone
   * goes deliberately, and the plan describes the workspace as it stands, so
   * holding a stale one would offer a rollback that no longer matches.
   */
  const revisionsQuery = useQuery({
    ...storefrontThemeFileQueries.revisions(storefrontId, themeId),
    enabled: sideView === "history",
  });
  // Two steps, because the list only exists once the panel is open: show the
  // history, then pick the revision recorded just before that file went.
  useEffect(() => {
    const request = fileHistoryRequest;
    if (!request) return;
    if (handledFileHistoryRequestRef.current === request.requestedAt) return;
    if (sideView !== "history") {
      setSideView("history");
      return;
    }
    const revisions = revisionsQuery.data?.revisions;
    if (!revisions) return;
    handledFileHistoryRequestRef.current = request.requestedAt;
    const marker = `Before deleting ${request.path}`;
    const match = revisions.find(
      (revision) => (revision.message ?? "") === marker,
    );
    // Without a match the panel still opens: the author is where the answer
    // is, which beats a click that appears to do nothing.
    if (match) setSelectedRevisionNumber(match.revisionNumber);
    useThemeWorkspaceStore.getState().clearFileHistoryRequest();
  }, [fileHistoryRequest, revisionsQuery.data, sideView]);

  const rollbackPreviewQuery = useQuery({
    ...storefrontThemeFileQueries.rollbackPreview(
      storefrontId,
      themeId,
      selectedRevisionNumber ?? 0,
    ),
    enabled: sideView === "history" && selectedRevisionNumber !== null,
  });
  /**
   * Rollback replaces every file, so an unsaved edit would be destroyed
   * without ever having been recorded anywhere. Saving first is the only way
   * back from that, so it is a precondition rather than a warning.
   */
  const rollbackBlockedReason =
    dirtyPaths.length > 0
      ? `Save your open changes first — ${dirtyPaths.length === 1 ? "1 file has" : `${dirtyPaths.length} files have`} unsaved edits that a restore would discard.`
      : null;
  const rollbackMutation = useMutation({
    mutationFn: async (revisionNumber: number) => {
      const expectedSourceGeneration =
        rollbackPreviewQuery.data?.sourceGeneration;
      if (expectedSourceGeneration === undefined) {
        throw new Error(
          "Reopen this version: its restore plan is out of date.",
        );
      }
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        rollbackStorefrontThemeRevision({
          data: {
            storefrontId,
            themeId,
            revisionNumber,
            expectedSourceGeneration,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async (data) => {
      // The workspace is now whatever the revision held, so every local draft
      // for it is stale by definition. Reloading is what makes the editor and
      // the store agree again.
      setSelectedRevisionNumber(null);
      // The rollback advanced the source generation. Without accepting it
      // here, the next save carries the old one and is refused as a remote
      // change — one this editor made itself.
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, workspaceScope);
      // A remote reload refreshes only the active file. Every other draft and
      // open model still holds the workspace from before the rollback, and a
      // later save, move or preview sync would write that back over it.
      const monaco = monacoRef.current;
      const modelFor = (path: string) =>
        monaco?.editor.getModel(
          monaco.Uri.parse(getThemeModelUri(workspaceScope, path)),
        ) ?? null;
      const { reset, drop } = planRollbackBufferReset({
        restoredFiles: data.files,
        heldPaths: [
          ...Object.keys(draftContentsRef.current),
          ...[...files, ...data.files]
            .map((file) => file.path)
            .filter((path) => modelFor(path) !== null),
        ],
      });
      for (const path of drop) {
        delete draftContentsRef.current[path];
        delete draftDirtyRef.current[path];
        delete draftRevisionRef.current[path];
        authorEditedPathsRef.current.delete(path);
      }
      for (const { path, content } of reset) {
        draftContentsRef.current[path] = content;
        draftDirtyRef.current[path] = false;
        delete draftRevisionRef.current[path];
        authorEditedPathsRef.current.delete(path);
        const model = modelFor(path);
        if (model && model.getValue() !== content) {
          suppressModelChangeRef.current = true;
          model.setValue(content);
          suppressModelChangeRef.current = false;
        }
      }
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.all(),
      });
      toast.success(
        `Restored ${data.files.length === 1 ? "1 file" : `${data.files.length} files`}. Build a preview before publishing.`,
      );
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to restore the version",
      );
    },
  });

  const legacyManifestFile = useMemo(
    () =>
      files.find(
        (file) => file.path.replace(/\\/g, "/") === "morph.theme.json",
      ) ?? null,
    [files],
  );
  // Zero-request fast check: only surface the button for sites that could have
  // build-time external images/fonts (or just prompted after import).
  const showExternalAssetsButton = useMemo(
    () =>
      externalAssetsPrompted ||
      files.some((file) => {
        const p = file.path.replace(/\\/g, "/");
        return (
          /^astro\.config\.(?:mjs|js|ts|mts)$/.test(p) ||
          (p.startsWith("scripts/") && /\.[cm]?[jt]sx?$/.test(p))
        );
      }),
    [externalAssetsPrompted, files],
  );
  const [manifestMigrationDialogOpen, setManifestMigrationDialogOpen] =
    useState(false);
  const manifestMigrationPreviewQuery = useQuery({
    ...storefrontThemeFileQueries.manifestMigrationPreview(
      storefrontId,
      themeId,
    ),
    enabled: legacyManifestFile !== null,
  });
  const manifestMigrationMutation = useMutation({
    mutationFn: async () => {
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        applyThemeManifestMigrationServerFn({
          data: { storefrontId, themeId },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async (data) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, workspaceScope);
      const manifestPath = legacyManifestFile?.path ?? "morph.theme.json";
      const fallbackPath = files.find(
        (file) => file.path !== manifestPath,
      )?.path;
      setOpenTabs((current) => {
        const next = current.filter((path) => path !== manifestPath);
        return next.length > 0 ? next : fallbackPath ? [fallbackPath] : [];
      });
      setActiveFilePath((current) =>
        current === manifestPath ? (fallbackPath ?? "") : current,
      );
      setManifestMigrationDialogOpen(false);
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.manifestMigrationPreview(
          storefrontId,
          themeId,
        ).queryKey,
      });
      appendOutput(
        data.status === "applied"
          ? "Removed the legacy morph.theme.json manifest through the server-owned migration."
          : "The legacy morph.theme.json manifest was already removed.",
      );
      toast.success(
        data.status === "applied"
          ? "Legacy theme manifest removed"
          : "Legacy theme manifest is already removed",
      );
      onRestartPreview?.();
    },
    onError: (error) => {
      appendOutput(
        `Legacy manifest migration failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to remove the legacy theme manifest",
      );
    },
  });

  const openManifestMigration = useCallback(async () => {
    if (dirtyPaths.length > 0) {
      toast.error(
        "Save or discard unsaved files before removing the legacy manifest.",
      );
      return;
    }
    const preview = await manifestMigrationPreviewQuery.refetch();
    if (preview.error) {
      toast.error(
        preview.error instanceof Error
          ? preview.error.message
          : "Failed to check legacy manifest migration",
      );
      return;
    }
    setManifestMigrationDialogOpen(true);
  }, [dirtyPaths.length, manifestMigrationPreviewQuery]);

  const starterBootstrapApplyMutation = useMutation({
    mutationFn: async (expectedSourceGeneration: number) => {
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        applyStarterThemeWorkspace({
          data: {
            storefrontId,
            themeId,
            expectedSourceGeneration,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async (data) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, workspaceScope);
      suppressModelChangeRef.current = true;
      for (const saved of data.files) {
        markWorkspaceSaved(saved, workspaceScope);
        draftContentsRef.current[saved.path] = saved.content;
        draftDirtyRef.current[saved.path] = false;
        delete draftRevisionRef.current[saved.path];
        authorEditedPathsRef.current.delete(saved.path);
        for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
          const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
          if (
            modelPath === saved.path ||
            modelPath.endsWith("/" + saved.path)
          ) {
            model.setValue?.(saved.content);
          }
        }
      }
      suppressModelChangeRef.current = false;
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      setStarterBootstrapDialogOpen(false);
      setStarterBootstrapPlan(null);
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      appendOutput(
        data.changed
          ? "Applied TanStack Start starter template to the theme workspace."
          : "TanStack Start starter template is already up to date.",
      );
      toast.success(
        data.changed
          ? "TanStack Start starter template applied"
          : "Starter template is already up to date",
      );
      onRestartPreview?.();
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to apply the starter theme",
      );
    },
  });

  const openStarterBootstrap = useCallback(() => {
    if (dirtyPaths.length > 0) {
      toast.error(
        "Save or discard unsaved files before applying the starter template.",
      );
      return;
    }
    starterBootstrapPreviewMutation.mutate();
  }, [dirtyPaths.length, starterBootstrapPreviewMutation]);

  const deleteMutation = useMutation({
    mutationFn: async ({
      path,
      expectedFileId,
      expectedVersion,
    }: {
      path: string;
      expectedFileId: string;
      expectedVersion: number;
    }) => {
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        deleteStorefrontThemeFile({
          data: {
            storefrontId,
            themeId,
            path,
            expectedFileId,
            expectedVersion,
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async ({ path, sourceGeneration }) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(sourceGeneration, workspaceScope);
      const nextTabs = openTabs.filter((tabPath) => tabPath !== path);
      delete draftContentsRef.current[path];
      delete draftDirtyRef.current[path];
      delete draftRevisionRef.current[path];
      authorEditedPathsRef.current.delete(path);
      discardWorkspaceLocal(path, workspaceScope);
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
        const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
        if (modelPath === path || modelPath.endsWith("/" + path))
          model.dispose?.();
      }
      setOpenTabs(nextTabs);
      if (activeFilePath === path)
        setActiveFilePath(nextTabs[nextTabs.length - 1] ?? "");
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      toast.success("Deleted " + path);
      // A component's `.fields.ts` changes only how that component is marked
      // for editing. Re-sending the component without it re-marks it from its
      // own declaration or the inference rule, at once, instead of restarting
      // the whole preview. Anything else deleted still restarts it.
      const component = contentFieldsComponentPath(
        path,
        files.map((file) => file.path),
      );
      if (component && onPreviewFilesChange) {
        onPreviewFilesChange(
          files
            .filter((file) => file.path !== path)
            .map((file) => ({
              path: file.path,
              content: getCurrentEditorContent(file.path),
            })),
          { resend: [component] },
        );
      } else {
        onRestartPreview?.();
      }
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Failed to delete file",
      ),
  });

  /**
   * Writes binary files one at a time, each naming the source generation the
   * one before it left: a new file expects nothing at its path, a
   * replacement names the file it replaces by id and version. Stops at the
   * first refusal, whose reason is the server's, and keeps what was written.
   */
  const binaryWriteMutation = useMutation({
    mutationFn: async (
      writes: ReadonlyArray<{
        path: string;
        bytes: File;
        replacing: StorefrontThemeBinaryFileDTO | null;
      }>,
    ): Promise<{ written: string[]; error: string | null }> => {
      const written: string[] = [];
      try {
        for (const write of writes) {
          // Checked here only to answer sooner; the server decides.
          const problem = checkPublicFileWrite({
            path: write.path,
            size: write.bytes.size,
            replacing: write.replacing !== null,
            existingPaths: new Set([
              ...binaryFileByPath.keys(),
              ...files.map((file) => file.path),
            ]),
          });
          if (problem) throw new Error(problem);
          // An HTTP route rather than a server function: its refusal is
          // read from the endpoint's own 401/403 contract.
          const result = await sendEditorWrite(
            workspaceScope,
            "theme",
            () =>
              writeThemeBinaryFile({
                storefrontId,
                themeId,
                path: write.path,
                bytes: write.bytes,
                expectedSourceGeneration: useThemeWorkspaceStore
                  .getState()
                  .getAcceptedSourceGeneration(workspaceScope),
                precondition: write.replacing
                  ? {
                      expectedFileId: write.replacing.id,
                      expectedVersion: write.replacing.version,
                    }
                  : { expectMissing: true },
              }),
            { refusalOfResult: refusalOfThemeBinaryWrite },
          );
          if (!result.ok) throw new Error(result.message);
          useThemeWorkspaceStore
            .getState()
            .acceptRemoteGeneration(result.sourceGeneration, workspaceScope);
          written.push(write.path);
        }
      } catch (error) {
        return {
          written,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return { written, error: null };
    },
    onSuccess: async ({ written, error }) => {
      // Refreshed whatever happened: a refusal may be a newer workspace,
      // and anything written before it is real.
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      if (written.length > 0) {
        const last = written[written.length - 1]!;
        setOpenTabs((prev) => (prev.includes(last) ? prev : [...prev, last]));
        setActiveFilePath(last);
        toast.success(
          written.length === 1
            ? `Saved ${last}`
            : `Saved ${written.length} files`,
        );
        onRestartPreview?.();
      }
      if (error) toast.error(error);
    },
  });

  /**
   * Places binary files at new paths and keeps the sources: what a move
   * review offers instead of moving, so the old URLs keep working until
   * their references are updated and the old files deleted.
   */
  /** A library asset being copied into public/, while its path is chosen. */
  const [copyingAsset, setCopyingAsset] = useState<SelectedAsset | null>(null);

  /**
   * Copies a library asset into public/ as the Theme's own file. The server
   * reads the bytes from the library; the editor names the asset and path.
   */
  const copyAssetMutation = useMutation({
    mutationFn: async ({
      asset,
      path,
    }: {
      asset: SelectedAsset;
      path: string;
    }) => {
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        copyAssetToThemePublic({
          data: {
            storefrontId,
            themeId,
            assetId: asset.id,
            path,
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async (data, { asset, path }) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, workspaceScope);
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      toast.success(
        `Copied ${asset.name} to ${path}; use it as ${themePublicUrlPath(path)}`,
      );
      onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Failed to copy the asset",
      ),
  });

  const binaryCopyMutation = useMutation({
    mutationFn: async ({
      copies,
      publicUrlRewrite,
    }: {
      copies: ReadonlyArray<{ from: string; to: string }>;
      publicUrlRewrite?: PublicUrlRewriteRequest;
    }) => {
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        saveStorefrontThemeFilesBatch({
          data: {
            storefrontId,
            themeId,
            files: [],
            deletions: [],
            binaryCopies: copies.map((copy) => {
              const binary = binaryFileByPath.get(copy.from);
              if (!binary) {
                throw new Error(`${copy.from} is no longer in the workspace.`);
              }
              return {
                ...copy,
                expectedFileId: binary.id,
                expectedVersion: binary.version,
              };
            }),
            ...(publicUrlRewrite ? { publicUrlRewrite } : {}),
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
            createRevision: true,
            revisionMessage:
              copies.length === 1
                ? `Copy ${copies[0]!.from} to ${copies[0]!.to}`
                : `Copy ${copies.length} files`,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return result.data;
    },
    onSuccess: async (data, { copies, publicUrlRewrite }) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, workspaceScope);
      // Files whose URL references the server rewrote. None held a draft
      // naming the URLs — the review stops the rewrite if one did — so the
      // saved content replaces what the editor shows.
      for (const saved of data.files ?? []) {
        if (draftDirtyRef.current[saved.path]) continue;
        suppressModelChangeRef.current = true;
        for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
          const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
          if (
            modelPath === saved.path ||
            modelPath.endsWith("/" + saved.path)
          ) {
            model.setValue?.(saved.content);
          }
        }
        suppressModelChangeRef.current = false;
        draftContentsRef.current[saved.path] = saved.content;
        draftDirtyRef.current[saved.path] = false;
        delete draftRevisionRef.current[saved.path];
        authorEditedPathsRef.current.delete(saved.path);
        markWorkspaceSaved(saved, workspaceScope);
      }
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      const rewritten = publicUrlRewrite?.expected.rewriteCount ?? 0;
      toast.success(
        `Copied ${copies.length} file${copies.length === 1 ? "" : "s"}; ${rewritten > 0 ? `updated ${rewritten} URL reference${rewritten === 1 ? "" : "s"}, and ` : ""}the old URLs still work.`,
      );
      onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Failed to copy"),
  });

  const deleteFolderMutation = useMutation({
    mutationFn: async (folderPath: string) => {
      const folderPrefix = `${folderPath}/`;
      const filesToDelete = files.filter((file) =>
        file.path.startsWith(folderPrefix),
      );
      const workspaceFiles = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const sourceDeletions = filesToDelete.map((file) => {
        const workspaceFile = workspaceFiles[file.path];
        if (!workspaceFile?.serverExists || !workspaceFile.serverFileId) {
          throw new Error(`File "${file.path}" is not available for deletion.`);
        }
        return {
          path: file.path,
          expectedFileId: workspaceFile.serverFileId,
          expectedVersion: workspaceFile.serverVersion ?? file.version,
        };
      });

      // The folder's binary files go in the same batch: a folder deleted
      // around its images would stay, holding only them.
      const deletions = [
        ...sourceDeletions,
        ...binaryFilesUnder([folderPath]).map((binary) => ({
          path: binary.path,
          expectedFileId: binary.id,
          expectedVersion: binary.version,
        })),
        ...textBlobFilesUnder([folderPath]).map((blob) => ({
          path: blob.path,
          expectedFileId: blob.id,
          expectedVersion: blob.version,
        })),
      ];
      if (deletions.length === 0) {
        return {
          folderPath,
          deletedPaths: [] as string[],
          sourceGeneration: undefined as number | undefined,
        };
      }

      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        saveStorefrontThemeFilesBatch({
          data: {
            storefrontId,
            themeId,
            files: [],
            deletions,
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
            createRevision: true,
            revisionMessage: `Delete folder ${folderPath}`,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return {
        folderPath,
        deletedPaths: deletions.map((deletion) => deletion.path),
        sourceGeneration: result.data.sourceGeneration,
      };
    },
    onSuccess: async ({ folderPath, deletedPaths, sourceGeneration }) => {
      if (sourceGeneration !== undefined) {
        useThemeWorkspaceStore
          .getState()
          .acceptRemoteGeneration(sourceGeneration, workspaceScope);
      }

      if (deletedPaths.length > 0) {
        const deletedPathSet = new Set(deletedPaths);
        const nextTabs = openTabs.filter((path) => !deletedPathSet.has(path));
        for (const path of deletedPaths) {
          delete draftContentsRef.current[path];
          delete draftDirtyRef.current[path];
          delete draftRevisionRef.current[path];
          authorEditedPathsRef.current.delete(path);
          discardWorkspaceLocal(path, workspaceScope);
        }
        syncCombinedDirtyPaths(
          useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
        );
        for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
          const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
          if (
            deletedPaths.some(
              (path) => modelPath === path || modelPath.endsWith("/" + path),
            )
          ) {
            model.dispose?.();
          }
        }
        setOpenTabs(nextTabs);
        if (deletedPathSet.has(activeFilePath)) {
          setActiveFilePath(nextTabs[nextTabs.length - 1] ?? "");
        }
      }

      setPendingFolders((current) =>
        removePendingFolderPaths(current, folderPath),
      );
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      toast.success(`Deleted folder ${folderPath}`);
      if (deletedPaths.length > 0) onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Failed to delete folder",
      ),
  });

  /**
   * The batch a move writes: source files moved with their importers
   * rewritten, and binary files moved by reference. Built again at submit,
   * and when a move that changes `public/` URLs is reviewed, so the review
   * describes the very batch the author confirms.
   */
  const buildMoveBatch = (
    moves: ReadonlyArray<{ from: string; to: string }>,
  ) => {
    const workspaceFiles = useThemeWorkspaceStore
      .getState()
      .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
    // A move must rewrite the newest editor buffer, not an older server
    // snapshot, or it can save an import graph that no longer matches what
    // the author sees in Monaco.
    const planInputs = new Map(
      files.map((file) => [
        file.path,
        draftContentsRef.current[file.path] ??
          workspaceFiles[file.path]?.localContent ??
          file.content,
      ]),
    );
    // Binary files move by reference — a copy at the new path and the
    // source's deletion — in the same batch as the source files moving.
    const binaryMoves = moves.filter((move) => binaryFileByPath.has(move.from));
    const sourceMoves = moves.filter(
      (move) => !binaryFileByPath.has(move.from),
    );
    const plan: ReturnType<typeof planThemeFileMove> =
      sourceMoves.length > 0
        ? planThemeFileMove(
            [...planInputs].map(([path, content]) => ({ path, content })),
            sourceMoves,
            // Which moved files are pages whose Documents move with them.
            { framework },
          )
        : {
            ok: true,
            writes: [],
            deletions: [],
            rewrites: [],
            routePathMoves: [],
          };
    if (!plan.ok) throw new Error(plan.reason);

    const byPath = new Map(files.map((file) => [file.path, file]));
    const sourceDeletions = plan.deletions.map((path) => {
      const file = byPath.get(path);
      if (!file) throw new Error(`${path} is no longer in the workspace.`);
      return {
        path,
        expectedFileId: file.id,
        expectedVersion: file.version,
      };
    });

    const binaryReferences = binaryMoves.map((move) => {
      const binary = binaryFileByPath.get(move.from);
      if (!binary)
        throw new Error(`${move.from} is no longer in the workspace.`);
      return { move, binary };
    });
    const deletions = [
      ...sourceDeletions,
      ...binaryReferences.map(({ move, binary }) => ({
        path: move.from,
        expectedFileId: binary.id,
        expectedVersion: binary.version,
      })),
    ];

    // Each write states what it expects to find. An importer being
    // rewritten must still be the version this plan was made from, and
    // the destination must still be free — otherwise a move made while
    // someone else was editing would quietly discard their work.
    const batchFiles = plan.writes.map((file) => {
      const existing = byPath.get(file.path);
      return existing
        ? {
            path: file.path,
            content: file.content,
            mimeType: existing.mimeType,
            expectedFileId: existing.id,
            expectedVersion: existing.version,
          }
        : {
            path: file.path,
            content: file.content,
            mimeType:
              byPath.get(
                plan.deletions.find(
                  (from) =>
                    from.slice(from.lastIndexOf("/") + 1) ===
                    file.path.slice(file.path.lastIndexOf("/") + 1),
                ) ?? "",
              )?.mimeType ?? "text/typescript",
            expectMissing: true,
          };
    });
    const binaryCopies = binaryReferences.map(({ move, binary }) => ({
      from: move.from,
      to: move.to,
      expectedFileId: binary.id,
      expectedVersion: binary.version,
    }));
    return {
      plan,
      planInputs,
      files: batchFiles,
      deletions,
      routePathMoves: plan.routePathMoves,
      binaryCopies,
      binaryMoves,
    };
  };

  const moveMutation = useMutation({
    mutationFn: async ({
      moves,
      publicUrlRewrite,
    }: {
      moves: ReadonlyArray<{ from: string; to: string }>;
      publicUrlRewrite?: PublicUrlRewriteRequest;
    }) => {
      const batch = buildMoveBatch(moves);
      const { plan, planInputs } = batch;
      // One batch: the writes at the new paths and the removals at the old ones
      // land together or not at all. Two calls would leave the Theme with
      // duplicates, or with nothing, for as long as the gap lasted. URL
      // references the author chose to update are planned again by the
      // server and written in the same batch.
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        saveStorefrontThemeFilesBatch({
          data: {
            storefrontId,
            themeId,
            files: batch.files,
            deletions: batch.deletions,
            routePathMoves: batch.routePathMoves,
            ...(batch.binaryCopies.length > 0
              ? { binaryCopies: batch.binaryCopies }
              : {}),
            ...(publicUrlRewrite ? { publicUrlRewrite } : {}),
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
            createRevision: true,
            revisionMessage:
              moves.length === 1
                ? `Move ${moves[0].from} to ${moves[0].to}`
                : `Move ${moves.length} files`,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return {
        ...result.data,
        plan,
        moves,
        planInputs,
        urlRewriteCount: publicUrlRewrite?.expected.rewriteCount ?? 0,
      };
    },
    onSuccess: async ({
      sourceGeneration,
      plan,
      moves,
      planInputs,
      urlRewriteCount,
      files: savedFiles = [],
    }: {
      sourceGeneration: number;
      plan: Extract<ReturnType<typeof planThemeFileMove>, { ok: true }>;
      moves: ReadonlyArray<{ from: string; to: string }>;
      planInputs: ReadonlyMap<string, string>;
      urlRewriteCount: number;
      files: StorefrontThemeFileDTO[];
    }) => {
      // Notify the shell at the transaction boundary, before local store or
      // query updates can replace the route's old source path.
      onThemeFilesMoved?.(moves);
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(sourceGeneration, workspaceScope);

      // The plan was made from these buffers and the batch saved their
      // rewrites, so a buffer still equal to its plan input is older than
      // what landed. Only one edited while the move was in flight is newer;
      // keeping any other would put the pre-move route path and imports back
      // in the editor, one save away from undoing the move.
      const draftNewerThanPlan = (path: string) => {
        const draft = draftContentsRef.current[path];
        return draft !== undefined && draft !== planInputs.get(path)
          ? draft
          : undefined;
      };
      const moved = new Map(moves.map((move) => [move.from, move.to]));
      const movedDrafts = new Map<string, string>();
      for (const [from, to] of moved) {
        // The editor's own state is keyed by path, so anything remembering the
        // old one now points at a file that does not exist.
        const draft = draftNewerThanPlan(from);
        if (draft !== undefined) movedDrafts.set(to, draft);
        delete draftContentsRef.current[from];
        delete draftDirtyRef.current[from];
        delete draftRevisionRef.current[from];
        authorEditedPathsRef.current.delete(from);
        discardWorkspaceLocal(from, workspaceScope);
        for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
          const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
          if (modelPath === from || modelPath.endsWith("/" + from)) {
            model.dispose?.();
          }
        }
      }

      // The batch also rewrites importers that stayed at the same path. Update
      // their existing Monaco models immediately; the query refresh alone
      // cannot do this because model registration intentionally preserves the
      // current buffer for normal edits.
      for (const saved of savedFiles) {
        const currentDraft =
          draftNewerThanPlan(saved.path) ?? movedDrafts.get(saved.path);
        if (currentDraft !== undefined) {
          draftContentsRef.current[saved.path] = currentDraft;
        }
        const hasNewerDraft =
          currentDraft !== undefined && currentDraft !== saved.content;
        if (!hasNewerDraft) {
          suppressModelChangeRef.current = true;
          for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
            const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
            if (
              modelPath === saved.path ||
              modelPath.endsWith("/" + saved.path)
            ) {
              model.setValue?.(saved.content);
            }
          }
          suppressModelChangeRef.current = false;
          draftContentsRef.current[saved.path] = saved.content;
          draftDirtyRef.current[saved.path] = false;
          delete draftRevisionRef.current[saved.path];
          authorEditedPathsRef.current.delete(saved.path);
        } else {
          draftDirtyRef.current[saved.path] = true;
        }
        markWorkspaceSaved(saved, workspaceScope);
      }
      setOpenTabs((tabs) => tabs.map((tab) => moved.get(tab) ?? tab));
      setActiveFilePath((current) => moved.get(current) ?? current);
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      const updated = [
        plan.rewrites.length > 0
          ? `${plan.rewrites.length} import${plan.rewrites.length === 1 ? "" : "s"}`
          : null,
        urlRewriteCount > 0
          ? `${urlRewriteCount} URL reference${urlRewriteCount === 1 ? "" : "s"}`
          : null,
      ].filter(Boolean);
      toast.success(
        `Moved ${moves.length === 1 ? moves[0].to : `${moves.length} files`}${updated.length > 0 ? `; updated ${updated.join(" and ")}` : ""}`,
      );
      onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Failed to move file",
      ),
  });

  const copyMutation = useMutation({
    mutationFn: async ({
      paths,
      destinationFolder,
    }: {
      paths: readonly string[];
      destinationFolder: string;
    }) => {
      const plan = planThemeFileCopies({
        files: files.map((file) => ({
          path: file.path,
          content: getCurrentEditorContent(file.path),
          mimeType: file.mimeType,
        })),
        binaryPaths: binaryFiles.map((file) => file.path),
        selectedPaths: paths,
        destinationFolder,
        pendingFolders,
      });
      if (!plan.ok) throw new Error(plan.reason);
      if (plan.files.length === 0 && plan.binaryCopies.length === 0) {
        return { plan, result: null };
      }
      const result = await sendEditorWrite(workspaceScope, "theme", () =>
        saveStorefrontThemeFilesBatch({
          data: {
            storefrontId,
            themeId,
            files: plan.files.map((file) => ({
              path: file.path,
              content: file.content,
              mimeType: file.mimeType,
              expectMissing: true,
            })),
            deletions: [],
            ...(plan.binaryCopies.length > 0
              ? {
                  binaryCopies: plan.binaryCopies.map((copy) => {
                    const binary = binaryFileByPath.get(copy.from);
                    if (!binary) {
                      throw new Error(
                        `${copy.from} is no longer in the workspace.`,
                      );
                    }
                    return {
                      ...copy,
                      expectedFileId: binary.id,
                      expectedVersion: binary.version,
                    };
                  }),
                }
              : {}),
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
            createRevision: true,
            revisionMessage: `Copy ${paths.length === 1 ? paths[0] : `${paths.length} items`}`,
          },
        }),
      );
      if (!result.success) throw new Error(result.message);
      return { plan, result: result.data };
    },
    onSuccess: async ({ plan, result }) => {
      if (result) {
        useThemeWorkspaceStore
          .getState()
          .acceptRemoteGeneration(result.sourceGeneration, workspaceScope);
        for (const saved of result.files ?? []) {
          markWorkspaceSaved(saved, workspaceScope);
        }
      }
      setPendingFolders((current) => [
        ...current,
        ...plan.createdFolders.filter((path) => !current.includes(path)),
      ]);
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(storefrontId, themeId)
          .queryKey,
      });
      const createdCount =
        plan.files.length +
        plan.binaryCopies.length +
        plan.createdFolders.length;
      appendOutput(
        `Copied ${createdCount} workspace item${createdCount === 1 ? "" : "s"}.`,
      );
      toast.success(
        `Pasted ${createdCount} item${createdCount === 1 ? "" : "s"}`,
      );
      onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Failed to paste"),
  });

  const createMutation = useMutation({
    mutationFn: async ({
      path,
      content,
      mimeType,
      companions = [],
      operation,
    }: NewThemeFile & {
      companions?: readonly NewThemeFile[];
      /**
       * The restore command declares itself, so the server resolves the
       * Starter file for the path and holds it to the Starter write rule
       * instead of inferring a restore from the bytes.
       */
      operation?: "restore-starter-file";
    }) => {
      // `expectMissing` is the create precondition: the write is refused if the
      // path already exists, so creating can never overwrite existing work.
      if (companions.length > 0) {
        // A component and its `<Name>.fields.ts` land together or not at all,
        // so neither can exist without the other's declaration.
        const res = await sendEditorWrite(workspaceScope, "theme", () =>
          saveStorefrontThemeFilesBatch({
            data: {
              storefrontId,
              themeId,
              files: [{ path, content, mimeType }, ...companions].map(
                (file) => ({ ...file, expectMissing: true }),
              ),
              deletions: [],
              expectedSourceGeneration: useThemeWorkspaceStore
                .getState()
                .getAcceptedSourceGeneration(workspaceScope),
            },
          }),
        );
        if (!res.success) throw new Error(res.message);
        const files = res.data.files ?? [];
        const saved = files.find((file) => file.path === path);
        if (!saved) throw new Error(`${path} was not saved.`);
        return {
          saved,
          savedCompanions: files.filter((file) => file.path !== path),
          sourceGeneration: res.data.sourceGeneration,
        };
      }
      const res = await sendEditorWrite(workspaceScope, "theme", () =>
        isEditablePublicTextPath(path) ? writeThemePublicTextFile({
          storefrontId, themeId, path, content,
          precondition: { expectMissing: true },
          expectedSourceGeneration: useThemeWorkspaceStore.getState().getAcceptedSourceGeneration(workspaceScope),
        }) : saveStorefrontThemeFile({
          data: {
            storefrontId,
            themeId,
            path,
            content,
            mimeType,
            expectMissing: true,
            expectedSourceGeneration: useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope),
            ...(operation ? { operation } : {}),
          },
        }),
      );
      if (!res.success) throw new Error(res.message);
      return {
        saved: res.data,
        savedCompanions: [],
        sourceGeneration: res.data?.sourceGeneration,
      };
    },
    onSuccess: async ({ saved, savedCompanions, sourceGeneration }) => {
      if (!saved) return;
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.all(),
      });
      // The old tree omits a just-created binary file. Publish its editor
      // baseline only after the refreshed tree includes the bytes reference,
      // so source-only hydration cannot classify it as remotely deleted.
      markWorkspaceSaved(saved, workspaceScope, sourceGeneration);
      for (const companion of savedCompanions) {
        markWorkspaceSaved(companion, workspaceScope, sourceGeneration);
      }
      if (isEditablePublicTextPath(saved.path)) {
        setOpenedPublicText((previous) => ({ ...previous, [saved.path]: saved }));
      }
      setCreatingInFolder(null);
      setNewFilePath("");
      setCreatingFolderIn(null);
      setNewFolderName("");
      setActiveFilePath(saved.path);
      setOpenTabs((prev) =>
        prev.includes(saved.path) ? prev : [...prev, saved.path],
      );
      toast.success(
        `Created ${[saved, ...savedCompanions].map((file) => file.path).join(" and ")}`,
      );
      onRestartPreview?.();
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Failed to create file",
      ),
  });

  const startCreatingIn = useCallback((folderPath: string) => {
    setCreatingFolderIn(null);
    setNewFolderName("");
    setRenamingPath(null);
    setRenameName("");
    renameJustStartedRef.current = false;
    // A folder's menu opens it; the toolbar, at the root, does not.
    createJustStartedRef.current = Boolean(folderPath);
    setCreatingInFolder(folderPath);
    setNewFilePath(folderPath ? `${folderPath}/` : "");
    if (folderPath) {
      setCollapsedFolders((prev) => ({ ...prev, [folderPath]: false }));
    }
  }, []);

  const startCreatingFolder = useCallback((parentPath: string) => {
    setCreatingInFolder(null);
    setNewFilePath("");
    setRenamingPath(null);
    setRenameName("");
    renameJustStartedRef.current = false;
    createJustStartedRef.current = Boolean(parentPath);
    setCreatingFolderIn(parentPath);
    setNewFolderName("");
    if (parentPath) {
      setCollapsedFolders((prev) => ({ ...prev, [parentPath]: false }));
    }
  }, []);

  const startRenamingFile = useCallback((path: string) => {
    setCreatingInFolder(null);
    setNewFilePath("");
    setCreatingFolderIn(null);
    setNewFolderName("");
    setRenamingPath(path);
    setRenameName(path.slice(path.lastIndexOf("/") + 1));
    // Radix restores focus to the context-menu trigger as it closes. The
    // first blur belongs to that hand-off, not to the user's rename action.
    renameJustStartedRef.current = true;
  }, []);

  const submitNewFile = useCallback(() => {
    if (createMutation.isPending) return;
    const prepared = prepareNewThemeFile(
      newFilePath,
      [...files.map((file) => file.path), ...binaryFileByPath.keys()],
      { framework },
    );
    if (!prepared.ok) {
      toast.error(prepared.message);
      return;
    }
    createMutation.mutate({
      path: prepared.path,
      content: prepared.content,
      mimeType: prepared.mimeType,
      companions: prepared.companions,
    });
  }, [createMutation, files, binaryFileByPath, framework, newFilePath]);

  const submitNewFolder = useCallback(() => {
    if (createMutation.isPending) return;
    if (creatingFolderIn === null) return;
    const prepared = prepareNewThemeFolder(
      newFolderName,
      creatingFolderIn,
      files.map((file) => file.path),
      pendingFolders,
    );
    if (!prepared.ok) {
      toast.error(prepared.message);
      return;
    }
    setPendingFolders((current) =>
      current.includes(prepared.path) ? current : [...current, prepared.path],
    );
    setCollapsedFolders((prev) => ({ ...prev, [prepared.path]: false }));
    setCreatingFolderIn(null);
    setNewFolderName("");
  }, [
    createMutation.isPending,
    creatingFolderIn,
    files,
    newFolderName,
    pendingFolders,
  ]);

  /** Theme source as the editor holds it, including unsaved drafts. */
  const currentSourceTexts = () =>
    files.map((file) => ({
      path: file.path,
      content: getCurrentEditorContent(file.path) ?? file.content,
    }));

  /** What removing or moving these binary files does to their URLs. */
  const reviewPublicUrls = (
    changes: ReadonlyArray<{ from: string; to: string | null }>,
  ): PublicUrlReviewState => ({
    changes,
    scan: scanPublicUrlReferences(
      currentSourceTexts(),
      changes.map((change) => change.from),
    ),
  });

  /**
   * Every move goes through here. One that carries a binary file changes a
   * URL the storefront serves, so it is held for review first — what
   * changes, what names it — with copying as the safer choice. A move of
   * source files alone goes straight through, as it always has.
   */
  const requestMove = (
    moves: ReadonlyArray<{ from: string; to: string }>,
    onDone?: () => void,
  ) => {
    const binaryMoves = moves.filter((move) => binaryFileByPath.has(move.from));
    if (binaryMoves.length === 0) {
      moveMutation.mutate({ moves }, { onSuccess: () => onDone?.() });
      return;
    }
    // A src/ binary file is not moved or renamed yet: its importers would
    // have to be rewritten with it, which nothing here does.
    const fromSource = binaryMoves.find((move) =>
      isThemeSourceAssetPath(move.from),
    );
    if (fromSource) {
      toast.error(
        `${fromSource.from} cannot be moved or renamed yet; upload it again under the new name and update its imports.`,
      );
      return;
    }
    const outside = binaryMoves.find((move) => !move.to.startsWith("public/"));
    if (outside) {
      toast.error(`${outside.from} can only move within public/.`);
      return;
    }
    let batch: ReturnType<typeof buildMoveBatch>;
    try {
      batch = buildMoveBatch(moves);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Cannot move");
      return;
    }
    // The saved source, as the server will read it, and the drafts that
    // differ from it.
    const workspaceFiles = useThemeWorkspaceStore
      .getState()
      .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
    const saved = files.map((file) => {
      const state = workspaceFiles[file.path];
      return state?.serverExists && state.serverFileId
        ? {
            id: state.serverFileId,
            path: file.path,
            content: state.serverContent,
            version: state.serverVersion ?? file.version,
            mimeType: file.mimeType,
          }
        : {
            id: file.id,
            path: file.path,
            content: file.content,
            version: file.version,
            mimeType: file.mimeType,
          };
    });
    const drafts = new Map<string, string>();
    for (const file of saved) {
      const current = getCurrentEditorContent(file.path);
      if (current !== file.content) drafts.set(file.path, current);
    }
    const planned = reviewPublicUrlMove({
      saved,
      drafts,
      files: batch.files,
      deletions: batch.deletions,
      binaryMoves: batch.binaryMoves,
    });
    setBinaryMoveReview({
      moves,
      binaryMoves,
      movesSource: binaryMoves.length !== moves.length,
      rewrite: planned.rewrite,
      review: reviewPublicUrls(planned.changes),
      acknowledged: false,
      onDone,
    });
  };

  const submitRename = useCallback(() => {
    if (moveMutation.isPending || renamingPath === null) return;
    const prepared = prepareThemeFileRename(renameName, renamingPath, [
      ...files.map((file) => file.path),
      ...binaryFiles.map((file) => file.path),
      ...textBlobFiles.map((file) => file.path),
    ]);
    if (!prepared.ok) {
      toast.error(prepared.message);
      return;
    }
    renameJustStartedRef.current = false;
    if (prepared.path === renamingPath) {
      setRenamingPath(null);
      setRenameName("");
      return;
    }

    requestMove([{ from: renamingPath, to: prepared.path }], () => {
      setRenamingPath(null);
      setRenameName("");
    });
  }, [binaryFiles, textBlobFiles, files, moveMutation, renameName, renamingPath, requestMove]);

  const handleDuplicateFile = useCallback(
    (path: string) => {
      if (createMutation.isPending) return;
      const prepared = prepareDuplicateThemeFile(
        path,
        files.map((file) => file.path),
      );
      if (!prepared.ok) {
        toast.error(prepared.message);
        return;
      }
      // Match VS Code's duplicate behavior by copying the current editor
      // buffer when this is the active file, including an unsaved draft.
      const source =
        getCurrentEditorContent(path) ??
        files.find((file) => file.path === path)?.content;
      if (source === undefined) {
        toast.error(`${path} is no longer in the workspace.`);
        return;
      }
      createMutation.mutate({
        path: prepared.path,
        content: source,
        mimeType: prepared.mimeType,
      });
    },
    [createMutation, files, getCurrentEditorContent],
  );

  const handleContentChange = (value?: string) => {
    if (value === undefined) return;
    if (suppressModelChangeRef.current) return;
    if (activeFileIsGenerated) return;
    onAuthorInput?.();

    const path = activeFilePath;
    authorEditedPathsRef.current.add(path);
    draftContentsRef.current[path] = value;
    draftRevisionRef.current[path] = (draftRevisionRef.current[path] ?? 0) + 1;
    const isDirty = value !== getFileBaseline(path);
    const wasDirty =
      draftDirtyRef.current[path] ??
      Boolean(useThemeWorkspaceStore.getState().files[path]?.dirty);

    // Monaco owns the transient buffer. Keep the global workspace untouched
    // until Save; only the semantic dirty-path summary is updated here.
    if (isDirty !== wasDirty) {
      draftDirtyRef.current[path] = isDirty;
      syncCombinedDirtyPaths(
        useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
      );
    }
    if (previewDraftTimerRef.current) {
      clearTimeout(previewDraftTimerRef.current);
    }
    const existingLocalDraftTimer = localDraftTimersRef.current.get(path);
    if (existingLocalDraftTimer) {
      clearTimeout(existingLocalDraftTimer);
      localDraftTimersRef.current.delete(path);
    }
    if (isDirty) {
      const baseVersion =
        files.find((file) => file.path === path)?.version ?? null;
      localDraftTimersRef.current.set(
        path,
        setTimeout(() => {
          localDraftTimersRef.current.delete(path);
          void saveLocalCodeDraft({
            storefrontId,
            themeId,
            path,
            content: value,
            baseGeneration: baseVersion,
            savedAt: Date.now(),
          });
        }, 300),
      );
    } else {
      void clearLocalCodeDraft(storefrontId, themeId, path);
    }
    previewDraftTimerRef.current = setTimeout(() => {
      previewDraftTimerRef.current = null;
      onPreviewFilesChange?.(
        files.map((file) => ({
          path: file.path,
          content: getCurrentEditorContent(file.path),
        })),
      );
    }, 120);

    const existingAutoSave = autoSaveTimersRef.current.get(path);
    if (existingAutoSave) clearTimeout(existingAutoSave);
    if (
      isDirty &&
      !externalConflictFiles?.[path] &&
      !hasUnconfirmedSave(workspaceScope) &&
      !isHeldFromAutoSave(workspaceScope, path)
    ) {
      autoSaveTimersRef.current.set(
        path,
        setTimeout(() => {
          autoSaveTimersRef.current.delete(path);
          void autoSaveFileRef.current?.(path);
        }, 700),
      );
    } else {
      autoSaveTimersRef.current.delete(path);
    }
    if (routeDiagnosticsTimerRef.current) {
      clearTimeout(routeDiagnosticsTimerRef.current);
    }
    routeDiagnosticsTimerRef.current = setTimeout(
      () => setRouteDiagnosticsRevision((current) => current + 1),
      150,
    );
    if (sideView === "search") {
      if (searchRevisionTimerRef.current) {
        clearTimeout(searchRevisionTimerRef.current);
      }
      searchRevisionTimerRef.current = setTimeout(
        () => setSearchRevision((current) => current + 1),
        150,
      );
    }
  };

  useEffect(
    () => () => {
      if (previewDraftTimerRef.current) {
        clearTimeout(previewDraftTimerRef.current);
      }
      for (const timer of autoSaveTimersRef.current.values()) {
        clearTimeout(timer);
      }
      autoSaveTimersRef.current.clear();
      for (const timer of localDraftTimersRef.current.values()) {
        clearTimeout(timer);
      }
      localDraftTimersRef.current.clear();
    },
    [],
  );

  useEffect(() => {
    syncCombinedDirtyPaths(
      useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
    );

    return useThemeWorkspaceStore.subscribe(() => {
      const state = useThemeWorkspaceStore.getState();
      const workspaceFiles = state.getWorkspaceFiles(
        workspaceScope.storefrontId,
        workspaceScope.themeId,
      );
      // A lost write's outcome became known (a reload or `confirmLostSave`).
      // Decided here, as the store changes and for every file, before the
      // editor renders on the new baseline — as `onSuccess` does for an
      // answered write.
      for (const write of sentWritesRef.current.settleLost(
        (lost) =>
          workspaceFiles[lost.path]?.unconfirmedContent === lost.content,
      )) {
        const draft = draftAfterLostWriteSettled({
          lost: write.content,
          serverContent: workspaceFiles[write.path]?.serverContent,
          draft: draftContentsRef.current[write.path],
        });
        if (draft !== "untouched") {
          draftDirtyRef.current[write.path] = draft === "dirty";
          if (draft === "clean") {
            const draftTimer = localDraftTimersRef.current.get(write.path);
            if (draftTimer) {
              clearTimeout(draftTimer);
              localDraftTimersRef.current.delete(write.path);
            }
            void clearLocalCodeDraft(storefrontId, themeId, write.path);
          }
        }
      }
      syncCombinedDirtyPaths(state.getDirtyFiles(workspaceScope));
    });
  }, [storefrontId, syncCombinedDirtyPaths, themeId, workspaceScope]);

  useEffect(() => {
    const scopeKey = `${storefrontId}:${themeId}`;
    if (
      sourceFiles.length === 0 ||
      restoredLocalDraftsScopeRef.current === scopeKey
    ) {
      return;
    }
    let cancelled = false;
    void loadLocalCodeDrafts(storefrontId, themeId).then((drafts) => {
      if (cancelled || restoredLocalDraftsScopeRef.current === scopeKey) return;
      restoredLocalDraftsScopeRef.current = scopeKey;
      if (drafts.length === 0) return;
      const { toRestore, toConflict, toDiscard } = reconcileLocalCodeDrafts(
        sourceFiles.map((file) => ({
          path: file.path,
          content: file.content,
          version: file.version,
        })),
        drafts,
      );
      for (const draft of toDiscard) {
        void clearLocalCodeDraft(storefrontId, themeId, draft.path);
      }
      const byPath = new Map(sourceFiles.map((file) => [file.path, file]));
      for (const draft of toRestore) {
        draftContentsRef.current[draft.path] = draft.content;
        draftDirtyRef.current[draft.path] = true;
        updateWorkspaceLocal(draft.path, draft.content, workspaceScope);
      }
      for (const { draft } of toConflict) {
        const serverFile = byPath.get(draft.path);
        if (!serverFile) continue;
        draftContentsRef.current[draft.path] = draft.content;
        draftDirtyRef.current[draft.path] = true;
        updateWorkspaceLocal(draft.path, draft.content, workspaceScope);
        markWorkspaceConflict(
          draft.path,
          {
            kind: "modified",
            remoteExists: true,
            remoteFileId: serverFile.id,
            remoteVersion: serverFile.version,
            remoteContent: serverFile.content,
          },
          workspaceScope,
        );
      }
      if (toRestore.length > 0 || toConflict.length > 0) {
        syncCombinedDirtyPaths(
          useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
        );
      }
      if (toRestore.length > 0) {
        toast.info(
          toRestore.length === 1
            ? `Restored unsaved local draft for ${toRestore[0]!.path}.`
            : `Restored ${toRestore.length} unsaved local drafts.`,
        );
      }
      if (toConflict.length > 0) {
        toast.warning(
          toConflict.length === 1
            ? `Local draft for ${toConflict[0]!.draft.path} conflicts with a newer server version.`
            : `${toConflict.length} local drafts conflict with newer server versions.`,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    markWorkspaceConflict,
    sourceFiles,
    storefrontId,
    syncCombinedDirtyPaths,
    themeId,
    updateWorkspaceLocal,
    workspaceScope,
  ]);

  const dirtyPathSet = useMemo(() => new Set(dirtyPaths), [dirtyPaths]);
  const isSaving = saveMutation.isPending || activeSaveWorkflowCount > 0;

  type PersistOutcome =
    | "saved"
    | "already-confirmed"
    | "held"
    | "skipped"
    | "deferred"
    | "failed";

  const persistWorkspaceFile = useCallback(
    async (args: {
      path: string;
      format: boolean;
      confirmed: boolean;
      silent: boolean;
      source: "manual" | "auto" | "save-all";
    }): Promise<PersistOutcome> => {
      const { path, format, confirmed, silent, source } = args;
      if (!path || path === GENERATED_ROUTE_TREE_PATH) return "skipped";

      if (source === "auto") {
        if (
          externalConflictFiles?.[path] ||
          !draftDirtyRef.current[path] ||
          hasUnconfirmedSave(workspaceScope) ||
          isHeldFromAutoSave(workspaceScope, path)
        ) {
          return "skipped";
        }
        if (
          inFlightWriteRef.current ||
          saveInFlightRef.current ||
          saveMutation.isPending
        ) {
          autoSaveTimersRef.current.set(
            path,
            setTimeout(() => {
              autoSaveTimersRef.current.delete(path);
              void autoSaveFileRef.current?.(path);
            }, 250),
          );
          return "deferred";
        }
      }

      const clearAutoSaveTimer = (targetPath: string) => {
        const pendingAutoSave = autoSaveTimersRef.current.get(targetPath);
        if (pendingAutoSave) clearTimeout(pendingAutoSave);
        autoSaveTimersRef.current.delete(targetPath);
      };

      const readFileState = (targetPath: string) =>
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
          targetPath
        ];

      const buildWriteKey = (targetPath: string, targetContent: string) => {
        const storeState = useThemeWorkspaceStore.getState();
        const fileState = readFileState(targetPath);
        return buildCodeSaveWriteKey({
          storefrontId: workspaceScope.storefrontId,
          themeId: workspaceScope.themeId,
          path: targetPath,
          serverExists: Boolean(fileState?.serverExists),
          serverFileId: fileState?.serverExists ? fileState.serverFileId : null,
          serverVersion: fileState?.serverExists ? fileState.serverVersion : null,
          sourceGeneration:
            storeState.getAcceptedSourceGeneration(workspaceScope),
          content: targetContent,
        });
      };

      const isConfirmed = (targetPath: string, targetContent: string) =>
        isAlreadyConfirmedCodeWrite({
          content: targetContent,
          draftDirty: Boolean(draftDirtyRef.current[targetPath]),
          hasExternalConflict: Boolean(externalConflictFiles?.[targetPath]),
          hasUnconfirmedSave: hasUnconfirmedSave(workspaceScope),
          fileState: readFileState(targetPath),
        });

      const scheduleFollowUpAutoSave = (targetPath: string) => {
        if (
          draftDirtyRef.current[targetPath] &&
          !externalConflictFiles?.[targetPath] &&
          !hasUnconfirmedSave(workspaceScope) &&
          !isHeldFromAutoSave(workspaceScope, targetPath) &&
          !autoSaveTimersRef.current.has(targetPath)
        ) {
          autoSaveTimersRef.current.set(
            targetPath,
            setTimeout(() => {
              autoSaveTimersRef.current.delete(targetPath);
              void autoSaveFileRef.current?.(targetPath);
            }, 700),
          );
        }
      };

      if (source === "manual") clearAutoSaveTimer(path);

      const fileAtStart = readFileState(path);
      const unconfirmedAtStart = fileAtStart?.unconfirmedContent;
      const originalContent = getCurrentEditorContent(path);
      if (!inFlightWriteRef.current && isConfirmed(path, originalContent)) {
        return "already-confirmed";
      }

      const trackWorkflow = source !== "save-all";
      if (trackWorkflow) beginSaveWorkflow();
      try {
        let content = originalContent;
        if (format && !isThemePublicPath(path)) {
          const editor = editorRef.current;
          const model = editor?.getModel?.();
          const initialDraftRevision = draftRevisionRef.current[path] ?? 0;
          try {
            const formattedContent = await formatEditorCode(
              originalContent,
              path,
              files,
            );
            const latestModelContent = model?.getValue?.();
            const modelChangedWhileFormatting =
              typeof latestModelContent === "string" &&
              (latestModelContent !== originalContent ||
                (draftRevisionRef.current[path] ?? 0) !== initialDraftRevision);

            if (modelChangedWhileFormatting) {
              // A newer user edit wins over a formatter result that was
              // computed from the older snapshot.
              content = latestModelContent;
            } else {
              content = formattedContent;
              if (formattedContent !== originalContent) {
                replaceEditorText(editor, formattedContent);
              }
            }
          } catch {
            const latestModelContent = model?.getValue?.();
            content =
              typeof latestModelContent === "string" &&
              latestModelContent !== originalContent
                ? latestModelContent
                : originalContent;
          }
        }

        let writeKey = buildWriteKey(path, content);
        const existingInFlight = inFlightWriteRef.current;
        if (existingInFlight) {
          if (
            canCoalesceInFlightCodeWrite({
              inFlightKey: existingInFlight.key,
              requestedKey: writeKey,
              inFlightConfirmed: existingInFlight.confirmed,
              requestedConfirmed: confirmed,
            })
          ) {
            return await existingInFlight.promise;
          }
          if (
            existingInFlight.key === writeKey &&
            !existingInFlight.confirmed &&
            confirmed
          ) {
            const settled = await existingInFlight.promise;
            if (settled === "saved") {
              scheduleFollowUpAutoSave(path);
              return settled;
            }
          } else {
            await existingInFlight.promise.catch(() => undefined);
          }

          // Re-read fresh editor text and server basis after awaiting the
          // prior write so newer edits or generation updates are respected.
          content = getCurrentEditorContent(path);
          if (isConfirmed(path, content)) return "already-confirmed";
          writeKey = buildWriteKey(path, content);
        }

        // Formatting or waiting on another write can outlive its failure.
        // A shortcut queued before that failure cannot acknowledge it.
        const fileNow = readFileState(path);
        const unconfirmedNow = fileNow?.unconfirmedContent;
        if (
          (unconfirmedNow !== undefined && unconfirmedNow !== unconfirmedAtStart) ||
          (fileNow?.refusedEarlier && !fileAtStart?.refusedEarlier) ||
          (fileNow?.sourceConflict && !fileAtStart?.sourceConflict)
        ) {
          return "held";
        }
        if (isConfirmed(path, content)) return "already-confirmed";
        if (
          source === "auto" &&
          (externalConflictFiles?.[path] ||
            !draftDirtyRef.current[path] ||
            hasUnconfirmedSave(workspaceScope) ||
            isHeldFromAutoSave(workspaceScope, path))
        ) {
          return "skipped";
        }

        clearAutoSaveTimer(path);
        const draftRevision = draftRevisionRef.current[path] ?? 0;
        const sentContent = content;
        saveInFlightRef.current = true;
        const saveOperation: Promise<PersistOutcome> = (async () => {
          try {
            // Save is the source/workspace boundary: sync the complete
            // transient Monaco model exactly once before invoking the OCC
            // mutation.
            updateWorkspaceLocal(path, sentContent, workspaceScope);
            const outcome = await saveMutation.mutateAsync({
              path,
              content: sentContent,
              draftRevision,
              silent,
              confirmed,
            });
            if (!outcome) return "held";
            return "saved";
          } catch (error) {
            if (isEditorWritePaused(error)) return "held";
            // The mutation's onError handler owns the visible failure state.
            return "failed";
          }
        })();

        const entry = {
          key: writeKey,
          path,
          content: sentContent,
          confirmed,
          promise: saveOperation,
        };
        inFlightWriteRef.current = entry;
        pendingSavePromiseRef.current = saveOperation;

        let result: PersistOutcome;
        try {
          result = await saveOperation;
        } finally {
          saveInFlightRef.current = false;
          if (inFlightWriteRef.current === entry) {
            inFlightWriteRef.current = null;
          }
          if (pendingSavePromiseRef.current === saveOperation) {
            pendingSavePromiseRef.current = null;
          }
        }

        if (result === "saved") {
          scheduleFollowUpAutoSave(path);
        }
        return result;
      } finally {
        if (trackWorkflow) endSaveWorkflow();
      }
    },
    [
      beginSaveWorkflow,
      endSaveWorkflow,
      externalConflictFiles,
      files,
      getCurrentEditorContent,
      saveMutation,
      updateWorkspaceLocal,
      workspaceScope,
    ],
  );

  const handleSaveCurrentFile = useCallback(async () => {
    if (!activeFilePath || activeFileIsGenerated) return;
    await persistWorkspaceFile({
      path: activeFilePath,
      format: true,
      confirmed: true,
      silent: false,
      source: "manual",
    });
  }, [activeFileIsGenerated, activeFilePath, persistWorkspaceFile]);

  const isFormattableActiveFile = isFormattablePath(activeFilePath);
  const canFormatActiveFile =
    Boolean(activeFilePath) &&
    !activeFileIsGenerated &&
    !isThemePublicPath(activeFilePath) &&
    isFormattableActiveFile;
  const formatDisabledReason = getFormatFileDisabledReason({
    activeFilePath,
    activeFileIsGenerated,
    isFormattable: isFormattableActiveFile,
    isSaving,
    monacoStatus: monacoLoad.status,
  });

  /** Formats the open file's text; saving it stays the author's step. */
  const handleFormatFile = useCallback(async () => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!model) return;
    const before = model.getValue();
    try {
      const { content, note } = await formatEditorCodeNow(
        before,
        activeFilePath,
        files,
      );
      // Another file was opened, or this one edited, since.
      if (editor?.getModel?.() !== model || model.getValue() !== before) return;
      if (content !== before) replaceEditorText(editor, content);
      // Menu/button took the focus, and Ctrl+Z works only in the code.
      editor?.focus();
      if (note) toast.info(note);
    } catch {
      toast.error("This file has a syntax error, so it was not formatted.");
    }
  }, [activeFilePath, files]);

  const handleAutoSaveFile = useCallback(
    async (path: string): Promise<void> => {
      await persistWorkspaceFile({
        path,
        format: false,
        confirmed: false,
        silent: true,
        source: "auto",
      });
    },
    [persistWorkspaceFile],
  );
  autoSaveFileRef.current = handleAutoSaveFile;

  const handleSaveAll = useCallback(
    async (options?: EditorCodeSaveAllOptions): Promise<boolean> => {
      const confirmed = options?.confirmed ?? false;
      const showSummaryToast = confirmed && !options?.leave;
      const leave = options?.leave;
      const allDirtyPaths = [...combinedDirtyPathsRef.current];
      const skippedPaths: string[] = [];
      const paths: string[] = [];

      for (const path of allDirtyPaths) {
        if (
          leave?.has(path) &&
          leave.get(path) === getCurrentEditorContent(path)
        ) {
          continue;
        }
        if (
          externalConflictFiles?.[path] ||
          path === GENERATED_ROUTE_TREE_PATH
        ) {
          skippedPaths.push(path);
          continue;
        }
        paths.push(path);
      }

      if (paths.length === 0) {
        if (skippedPaths.length > 0) {
          const summary = summarizeSaveAllResults({
            savedPaths: [],
            skippedPaths,
            failedPaths: [],
            heldPaths: [],
            remainingDirtyCount: combinedDirtyPathsRef.current.length,
          });
          appendOutput(summary.message);
          if (showSummaryToast) toast.warning(summary.message);
          return false;
        }
        return allDirtyPaths.length === 0;
      }

      for (const path of paths) {
        const timer = autoSaveTimersRef.current.get(path);
        if (timer) clearTimeout(timer);
        autoSaveTimersRef.current.delete(path);
      }

      beginSaveWorkflow();
      appendOutput(
        `Saving ${paths.length} file${paths.length === 1 ? "" : "s"}…`,
      );
      const savedPaths: string[] = [];
      const failedPaths: string[] = [];
      const heldPaths: string[] = [];

      try {
        for (let index = 0; index < paths.length; index += 1) {
          const path = paths[index]!;
          const outcome = await persistWorkspaceFile({
            path,
            format: false,
            confirmed,
            silent: true,
            source: "save-all",
          });
          if (outcome === "saved") {
            savedPaths.push(path);
          } else if (outcome === "already-confirmed") {
            // Already confirmed cleanly; nothing to rewrite.
          } else if (outcome === "skipped") {
            skippedPaths.push(path);
          } else if (outcome === "held" || outcome === "deferred") {
            heldPaths.push(path);
            const fileState = useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[path];
            if (hasUnconfirmedSave(workspaceScope) || fileState?.authPaused) {
              for (let rest = index + 1; rest < paths.length; rest += 1) {
                heldPaths.push(paths[rest]!);
              }
              break;
            }
          } else {
            failedPaths.push(path);
          }
        }

        const summary = summarizeSaveAllResults({
          savedPaths,
          skippedPaths,
          failedPaths,
          heldPaths,
          remainingDirtyCount: combinedDirtyPathsRef.current.length,
        });
        appendOutput(summary.message);
        if (showSummaryToast) {
          if (summary.severity === "success") {
            toast.success(summary.message);
          } else if (summary.severity === "error") {
            toast.error(summary.message);
          } else {
            toast.warning(summary.message);
          }
        }
        return summary.allSucceeded;
      } finally {
        endSaveWorkflow();
      }
    },
    [
      appendOutput,
      beginSaveWorkflow,
      endSaveWorkflow,
      externalConflictFiles,
      getCurrentEditorContent,
      persistWorkspaceFile,
      workspaceScope,
    ],
  );

  const flushPendingChanges = useCallback(async (): Promise<boolean> => {
    if (previewDraftTimerRef.current) {
      clearTimeout(previewDraftTimerRef.current);
      previewDraftTimerRef.current = null;
      onPreviewFilesChange?.(
        files.map((file) => ({
          path: file.path,
          content: getCurrentEditorContent(file.path),
        })),
      );
    }
    for (const timer of autoSaveTimersRef.current.values()) {
      clearTimeout(timer);
    }
    autoSaveTimersRef.current.clear();

    const pending = pendingSavePromiseRef.current;
    if (pending) {
      try {
        await pending;
      } catch {
        return false;
      }
    }
    return handleSaveAll();
  }, [files, getCurrentEditorContent, handleSaveAll, onPreviewFilesChange]);

  useImperativeHandle(
    ref,
    () => ({
      saveAll: handleSaveAll,
      flushPendingChanges,
      hasUnsavedDrafts: () =>
        Object.values(draftDirtyRef.current).some(Boolean),
    }),
    [flushPendingChanges, handleSaveAll],
  );

  const handleOpenLocation = useCallback(
    (path: string, line = 1, column = 1) => {
      setActiveFilePath(path);
      setOpenTabs((current) =>
        current.includes(path) ? current : [...current, path],
      );
      window.setTimeout(() => {
        editorRef.current?.revealPositionInCenter({
          lineNumber: line,
          column,
        });
        editorRef.current?.setPosition({ lineNumber: line, column });
        editorRef.current?.focus();
      }, 0);
    },
    [],
  );
  handleOpenLocationRef.current = handleOpenLocation;

  const handleReplaceAll = useCallback(
    (query: string, replacement: string, options: EditorCodeSearchOptions) => {
      const replacements = replaceEditorCodeMatches(
        searchFiles,
        query,
        replacement,
        options,
      );
      for (const item of replacements) {
        applyDraftContent(item.path, item.content);
      }
      if (replacements.length > 0) {
        setSearchRevision((current) => current + 1);
        setRouteDiagnosticsRevision((current) => current + 1);
        appendOutput(
          `Replaced ${replacements.reduce((total, item) => total + item.replacementCount, 0)} occurrence${replacements.length === 1 ? "" : "s"} in ${replacements.length} file${replacements.length === 1 ? "" : "s"}.`,
        );
      }
      return replacements.reduce(
        (total, item) => total + item.replacementCount,
        0,
      );
    },
    [appendOutput, applyDraftContent, searchFiles],
  );

  // Workspace-level shortcuts mirror VS Code without replacing Monaco's own
  // editing shortcuts.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const commandKey = e.ctrlKey || e.metaKey;
      if (commandKey && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setCommandCenterMode("commands");
      } else if (commandKey && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSideView("search");
      } else if (commandKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setCommandCenterMode("files");
      } else if (commandKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setBottomPanelOpen((current) => !current);
      } else if (
        commandKey &&
        e.altKey &&
        (e.key.toLowerCase() === "s" || e.code === "KeyS")
      ) {
        e.preventDefault();
        void handleSaveAll({ confirmed: true });
      } else if (
        commandKey &&
        !e.altKey &&
        (e.key.toLowerCase() === "s" || e.code === "KeyS")
      ) {
        e.preventDefault();
        void handleSaveCurrentFile();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSaveAll, handleSaveCurrentFile]);

  const handleOpenFile = (path: string) => {
    setActiveFilePath(path);
    if (!openTabs.includes(path)) {
      setOpenTabs((prev) => [...prev, path]);
    }
  };

  const performCloseTab = (path: string) => {
    const nextTabs = openTabs.filter((p) => p !== path);
    setOpenTabs(nextTabs);
    const baseline = getFileBaseline(path);
    delete draftContentsRef.current[path];
    delete draftDirtyRef.current[path];
    delete draftRevisionRef.current[path];
    authorEditedPathsRef.current.delete(path);
    syncCombinedDirtyPaths(
      useThemeWorkspaceStore.getState().getDirtyFiles(workspaceScope),
    );
    discardWorkspaceLocal(path, workspaceScope);

    for (const model of monacoRef.current?.editor?.getModels?.() ?? []) {
      const modelPath = model.uri?.path?.replace(/^\/+/, "") ?? "";
      if (modelPath === path || modelPath.endsWith(`/${path}`)) {
        suppressModelChangeRef.current = true;
        model.setValue(baseline);
        suppressModelChangeRef.current = false;
      }
    }
    if (activeFilePath === path) {
      setActiveFilePath(nextTabs[nextTabs.length - 1] ?? "");
    }
  };

  const handleCloseTab = (path: string, event: React.MouseEvent) => {
    event.stopPropagation();
    const workspaceFile = useThemeWorkspaceStore.getState().files[path];
    if (workspaceFile?.dirty || draftDirtyRef.current[path]) {
      setPendingConfirmation({ kind: "close-file", path });
      return;
    }
    performCloseTab(path);
  };

  const performDeleteFile = (path: string) => {
    if (deleteMutation.isPending) return;
    const binary = binaryFileByPath.get(path);
    if (binary) {
      deleteMutation.mutate({
        path,
        expectedFileId: binary.id,
        expectedVersion: binary.version,
      });
      return;
    }
    const file = files.find((candidate) => candidate.path === path);
    const workspaceFile = useThemeWorkspaceStore
      .getState()
      .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
      path
    ];
    if (!file || !workspaceFile?.serverExists || !workspaceFile.serverFileId) {
      toast.error("This file is not available for deletion.");
      return;
    }
    deleteMutation.mutate({
      path,
      expectedFileId: workspaceFile.serverFileId,
      expectedVersion: workspaceFile.serverVersion ?? file.version,
    });
  };

  const handleDeleteFile = (path: string) => {
    if (deleteMutation.isPending) return;
    const url = binaryFileByPath.has(path) ? themePublicUrlPath(path) : null;
    setPendingConfirmation({
      kind: "delete-file",
      path,
      ...(url ? { review: reviewPublicUrls([{ from: url, to: null }]) } : {}),
    });
  };

  const isPublicPath = (path: string) =>
    path === "public" || path.startsWith("public/");
  /**
   * Folders binary files may be uploaded into: `public/`, served as they
   * are, and `src/`, where code imports them (docs/astro-theme-plan.md 5.2.5).
   */
  const canUploadInto = (path: string) =>
    isPublicPath(path) || path === "src" || path.startsWith("src/");
  /** The formats a folder takes, for the file picker; the server decides. */
  const acceptFor = (path: string) =>
    path === "src" || isThemeSourceAssetPath(path)
      ? THEME_SOURCE_ASSET_ACCEPT
      : THEME_PUBLIC_ACCEPT;

  const startUpload = (folder: string) => {
    uploadFolderRef.current = folder;
    if (uploadInputRef.current) {
      uploadInputRef.current.accept = acceptFor(folder);
    }
    uploadInputRef.current?.click();
  };

  /**
   * Into the selected folder under `public/` or `src/` — or the folder of a
   * selected binary file — and otherwise into `public/` itself.
   */
  const startUploadFromToolbar = () => {
    const selected = selectedPathsRef.current[0] ?? "";
    const binary = binaryFileByPath.get(selected);
    if (binary) {
      startUpload(selected.slice(0, selected.lastIndexOf("/")));
    } else if (
      canUploadInto(selected) &&
      !files.some((file) => file.path === selected)
    ) {
      startUpload(selected);
    } else {
      startUpload("public");
    }
  };

  const startReplace = (path: string) => {
    const binary = binaryFileByPath.get(path);
    if (!binary) return;
    replaceTargetRef.current = binary;
    if (replaceInputRef.current) {
      replaceInputRef.current.accept = acceptFor(binary.path);
    }
    replaceInputRef.current?.click();
  };

  const handleUploadChosen = (event: React.ChangeEvent<HTMLInputElement>) => {
    const chosen = Array.from(event.currentTarget.files ?? []);
    // Cleared so choosing the same file again is still a change.
    event.currentTarget.value = "";
    if (chosen.length === 0) return;
    const folder = uploadFolderRef.current.replace(/\/+$/, "");
    binaryWriteMutation.mutate(
      chosen.map((file) => ({
        path: `${folder}/${file.name}`,
        bytes: file,
        replacing: null,
      })),
    );
  };

  const handleReplaceChosen = (event: React.ChangeEvent<HTMLInputElement>) => {
    const chosen = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    const target = replaceTargetRef.current;
    if (!chosen || !target) return;
    binaryWriteMutation.mutate([
      { path: target.path, bytes: chosen, replacing: target },
    ]);
  };

  const handleDeleteFolder = (path: string) => {
    if (deleteFolderMutation.isPending || deleteMutation.isPending) return;
    if (isPinnedThemeFolder(path)) {
      toast.error(`${path}/ is part of every site and cannot be deleted.`);
      return;
    }
    const binaryInFolder = binaryFilesUnder([path]);
    const textBlobsInFolder = textBlobFilesUnder([path]);
    const filesInFolder = files.filter((file) =>
      file.path.startsWith(`${path}/`),
    );
    const hasPendingFolder = pendingFolders.some(
      (folder) => folder === path || folder.startsWith(`${path}/`),
    );
    if (
      filesInFolder.length === 0 &&
      binaryInFolder.length === 0 &&
      textBlobsInFolder.length === 0 &&
      !hasPendingFolder
    ) {
      toast.error("This folder is not available for deletion.");
      return;
    }

    setPendingConfirmation({
      kind: "delete-folder",
      path,
      fileCount:
        filesInFolder.length + binaryInFolder.length + textBlobsInFolder.length,
      // Only public/ files have a URL a Theme might reference; a src/ file
      // is reached by import, which the build reports if it breaks.
      ...(binaryInFolder.some((binary) => themePublicUrlPath(binary.path))
        ? {
            review: reviewPublicUrls(
              binaryInFolder.flatMap((binary) => {
                const url = themePublicUrlPath(binary.path);
                return url ? [{ from: url, to: null }] : [];
              }),
            ),
          }
        : {}),
    });
  };

  const handleCopyPaths = useCallback(
    (paths: readonly string[]) => {
      const next = [
        ...new Set(paths.filter((path) => path !== GENERATED_ROUTE_TREE_PATH)),
      ];
      if (next.length === 0) return;
      setCopiedPaths(next);
      appendOutput(
        `Copied ${next.length} item${next.length === 1 ? "" : "s"} to the Explorer clipboard.`,
      );
    },
    [appendOutput],
  );

  const handlePasteInto = useCallback(
    (destinationFolder: string) => {
      if (copiedPaths.length === 0 || copyMutation.isPending) return;
      copyMutation.mutate({ paths: copiedPaths, destinationFolder });
    },
    [copiedPaths, copyMutation],
  );

  const contentModuleExists =
    binaryFileByPath.has(THEME_CONTENT_MODULE_PATH) ||
    files.some((file) => file.path === THEME_CONTENT_MODULE_PATH);
  const createPending = createMutation.isPending;
  const createFile = createMutation.mutate;

  const editorCommands = useMemo<EditorCodeCommand[]>(
    () => [
      {
        id: "quick-open",
        label: "Quick Open…",
        shortcut: "Ctrl+P",
        icon: Files,
        run: () => setCommandCenterMode("files"),
      },
      {
        id: "search",
        label: "Search: Find in Files",
        shortcut: "Ctrl+Shift+F",
        icon: SearchIcon,
        run: () => setSideView("search"),
      },
      {
        id: "save",
        label: "File: Save",
        shortcut: "Ctrl+S",
        icon: Save,
        disabled:
          isSaving ||
          !activeFilePath ||
          !(activeFileDirty || dirtyPathSet.has(activeFilePath)) ||
          Boolean(externalConflictFiles?.[activeFilePath]),
        run: () => void handleSaveCurrentFile(),
      },
      {
        id: "format",
        label: "File: Format",
        icon: AlignLeft,
        disabled:
          isSaving || !canFormatActiveFile || monacoLoad.status !== "ready",
        run: () => void handleFormatFile(),
      },
      {
        id: "save-all",
        label: "File: Save All",
        shortcut: "Ctrl+Alt+S",
        icon: SaveAll,
        disabled: isSaving || dirtyPaths.length === 0,
        run: () => void handleSaveAll({ confirmed: true }),
      },
      {
        id: "new-file",
        label: "Explorer: New File",
        icon: FilePlus2,
        run: () => {
          setSideView("explorer");
          startCreatingIn("");
        },
      },
      {
        id: "new-folder",
        label: "Explorer: New Folder",
        icon: FolderPlus,
        run: () => {
          setSideView("explorer");
          startCreatingFolder("");
        },
      },
      {
        id: "restore-content-module",
        label: RESTORE_THEME_CONTENT_MODULE_COMMAND,
        icon: FilePlus2,
        // Only ever creates the file: an author's own module, edited or not,
        // is theirs and is never replaced from here.
        // The create precondition (`expectMissing`) and the accepted source
        // generation make the server refuse it if another tab got there first.
        disabled: contentModuleExists || createPending,
        run: () => {
          if (contentModuleExists || createPending) return;
          setSideView("explorer");
          createFile({
            path: THEME_CONTENT_MODULE_PATH,
            content: STARTER_THEME_CONTENT_MODULE_SOURCE,
            mimeType: "text/typescript",
            // The server writes the Starter file it resolves for the path,
            // under the Starter write rule; these bytes are not what counts.
            operation: "restore-starter-file",
          });
        },
      },
      {
        id: "manage-dependencies",
        label: "Theme: Manage Packages",
        icon: Package,
        run: () => setDependenciesDialogOpen(true),
      },
      {
        id: "link-local-folder",
        label: "Theme: Link Local Folder",
        detail: "Sync this Theme with a folder on your machine",
        icon: FolderSync,
        run: () => setLocalSyncDialogOpen(true),
      },
      {
        id: "format-document",
        label: "Format Document",
        shortcut: "Shift+Alt+F",
        icon: Braces,
        disabled: !activeFilePath || activeFileIsGenerated,
        run: () =>
          editorRef.current?.getAction?.("editor.action.formatDocument")?.run(),
      },
      {
        id: "organize-imports",
        label: "Source Action: Organize Imports",
        icon: ListChecks,
        disabled: activeFileIsGenerated || !/\.[jt]sx?$/.test(activeFilePath),
        run: () =>
          editorRef.current
            ?.getAction?.("editor.action.organizeImports")
            ?.run(),
      },
      {
        id: "toggle-panel",
        label: "View: Toggle Panel",
        shortcut: "Ctrl+J",
        icon: PanelBottomOpen,
        run: () => setBottomPanelOpen((current) => !current),
      },
      ...(onReviewStarterUpgrade
        ? [
            {
              id: "review-starter-upgrade",
              label: "Theme: Review Starter Upgrade",
              detail: "Starter updates and pages this Theme does not have",
              icon: ArrowUpCircle,
              run: onReviewStarterUpgrade,
            } satisfies EditorCodeCommand,
          ]
        : []),
      ...(onBuildPreview
        ? [
            {
              id: "build-preview",
              label: "Theme: Build Preview",
              icon: Code2,
              run: onBuildPreview,
            } satisfies EditorCodeCommand,
          ]
        : []),
    ],
    [
      activeFilePath,
      activeFileDirty,
      activeFileIsGenerated,
      contentModuleExists,
      createFile,
      createPending,
      dirtyPathSet,
      dirtyPaths.length,
      externalConflictFiles,
      canFormatActiveFile,
      handleFormatFile,
      handleSaveAll,
      handleSaveCurrentFile,
      isSaving,
      monacoLoad.status,
      onBuildPreview,
      onReviewStarterUpgrade,
      setDependenciesDialogOpen,
      startCreatingFolder,
      startCreatingIn,
    ],
  );

  const toggleFolder = (path: string) => {
    setCollapsedFolders((prev) => ({
      ...prev,
      [path]: !prev[path],
    }));
  };

  const selectExplorerPath = (
    path: string,
    event: React.MouseEvent<HTMLElement>,
  ) => {
    if (event.ctrlKey || event.metaKey) {
      setSelectedPaths((current) =>
        current.includes(path)
          ? current.filter((item) => item !== path)
          : [...current, path],
      );
      return;
    }
    setSelectedPaths([path]);
  };

  const renderCreateInput = (depth: number, parentPath: string) => {
    const prefix = parentPath ? `${parentPath}/` : "";
    const visibleName =
      prefix && newFilePath.startsWith(prefix)
        ? newFilePath.slice(prefix.length)
        : newFilePath;

    return (
      <div
        className="flex items-center gap-1.5 py-1 pr-2"
        style={{ paddingLeft: depth * 12 + 18 }}
      >
        <FilePlus2 className="size-3.5 shrink-0 text-primary" />
        <input
          ref={createInputRef}
          autoFocus
          value={visibleName}
          placeholder={framework === "astro" ? "Filename.astro" : "Filename.tsx"}
          aria-label={
            parentPath ? `New file inside ${parentPath}` : "New file name"
          }
          disabled={createMutation.isPending}
          onChange={(event) =>
            setNewFilePath(
              parentPath
                ? `${parentPath}/${event.target.value}`
                : event.target.value,
            )
          }
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submitNewFile();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setCreatingInFolder(null);
              setNewFilePath("");
            }
          }}
          onBlur={() => {
            // The first blur belongs to the menu that opened this input,
            // taking focus back as it closes; as for rename.
            if (createJustStartedRef.current) return;
            if (!createMutation.isPending) setCreatingInFolder(null);
          }}
          className="h-6 w-full min-w-0 rounded-sm border bg-background px-1.5 font-mono text-[11px] outline-none focus:border-primary"
        />
      </div>
    );
  };

  const renderFolderCreateInput = (depth: number, parentPath: string) => (
    <div
      className="flex items-center gap-1.5 py-1 pr-2"
      style={{ paddingLeft: depth * 12 + 18 }}
    >
      <FolderPlus className="size-3.5 shrink-0 text-primary" />
      <input
        ref={createInputRef}
        autoFocus
        value={newFolderName}
        placeholder="Folder name"
        aria-label={
          parentPath ? `New folder inside ${parentPath}` : "New folder name"
        }
        disabled={createMutation.isPending}
        onChange={(event) => setNewFolderName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submitNewFolder();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            setCreatingFolderIn(null);
            setNewFolderName("");
          }
        }}
        onBlur={() => {
          if (createJustStartedRef.current) return;
          if (!createMutation.isPending) {
            setCreatingFolderIn(null);
            setNewFolderName("");
          }
        }}
        className="h-6 w-full min-w-0 rounded-sm border bg-background px-1.5 font-mono text-[11px] outline-none focus:border-primary"
      />
    </div>
  );

  const renderRenameInput = (path: string, depth: number) => (
    <div
      className="flex items-center gap-1.5 py-1 pr-2"
      style={{ paddingLeft: depth * 12 + 18 }}
    >
      {getFileIcon(path.split("/").pop() ?? path)}
      <input
        autoFocus
        value={renameName}
        aria-label={`Rename ${path}`}
        disabled={moveMutation.isPending}
        onChange={(event) => setRenameName(event.target.value)}
        onFocus={(event) => event.currentTarget.select()}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            submitRename();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            renameJustStartedRef.current = false;
            setRenamingPath(null);
            setRenameName("");
          }
        }}
        onBlur={() => {
          if (renameJustStartedRef.current) return;
          if (!moveMutation.isPending) {
            // Commit after focus has settled so clicking another explorer
            // action behaves like VS Code's inline rename field.
            window.setTimeout(() => {
              if (!moveMutation.isPending) submitRename();
            }, 0);
          }
        }}
        className="h-6 w-full min-w-0 rounded-sm border bg-background px-1.5 font-mono text-[11px] outline-none focus:border-primary"
      />
    </div>
  );

  // Explicitly created folders are merged in for display. Keeping this local
  // record after a file lands there means deleting that file does not remove
  // the folder the author created. Pinned folders such as `public/` are
  // merged the same way, so they show before their first file.
  const visibleTree = useMemo(
    () =>
      withPendingFolders(
        withGeneratedRouteTree(tree, generatedRouteTreeFile !== null),
        [...PINNED_THEME_FOLDERS, ...pendingFolders],
      ),
    [generatedRouteTreeFile, pendingFolders, tree],
  );
  const visibleExplorerPaths = useMemo(() => {
    const result: string[] = [];
    const visit = (nodes: readonly StorefrontThemeFileTreeNode[]) => {
      for (const node of nodes) {
        result.push(node.path);
        if (node.isDirectory && !collapsedFolders[node.path] && node.children) {
          visit(node.children);
        }
      }
    };
    visit(visibleTree);
    return result;
  }, [collapsedFolders, visibleTree]);

  const handleExplorerKeyDown = (event: React.KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) return;
    const current = selectedPathsRef.current[0];
    const currentIndex = Math.max(0, visibleExplorerPaths.indexOf(current));
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = Math.min(
        visibleExplorerPaths.length - 1,
        Math.max(0, currentIndex + delta),
      );
      const next = visibleExplorerPaths[nextIndex];
      if (next) setSelectedPaths([next]);
      return;
    }
    if (!current) return;
    const isGenerated = current === GENERATED_ROUTE_TREE_PATH;
    const isBinary = binaryFileByPath.has(current);
    const isFile =
      isGenerated || isBinary || files.some((file) => file.path === current);
    if (event.key === "Enter") {
      event.preventDefault();
      if (isFile) handleOpenFile(current);
      else toggleFolder(current);
    } else if (event.key === "F2" && isFile && !isGenerated) {
      event.preventDefault();
      startRenamingFile(current);
    } else if (event.key === "Delete") {
      event.preventDefault();
      if (isGenerated) return;
      if (isFile && !isGenerated) handleDeleteFile(current);
      else handleDeleteFolder(current);
    } else if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === "c"
    ) {
      event.preventDefault();
      if (!isGenerated) handleCopyPaths(selectedPathsRef.current);
    } else if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === "v"
    ) {
      event.preventDefault();
      const destination = isFile
        ? current.slice(0, Math.max(0, current.lastIndexOf("/")))
        : current;
      handlePasteInto(destination);
    }
  };
  useEffect(() => {
    writePendingFolders(pendingFolderKey, pendingFolders);
  }, [pendingFolderKey, pendingFolders]);

  /** Turns a drop into the moves it stands for, then applies them as one batch. */
  const handleDropOnFolder = (draggedPath: string, folderPath: string) => {
    if (moveMutation.isPending) return;
    const draggedIsFolder =
      !files.some((file) => file.path === draggedPath) &&
      !binaryFileByPath.has(draggedPath) &&
      !textBlobFileByPath.has(draggedPath);
    const moves = planDropMoves(
      [
        ...files.map((file) => file.path),
        ...binaryFiles.map((file) => file.path),
        ...textBlobFiles.map((file) => file.path),
      ],
      draggedPath,
      folderPath,
    );
    const pendingDestination = draggedIsFolder
      ? folderMoveDestination(draggedPath, folderPath)
      : null;

    // An explicitly created empty folder has no backend file to move. Keep
    // that operation local, while preserving the same drag-and-drop behavior.
    if (moves.length === 0) {
      if (
        pendingDestination &&
        pendingFolders.some(
          (path) => path === draggedPath || path.startsWith(`${draggedPath}/`),
        )
      ) {
        setPendingFolders((current) =>
          movePendingFolderPaths(current, draggedPath, folderPath),
        );
      }
      return;
    }

    requestMove(moves, () => {
      if (pendingDestination) {
        setPendingFolders((current) =>
          movePendingFolderPaths(current, draggedPath, folderPath),
        );
      }
    });
  };

  const selectedPathSet = useMemo(
    () => new Set(selectedPaths),
    [selectedPaths],
  );
  const explorerMenuFlags = useMemo<ExplorerMenuFlags>(
    () => ({
      createPending: createMutation.isPending,
      movePending: moveMutation.isPending,
      binaryWritePending: binaryWriteMutation.isPending,
      deletePending: deleteMutation.isPending,
      deleteFolderPending: deleteFolderMutation.isPending,
      copyPending: copyMutation.isPending,
      hasCopiedPaths: copiedPaths.length > 0,
    }),
    [
      binaryWriteMutation.isPending,
      copiedPaths.length,
      copyMutation.isPending,
      createMutation.isPending,
      deleteFolderMutation.isPending,
      deleteMutation.isPending,
      moveMutation.isPending,
    ],
  );
  const explorerActionsRef = useRef<ExplorerRowActions>(
    null as unknown as ExplorerRowActions,
  );
  explorerActionsRef.current = {
    selectExplorerPath,
    toggleFolder,
    handleOpenFile,
    startCreatingIn,
    startCreatingFolder,
    startUpload,
    canUploadInto,
    handleCopyPaths,
    handlePasteInto,
    handleDeleteFolder,
    startRenamingFile,
    startReplace,
    handleDeleteFile,
    handleDuplicateFile,
    renderCreateInput,
    renderFolderCreateInput,
    renderRenameInput,
  };
  const explorerInlineValue =
    creatingInFolder !== null
      ? newFilePath
      : creatingFolderIn !== null
        ? newFolderName
        : renamingPath !== null
          ? renameName
          : "";
  const monacoEditorOptions = useMemo(
    () => ({
      ...MONACO_BASE_EDITOR_OPTIONS,
      readOnly: activeFileIsGenerated,
      domReadOnly: activeFileIsGenerated,
    }),
    [activeFileIsGenerated],
  );

  if (files.length === 0 && pendingFolders.length === 0) {
    return (
      <div className="flex h-full w-full min-h-0 flex-col items-center justify-center p-8 text-center bg-background text-foreground">
        <div className="flex size-14 items-center justify-center rounded-2xl bg-primary/10 text-primary mb-4 shadow-xs">
          <Code2 className="size-7" />
        </div>
        <h3 className="text-base font-semibold">
          Theme Virtual Workspace is Empty
        </h3>
        <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-muted-foreground">
          This theme does not have editable component source files in its
          virtual workspace yet. Initialize the starter theme files to edit
          React & Tailwind code.
        </p>
        <Button
          type="button"
          variant="default"
          size="sm"
          className="mt-5 gap-2 font-medium"
          disabled={starterBootstrapPreviewMutation.isPending}
          onClick={openStarterBootstrap}
        >
          {starterBootstrapPreviewMutation.isPending ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : (
            <PackagePlus className="size-3.5" />
          )}
          <span>Set up Starter Theme</span>
        </Button>
        <EditorSourceImport storefrontId={storefrontId} themeId={themeId} framework={framework} disabled={dirtyPaths.length > 0 || saveMutation.isPending} />
      </div>
    );
  }

  return (
    <div
      ref={codeSurfaceRef}
      style={
        {
          [CODE_SIDEBAR_WIDTH_VARIABLE]: `${sidebarResize.width}px`,
        } as React.CSSProperties
      }
      className="flex h-full w-full min-h-0 bg-background text-foreground overflow-hidden"
    >
      <nav
        className="flex w-11 shrink-0 flex-col items-center border-r bg-card py-1"
        aria-label="Code workspace views"
      >
        <button
          type="button"
          className={cn(
            "relative flex size-9 items-center justify-center text-muted-foreground hover:text-foreground",
            sideView === "explorer" &&
              "text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:bg-primary",
          )}
          aria-label="Explorer"
          title="Explorer"
          onClick={() => setSideView("explorer")}
        >
          <Files className="size-5" />
        </button>
        <button
          type="button"
          className={cn(
            "relative flex size-9 items-center justify-center text-muted-foreground hover:text-foreground",
            sideView === "search" &&
              "text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:bg-primary",
          )}
          aria-label="Search"
          title="Search (Ctrl+Shift+F)"
          onClick={() => setSideView("search")}
        >
          <SearchIcon className="size-5" />
        </button>
        <button
          type="button"
          className={cn(
            "relative flex size-9 items-center justify-center text-muted-foreground hover:text-foreground",
            sideView === "history" &&
              "text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:bg-primary",
          )}
          aria-label="History"
          title="History"
          onClick={() => setSideView("history")}
        >
          <History className="size-5" />
        </button>
        <button
          type="button"
          className={cn(
            "relative flex size-9 items-center justify-center text-muted-foreground hover:text-foreground",
            sideView === "assets" &&
              "text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:bg-primary",
          )}
          aria-label="Assets"
          title="Assets"
          onClick={() => setSideView("assets")}
        >
          <ImagesIcon className="size-5" />
        </button>
        <button
          type="button"
          className="mt-auto flex size-9 items-center justify-center text-muted-foreground hover:text-foreground"
          aria-label="Command Palette"
          title="Command Palette (Ctrl+Shift+P)"
          onClick={() => setCommandCenterMode("commands")}
        >
          <CommandIcon className="size-5" />
        </button>
      </nav>

      {/* Left: Theme Workspace side bar */}
      <div
        style={CODE_SIDEBAR_STYLE}
        className="flex min-h-0 shrink-0 flex-col border-r bg-card/60 overflow-hidden"
      >
        <div className="flex h-10 shrink-0 items-center justify-between border-b px-3 text-xs font-semibold text-muted-foreground">
          <div className="flex items-center gap-1.5 min-w-0">
            <Code2 className="size-3.5 text-primary shrink-0" />
            <span className="uppercase tracking-wider text-[11px] font-semibold text-foreground/80 truncate">
              {sideView === "explorer"
                ? "Explorer"
                : sideView === "search"
                  ? "Search"
                  : sideView === "assets"
                    ? "Assets"
                    : "History"}
            </span>
            {sideView === "explorer" ? (
              <span className="rounded-full bg-muted/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground shrink-0 leading-none">
                {files.length}
              </span>
            ) : null}
          </div>
          {sideView === "explorer" ? (
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                title="New file"
                aria-label="New file"
                disabled={createMutation.isPending}
                onClick={() => startCreatingIn("")}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                <FilePlus2 className="size-3.5" />
              </button>
              <button
                type="button"
                title="New folder"
                aria-label="New folder"
                disabled={createMutation.isPending}
                onClick={() => startCreatingFolder("")}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                <FolderPlus className="size-3.5" />
              </button>
              <button
                type="button"
                title="Upload files to public/ or the selected src/ folder"
                aria-label="Upload files"
                disabled={binaryWriteMutation.isPending}
                onClick={startUploadFromToolbar}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                <Upload className="size-3.5" />
              </button>
              <EditorSourceImport compact storefrontId={storefrontId} themeId={themeId} framework={framework} disabled={dirtyPaths.length > 0 || saveMutation.isPending || binaryWriteMutation.isPending} />
              {copiedPaths.length > 0 ? (
                <button
                  type="button"
                  title="Paste into workspace root"
                  aria-label="Paste into workspace root"
                  disabled={copyMutation.isPending}
                  onClick={() => handlePasteInto("")}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                >
                  <Files className="size-3.5" />
                </button>
              ) : null}
              <div className="mx-1 h-3.5 w-px bg-border/60" />
              {/* Both write a TanStack Start Theme's files. */}
              {startRoutes ? (
                <>
                  <button
                    type="button"
                    title="Theme packages"
                    aria-label="Theme packages"
                    onClick={() => setDependenciesDialogOpen(true)}
                    className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Package className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Set up Starter Theme"
                    aria-label="Set up Starter Theme"
                    disabled={
                      starterBootstrapPreviewMutation.isPending ||
                      starterBootstrapApplyMutation.isPending ||
                      dirtyPaths.length > 0
                    }
                    onClick={openStarterBootstrap}
                    className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                  >
                    <PackagePlus className="size-3.5" />
                  </button>
                </>
              ) : null}
              {showExternalAssetsButton ? (
                <button
                  type="button"
                  title="External build assets"
                  aria-label="External build assets"
                  onClick={() => setExternalAssetsDialogOpen(true)}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <DownloadCloud className="size-3.5" />
                </button>
              ) : null}
              {legacyManifestFile ? (
                <button
                  type="button"
                  title="Remove legacy morph.theme.json"
                  aria-label="Migrate legacy theme manifest"
                  disabled={
                    dirtyPaths.length > 0 ||
                    manifestMigrationPreviewQuery.isFetching ||
                    manifestMigrationMutation.isPending
                  }
                  onClick={() => void openManifestMigration()}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                >
                  {manifestMigrationPreviewQuery.isFetching ||
                  manifestMigrationMutation.isPending ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <FileJson className="size-3.5" />
                  )}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {sideView === "history" ? (
          <EditorCodeHistoryPanel
            revisions={revisionsQuery.data?.revisions ?? []}
            isLoading={revisionsQuery.isLoading}
            error={
              revisionsQuery.error instanceof Error
                ? revisionsQuery.error.message
                : null
            }
            selectedRevisionNumber={selectedRevisionNumber}
            onSelectRevision={setSelectedRevisionNumber}
            plan={rollbackPreviewQuery.data ?? null}
            isPlanLoading={rollbackPreviewQuery.isLoading}
            planError={
              rollbackPreviewQuery.error instanceof Error
                ? rollbackPreviewQuery.error.message
                : null
            }
            onRollback={(revisionNumber) =>
              rollbackMutation.mutate(revisionNumber)
            }
            isRollingBack={rollbackMutation.isPending}
            blockedReason={rollbackBlockedReason}
          />
        ) : sideView === "assets" ? (
          <EditorCodeAssetsPanel onCopyToPublic={setCopyingAsset} />
        ) : sideView === "search" ? (
          <EditorCodeSearchPanel
            files={searchFiles}
            onOpenMatch={(match: EditorCodeSearchMatch) =>
              handleOpenLocation(match.path, match.line, match.column)
            }
            onReplaceAll={handleReplaceAll}
          />
        ) : (
          <ScrollArea className="min-h-0 flex-1 p-1">
            <DragDropProvider
              sensors={dragSensors}
              onDragEnd={(event) => {
                const draggedPath = (
                  event.operation.source?.data as { path?: string } | undefined
                )?.path;
                const folder = (
                  event.operation.target?.data as
                    { folder?: string } | undefined
                )?.folder;
                if (event.canceled || !draggedPath || folder === undefined)
                  return;
                handleDropOnFolder(draggedPath, folder);
              }}
            >
              <div
                className="space-y-0.5 outline-none"
                tabIndex={0}
                role="tree"
                aria-label="Theme files"
                onKeyDown={handleExplorerKeyDown}
              >
                {creatingInFolder === ""
                  ? renderCreateInput(0, "")
                  : creatingFolderIn === ""
                    ? renderFolderCreateInput(0, "")
                    : null}
                {visibleTree.map((node) =>
                  node.isDirectory ? (
                    <MemoizedExplorerFolderBranch
                      key={node.path}
                      node={node}
                      depth={0}
                      isCollapsed={Boolean(collapsedFolders[node.path])}
                      isSelected={selectedPathSet.has(node.path)}
                      creatingMode={
                        creatingInFolder === node.path
                          ? "file"
                          : creatingFolderIn === node.path
                            ? "folder"
                            : null
                      }
                      activeFilePath={
                        isPathInsideFolder(activeFilePath, node.path)
                          ? activeFilePath
                          : ""
                      }
                      dirtyPathSet={dirtyPathSet}
                      selectedPathSet={selectedPathSet}
                      collapsedFolders={collapsedFolders}
                      renamingPath={
                        isPathInsideFolder(renamingPath, node.path)
                          ? renamingPath
                          : null
                      }
                      creatingInFolder={
                        isPathInsideFolder(creatingInFolder, node.path)
                          ? creatingInFolder
                          : null
                      }
                      creatingFolderIn={
                        isPathInsideFolder(creatingFolderIn, node.path)
                          ? creatingFolderIn
                          : null
                      }
                      inlineValue={
                        isPathInsideFolder(creatingInFolder, node.path) ||
                        isPathInsideFolder(creatingFolderIn, node.path) ||
                        isPathInsideFolder(renamingPath, node.path)
                          ? explorerInlineValue
                          : ""
                      }
                      menuFlags={explorerMenuFlags}
                      actionsRef={explorerActionsRef}
                      createJustStartedRef={createJustStartedRef}
                      createInputRef={createInputRef}
                      renameJustStartedRef={renameJustStartedRef}
                    />
                  ) : (
                    <MemoizedExplorerFileLeaf
                      key={node.path}
                      path={node.path}
                      name={node.name}
                      encoding={node.encoding}
                      depth={0}
                      isActive={activeFilePath === node.path}
                      isDirty={
                        node.path !== GENERATED_ROUTE_TREE_PATH &&
                        dirtyPathSet.has(node.path)
                      }
                      isSelected={selectedPathSet.has(node.path)}
                      isGenerated={node.path === GENERATED_ROUTE_TREE_PATH}
                      isRenaming={renamingPath === node.path}
                      inlineValue={
                        renamingPath === node.path ? explorerInlineValue : ""
                      }
                      menuFlags={explorerMenuFlags}
                      actionsRef={explorerActionsRef}
                      renameJustStartedRef={renameJustStartedRef}
                    />
                  ),
                )}
              </div>
            </DragDropProvider>
          </ScrollArea>
        )}
      </div>

      {/* Sidebar Resizer */}
      <div
        role="separator"
        aria-label="Resize explorer sidebar"
        aria-orientation="vertical"
        aria-valuemin={MIN_CODE_SIDEBAR_WIDTH}
        aria-valuemax={MAX_CODE_SIDEBAR_WIDTH}
        aria-valuenow={sidebarResize.width}
        tabIndex={0}
        {...sidebarResize.handlers}
        className="group relative z-30 flex w-2 -ml-1 cursor-col-resize touch-none select-none items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset max-md:hidden"
        title="Drag to resize explorer sidebar. Arrow keys adjust, Home/End jump to the limits, double-click resets."
      >
        <div className="h-8 w-1 rounded-full bg-border group-hover:bg-primary group-active:bg-primary transition-colors" />
      </div>

      {/* Right: Monaco Editor Workspace */}
      <div className="flex flex-1 flex-col min-w-0 bg-background">
        {/* Top Tabs Bar */}
        <div className="flex h-10 items-center justify-between border-b bg-muted/40 px-2 overflow-x-auto">
          <div className="flex items-center gap-1 min-w-0 flex-1">
            {openTabs.map((path) => {
              const name = path.split("/").pop() ?? path;
              const isActive = activeFilePath === path;
              const isDirty = dirtyPathSet.has(path);

              return (
                <div
                  key={path}
                  onClick={() => setActiveFilePath(path)}
                  className={cn(
                    "group flex h-7 cursor-pointer items-center gap-2 rounded-md border px-2.5 text-xs select-none transition-colors",
                    isActive
                      ? "border-border bg-background font-medium text-foreground shadow-2xs"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                  )}
                >
                  {binaryFileByPath.has(path) ? (
                    <BinaryFileIcon path={path} />
                  ) : (
                    getFileIcon(name)
                  )}
                  <span className="truncate max-w-32">{name}</span>
                  {isDirty ? (
                    <span className="size-1.5 rounded-full bg-primary" />
                  ) : null}
                  <button
                    type="button"
                    onClick={(e) => handleCloseTab(path, e)}
                    // Its only content is an icon, so without this it reads as
                    // "button" and nothing else — and there is one per open
                    // tab, which makes them indistinguishable.
                    aria-label={`Close ${name}`}
                    title={`Close ${name}`}
                    className="rounded p-0.5 opacity-0 group-hover:opacity-100 hover:bg-muted"
                  >
                    <X className="size-3 text-muted-foreground hover:text-foreground" />
                  </button>
                </div>
              );
            })}
          </div>

          {/* Action Buttons */}
          <div className="flex items-center gap-1.5 shrink-0 pl-2">
            <span
              className="min-w-12 text-right text-[10px] text-muted-foreground"
              role="status"
            >
              {isSaving
                ? "Saving…"
                : dirtyPathSet.has(activeFilePath)
                  ? "Unsaved"
                  : "Saved"}
            </span>
            {startRoutes && /^vite\.config\.(ts|js|mjs)$/.test(activeFilePath) && (
              <EditorStartPages
                key={activeFilePath}
                files={sourceFiles}
                disabled={isSaving || Boolean(activeFileConflict) || monacoLoad.status !== "ready"}
                editor={() => {
                  const editor = editorRef.current;
                  const uri = monacoRef.current?.Uri.parse(getThemeModelUri(workspaceScope, activeFilePath));
                  return editor && uri && editor.getModel()?.uri.toString() === uri.toString() ? editor : null;
                }}
              />
            )}
            <Button
              variant="form"
              size="xs"
              onClick={handleSaveCurrentFile}
              disabled={
                isSaving ||
                !(activeFileDirty || dirtyPathSet.has(activeFilePath)) ||
                Boolean(externalConflictFiles?.[activeFilePath])
              }
              className="h-7 gap-1.5 text-xs font-medium"
            >
              {isSaving ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : (
                <Save className="size-3" />
              )}
              <span>Save</span>
              <span className="text-[10px] opacity-70">Ctrl+S</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  title="More actions"
                  aria-label="More actions"
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="min-w-44"
                onCloseAutoFocus={(event) => {
                  if (formatJustTriggeredRef.current) {
                    formatJustTriggeredRef.current = false;
                    event.preventDefault();
                  }
                }}
              >
                <DropdownMenuItem
                  disabled={isSaving || dirtyPaths.length === 0}
                  title={
                    isSaving
                      ? "Wait for the current save to finish."
                      : dirtyPaths.length === 0
                        ? "No unsaved changes."
                        : "Save All (Ctrl+Alt+S)"
                  }
                  onSelect={() => void handleSaveAll({ confirmed: true })}
                >
                  <SaveAll className="size-3.5" />
                  <span>Save All</span>
                  <DropdownMenuShortcut>Ctrl+Alt+S</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={
                    isSaving ||
                    !canFormatActiveFile ||
                    monacoLoad.status !== "ready"
                  }
                  title={formatDisabledReason ?? "Format file"}
                  onSelect={() => {
                    formatJustTriggeredRef.current = true;
                    void handleFormatFile();
                  }}
                >
                  <AlignLeft className="size-3.5" />
                  <span>Format file</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Conflict Resolution Banner */}
        {activeFileConflict ? (
          <div className="flex items-center justify-between border-b bg-amber-500/10 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400">
            <div className="flex items-center gap-2">
              <span className="font-semibold">Conflict:</span>
              <span>
                {activeFileConflict.remoteExists
                  ? `Server conflict (v${activeFileConflict.remoteVersion}). Reload remote or explicitly overwrite.`
                  : "This file was deleted remotely. Reload the deletion or explicitly recreate it."}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="xs"
                className="h-6 text-[11px] bg-background"
                onClick={() => {
                  onResolveConflict?.(activeFilePath, "reload");
                }}
              >
                Reload Remote
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="h-6 text-[11px]"
                onClick={() => {
                  onResolveConflict?.(activeFilePath, "force_mine");
                }}
              >
                Keep Mine (Overwrite)
              </Button>
            </div>
          </div>
        ) : null}

        {/* Monaco Editor Container */}
        <div className="flex-1 min-h-0 relative">
          {activeFile && monacoLoad.status !== "ready" ? (
            <EditorCodeMonacoStatus
              state={monacoLoad}
              onRetry={retryMonacoLoad}
            />
          ) : activeFile && MonacoEditor ? (
            <MonacoEditor
              height="100%"
              path={getThemeModelUri(workspaceScope, activeFilePath)}
              language={getLanguage(activeFilePath)}
              defaultValue={getInitialEditorContent(activeFilePath)}
              onChange={handleContentChange}
              beforeMount={handleEditorWillMount}
              onMount={handleEditorDidMount}
              theme="vs-dark"
              options={monacoEditorOptions}
            />
          ) : activePublicTextMetadata && isEditablePublicTextPath(activeFilePath) ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
              {publicTextQuery.isError ? <>
                Could not load this public text file.
                <Button variant="outline" size="sm" onClick={() => void publicTextQuery.refetch()}>Retry</Button>
              </> : <>Loading public text file…</>}
            </div>
          ) : activeTextBlobMetadata ? (
            <div className="flex h-full flex-col min-h-0">
              <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
                <span>
                  Read-only UTF-8 data file stored in R2 (
                  {activeTextBlobMetadata.sizeBytes.toLocaleString()} bytes)
                  {activeTextBlobMetadata.sizeBytes > 1024 * 1024
                    ? " — exceeds the 1 MiB inline edit limit; edit locally and re-import to update."
                    : " — externalized to keep the initial editor payload bounded; edit locally and re-import to update."}
                </span>
                <span className="font-mono text-[10px]">
                  sha256:{activeTextBlobMetadata.blobDigest.slice(0, 12)}
                </span>
              </div>
              <div className="flex-1 min-h-0 relative">
                {activeTextBlobMetadata.sizeBytes >
                MAX_EDITOR_TEXT_BLOB_PREVIEW_BYTES ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">
                      {activeTextBlobMetadata.path}
                    </p>
                    <p>
                      This UTF-8 data file (
                      {activeTextBlobMetadata.sizeBytes.toLocaleString()} bytes)
                      exceeds the 10 MiB inline preview limit. Its full contents
                      are stored intact in R2 and included in builds.
                    </p>
                  </div>
                ) : textBlobQuery.isError ? (
                  <div
                    className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
                    role="status"
                  >
                    Could not load this UTF-8 data file.
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void textBlobQuery.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                ) : textBlobQuery.data && MonacoEditor ? (
                  <div className="flex h-full flex-col">
                    {textBlobQuery.data.content.includes("\0") ? (
                      <div
                        className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200"
                        role="status"
                      >
                        Read-only: contains literal NUL (<code>\x00</code>)
                        bytes preserved verbatim in R2 to keep its original
                        SHA-256 hash intact for build integrity checks.
                      </div>
                    ) : null}
                    <div className="min-h-0 flex-1">
                      <MonacoEditor
                        height="100%"
                        path={getThemeModelUri(workspaceScope, activeFilePath)}
                        language={getLanguage(activeFilePath)}
                        value={
                          textBlobQuery.data.content.includes("\0")
                            ? textBlobQuery.data.content.replace(/\0/g, "\\x00")
                            : textBlobQuery.data.content
                        }
                        theme="vs-dark"
                        options={{
                          ...MONACO_BASE_EDITOR_OPTIONS,
                          readOnly: true,
                          domReadOnly: true,
                        }}
                      />
                    </div>
                  </div>
                ) : monacoLoad.status !== "ready" ? (
                  <EditorCodeMonacoStatus
                    state={monacoLoad}
                    onRetry={retryMonacoLoad}
                  />
                ) : (
                  <div
                    className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
                    role="status"
                  >
                    Loading UTF-8 data file…
                  </div>
                )}
              </div>
            </div>
          ) : binaryFileByPath.has(activeFilePath) ? (
            <EditorCodeBinaryFile
              file={binaryFileByPath.get(activeFilePath)!}
              busy={binaryWriteMutation.isPending || deleteMutation.isPending}
              onReplace={() => startReplace(activeFilePath)}
              onDelete={() => handleDeleteFile(activeFilePath)}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Select a file from the explorer to begin editing.
            </div>
          )}
        </div>
        <EditorCodeStatusPanel
          open={bottomPanelOpen}
          activeTab={bottomPanelTab}
          onActiveTabChange={setBottomPanelTab}
          onClose={() => setBottomPanelOpen(false)}
          diagnostics={diagnostics}
          output={outputLines}
          onOpenDiagnostic={(diagnostic) =>
            handleOpenLocation(
              diagnostic.path,
              diagnostic.line,
              diagnostic.column,
            )
          }
        />
        <footer className="flex h-6 shrink-0 items-center border-t bg-card px-2 text-[10px] text-muted-foreground">
          <button
            type="button"
            className="flex h-full items-center gap-1 px-1.5 hover:bg-muted hover:text-foreground"
            onClick={() => {
              setBottomPanelTab("problems");
              setBottomPanelOpen(true);
            }}
          >
            <AlertCircle className="size-3" />
            {diagnostics.filter((item) => item.severity === "error").length}
            <span className="ml-1">△</span>
            {diagnostics.filter((item) => item.severity === "warning").length}
          </button>
          {dirtyPaths.length > 0 ? (
            <span className="ml-2">{dirtyPaths.length} unsaved</span>
          ) : null}
          <EditorCursorPositionStatus store={cursorPositionStore} />
          <span className="px-1.5">UTF-8</span>
          <span className="px-1.5 capitalize">
            {activeFilePath ? getLanguage(activeFilePath) : "Plain Text"}
          </span>
        </footer>
      </div>
      <EditorCodeCommandCenter
        mode={commandCenterMode}
        onModeChange={setCommandCenterMode}
        files={files}
        commands={editorCommands}
        onOpenFile={handleOpenFile}
      />
      <EditorLocalSyncDialog
        open={localSyncDialogOpen}
        onOpenChange={setLocalSyncDialogOpen}
        storefrontId={storefrontId}
        themeId={themeId}
      />
      <Dialog
        open={starterBootstrapDialogOpen}
        onOpenChange={setStarterBootstrapDialogOpen}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <PackagePlus className="size-4 text-primary" />
              Set up TanStack Start
            </DialogTitle>
            <DialogDescription>
              Add the managed Starter Theme files in one atomic change. Existing
              authored files are kept; only missing files and safe starter
              upgrades are included.
            </DialogDescription>
          </DialogHeader>
          {starterBootstrapPlan ? (
            <div className="mt-4 space-y-3 text-xs">
              <div className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-2">
                <span className="text-muted-foreground">Workspace changes</span>
                <span className="font-medium">
                  {starterBootstrapPlan.files.length +
                    starterBootstrapPlan.deletions.length}
                </span>
              </div>
              {starterBootstrapPlan.files.length > 0 ||
              starterBootstrapPlan.deletions.length > 0 ? (
                <div className="max-h-56 overflow-auto rounded-md border bg-card p-2 font-mono">
                  {starterBootstrapPlan.files.map((file) => (
                    <div
                      key={`${file.operation}:${file.path}`}
                      className="flex items-center gap-2 px-2 py-1"
                    >
                      <span
                        className={cn(
                          "w-12 shrink-0 text-[10px] uppercase",
                          file.operation === "create"
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-amber-600 dark:text-amber-400",
                        )}
                      >
                        {file.operation}
                      </span>
                      <span className="truncate text-muted-foreground">
                        {file.path}
                      </span>
                    </div>
                  ))}
                  {starterBootstrapPlan.deletions.map((file) => (
                    <div
                      key={`delete:${file.path}`}
                      className="flex items-center gap-2 px-2 py-1"
                    >
                      <span className="w-12 shrink-0 text-[10px] uppercase text-red-600 dark:text-red-400">
                        delete
                      </span>
                      <span className="truncate text-muted-foreground">
                        {file.path}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-md border border-dashed px-3 py-5 text-center text-muted-foreground">
                  Starter files are already up to date.
                </div>
              )}
              {starterBootstrapPlan.deletions.length > 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  Legacy files are removed only when their contents still match
                  an untouched Morph starter copy.
                </p>
              ) : null}
            </div>
          ) : null}
          <DialogFooter className="mt-5">
            <Button
              type="button"
              variant="outline"
              onClick={() => setStarterBootstrapDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={
                !starterBootstrapPlan ||
                (starterBootstrapPlan.files.length === 0 &&
                  starterBootstrapPlan.deletions.length === 0) ||
                starterBootstrapApplyMutation.isPending ||
                dirtyPaths.length > 0
              }
              onClick={() => {
                if (!starterBootstrapPlan) return;
                starterBootstrapApplyMutation.mutate(
                  starterBootstrapPlan.sourceGeneration,
                );
              }}
            >
              {starterBootstrapApplyMutation.isPending ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              Apply changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={manifestMigrationDialogOpen}
        onOpenChange={setManifestMigrationDialogOpen}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileJson className="size-4 text-primary" />
              Remove legacy theme manifest
            </DialogTitle>
            <DialogDescription>
              This is a server-owned migration for the legacy
              <code className="mx-1 rounded bg-muted px-1 py-0.5 text-[11px]">
                morph.theme.json
              </code>
              file. The server re-reads the current source and documents before
              applying it, so a blocked or stale plan makes no changes.
            </DialogDescription>
          </DialogHeader>
          {manifestMigrationPreviewQuery.isFetching ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <LoaderCircle className="size-3.5 animate-spin" />
              Checking migration safety…
            </div>
          ) : manifestMigrationPreviewQuery.error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-3 text-xs text-destructive">
              {manifestMigrationPreviewQuery.error instanceof Error
                ? manifestMigrationPreviewQuery.error.message
                : "Failed to check migration safety."}
            </div>
          ) : manifestMigrationPreviewQuery.data ? (
            <div className="mt-4 space-y-3 text-xs">
              <div className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-2">
                <span className="text-muted-foreground">Server decision</span>
                <span
                  className={cn(
                    "font-medium",
                    manifestMigrationPreviewQuery.data.status === "ready"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : manifestMigrationPreviewQuery.data.status === "blocked"
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-muted-foreground",
                  )}
                >
                  {manifestMigrationPreviewQuery.data.status}
                </span>
              </div>
              {manifestMigrationPreviewQuery.data.status === "ready" ? (
                <div className="space-y-2 rounded-md border px-3 py-3">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      Document references to rewrite
                    </span>
                    <span className="font-medium">
                      {manifestMigrationPreviewQuery.data.rewriteCount}
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    The pre-migration source is preserved as a revision. Only
                    the current mutable documents are rewritten; immutable
                    history remains untouched.
                  </p>
                </div>
              ) : null}
              {manifestMigrationPreviewQuery.data.blockers.length > 0 ? (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-3 text-amber-700 dark:text-amber-300">
                  <p className="font-medium">Migration is blocked</p>
                  <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px]">
                    {manifestMigrationPreviewQuery.data.blockers.map(
                      (blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ),
                    )}
                  </ul>
                </div>
              ) : null}
              {manifestMigrationPreviewQuery.data.warnings?.length > 0 ? (
                <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-3 text-sky-700 dark:text-sky-300">
                  <p className="font-medium">Compatibility notes</p>
                  <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px]">
                    {manifestMigrationPreviewQuery.data.warnings.map(
                      (warning) => (
                        <li key={warning}>{warning}</li>
                      ),
                    )}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
          <DialogFooter className="mt-5">
            <Button
              type="button"
              variant="outline"
              onClick={() => setManifestMigrationDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={
                manifestMigrationPreviewQuery.data?.status !== "ready" ||
                dirtyPaths.length > 0 ||
                manifestMigrationMutation.isPending
              }
              onClick={() => manifestMigrationMutation.mutate()}
            >
              {manifestMigrationMutation.isPending ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              Remove manifest
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <EditorThemeDependenciesDialog
        open={dependenciesDialogOpen}
        onOpenChange={setDependenciesDialogOpen}
        storefrontId={storefrontId}
        themeId={themeId}
        sourceRevisionId={dependencySourceRevisionId}
      />
      <EditorExternalAssetsDialog
        open={externalAssetsDialogOpen}
        onOpenChange={setExternalAssetsDialogOpen}
        storefrontId={storefrontId}
        themeId={themeId}
      />
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        accept={THEME_PUBLIC_ACCEPT}
        className="hidden"
        aria-label="Upload files to the chosen folder"
        data-code-upload-input
        onChange={handleUploadChosen}
      />
      <input
        ref={replaceInputRef}
        type="file"
        accept={THEME_PUBLIC_ACCEPT}
        className="hidden"
        aria-label="Replace binary file"
        data-code-replace-input
        onChange={handleReplaceChosen}
      />
      <AlertDialog
        open={pendingConfirmation !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingConfirmation?.kind === "close-file"
                ? "Discard unsaved changes?"
                : pendingConfirmation?.kind === "delete-folder"
                  ? "Delete folder?"
                  : "Delete file?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingConfirmation?.kind === "close-file"
                ? `Close “${pendingConfirmation.path}” and discard its unsaved changes?`
                : pendingConfirmation?.kind === "delete-folder"
                  ? `Removes “${pendingConfirmation.path}” and its ${pendingConfirmation.fileCount} file${pendingConfirmation.fileCount === 1 ? "" : "s"} from the workspace. Anything still importing them renders a gap until they are back. Restore this from the file history.`
                  : pendingConfirmation
                    ? `Removes “${pendingConfirmation.path}” from the workspace. Anything still importing it renders a gap until it is back. Restore this from the file history.`
                    : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pendingConfirmation &&
          pendingConfirmation.kind !== "close-file" &&
          pendingConfirmation.review ? (
            <PublicUrlReview
              changes={pendingConfirmation.review.changes}
              scan={pendingConfirmation.review.scan}
            />
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const confirmation = pendingConfirmation;
                setPendingConfirmation(null);
                if (!confirmation) return;
                if (confirmation.kind === "close-file") {
                  performCloseTab(confirmation.path);
                } else if (confirmation.kind === "delete-file") {
                  performDeleteFile(confirmation.path);
                } else {
                  deleteFolderMutation.mutate(confirmation.path);
                }
              }}
            >
              {pendingConfirmation?.kind === "close-file"
                ? "Discard"
                : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog
        open={copyingAsset !== null}
        onOpenChange={(open) => {
          if (!open) setCopyingAsset(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy to public/</DialogTitle>
            <DialogDescription>
              Code can then use the image by its URL.
            </DialogDescription>
          </DialogHeader>
          {copyingAsset ? (
            <CopyAssetToPublicForm
              asset={copyingAsset}
              suggestedPath={suggestPublicAssetPath({
                folder: "public/images",
                asset: copyingAsset,
                existingPaths: new Set([
                  ...binaryFileByPath.keys(),
                  ...files.map((file) => file.path),
                ]),
              })}
              existingPaths={
                new Set([
                  ...binaryFileByPath.keys(),
                  ...files.map((file) => file.path),
                ])
              }
              pending={copyAssetMutation.isPending}
              onCancel={() => setCopyingAsset(null)}
              onConfirm={(path) => {
                const asset = copyingAsset;
                setCopyingAsset(null);
                copyAssetMutation.mutate({ asset, path });
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <PublicUrlMoveDialog
        review={binaryMoveReview}
        pending={moveMutation.isPending || binaryCopyMutation.isPending}
        onClose={() => setBinaryMoveReview(null)}
        onAcknowledgedChange={(acknowledged) =>
          setBinaryMoveReview((current) =>
            current ? { ...current, acknowledged } : current,
          )
        }
        onChoose={({ kind, publicUrlRewrite }) => {
          const review = binaryMoveReview;
          setBinaryMoveReview(null);
          if (!review) return;
          const onSuccess = () => review.onDone?.();
          if (kind === "copy") {
            binaryCopyMutation.mutate(
              {
                copies: review.binaryMoves,
                ...(publicUrlRewrite ? { publicUrlRewrite } : {}),
              },
              { onSuccess },
            );
          } else {
            moveMutation.mutate(
              {
                moves: review.moves,
                ...(publicUrlRewrite ? { publicUrlRewrite } : {}),
              },
              { onSuccess },
            );
          }
        }}
      />
    </div>
  );
});

export const EditorCodeWorkspace = memo(EditorCodeWorkspaceContent);

/** Whether a save in this Theme was sent and never answered. */
function hasUnconfirmedSave(scope: {
  storefrontId: string;
  themeId: string;
}): boolean {
  return (
    unconfirmedPaths(
      useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(scope.storefrontId, scope.themeId),
    ).length > 0
  );
}

/**
 * Whether only the author may send this file again: its last save was
 * refused for an earlier sign-in, or because the Theme moved on (a source
 * conflict, resolved by the notice's Save my changes).
 */
function isHeldFromAutoSave(
  scope: { storefrontId: string; themeId: string },
  path: string,
): boolean {
  const file = useThemeWorkspaceStore
    .getState()
    .getWorkspaceFiles(scope.storefrontId, scope.themeId)[path];
  return Boolean(file?.refusedEarlier || file?.sourceConflict);
}
