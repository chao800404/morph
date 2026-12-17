import { Button } from "@/components/ui/button";
import type { ContentFieldOrderNode } from "@/lib/storefront/editor/content-field-order";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import type {
  StorefrontCommentGroupDTO,
  StorefrontCommentThreadDTO,
} from "@/lib/storefront/dto/storefront-comment.dto";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { cn } from "@/lib/utils";
import {
  History,
  Layers3,
  MoreHorizontal,
  Paperclip,
  Plus,
  SendHorizontal,
  WandSparkles,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { AstroDesignNotice } from "@/lib/storefront/editor/astro-design-focus";
import { EditorAstroDesignNotice } from "./editor-astro-design-notice";
import {
  EditorAstroContentFields,
  type EditorAstroContent,
} from "./editor-astro-content-fields";
import { EditorCommentsSidebar } from "./editor-comments-sidebar";
import { scheduleInspectorPreRender } from "./editor-inspector-pre-render";
import {
  EditorStyleInspector,
  InspectorCodeDefaultContext,
  type InspectorHistoryAnswered,
  type InspectorInlineTextCommit,
  type InspectorListReset,
  type InspectorListWriteStatus,
  type InspectorPropsChangeOptions,
} from "./editor-style-inspector";
import { resolveEditorTemplate } from "./editor-template";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import type {
  TextPromotionOutcome,
  TextPromotionRequest,
} from "@/lib/storefront/editor/text-promotion-request";
import type { ThemeInstanceStyleTarget } from "@/lib/storefront/editor/theme-instance-style-source";
import {
  codeComponentSourcePath,
  sourceDefaultRefusalReader,
} from "@/lib/storefront/editor/source-default-control";

type EditorAssistantPanelProps = {
  /**
   * Raised when the editor discards unsaved content on the author's say-so.
   * The Inspector holds its own copy of what is being typed; a new value
   * makes it read the section afresh instead of sending that copy again.
   */
  contentResetEpoch?: number;
  /** Current page-wide iframe apply barrier for Document writes. */
  documentPresentationReady?: boolean;
  /** Said instead of "syncing" when the preview cannot confirm presentation. */
  documentPresentationPausedReason?: string | null;
  /**
   * Which document the Inspector's inputs hold content of, for keying them:
   * the active template's id unless the shell says the page's document is
   * the same one under another id (a route's placeholder and the document
   * its first write created). The inputs stay mounted across that change.
   */
  inspectorDocumentKey?: string;
  /** Modules the layout supplies; an edit to one reaches every page. */
  sharedLayoutPaths?: ReadonlySet<string>;
  /** Section library source, including what its entries re-export. */
  sectionTemplatePaths?: ReadonlySet<string>;
  /** The route being edited. */
  routeSourcePath?: string | null;
  onPromoteText?: (
    request: TextPromotionRequest,
  ) => Promise<TextPromotionOutcome>;
  onCreatePageCopy?: (
    sectionId: string,
  ) => Promise<{ success: boolean; message?: string }>;
  onResetContentFields?: (
    sectionId: string,
    fieldKeys: string[],
    /** The copy the Inspector showed when it was pressed. */
    options?: Readonly<{
      basisDraftGeneration?: number;
      basisUnknown?: boolean;
    }>,
  ) => Promise<{ success: boolean; message?: string }>;
  context: StorefrontThemeEditorDTO;
  search: StorefrontThemeEditorSearch;
  style?: React.CSSProperties;
  className?: string;
  isCommentMode?: boolean;
  themeFiles?: StorefrontThemeFileDTO[];
  selection?: EditorSelectionDescriptor | null;
  /** Preview nodes in document order; orders the Content tab's fields. */
  editableNodes?: readonly ContentFieldOrderNode[];
  activeComputedStyleRevision?: number;
  activeViewport?: StorefrontThemeEditorSearch["viewport"];
  onUpdateThemeFileStyle?: (
    filePath: string,
    elementName: string,
    updater: (prevClasses: string) => string,
    instanceTarget?: ThemeInstanceStyleTarget,
  ) => number | void;
  onPreviewSelectionStyle?: (
    styles: Record<string, string>,
    targetElement: string,
  ) => void;
  /**
   * Typing in a field, for the canvas to show before it is saved. Names the
   * section this Inspector is bound to (`section.id`); the editor posts it
   * only while that is the selected section.
   */
  onPreviewSelectionField?: (
    sectionId: string,
    fieldKey: string,
    fieldPath: string | null,
    value: string,
  ) => void;
  onRepairThemeLinkBinding?: (
    filePath: string,
    fieldKey: string,
  ) => Promise<boolean> | boolean;
  onSwitchThemeLinkElement?: (
    filePath: string,
    fieldKey: string,
    target: "router" | "anchor",
  ) => Promise<boolean> | boolean;
  commentFilter?: "open" | "resolved";
  onCommentFilterChange?: (filter: "open" | "resolved") => void;
  commentGroups?: StorefrontCommentGroupDTO[];
  activeCommentGroupId?: string | null;
  onSelectCommentGroup?: (groupId: string) => void;
  onCreateCommentGroup?: () => void;
  commentThreads?: StorefrontCommentThreadDTO[];
  activeCommentThreadId?: string | null;
  onSelectCommentThread?: (threadId: string | null) => void;
  previewWidth?: number;
  onSectionPropsChange?: (
    sectionId: string,
    nextProps: Record<string, unknown>,
    options?: InspectorPropsChangeOptions,
  ) => void;
  /** Called when a focused content input blurs for a document section. */
  onSectionContentBlur?: (sectionId: string) => void;
  /** See the Inspector's `contentBasis`; asked by the section's id. */
  contentBasisForSection?: (sectionId: string) => number | undefined;
  /** See the Inspector's `heldContentProps`; asked by the section's id. */
  heldContentForSection?: (
    sectionId: string,
  ) => Record<string, unknown> | undefined;
  /** See the Inspector's `acceptedContentProps`; asked by the section's id. */
  acceptedPropsForSection?: (sectionId: string) => Record<string, unknown>;
  /** See the Inspector's `listBehindAccepted`; asked by the section's id. */
  listBehindAcceptedForSection?: (
    sectionId: string,
    listRoot: string,
    shown: unknown,
  ) => { accepted: unknown } | null;
  /** See the Inspector's `valueBehindAccepted`; asked by the section's id. */
  valueBehindAcceptedForSection?: (
    sectionId: string,
    contentKey: string,
    shown: unknown,
  ) => { accepted: unknown } | null;
  /** The last value an inline canvas edit wrote; see the Inspector's prop. */
  inlineTextCommit?: InspectorInlineTextCommit | null;
  /** Per-list recovery status for the Inspector's Content tab. */
  listWriteStatuses?: Readonly<Record<string, InspectorListWriteStatus>>;
  /** Replaces one Inspector list with the exact value read from the server. */
  listReset?: InspectorListReset | null;
  onListResetApplied?: (epoch: number) => void;
  /** See the Inspector's `historyAnswered`. */
  historyAnswered?: InspectorHistoryAnswered | null;
  documentPresentationEstablished?: boolean;
  onDiscardListConflict?: (sectionId: string, fieldPath: string) => void;
  onCodeComponentPropsChange?: (
    filePath: string,
    nextProps: Record<string, unknown>,
  ) => void;
  onJumpToCode?: (filePath: string, line?: number, column?: number) => void;
  onTabChange?: (tab: EditorAssistantPanelTab) => void;
  /** See the Inspector's prop of the same name. */
  selectionSourceCurrent?: boolean;
  /**
   * The Astro Design status of the section selected on the canvas, shown at
   * the top of the Content and Styles tabs (lead decision Q2). Null for
   * nothing to say, and always null on TanStack Start.
   */
  astroDesignNotice?: AstroDesignNotice | null;
  /**
   * An Astro section Core confirmed (D2, M2 PR 3): its declared content
   * fields, shown in the Content tab instead of the Start Inspector.
   */
  astroContent?: EditorAstroContent | null;
  /**
   * What the page shows from a collection entry or a JSON file (collections
   * v1 PR 3, `EditorCollectionEntryPanel`), shown in the Content tab. Page
   * level: it does not depend on a selection.
   */
  collectionEntry?: React.ReactNode;
};

export type EditorAssistantPanelTab =
  "chat" | "content" | "styles" | "comments";

export const EDITOR_ASSISTANT_PANEL_TAB_STORAGE_KEY =
  "morph:editor-assistant-panel-tab";

/**
 * Radix adds a table-like content wrapper inside every ScrollArea viewport.
 * Inspector cards must be allowed to shrink with the panel instead of letting
 * that wrapper grow to their intrinsic width and clipping the card's right
 * edge behind the viewport.
 */
const inspectorScrollAreaClassName = "min-h-0 min-w-0";
const inspectorScrollAreaViewportClassName =
  "[&>div]:!block [&>div]:!w-full [&>div]:!min-w-0 [&>div]:!max-w-full";

const persistedEditorAssistantPanelTabs = [
  "chat",
  "content",
  "styles",
] as const satisfies readonly EditorAssistantPanelTab[];

type PersistedEditorAssistantPanelTab =
  (typeof persistedEditorAssistantPanelTabs)[number];

function isPersistedEditorAssistantPanelTab(
  value: string | null | undefined,
): value is PersistedEditorAssistantPanelTab {
  return persistedEditorAssistantPanelTabs.some((tab) => tab === value);
}

/** Narrows a stored value to a tab that may be restored. */
export function readEditorAssistantPanelTab(
  value: string | null | undefined,
): EditorAssistantPanelTab {
  return isPersistedEditorAssistantPanelTab(value) ? value : "chat";
}

/**
 * The last inspector tab, for a client that has no server-provided value.
 *
 * Not used to seed the first render. The server cannot read `localStorage`, so
 * rendering the stored tab on the client's first pass and the default on the
 * server is a hydration mismatch — React discards the server tree and rebuilds
 * it. The tab therefore travels in a cookie, exactly as the panel widths do,
 * and this remains only as the fallback for a client that somehow has one and
 * not the other. Comment mode is transient and is never persisted.
 */
export function readStoredEditorAssistantPanelTab(): EditorAssistantPanelTab {
  if (typeof window === "undefined") return "chat";

  try {
    return readEditorAssistantPanelTab(
      window.localStorage.getItem(EDITOR_ASSISTANT_PANEL_TAB_STORAGE_KEY),
    );
  } catch {
    return "chat";
  }
}

export function persistEditorAssistantPanelTab(tab: EditorAssistantPanelTab) {
  if (
    typeof window === "undefined" ||
    !isPersistedEditorAssistantPanelTab(tab)
  ) {
    return;
  }

  try {
    window.localStorage.setItem(EDITOR_ASSISTANT_PANEL_TAB_STORAGE_KEY, tab);
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  try {
    // Also a cookie, so the server renders the same tab the client will. This
    // is what the panel widths already do, and what keeps the first paint from
    // being thrown away.
    document.cookie = `${EDITOR_ASSISTANT_PANEL_TAB_STORAGE_KEY}=${tab}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // See above.
  }
}

export const EditorAssistantPanel = memo(function EditorAssistantPanel({
  context,
  search,
  style,
  className,
  isCommentMode = false,
  commentFilter = "open",
  onCommentFilterChange,
  commentGroups = [],
  activeCommentGroupId = null,
  onSelectCommentGroup,
  onCreateCommentGroup,
  commentThreads = [],
  activeCommentThreadId = null,
  onSelectCommentThread,
  previewWidth,
  themeFiles,
  selection,
  editableNodes,
  sharedLayoutPaths,
  sectionTemplatePaths,
  routeSourcePath,
  onPromoteText,
  onCreatePageCopy,
  onResetContentFields,
  activeComputedStyleRevision,
  activeViewport,
  onUpdateThemeFileStyle,
  onPreviewSelectionStyle,
  onPreviewSelectionField,
  onRepairThemeLinkBinding,
  onSwitchThemeLinkElement,
  onSectionPropsChange,
  onSectionContentBlur,
  contentBasisForSection,
  heldContentForSection,
  acceptedPropsForSection,
  listBehindAcceptedForSection,
  valueBehindAcceptedForSection,
  inlineTextCommit,
  listWriteStatuses,
  listReset,
  onListResetApplied,
  historyAnswered,
  onDiscardListConflict,
  onCodeComponentPropsChange,
  onJumpToCode,
  onTabChange,
  contentResetEpoch = 0,
  documentPresentationReady = true,
  documentPresentationEstablished,
  documentPresentationPausedReason = null,
  inspectorDocumentKey,
  selectionSourceCurrent = false,
  astroDesignNotice = null,
  astroContent = null,
  collectionEntry = null,
}: EditorAssistantPanelProps) {
  // Seeded from the value the server already resolved, so both renders agree.
  const [tab, setTab] = useState<EditorAssistantPanelTab>(() =>
    readEditorAssistantPanelTab(context.panelTab),
  );
  const activeTemplate = resolveEditorTemplate(context, search);
  const sections = activeTemplate?.document.sections ?? [];
  const documentSection = sections.find(
    (section) => section.id === search.section,
  );
  const selectionSection = sections.find(
    (section) => section.id === selection?.sectionId,
  );
  /**
   * Section the inspector renders for.
   *
   * A component authored purely in code has no Document section, so requiring
   * one would leave the Styles panel empty for exactly the components a
   * customer writes themselves. Style edits do not need the Document — they are
   * patched into the Theme source — so a selection-derived stand-in is enough
   * to inspect and restyle it. Content fields stay empty because there is no
   * Document slot to write values into yet.
   */
  const storedSection = selectionSection ?? documentSection;
  const isCodeDefaultSelection = selection?.bindingState === "code-default";
  const selectedSection: typeof documentSection =
    storedSection ??
    (selection?.sectionId
      ? ({
          id: selection.sectionId,
          type: selection.componentType ?? "custom",
          enabled: true,
          props: {},
        } as NonNullable<typeof documentSection>)
      : undefined);
  /**
   * A stand-in carries no values because none are stored for it, and a field
   * marked `code-default` renders the component's own source default even when
   * other props of the same component come from a stored Document section.
   * Saying `source` lets the Inspector offer and write the component's default
   * prop literal rather than reading or mutating the Document slot.
   */
  const contentStore =
    storedSection && !isCodeDefaultSelection ? "document" : "source";
  const inspectorSection = useMemo(
    () =>
      selectedSection && contentStore === "source" && storedSection
        ? { ...selectedSection, props: {} }
        : selectedSection,
    [contentStore, selectedSection, storedSection],
  );
  /**
   * A hidden section opens no content editing (content binding contract §6),
   * whichever entry named it: a canvas selection, its Sections-panel row, or
   * the URL. Read from the stored document the shell hands this panel
   * (`routeBackedContext`, the section model), the same judgement the shell
   * lets a selection go by when a hide is confirmed.
   */
  const contentRefused = storedSection?.enabled === false;
  /**
   * Where an edit with no Document section behind it is written: the default
   * props of the selected component's own source.
   */
  const codeComponentPath = useMemo(
    () => codeComponentSourcePath(selection, themeFiles),
    [selection, themeFiles],
  );
  /**
   * Why a field's source default is not what the canvas shows, or null when
   * it is (`source-default-control.ts`). A default the page overrides — or may
   * override — is not edited from here: saving it would change nothing on
   * screen. The Inspector shows those fields as controlled by code, and the
   * write below drops them whatever the Inspector sends.
   */
  const sourceDefaultRefusal = useMemo(
    () => sourceDefaultRefusalReader(themeFiles ?? [], codeComponentPath),
    [codeComponentPath, themeFiles],
  );

  const [isStylesPreRendered, setIsStylesPreRendered] = useState(false);
  const isInspectorTab = tab === "styles" || tab === "content";
  const shouldRenderStyles = isStylesPreRendered || isInspectorTab;

  useEffect(() => {
    if (isStylesPreRendered || !selectedSection) return;
    return scheduleInspectorPreRender(
      () => setIsStylesPreRendered(true),
      window,
    );
  }, [isStylesPreRendered, selectedSection]);

  useEffect(() => {
    if (isInspectorTab && !isStylesPreRendered) {
      setIsStylesPreRendered(true);
    }
  }, [isInspectorTab, isStylesPreRendered]);

  const handleInspectorPropsChange = useCallback(
    (
      nextProps: Record<string, unknown>,
      options?: InspectorPropsChangeOptions,
    ) => {
      // Nothing is written into a hidden section from this panel.
      if (contentRefused) return;
      if (contentStore === "document" && storedSection) {
        onSectionPropsChange?.(storedSection.id, nextProps, options);
        return;
      }

      if (!codeComponentPath) return;
      const writable = Object.entries(nextProps).filter(
        ([fieldKey]) => sourceDefaultRefusal(fieldKey) === null,
      );
      if (writable.length === 0) return;
      onCodeComponentPropsChange?.(
        codeComponentPath,
        Object.fromEntries(writable),
      );
    },
    [
      codeComponentPath,
      contentRefused,
      contentStore,
      onCodeComponentPropsChange,
      onSectionPropsChange,
  onSectionContentBlur,
      sourceDefaultRefusal,
      storedSection,
    ],
  );
  const inspectorContentBasis = useCallback(
    () =>
      storedSection
        ? contentBasisForSection?.(storedSection.id)
        : undefined,
    [contentBasisForSection, storedSection],
  );
  // Only a Document section has held input to show; a stand-in shows none.
  const storedSectionId = storedSection?.id;
  const inspectorHeldContent = useMemo(
    () =>
      contentStore === "document" && storedSectionId && heldContentForSection
        ? () => heldContentForSection(storedSectionId)
        : undefined,
    [contentStore, heldContentForSection, storedSectionId],
  );
  // The section the Inspector's content writes go to (see
  // `handleInspectorPropsChange`), and only while they go to its Document.
  const inspectorAcceptedContentProps = useCallback(
    () =>
      contentStore === "document" && storedSection
        ? acceptedPropsForSection?.(storedSection.id)
        : undefined,
    [acceptedPropsForSection, contentStore, storedSection],
  );
  const inspectorListBehindAccepted = useCallback(
    (listRoot: string, shown: unknown) =>
      contentStore === "document" && storedSection
        ? (listBehindAcceptedForSection?.(storedSection.id, listRoot, shown) ??
          null)
        : null,
    [contentStore, listBehindAcceptedForSection, storedSection],
  );
  const inspectorValueBehindAccepted = useCallback(
    (contentKey: string, shown: unknown) =>
      contentStore === "document" && storedSection
        ? (valueBehindAcceptedForSection?.(
            storedSection.id,
            contentKey,
            shown,
          ) ?? null)
        : null,
    [contentStore, valueBehindAcceptedForSection, storedSection],
  );

  useEffect(() => {
    onTabChange?.(tab);
  }, [onTabChange, tab]);

  // D2 (M2 PR 3): a confirmed Astro selection opens the Inspector on its
  // content, once per selection; the author's own tab choice after that
  // stands. Comment mode keeps its own tab.
  const astroContentKey = astroContent?.resetKey ?? null;
  /**
   * D2 (rows 25 to 27): an Astro section's proven lists and images are
   * edited by Start's own Inspector controls. The section is the one Core
   * confirmed (never a Start selection: `inspectorSection` is then absent),
   * its writes go where every Document write of this panel goes
   * (`onSectionPropsChange`), and a hidden section opens none.
   */
  const astroShared = astroContent?.shared ?? null;
  const astroSharedSectionId = astroShared ? astroContent!.sectionId : null;
  const astroSharedHidden =
    astroSharedSectionId !== null &&
    sections.find((section) => section.id === astroSharedSectionId)
      ?.enabled === false;
  const astroSharedSection = useMemo(
    () =>
      astroShared && astroSharedSectionId
        ? ({
            id: astroSharedSectionId,
            type: astroShared.sectionType,
            componentRef: astroShared.componentRef,
            enabled: true,
            props: astroShared.props,
          } as NonNullable<typeof documentSection>)
        : null,
    // The props by identity: the shell hands the accepted copy's own object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      astroSharedSectionId,
      astroShared?.sectionType,
      astroShared?.componentRef,
      astroShared?.props,
    ],
  );
  const astroParity = useMemo(
    () =>
      astroShared
        ? {
            fields: astroShared.fields,
            positionFields: astroShared.positionFields,
            listActionAllowed: astroShared.listActionAllowed,
          }
        : null,
    [astroShared],
  );
  const handleAstroSharedPropsChange = useCallback(
    (
      nextProps: Record<string, unknown>,
      options?: InspectorPropsChangeOptions,
    ) => {
      if (!astroSharedSectionId || astroSharedHidden) return;
      onSectionPropsChange?.(astroSharedSectionId, nextProps, options);
    },
    [astroSharedHidden, astroSharedSectionId, onSectionPropsChange],
  );
  const handleAstroSharedBlur = useCallback(() => {
    if (astroSharedSectionId) onSectionContentBlur?.(astroSharedSectionId);
  }, [astroSharedSectionId, onSectionContentBlur]);
  const astroSharedBasis = useCallback(
    () =>
      astroSharedSectionId
        ? contentBasisForSection?.(astroSharedSectionId)
        : undefined,
    [astroSharedSectionId, contentBasisForSection],
  );
  const astroSharedHeld = useMemo(
    () =>
      astroSharedSectionId && heldContentForSection
        ? () => heldContentForSection(astroSharedSectionId)
        : undefined,
    [astroSharedSectionId, heldContentForSection],
  );
  const astroSharedAccepted = useCallback(
    () =>
      astroSharedSectionId
        ? acceptedPropsForSection?.(astroSharedSectionId)
        : undefined,
    [acceptedPropsForSection, astroSharedSectionId],
  );
  const astroSharedListBehind = useCallback(
    (listRoot: string, shown: unknown) =>
      astroSharedSectionId
        ? (listBehindAcceptedForSection?.(
            astroSharedSectionId,
            listRoot,
            shown,
          ) ?? null)
        : null,
    [astroSharedSectionId, listBehindAcceptedForSection],
  );
  const astroSharedValueBehind = useCallback(
    (contentKey: string, shown: unknown) =>
      astroSharedSectionId
        ? (valueBehindAcceptedForSection?.(
            astroSharedSectionId,
            contentKey,
            shown,
          ) ?? null)
        : null,
    [astroSharedSectionId, valueBehindAcceptedForSection],
  );
  useEffect(() => {
    if (astroContentKey === null) return;
    setTab((current) => (current === "comments" ? current : "content"));
  }, [astroContentKey]);

  useEffect(() => {
    persistEditorAssistantPanelTab(tab);
  }, [tab]);

  // Auto-switch to comments tab when switching to Comment Mode
  useEffect(() => {
    if (isCommentMode) {
      setTab("comments");
    } else {
      setTab((prev) => (prev === "comments" ? "styles" : prev));
    }
  }, [isCommentMode]);

  return (
    <aside
      data-editor-inspector-panel
      style={style}
      className={cn(
        "m-3 ml-0 grid min-h-0 min-w-0 shrink-0 grid-cols-1 overflow-hidden rounded-xl border bg-component shadow-lg max-md:hidden",
        tab === "chat"
          ? "grid-rows-[3.25rem_minmax(0,1fr)_auto]"
          : "grid-rows-[3.25rem_minmax(0,1fr)]",
        className,
      )}
    >
      <header className="flex items-center justify-between border-b px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <PanelTab active={tab === "chat"} onClick={() => setTab("chat")}>
            Agent
          </PanelTab>

          {isCommentMode ? (
            <PanelTab
              active={tab === "comments"}
              onClick={() => setTab("comments")}
            >
              Comments
            </PanelTab>
          ) : (
            <>
              {/* Content edits the Page/Template Document; Styles edits the
                  Theme Source. Rule §2 keeps those apart, and one scrolling
                  panel gave no clue which source of truth a field wrote to. */}
              <PanelTab
                active={tab === "content"}
                onClick={() => setTab("content")}
              >
                Content
              </PanelTab>
              <PanelTab
                active={tab === "styles"}
                onClick={() => setTab("styles")}
              >
                Styles
              </PanelTab>
            </>
          )}
        </div>
        {/* Never squeezed by the tab row: the actions keep their size and the
            tabs, which are sized to their labels, take whatever is left. */}
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            disabled={tab !== "comments" && !onCreateCommentGroup}
            aria-label={
              tab === "comments" ? "Create comment group" : "New agent session"
            }
            title={
              tab === "comments"
                ? "Create comment group (+)"
                : "New agent session"
            }
            onClick={tab === "comments" ? onCreateCommentGroup : undefined}
          >
            <Plus />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled
            aria-label="Agent history"
          >
            <History />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled
            aria-label="More agent actions"
          >
            <MoreHorizontal />
          </Button>
        </div>
      </header>

      {tab === "chat" ? (
        <ScrollArea
          className={inspectorScrollAreaClassName}
          viewportClassName={inspectorScrollAreaViewportClassName}
        >
          <div className="flex min-h-64 flex-col items-center justify-center px-6 py-10 text-center">
            <div className="flex size-10 items-center justify-center rounded-lg border bg-background shadow-xs">
              <WandSparkles className="size-4 text-muted-foreground" />
            </div>
            <h3 className="mt-4 text-sm font-medium">
              AI Agent is not connected yet
            </h3>
            <p className="mt-1.5 max-w-64 text-xs leading-relaxed text-muted-foreground">
              When enabled, prompts will create validated draft revisions for
              {` ${context.storefront.name}`}. Nothing has been generated or
              proposed yet.
            </p>
          </div>
        </ScrollArea>
      ) : tab === "comments" ? (
        activeTemplate ? (
          <EditorCommentsSidebar
            storefrontId={context.storefront.id}
            themeId={context.theme.id}
            templateId={activeTemplate.id}
            filter={commentFilter}
            onFilterChange={onCommentFilterChange}
            groups={commentGroups}
            activeGroupId={activeCommentGroupId}
            onSelectGroup={(groupId) => onSelectCommentGroup?.(groupId)}
            threads={commentThreads}
            activeThreadId={activeCommentThreadId}
            onSelectThread={(threadId) => onSelectCommentThread?.(threadId)}
            previewWidth={previewWidth}
            onCreateGroup={onCreateCommentGroup}
          />
        ) : (
          <div className="flex min-h-64 flex-col items-center justify-center px-6 py-10 text-center text-muted-foreground">
            <p className="text-xs">No active template</p>
          </div>
        )
      ) : null}

      {shouldRenderStyles ? (
        <ScrollArea
          className={inspectorScrollAreaClassName}
          viewportClassName={inspectorScrollAreaViewportClassName}
          hidden={!isInspectorTab}
          aria-hidden={!isInspectorTab}
        >
          {tab === "content" && !documentPresentationReady ? (
            <p
              role="status"
              className="mx-3 mt-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              {documentPresentationPausedReason ??
                "Preview syncing. Content writes are paused until every section confirms its current preview was applied."}
            </p>
          ) : null}
          {astroDesignNotice ? (
            <EditorAstroDesignNotice
              notice={astroDesignNotice}
              className="mx-3 mt-3 w-auto"
            />
          ) : null}
          {tab === "content" && astroContent ? (
            <EditorAstroContentFields content={astroContent} />
          ) : null}
          {tab === "content" && collectionEntry ? collectionEntry : null}
          {tab === "content" &&
          !inspectorSection &&
          astroContent &&
          astroSharedSection &&
          astroParity &&
          !astroSharedHidden ? (
            <div data-astro-inspector-shared={astroContent.sectionId}>
              <EditorStyleInspector
                resourceKey={`${context.storefront.id}:${context.theme.id}:${inspectorDocumentKey ?? activeTemplate?.id ?? ""}:astro:${astroContent.resetKey}:${contentResetEpoch}`}
                view="content"
                disabled={
                  !(documentPresentationEstablished ?? documentPresentationReady)
                }
                section={astroSharedSection}
                contentStore="document"
                themeFiles={themeFiles}
                framework={context.theme.framework}
                routeSourcePath={routeSourcePath}
                selection={null}
                onPropsChange={handleAstroSharedPropsChange}
                onContentBlur={handleAstroSharedBlur}
                listWriteStatuses={listWriteStatuses}
                listReset={listReset}
                onListResetApplied={onListResetApplied}
                historyAnswered={historyAnswered}
                onDiscardListConflict={onDiscardListConflict}
                contentBasis={astroSharedBasis}
                heldContentProps={astroSharedHeld}
                acceptedContentProps={astroSharedAccepted}
                listBehindAccepted={astroSharedListBehind}
                valueBehindAccepted={astroSharedValueBehind}
                onJumpToCode={onJumpToCode}
                astroParity={astroParity}
              />
            </div>
          ) : null}
          {inspectorSection && !(contentRefused && tab === "content") ? (
            <InspectorCodeDefaultContext.Provider
              value={
                tab === "content" && contentStore === "source"
                  ? codeComponentPath
                  : null
              }
            >
              <EditorStyleInspector
                sharedLayoutPaths={sharedLayoutPaths}
                sectionTemplatePaths={sectionTemplatePaths}
                resourceKey={`${context.storefront.id}:${context.theme.id}:${inspectorDocumentKey ?? activeTemplate?.id ?? ""}:${contentStore}:${contentResetEpoch}`}
                rowIdTemplateId={activeTemplate?.id}
                view={tab === "content" ? "content" : "styles"}
                disabled={
                  tab === "content" &&
                  contentStore === "document" &&
                  !(documentPresentationEstablished ?? documentPresentationReady)
                }
                section={inspectorSection}
                contentStore={contentStore}
                sourceDefaultRefusal={
                  contentStore === "source" ? sourceDefaultRefusal : undefined
                }
                documentWritesRefused={contentRefused}
                themeFiles={themeFiles}
                framework={context.theme.framework}
                routeSourcePath={routeSourcePath}
                onPromoteText={onPromoteText}
                onCreatePageCopy={onCreatePageCopy}
                onResetContentFields={onResetContentFields}
                selection={selection}
                editableNodes={editableNodes}
                activeComputedStyleRevision={activeComputedStyleRevision}
                activeViewport={activeViewport ?? search.viewport}
                onUpdateThemeFileStyle={onUpdateThemeFileStyle}
                onPreviewSelectionStyle={onPreviewSelectionStyle}
                onPreviewSelectionField={onPreviewSelectionField}
                onRepairThemeLinkBinding={onRepairThemeLinkBinding}
                onSwitchThemeLinkElement={onSwitchThemeLinkElement}
                onPropsChange={handleInspectorPropsChange}
                onContentBlur={
                  contentStore === "document" && storedSection
                    ? () => onSectionContentBlur?.(storedSection.id)
                    : undefined
                }
                listWriteStatuses={listWriteStatuses}
                listReset={listReset}
                onListResetApplied={onListResetApplied}
                historyAnswered={historyAnswered}
                onDiscardListConflict={onDiscardListConflict}
                contentBasis={inspectorContentBasis}
                heldContentProps={inspectorHeldContent}
                acceptedContentProps={inspectorAcceptedContentProps}
                listBehindAccepted={inspectorListBehindAccepted}
                valueBehindAccepted={inspectorValueBehindAccepted}
                inlineTextCommit={inlineTextCommit}
                onJumpToCode={onJumpToCode}
                selectionSourceCurrent={selectionSourceCurrent}
              />
            </InspectorCodeDefaultContext.Provider>
          ) : astroDesignNotice ||
            astroContent ||
            (tab === "content" && collectionEntry) ? null : (
            <div className="flex min-h-64 flex-col items-center justify-center px-6 py-10 text-center">
              <div className="flex size-10 items-center justify-center rounded-lg border bg-background shadow-xs">
                <Layers3 className="size-4 text-muted-foreground" />
              </div>
              <h3 className="mt-4 text-sm font-medium">Select a component</h3>
              <p className="mt-1.5 max-w-64 text-xs leading-relaxed text-muted-foreground">
                Click any component or section on the canvas to inspect and edit
                its design properties.
              </p>
            </div>
          )}
        </ScrollArea>
      ) : null}

      {tab === "chat" ? (
        <div className="space-y-2 p-3 pt-0">
          <div className="rounded-lg border bg-background p-2 shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
            <Textarea
              rows={2}
              disabled
              placeholder="Ask Agent to design or edit storefront..."
              className="min-h-14 resize-none border-0 bg-transparent px-1 py-1 shadow-none focus-visible:ring-0"
            />
            <div className="mt-1 flex items-center justify-between">
              <Button
                variant="ghost"
                size="icon"
                disabled
                aria-label="Attach file"
              >
                <Paperclip />
              </Button>
              <Button
                size="icon"
                disabled
                aria-label="Send prompt"
                rounded="full"
              >
                <SendHorizontal />
              </Button>
            </div>
          </div>
          <p className="text-center text-[11px] text-muted-foreground">
            Agent authoring will use validated draft revisions.
          </p>
        </div>
      ) : null}
    </aside>
  );
});

function PanelTab({
  active,
  children,
  onClick,
}: {
  active: boolean;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant={active ? "toolbarActive" : "ghost"}
      size="xs"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        // Sized to its label, not stretched: `flex-1` made three short words
        // span the whole panel header, so each tab was several times wider
        // than its text and the row stopped reading as a set of tabs.
        "h-7 min-w-0 px-2 text-xs font-medium transition-colors",
        active
          ? "cursor-default"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </Button>
  );
}
