import { Fragment } from "react";
import { AstroLayerTree } from "./astro-layer-tree";
import { editableNodeIcon } from "./editor-node-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { AstroDesignNotice } from "@/lib/storefront/editor/astro-design-focus";
import {
  ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
  ASTRO_SECTIONS_UNCONFIRMED_MESSAGE,
  type AstroPanelSection,
} from "@/lib/storefront/editor/astro-section-visibility";
import { isPageStandInId } from "@/lib/storefront/editor/page-stand-in";
import { missingSectionComponentPath } from "@/lib/storefront/editor/preview-compile-failure";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import { Input } from "@/components/ui/input";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
} from "@/components/ui/sidebar";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import {
  isThemeEndpointRoute,
  type ThemeRouteRecord,
} from "@/lib/storefront/compiler/theme-route-registry";
import {
  EditorAddPageDialog,
  type AddPageResult,
} from "./editor-add-page-dialog";
import type { ThemeRouteSectionOption } from "@/lib/storefront/compiler/theme-route-sections";
import type { EditorUnboundSection } from "@/lib/storefront/editor/editor-section-model";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import type {
  PreviewEditableNode,
  PreviewSelectionRestoreTarget,
} from "@/lib/storefront/editor/preview-protocol";
import { isGeneratedElementName } from "@/lib/storefront/editor/theme-instance-style-source";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { cn } from "@/lib/utils";
import { PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import {
  planSectionDragEnd,
  planSectionDragOver,
} from "./section-reorder-gesture";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Blocks,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  EyeOff,
  Layers3,
  Link,
  PenLine,
  Plus,
  FileCode2,
  Globe,
  CircleAlert,
  Trash2,
} from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import { splitPageRoots } from "@/lib/storefront/editor/page-structure";
import {
  resolveEditorTemplate,
  routeOwnsDocument,
  templateAppliesToAddress,
} from "./editor-template";
import { EditorPagesSearch } from "./editor-pages-search";
import {
  GLOBAL_LAYOUT_LABEL,
  SHARED_LAYOUT_HINT,
} from "./editor-layout-labels";
import { parseThemeSourceLocation } from "@/lib/storefront/compiler/theme-source-location-plugin";

/**
 * What a reorder reports back.
 *
 * The shell's implementation throws on every failure and returns
 * `{ success: true }` otherwise, so the failure branch below is defensive
 * rather than exercised. It is declared because the prop is an extension
 * point: a route that reports a failure instead of throwing needs somewhere to
 * say so, and `Promise<unknown>` here is what let an `any` sit on the panel's
 * error path.
 */
export type SectionReorderResult = {
  success: boolean;
  message?: string;
};

/**
 * Which tree row selected an editable node: a section row standing for its
 * single preview root, or a field row below it. Recorded by the editor as a
 * selection branch only (`[morph:content-hold]`).
 */
export type EditableNodeSelectRow = "section-root" | "field-row";

export type EditorSectionsPanelProps = {
  railPanel?: "pages" | "sections";
  context: StorefrontThemeEditorDTO;
  search: StorefrontThemeEditorSearch;
  style?: React.CSSProperties;
  className?: string;
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void;
  onSectionOrderChange: (sectionIds: string[]) => void;
  onSaveStateChange: (state: "idle" | "saving" | "error") => void;
  onReorderSections?: (
    sectionIds: string[],
  ) => Promise<SectionReorderResult | void>;
  onToggleSectionEnabled?: (sectionId: string, enabled: boolean) => void;
  documentPresentationReady?: boolean;
  /** Said instead of "syncing" when the preview cannot confirm presentation. */
  documentPresentationPausedReason?: string | null;
  layersUnavailable?: boolean;
  onBranch?:(node:PreviewEditableNode,action:"expand"|"collapse"|"more")=>void;
  editableNodes?: readonly PreviewEditableNode[];
  activeSelection?: EditorSelectionDescriptor | null;
  onSelectEditableNode?: (
    target: PreviewSelectionRestoreTarget,
    row: EditableNodeSelectRow,
  ) => void;
  /** Source route currently rendered by the Design preview. */
  activeRoute?: ThemeRouteRecord | null;
  /**
   * Shared layout slots known from Theme source before the preview iframe is
   * ready. Runtime structure later enriches these rows with DOM children.
   */
  sourceLayoutRoots?: Readonly<{
    before: readonly string[];
    after: readonly string[];
  }>;
  /**
   * The URL already points at a source route, but its file tree has not been
   * loaded yet. Keep the previous template sections out of the first paint so
   * the tree never briefly shows a different page.
   */
  routeStructurePending?: boolean;
  /**
   * Sections the layout owns, which every page renders.
   *
   * They appear in this page's document so the tree can show them, but they
   * belong to another one, and only the page's own sections can be reordered.
   */
  sharedSectionIds?: ReadonlySet<string>;
  /**
   * The Theme's file paths, to mark a section whose component file is gone
   * as one that cannot render rather than leave it looking like the rest.
   */
  themeFilePaths?: ReadonlySet<string>;
  /**
   * Source paths and section ids whose definition is shared by more than one
   * rendered page. A child delete would otherwise rewrite the shared TSX.
   */
  sharedLayoutPaths?: ReadonlySet<string>;
  themeRoutes?: readonly ThemeRouteRecord[];
  /** Warm a route before navigation commits. */
  onPrefetchThemeRoute?: (route: ThemeRouteRecord) => void;
  onOpenThemeRoute?: (route: ThemeRouteRecord) => void;
  /** Explicit "show me the source" action on a page row. */
  onOpenThemeRouteCode?: (route: ThemeRouteRecord) => void;
  /**
   * The Theme's framework is not TanStack Start, whose route files and
   * `content()` slots are what pages and sections are. The tree then shows
   * an unavailable state instead of the stored Document's sections, and no
   * page or section structure control is offered, whatever is passed.
   */
  sectionsUnavailableForFramework?: boolean;
  /**
   * The Astro Design status of the section selected on the canvas (lead
   * decision Q2): a row for that section, badged with it, beside the
   * unavailable state. Shown only while the structure is off for the
   * framework, and only for a notice about a section.
   */
  astroSectionNotice?: AstroDesignNotice | null;
  /**
   * D3 Hide on an Astro page: the sections its Document stores, each with
   * the one action the panel offers on them, the eye
   * (`onToggleSectionEnabled`), and why it is off when it is. Shown only
   * while the structure is off for the framework; no add, reorder, rename
   * or delete.
   */
  astroSections?: readonly AstroPanelSection[] | null;
  /**
   * The preview opens a page by its address (a document-navigating preview,
   * D3). A dynamic route is a pattern with no address of its own, so it is
   * listed but not opened; its source still opens.
   */
  dynamicRoutesNotOpenable?: boolean;
  onAddPage?: (routePath: string) => Promise<AddPageResult>;
  onDeletePage?: (route: ThemeRouteRecord) => Promise<AddPageResult>;
  pendingPageMutations?: readonly PendingPageMutation[];
  /**
   * Added pages whose preview has not shown them yet, by route path: the
   * page is committed and listed, and its row says where its preview is.
   */
  pagePreviewStatuses?: ReadonlyMap<string, PagePreviewStatus>;
  /**
   * The page on screen cannot be edited in Design yet (its preview is still
   * being prepared). The structure below the pages is shown but paused; the
   * pages themselves, and their source, stay available.
   */
  designPausedReason?: string | null;
  sectionOptions?: readonly ThemeRouteSectionOption[];
  onAddSection?: (option: ThemeRouteSectionOption) => Promise<unknown>;
  unboundSectionCandidates?: readonly EditorUnboundSection[];
  onBindSection?: (candidate: EditorUnboundSection) => Promise<unknown>;
  onDeleteSection?: (
    sectionId: string,
  ) => Promise<EditorEditableNodeDeleteResult>;
  /** Create a page-owned component copy before allowing structural edits. */
  detachableSectionIds?: ReadonlySet<string>;
  onDetachSection?: (
    sectionId: string,
  ) => Promise<EditorEditableNodeDeleteResult>;
  /** `null` clears the name and restores the one derived from the component. */
  onRenameSection?: (
    sectionId: string,
    name: string | null,
  ) => Promise<unknown>;
  onDeleteEditableNode?: (
    node: PreviewEditableNode,
  ) => Promise<EditorEditableNodeDeleteResult>;
};

export type EditorEditableNodeDeleteResult =
  { success: true } | { success: false; message: string };

export type PendingPageMutation = Readonly<{
  routePath: string;
  sourcePath: string;
  kind: "adding" | "deleting";
}>;

export type PagePreviewStatus = "preparing" | "failed";

export const PAGE_PREVIEW_STATUS_TEXT: Readonly<
  Record<PagePreviewStatus, { badge: string; title: string }>
> = {
  preparing: {
    badge: "Preparing preview",
    title: "Page added · Preparing preview",
  },
  failed: { badge: "Preview failed", title: "Page added · Preview failed" },
};

// Preview structure can arrive immediately before this panel commits. Apply
// expansion state in a browser layout effect so the first painted tree already
// has its expected open branches. Falling back to useEffect during SSR keeps
// hydration safe and avoids a server-side useLayoutEffect warning.
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

type EditorSection =
  StorefrontThemeEditorDTO["templates"][number]["document"]["sections"][number];

/** Shared empty tree; a new literal would defeat the identity checks below. */
const NO_SECTIONS: EditorSection[] = [];
const ASTRO_SECTIONS_NOT_ON_PAGE_HINT =
  "Stored, but nothing on this page renders them. Add one to the page to show or hide it.";
const NO_UNBOUND: readonly EditorUnboundSection[] = [];
const NO_EDITABLE_NODES: readonly PreviewEditableNode[] = [];
const NO_PENDING_PAGE_MUTATIONS: readonly PendingPageMutation[] = [];
const NO_LAYOUT_ROOTS: Readonly<{
  before: readonly string[];
  after: readonly string[];
}> = { before: [], after: [] };

/** Shown in the tree for a Theme whose framework is not TanStack Start. */
export const SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE =
  "Sections aren't available for this Theme's framework yet. Edit the source in Code mode.";

type EditorDeleteCandidate =
  | { kind: "section"; sectionId: string; label: string }
  | { kind: "node"; node: PreviewEditableNode; label: string }
  | { kind: "detach"; sectionId: string; label: string };

/** Interim notice for a hidden section; wording is state-based on purpose. */
const HIDDEN_SECTION_NOTICE =
  "Marked as hidden. This section may still appear in the preview and on the public site with its component defaults.";

function SortableSectionRow({
  section,
  displayLabel,
  domIdentity,
  index,
  selected,
  disabled,
  expanded,
  hasChildren,
  onSelect,
  onToggleExpanded,
  onToggleEnabled,
  onRequestDelete,
  onRequestRename,
  deleteDisabled,
  toggleDisabled = false,
  rootNode,
  rootNodeSelected,
  missingComponentPath,
  children,
}: {
  section: EditorSection;
  /** The real preview root's label; CMS section metadata stays on this row. */
  displayLabel: string;
  /** `section#hero` — what the row's element is, shown beside its name. */
  domIdentity?: string;
  index: number;
  selected: boolean;
  disabled: boolean;
  expanded: boolean;
  hasChildren: boolean;
  onSelect: () => void;
  onToggleExpanded: () => void;
  onToggleEnabled: () => void;
  onRequestDelete: () => void;
  /** Absent while the editor has no writable template to store the name in. */
  onRequestRename?: () => void;
  deleteDisabled?: boolean;
  toggleDisabled?: boolean;
  /**
   * The real DOM root represented by this row, when there is one.
   *
   * The row stands for both, which is why it offers one Delete and not two.
   * Removing the section removes the element that rendered it; offering
   * "Delete element" beside it described the same outcome twice and asked the
   * author to tell two destructive actions apart by name.
   */
  rootNode?: PreviewEditableNode | null;
  /** Whether the current selection is that root, rather than the section. */
  rootNodeSelected?: boolean;
  /** The component file this section names, when it is not in the Theme. */
  missingComponentPath?: string | null;
  children?: React.ReactNode;
}) {
  const { ref, handleRef, isDragging } = useSortable({
    id: section.id,
    index,
    disabled,
  });
  return (
    <SidebarMenuItem
      ref={ref}
      // Says this row can be reordered. The shell's rows look the same and
      // carry the same icon, but they are deliberately outside the sortable
      // list, so nothing else in the tree distinguishes a row you can drag
      // from one you cannot.
      data-editor-tree-sortable={disabled ? undefined : "true"}
      // A section row stands for a real element whenever the preview reports a
      // root for it, so it answers the same two questions a node row does.
      // Without this a click on that element selected a row the tree could not
      // report as selected — visibly highlighted, and invisible to anything
      // reading the tree.
      data-editor-tree-node-id={rootNode?.id}
      data-editor-tree-node-selected={
        rootNode && rootNodeSelected ? "true" : undefined
      }
      className={cn(isDragging && "opacity-40")}
    >
      <Collapsible open={expanded} onOpenChange={onToggleExpanded}>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className="group/section flex min-w-0 items-center"
              onClick={onSelect}
              onContextMenu={onSelect}
            >
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30"
                  aria-label={`${expanded ? "Collapse" : "Expand"} section ${section.type}`}
                  aria-expanded={hasChildren ? expanded : undefined}
                  disabled={!hasChildren}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                >
                  {expanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
              </CollapsibleTrigger>
              <SidebarMenuButton
                ref={handleRef}
                type="button"
                size="sm"
                isActive={selected}
                className={cn(
                  "min-w-0 flex-1 px-1.5",
                  isDragging ? "cursor-grabbing" : "cursor-pointer",
                )}
                title={`Select ${section.type}; drag to reorder`}
              >
                <Blocks
                  className="shrink-0 text-muted-foreground group-hover/section:text-sidebar-accent-foreground"
                  data-editor-tree-icon="section"
                  aria-hidden="true"
                />
                <span className="truncate">{displayLabel}</span>
                {missingComponentPath ? (
                  <span
                    className="flex shrink-0 text-destructive"
                    data-editor-tree-cannot-render="true"
                    title={`${missingComponentPath} is not in this Theme, so this section cannot render.`}
                  >
                    <CircleAlert className="size-3.5" aria-hidden="true" />
                    <span className="sr-only">Cannot render</span>
                  </span>
                ) : null}
                {domIdentity ? (
                  <span
                    aria-hidden="true"
                    className="shrink-0 truncate font-mono text-[0.7rem] text-muted-foreground"
                  >
                    {domIdentity}
                  </span>
                ) : null}
              </SidebarMenuButton>
              <SidebarMenuAction
                type="button"
                showOnHover
                disabled={toggleDisabled}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  if (toggleDisabled) return;
                  onToggleEnabled();
                }}
                className={cn(
                  // Active menu buttons use z-30; the visibility action must
                  // remain above that surface or a selected row intercepts
                  // its click (especially when the label carries "Global").
                  "top-1 right-1 z-40 size-5",
                  section.enabled === false && "opacity-100",
                )}
                aria-label={
                  section.enabled === false
                    ? "Show section " + section.type
                    : "Hide section " + section.type
                }
                title={
                  section.enabled === false ? "Show section" : "Hide section"
                }
              >
                {section.enabled === false ? <EyeOff /> : <Eye />}
              </SidebarMenuAction>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-44">
            {onRequestRename ? (
              <ContextMenuItem onSelect={onRequestRename}>
                <PenLine className="size-3.5" />
                <span>Rename</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem
              variant="destructive"
              disabled={deleteDisabled}
              onSelect={onRequestDelete}
            >
              <Trash2 className="size-3.5" />
              <span>Delete</span>
              <span className="ml-auto text-[10px] text-muted-foreground">
                Del
              </span>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        {section.enabled === false ? (
          // Interim notice (M3 P0a). Informational only: it describes the
          // draft Hide, not the published release, and changes no write path.
          <p
            role="note"
            data-editor-hidden-section-notice="true"
            className="px-2 pb-1 text-[0.7rem] leading-snug text-muted-foreground"
          >
            {HIDDEN_SECTION_NOTICE}
          </p>
        ) : null}
        <CollapsibleContent>{children}</CollapsibleContent>
      </Collapsible>
    </SidebarMenuItem>
  );
}

/**
 * A direct route can own the preview DOM without declaring `content(...)`
 * sections. Keep that source tree visible without pretending it is a stored
 * section (which would incorrectly enable reorder, visibility, or delete).
 */
/**
 * What the row's element is, in DOM terms: `section#hero`, or `section`.
 *
 * Secondary to the name on purpose. A Section and a Route already have a name
 * the author chose — "Newsletter", "/products" — and every Starter section is
 * rooted in a `<section>`, so leading with the tag would print the same word
 * down the whole tree. The DOM side is still worth seeing, and is where an
 * authored id shows up for these rows.
 */
function domIdentityOf(
  node: PreviewEditableNode | null | undefined,
  options?: { omitTag?: boolean },
) {
  if (!node?.tagName) return undefined;
  if (node.htmlId) {
    return options?.omitTag
      ? `#${node.htmlId}`
      : `${node.tagName}#${node.htmlId}`;
  }
  return options?.omitTag ? undefined : node.tagName;
}

function RouteTreeRootRow({
  label,
  domIdentity,
  onRequestRename,
  shared,
  selected,
  rootNode,
  rootNodeSelected,
  expanded,
  hasChildren,
  onSelect,
  onToggleExpanded,
  children,
}: {
  label: string;
  /** The element identity beside its name, such as `#site-header`. */
  domIdentity?: string;
  /** Absent for a route row, whose name is its path rather than stored. */
  onRequestRename?: () => void;
  /** Supplied by the layout, so it is on every page rather than this one. */
  shared: boolean;
  selected: boolean;
  /** The real DOM root represented by this row, when there is one. */
  rootNode?: PreviewEditableNode | null;
  /** Whether the current selection is that root, rather than the route. */
  rootNodeSelected?: boolean;
  expanded: boolean;
  hasChildren: boolean;
  onSelect: () => void;
  onToggleExpanded: () => void;
  children?: React.ReactNode;
}) {
  const Icon = shared ? Globe : FileCode2;
  const row = (
    <SidebarMenuItem
      data-editor-tree-node-id={rootNode?.id}
      data-editor-tree-node-selected={
        rootNode && rootNodeSelected ? "true" : undefined
      }
    >
      <Collapsible open={expanded} onOpenChange={onToggleExpanded}>
        <div className="group/layout-root flex min-w-0 items-center">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30"
              aria-label={`${expanded ? "Collapse" : "Expand"} ${
                shared ? "shared layout" : "route"
              } ${label}${shared ? `. ${SHARED_LAYOUT_HINT}` : ""}`}
              aria-expanded={hasChildren ? expanded : undefined}
              disabled={!hasChildren}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              {expanded ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
            </button>
          </CollapsibleTrigger>
          <SidebarMenuButton
            type="button"
            size="sm"
            isActive={selected}
            className="min-w-0 flex-1 cursor-pointer px-1.5 [&>svg]:size-3.5"
            onClick={onSelect}
            title={shared ? SHARED_LAYOUT_HINT : `Select ${label}`}
          >
            <Icon
              className="shrink-0 text-muted-foreground group-hover/layout-root:text-sidebar-accent-foreground"
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">{label}</span>
            {domIdentity ? (
              <span
                aria-hidden="true"
                className="shrink-0 truncate font-mono text-[0.7rem] text-muted-foreground"
              >
                {domIdentity}
              </span>
            ) : null}
            {/* The sidebar has its own surface token; `text-foreground` is
                tuned for the page background and does not clear 4.5:1 here. */}
            {shared ? (
              <span className="ml-auto shrink-0 pl-2 text-[10px] font-medium text-sidebar-foreground">
                {GLOBAL_LAYOUT_LABEL}
              </span>
            ) : null}
          </SidebarMenuButton>
        </div>
        <CollapsibleContent>{children}</CollapsibleContent>
      </Collapsible>
    </SidebarMenuItem>
  );
  if (!onRequestRename) return row;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onSelect={onRequestRename}>
          <PenLine className="size-3.5" />
          <span>Rename</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function selectionMatchesEditableNode(
  node: PreviewEditableNode,
  selection: EditorSelectionDescriptor | null | undefined,
): boolean {
  if (!selection || selection.isSection) return false;
  const target = node.target;
  if (target.fieldPath && selection.fieldPath) {
    return target.fieldPath === selection.fieldPath;
  }
  if (target.nodeId && selection.nodeId) {
    return target.nodeId === selection.nodeId;
  }
  if (target.fieldKey && selection.fieldKey) {
    return target.fieldKey === selection.fieldKey;
  }
  // A plain layout element carries no field, no marker and no element key. Its
  // compile-time source position is the only identity it has, and leaving it
  // out here is what left such an element selected on the canvas with nothing
  // selected in the tree.
  if (target.sourceLocation && selection.sourceLocation) {
    return target.sourceLocation === selection.sourceLocation;
  }
  return Boolean(
    target.elementKey && target.elementKey === selection.elementKey,
  );
}

/**
 * What fills a selected row from the panel's edge, however deep it nests: a
 * layer behind it, moved back by the indents before it.
 */
const TREE_SELECTION_LAYER =
  "before:absolute before:inset-y-0 before:right-0 before:left-(--tree-row-start) before:-z-10 before:rounded-md before:content-['']";
/** Lights the line a list hangs on while the pointer is on one of its rows. */
const TREE_HOVERED_LINE =
  "has-[>li>div>div>[data-editor-tree-row]:hover]:border-sidebar-accent-foreground/60";
/** One `SidebarMenuSub` in: its margin, border and padding. */
const TREE_INDENT_PX = 19;

function EditableNodeRow({
  node,
  depth,
  selected,
  expanded,
  hasChildren,
  onSelect,
  onToggleExpanded,
  onRequestDelete,
  onRequestDetach,
  deleteDisabled,
  deleteDisabledReason,
  children,
}: {
  node: PreviewEditableNode;
  /** How many lists deep the row is; 1 for the first. */
  depth: number;
  selected: boolean;
  expanded: boolean;
  hasChildren: boolean;
  onSelect: () => void;
  onToggleExpanded: () => void;
  onRequestDelete: () => void;
  onRequestDetach?: () => void;
  deleteDisabled?: boolean;
  deleteDisabledReason?: string;
  children?: React.ReactNode;
}) {
  const icon = editableNodeIcon(node, hasChildren);
  const NodeIcon = icon.component;
  const rowRef = useRef<HTMLDivElement>(null);
  // Picked on the canvas, a row may be far down the tree: bring it into view.
  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <SidebarMenuSubItem
      // Which node this row is, not just whether it is selected. Two rows can
      // read the same — every entry of a repeated field is labelled by the
      // field it fills — so text names a row only when the page happens not to
      // repeat anything.
      data-editor-tree-node-id={node.id}
      data-editor-tree-node-selected={selected ? "true" : undefined}
      isActive={selected}
      style={
        {
          "--tree-row-start": `${-depth * TREE_INDENT_PX}px`,
        } as React.CSSProperties
      }
      className={cn(
        "h-auto min-h-8 gap-0 overflow-visible pl-0 data-[active=false]:hover:bg-transparent! [&>div:first-child]:hidden",
        // The row and everything in it, as one block; the row itself stronger.
        selected && [
          TREE_SELECTION_LAYER,
          "bg-transparent! shadow-none! inset-ring-0! before:bg-blue-500/15",
        ],
      )}
    >
      <Collapsible
        open={expanded}
        onOpenChange={onToggleExpanded}
        className="w-full"
      >
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={rowRef}
              data-editor-tree-row=""
              className={cn(
                "group/tree-row flex h-8 w-full min-w-0 cursor-pointer items-center",
                selected && [TREE_SELECTION_LAYER, "relative before:bg-blue-500/20"],
              )}
              onClick={onSelect}
              onContextMenu={onSelect}
            >
              {hasChildren ? (
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    title={`${expanded ? "Collapse" : "Expand"} ${node.label}`} aria-label={`${expanded ? "Collapse" : "Expand"} ${node.label}`}
                    className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 group-hover/tree-row:text-sidebar-accent-foreground hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {expanded ? (
                      <ChevronDown className="size-3.5" />
                    ) : (
                      <ChevronRight className="size-3.5" />
                    )}
                  </button>
                </CollapsibleTrigger>
              ) : (
                <span
                  className="flex size-6 shrink-0 items-center justify-center"
                  aria-hidden="true"
                >
                  <span className="size-1 rounded-full bg-muted-foreground/50 group-hover/tree-row:bg-sidebar-accent-foreground" />
                </span>
              )}
              <SidebarMenuSubButton
                asChild
                size="sm"
                isActive={selected}
                className="group-hover/tree-row:text-sidebar-accent-foreground active:bg-transparent [&>svg]:size-3.5 [&>svg]:text-current"
              >
                <button
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  className="h-8 min-w-0 flex-1 cursor-pointer text-left"
                  title={
                    node.stableId
                      ? `${node.label} · ${node.stableId}${
                          isGeneratedElementName(node.stableId)
                            ? " (added by the editor)"
                            : ""
                        }`
                      : node.label
                  }
                >
                  <NodeIcon
                    className="shrink-0"
                    data-editor-tree-icon={icon.name}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">{node.label}</span>
                  {node.stableId ? (
                    // Marked rather than named: a style bound to one instance needs
                    // an identity that survives edits, so which elements have one is
                    // worth seeing — but `el-a3f9c2b4d1e0` names nothing, and in
                    // place of "Heading" it would make the tree unreadable.
                    <span
                      aria-hidden="true"
                      data-editor-tree-identity={
                        isGeneratedElementName(node.stableId)
                          ? "generated"
                          : "authored"
                      }
                      className="mr-1 size-1 shrink-0 rounded-full bg-muted-foreground/40 data-[editor-tree-identity=authored]:bg-muted-foreground/70"
                    />
                  ) : null}
                </button>
              </SidebarMenuSubButton>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-44">
            {onRequestDetach ? (
              <ContextMenuItem onSelect={onRequestDetach}>
                <Copy className="size-3.5" />
                <span>Create page copy</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem
              variant="destructive"
              disabled={deleteDisabled}
              onSelect={onRequestDelete}
            >
              <Trash2 className="size-3.5" />
              <span>Delete</span>
              <span
                className="ml-auto text-[10px] text-muted-foreground"
                title={deleteDisabledReason}
              >
                {deleteDisabledReason ? "Shared" : "Del"}
              </span>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        <CollapsibleContent>{children}</CollapsibleContent>
      </Collapsible>
    </SidebarMenuSubItem>
  );
}

type TreeMarks = Readonly<{
  selectedId: string | null;
  expandedIds: ReadonlySet<string>;
}>;

/**
 * Which row is selected and which are open, asked by each row for itself: a
 * selection draws the row it leaves and the one it goes to, not the tree.
 */
function createTreeMarks(first: TreeMarks) {
  let marks = first;
  const listeners = new Set<() => void>();
  return {
    read: () => marks,
    set(next: TreeMarks) {
      if (
        next.selectedId === marks.selectedId &&
        next.expandedIds === marks.expandedIds
      ) {
        return;
      }
      marks = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** What every row is drawn from; the same one while only the marks change. */
type EditableNodeTree = Readonly<{
  nodesByParent: ReadonlyMap<string, readonly PreviewEditableNode[]>;
  sharedLayoutPaths?: ReadonlySet<string>;
  detachableSectionIds?: ReadonlySet<string>;
  isDeletable: boolean;
  marks: ReturnType<typeof createTreeMarks>;
  actions: Readonly<{
    select: (node: PreviewEditableNode) => void;
    more: (node: PreviewEditableNode) => void;
    toggle: (node: PreviewEditableNode) => void;
    ask: (candidate: EditorDeleteCandidate) => void;
  }>;
}>;

const EditableNodeList = memo(function EditableNodeList({
  tree,
  sectionId,
  parentId,
  depth,
}: {
  tree: EditableNodeTree;
  sectionId: string;
  parentId: string | null;
  depth: number;
}) {
  const nodes = tree.nodesByParent.get(`${sectionId}\u0000${parentId ?? ""}`);
  if (!nodes?.length) return null;
  return (
    <SidebarMenuSub
      className={cn(
        "ml-3 w-[calc(100%-0.75rem)] gap-0 border-l border-sidebar-border/60 pl-1.5",
        TREE_HOVERED_LINE,
      )}
    >
      {nodes.map((node) => (
        <Fragment key={node.id}>
        {node.branch?.omitted ? <li role="status">{node.branch.omitted} parent layers · {node.branch.trail?.join(" › ")}</li>:null}
        <EditableNodeBranch
          key={node.id}
          tree={tree}
          sectionId={sectionId}
          node={node}
          depth={depth}
        />
        {node.branch?.more ? <li><Button type="button" size="sm" variant="ghost" onClick={()=>tree.actions.more(node)}>Show {node.branch.more} more</Button></li>:null}
        </Fragment>
      ))}
    </SidebarMenuSub>
  );
});

const EditableNodeBranch = memo(function EditableNodeBranch({
  tree,
  sectionId,
  node,
  depth,
}: {
  tree: EditableNodeTree;
  sectionId: string;
  node: PreviewEditableNode;
  depth: number;
}) {
  const { marks, actions, sharedLayoutPaths, detachableSectionIds } = tree;
  const isSelected = () => marks.read().selectedId === node.id;
  const isExpanded = () => marks.read().expandedIds.has(node.id);
  const selected = useSyncExternalStore(marks.subscribe, isSelected, isSelected);
  const legacyExpanded = useSyncExternalStore(marks.subscribe, isExpanded, isExpanded);
  const expanded=node.branch?.open ?? legacyExpanded;
  const hasChildren = node.branch?.children ??
    (tree.nodesByParent.get(`${sectionId}\u0000${node.id}`)?.length ?? 0) > 0;
  const sourcePath = parseThemeSourceLocation(
    node.target.sourceLocation,
  )?.filePath;
  const isSharedScope =
    sharedLayoutPaths?.has(node.target.sectionId) === true ||
    (sourcePath !== undefined && sharedLayoutPaths?.has(sourcePath) === true);
  const onPageItself = isPageStandInId(node.target.sectionId);
  const canDetach =
    isSharedScope && detachableSectionIds?.has(node.target.sectionId);
  return (
    <EditableNodeRow
      node={node}
      depth={depth}
      selected={selected}
      expanded={expanded}
      hasChildren={hasChildren}
      onSelect={() => actions.select(node)}
      onToggleExpanded={() => actions.toggle(node)}
      onRequestDelete={() =>
        actions.ask({ kind: "node", node, label: node.label })
      }
      onRequestDetach={
        canDetach
          ? () =>
              actions.ask({
                kind: "detach",
                sectionId: node.target.sectionId,
                // The copy is of the whole section, not of the node the menu
                // happened to be opened on.
                label: node.target.sectionId,
              })
          : undefined
      }
      deleteDisabled={
        !tree.isDeletable ||
        (!node.target.nodeId && !node.target.sourceLocation) ||
        isSharedScope ||
        onPageItself
      }
      deleteDisabledReason={
        isSharedScope
          ? "Shared component; edit in Code mode or create a page-specific component first."
          : onPageItself
            ? "Part of the page's own code; remove it in Code mode."
            : undefined
      }
    >
      {hasChildren ? (
        <EditableNodeList
          tree={tree}
          sectionId={sectionId}
          parentId={node.id}
          depth={depth + 1}
        />
      ) : null}
    </EditableNodeRow>
  );
});

export const EditorSectionsPanel = memo(function EditorSectionsPanel({
  railPanel,
  context,
  search,
  style,
  className,
  onSearchChange,
  onSectionOrderChange,
  onSaveStateChange,
  onReorderSections,
  onToggleSectionEnabled,
  documentPresentationReady = true,
  documentPresentationPausedReason = null,
  onBranch,
  layersUnavailable,
  editableNodes,
  activeSelection,
  onSelectEditableNode,
  activeRoute = null,
  sourceLayoutRoots = NO_LAYOUT_ROOTS,
  routeStructurePending = false,
  sharedSectionIds,
  themeFilePaths,
  sharedLayoutPaths,
  themeRoutes = [],
  onPrefetchThemeRoute,
  onOpenThemeRoute,
  onOpenThemeRouteCode,
  sectionsUnavailableForFramework = false,
  astroSectionNotice = null,
  astroSections = null,
  dynamicRoutesNotOpenable = false,
  onAddPage: onAddPageProp,
  onDeletePage: onDeletePageProp,
  pendingPageMutations = NO_PENDING_PAGE_MUTATIONS,
  pagePreviewStatuses,
  designPausedReason = null,
  sectionOptions = [],
  onAddSection: onAddSectionProp,
  unboundSectionCandidates: unboundSectionCandidatesProp = NO_UNBOUND,
  onBindSection: onBindSectionProp,
  onDeleteSection,
  detachableSectionIds,
  onDetachSection,
  onRenameSection,
  onDeleteEditableNode,
}: EditorSectionsPanelProps) {
  const structureOff = sectionsUnavailableForFramework;
  // A section the page never renders has no working control: said once for
  // all of them instead of a refused eye and the same reason on every row.
  // Nor is one listed as the page's while nothing says that it is: an
  // imported site still has the template's stored sections, and shows none.
  const astroSectionsOnPage = (astroSections ?? []).filter(
    (section) =>
      section.toggleUnavailable !== ASTRO_SECTION_NOT_ON_PAGE_MESSAGE &&
      section.toggleUnavailable !== ASTRO_SECTIONS_UNCONFIRMED_MESSAGE,
  );
  const astroSectionsNotOnPage = (astroSections ?? []).filter(
    (section) => section.toggleUnavailable === ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
  );
  const onAddPage = structureOff ? undefined : onAddPageProp;
  const onDeletePage = structureOff ? undefined : onDeletePageProp;
  const onAddSection = structureOff ? undefined : onAddSectionProp;
  const onBindSection = structureOff ? undefined : onBindSectionProp;
  const unboundSectionCandidates = structureOff
    ? NO_UNBOUND
    : unboundSectionCandidatesProp;
  const pageRoutes = useMemo(
    () => themeRoutes.filter((route) => !isThemeEndpointRoute(route)),
    [themeRoutes],
  );
  const endpointRoutes = useMemo(
    () => themeRoutes.filter(isThemeEndpointRoute),
    [themeRoutes],
  );
  const deletingPageSourcePaths = useMemo(
    () =>
      new Set(
        pendingPageMutations
          .filter((mutation) => mutation.kind === "deleting")
          .map((mutation) => mutation.sourcePath),
      ),
    [pendingPageMutations],
  );
  const addingPageMutations = useMemo(
    () =>
      pendingPageMutations.filter(
        (mutation) =>
          mutation.kind === "adding" &&
          !pageRoutes.some(
            (route) =>
              route.path === mutation.routePath ||
              route.sourcePath === mutation.sourcePath,
          ),
      ),
    [pageRoutes, pendingPageMutations],
  );
  const pageCount = pageRoutes.length + addingPageMutations.length;
  const routeOpenable = (route: ThemeRouteRecord) =>
    !(dynamicRoutesNotOpenable && route.dynamic);
  const openablePageRoutes = useMemo(
    () =>
      dynamicRoutesNotOpenable
        ? pageRoutes.filter((route) => !route.dynamic)
        : pageRoutes,
    [dynamicRoutesNotOpenable, pageRoutes],
  );
  const activeTemplate = resolveEditorTemplate(context, search);
  const previewEditableNodes = editableNodes ?? NO_EDITABLE_NODES;
  const documentSections = activeTemplate?.document.sections ?? NO_SECTIONS;
  // A route whose kind has no template still loads the editor against a
  // borrowed one. Showing that template's sections here is what let the panel
  // offer the product template for editing while an About page was previewed,
  // so the tree falls back to the route's own structure instead.
  // Memoised because an effect below syncs state from this array by identity:
  // returning a fresh `[]` each render sets state on every render, which is an
  // infinite loop rather than an empty tree.
  const sourceSections = useMemo(() => {
    // A route with a document of its own lists its sections even before that
    // document exists: the shell hands this panel the route's structure in
    // place of the borrowed template's, and the first write creates the
    // document they are stored in.
    if (
      !templateAppliesToAddress(activeTemplate, search) &&
      !routeOwnsDocument(search.routePath)
    ) {
      return NO_SECTIONS;
    }
    const all = documentSections;
    // The shell's sections are in this document so the tree can show them,
    // but they are not this page's to order: reordering rewrites the route
    // file, and the route does not declare the layout's slots. Leaving them
    // in the sortable list meant dragging Header sent the route a slot id it
    // had never heard of, which came back as a failed save and looked like
    // the drag doing nothing. Out of this list they render as page roots,
    // which is what they are.
    if (!sharedSectionIds?.size) return all;
    const own = all.filter((section) => !sharedSectionIds.has(section.id));
    return own.length === all.length ? all : own;
  }, [activeTemplate, documentSections, search.routePath, sharedSectionIds]);
  const [sections, setSections] = useState(sourceSections);
  const sectionsRef = useRef(sourceSections);
  const dragStartSectionsRef = useRef<EditorSection[] | null>(null);
  const [expandedSectionIds, setExpandedSectionIds] = useState<Set<string>>(
    () => new Set(search.section ? [search.section] : []),
  );
  const [expandedNodeIds, setExpandedNodeIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [pagesExpanded, setPagesExpanded] = useState(true);
  const [addPageOpen, setAddPageOpen] = useState(false);
  const [addPageDraft, setAddPageDraft] = useState<{
    value: string;
    error: string;
  } | null>(null);
  const [pageToDelete, setPageToDelete] = useState<ThemeRouteRecord | null>(
    null,
  );
  const [pageDeleteError, setPageDeleteError] = useState<string | null>(null);
  const [deleteCandidate, setDeleteCandidate] =
    useState<EditorDeleteCandidate | null>(null);
  const [isDeletePending, setIsDeletePending] = useState(false);
  const [renameCandidate, setRenameCandidate] = useState<{
    sectionId: string;
    /** What the row reads now, so the field opens on the current name. */
    current: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renamePending, setRenamePending] = useState(false);
  const nodesByParent = useMemo(() => {
    const result = new Map<string, PreviewEditableNode[]>();
    for (const node of previewEditableNodes) {
      const key = `${node.sectionId}\u0000${node.parentId ?? ""}`;
      const siblings = result.get(key) ?? [];
      siblings.push(node);
      result.set(key, siblings);
    }
    return result;
  }, [previewEditableNodes]);
  /**
   * A Document section is represented in the preview by a transparent
   * platform wrapper around the component's real root. The wrapper owns the
   * CMS actions, while the first DOM node is the visual identity. Treat a
   * single top-level node as the section row itself; only its descendants are
   * rendered below it. If a component returns a fragment with multiple roots,
   * keep all of those roots as children so no content disappears.
   */
  const normalizedSectionTree = (sectionId: string) => {
    const roots = nodesByParent.get(`${sectionId}\u0000`) ?? [];
    const root = roots.length === 1 ? (roots[0] ?? null) : null;
    const childParentId = root?.id ?? null;
    const children =
      nodesByParent.get(`${sectionId}\u0000${childParentId ?? ""}`) ?? [];
    return { root, children, hasChildren: children.length > 0 };
  };
  const selectNormalizedRoot = (
    sectionId: string,
    root: PreviewEditableNode | null,
  ) => {
    if (root && onSelectEditableNode) {
      onSelectEditableNode(root.target, "section-root");
      return;
    }
    onSearchChange({ section: sectionId });
  };
  const templateSectionIds = useMemo(
    () => new Set(sections.map((section) => section.id)),
    [sections],
  );
  /**
   * The page's own roots: layout shell, route file, Header, Footer.
   *
   * These were shown only when the template had no sections, so Home listed
   * five editable sections and no way to reach the header or footer that were
   * plainly on the canvas -- the same header a product page let you select.
   */
  const layoutRoots = useMemo(() => {
    if (!activeRoute) {
      return { before: [], after: [], shared: new Set<string>() };
    }
    const rendered = splitPageRoots({
      editableNodes: previewEditableNodes,
      templateSectionIds,
      routeSourcePath: activeRoute.sourcePath,
    });
    const renderedIds = new Set([...rendered.before, ...rendered.after]);
    // Theme source already tells us which shared slots wrap the page. Keep
    // those rows present from the first paint, then let the iframe add route
    // roots and DOM children without replacing or renaming the source rows.
    const before = [
      ...sourceLayoutRoots.before.filter((id) => !renderedIds.has(id)),
      ...rendered.before,
    ];
    const after = [
      ...rendered.after,
      ...sourceLayoutRoots.after.filter((id) => !renderedIds.has(id)),
    ];
    return {
      before,
      after,
      shared: new Set([
        ...sourceLayoutRoots.before,
        ...sourceLayoutRoots.after,
        ...rendered.shared,
      ]),
    };
  }, [
    activeRoute,
    previewEditableNodes,
    sourceLayoutRoots,
    templateSectionIds,
  ]);

  const layoutRootIds = useMemo(
    () => [...layoutRoots.before, ...layoutRoots.after],
    [layoutRoots],
  );
  const editableNodeById = useMemo(
    () => new Map(previewEditableNodes.map((node) => [node.id, node])),
    [previewEditableNodes],
  );
  const selectedEditableNode = useMemo(
    () =>
      previewEditableNodes.find(
        (node) =>
          node.sectionId === (activeSelection?.sectionId ?? search.section) &&
          selectionMatchesEditableNode(node, activeSelection),
      ) ?? null,
    [activeSelection, previewEditableNodes, search.section],
  );
  const selectedNodeId = selectedEditableNode?.id ?? null;
  const [treeMarks] = useState(() =>
    createTreeMarks({
      selectedId: selectedNodeId,
      expandedIds: expandedNodeIds,
    }),
  );
  // Before the browser paints, so that the row is marked with the rest.
  useIsomorphicLayoutEffect(() => {
    treeMarks.set({ selectedId: selectedNodeId, expandedIds: expandedNodeIds });
  }, [treeMarks, selectedNodeId, expandedNodeIds]);
  const branchRef=useRef(onBranch);
  useIsomorphicLayoutEffect(()=>{branchRef.current=onBranch},[onBranch]);
  const selectNodeRef = useRef(onSelectEditableNode);
  useIsomorphicLayoutEffect(() => {
    selectNodeRef.current = onSelectEditableNode;
  });
  const treeActions = useMemo<EditableNodeTree["actions"]>(
    () => ({
      select: (node) => selectNodeRef.current?.(node.target, "field-row"),
      more: (node)=>branchRef.current?.(node,"more"),
      toggle: (node) => node.branch ? branchRef.current?.(node,node.branch.open?"collapse":"expand") :
        setExpandedNodeIds((current) => {
          const next = new Set(current);
          if (next.has(node.id)) next.delete(node.id);
          else next.add(node.id);
          return next;
        }),
      ask: (candidate) => setDeleteCandidate(candidate),
    }),
    [],
  );
  const updateSections = (next: EditorSection[]) => {
    sectionsRef.current = next;
    setSections(next);
    onSectionOrderChange(next.map((section) => section.id));
  };
  const queryClient = useQueryClient();
  const sensors = useMemo(
    () => [
      PointerSensor.configure({
        activationConstraints: [
          new PointerActivationConstraints.Distance({ value: 8 }),
        ],
      }),
    ],
    [],
  );
  const reorderMutation = useMutation({
    onMutate: () => onSaveStateChange("saving"),
    mutationFn: async (sectionIds: string[]) => {
      if (!onReorderSections) {
        throw new Error("This route does not support source reordering.");
      }
      return onReorderSections(sectionIds);
    },
    onSuccess: async (result) => {
      if (result && !result.success) {
        updateSections(sourceSections);
        onSaveStateChange("error");
        toast.error(result.message ?? "Failed to reorder theme sections");
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ).queryKey,
      });
      onSaveStateChange("idle");
    },
    onError: () => {
      updateSections(sourceSections);
      onSaveStateChange("error");
      toast.error("Failed to reorder theme sections");
    },
  });
  const addMutation = useMutation({
    onMutate: () => onSaveStateChange("saving"),
    mutationFn: async (option: ThemeRouteSectionOption) => {
      if (!onAddSection) {
        throw new Error("This route does not support adding sections.");
      }
      return onAddSection(option);
    },
    onSuccess: () => onSaveStateChange("idle"),
    onError: (error) => {
      onSaveStateChange("error");
      toast.error(
        error instanceof Error ? error.message : "Failed to add section",
      );
    },
  });
  const bindMutation = useMutation({
    onMutate: () => onSaveStateChange("saving"),
    mutationFn: async (candidate: EditorUnboundSection) => {
      if (!onBindSection) {
        throw new Error("This section cannot be bound from the current route.");
      }
      return onBindSection(candidate);
    },
    onSuccess: () => onSaveStateChange("idle"),
    onError: (error) => {
      onSaveStateChange("error");
      toast.error(
        error instanceof Error ? error.message : "Failed to bind section",
      );
    },
  });

  const confirmDelete = async () => {
    if (!deleteCandidate || isDeletePending) return;

    setIsDeletePending(true);
    try {
      const result =
        deleteCandidate.kind === "section"
          ? onDeleteSection
            ? await onDeleteSection(deleteCandidate.sectionId)
            : null
          : deleteCandidate.kind === "detach"
            ? onDetachSection
              ? await onDetachSection(deleteCandidate.sectionId)
              : null
            : onDeleteEditableNode
              ? await onDeleteEditableNode(deleteCandidate.node)
              : null;
      if (!result) return;
      if (result.success) {
        setDeleteCandidate(null);
        return;
      }
      toast.error(result.message);
    } finally {
      setIsDeletePending(false);
    }
  };

  useIsomorphicLayoutEffect(() => {
    sectionsRef.current = sourceSections;
    setSections(sourceSections);
  }, [sourceSections]);

  useIsomorphicLayoutEffect(() => {
    const sectionId = search.section;
    if (!sectionId) return;
    setExpandedSectionIds((current) => {
      if (current.has(sectionId)) return current;
      const next = new Set(current);
      next.add(sectionId);
      return next;
    });
  }, [search.section]);

  useIsomorphicLayoutEffect(() => {
    // Only when the layout is all there is. With the template's sections in
    // the tree, opening Header and Footer as well buries them under rows
    // nobody asked to see.
    if (layoutRootIds.length === 0 || sections.length > 0) return;
    setExpandedSectionIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const sectionId of layoutRootIds) {
        if (next.has(sectionId)) continue;
        next.add(sectionId);
        changed = true;
      }
      return changed ? next : current;
    });
  }, [layoutRootIds, sections.length]);

  // A page listed by what it draws starts inside a few elements that only
  // wrap the next one. Opened once for each page, down to where it divides.
  const openedPageRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    const pageId = layoutRootIds.find((id) => isPageStandInId(id));
    if (!pageId || openedPageRef.current === pageId) return;
    openedPageRef.current = pageId;
    setExpandedSectionIds((current) => new Set([...current, pageId]));
    const wrappers: string[] = [];
    let level = nodesByParent.get(`${pageId}\u0000`) ?? [];
    while (level.length === 1 && wrappers.length < 20) {
      wrappers.push(level[0]!.id);
      level = nodesByParent.get(`${pageId}\u0000${level[0]!.id}`) ?? [];
    }
    if (wrappers.length === 0) return;
    setExpandedNodeIds((current) => new Set([...current, ...wrappers]));
  }, [layoutRootIds, nodesByParent]);

  useIsomorphicLayoutEffect(() => {
    if (!selectedEditableNode) return;
    setExpandedSectionIds((current) => {
      if (current.has(selectedEditableNode.sectionId)) return current;
      const next = new Set(current);
      next.add(selectedEditableNode.sectionId);
      return next;
    });
    setExpandedNodeIds((current) => {
      const next = new Set(current);
      let parentId = selectedEditableNode.parentId;
      let changed = false;
      while (parentId) {
        if (!next.has(parentId)) {
          next.add(parentId);
          changed = true;
        }
        parentId = editableNodeById.get(parentId)?.parentId ?? null;
      }
      return changed ? next : current;
    });
  }, [editableNodeById, selectedEditableNode]);

  const isDeleteOffered = Boolean(onDeleteEditableNode);
  const nodeTree = useMemo<EditableNodeTree>(
    () => ({
      nodesByParent,
      sharedLayoutPaths,
      detachableSectionIds,
      isDeletable: isDeleteOffered && !isDeletePending,
      marks: treeMarks,
      actions: treeActions,
    }),
    [
      nodesByParent,
      sharedLayoutPaths,
      detachableSectionIds,
      isDeleteOffered,
      isDeletePending,
      treeMarks,
      treeActions,
    ],
  );
  const renderEditableNodes = (sectionId: string, parentId: string | null) => (
    <EditableNodeList
      tree={nodeTree}
      sectionId={sectionId}
      parentId={parentId}
      depth={1}
    />
  );

  /** A page root the template does not own: the global Header or Footer. */
  const renderLayoutRoot = (sectionId: string): React.ReactNode => {
    const normalized = normalizedSectionTree(sectionId);
    const sectionNodes = normalized.children;
    const sourceName = sectionId.split("/").at(-1) ?? sectionId;
    const sourceStem = sourceName.replace(/\.[cm]?[jt]sx?$/, "");
    // Layout slot ids are storage identities. The starter reserves the
    // `starter-header`/`starter-footer` forms, but exposing that prefix makes
    // the tree read like an implementation detail. Preserve other authored
    // names and only remove the reserved prefix when it identifies one of the
    // two global shell roles.
    const semanticLayoutStem =
      /^(?:starter[-_])?(header|footer)$/i.exec(sourceStem)?.[1] ?? sourceStem;
    const isGlobalShell = /^(header|footer)$/i.test(semanticLayoutStem);
    const rootLabel =
      sectionId === activeRoute?.sourcePath || isPageStandInId(sectionId)
        ? activeRoute?.path === "/"
          ? "Home"
          : (activeRoute?.path ?? sectionId)
        : semanticLayoutStem
            .replace(/[-_]+/g, " ")
            .replace(/\b\w/g, (character) => character.toUpperCase());
    // A route is its path and a shared layout is its file; neither is a plain
    // DOM element, so neither takes its name from one. Deferring to the root's
    // label also renamed the row a moment after it appeared, because the root
    // is only known once the preview has reported its structure — hidden in
    // the Starter by the coincidence of `Header.tsx` being rooted in a
    // `<header>`, and not hidden at all for one rooted in a `<div>`. What the
    // element actually is goes beside the name instead.
    // A layout section stores its name like any other, and the tree should show
    // it. One entry for the whole site means one name everywhere — which is
    // what the "Global" badge on this row tells the author.
    const storedName = documentSections.find(
      (section) => section.id === sectionId,
    )?.name;
    const label = storedName ?? rootLabel;
    return (
      <RouteTreeRootRow
        key={sectionId}
        label={label}
        // Header/Footer already name the semantic element. Showing a second
        // `header`/`footer` tag is redundant; keep an authored id visible as
        // the useful DOM identity when one exists.
        domIdentity={domIdentityOf(normalized.root, {
          omitTag: isGlobalShell,
        })}
        onRequestRename={
          onRenameSection &&
          documentSections.some((section) => section.id === sectionId)
            ? () => {
                setRenameCandidate({ sectionId, current: label });
                setRenameValue(storedName ?? "");
              }
            : undefined
        }
        shared={layoutRoots.shared.has(sectionId)}
        selected={
          (activeSelection?.sectionId ?? search.section) === sectionId &&
          (!activeSelection ||
            activeSelection.isSection ||
            Boolean(
              normalized.root &&
              selectionMatchesEditableNode(normalized.root, activeSelection),
            ))
        }
        rootNode={normalized.root}
        rootNodeSelected={Boolean(
          activeSelection &&
          !activeSelection.isSection &&
          normalized.root &&
          selectionMatchesEditableNode(normalized.root, activeSelection),
        )}
        expanded={expandedSectionIds.has(sectionId)}
        hasChildren={normalized.hasChildren}
        onSelect={() => selectNormalizedRoot(sectionId, normalized.root)}
        onToggleExpanded={() =>
          setExpandedSectionIds((current) => {
            const next = new Set(current);
            if (next.has(sectionId)) next.delete(sectionId);
            else next.add(sectionId);
            return next;
          })
        }
      >
        {sectionNodes.length > 0
          ? renderEditableNodes(sectionId, normalized.root?.id ?? null)
          : null}
      </RouteTreeRootRow>
    );
  };

  // Same conditions and wording as before; only where they are shown moved.
  const syncStatusMessages: string[] = [];
  if (!documentPresentationReady) {
    syncStatusMessages.push(
      documentPresentationPausedReason ??
        "Preview syncing. Content writes are paused.",
    );
  }
  if (designPausedReason) syncStatusMessages.push(designPausedReason);

  // Pages has the rail panel to itself, so its count and Add button sit in the
  // panel's own header; the combined panel keeps them on the Pages group.
  const pageTools = (
    <>
      <span
        // `/70` took a 10px counter to 2.72:1 on white. At this
        // size the text needs 4.5:1, so the dimming has to come
        // from the size, not from washing the colour out.
        className="shrink-0 px-1 text-[10px] tabular-nums text-sidebar-foreground"
        aria-live="polite"
      >
        {pageCount}
      </span>
      {onAddPage ? (
        <button
          type="button"
          className="shrink-0 rounded-md p-1 text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Add page"
          title="Add page"
          onClick={() => {
            setAddPageDraft(null);
            setAddPageOpen(true);
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </>
  );

  return (
    <aside
      style={style}
      className={cn(
        "min-h-0 min-w-0 shrink-0 border-r bg-component max-md:hidden",
        className,
      )}
    >
      <SidebarProvider keyboardShortcut={!railPanel} className="h-full min-h-0 w-full">
        <Sidebar
          collapsible="none"
          className="h-full min-h-0 w-full bg-component"
        >
          {/* Beside the rail, the title sits on the centre line of the rail's
              first button: 44px above the border, which is the extra one. */}
          <SidebarHeader
            className={cn(
              "flex-row items-center gap-2 border-b py-0",
              railPanel
                ? "h-[45px] pr-3 pl-4"
                : "h-[3.25rem] px-3",
            )}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <h2 className="shrink-0 text-sm font-medium">{railPanel ? (railPanel === "pages" ? "Pages" : "Sections") : "Pages & Sections"}</h2>
              {/*
               * Routine preview-sync status lives here, in a slot that is
               * always present at a fixed height, so a status appearing,
               * changing or clearing never moves the Search box, the page
               * list or the Theme structure below. One visible line (full
               * text on hover); any further message stays announced for
               * assistive tech without taking space.
               */}
              <div
                data-preview-sync-status-slot=""
                className="h-4 min-w-0 flex-1 overflow-hidden"
              >
                {syncStatusMessages.map((message, index) => (
                  <div
                    key={index}
                    role="status"
                    title={message}
                    className={
                      index === 0
                        ? "truncate text-[11px] leading-4 text-muted-foreground"
                        : "sr-only"
                    }
                  >
                    {message}
                  </div>
                ))}
              </div>
            </div>
            {railPanel === "pages" && themeRoutes.length > 0 ? pageTools : null}
          </SidebarHeader>

          {!railPanel && themeRoutes.length > 0 ? (
            <EditorPagesSearch
              routes={openablePageRoutes}
              onPrefetchRoute={onPrefetchThemeRoute}
              onOpenRoute={onOpenThemeRoute}
            />
          ) : null}

          {/* The scroll viewport sizes its content as a table, so one long row
              pushed every row's badge past the panel's edge. */}
          <SidebarContent className="min-h-0 w-full select-none [&_[data-slot=scroll-area-viewport]>div]:block!">
          {railPanel !== "sections" && themeRoutes.length > 0 ? (
            <Collapsible open={Boolean(railPanel) || pagesExpanded} onOpenChange={setPagesExpanded}>
              <SidebarGroup
                className={cn(
                  "p-2",
                  railPanel ? "border-0" : "border-b border-solid",
                )}
              >
                {railPanel ? null : (
                <div className="flex items-center gap-1 px-1 pb-1">
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={`${pagesExpanded ? "Collapse" : "Expand"} pages`}
                      aria-expanded={pagesExpanded}
                    >
                      {pagesExpanded ? (
                        <ChevronDown className="size-3.5 shrink-0" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">Pages</span>
                    </button>
                  </CollapsibleTrigger>
                  {pageTools}
                </div>
                )}

                <CollapsibleContent>
                  <SidebarMenu aria-label="Theme pages">
                    {pageRoutes.map((route) => {
                      const isDeleting = deletingPageSourcePaths.has(
                        route.sourcePath,
                      );
                      const previewStatus = pagePreviewStatuses?.get(
                        route.path,
                      );
                      const previewStatusText = previewStatus
                        ? PAGE_PREVIEW_STATUS_TEXT[previewStatus]
                        : null;
                      return (
                        <SidebarMenuItem
                          key={`${route.sourcePath}:${route.path}`}
                          className={
                            isDeleting ? "group/page opacity-60" : "group/page"
                          }
                        >
                          {routeOpenable(route) ? (
                            <SidebarMenuButton
                              type="button"
                              size="sm"
                              className="cursor-pointer"
                              disabled={isDeleting}
                              isActive={(search.routePath ?? "/") === route.path}
                              onMouseEnter={() => onPrefetchThemeRoute?.(route)}
                              onFocus={() => onPrefetchThemeRoute?.(route)}
                              onClick={() => onOpenThemeRoute?.(route)}
                              title={
                                previewStatusText?.title ??
                                `Preview ${route.path}`
                              }
                            >
                              <FileCode2 aria-hidden="true" />
                              <span>
                                {route.path === "/" ? "Home /" : route.path}
                              </span>
                              {isDeleting ? (
                                <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                                  Deleting…
                                </span>
                              ) : previewStatusText ? (
                                <span
                                  className={cn(
                                    "ml-auto shrink-0 text-[10px]",
                                    previewStatus === "failed"
                                      ? "text-destructive"
                                      : "text-muted-foreground",
                                  )}
                                  data-page-preview-status={previewStatus}
                                >
                                  {previewStatusText.badge}
                                </span>
                              ) : null}
                            </SidebarMenuButton>
                          ) : (
                            // A pattern, listed for what it is: no address to
                            // preview, and its source one click away.
                            <SidebarMenuButton
                              type="button"
                              size="sm"
                              disabled
                              title={`${route.path} needs a concrete address to preview. Open its source instead.`}
                            >
                              <FileCode2 aria-hidden="true" />
                              <span>{route.path}</span>
                              <span className="ml-auto shrink-0 text-[10px]">
                                {isDeleting ? "Deleting…" : "Pattern"}
                              </span>
                            </SidebarMenuButton>
                          )}
                          {/* Opening the source is a deliberate act, not what every
                              click on a page happens to do. */}
                          <SidebarMenuAction
                            type="button"
                            disabled={isDeleting}
                            aria-label={`Open ${route.sourcePath}`}
                            title={`Open ${route.sourcePath}`}
                            className="right-8 opacity-0 transition-opacity focus-visible:opacity-100 group-focus-within/page:opacity-100 group-hover/page:opacity-100"
                            onClick={() => onOpenThemeRouteCode?.(route)}
                          >
                            <Code2 aria-hidden="true" />
                          </SidebarMenuAction>
                          {onDeletePage && route.path !== "/" ? (
                            <SidebarMenuAction
                              type="button"
                              disabled={isDeleting}
                              aria-label={`Delete page ${route.path}`}
                              title={`Delete page ${route.path}`}
                              className="opacity-0 transition-opacity focus-visible:opacity-100 group-focus-within/page:opacity-100 group-hover/page:opacity-100"
                              onClick={() => {
                                setPageDeleteError(null);
                                setPageToDelete(route);
                              }}
                            >
                              <Trash2 aria-hidden="true" />
                            </SidebarMenuAction>
                          ) : null}
                        </SidebarMenuItem>
                      );
                    })}
                    {addingPageMutations.map((mutation) => (
                      <SidebarMenuItem
                        key={`pending:${mutation.sourcePath}:${mutation.routePath}`}
                        className="opacity-70"
                      >
                        <SidebarMenuButton type="button" size="sm" disabled>
                          <FileCode2 aria-hidden="true" />
                          <span>{mutation.routePath}</span>
                          <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                            Adding…
                          </span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    ))}
                  </SidebarMenu>
                </CollapsibleContent>
              </SidebarGroup>
            </Collapsible>
          ) : null}

            {railPanel !== "sections" && endpointRoutes.length > 0 ? (
              <Collapsible>
              <SidebarGroup
                className="border-b p-2"
                aria-label="Theme endpoints"
              >
                <CollapsibleTrigger asChild>
                  <Button variant="ghost" size="sm" className="w-full justify-start">
                    <Code2 /> API endpoints ({endpointRoutes.length}) · Code only
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                <SidebarMenu>
                  {endpointRoutes.map((route) => (
                    <SidebarMenuItem key={route.sourcePath}>
                      <SidebarMenuButton
                        type="button"
                        size="sm"
                        disabled={!onOpenThemeRouteCode}
                        onClick={() => onOpenThemeRouteCode?.(route)}
                        title={`Open endpoint source ${route.sourcePath}`}
                      >
                        <Code2 aria-hidden="true" />
                        <span>{route.path}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
                </CollapsibleContent>
              </SidebarGroup>
              </Collapsible>
            ) : null}
            {railPanel !== "pages" && <>
            {unboundSectionCandidates.length > 0 ? (
              <SidebarGroup
                className="border-b border-dashed p-2"
                aria-label="Unbound section candidates"
                inert={Boolean(designPausedReason)}
              >
                <div className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                  Sections needing binding
                </div>
                <SidebarMenu>
                  {unboundSectionCandidates.map((candidate) => (
                    <SidebarMenuItem key={candidate.sourceLocation}>
                      <SidebarMenuButton
                        type="button"
                        size="sm"
                        className="min-w-0"
                        disabled={!candidate.canBind || bindMutation.isPending}
                        onClick={() =>
                          candidate.canBind && bindMutation.mutate(candidate)
                        }
                        title={
                          candidate.canBind
                            ? candidate.owner === "shell"
                              ? `Bind ${candidate.componentName} to Design content on every page`
                              : `Bind ${candidate.componentName} to Design content`
                            : candidate.diagnostic
                        }
                      >
                        {candidate.canBind ? (
                          <Blocks aria-hidden="true" />
                        ) : (
                          <CircleAlert aria-hidden="true" />
                        )}
                        <span className="min-w-0 truncate">
                          {candidate.componentName}
                        </span>
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                          {candidate.canBind
                            ? candidate.owner === "shell"
                              ? "Every page"
                              : "This page"
                            : "Unsupported"}
                        </span>
                      </SidebarMenuButton>
                      {candidate.canBind ? (
                        <SidebarMenuAction
                          type="button"
                          showOnHover
                          aria-label={`Bind ${candidate.componentName}`}
                          title="Enable Design content"
                          disabled={bindMutation.isPending}
                          onClick={() => bindMutation.mutate(candidate)}
                        >
                          <Link aria-hidden="true" />
                        </SidebarMenuAction>
                      ) : null}
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
                <p className="px-1 pt-1 text-[11px] leading-relaxed text-muted-foreground">
                  These components render without a stored content section yet.
                  A layout one binds in the layout, so it applies to every page.
                </p>
              </SidebarGroup>
            ) : null}
            <SidebarGroup
              className="border-0 p-2"
              aria-label="Theme structure"
              inert={Boolean(designPausedReason)}
            >
              {layersUnavailable && <p role="status">Some elements exceed the supported address length.</p>}
              {structureOff ? (
                <>
                  {previewEditableNodes[0]?.astroLayer && onSelectEditableNode ? (
                    <AstroLayerTree
                      onBranch={onBranch} nodes={previewEditableNodes}
                      select={(target) => onSelectEditableNode(target, "field-row")}
                    />
                  ) : (
                    <div
                      className="m-1 rounded-md border border-dashed p-3 text-xs leading-relaxed text-muted-foreground"
                      role="status"
                    >
                      {SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE}
                    </div>
                  )}
                  {/* Others add nothing to the line above. */}
                  {astroSectionsOnPage.length > 0 ? (
                    <SidebarMenu aria-label="Page sections">
                      {astroSectionsOnPage.map((section) => {
                        const reasonId = `astro-section-eye-reason-${section.id}`;
                        const unavailable = section.toggleUnavailable;
                        const label = section.enabled
                          ? `Hide section ${section.label}`
                          : `Show section ${section.label}`;
                        return (
                          <SidebarMenuItem key={section.id}>
                            <div
                              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs"
                              data-astro-section-row={section.id}
                              data-astro-section-enabled={String(
                                section.enabled,
                              )}
                            >
                              <Layers3
                                className="size-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <span
                                className={cn(
                                  "min-w-0 truncate",
                                  !section.enabled &&
                                    "text-muted-foreground line-through",
                                )}
                              >
                                {section.label}
                              </span>
                              {!section.enabled ? (
                                <Badge variant="neutral" className="ml-auto">
                                  Hidden
                                </Badge>
                              ) : null}
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className={cn(
                                  "size-5 shrink-0",
                                  section.enabled && "ml-auto",
                                )}
                                aria-label={label}
                                aria-describedby={
                                  unavailable ? reasonId : undefined
                                }
                                title={unavailable ?? label}
                                disabled={
                                  unavailable !== null ||
                                  !onToggleSectionEnabled
                                }
                                onClick={() =>
                                  onToggleSectionEnabled?.(
                                    section.id,
                                    !section.enabled,
                                  )
                                }
                              >
                                {section.enabled ? <Eye /> : <EyeOff />}
                              </Button>
                            </div>
                            {unavailable ? (
                              <p
                                id={reasonId}
                                className="px-2 pb-1 text-[11px] leading-relaxed text-muted-foreground"
                              >
                                {unavailable}
                              </p>
                            ) : null}
                          </SidebarMenuItem>
                        );
                      })}
                      {astroSectionsNotOnPage.length > 0 ? (
                        <SidebarMenuItem>
                          <div
                            data-astro-sections-not-on-page
                            className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"
                            title={ASTRO_SECTIONS_NOT_ON_PAGE_HINT}
                          >
                            <EyeOff
                              className="size-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 truncate">
                              Not on this page:{" "}
                              {astroSectionsNotOnPage
                                .map((section) => section.label)
                                .join(", ")}
                            </span>
                            <span className="sr-only">
                              {ASTRO_SECTIONS_NOT_ON_PAGE_HINT}
                            </span>
                            <Badge variant="neutral" className="ml-auto">
                              {astroSectionsNotOnPage.length}
                            </Badge>
                          </div>
                        </SidebarMenuItem>
                      ) : null}
                    </SidebarMenu>
                  ) : null}
                  {astroSectionNotice?.sectionId ? (
                    <SidebarMenu aria-label="Selected section">
                      <SidebarMenuItem>
                        <div
                          className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs"
                          data-astro-section-status={astroSectionNotice.tone}
                          title={astroSectionNotice.message}
                        >
                          <Layers3
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 truncate">
                            {astroSectionNotice.sectionId}
                          </span>
                          <Badge variant="neutral" className="ml-auto">
                            {astroSectionNotice.badge}
                          </Badge>
                          {/* Review finding 9: the full message for
                              assistive tech and touch, which do not
                              reliably expose `title`. */}
                          <span className="sr-only">
                            {astroSectionNotice.message}
                          </span>
                        </div>
                      </SidebarMenuItem>
                    </SidebarMenu>
                  ) : null}
                </>
              ) : routeStructurePending ? (
                <div
                  className="m-1 rounded-md border border-dashed p-3 text-xs leading-relaxed text-muted-foreground"
                  role="status"
                  aria-live="polite"
                >
                  Loading route structure…
                </div>
              ) : sections.length > 0 || layoutRootIds.length > 0 ? (
                <>
                  {/*
                    Kept out of the sortable list on purpose. dnd-kit sorts by
                    the index it is given, so interleaving these made every
                    section's index depend on how many layout rows happened to
                    be above it -- a number that is 0 until the preview reports
                    its structure. Every row then re-registered and remounted,
                    which dropped the focus of anyone driving the tree from the
                    keyboard. Three sibling lists give the same reading order
                    with the sortables alone and their indices stable.
                  */}
                  <SidebarMenu>
                    {layoutRoots.before.map(renderLayoutRoot)}
                  </SidebarMenu>
                  <DragDropProvider
                    sensors={sensors}
                    onDragStart={() => {
                      dragStartSectionsRef.current = sectionsRef.current;
                    }}
                    onDragOver={(event) => {
                      const { source, target } = event.operation;
                      if (!source || !target) return;
                      if (!isSortable(source) || !isSortable(target)) return;
                      // Every decision is in `planSectionDragOver`, including
                      // every reason to do nothing, so "a drag in flight never
                      // writes" is something a test states rather than
                      // something a reader has to reconstruct from four guards.
                      const next = planSectionDragOver({
                        sections: sectionsRef.current,
                        sourceId: source.id,
                        targetId: target.id,
                        busy: reorderMutation.isPending,
                      });
                      if (next) updateSections([...next]);
                    }}
                    onDragEnd={(event) => {
                      const initial = dragStartSectionsRef.current;
                      dragStartSectionsRef.current = null;
                      const plan = planSectionDragEnd({
                        initial,
                        next: sectionsRef.current,
                        canceled: event.canceled,
                        busy: reorderMutation.isPending,
                      });
                      if (plan.kind === "restore") {
                        updateSections([...plan.sections]);
                        return;
                      }
                      if (plan.kind === "commit") {
                        reorderMutation.mutate(plan.ids);
                      }
                    }}
                  >
                    <SidebarMenu>
                      {sections.map((section, index) => {
                        const normalized = normalizedSectionTree(section.id);
                        const expanded = expandedSectionIds.has(section.id);
                        return (
                          <SortableSectionRow
                            key={section.id}
                            section={section}
                            // The root's name only when it is a name. With no
                            // authored id its label is just the tag, and every
                            // section in the Starter is rooted in a `<section>`
                            // — so the sidebar showed five rows all reading
                            // "Section". Worse, the root only arrives once the
                            // preview reports its structure, so each row renamed
                            // itself from "Newsletter" to "Section" a moment
                            // after appearing. The section's own type is stable
                            // and distinguishing; an id the author wrote still
                            // wins over it, being the name they chose.
                            // The section's own name, always. Every Starter
                            // section is rooted in a `<section>`, so the root's
                            // tag names all of them the same thing — and it
                            // only arrives once the preview has reported its
                            // structure, so a row that deferred to it renamed
                            // itself a moment after appearing. What the element
                            // is goes beside the name instead.
                            // The author's name for this placement, then the
                            // one derived from the component. Stored per
                            // section entry, so the same component placed on
                            // three pages carries three names.
                            displayLabel={section.name ?? section.type}
                            domIdentity={domIdentityOf(normalized.root)}
                            missingComponentPath={missingSectionComponentPath(
                              section.componentRef,
                              themeFilePaths,
                            )}
                            onRequestRename={
                              onRenameSection
                                ? () => {
                                    setRenameCandidate({
                                      sectionId: section.id,
                                      current: section.name ?? section.type,
                                    });
                                    setRenameValue(section.name ?? "");
                                  }
                                : undefined
                            }
                            rootNode={normalized.root}
                            index={index}
                            selected={
                              (activeSelection?.sectionId ?? search.section) ===
                                section.id &&
                              (!activeSelection ||
                                activeSelection.isSection ||
                                Boolean(
                                  normalized.root &&
                                  selectionMatchesEditableNode(
                                    normalized.root,
                                    activeSelection,
                                  ),
                                ))
                            }
                            rootNodeSelected={Boolean(
                              activeSelection &&
                              !activeSelection.isSection &&
                              normalized.root &&
                              selectionMatchesEditableNode(
                                normalized.root,
                                activeSelection,
                              ),
                            )}
                            disabled={
                              reorderMutation.isPending ||
                              !documentPresentationReady
                            }
                            toggleDisabled={!documentPresentationReady}
                            expanded={expanded}
                            hasChildren={normalized.hasChildren}
                            onSelect={() =>
                              selectNormalizedRoot(section.id, normalized.root)
                            }
                            onToggleExpanded={() =>
                              setExpandedSectionIds((current) => {
                                const next = new Set(current);
                                if (next.has(section.id))
                                  next.delete(section.id);
                                else next.add(section.id);
                                return next;
                              })
                            }
                            onToggleEnabled={() =>
                              onToggleSectionEnabled?.(
                                section.id,
                                section.enabled === false,
                              )
                            }
                            onRequestDelete={() =>
                              setDeleteCandidate({
                                kind: "section",
                                sectionId: section.id,
                                label: section.type,
                              })
                            }
                            deleteDisabled={
                              isDeletePending ||
                              reorderMutation.isPending ||
                              !onDeleteSection
                            }
                          >
                            {normalized.children.length > 0
                              ? renderEditableNodes(
                                  section.id,
                                  normalized.root?.id ?? null,
                                )
                              : null}
                          </SortableSectionRow>
                        );
                      })}
                    </SidebarMenu>
                  </DragDropProvider>
                  <SidebarMenu>
                    {layoutRoots.after.map(renderLayoutRoot)}
                  </SidebarMenu>
                </>
              ) : (
                <div className="m-1 rounded-md border border-dashed p-3 text-xs leading-relaxed text-muted-foreground">
                  {editableNodes
                    ? "This template has no sections yet. New sections will appear here in their storefront order."
                    : "What is on the page appears here once the preview has loaded."}
                </div>
              )}
            </SidebarGroup>
            </>}
          </SidebarContent>

          {railPanel === "pages" || structureOff ? null : (
            <SidebarFooter className="border-t p-3">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    disabled={
                      !onAddSection ||
                      Boolean(designPausedReason) ||
                      sectionOptions.length === 0 ||
                      addMutation.isPending ||
                      bindMutation.isPending ||
                      reorderMutation.isPending
                    }
                  >
                    <Plus /> Add section
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="w-64">
                  {/* Said before the choice, because the choice is where the
                      copy stops following the library. */}
                  <DropdownMenuLabel className="text-[11px] font-normal leading-snug text-muted-foreground">
                    Adds a copy this page owns. Later changes to the section
                    library don&apos;t update it.
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {sectionOptions.map((option) => (
                    <DropdownMenuItem
                      key={option.componentRef}
                      onSelect={() => addMutation.mutate(option)}
                    >
                      <Blocks aria-hidden="true" />
                      <span>{option.sectionType}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarFooter>
          )}
        </Sidebar>

        {onAddPage ? (
          <EditorAddPageDialog
            open={addPageOpen}
            onOpenChange={setAddPageOpen}
            optimisticClose
            initialValue={addPageDraft?.value}
            initialError={addPageDraft?.error ?? null}
            existingPaths={[
              ...themeRoutes.map((route) => route.sourcePath),
              ...addingPageMutations.map((mutation) => mutation.sourcePath),
            ]}
            onAddPage={(routePath) =>
              onAddPage(routePath)
                .then((result) => {
                  if (!result.ok) {
                    const reason = result.reason ?? "Could not add the page.";
                    toast.error(reason, {
                      action: {
                        label: "Edit path",
                        onClick: () => {
                          setAddPageDraft({ value: routePath, error: reason });
                          setAddPageOpen(true);
                        },
                      },
                    });
                  } else {
                    setAddPageDraft(null);
                  }
                  return result;
                })
                .catch((error: unknown) => {
                  const reason =
                    error instanceof Error
                      ? error.message
                      : "Could not add the page.";
                  toast.error(reason, {
                    action: {
                      label: "Edit path",
                      onClick: () => {
                        setAddPageDraft({ value: routePath, error: reason });
                        setAddPageOpen(true);
                      },
                    },
                  });
                  return { ok: false, reason };
                })
            }
          />
        ) : null}

        <AlertDialog
          open={pageToDelete !== null}
          onOpenChange={(open) => {
            if (!open) {
              setPageToDelete(null);
              setPageDeleteError(null);
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Delete page “{pageToDelete?.path ?? ""}”?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This removes {pageToDelete?.sourcePath ?? "the route source"}{" "}
                and the address it answered on. A revision is saved first, so it
                can be restored from the file history in Code mode.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {pageDeleteError ? (
              <p role="alert" className="text-xs text-destructive">
                {pageDeleteError}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={(event) => {
                  event.preventDefault();
                  const route = pageToDelete;
                  if (!route || !onDeletePage) return;
                  setPageToDelete(null);
                  setPageDeleteError(null);
                  void onDeletePage(route)
                    .then((result) => {
                      if (!result.ok) {
                        toast.error(
                          result.reason ?? "Could not delete the page.",
                        );
                      }
                    })
                    .catch((error: unknown) => {
                      toast.error(
                        error instanceof Error
                          ? error.message
                          : "Could not delete the page.",
                      );
                    });
                }}
              >
                Delete page
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog
          open={renameCandidate !== null}
          onOpenChange={(open) => {
            if (!open && !renamePending) setRenameCandidate(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Rename “{renameCandidate?.current ?? "section"}”
              </AlertDialogTitle>
              <AlertDialogDescription>
                Names this placement in the editor only. The storefront never
                shows it, and the same component on another page keeps its own
                name. Leave it empty to go back to the derived name.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Input
              value={renameValue}
              autoFocus
              maxLength={100}
              placeholder={renameCandidate?.current ?? ""}
              aria-label="Section name"
              onChange={(event) => setRenameValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget
                    .closest("[role=alertdialog]")
                    ?.querySelector<HTMLButtonElement>(
                      "[data-editor-rename-confirm]",
                    )
                    ?.click();
                }
              }}
            />
            <AlertDialogFooter>
              <AlertDialogCancel disabled={renamePending}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                data-editor-rename-confirm="true"
                disabled={renamePending || !onRenameSection}
                onClick={async (event) => {
                  event.preventDefault();
                  if (!renameCandidate || !onRenameSection) return;
                  setRenamePending(true);
                  try {
                    await onRenameSection(
                      renameCandidate.sectionId,
                      renameValue.trim() || null,
                    );
                    setRenameCandidate(null);
                  } catch (error) {
                    // Kept open with the name typed, so pressing Rename
                    // again is all it takes; the reason is said once.
                    toast.error(
                      error instanceof Error
                        ? error.message
                        : "The section could not be renamed.",
                    );
                  } finally {
                    setRenamePending(false);
                  }
                }}
              >
                {renamePending ? "Renaming…" : "Rename"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog
          open={deleteCandidate !== null}
          onOpenChange={(open) => {
            if (!open && !isDeletePending) setDeleteCandidate(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {deleteCandidate?.kind === "detach"
                  ? `Create a page-specific copy of “${deleteCandidate.label}”?`
                  : `Delete “${deleteCandidate?.label ?? "element"}”?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {deleteCandidate?.kind === "detach"
                  ? "This copies the section's component into a folder this page owns and points only this page at the copy. Other pages, and every later Add section, keep using the original, and later changes to the original don't reach this copy."
                  : deleteCandidate?.kind === "section"
                    ? "This removes the section from the Theme route source and its content from this page. If the section has its own page copy, those files are deleted with it. To bring it back, restore an earlier revision from the file history in Code mode."
                    : "This removes the selected element and all of its nested content from the Theme source. The change can be undone from the editor history."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDeletePending}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={isDeletePending}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={(event) => {
                  event.preventDefault();
                  void confirmDelete();
                }}
              >
                {isDeletePending
                  ? deleteCandidate?.kind === "detach"
                    ? "Creating…"
                    : "Deleting…"
                  : deleteCandidate?.kind === "detach"
                    ? "Create copy"
                    : "Delete"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SidebarProvider>
    </aside>
  );
});
