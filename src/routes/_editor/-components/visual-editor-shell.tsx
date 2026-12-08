import { PREVIEW_SOURCE_SECTION_PREFIX } from "@/lib/storefront/editor/preview-dom";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import {
  advanceSelectionAfterTextPromotion,
  captureSelectionSourceBaseline,
  fieldSelectionKey,
  lookupSelectionBaseline,
  provenFieldSourceGeneration,
  sourceGenerationForFreshSelection,
  type SelectionSourceBaseline,
} from "@/lib/storefront/editor/selection-source-baseline";
import {
  logContentHold,
  type ContentHoldEvent,
  type ContentHoldOutcome,
  type ContentHoldCommitTrigger,
  type ContentHoldSelectionBranch,
  type ContentHoldSourceFrom,
} from "@/lib/storefront/editor/content-hold-diagnostics";
import { isEditablePublicTextPath } from "@/lib/storefront/editor/public-text-file";
import {
  revertedFieldMayLeaveQueue,
  typedDraftMatchesInput,
  type TypedFieldDraftTarget,
} from "@/lib/storefront/editor/typed-input-staging";
import { POSSIBLE_SAVE_SOURCES } from "@/lib/storefront/editor/source-saved-elsewhere";
import { sectionPropsWriteData } from "@/lib/storefront/editor/section-props-write-data";
import {
  astroDesignSelectionRequest,
  resolveAstroDesignSelection,
} from "@/lib/storefront/editor/astro-design-selection";
import type { AstroRouteBindingsView } from "@/lib/storefront/source-language/astro-route-bindings";
import { isThemePublicPath } from "@/lib/storefront/theme-public-files";
import { writeThemePublicTextFile } from "../-queries/theme-binary-files";
import {
  commitPendingContent,
  contentUndoSteps,
  acknowledgeContentFields,
  fieldsNeedingReselection,
  stageContentFields,
  selectCurrentContentFields,
  sourceSelectionFailure,
  RESELECT_CONTENT_MESSAGE,
  ObservedPendingContent,
  sameContent,
  sectionContentLanded,
  classifyUnconfirmedContent,
  sentContentWrite,
  rebaseFieldBasis,
  draftConflictFailure,
  isMissingBasisFailure,
  MISSING_BASIS_MESSAGE,
  missingBasisFailure,
  ROUTE_DOCUMENT_CREATED_GENERATION,
  discardPendingContentPath,
  discardedListValue,
  contentEntryStatusPaths,
  changedListPaths,
  hasUnconfirmedContentForList as hasUnconfirmedListWrite,
  LIST_BEHIND_MESSAGE,
  shownListIsBehind,
  shownValueIsBehind,
  draftIsAsCommitted,
  inputEndsCommit,
  heldContentProps,
  dropPendingContentField,
  type PendingContentEntry,
  type PendingFieldEdit,
} from "@/lib/storefront/editor/pending-content-write";
import { resolveSectionContentDeclaration } from "@/lib/storefront/editor/section-content-declaration";
import {
  captureBasis,
  endBasis,
  releaseUnheldBasis,
  type UnconfirmedBases,
} from "@/lib/storefront/editor/unconfirmed-write-basis";
import {
  listOwnDiscardLabel,
  slotPropsSetInCode,
  type SlotPropsSetInCode,
} from "@/lib/storefront/editor/list-discard-control";
import {
  ListDiscardDialog,
  SectionDiscardDialog,
} from "./editor-content-discard-dialogs";
import {
  acceptAnsweredWrite,
  acceptReadSnapshot,
  basisWithinOwnRange,
  earlierBasis,
  newestAcceptedCopy,
  snapshotSectionProps,
  type ContentSnapshot,
  type SnapshotSection,
} from "@/lib/storefront/editor/content-write-snapshot";
import { scheduleDeferredWrite } from "@/lib/storefront/editor/deferred-write";
import {
  initialDeferralState,
  stepDeferral,
  type DeferralEvent,
  type PreviewUpdateEntry,
  type RebuildSource,
} from "@/lib/storefront/editor/preview-update-queue";
import { createDebouncedWrites } from "@/lib/storefront/editor/debounced-writes";
import {
  createEditorLeaveGuard,
  isRouteDocumentAdoption,
  type EditorLeaveFlush,
  type EditorLeaveKind,
  type EditorLeavePrompt,
  type EditorLocation,
} from "@/lib/storefront/editor/editor-leave-guard";
import {
  editorSaveStatusLabel,
  resolveEditorSaveState,
} from "@/lib/storefront/editor/editor-save-status";
import {
  isRequestedInlineFinishCommit,
  type InlineFinishRequest,
} from "@/lib/storefront/editor/inline-finish-request";
import {
  EditorWritePaused,
  editorWriteRefusal,
  isEditorWriteGatePaused,
  isEditorWritePaused,
  isEditorWriteRefusedEarlier,
  refusalOfError,
} from "@/lib/storefront/editor/editor-write-gate";
import { currentRequestStamp } from "@/lib/storefront/editor/editor-request-sequence";
import {
  currentThemeReadFailure,
  resolveEditorLock,
  type ThemeReadFailure,
} from "@/lib/storefront/editor/editor-read-lock";
import {
  confirmLostSave,
  earlierRefusalStillApplies,
  settleHeldFile,
  templateIdOfPendingContentKey,
  UnconfirmedThemeFileWriteError,
  verifyEditorWriter,
} from "@/lib/storefront/editor/editor-write-recovery";
import {
  editorWriteGateFor,
  useEditorWriteGateStore,
} from "@/lib/storefront/store/editor-write-gate-store";
import { getSession } from "@/server/auth/getSession";
import { setActiveEditorWriter } from "@/lib/auth/editor-writer";
import {
  editorSignedOut,
  reportEditorReadFailure,
  sendEditorWrite,
} from "@/lib/storefront/editor/send-editor-write";
import {
  conflictingListKeys,
  heldContentMessage,
  heldFlushMessage,
  rebaseContentProps,
} from "@/lib/storefront/editor/content-rebase";
import {
  PUBLISH_HIDDEN_SECTION_UNSUPPORTED,
  PUBLISH_HIDE_REBUILD_REQUIRED,
  SECTION_HIDE_UNSUPPORTED,
  SELECTION_SOURCE_CONFLICT,
  TEMPLATE_DRAFT_CONFLICT,
  parseSectionSourceRefusal,
} from "@/lib/storefront/theme-write-errors";
import type { ServerResult } from "@/lib/db/server-result";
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
import { Button } from "@/components/ui/button";
import { usePanelResize } from "./use-panel-resize";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { MAX_RELEASE_NOTE_LENGTH } from "@/lib/storefront/release-note";
import { RouteFullscreenSurface } from "@/components/dialog/route-fullscreen-surface";
import { useCloseOnEscape } from "@/components/dialog/route-modal-close";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrubbableNumberInput } from "@/components/ui/scrubbable-number-input";
import { Separator } from "@/components/ui/separator";
import {
  isThemeEndpointRoute,
  type ThemeRouteRecord,
  type ThemeRouteRegistry,
} from "@/lib/storefront/compiler/theme-route-registry";
import {
  themeRoutePathAfterFileMovesFor,
  routePageInThemeSource,
  themeRoutesFor,
} from "@/lib/storefront/theme-framework/theme-routes";
import { previewNavigationFor } from "@/lib/storefront/theme-framework/theme-preview-navigation";
import {
  PREVIEW_DOCUMENT_NAVIGATION_TIMEOUT_MS,
  initialPreviewDocumentNavigationState,
  previewDocumentNavigationNotice,
  reducePreviewDocumentNavigation,
} from "@/lib/storefront/editor/preview-document-navigation";
import {
  addThemeRouteSection,
  bindThemeRouteSection,
  deriveThemeRouteSections,
  listThemeRouteSectionOptions,
  removeThemeRouteSection,
  replaceThemeRouteSectionComponent,
  reorderThemeRouteSections,
  themeRouteStructureLock,
  type ThemeRouteSectionOption,
  type ThemeUnboundRouteSection,
} from "@/lib/storefront/compiler/theme-route-sections";
import type {
  StorefrontCommentGroupDTO,
  StorefrontCommentThreadDTO,
} from "@/lib/storefront/dto/storefront-comment.dto";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildPreviewDTO,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type {
  StorefrontThemeFileDTO,
  StorefrontThemeFileTreeNode,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { dragAutoScrollStep } from "@/lib/storefront/editor/drag-autoscroll";
import {
  sectionHistoryScope,
  themeFileHistoryScope,
  type EditorHistoryAttempt,
} from "@/lib/storefront/editor/editor-history";
import { cn } from "@/lib/utils";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AppWindow,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Code2,
  ExternalLink,
  History,
  Layers,
  Layout,
  LoaderCircle,
  Square,
  Lock,
  MessageCircle,
  Monitor,
  MousePointer2,
  Play,
  Redo2,
  Ruler,
  Smartphone,
  Tablet,
  Undo2,
  Unlock,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "sonner";
import { useEditorHistory } from "./use-editor-history";
import type { EditorCodeWorkspaceHandle } from "./editor-code-workspace";

import {
  createStorefrontCommentGroup,
  updateStorefrontCommentGroup,
} from "@/server/storefront/storefront-comments.serverFn";
import {
  createPreviewBuild,
  getPreviewBuildToken,
  cancelThemeBuild,
  getThemeBuild,
} from "@/server/storefront/storefront-theme-builds.serverFn";
import {
  openBuildPreview,
  openReleasePreview,
} from "@/server/storefront/build-preview.serverFn";
import {
  createStorefrontThemePage,
  createStorefrontThemeRevision,
  deleteStorefrontThemePage,
  getStorefrontThemeFile,
  initStorefrontStarterTheme,
  listStorefrontThemeFiles,
  saveStorefrontThemeFile,
  saveStorefrontThemeFilesBatch,
} from "@/server/storefront/storefront-theme-files.serverFn";
import { showStorefrontSectionAgain } from "@/server/storefront/storefront-section-show-again.serverFn";
import { getStorefrontPage } from "@/server/storefront/storefront-pages.serverFn";
import type {
  PublishHiddenSectionDetail,
  PublishHiddenSectionsDetails,
} from "@/lib/storefront/publish-hidden-sections-details";
import {
  EditorPublishHiddenSections,
  type ShowAgainAnswer,
} from "./editor-publish-hidden-sections";
import {
  publishStorefrontThemeTemplate,
  prepareInitialStorefrontThemeTemplateDraft,
  renameStorefrontThemeSection,
  updateStorefrontThemeSectionProps,
  ensureStorefrontThemeRouteTemplate,
  getStorefrontThemeEditor,
  promoteStorefrontThemeText,
} from "@/server/storefront/storefront-themes.serverFn";
import type {
  TextPromotionOutcome,
  TextPromotionRequest,
} from "@/lib/storefront/editor/text-promotion-request";

import { reportAuthenticatedUserActivity } from "@/lib/auth/idle-activity";
import {
  createActivityRateLimiter,
  createFocusedFieldTracker,
  FRAME_ACTIVITY_INTERVAL_MS,
  FRAME_REORDER_EDIT_OPEN_NOTICE,
  FRAME_REORDER_ONE_AT_A_TIME_NOTICE,
  FRAME_HISTORY_SHORTCUT_NOTICE,
  frameFollowPromptText,
  frameReorderProposalText,
  isFrameReorderProposalStale,
  type FrameReorderProposal,
} from "@/lib/storefront/editor/frame-write-intent";
import {
  codeComponentSourcePath,
  sourceDefaultRefusalReader,
} from "@/lib/storefront/editor/source-default-control";
import {
  patchStringLiteralAt,
  resolveSourceDefaultNode,
} from "@/lib/storefront/editor/source-default-node";
import type { CodeDefaultWriteProof } from "@/lib/validations/storefront-theme-file";
import {
  acceptsPageStandIn,
  isDocumentWriteTarget,
  isPageStandInId,
} from "@/lib/storefront/editor/page-stand-in";
import {
  getComponentFilePath,
  patchElementClassNameResult,
} from "@/lib/storefront/ast/theme-ast-transformer";
import {
  applyDesignElementOperation,
  DESIGN_ELEMENT_UNSAVED_MESSAGE,
  type DesignElementOperation,
} from "@/lib/storefront/compiler/design-element-operation";
import {
  patchThemeLinkBinding,
  patchThemeLinkElement,
} from "@/lib/storefront/ast/theme-link-binding";
import { waitForThemeBuild } from "@/lib/storefront/editor/theme-build-wait";
import { resolveBuildRunOwnership } from "@/lib/storefront/editor/build-run-ownership";
import { resolvePublishBuildPlan } from "@/lib/storefront/editor/publish-build-plan";
import { previewLoadWasInterrupted } from "@/lib/storefront/service/preview-runtime-interruption";
import {
  readPreviewCompileFailure,
  type PreviewSourceCopy,
} from "@/lib/storefront/editor/preview-compile-failure";
import { createPreviewCompileRecovery } from "@/lib/storefront/editor/preview-compile-recovery";
import {
  createPreviewInstanceWatch,
  type PreviewInstanceWatch,
} from "@/lib/storefront/editor/preview-instance-watch";
import {
  contentEntryVisibilityIntent,
  createInstanceContentReplay,
  previewSectionHidden,
  inspectorInputSectionProps,
  previewSectionPost,
  previewSectionPostShowsAccepted,
  type InstanceContentReplay,
} from "@/lib/storefront/editor/preview-instance-content";
import { PreviewCompileErrorAlert } from "./preview-compile-error-alert";
import {
  PreviewClientOnlyNotice,
  previewClientOnlyNoticeContent,
} from "./preview-client-only-notice";
import {
  describeThemeSourceChanges,
  describeContentChanges,
  describeUnpublishedChanges,
  publishedFileStates,
} from "@/lib/storefront/editor/unpublished-changes";
import { sourceLocationKey } from "@/lib/storefront/ast/element-target";
import {
  contentFieldsComponentPath,
  isContentFieldsSidecarPath,
} from "@/lib/storefront/ast/theme-content-fields-declaration";
import {
  hasInlineTextDocumentTarget,
  inlineTextMatchesStoredValue,
  isInlineTextEditCandidate,
} from "@/lib/storefront/editor/inline-text-edit";
import { resolveLivePreviewSecurity } from "@/lib/storefront/editor/live-preview-security";
import { resolveLivePreviewSource } from "@/lib/storefront/editor/live-preview-source";
import {
  acceptLivePreviewAccessBegin,
  isLivePreviewAccessEnded,
  isLivePreviewAccessFailure,
  LIVE_PREVIEW_ACCESS_ENDED_NOTICE,
  LIVE_PREVIEW_ACCESS_FAILED_NOTICE,
  livePreviewAccessBeginUrl,
  livePreviewAccessCodeMessage,
  startLivePreviewAccessFlow,
  type LivePreviewAccessFlow,
  type LivePreviewAccessTab,
} from "@/lib/storefront/editor/live-preview-access";
import {
  channelOfferMessage,
  createPreviewChannelOffers,
  previewSessionHash,
} from "@/lib/storefront/editor/preview-channel-bootstrap";
import { issueThemePreviewAccess } from "@/server/storefront/storefront-theme-preview-access.serverFn";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import { EditorPreviewRuntimeMenu } from "./editor-preview-runtime-menu";
import {
  startPreviewStaleProbe,
  type PreviewStaleProbe,
} from "@/lib/storefront/editor/preview-stale-probe";
import {
  applyThemePreviewFiles,
  confirmThemePreviewContent,
  startThemePreviewServer,
  syncThemePreviewContent,
  touchThemePreviewServer,
  probeThemePreviewAddress,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import {
  createPreviewContentSync,
  type PreviewContentSync,
} from "@/lib/storefront/editor/preview-content-sync";
import { resolvePreviewSectionLinks } from "@/lib/storefront/editor/preview-section-links";
import { getStorefrontPreviewCatalog } from "@/server/storefront/storefront-catalog.serverFn";
import {
  EDITOR_CAPABILITIES,
  formatPreviewServedInstance,
  parsePreviewSectionProps,
  parsePreviewServedInstance,
  sameSectionPresentationToken,
  type PreviewCapability,
  type PreviewCatalogResponseBody,
  type PreviewEditableNode,
  type PreviewSectionProps,
  type PreviewServedContent,
  type PreviewServedInstanceReport,
  type SectionPresentationProof,
  type SectionPresentationToken,
  type PreviewSelectionRestoreTarget,
  type PreviewSpacingOverlayMode,
} from "@/lib/storefront/editor/preview-protocol";
import {
  ASTRO_SELECTION_RECHECK_TIMEOUT_MS,
  astroDesignNoticeOf,
  rederiveAstroDesignSelection,
  stepAstroDesignFocus,
  type AstroDesignFocus,
  type AstroDesignFocusEvent,
  type ConfirmedAstroDesignSelection,
} from "@/lib/storefront/editor/astro-design-focus";
import {
  astroBasisProofCurrent,
  astroInspectorFields,
  astroWriteIdentityForProof,
} from "@/lib/storefront/editor/astro-inspector-write";
import type { EditorAstroContent } from "./editor-astro-content-fields";
import {
  acceptAstroBasisAck,
  astroBasisConfirmKey,
  astroBasisInstanceToConfirm,
  astroBasisTokenFor,
  astroContentBasisEvents,
  isAstroBasisFrame,
  noteAstroContentBasis,
  type AstroContentBasis,
  type AstroContentBasisEvent,
} from "@/lib/storefront/editor/astro-basis-presentation";
import {
  parsePreviewServing,
  previousPreviewBridgeVersion,
  type PreviewBridgeIdentity,
  type PreviewServing,
} from "@/lib/storefront/editor/preview-serving";
import {
  currentAcknowledgedSectionPresentation,
  isSectionPresentationPagePresented,
  isSectionPresentationPageReady as isSectionPresentationPageReadyInModel,
  presentationShowsWriteBasis,
  sectionPresentationKey,
  type ExpectedSectionPresentation,
} from "@/lib/storefront/editor/section-presentation-readiness";
import {
  createPreviewFrameTrace,
  createSectionPresentationTrace,
  previewStructureCounts,
  scopeFields as presentationTraceScopeFields,
  type SectionPresentationAckRejection,
  type SectionPresentationTraceScope,
} from "@/lib/storefront/editor/section-presentation-trace";
import { splitPageRoots } from "@/lib/storefront/editor/page-structure";
import { resolveEditorSectionModel } from "@/lib/storefront/editor/editor-section-model";
import {
  observeGenerationsAfterPublish,
  resolveTemplateDraftGeneration,
} from "@/lib/storefront/editor/template-draft-generation";
import { deriveThemeLayoutSections } from "@/lib/storefront/compiler/theme-route-sections";
import {
  parseArrayItemFieldPath,
  swapArrayItemsAtFieldPaths,
} from "@/lib/storefront/editor/reorder-array-items";
import { declaredUnstoredListRows } from "@/lib/storefront/editor/section-content-declaration";
import {
  getFieldPathValue,
  setFieldPathValue,
  type EditableDescendantField,
  type EditorSelectionDescriptor,
} from "@/lib/storefront/editor/selection-taxonomy";
import { isPreviewSpacingOverlayMode } from "@/lib/storefront/editor/spacing-overlay";
import {
  findLegacyThemeInstanceStyleSheet,
  patchThemeInstanceStyleClasses,
  readLegacyThemeInstanceStyleClasses,
  removeLegacyThemeInstanceStyle,
  removeLegacyThemeInstanceStyleImport,
  type ThemeInstanceStyleTarget,
} from "@/lib/storefront/editor/theme-instance-style-source";
import { parseThemeSourceLocation } from "@/lib/storefront/compiler/theme-source-location-plugin";
import {
  choosePageSectionSlotId,
  reservedSectionSlotIds,
  planPageSectionCopy,
  listSectionTemplateSourcePaths,
  planPageSectionRemoval,
} from "@/lib/storefront/editor/page-section-copy";
import {
  toWorkspaceKey,
  themeFileWritePrecondition,
  sourceConflictPaths,
  authPausedPaths,
  unconfirmedPaths,
  useThemeWorkspaceStore,
} from "@/lib/storefront/store/theme-workspace-store";
import { storefrontCommentQueries } from "../-queries/storefront-comment.queries";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import {
  committedPageFromResponse,
  mergeRefreshedThemeFiles,
  withCommittedPage,
} from "./editor-committed-page";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import {
  EditorAssistantPanel,
  readStoredEditorAssistantPanelTab,
  type EditorAssistantPanelTab,
} from "./editor-assistant-panel";
import { EditorCanvasComments } from "./editor-canvas-comments";
import {
  resolveCodeSelectionTarget,
  resolveSourceLocatedTarget,
} from "./editor-code-selection";
import { EditorPathNavigator } from "./editor-path-navigator";
import { EditorReleaseHistoryDialog } from "./editor-release-history";
import { planNewThemePage } from "@/lib/storefront/compiler/theme-page-scaffold";
import {
  EditorSectionsPanel,
  type EditableNodeSelectRow,
  type EditorEditableNodeDeleteResult,
  type PendingPageMutation,
} from "./editor-sections-panel";
import type {
  InspectorHistoryAnswered,
  InspectorInlineTextCommit,
  InspectorListReset,
  InspectorListWriteStatus,
  InspectorPropsChangeOptions,
} from "./editor-style-inspector";
import { resolveStylesSelectionTransition } from "./editor-styles-selection-mode";
import {
  initialLivePreviewLifecycleState,
  livePreviewLifecycleLabel,
  interruptedRouteChangeGoTo,
  previewKeepsFrameAcrossRouteChange,
  routeChangeFrameDestination,
  routeChangeKeepsFrame,
  reduceLivePreviewLifecycle,
} from "./live-preview-lifecycle";
import {
  createPreviewFrameLoadWatchdog,
  documentVisibility,
  type PreviewFrameLoadExpiry,
  type PreviewFrameLoadWatchdog,
} from "./preview-frame-load-watchdog";
import {
  editorPageDocument,
  editorPublishTargetKey,
  editorRoutePathsMatch,
  resolveEditorTemplate,
  routeOwnsDocument,
  routePathFromTemplatePlaceholder,
  routeTemplatePlaceholderId,
  templateAppliesToAddress,
  templateForRoute,
  toEditorRouteSearch,
} from "./editor-template";
import { useCanonicalTemplateIdInAddress } from "./editor-route-search";
import { contentTargetForRoutePath } from "@/lib/storefront/theme-template-routes";
import {
  previewFrameNavigationRoute,
  previewStructureMatchesRoute,
} from "@/lib/storefront/editor/preview-structure-route";
import { readRouterFramework } from "@/lib/storefront/compiler/theme-router-build-bootstrap";
import {
  EditorToolbar,
  EditorToolbarGroup,
  EditorToolbarMode,
} from "./editor-toolbar";
import {
  shouldConfirmPreviewStyleRevision,
  shouldStartInitialPreviewSync,
} from "./style-revision";
import {
  useLivePreviewMessageBridge,
  useStableLivePreviewSession,
} from "./use-live-preview-message-bridge";
import {
  CANVAS_SCALE_STEP,
  CANVAS_TOP_INSET,
  MAX_CANVAS_SCALE,
  MAX_PREVIEW_WIDTH,
  MIN_CANVAS_SCALE,
  MIN_PREVIEW_WIDTH,
  PREVIEW_WIDTH_STEP,
  clampCanvasScale,
  clampPreviewWidth,
  initialCanvasTransform,
  normalizeWheelDelta,
  resolvePreviewViewport,
  snapCanvasScaleTowardDefault,
  type CanvasTransform,
  canvasYToCenterElement,
} from "./editor-canvas-geometry";
import { previewSelectionTargetMatches } from "./preview-reveal-request";
import {
  createPendingDesignWrites,
  saveOptionsForOrigin,
} from "./pending-design-writes";
import { createThemeFileSaveQueue } from "./theme-file-save-queue";
import { useEditorCanvasTransform } from "./use-editor-canvas-transform";
import { usePreviewSelection } from "./use-preview-selection";
import { useEditorContextReset } from "./use-editor-context-reset";
import { createPreviewMediaCache } from "@/lib/storefront/editor/preview-media-cache";
import { EditorSourceConflictNotice } from "./editor-source-conflict-notice";
import { EditorAstroDesignStatusBar } from "./editor-astro-design-notice";
import {
  EditorUnconfirmedSavesNotice,
  UNCONFIRMED_SAVE_HOLD,
} from "./editor-unconfirmed-saves-notice";
import { EditorLeaveDialog } from "./editor-leave-dialog";
import { EditorWritesPausedNotice } from "./editor-writes-paused-notice";
import { EditorStarterUpgradeNotice } from "./editor-starter-upgrade-notice";
import {
  EditorStarterInitNextStep,
  isStarterInitStartRequired,
  StarterInitError,
} from "./editor-starter-init-next-step";
import {
  EditorLockedPanel,
  EditorThemeReadNotice,
} from "./editor-locked-panel";
import {
  awaitsOwnSave,
  planPreviewSync,
  waitForOwnSaves,
} from "@/lib/storefront/editor/preview-sync-plan";
import {
  EditorPublishMediaCheck,
  publishConfirmation,
  publishMediaCheckQuery,
  publishMediaCheckState,
  type PublishMediaCheckState,
} from "./editor-publish-media-check";
import {
  chainLayoutPreparation,
  EditorPublishScope,
  type LayoutPreparation,
  publishScopeAfterPreparation,
  publishScopeConfirmation,
  publishScopeExpectation,
  type PublishScopeExpectation,
  publishScopeQuery,
  publishScopeState,
} from "./editor-publish-scope";
import { signThemePreviewMedia } from "@/server/storefront/storefront-preview-media.serverFn";

/**
 * A template to load the editor against for a route with no document yet.
 *
 * Never another route's own document: the editor publishes the template it
 * is loaded against, and one route's document standing in for another page is
 * how a publish from that page would ship the wrong route's draft.
 */
function borrowableTemplate<
  T extends { routePath?: string | null; type: string },
>(templates: readonly T[], activeTemplate: T | undefined): T | undefined {
  const shared = templates.filter(
    (template) => !template.routePath && template.type !== "layout",
  );
  return activeTemplate && !activeTemplate.routePath
    ? activeTemplate
    : (shared[0] ?? templates[0]);
}

/**
 * Said when text on the canvas cannot be typed over: it is not the stored
 * value (the Theme changed it on the way, or nothing is stored and a default
 * renders), so the Inspector is where the field is edited.
 */
export const INLINE_TEXT_REFUSED_MESSAGE =
  "This text can't be edited safely in place. Use the content fields on the right.";
/**
 * Said instead when the right-hand field is not offered either: the text is a
 * component default the page overrides, or may override, in code
 * (`source-default-control.ts`).
 */
export const INLINE_TEXT_CODE_CONTROLLED_MESSAGE =
  "This text is controlled by code, so it can't be edited here or in the content fields. Edit it in Code.";
/** Said when an inline edit arrives after the stored value moved under it. */
export const INLINE_TEXT_NOT_SAVED_MESSAGE =
  "Your text was not saved: the field changed while you were typing. Use the content fields on the right.";
/**
 * Said when the canvas sends an edit while it shows another page than the
 * editor: the edit names a slot, not a page, and would be saved to this one.
 */
/**
 * Said, as "Could not undo: …", when the newest history entry is an edit of
 * another page's document: it is kept for that page, never replayed here.
 */
export const HISTORY_OTHER_PAGE_MESSAGE =
  "that edit was made on another page. Open that page to undo or redo it.";
/**
 * Said for a history entry whose unanswered write was read back as moved:
 * the section changed in a way this editor cannot attribute to it, so the
 * entry is not run again in this session.
 */
export const HISTORY_MOVED_MESSAGE =
  "this section changed elsewhere since that save, so it is not undone or redone over it. Reload the page to continue from the latest version.";
/**
 * Said when an undo or redo first saved the section's input still pending,
 * and that save recorded its own step on top: the older step is not run
 * over it. The next Undo is the new step's.
 */
export const HISTORY_NEWER_EDIT_MESSAGE =
  "an edit still waiting to be saved was saved first and is now the latest step. Undo or redo again from there.";
/**
 * Said when Show / Hide is pressed while an Undo or Redo of the same section
 * is still out (or held unanswered): pressing it would retire the history
 * that run moves, so nothing is changed.
 */
export const HISTORY_RUN_PENDING_MESSAGE =
  "Not saved: an Undo or Redo of this section is still saving. Try again once it has finished.";
/**
 * Said when the canvas of a Theme whose framework is not TanStack Start is
 * clicked or edited: its frame cannot say which page it shows, so nothing it
 * sends is taken, now or later. Waiting does not help; the panel and Code
 * mode still edit everything.
 */
export const CANVAS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE =
  "Canvas editing isn't available for this Theme's framework yet. Use the panel on the right or Code mode.";
/**
 * Said when an Astro canvas click names a source location the editor cannot
 * open as given: another version of the file, or a place in it that is not
 * the clicked element. Nothing is opened on a guess.
 */
export const SOURCE_LOCATION_STALE_MESSAGE =
  "This element's source has changed since the preview showed it. Wait for the preview to update, then click it again.";
export const PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE =
  "Not saved: the preview is showing another page. Wait for it to finish loading, then try again.";
/**
 * Said when a Content write is held for the preview's presentation. True
 * either way it ends: an edit the canvas was shown is saved by itself once
 * the preview acknowledges it, and every held change has Try again once the
 * page is acknowledged.
 */
export const PREVIEW_PRESENTATION_SYNCING_MESSAGE =
  "Not saved yet: the preview is still syncing, so nothing was sent. Your change is kept, and Try again saves it once the preview has caught up.";
/**
 * Said while content writes wait because the frame shows another page than
 * the one being edited: what was typed is kept, and is saved once the frame
 * is back on that page and confirms what it shows there (Option A).
 */
export const PREVIEW_OTHER_PAGE_PAUSED_MESSAGE =
  "Content writes are paused while the preview shows another page. Your draft is kept; return the preview to the page you are editing to save it.";
/** Said where the frame cannot acknowledge what it shows. */
export const PREVIEW_PRESENTATION_UNCONFIRMABLE_MESSAGE =
  "This preview cannot confirm what it shows, so content edits are paused. Your changes are kept; nothing was saved.";
/** How long a frame with no acknowledgement capability is waited for. */
export const PREVIEW_PRESENTATION_UNCONFIRMABLE_AFTER_MS = 5_000;
/**
 * How long a frame that names section-presentation-ack-v1 is waited for when
 * the page it was sent is not confirmed and nothing was posted or answered
 * since: then the sections still unconfirmed are presented again, once, to
 * the same frame, document and ready round; and the same wait again after
 * that before the editor says this preview cannot confirm what it shows
 * (with Reload preview). Writes stay paused throughout, the draft is kept,
 * and nothing is written: the re-send is a preview message only.
 *
 * 8 s per wait, at most 16 s from the last activity to the notice. An
 * answer normally comes within frames of the post (a router invalidate on
 * full Start, ~0.5 s for a whole page in #399's measurements), so 8 s is
 * well past a slow but healthy frame under CI load, and a re-send that is
 * answered still leaves an E2E action (60 s) most of its time. Longer than
 * the 5 s a frame that names no capability gets, because that frame is
 * known not to answer, while this one may only be slow. Waiting too little
 * costs one extra preview message, and a notice that clears itself when a
 * valid answer for the round still arrives; it never unlocks a write.
 */
export const PREVIEW_PRESENTATION_ACK_RESEND_AFTER_MS = 8_000;
/** Said when bounded auto-refresh for an unsupported bridge stops. */
export const PREVIEW_UNSUPPORTED_REFRESH_FAILED_MESSAGE =
  "Could not update the preview.";
/** Said when a write's basis is newer than the presentation it was proven by. */
export const PREVIEW_PRESENTATION_BASIS_MESSAGE =
  "Not saved: the preview showed an older version of this section than your change was made on. Your change is kept; use Load latest, keep mine.";
/**
 * Said when a canvas click arrives while a preview that navigates as
 * documents has not confirmed the page the editor switched to (D3).
 */
export const PREVIEW_PAGE_OPENING_MESSAGE =
  "The preview is still opening this page. Click again once it shows.";
/**
 * Said when a canvas click comes from a page the preview moved to by itself
 * that is not one the editor lists (a 404, or an address of a dynamic
 * route): the editor did not follow it there, so nothing on it is taken.
 */
export const PREVIEW_PAGE_NOT_EDITABLE_MESSAGE =
  "The preview is showing a page the editor can't open. Open a page from the list to edit it.";
/**
 * Said when a page that has no address of its own is asked for in a preview
 * that navigates as documents: a dynamic route needs concrete parameters,
 * and the editor does not invent them.
 */
export const ROUTE_PATTERN_NOT_OPENABLE_MESSAGE =
  "This page needs a concrete address (for example a slug) to open in the preview. Open its source in Code instead.";
/**
 * Shown near the preview while its frame did not say, on its ready, that it
 * reads the section a field edit names (an older preview build): typing in
 * the Inspector still saves, the canvas just does not follow each keystroke.
 */
export const LIVE_TYPING_UNAVAILABLE_MESSAGE =
  "Live preview typing unavailable — reload the preview to restore";
/**
 * Shown near the preview when a frame on a bridge older than document
 * identity said it is ready again on the same frame: the editor cannot
 * confirm which document that is, so it takes nothing from it — no edit is
 * ended, no replay touched — and asks the author to reload instead. Never an
 * automatic reload.
 */
export const PREVIEW_OLDER_BRIDGE_RELOADED_MESSAGE =
  "Preview reloaded itself on an older bridge — reload the preview";
/**
 * Said, without interrupting, when the preview's dev server was replaced
 * while text is being typed on the canvas: the canvas is kept until the text
 * is finished, and reloaded then.
 */
export const PREVIEW_RELOAD_DEFERRED_MESSAGE =
  "The preview server was updated. The canvas will reload after you finish this text.";
/**
 * After that reload, the content could not be read, or the new frame did not
 * confirm it was on the route, so the canvas was not brought up to date: it
 * may show what the preview last started with.
 */
export const PREVIEW_RELOAD_CONTENT_UNREAD_MESSAGE =
  "The canvas was reloaded but your latest content could not be loaded into it, so it may show older content. Your changes are kept.";

/**
 * The server refused a Design element edit (it touches a section, its effect
 * cannot be told, or it was computed on content the server does not hold).
 * An answer, not an unknown outcome: nothing was written. See
 * `handleUnifiedSaveFile` for when the edit is taken back.
 */
class DesignElementRefusedError extends Error {}

/**
 * Text that builds on a Design write not yet saved, from a sender that is
 * not the author in Code; see `pending-design-writes`. Kept, not sent.
 */
export const PENDING_DESIGN_WRITE_HELD_MESSAGE =
  "This change is kept but not saved: it builds on a Design change that is not saved yet, and would carry it unchecked. Save that change first, or edit the file in Code to save it as your own.";

class PendingDesignWriteHeldError extends Error {}

/**
 * The server's structure guard refused a Design section structure write: an
 * answer, not an unknown outcome; nothing was written.
 */
class DesignStructureRefusedError extends Error {}

/** An undo or redo whose write did not land; the entry stays. */
export const HISTORY_REPLAY_NOT_SAVED_MESSAGE =
  "the change is not saved yet. It stays in the history; try again once the file is saved.";
const HISTORY_REPLAY_FILE_CONFLICT_MESSAGE =
  "The file changed while its save was unanswered. Resolve the file conflict before retrying.";
const STYLE_REPLAY_OTHER_RUN_MESSAGE =
  "an earlier Undo or Redo of this file got no answer. Use Check and save first; nothing was sent.";
const STYLE_REPLAY_OVERTAKEN_MESSAGE =
  "Another save to this Theme came first, so the unanswered Undo or Redo of this file can no longer be confirmed. It was not confirmed or sent again. Your text is kept: save it on top of the latest Theme, or load the latest.";

/**
 * The stored Style replay of a file (a lost Undo/Redo answer), while it is
 * still the file's unconfirmed write. Once the file holds no unconfirmed
 * write, or another one, the stored replay describes nothing that is still
 * unknown: it is dropped, so no later save or run inherits its receipt.
 */
function liveStyleReplay<T extends { content: string }>(
  replays: Map<string, T>,
  filePath: string,
  unconfirmedContent: string | undefined,
): T | undefined {
  const stored = replays.get(filePath);
  if (stored && stored.content !== unconfirmedContent) {
    replays.delete(filePath);
    return undefined;
  }
  return stored;
}

/**
 * What "Load the latest" would do to the files a source conflict lists:
 * which are replaced by the server's copy, and which are kept, and why.
 */
type LoadLatestPlan = Readonly<{
  /**
   * Replaced by the server's copy (or removed, when the read finds the
   * server no longer holds a file it once held: deleted on the server).
   */
  replace: readonly string[];
  kept: ReadonlyArray<Readonly<{ path: string; reason: string }>>;
}>;

const LOAD_LATEST_KEPT_UNCONFIRMED =
  "its last save got no answer; use Check and save to find out whether it was stored";
const LOAD_LATEST_KEPT_CONFLICT =
  "it also changed elsewhere; resolve its conflict in Code";
const LOAD_LATEST_KEPT_SAVING =
  "a save of it was still on its way, so it was not replaced under that save";
const LOAD_LATEST_KEPT_SETTLED =
  "it was saved or changed meanwhile, so it was left as it is";
const LOAD_LATEST_KEPT_UNREADABLE =
  "its latest text could not be read; try again";
const LOAD_LATEST_KEPT_NEVER_SAVED =
  "never saved to the Theme; save or delete it yourself";

function planLoadLatest(
  files: Parameters<typeof sourceConflictPaths>[0],
  saveOnItsWay: (path: string) => boolean,
): LoadLatestPlan {
  const replace: string[] = [];
  const kept: Array<{ path: string; reason: string }> = [];
  for (const path of sourceConflictPaths(files)) {
    const file = files[path];
    if (file?.unconfirmedContent !== undefined) {
      kept.push({ path, reason: LOAD_LATEST_KEPT_UNCONFIRMED });
    } else if (file?.conflict) {
      kept.push({ path, reason: LOAD_LATEST_KEPT_CONFLICT });
    } else if (
      // Running, queued, or waiting on its debounce: an edit already made
      // that a save will still send.
      file?.saveState === "saving" ||
      file?.saveState === "debouncing" ||
      saveOnItsWay(path)
    ) {
      kept.push({ path, reason: LOAD_LATEST_KEPT_SAVING });
    } else if (file && !file.serverExists) {
      // Created in this tab and never stored: there is no Theme copy of it to
      // load, and it was never deleted on the server either.
      kept.push({ path, reason: LOAD_LATEST_KEPT_NEVER_SAVED });
    } else {
      replace.push(path);
    }
  }
  return { replace, kept };
}

/** What Load the latest did, said once it is done. */
function describeLoadLatest(result: {
  replaced: readonly string[];
  removed: readonly string[];
  kept: ReadonlyArray<{ path: string; reason: string }>;
}): string {
  const parts: string[] = [];
  if (result.replaced.length > 0) {
    parts.push(`Loaded the latest version of ${result.replaced.join(", ")}.`);
  }
  if (result.removed.length > 0) {
    parts.push(
      `Removed (deleted on the server): ${result.removed.join(", ")}.`,
    );
  }
  if (result.kept.length > 0) {
    parts.push(
      `Kept: ${result.kept
        .map(({ path, reason }) => `${path} (${reason})`)
        .join("; ")}.`,
    );
  }
  return parts.join(" ") || "Nothing was loaded.";
}

/**
 * Whose a stored Style replay is, for one save of its file:
 * - `same-run`: the same history entry and direction running again;
 * - `check-and-save`: the author's explicit save of exactly its text, with
 *   no history run (Check and save, Save my changes, a confirmed Code save
 *   of those bytes): the same write, sent under its own receipt;
 * - `other`: any other save of the file. It may settle the replay from
 *   read-back evidence; it never sends under the replay's receipt.
 * Another history run of the file is refused before anything is read or
 * sent: its outcome would be judged against a write still unknown.
 */
function styleReplayRole(
  stored: { attempt: EditorHistoryAttempt; content: string },
  historyAttempt: EditorHistoryAttempt | undefined,
  confirmed: boolean,
  contentToSave: string,
): "same-run" | "check-and-save" | "other" {
  if (historyAttempt) {
    if (
      stored.attempt.entryId === historyAttempt.entryId &&
      stored.attempt.direction === historyAttempt.direction
    ) {
      return "same-run";
    }
    throw new Error(STYLE_REPLAY_OTHER_RUN_MESSAGE);
  }
  return confirmed && contentToSave === stored.content
    ? "check-and-save"
    : "other";
}

const HISTORY_REPLAY_REFUSAL_MESSAGES = {
  superseded:
    "A newer Theme file write replaced this history change. Try again.",
  "source-conflict":
    "The Theme source changed. Resolve the source conflict before retrying.",
  "auth-paused": "Theme file saving is paused. Restore access before retrying.",
} as const;

/**
 * Whether a file may take a Design element edit now: the edit is judged on
 * the stored file, so one with changes not yet saved (or a save running)
 * would be judged on other content than the one shown.
 */
function hasUnsavedThemeFileChanges(
  file: { dirty?: boolean; saveState?: string } | undefined,
): boolean {
  return Boolean(file && (file.dirty || file.saveState !== "clean"));
}

/** A route's own document before its first write: no sections stored yet. */
const EMPTY_ROUTE_DOCUMENT: StorefrontPageDocument = {
  version: 1,
  sections: [],
};

/** The normalised path a route's own document is bound to. */
function contentTargetRoutePath(routePath: string): string {
  const target = contentTargetForRoutePath(routePath);
  return target.kind === "route" ? target.routePath : routePath;
}

const loadEditorCodeWorkspace = () =>
  import("./editor-code-workspace").then((module) => ({
    default: module.EditorCodeWorkspace,
  }));

const EditorCodeWorkspace = lazy(loadEditorCodeWorkspace);

function preloadEditorCodeWorkspace() {
  // The browser deduplicates this import with React.lazy. Starting it from
  // hover/focus keeps Design's initial bundle lean while moving Monaco and the
  // managed declaration graph off the click-to-visible interaction path.
  void loadEditorCodeWorkspace().catch(() => undefined);
}

export function EditorModeSurface({
  active,
  locked = false,
  className,
  children,
  style,
  surfaceRef,
}: {
  active: boolean;
  /**
   * The editor is closed (`resolveEditorLock`): hidden and out of reach as an
   * inactive surface is, and still mounted, so the unsaved work inside stays.
   */
  locked?: boolean;
  className?: string;
  children: React.ReactNode;
  style?: React.CSSProperties;
  /**
   * Lets a caller write to this element directly. The panel resize handles use
   * it to update a CSS custom property per frame without re-rendering.
   */
  surfaceRef?: React.Ref<HTMLDivElement>;
}) {
  const shown = active && !locked;
  return (
    <div
      ref={surfaceRef}
      style={style}
      aria-hidden={!shown}
      inert={!shown}
      className={cn(
        "col-start-1 row-start-3 min-h-0 min-w-0 flex relative",
        // Keep the iframe/Monaco layout alive while the other mode is shown.
        // `hidden` would set display:none, causing the preview's size bridge
        // to measure its viewport at the minimum height and briefly expose a
        // dark canvas gap when switching modes. Opacity makes the inactive
        // grid layer fully transparent even for composited children such as
        // Monaco and the iframe, while z-index gives the active layer a
        // deterministic stacking order.
        shown
          ? "visible z-10 opacity-100"
          : "invisible z-0 opacity-0 pointer-events-none",
        className,
      )}
      data-editor-mode-surface="true"
    >
      {children}
    </div>
  );
}

export function EditorCodeModeSurface({
  active,
  preload,
  locked,
  children,
}: {
  active: boolean;
  preload?: boolean;
  locked?: boolean;
  children: React.ReactNode;
}) {
  const [hasMounted, setHasMounted] = useState(active || preload);

  useEffect(() => {
    if (active || preload) setHasMounted(true);
  }, [active, preload]);

  if (!active && !hasMounted) return null;

  return (
    <EditorModeSurface
      active={active}
      locked={locked}
      className="flex-1 overflow-hidden"
    >
      {children}
    </EditorModeSurface>
  );
}

function collectEditableNodeDescendantFields(
  selectedNode: PreviewEditableNode | null,
  nodes: readonly PreviewEditableNode[],
): readonly EditableDescendantField[] {
  if (!selectedNode) return [];

  const childrenByParent = new Map<string, PreviewEditableNode[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const children = childrenByParent.get(node.parentId) ?? [];
    children.push(node);
    childrenByParent.set(node.parentId, children);
  }

  const result: EditableDescendantField[] = [];
  const identities = new Set<string>();
  const visit = (parentId: string) => {
    for (const node of childrenByParent.get(parentId) ?? []) {
      const children = childrenByParent.get(node.id) ?? [];
      if (children.length > 0) {
        visit(node.id);
        continue;
      }
      const fieldKey = node.target.fieldKey;
      if (!fieldKey) continue;
      const fieldPath = node.target.fieldPath ?? fieldKey;
      const identity = `${node.target.sectionId}\u0000${fieldKey}\u0000${fieldPath}`;
      if (identities.has(identity)) continue;
      identities.add(identity);
      result.push({
        fieldKey,
        fieldPath,
        sectionId: node.target.sectionId,
      });
    }
  };

  visit(selectedNode.id);
  return result;
}

function formatBuildDiagnostics(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["error", "message"] as const) {
      if (typeof record[key] === "string") return record[key];
    }
    try {
      return JSON.stringify(value);
    } catch {
      return "Build diagnostics are unavailable.";
    }
  }
  return String(value);
}

export function createEditorSelectionDescriptor(
  target: PreviewSelectionRestoreTarget,
  node: PreviewEditableNode | null,
  componentType: string,
  descendantFields: readonly EditableDescendantField[] = [],
): EditorSelectionDescriptor {
  return {
    sectionId: target.sectionId,
    kind: node?.kind ?? "custom",
    componentType,
    tagName: node?.tagName ?? null,
    role: null,
    inputType: null,
    nodeId: target.nodeId ?? null,
    sourceFilePath: null,
    sourceLocation: target.sourceLocation ?? null,
    elementKey: target.elementKey ?? null,
    fieldKey: target.fieldKey ?? null,
    fieldPath: target.fieldPath ?? target.fieldKey ?? null,
    descendantFields,
    className: "",
    isSection: target.isSection === true,
    computed: null,
    parentComputed: null,
    sectionComputed: null,
    inspectorOverride: null,
  };
}

type EditorShellProps = {
  context: StorefrontThemeEditorDTO;
  search: StorefrontThemeEditorSearch;
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void;
  /**
   * The route path of the navigation in progress, if one is: where the router
   * is going, while `search` is still where it has been. Undefined when the
   * caller has no router to ask, in which case `search.routePath` stands in.
   */
  navigatingRoutePath?: string;
  /**
   * Filled in by the shell with what the router asks before leaving the page
   * or switching to another one; see `createEditorLeaveGuard`. Optional
   * because only the route has a router to block with.
   */
  navigationGuardRef?: React.MutableRefObject<EditorNavigationGuard | null>;
  currentUser?: {
    id?: string;
    name?: string;
    email?: string;
    image?: string | null;
  };
  /**
   * What the latest read of `context` failed with, while the editor stays on
   * the data read before it; see `resolveEditorRouteView`. With the stamp the
   * read was sent under, when it threw.
   */
  themeRead?: ThemeReadFailure | null;
  themeReadSentUnder?: number;
  /** Reads `context` again. */
  onRetryThemeRead?: () => void;
};

const UNANSWERED_EARLIER_SAVE =
  "An earlier save was not answered. Your changes are kept; check before saving again.";
/** A content write held, after waiting its turn, by an unanswered earlier one. */
const UNANSWERED_EARLIER_SAVE_CODE = "UNANSWERED_EARLIER_SAVE";
/** An unanswered write read back, or resent and refused, as moved. */
const UNANSWERED_DOCUMENT_MOVED =
  "This section changed elsewhere since an unanswered save, so it was not sent again. Load the latest version to continue.";
/** An unanswered write not sent again: the Theme source moved since it was sent. */
const UNANSWERED_SOURCE_MOVED =
  "The source code has changed, so an unanswered save was not sent again. Select the field again. Your changes are kept.";
/** An unanswered undo or redo not sent again: the Theme source moved. */
const UNANSWERED_RUN_SOURCE_MOVED =
  "The source code has changed, so an unanswered undo or redo was not sent again. Nothing was changed; its entry is still in the history.";
/** An unanswered reset ("Use code default") not sent again: the source moved. */
const UNANSWERED_RESET_SOURCE_MOVED =
  "The source code has changed, so an unanswered reset was not sent again. Nothing was changed; select the field to reset it again.";
/** A resend refused as out of date, and read back as not this write's step. */
const UNANSWERED_RESEND_REFUSED =
  "This section changed elsewhere, so the save sent again was refused. Your changes are kept; load the latest version to continue.";

/** How a removal of stored content keys ("Use code default") is sent. */
type ContentResetOptions = Readonly<{
  /** Records the removal as its own history entry once it is answered. */
  recordHistory?: boolean;
  /** A history entry's own source generation, never re-read from a selection. */
  historyGeneration?: number;
  /**
   * The undo of a recorded content write that also stored keys the section
   * did not hold before: the values it puts back, sent in the SAME request
   * as the removal, so the undo lands whole or not at all.
   */
  restore?: Readonly<Record<string, unknown>>;
  /**
   * The draft generation the undone write was answered with. The undo is
   * sent only onto a copy every step since was this editor's own
   * (`basisWithinOwnRange`); anything else is someone else's change, and
   * the undo is refused as out of date rather than written over it.
   *
   * For the author's own "Use code default": the copy the Inspector showed
   * when it was pressed (captured at the press), checked the same way.
   */
  basisDraftGeneration?: number;
  /**
   * The press was made on a copy the Inspector could not name (its input
   * was entered while no copy was held): no basis is filled in from the
   * copy held now, and the removal is refused.
   */
  basisUnknown?: boolean;
  /** The history run sending it: what a lost answer later confirms. */
  attempt?: EditorHistoryAttempt;
  /**
   * The author's recovery (Check and save, resume) of a reset that got no
   * answer and was read back as not landed: the write is sent again exactly
   * as first sent, at its own draft and source generations.
   */
  resend?: Readonly<{
    key: string;
    sent: Readonly<PendingContentEntry>;
    link: ContentResetLink | null;
  }>;
}>;

/**
 * What an unanswered reset completes once it is found to have landed: the
 * history run that sent it, or — for "Use code default" — the entry it
 * would have recorded. Either is given the draft generation the write was
 * found landed at: the basis of the entry's next step.
 */
type ContentResetLink =
  | Readonly<{ kind: "history"; attempt: EditorHistoryAttempt }>
  | Readonly<{ kind: "record"; record: (draftGeneration: unknown) => void }>;

/** The draft generation a write's answer reports, if it reports one. */
function answeredDraftGenerationOf(result: unknown): unknown {
  return (result as { data?: { draftGeneration?: unknown } } | null)?.data
    ?.draftGeneration;
}

/**
 * A history run's content write (an Undo or Redo putting values back),
 * sent through `commitSectionPending` as a write of its own: never merged
 * with the section's pending input, never debounced, never recorded.
 */
type ContentReplay = Readonly<{
  /** The replay's own staged input, apart from the section's pending one. */
  entry: PendingContentEntry;
  /** What a lost answer completes once it is found to have landed. */
  link: ContentResetLink | null;
  /**
   * The author's recovery of a replay read back as not landed: `entry` is
   * the frozen write as first sent, and is sent again exactly so, at its own
   * draft and source generations.
   */
  resend?: boolean;
  /**
   * A resent ordinary write's own history recorder (`recordAnswered` of the
   * write first sent), called once when the resend is answered.
   */
  record?: (answeredDraftGeneration: unknown) => void;
}>;

/**
 * Resolves true when the navigation must not happen. `navigation` is where the
 * router is and where it is going, when the caller knows.
 */
export type EditorNavigationGuard = (
  kind: EditorLeaveKind,
  navigation?: { current: EditorLocation; next: EditorLocation },
) => Promise<boolean>;

const previewDefaultWidths = {
  desktop: 1440,
  tablet: 768,
  mobile: 390,
} as const;

const previewDefaultHeights = {
  desktop: 900,
  tablet: 1024,
  mobile: 844,
} as const;

/** How long the preview may take to end an open inline edit when asked. */
const INLINE_EDIT_FINISH_TIMEOUT_MS = 2_000;
/** Settling time before re-measuring, so a burst of edits measures once. */
const PREVIEW_REMEASURE_DELAY_MS = 500;
/** A ready iframe must keep answering while its sandbox port is alive. */
const PREVIEW_HEARTBEAT_INTERVAL_MS = 5_000;
/**
 * How often a watched preview is renewed at the sandbox.
 *
 * The container sleeps after ten minutes without a sandbox call, and the open
 * preview page is not one. A minute leaves ample margin against that deadline
 * while keeping the cost to one small call per minute per open editor — and
 * since the same call is what reveals a sandbox that has died behind a page
 * still answering the heartbeat, it also bounds how long a dead preview can
 * pass for a live one.
 */
const PREVIEW_SANDBOX_RENEWAL_INTERVAL_MS = 60_000;
const PREVIEW_SANDBOX_GONE_MESSAGE =
  "Live Preview's sandbox is no longer running. Reconnecting…";
const PREVIEW_HEARTBEAT_TIMEOUT_MS = 15_000;
const PREVIEW_LIVENESS_FAILURE_MESSAGE =
  "Live Preview stopped responding after one automatic reconnect. Retry Preview to reconnect.";
/**
 * Why a frame that never announced itself was given up on, in the author's
 * terms. How long it may take, and what counts as still loading, is
 * `preview-frame-load-watchdog`'s to decide.
 */
const PREVIEW_FRAME_LOAD_FAILURE_MESSAGES: Record<
  PreviewFrameLoadExpiry,
  string
> = {
  unreachable:
    "Live Preview never answered after one automatic reconnect. Retry Preview to reconnect.",
  stalled:
    "Live Preview loading timed out: it stopped making progress after one automatic reconnect. Retry Preview to reconnect.",
  "too-slow":
    "Live Preview loading timed out: it was still loading after one automatic reconnect. Retry Preview to reconnect.",
};
const PREVIEW_INTERRUPTED_MESSAGE =
  "Live Preview was interrupted while loading, again after one automatic reconnect. Retry Preview to reconnect.";
const PREVIEW_ADDRESS_STALE_MESSAGE =
  "Live Preview's address stopped answering after one automatic reconnect. Retry Preview to reconnect.";
const PREVIEW_SOURCE_TIMEOUT_MS = 15_000;
const PREVIEW_SOURCE_FAILURE_MESSAGE =
  "Live Preview did not confirm the current Theme source after one automatic reconnect. Retry Preview.";
const PREVIEW_SERVER_TIMEOUT_MS = 180_000;
/**
 * How long a page delete waits for the editor to leave the deleted page
 * before the preview is told anyway.
 */
const ROUTE_CHANGE_LEAVE_WAIT_MS = 3_000;
/**
 * How long a kept frame has to announce the document it reloaded into after
 * a route change, before it is reconnected instead.
 */
const ROUTE_CHANGE_RELOAD_WAIT_MS = 15_000;
/**
 * How long after a page add settles the frame's structure report of that
 * page still belongs to the add. A later one is the author coming back to
 * the page, and is not logged against the add.
 */
const PAGE_STRUCTURE_TIMING_WAIT_MS = 60_000;
/** The origin of a URL, or null when it is not one this can read. */
function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Result of one build attempt.
 *
 * The build is reported back rather than only written to state: a caller that
 * builds in order to do something next — publishing — continues in the same
 * tick and would otherwise read the previous render's value.
 */
type BuildAttempt = {
  ok: boolean;
  build?: StorefrontThemeBuildDTO;
  sourceGeneration?: number;
};

type PublicationBuildDraft = NonNullable<
  import("@/lib/validations/storefront-theme-build").CreateStorefrontThemeBuildInput["publicationDraft"]
>;

const EMPTY_THEME_FILES: StorefrontThemeFileDTO[] = [];
const EMPTY_THEME_TREE: StorefrontThemeFileTreeNode[] = [];
/** A route with no Start `content()` structure: one of another framework. */
const NO_ROUTE_STRUCTURE: ReturnType<typeof deriveThemeRouteSections> = {
  sections: [],
  unboundSections: [],
  diagnostics: [],
  hasContentImport: false,
};

const DEFAULT_LEFT_PANEL_WIDTH = 260;
const MIN_LEFT_PANEL_WIDTH = 220;
const MAX_LEFT_PANEL_WIDTH = 460;

const DEFAULT_RIGHT_PANEL_WIDTH = 380;
const MIN_RIGHT_PANEL_WIDTH = 280;
const MAX_RIGHT_PANEL_WIDTH = 640;

const LEFT_PANEL_WIDTH_VARIABLE = "--editor-left-panel-width";
const RIGHT_PANEL_WIDTH_VARIABLE = "--editor-right-panel-width";

/**
 * Module constants, not inline literals: both panels are `memo`-wrapped, and a
 * fresh style object on every render would defeat that — which is exactly what
 * used to happen on each frame of a resize drag.
 */
const LEFT_PANEL_STYLE: React.CSSProperties = {
  width: `var(${LEFT_PANEL_WIDTH_VARIABLE})`,
};
const RIGHT_PANEL_STYLE: React.CSSProperties = {
  width: `var(${RIGHT_PANEL_WIDTH_VARIABLE})`,
};

const viewportOptions = [
  { value: "desktop", label: "Desktop", icon: Monitor },
  { value: "tablet", label: "Tablet", icon: Tablet },
  { value: "mobile", label: "Mobile", icon: Smartphone },
] as const;

/** Whether a press on the canvas landed on an interactive control within it. */
/** A text field of the editor's own chrome (not the preview's). */
function isEditorTextField(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement {
  return (
    (target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement) &&
    target.closest("[data-morph-editor]") !== null
  );
}

function isCanvasControl(target: EventTarget, canvas: Element): boolean {
  if (!(target instanceof Element) || target === canvas) return false;
  const control = target.closest(
    "button, a[href], input, select, textarea, [role='button']",
  );
  return control !== null && canvas.contains(control);
}

type HeldListConflicts = Readonly<
  Record<string, { templateId: string; sectionId: string; lists: string[] }>
>;
type ListDiscardControl = (
  templateId: string,
  sectionId: string,
  fieldPath: string,
) => string | null;
/** Whether a held section belongs to a document of the page shown. */
type HeldSectionOwnedHere = (
  entry: Readonly<{ templateId: string; sectionId: string }>,
) => boolean;

/**
 * The held list conflicts this page's "Discard mine…" is the way out for:
 * this page's own (its route document and its layout documents), with a list
 * that has no discard control of its own (the user's rule, Task 41 31-B).
 * Another page's are discarded from that page (Task 41 R3-1).
 */
function genericListConflictKeysOf(
  conflicts: HeldListConflicts,
  control: ListDiscardControl,
  ownedHere: HeldSectionOwnedHere,
): string[] {
  return Object.entries(conflicts)
    .filter(
      ([, entry]) =>
        ownedHere(entry) &&
        entry.lists.some(
          (path) => control(entry.templateId, entry.sectionId, path) === null,
        ),
    )
    .map(([key]) => key);
}

/** The held list conflicts of other pages, discarded from their own page. */
function otherPageListConflictKeysOf(
  conflicts: HeldListConflicts,
  ownedHere: HeldSectionOwnedHere,
): string[] {
  return Object.entries(conflicts)
    .filter(([, entry]) => !ownedHere(entry))
    .map(([key]) => key);
}

/** Which ways out the held list conflicts have, for the message naming them. */
function listExitsOf(
  conflicts: HeldListConflicts,
  control: ListDiscardControl,
  ownedHere: HeldSectionOwnedHere,
): { pathScoped: boolean; generic: boolean; otherPage: boolean } {
  const here = Object.values(conflicts).filter(ownedHere);
  const has = (scoped: boolean) =>
    here.some((entry) =>
      entry.lists.some(
        (path) =>
          (control(entry.templateId, entry.sectionId, path) !== null) ===
          scoped,
      ),
    );
  return {
    pathScoped: has(true),
    generic: has(false),
    otherPage: here.length < Object.keys(conflicts).length,
  };
}

export function VisualEditorShell({
  context,
  search,
  onSearchChange,
  navigatingRoutePath,
  navigationGuardRef,
  currentUser,
  themeRead = null,
  themeReadSentUnder,
  onRetryThemeRead,
}: EditorShellProps) {
  // The design surface owns the panel widths as CSS custom properties so a
  // resize drag can repaint without re-rendering this component. See
  // `usePanelResize` for why that matters here specifically.
  const designSurfaceRef = useRef<HTMLDivElement>(null);

  const leftPanelResize = usePanelResize({
    initialWidth: context.panelWidths?.left ?? DEFAULT_LEFT_PANEL_WIDTH,
    defaultWidth: DEFAULT_LEFT_PANEL_WIDTH,
    minWidth: MIN_LEFT_PANEL_WIDTH,
    maxWidth: MAX_LEFT_PANEL_WIDTH,
    edge: "left",
    cssVariable: LEFT_PANEL_WIDTH_VARIABLE,
    surfaceRef: designSurfaceRef,
    storageKey: "morph:editor-left-panel-width",
  });

  const rightPanelResize = usePanelResize({
    initialWidth: context.panelWidths?.right ?? DEFAULT_RIGHT_PANEL_WIDTH,
    defaultWidth: DEFAULT_RIGHT_PANEL_WIDTH,
    minWidth: MIN_RIGHT_PANEL_WIDTH,
    maxWidth: MAX_RIGHT_PANEL_WIDTH,
    edge: "right",
    cssVariable: RIGHT_PANEL_WIDTH_VARIABLE,
    surfaceRef: designSurfaceRef,
    storageKey: "morph:editor-right-panel-width",
  });

  const leftPanelWidth = leftPanelResize.width;
  const rightPanelWidth = rightPanelResize.width;

  const [previewRevision, setPreviewRevision] = useState(0);
  const [previewLifecycle, dispatchPreviewLifecycle] = useReducer(
    reduceLivePreviewLifecycle,
    initialLivePreviewLifecycleState,
  );
  const previewLifecycleRef = useRef(previewLifecycle);
  previewLifecycleRef.current = previewLifecycle;
  /**
   * A Theme that did not compile comes back in a new frame, loaded once
   * source that may fix it has been written into the preview. The page that
   * failed cannot do it: nothing of the Theme runs there to take an update,
   * and nothing reloads it when Vite has one. How often is the recovery
   * gate's to say — at most once per landed write — so a Theme that still
   * does not compile fails once more and waits for the next one. Replacing
   * the frame touches nothing but the frame: drafts live in the workspace
   * store and are sent to the new frame by its first sync.
   */
  const previewCompileRecoveryRef = useRef(createPreviewCompileRecovery());
  const reloadFrameAfterCompileFailure = useCallback((key: string | null) => {
    const lifecycle = previewLifecycleRef.current;
    if (!key || lifecycle.phase !== "theme-error" || lifecycle.key !== key) {
      return;
    }
    if (!previewCompileRecoveryRef.current.takeReload(key)) return;
    setPreviewRevision((revision) => revision + 1);
  }, []);
  // Asks the server whether the loading frame's address still answers.
  const previewStaleProbeRef = useRef<PreviewStaleProbe | null>(null);
  // Each phase change, with why, so a slow or failed load reads as a sequence
  // — waited for the frame, gave up, reconnected — rather than one spinner.
  // Lined up with `[preview-server]` and the server's `[preview-observe]`
  // lines by time and attempt id.
  useEffect(() => {
    console.info(
      `[preview-lifecycle] ${previewLifecycle.phase}` +
        ` recoveries=${previewLifecycle.automaticRecoveryAttempts}` +
        (previewLifecycle.message ? ` | ${previewLifecycle.message}` : ""),
    );
  }, [
    previewLifecycle.phase,
    previewLifecycle.automaticRecoveryAttempts,
    previewLifecycle.message,
  ]);
  const initialPreviewSyncRef = useRef<{
    key: string;
    readySequence: number;
    styleRevision: number;
  } | null>(null);
  const [previewContentSize, setPreviewContentSize] = useState<{
    key: string;
    height: number;
  } | null>(null);
  const [previewStructure, setPreviewStructure] = useState<{
    key: string;
    routePath: string;
    nodes: readonly PreviewEditableNode[];
  } | null>(null);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  /** For the page-list open, which reads the mode it was asked in. */
  const isSelectionModeRef = useRef(isSelectionMode);
  isSelectionModeRef.current = isSelectionMode;
  const [spacingOverlayMode, setSpacingOverlayMode] =
    useState<PreviewSpacingOverlayMode>("off");
  const [assistantPanelTab, setAssistantPanelTab] =
    useState<EditorAssistantPanelTab>(readStoredEditorAssistantPanelTab);
  const previousAssistantPanelTabRef =
    useRef<EditorAssistantPanelTab>(assistantPanelTab);
  const autoEnabledSelectionForStylesRef = useRef(false);
  /**
   * `paused` is its own state: the content was not sent because the editor's
   * writes are paused on who is signed in. It is still pending, like a failed
   * save, but resending it waits on writes being resumed.
   */
  const [draftSaveState, setDraftSaveState] = useState<
    "idle" | "saving" | "error" | "paused"
  >("idle");
  /**
   * Content writes the server refused because the document moved under them,
   * keyed like the pending map and naming the template each belongs to.
   *
   * Kept apart from `draftSaveState`, which only knows "the save failed". A
   * conflict means the author's edit is still valid but the document it was
   * written against has moved, and the answer is to rebase it onto the current
   * document rather than to send the same payload again — sending it again is
   * how one author's stale copy lands on top of another's work, which is the
   * whole reason the write is refused in the first place.
   */
  const [contentConflicts, setContentConflicts] = useState<
    Record<string, string>
  >({});
  const contentConflictsRef = useRef(contentConflicts);
  contentConflictsRef.current = contentConflicts;
  /**
   * Conflicted sections whose update was stopped because a list in them was
   * changed on both sides, by pending-content key. Kept so the toolbar can
   * say which lists, and so the author has a way out other than waiting.
   */
  const [listConflicts, setListConflicts] = useState<
    Record<string, { templateId: string; sectionId: string; lists: string[] }>
  >({});
  const listConflictsRef = useRef(listConflicts);
  listConflictsRef.current = listConflicts;
  /**
   * The label of a held list's own discard control ("Discard unsaved changes
   * to <label>" beside it in the Content panel), or null where the panel has
   * none for it: a list the section's component does not declare, a section
   * on another page, one the panel refuses (hidden), or one with no stored
   * copy (source mode). Null is where "Discard mine…" is the way out (the
   * user's rule, Task 41 31-B). Assigned below, once its inputs exist.
   */
  const listDiscardControlRef = useRef<
    (templateId: string, sectionId: string, fieldPath: string) => string | null
  >(() => null);
  const sectionLabelRef = useRef<(sectionId: string) => string>((id) => id);
  /** Whether a held section is this page's (`listOwnedHere`). */
  const listOwnedHereRef = useRef<HeldSectionOwnedHere>(() => true);
  const [discardDialogTarget, setDiscardDialogTarget] = useState<{
    key: string;
    templateId: string;
    sectionId: string;
    fieldPath: string;
  } | null>(null);
  // A discard waiting on the latest version: one at a time, and the button
  // that starts one is not offered meanwhile.
  const [discarding, setDiscarding] = useState(false);
  const discardingRef = useRef(false);
  // "Discard mine…"'s confirmation, for held lists with no discard of their own.
  const [sectionDiscardOpen, setSectionDiscardOpen] = useState(false);
  // Bumped by "Discard mine": the Inspector's own copy of a discarded section
  // is replaced by the latest one, so nothing typed before is sent again.
  const [contentResetEpoch, setContentResetEpoch] = useState(0);
  // Keyed by its document as well as its section: section ids are unique
  // only within a document (Task 41 R2-1).
  const [listReset, setListReset] = useState<
    (InspectorListReset & { templateId: string }) | null
  >(null);
  // Never restarts: an acknowledged reset clears `listReset`, and a counter
  // derived from it would hand the next discard an epoch the mounted
  // Inspector has already applied, so it would be skipped (Task 41 31-A).
  const listResetEpochRef = useRef(0);
  // The latest answered Undo / Redo content write, for the Content panel
  // (`InspectorHistoryAnswered`). Keyed by its document, as `listReset` is.
  const [historyAnswered, setHistoryAnswered] = useState<
    (InspectorHistoryAnswered & { templateId: string }) | null
  >(null);
  const historyAnsweredEpochRef = useRef(0);
  /**
   * Lists (by pending-content key) whose write had an unknown outcome and
   * was later confirmed landed: by a read-back, or by an answered resend
   * (the brief's rule, Task 41 R2-3). The author never saw that write
   * answered, so a later discard of the list says it does not undo it. An
   * ordinary answered write is not recorded, and supersedes a record of
   * the lists it changed.
   */
  const [savedListChanges, setSavedListChanges] = useState<
    Record<string, string[]>
  >({});
  const noteSavedListChange = useCallback(
    (
      key: string,
      entry: PendingContentEntry | undefined,
      basis?: Readonly<Record<string, unknown>>,
    ) => {
      const lists = entry ? changedListPaths(entry, basis) : [];
      if (lists.length === 0) return;
      setSavedListChanges((current) => {
        const known = current[key] ?? [];
        const added = lists.filter((path) => !known.includes(path));
        return added.length === 0
          ? current
          : { ...current, [key]: [...known, ...added] };
      });
    },
    [],
  );
  /** A newer confirmed write of these lists: the earlier record is superseded. */
  const supersedeSavedListChange = useCallback(
    (
      key: string,
      entry: PendingContentEntry | undefined,
      basis?: Readonly<Record<string, unknown>>,
    ) => {
      const lists = entry ? changedListPaths(entry, basis) : [];
      if (lists.length === 0) return;
      setSavedListChanges((current) => {
        const known = current[key];
        if (!known) return current;
        const kept = known.filter((path) => !lists.includes(path));
        if (kept.length === known.length) return current;
        const next = { ...current };
        if (kept.length > 0) next[key] = kept;
        else delete next[key];
        return next;
      });
    },
    [],
  );
  const [previewWidth, setPreviewWidth] = useState(
    () => search.canvasWidth ?? previewDefaultWidths[search.viewport],
  );
  const [isCommentMode, setIsCommentMode] = useState(false);
  const [commentFilter, setCommentFilter] = useState<"open" | "resolved">(
    "open",
  );
  const [activeCommentThreadId, setActiveCommentThreadId] = useState<
    string | null
  >(null);
  const [draftCommentPin, setDraftCommentPin] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [isWidthLocked, setIsWidthLocked] = useState(true);

  useEffect(() => {
    const previousTab = previousAssistantPanelTabRef.current;
    const transition = resolveStylesSelectionTransition({
      previousTab,
      nextTab: assistantPanelTab,
      selectionMode: isSelectionMode,
      commentMode: isCommentMode,
      autoEnabled: autoEnabledSelectionForStylesRef.current,
    });

    autoEnabledSelectionForStylesRef.current = transition.autoEnabled;
    if (transition.selectionMode !== isSelectionMode) {
      setIsSelectionMode(transition.selectionMode);
    }

    previousAssistantPanelTabRef.current = assistantPanelTab;
  }, [assistantPanelTab, isCommentMode, isSelectionMode]);

  const activeTemplate = resolveEditorTemplate(context, search);
  /**
   * The document this page's own sections are stored in.
   *
   * The active template when it is the one behind the route. For a static
   * route no type covers, its own document — a placeholder id until the first
   * write creates it. Null when neither applies: the editor loaded a borrowed
   * template, and writing this page's sections into it is exactly what the
   * server refuses.
   */
  const pageTemplateId = templateAppliesToAddress(activeTemplate, search)
    ? (activeTemplate?.id ?? null)
    : search.routePath && routeOwnsDocument(search.routePath)
      ? routeTemplatePlaceholderId(contentTargetRoutePath(search.routePath))
      : null;
  const queryClient = useQueryClient();
  const [pendingRoutePath, setPendingRoutePath] = useState<string | null>(null);
  const [pendingRouteSelection, setPendingRouteSelection] = useState<{
    routePath: string;
    sectionId: string;
  } | null>(null);
  const currentSearchRoutePathRef = useRef(search.routePath);
  currentSearchRoutePathRef.current = search.routePath;
  // Read by the preview message handler, which is not rebuilt for either.
  const pendingRoutePathRef = useRef(pendingRoutePath);
  pendingRoutePathRef.current = pendingRoutePath;
  const navigatingRoutePathRef = useRef(navigatingRoutePath);
  navigatingRoutePathRef.current = navigatingRoutePath;
  /**
   * The page the editor is switching to because the frame went there by
   * itself, while that switch is the one under way; null otherwise.
   */
  const frameFollowRef = useRef<string | null>(null);
  const frameFollowOriginRef = useRef<{
    previewKey: string;
    readyRound: number;
    routePath: string;
    epoch: number | null;
  } | null>(null);
  /** Sends the frame back to the page on screen; set beside the route sync. */
  const returnFrameToPageRef = useRef<() => void>(() => {});
  /**
   * W1 change 3: the page the frame moved to by itself while something was
   * unsaved. The editor stayed, and says so; only Go there, the author's
   * click, follows (and only then may the leave guard send anything).
   */
  const [frameFollowPrompt, setFrameFollowPrompt] = useState<{
    routePath: string;
    origin: typeof frameFollowOriginRef.current;
  } | null>(null);
  /**
   * The page the editor asked the router for because the frame went there:
   * the `frame-follow` cause the router guard reads. Null otherwise.
   */
  const frameFollowNavigationRef = useRef<string | null>(null);
  /** The follow the author confirmed with Go there; an author navigation. */
  const frameFollowConfirmedRef = useRef<string | null>(null);
  /** Stays on the page on screen and offers the frame's page instead. */
  const holdFrameFollow = useCallback((routePath: string) => {
    setFrameFollowPrompt({ routePath, origin: frameFollowOriginRef.current });
    frameFollowRef.current = null;
    frameFollowNavigationRef.current = null;
    setPendingRoutePath((pending) =>
      pending !== null && editorRoutePathsMatch(pending, routePath)
        ? null
        : pending,
    );
  }, []);
  /** Go there: the author follows the frame; the leave guard runs as usual. */
  const goToFrameFollowPage = useCallback(() => {
    const prompt = frameFollowPrompt;
    if (!prompt) return;
    setFrameFollowPrompt(null);
    frameFollowRef.current = prompt.routePath;
    frameFollowOriginRef.current = prompt.origin;
    frameFollowConfirmedRef.current = prompt.routePath;
    setPendingRoutePath(prompt.routePath);
  }, [frameFollowPrompt]);
  /** Stay: the frame is sent back to the page on screen. */
  const stayOffFrameFollowPage = useCallback(() => {
    setFrameFollowPrompt(null);
    returnFrameToPageRef.current();
  }, []);
  const handleRouteIntent = useCallback((routePath?: string) => {
    setPendingRoutePath(routePath ?? null);
  }, []);

  const handleThemeFilesMoved = useCallback(
    (moves: ReadonlyArray<{ from: string; to: string }>) => {
      const nextRoutePath = themeRoutePathAfterFileMovesFor(
        context.theme.framework,
        currentSearchRoutePathRef.current,
        moves,
      );
      if (nextRoutePath) setPendingRoutePath(nextRoutePath);
    },
    [context.theme.framework],
  );

  useEffect(() => {
    if (
      pendingRoutePath !== null &&
      editorRoutePathsMatch(pendingRoutePath, search.routePath)
    ) {
      setPendingRoutePath(null);
    }
  }, [pendingRoutePath, search.routePath]);
  useEffect(() => {
    const follow = frameFollowRef.current;
    if (
      follow !== null &&
      (pendingRoutePath !== follow ||
        editorRoutePathsMatch(follow, search.routePath))
    ) {
      frameFollowRef.current = null;
    }
    const origin = frameFollowOriginRef.current;
    if (
      origin !== null &&
      pendingRoutePath !== origin.routePath &&
      !editorRoutePathsMatch(origin.routePath, search.routePath)
    ) {
      frameFollowOriginRef.current = null;
    }
    const following = frameFollowNavigationRef.current;
    if (
      following !== null &&
      (pendingRoutePath === null ||
        !editorRoutePathsMatch(following, pendingRoutePath))
    ) {
      frameFollowNavigationRef.current = null;
    }
  }, [pendingRoutePath, search.routePath]);
  // The author is somewhere else now: the frame's earlier move is not news.
  useEffect(() => {
    setFrameFollowPrompt(null);
  }, [search.routePath, search.templateId]);

  const commentGroupsQuery = useQuery({
    ...storefrontCommentQueries.groups(
      context.storefront.id,
      context.theme.id,
      activeTemplate?.id ?? "",
    ),
    enabled: Boolean(activeTemplate?.id),
  });
  const commentGroups = (
    commentGroupsQuery.data?.success ? commentGroupsQuery.data.data : []
  ) as StorefrontCommentGroupDTO[];

  useEffect(() => {
    if (commentGroups.length === 0) {
      setActiveGroupId(null);
      return;
    }
    setActiveGroupId((prev) => {
      if (!prev) return commentGroups[0].id;
      if (commentGroups.some((g) => g.id === prev)) return prev;
      return commentGroups[0].id;
    });
  }, [commentGroups]);

  const createGroupMutation = useMutation({
    mutationFn: async () => {
      const res = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          createStorefrontCommentGroup({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              templateId: activeTemplate?.id ?? "",
              name: `Group ${commentGroups.length + 1}`,
              viewportWidth: previewWidth,
            },
          }),
      );
      if (!res.success) throw new Error(res.message);
      return res.data;
    },
    onSuccess: (newGroup) => {
      if (newGroup?.id) {
        setActiveGroupId(newGroup.id);
        if (newGroup.viewportWidth > 0) {
          applyPreviewWidth(newGroup.viewportWidth, true);
        }
      }
      setCommentFilter("open");
      queryClient.invalidateQueries({
        queryKey: storefrontCommentQueries.all(),
      });
      setActiveCommentThreadId(null);
      setDraftCommentPin(null);
      setIsWidthLocked(true);
      toast.success("Comment group created");
    },
    onError: (err) => {
      toast.error(
        err instanceof Error ? err.message : "Failed to create group",
      );
    },
  });

  const syncGroupWidthMutation = useMutation({
    mutationFn: async ({
      groupId,
      viewportWidth,
    }: {
      groupId: string;
      viewportWidth: number;
    }) => {
      const res = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          updateStorefrontCommentGroup({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              groupId,
              viewportWidth,
            },
          }),
      );
      if (!res.success) throw new Error(res.message);
      return res.data;
    },
    onSuccess: (updatedGroup) => {
      if (updatedGroup?.id) {
        queryClient.setQueryData(
          storefrontCommentQueries.groups(
            context.storefront.id,
            context.theme.id,
            activeTemplate?.id ?? "",
          ).queryKey,
          (old: ServerResult<StorefrontCommentGroupDTO[]> | undefined) => {
            if (!old || !old.success || !Array.isArray(old.data)) return old;
            return {
              ...old,
              data: old.data.map((g: StorefrontCommentGroupDTO) =>
                g.id === updatedGroup.id
                  ? { ...g, viewportWidth: updatedGroup.viewportWidth }
                  : g,
              ),
            };
          },
        );
      }
    },
  });

  const commentsQuery = useQuery({
    ...storefrontCommentQueries.list(
      context.storefront.id,
      context.theme.id,
      activeTemplate?.id ?? "",
      "all",
    ),
    enabled: Boolean(activeTemplate?.id),
  });
  const commentThreads = commentsQuery.data?.data ?? [];
  /**
   * The release a publish just made live, shown full-screen the way a visitor
   * gets it: its build, with its own content. Opened when a publish succeeds
   * and never before, so nothing that might still be refused is presented as
   * the store.
   */
  const [releasePreview, setReleasePreview] = useState<{
    releaseId: string;
    buildId: string;
    url: string;
    live: boolean;
    liveUrl: string | null;
  } | null>(null);
  /** Opens the preview of a release; quiet where none can be shown here. */
  const showReleasePreview = useCallback(
    async (releaseId: string) => {
      const opened = await openReleasePreview({
        data: {
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
          releaseId,
        },
      }).catch(() => null);
      // The publish has landed whatever happens here, and says so on its own;
      // an environment without an isolated preview just shows none.
      if (!opened?.success || !opened.data) return;
      setReleasePreview(opened.data);
    },
    [context.storefront.id, context.theme.id],
  );
  /** The note of the last publish, for "Rebuild and publish" to repeat. */
  const lastPublishNoteRef = useRef<string | undefined>(undefined);
  /**
   * The scope the author last confirmed, for "Rebuild and publish" to repeat:
   * a rebuild is the same publish, not a new decision about the layout.
   */
  const lastPublishScopeRef = useRef<PublishScopeExpectation | null>(null);
  /**
   * What the running publish's own draft preparation did to the layout, so
   * the confirmed scope is sent for the revision that preparation left.
   */
  const layoutPreparationRef = useRef<LayoutPreparation | null>(null);
  /** Set once `handlePublish` exists; see the rebuild-required refusal. */
  const rebuildAndPublishRef = useRef<() => Promise<void>>(async () => {});
  /**
   * A publish refused for hidden sections, with which document and section
   * each one is (M3 stage 1): listed with "Show again" until closed.
   */
  const [hiddenSectionsRefusal, setHiddenSectionsRefusal] = useState<{
    message: string;
    details: PublishHiddenSectionsDetails;
  } | null>(null);
  const publishMutation = useMutation({
    mutationFn: (variables: {
      templateId: string;
      sourceRevisionId?: string;
      themeBuildId?: string;
      note?: string;
      expectedDraftRevisionId: string;
      expectedDraftGeneration: number;
      expectedReleaseGeneration: number;
      expectedSharedLayoutRevisionId: string | null;
    }) => {
      if (!activeTemplate) throw new Error("No active template");
      return sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          publishStorefrontThemeTemplate({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              templateId: variables.templateId,
              sourceRevisionId: variables.sourceRevisionId,
              themeBuildId: variables.themeBuildId,
              note: variables.note,
              expectedDraftRevisionId: variables.expectedDraftRevisionId,
              expectedDraftGeneration: variables.expectedDraftGeneration,
              expectedReleaseGeneration: variables.expectedReleaseGeneration,
              expectedSharedLayoutRevisionId:
                variables.expectedSharedLayoutRevisionId,
            },
          }),
      );
    },
    onSuccess: async (result, variables) => {
      if (!result.success) {
        if (result.error === PUBLISH_HIDE_REBUILD_REQUIRED) {
          // The build predates Morph's hide guard (M3). Rebuilding is the
          // author's call, made here with its reason in front of them; a
          // publish never rebuilds onto other source for this by itself.
          toast.error(result.message, {
            id: "publish-hide-rebuild",
            duration: Infinity,
            action: {
              label: "Rebuild and publish",
              onClick: () => void rebuildAndPublishRef.current(),
            },
          });
        } else if (
          result.error === PUBLISH_HIDDEN_SECTION_UNSUPPORTED &&
          result.details?.kind === "publish-hidden-sections"
        ) {
          // Each section with its way back; nothing is shown or published
          // until the author chooses.
          setHiddenSectionsRefusal({
            message: result.message,
            details: result.details,
          });
        } else {
          toast.error(result.message);
        }
        await queryClient.invalidateQueries({
          queryKey: storefrontThemeQueries.detail(
            context.storefront.id,
            context.theme.id,
          ).queryKey,
        });
        return;
      }
      // The publish moved the sealed drafts' generations on; the next edit
      // must be sent at those, not at this session's last write's.
      observeGenerationsAfterPublish(templateDraftGenerationRef.current, {
        templateId: variables.templateId,
        draftGeneration: result.data?.draftGeneration,
        alsoSealed: layoutTemplate ? [layoutTemplate.id] : [],
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: storefrontThemeQueries.detail(
            context.storefront.id,
            context.theme.id,
          ).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.tree(
            context.storefront.id,
            context.theme.id,
          ).queryKey,
        }),
      ]);
      toast.success(result.message);
      // What went live, as a visitor gets it. Opened on the publish's own
      // success, and for the release it names, which a content-only publish
      // made from a build sealed with other content.
      const releaseId = result.data?.releaseId;
      if (releaseId) await showReleasePreview(releaseId);
    },
    onError: () => toast.error("Failed to publish theme"),
  });
  const pendingPropsTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  /**
   * Content held here, being sent, or refused, as the toolbar shows it. Three
   * booleans, so typing re-renders the shell only when one of them flips and
   * not on every keystroke.
   */
  const [contentWrites, setContentWrites] = useState({
    pending: false,
    sending: false,
    failed: false,
    held: false,
  });
  /** Content commits begun and not yet answered, queued ones included. */
  const contentSendingRef = useRef(0);
  /** The same commits, counted per content key (`templateId:sectionId`). */
  const contentSendingKeysRef = useRef(new Map<string, number>());
  /** Keys whose last write was answered with a failure (not a conflict). */
  const failedContentKeysRef = useRef(new Set<string>());
  const syncContentWritesRef = useRef(() => {});
  const pendingPropsMapRef = useRef<Map<string, PendingContentEntry>>(
    new ObservedPendingContent(() => syncContentWritesRef.current()),
  );
  syncContentWritesRef.current = () => {
    const pending = pendingPropsMapRef.current;
    const next = {
      pending: pending.size > 0,
      sending: contentSendingRef.current > 0,
      // Only while the failed edit is still held: one that landed since, or
      // was found stored by a check, is no longer a failure.
      failed: Array.from(failedContentKeysRef.current).some((key) =>
        pending.has(key),
      ),
      // Held for the preview's presentation (not sent): an explicit save
      // sends it once the page is acknowledged again.
      held: Array.from(pending.values()).some(
        (entry) => entry.presentationBlocked === true,
      ),
    };
    setContentWrites((current) =>
      current.pending === next.pending &&
      current.sending === next.sending &&
      current.failed === next.failed &&
      current.held === next.held
        ? current
        : next,
    );
  };
  /**
   * Asked by the router before leaving the editor or switching pages; see
   * `createEditorLeaveGuard`. Its ports are filled in further down, where
   * the save paths they reach are defined.
   */
  const [leavePrompt, setLeavePrompt] = useState<EditorLeavePrompt | null>(
    null,
  );
  const leavePortsRef = useRef<{
    hasPendingWrites: (kind: EditorLeaveKind) => boolean;
    hasOpenEdit: () => boolean;
    finishOpenEdit: (commit: boolean) => Promise<boolean>;
    flush: (kind: EditorLeaveKind) => Promise<EditorLeaveFlush>;
    discard: (kind: EditorLeaveKind) => void;
    onBlocked: (
      kind: EditorLeaveKind,
      why: "stayed" | "kept-editing" | "superseded",
    ) => void;
  }>({
    hasPendingWrites: () => false,
    hasOpenEdit: () => false,
    finishOpenEdit: async () => true,
    flush: async () => ({ saved: true }),
    discard: () => {},
    onBlocked: () => {},
  });
  const [leaveGuard] = useState(() =>
    createEditorLeaveGuard({
      hasPendingWrites: (kind) => leavePortsRef.current.hasPendingWrites(kind),
      hasOpenEdit: () => leavePortsRef.current.hasOpenEdit(),
      finishOpenEdit: (commit) => leavePortsRef.current.finishOpenEdit(commit),
      flush: (kind) => leavePortsRef.current.flush(kind),
      onPrompt: setLeavePrompt,
      discard: (kind) => leavePortsRef.current.discard(kind),
      onBlocked: (kind, why) => leavePortsRef.current.onBlocked(kind, why),
    }),
  );
  /**
   * The focused editor text field and the value it holds in the save paths:
   * what it had when it took focus, or what was last staged from it. Text
   * that differs is not stored yet (a field that commits on blur). Kept by
   * the listeners further down and by the content staging path.
   */
  const [focusedFieldTracker] = useState(() =>
    createFocusedFieldTracker<Element>(),
  );
  /**
   * The editor text field whose `input` event is being dispatched, while it
   * is: a content stage made then was made from that field's own input. A
   * stage from anywhere else (a canvas commit, another control, a list
   * action) says nothing about what the focused field holds.
   */
  const inputDispatchFieldRef = useRef<Element | null>(null);
  /**
   * Whether anything is not stored yet (W1 change 3): a write waiting or
   * held, text open for typing on the canvas, or Inspector text typed and
   * not committed. Reads state only; never blurs, commits or finishes.
   */
  const hasAnyUnsavedEdit = useCallback(() => {
    const ports = leavePortsRef.current;
    if (ports.hasOpenEdit() || ports.hasPendingWrites("switch-page")) {
      return true;
    }
    const focused = document.activeElement;
    return (
      isEditorTextField(focused) &&
      focusedFieldTracker.isDirty(focused, focused.value)
    );
  }, [focusedFieldTracker]);
  /**
   * Set only around handing on the commit an author-requested finish
   * produced (see `isRequestedInlineFinishCommit`), so that one commit does
   * not count as new input. Everything else does.
   */
  const requestedFinishCommitRef = useRef(false);
  /** Section props as they stood when the current debounce window opened. */
  const pendingPropsBaselineRef = useRef<Map<string, Record<string, unknown>>>(
    new Map(),
  );
  const selectionSourceBaselinesRef = useRef(
    new Map<string, SelectionSourceBaseline | null>(),
  );
  const previewSourceCandidateRef = useRef<{
    key: string;
    revision: number;
    generation: number;
  } | null>(null);
  const confirmedPreviewSourceRef = useRef<{
    key: string;
    generation: number;
  } | null>(null);
  const currentContentSourceGeneration = useCallback(() => {
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    const state = useThemeWorkspaceStore.getState();
    return Math.max(
      state.getAcceptedSourceGeneration(scope),
      state.getObservedSourceGeneration(scope),
    );
  }, [context.storefront.id, context.theme.id]);
  /** What a fresh selection's capture is decided on, read now. */
  const contentSelectionSourceInput = useCallback(() => {
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    const state = useThemeWorkspaceStore.getState();
    const confirmed = confirmedPreviewSourceRef.current;
    return {
      accepted: state.getAcceptedSourceGeneration(scope),
      observed: state.getObservedSourceGeneration(scope),
      confirmedPreview:
        confirmed?.key === previewKeyRef.current ? confirmed.generation : null,
      hasLocalSourceChanges:
        state.hasUnsavedEdits(scope) || state.hasActiveConflictsOrErrors(scope),
    };
  }, [context.storefront.id, context.theme.id]);
  const freshContentSelectionGeneration = useCallback(
    () => sourceGenerationForFreshSelection(contentSelectionSourceInput()),
    [contentSelectionSourceInput],
  );
  /**
   * The last selection action that captured a source baseline, as a branch
   * name only (`[morph:content-hold]`). Never an id or a target.
   */
  const lastSelectionBranchRef = useRef<ContentHoldSelectionBranch>("none");
  /**
   * The generations and source state a `[morph:content-hold]` line carries.
   * The confirmed preview's key holds the preview URL and session: only
   * whether it is the current one is read, never the key itself.
   */
  const contentHoldSourceFields = useCallback(() => {
    const input = contentSelectionSourceInput();
    const confirmed = confirmedPreviewSourceRef.current;
    return {
      selectionBranch: lastSelectionBranchRef.current,
      acceptedGeneration: input.accepted,
      observedGeneration: input.observed,
      confirmedPreviewGeneration: confirmed?.generation ?? null,
      previewConfirmedCurrent:
        confirmed !== null && confirmed.key === previewKeyRef.current,
      hasLocalSourceChanges: input.hasLocalSourceChanges,
    };
  }, [contentSelectionSourceInput]);
  const captureSourceForSelection = useCallback(
    (
      target: PreviewSelectionRestoreTarget,
      branch: ContentHoldSelectionBranch,
    ) => {
      lastSelectionBranchRef.current = branch;
      const generation = freshContentSelectionGeneration();
      const key = JSON.stringify(target);
      const baseline =
        generation === null
          ? null
          : captureSelectionSourceBaseline(key, generation);
      const fieldKey = fieldSelectionKey(
        target.sectionId,
        target.fieldPath ?? target.fieldKey ?? "",
        search.routePath ?? "/",
      );
      // A failed explicit field capture is a tombstone, not permission to
      // borrow an older section/parent baseline.
      selectionSourceBaselinesRef.current.set(fieldKey, baseline);
    },
    [freshContentSelectionGeneration, search.routePath],
  );
  const selectedFieldBaselineLookup = useCallback(
    (sectionId: string, path: string) =>
      lookupSelectionBaseline(
        selectionSourceBaselinesRef.current,
        sectionId,
        path,
        search.routePath ?? "/",
      ),
    [search.routePath],
  );
  const selectedFieldBaseline = useCallback(
    (sectionId: string, path: string) =>
      selectedFieldBaselineLookup(sectionId, path).baseline,
    [selectedFieldBaselineLookup],
  );
  /**
   * One `[morph:content-hold]` line for one field edit (or for the input as a
   * whole when no field is named). The section and path only look up which
   * capture the field has now; neither is written to the line.
   */
  const logContentHoldField = useCallback(
    (args: {
      event: ContentHoldEvent;
      outcome: ContentHoldOutcome;
      trigger?: ContentHoldCommitTrigger;
      sectionId?: string;
      lookupPath?: string;
      sourceFrom?: ContentHoldSourceFrom;
      field?: PendingFieldEdit;
      t1?: boolean;
      presentationReady: boolean;
      debounceArmed: boolean;
      heldFieldCount?: number;
      sentFieldCount?: number;
    }) => {
      const lookup =
        args.sectionId !== undefined && args.lookupPath !== undefined
          ? selectedFieldBaselineLookup(args.sectionId, args.lookupPath)
          : null;
      logContentHold({
        ...contentHoldSourceFields(),
        event: args.event,
        outcome: args.outcome,
        trigger: args.trigger,
        sourceFrom: args.sourceFrom,
        captureKeyPresent: lookup !== null && lookup.kind !== "none",
        captureLookup: lookup?.kind ?? "none",
        selectionBaselineGeneration: lookup?.baseline?.sourceGeneration ?? null,
        editSourceGeneration: args.field?.sourceGeneration ?? null,
        rejected: args.field?.rejected === true,
        t1: args.t1 ?? args.field?.rejected === true,
        presentationReady: args.presentationReady,
        debounceArmed: args.debounceArmed,
        heldFieldCount: args.heldFieldCount,
        sentFieldCount: args.sentFieldCount,
      });
    },
    [contentHoldSourceFields, selectedFieldBaselineLookup],
  );
  // Re-renders when the source moves or local edits start, so a control that
  // reads its target out of the current source is re-asked.
  const sourceFreshnessKey = useThemeWorkspaceStore((state) => {
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    return [
      state.getAcceptedSourceGeneration(scope),
      state.getObservedSourceGeneration(scope),
      state.hasUnsavedEdits(scope),
      state.hasActiveConflictsOrErrors(scope),
    ].join(":");
  });
  /**
   * Whether a selection was taken at the source the workspace holds now, with
   * nothing unsaved over it: the same condition a content write is held to,
   * asked before the Inspector reads a binding out of the current file.
   */
  const isSelectionSourceCurrent = useCallback(
    (
      selection: Readonly<{
        sectionId: string;
        fieldPath?: string | null;
        fieldKey?: string | null;
      }> | null,
    ): boolean => {
      void sourceFreshnessKey;
      if (!selection?.sectionId) return false;
      const path = selection.fieldPath ?? selection.fieldKey;
      if (!path) return false;
      const baseline = selectedFieldBaseline(selection.sectionId, path);
      if (!baseline) return false;
      const scope = {
        storefrontId: context.storefront.id,
        themeId: context.theme.id,
      };
      const state = useThemeWorkspaceStore.getState();
      if (
        state.hasUnsavedEdits(scope) ||
        state.hasActiveConflictsOrErrors(scope)
      ) {
        return false;
      }
      return baseline.sourceGeneration === currentContentSourceGeneration();
    },
    [
      context.storefront.id,
      context.theme.id,
      currentContentSourceGeneration,
      selectedFieldBaseline,
      sourceFreshnessKey,
    ],
  );
  useEffect(() => {
    selectionSourceBaselinesRef.current.clear();
    confirmedPreviewSourceRef.current = null;
    previewSourceCandidateRef.current = null;
  }, [context.storefront.id, context.theme.id]);
  const templateMutationQueueRef = useRef<Map<string, Promise<unknown>>>(
    new Map(),
  );
  const templateDraftGenerationRef = useRef<Map<string, number>>(new Map());
  const templateDraftRevisionIdRef = useRef<Map<string, string>>(new Map());
  /**
   * Per template, the document a content write is composed on, kept whole
   * with its draft generation (`content-write-snapshot.ts`): replaced only by
   * a newer read or by the document one of our own writes returned.
   */
  const contentSnapshotsRef = useRef<Map<string, ContentSnapshot>>(new Map());
  /** Per template, each own write's sent generation to the one it returned. */
  const ownDraftStepsRef = useRef<Map<string, Map<number, number>>>(new Map());
  const ownDraftSteps = useCallback((templateId: string) => {
    let steps = ownDraftStepsRef.current.get(templateId);
    if (!steps) {
      steps = new Map();
      ownDraftStepsRef.current.set(templateId, steps);
    }
    return steps;
  }, []);
  const acceptReadTemplates = useCallback(
    (
      templates: ReadonlyArray<{
        id: string;
        draftGeneration?: number;
        document?: { sections?: readonly SnapshotSection[] } | null;
      }>,
      firstReadOwnBases?: ReadonlyMap<string, number>,
    ) => {
      for (const template of templates) {
        const sections = template.document?.sections;
        if (!sections) continue;
        const next = acceptReadSnapshot(
          contentSnapshotsRef.current.get(template.id),
          { draftGeneration: template.draftGeneration, sections },
          ownDraftSteps(template.id),
          firstReadOwnBases?.get(template.id),
        );
        if (next) contentSnapshotsRef.current.set(template.id, next);
      }
    },
    [ownDraftSteps],
  );
  // Every read of the Theme the editor is given is a candidate snapshot.
  useEffect(() => {
    acceptReadTemplates(context.templates);
  }, [acceptReadTemplates, context.templates]);
  /**
   * Content writes sent and never answered, by pending key, with the entry
   * that was sent. While any is here no content is sent on its own; see
   * `settleUnconfirmedContent`.
   */
  const unconfirmedContentRef = useRef<Map<string, PendingContentEntry>>(
    new Map(),
  );
  /**
   * For an unconfirmed write that removes keys (it carries `resetProps`), or
   * one a history run sent (a content replay), what it completes once read
   * back as landed. Same key as its record. A record with a link here, or
   * with `resetProps`, is decided by `classifyUnconfirmedContent` and sent
   * again only as first sent (`resendUnconfirmedWrites`).
   */
  const unconfirmedResetLinksRef = useRef<Map<string, ContentResetLink>>(
    new Map(),
  );
  /**
   * For an unconfirmed ordinary write that records its own history entry
   * instead of the generic Content one (a canvas reorder, a Show / Hide),
   * that recorder, by the same key. A read-back finding the write landed,
   * or its resend answered, calls it once with the generation the write
   * produced: the same entry the answered write would have recorded.
   */
  const unconfirmedRecordersRef = useRef<
    Map<string, (answeredDraftGeneration: unknown) => void>
  >(new Map());
  /** The copy each unanswered write was composed on, by key (R3-4). */
  const unconfirmedBasesRef = useRef<UnconfirmedBases>(new Map());
  /**
   * How many times each section's history was retired
   * (`invalidateSectionHistory`). A recorder taken at send time records
   * nothing once its section's history was retired since: the entry would
   * land in a scope the author already discarded.
   */
  const sectionHistoryEpochRef = useRef(new Map<string, number>());
  /** One read-back pass at a time; overlapping Try again actions share it. */
  const settlingUnconfirmedContentRef = useRef<Promise<void> | null>(null);
  /** Prevents a second recovery action sending pending content during a resend. */
  const retryingFailedContentRef = useRef(false);
  /**
   * History entries whose unanswered write was read back as moved: refused
   * from then on in this session (`HISTORY_MOVED_MESSAGE`), never resent.
   */
  const movedHistoryEntriesRef = useRef<Set<number>>(new Set());
  /**
   * For each content history entry, the draft generation its next step is
   * checked against (`basisWithinOwnRange`), and which direction that step
   * is: the generation answered for the write the entry recorded (its
   * undo's basis), then the one answered for each step it ran since (an
   * undo's answer is its redo's basis, a redo's its next undo's), or found
   * landed by a read-back. Never the copy merely held now: an entry with no
   * basis for the direction pressed refuses (`historyStepBasis`).
   */
  const historyStepBasesRef = useRef<
    Map<
      number,
      Readonly<{ direction: "undo" | "redo"; draftGeneration: number }>
    >
  >(new Map());
  /**
   * Pending keys shown out of date because an unanswered reset or replay was
   * read back as moved, with no pending input of their own; "Load latest"
   * clears them.
   */
  const movedResetKeysRef = useRef<Set<string>>(new Set());
  /** Set beside the preview poster, below; read when a reset is confirmed. */
  const previewResetRef = useRef<
    (
      sectionId: string,
      restore: Record<string, unknown>,
      reset: string[],
    ) => void
  >(() => {});
  const [unconfirmedContentCount, setUnconfirmedContentCount] = useState(0);
  const syncUnconfirmedContentCount = useCallback(
    () => setUnconfirmedContentCount(unconfirmedContentRef.current.size),
    [],
  );
  /**
   * A section's visibility as the editor holds it (`previewSectionHidden`),
   * and the post that tells the preview so (`reconcilePreviewSection`). Set
   * below, beside the preview poster; read here by the places that remove a
   * pending or unanswered entry.
   */
  const previewVisibilityRef = useRef<{
    isHidden: (sectionId: string) => boolean;
    reconcile: (sectionId: string) => void;
  }>({ isHidden: () => false, reconcile: () => {} });
  /**
   * After a pending or unanswered entry left: the preview is told the
   * section's visibility as the editor now holds it, when the entry asked
   * for one or the visibility moved with it. Idempotent; it keeps nothing.
   */
  const reconcileAfterRemoval = useCallback(
    (
      sectionId: string,
      removed: PendingContentEntry | undefined,
      hiddenBefore?: boolean,
    ) => {
      const visibility = previewVisibilityRef.current;
      if (
        contentEntryVisibilityIntent(removed) === "none" &&
        (hiddenBefore === undefined ||
          visibility.isHidden(sectionId) === hiddenBefore)
      ) {
        return;
      }
      visibility.reconcile(sectionId);
    },
    [],
  );
  /**
   * M3 Hide: a hide that did not happen and that the editor stops holding —
   * refused by the server (`SECTION_HIDE_UNSUPPORTED`, which the same source
   * refuses again), or sent with no answer and read back as not hidden. It
   * is an answer, as a refused swap is: the hide leaves what the section
   * holds pending (anything typed with it stays, to be sent), the canvas and
   * the Sections panel show the section again, and nothing is recorded or
   * held for a retry. The caller has said why.
   */
  const rollBackUnhiddenSection = useCallback(
    (key: string, sectionId: string) => {
      const pending = pendingPropsMapRef.current.get(key);
      if (
        pending?.props.enabled === false &&
        dropPendingContentField(pendingPropsMapRef.current, key, "enabled")
      ) {
        pendingPropsBaselineRef.current.delete(key);
        failedContentKeysRef.current.delete(key);
      }
      if (
        unconfirmedContentRef.current.size === 0 &&
        !Array.from(failedContentKeysRef.current).some((failed) =>
          pendingPropsMapRef.current.has(failed),
        )
      ) {
        setDraftSaveState("idle");
      }
      syncContentWritesRef.current();
      previewVisibilityRef.current.reconcile(sectionId);
    },
    [],
  );

  /**
   * A content write was saved: carry it into a preview that reads content on
   * its server (`createPreviewContentSync`). Set below, beside the preview.
   */
  const previewContentSyncRef = useRef<PreviewContentSync | null>(null);
  /** Set below, beside the preview it reloads. */
  const droppedContentHandlerRef = useRef<
    (droppedProps: readonly string[]) => void
  >(() => {});
  const updatePropsMutation = useMutation({
    mutationFn: (variables: {
      sectionId: string;
      props: Record<string, unknown>;
      expectedDraftGeneration: number;
      expectedSourceGeneration: number;
      templateId?: string;
      routePath?: string;
      resetProps?: string[];
      /**
       * Astro only (M2 PR-F): a confirmed Design selection's v2 id and Core's
       * component digest (`astroWriteIdentity`), verified again by Core.
       * Absent on every Start write, which is sent as before.
       */
      identity?: string;
      componentDigest?: string;
      /**
       * A resend whose out-of-date refusal is read back before the author
       * is told anything (`settleRefused`): that refusal is not reported
       * here, so the author gets one message, after the read-back.
       */
      quietConflict?: boolean;
    }) => {
      if (!activeTemplate) throw new Error("No active template");
      const currentGeneration = currentContentSourceGeneration();
      if (
        !Number.isSafeInteger(variables.expectedSourceGeneration) ||
        variables.expectedSourceGeneration < 1 ||
        variables.expectedSourceGeneration !== currentGeneration
      )
        throw sourceSelectionFailure();
      return sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          updateStorefrontThemeSectionProps({
            data: sectionPropsWriteData(
              {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                activeTemplateId: activeTemplate.id,
              },
              variables,
            ),
          }),
      );
    },
    // Never retried on its own. A request with no answer may have landed:
    // the draft generation would stop a resend from overwriting anyone, but
    // cannot say whether the first one landed. The content stays pending, and
    // the server is asked before it is sent again (`settleUnconfirmedContent`).
    // A conflict comes back as a resolved failure and is rebased on a press;
    // a paused write waits for writes to resume.
    retry: false,
    onMutate: () => setDraftSaveState("saving"),
    onSuccess: async (result, variables) => {
      if (!result.success) {
        setDraftSaveState("error");
        if (
          variables.quietConflict &&
          result.error === TEMPLATE_DRAFT_CONFLICT
        ) {
          return;
        }
        // The acknowledgement boundary also reports this retained-field
        // refusal. One id updates that notice instead of showing it twice.
        if (result.error === "SELECTION_SOURCE_CONFLICT") {
          toast.error(result.message, { id: "selection-source-conflict" });
        } else {
          toast.error(result.message);
        }
        return;
      }
      setDraftSaveState("idle");
      // Saved, so the drafts the sync reads hold it (6.5).
      previewContentSyncRef.current?.requestSync();
      if (result.data.droppedProps.length > 0) {
        droppedContentHandlerRef.current(result.data.droppedProps);
      }
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ).queryKey,
      });
    },
    onError: (error) => {
      if ((error as { code?: string }).code === "SELECTION_SOURCE_CONFLICT") {
        setDraftSaveState("error");
        toast.error(RESELECT_CONTENT_MESSAGE, {
          id: "selection-source-conflict",
        });
        return;
      }
      // Explained once by the paused-writes notice, not per section.
      if (isEditorWritePaused(error)) {
        setDraftSaveState("paused");
        return;
      }
      if (isEditorWriteRefusedEarlier(error)) {
        setDraftSaveState("error");
        toast.error(error.message);
        return;
      }
      setDraftSaveState("error");
      toast.error("Failed to update section properties");
    },
  });

  /**
   * Drops any drag-time inline styles before reversing an edit.
   *
   * They exist to carry a value across the re-render an edit causes. When the
   * edit is being reversed they describe the state being undone, so the
   * re-render would put the old value straight back on screen.
   */
  const resetPreviewSelectionStyle = useCallback(() => {
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-reset-selection-style-preview",
    });
  }, []);

  const { actions: history, state: historyState } = useEditorHistory();

  /** Route documents created in this session, by the placeholder they replaced. */
  const routeTemplateIdsRef = useRef<Map<string, string>>(new Map());
  /**
   * Whether two template ids name the same document: the same id, a route
   * placeholder and the document created for it, or two ids of one route.
   */
  const sameTemplateOwner = useCallback(
    (left: string, right: string) => {
      const leftOwner = routeTemplateIdsRef.current.get(left) ?? left;
      const rightOwner = routeTemplateIdsRef.current.get(right) ?? right;
      if (leftOwner === rightOwner) return true;
      const routePathForId = (id: string) =>
        routePathFromTemplatePlaceholder(id) ??
        context.templates.find(
          (template) =>
            template.id === (routeTemplateIdsRef.current.get(id) ?? id),
        )?.routePath ??
        null;
      const leftRoutePath = routePathForId(left);
      return leftRoutePath !== null && leftRoutePath === routePathForId(right);
    },
    [context.templates],
  );
  /**
   * The one notion of "the same section" (Task 41): the same section id in
   * the same document, under any of the document's ids. Section ids are
   * unique only within a document, so the id alone never decides.
   */
  const sameSectionTarget = useCallback(
    (
      left: Readonly<{ templateId: string; sectionId: string }>,
      right: Readonly<{ templateId: string; sectionId: string }>,
    ) =>
      left.sectionId === right.sectionId &&
      sameTemplateOwner(left.templateId, right.templateId),
    [sameTemplateOwner],
  );
  /**
   * The route documents this editor's own ensure created (the server said
   * `createdByThisCall`), by real id. Input made while such a route had no
   * document has no basis; it may go onto the document only if it is one of
   * these, as made on generation 1. One found existing, or read back after a
   * lost race, is not, whatever its generation.
   */
  const routeDocumentsCreatedHereRef = useRef<Set<string>>(new Set());
  /**
   * The basis of an input the Inspector says began on a copy it could not
   * name. Only on a route document this editor's ensure created can that
   * be named: the input began before the document existed, so it was made on
   * the document as created (generation 1), and is checked from there. On
   * any other document: none, and the write is refused for want of one.
   */
  const unnamedCopyBasis = useCallback(
    (templateId: string): number | undefined =>
      routeDocumentsCreatedHereRef.current.has(
        routeTemplateIdsRef.current.get(templateId) ?? templateId,
      )
        ? ROUTE_DOCUMENT_CREATED_GENERATION
        : undefined,
    [],
  );
  /**
   * Sections with a history run (Undo / Redo) out now, by count. A first
   * Show / Hide of such a section is refused: it would retire the history
   * that run moves (`invalidateSectionHistory`).
   */
  const replayingSectionsRef = useRef<Map<string, number>>(new Map());
  const whileReplaying = useCallback(
    async <T,>(sectionId: string, run: () => Promise<T>): Promise<T> => {
      const counts = replayingSectionsRef.current;
      counts.set(sectionId, (counts.get(sectionId) ?? 0) + 1);
      try {
        return await run();
      } finally {
        const left = (counts.get(sectionId) ?? 1) - 1;
        if (left > 0) counts.set(sectionId, left);
        else counts.delete(sectionId);
      }
    },
    [],
  );
  /**
   * The page's document as the Inspector keys its inputs. A route with no
   * document of its own is written under its placeholder until its first
   * write creates one; the document the server answered that write's ensure
   * with is the same page's document, under its real id. Keyed by the
   * placeholder for both, the input the author is typing in is not rebuilt
   * when the page takes the document up: its text, focus, caret and an open
   * composition stay. Only that pair; any other document, route or Theme
   * keys as its own id, and its inputs are rebuilt as before.
   */
  const routeDocumentPlaceholder =
    search.routePath && routeOwnsDocument(search.routePath)
      ? routeTemplatePlaceholderId(contentTargetRoutePath(search.routePath))
      : null;
  const inspectorDocumentKey =
    routeDocumentPlaceholder &&
    pageTemplateId &&
    (pageTemplateId === routeDocumentPlaceholder ||
      routeTemplateIdsRef.current.get(routeDocumentPlaceholder) ===
        pageTemplateId)
      ? routeDocumentPlaceholder
      : undefined;
  /**
   * The document a section's edits go to on the page on screen, resolved
   * past a route document's placeholder id; set beside `templateIdForSection`.
   */
  const sectionDocumentRef = useRef<(sectionId: string) => string | null>(
    () => null,
  );
  /**
   * A section history entry, fenced to the document it edited.
   *
   * Section entries replay through the write path of the page on screen,
   * which finds the section's document by its id. Two pages can each have a
   * slot of the same id in their own documents, and history is kept across
   * a page switch, so an entry recorded on one page would otherwise be
   * written into the other page's document. Fenced, it runs only while the
   * section's document on screen is the one it was recorded for — the same
   * page, or a document both pages share, such as a layout's — and is
   * otherwise refused and kept for that page.
   */
  const fenceSectionHistory = useCallback(
    (
      sectionId: string,
      recordedTemplateId: string,
      entry: Readonly<{
        label: string;
        undo: (attempt: EditorHistoryAttempt) => unknown;
        redo: (attempt: EditorHistoryAttempt) => unknown;
      }>,
    ) => {
      const resolve = (templateId: string) =>
        routeTemplateIdsRef.current.get(templateId) ?? templateId;
      const fenced =
        (action: (attempt: EditorHistoryAttempt) => unknown) =>
        (attempt: EditorHistoryAttempt) => {
          // Its unanswered write was read back as moved: never run again.
          if (movedHistoryEntriesRef.current.has(attempt.entryId)) {
            throw new Error(HISTORY_MOVED_MESSAGE);
          }
          // A run already found landed while it could not move is completed
          // by the history itself ("deferred" confirm), before this is run.
          const now = sectionDocumentRef.current(sectionId);
          if (now === null || now !== resolve(recordedTemplateId)) {
            throw new Error(HISTORY_OTHER_PAGE_MESSAGE);
          }
          // Counted as out for its section until it settles, so a first
          // Show / Hide of the section does not retire it meanwhile.
          return whileReplaying(sectionId, async () => action(attempt));
        };
      return {
        label: entry.label,
        scope: sectionHistoryScope(sectionId),
        undo: fenced(entry.undo),
        redo: fenced(entry.redo),
      };
    },
    [whileReplaying],
  );

  /**
   * Every id one document's writes are queued and kept under: the real id
   * and each route placeholder this session created it from. Only ids the
   * server returned to this session's own create are joined.
   */
  const templateQueueAliases = useCallback((templateId: string): string[] => {
    const real = routeTemplateIdsRef.current.get(templateId) ?? templateId;
    const aliases = new Set([templateId, real]);
    for (const [placeholder, created] of routeTemplateIdsRef.current) {
      if (created === real) aliases.add(placeholder);
    }
    return Array.from(aliases);
  }, []);

  const enqueueTemplateMutation = useCallback(
    (
      requestedTemplateId: string,
      op: (
        generation: number,
        templateId: string,
        /**
         * For a write that sends another generation than `generation` (a
         * content write sends its snapshot's): which one it sent, so the
         * step it produced is recorded from the right place.
         */
        reportSent: (sent: number) => void,
      ) => Promise<ServerResult<unknown>>,
      /**
       * What the caller makes of the answer, run before the next write to
       * this document starts: a content write's snapshot and unanswered
       * bookkeeping are in place before anything is composed after it.
       */
      answer?: {
        onResult: (result: ServerResult<unknown>) => ServerResult<unknown>;
        onError: (error: unknown) => never;
      },
    ) => {
      // A placeholder stands for a route document not created yet. Once it
      // has been, the placeholder and the real id are one document, and so
      // one queue: a write asked for under either waits for everything
      // queued under any of them, and is queued under all of them.
      const knownId = routeTemplateIdsRef.current.get(requestedTemplateId);
      const queueKey = knownId ?? requestedTemplateId;
      const aliases = templateQueueAliases(requestedTemplateId);
      const predecessors = aliases.flatMap((alias) => {
        const tail = templateMutationQueueRef.current.get(alias);
        return tail ? [tail] : [];
      });
      // Settled, not resolved: one that failed is over, not a reason to stop
      // waiting for the others. Waiting is not permission to send either;
      // what is sent still meets its own checks when it runs.
      const nextPromise = Promise.allSettled(predecessors).then(
        async (): Promise<ServerResult<unknown>> => {
          let templateId = queueKey;
          const routePath = routePathFromTemplatePlaceholder(templateId);
          let createdRouteDocument = false;
          if (routePath !== null) {
            const ensured = await sendEditorWrite(
              {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
              },
              "theme",
              () =>
                ensureStorefrontThemeRouteTemplate({
                  data: {
                    storefrontId: context.storefront.id,
                    themeId: context.theme.id,
                    routePath,
                  },
                }),
            );
            if (!ensured.success) return ensured;
            templateId = ensured.data.id;
            routeTemplateIdsRef.current.set(queueKey, templateId);
            // Only this call's own insert is proof the editor created it.
            if (
              (ensured.data as { createdByThisCall?: unknown })
                .createdByThisCall === true
            ) {
              routeDocumentsCreatedHereRef.current.add(templateId);
            }
            if (!templateDraftGenerationRef.current.has(templateId)) {
              templateDraftGenerationRef.current.set(
                templateId,
                ensured.data.draftGeneration,
              );
            }
            createdRouteDocument = true;
          }
          // The editor context now has a document for this route; reading it
          // back is what moves the page's bindings onto the real id. Read
          // once this write is over (answered, refused, failed or lost), not
          // while it is out: the document as created holds none of it, and a
          // page taking it up then would show the section as if never edited.
          const readCreatedDocument = () => {
            if (!createdRouteDocument) return;
            void queryClient.invalidateQueries({
              queryKey: storefrontThemeQueries.detail(
                context.storefront.id,
                context.theme.id,
              ).queryKey,
            });
          };
          const expectedDraftGeneration = resolveTemplateDraftGeneration({
            templateId,
            observed: templateDraftGenerationRef.current,
            templates: context.templates,
          });
          let sentDraftGeneration = expectedDraftGeneration;
          // Every document write queued here — content, rename, promote —
          // meets the paused-writes check at the one place it is sent.
          let result: ServerResult<unknown>;
          try {
            result = await sendEditorWrite(
              {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
              },
              "theme",
              () =>
                op(expectedDraftGeneration, templateId, (sent) => {
                  sentDraftGeneration = sent;
                }),
            );
          } finally {
            readCreatedDocument();
          }
          if (
            result.success &&
            result.data !== null &&
            typeof result.data === "object"
          ) {
            const data = result.data as Record<string, unknown>;
            if (typeof data.draftGeneration === "number") {
              templateDraftGenerationRef.current.set(
                templateId,
                data.draftGeneration,
              );
              // This session's own step: a later read reaching it brings
              // nothing from anyone else.
              if (data.draftGeneration > sentDraftGeneration) {
                ownDraftSteps(templateId).set(
                  sentDraftGeneration,
                  data.draftGeneration,
                );
              }
            }
            if (typeof data.draftRevisionId === "string") {
              templateDraftRevisionIdRef.current.set(
                templateId,
                data.draftRevisionId,
              );
            }
          }
          return result;
        },
      );
      // The next write waits for this one's answer to have been taken in,
      // not only for its request to return.
      const tail = answer
        ? nextPromise.then(answer.onResult, answer.onError)
        : nextPromise;
      for (const alias of new Set([...aliases, queueKey])) {
        templateMutationQueueRef.current.set(alias, tail);
      }
      return tail;
    },
    [
      context.storefront.id,
      context.templates,
      context.theme.id,
      ownDraftSteps,
      queryClient,
      templateQueueAliases,
    ],
  );

  /**
   * "Show again" for one section a publish refused (M3 stage 1). Sent at the
   * draft version or generation read for that document, and never retried:
   * on a conflict the draft is reloaded and the author decides. Never
   * publishes.
   *
   * - A CMS Page: its draft version is read now, from the server.
   * - A template or the layout: through that document's write queue, at the
   *   generation the editor holds for it, as every other draft write.
   */
  const showSectionAgain = useCallback(
    async (problem: PublishHiddenSectionDetail): Promise<ShowAgainAnswer> => {
      const scope = {
        storefrontId: context.storefront.id,
        themeId: context.theme.id,
      };
      if (problem.itemType === "page") {
        const read = await getStorefrontPage({
          data: { id: problem.contentId },
        });
        if (!read.success) return read;
        return sendEditorWrite(scope, "theme", () =>
          showStorefrontSectionAgain({
            data: {
              kind: "page",
              pageId: problem.contentId,
              sectionId: problem.sectionId,
              expectedDraftVersion: read.data.version,
            },
          }),
        ) as Promise<ShowAgainAnswer>;
      }
      const answer = (await enqueueTemplateMutation(
        problem.contentId,
        (generation, templateId) =>
          showStorefrontSectionAgain({
            data: {
              kind: "template",
              ...scope,
              templateId,
              sectionId: problem.sectionId,
              expectedDraftGeneration: generation,
            },
          }),
      )) as ShowAgainAnswer;
      if (!answer.success && answer.error === TEMPLATE_DRAFT_CONFLICT) {
        // Reloaded: the generation the server holds now is what the
        // author's next Show again (or edit) is sent at.
        const fresh = await queryClient.fetchQuery({
          ...storefrontThemeQueries.detail(scope.storefrontId, scope.themeId),
          staleTime: 0,
        });
        if (fresh.success) {
          const template = fresh.data.templates.find(
            (each) => each.id === problem.contentId,
          );
          if (typeof template?.draftGeneration === "number") {
            templateDraftGenerationRef.current.set(
              problem.contentId,
              template.draftGeneration,
            );
          }
          acceptReadTemplates(fresh.data.templates);
        }
        return answer;
      }
      if (answer.success) {
        // The editor shows the section again from the draft as stored.
        await queryClient.invalidateQueries({
          queryKey: storefrontThemeQueries.detail(
            scope.storefrontId,
            scope.themeId,
          ).queryKey,
        });
      }
      return answer;
    },
    [
      acceptReadTemplates,
      context.storefront.id,
      context.theme.id,
      enqueueTemplateMutation,
      queryClient,
    ],
  );

  const contentChangeRef = useRef<
    | ((
        sectionId: string,
        props: Record<string, unknown>,
        options?: InspectorPropsChangeOptions,
      ) => void | Promise<void>)
    | null
  >(null);
  // Forward reader port; the Document owner/model is resolved below.
  const storedSectionPropsRef = useRef<
    (sectionId: string, templateId?: string) => Record<string, unknown>
  >(() => ({}));
  /**
   * The snapshot a content write to `templateId` is composed on, when sent.
   *
   * Another of our writes (a rename, or a promotion whose answer was not the
   * direct successor of this copy) can move the template's draft generation
   * without the document it produced reaching this snapshot. Composing
   * on the older copy at the newer generation is exactly the mismatch the
   * snapshot exists to prevent, so the document is read first; if it cannot
   * be read, nothing is sent and the input stays. A template with no
   * snapshot yet (a route document created by this write) composes as before.
   */
  const contentSnapshotForWrite = useCallback(
    async (templateId: string): Promise<ContentSnapshot | undefined> => {
      const snapshot = contentSnapshotsRef.current.get(templateId);
      if (!snapshot) return undefined;
      const observed = templateDraftGenerationRef.current.get(templateId);
      if (observed === undefined || observed <= snapshot.draftGeneration) {
        return snapshot;
      }
      const unreadable =
        "Could not read the latest version of this page before saving. Your changes are kept.";
      const fresh = await queryClient.fetchQuery({
        ...storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ),
        staleTime: 0,
      });
      if (!fresh.success) throw new Error(fresh.message ?? unreadable);
      acceptReadTemplates(fresh.data.templates);
      const now = contentSnapshotsRef.current.get(templateId);
      if (!now || now.draftGeneration < observed) throw new Error(unreadable);
      return now;
    },
    [acceptReadTemplates, context.storefront.id, context.theme.id, queryClient],
  );

  /**
   * The basis a history run's write is checked against: the draft generation
   * answered for the step it reverses or re-applies (`historyStepBasesRef`).
   * None for this direction: refused as out of date, never checked against
   * the copy held now.
   */
  const historyStepBasis = useCallback(
    (attempt: EditorHistoryAttempt): number => {
      const basis = historyStepBasesRef.current.get(attempt.entryId);
      if (!basis || basis.direction !== attempt.direction) {
        throw draftConflictFailure();
      }
      return basis.draftGeneration;
    },
    [],
  );
  /**
   * Records what entry `entryId`'s next step, in `next`, is checked against:
   * the draft generation an answer (or a read-back) gave its last write. An
   * answer that reports none leaves it with no basis, so that step refuses.
   */
  const setHistoryStepBasis = useCallback(
    (entryId: number, next: "undo" | "redo", draftGeneration: unknown) => {
      if (
        typeof draftGeneration === "number" &&
        Number.isSafeInteger(draftGeneration) &&
        draftGeneration > 0
      ) {
        historyStepBasesRef.current.set(entryId, {
          direction: next,
          draftGeneration,
        });
      } else {
        historyStepBasesRef.current.delete(entryId);
      }
    },
    [],
  );
  /** A history run's write was answered (or found landed) at `draftGeneration`. */
  const noteHistoryStepAnswered = useCallback(
    (attempt: EditorHistoryAttempt, draftGeneration: unknown) =>
      setHistoryStepBasis(
        attempt.entryId,
        attempt.direction === "undo" ? "redo" : "undo",
        draftGeneration,
      ),
    [setHistoryStepBasis],
  );

  /** Records an ordinary content write once its answer or read-back confirms it. */
  const recordSavedContentHistory = useCallback(
    (
      templateId: string,
      entry: Readonly<PendingContentEntry>,
      baseline: Record<string, unknown> | undefined,
      answeredDraftGeneration: number | undefined,
    ) => {
      if (!baseline) return;
      // A key the section did not store before this write is undone by
      // removing it again. Writing `undefined` would send nothing and lose
      // the undo silently; writing the drawn defaults would pin them.
      const { restore, reset } = contentUndoSteps(baseline, entry.props);
      const historySourceGeneration = entry.expectedSourceGeneration;
      const entryId = history.record(
        fenceSectionHistory(entry.sectionId, templateId, {
          label: "Content",
          undo: async (attempt) => {
            const basisDraftGeneration = historyStepBasis(attempt);
            if (reset.length > 0) {
              if (historySourceGeneration === undefined) {
                throw sourceSelectionFailure();
              }
              const undone = await resetContentFieldsRef.current?.(
                entry.sectionId,
                reset,
                {
                  recordHistory: false,
                  historyGeneration: historySourceGeneration,
                  restore,
                  basisDraftGeneration,
                  attempt,
                },
              );
              if (!undone?.success) {
                throw undone?.message
                  ? new Error(undone.message)
                  : sourceSelectionFailure();
              }
              return;
            }
            if (Object.keys(restore).length > 0) {
              return contentChangeRef.current?.(entry.sectionId, restore, {
                historySourceGeneration,
                historyAttempt: attempt,
              });
            }
            noteHistoryStepAnswered(attempt, basisDraftGeneration);
          },
          redo: (attempt) =>
            contentChangeRef.current?.(entry.sectionId, entry.props, {
              historySourceGeneration: entry.expectedSourceGeneration,
              historyAttempt: attempt,
            }),
        }),
      );
      setHistoryStepBasis(entryId, "undo", answeredDraftGeneration);
    },
    [history, historyStepBasis, noteHistoryStepAnswered, setHistoryStepBasis],
  );

  /**
   * An unanswered reset or replay was found to have landed (read back, or
   * sent again and answered) at `draftGeneration`: what it completes, once,
   * and the basis of the step after it. For a history run the history
   * decides: "moved" now, or "deferred" (busy, or another entry on top), in
   * which case the entry's next run in that direction is completed by the
   * history without running anything; "stale" moves nothing and records no
   * basis. None of these is ever taken to mean the write did not land.
   */
  const completeResetLink = useCallback(
    (link: ContentResetLink | null | undefined, draftGeneration: unknown) => {
      if (!link) return;
      if (link.kind === "record") {
        link.record(draftGeneration);
        return;
      }
      const confirmed = history.confirm(
        link.attempt.entryId,
        link.attempt.direction,
        link.attempt.attemptId,
      );
      if (confirmed !== "stale") {
        noteHistoryStepAnswered(link.attempt, draftGeneration);
      }
    },
    [history, noteHistoryStepAnswered],
  );
  /**
   * An unanswered reset or replay was read back as moved, or its resend was
   * refused as out of date: nothing is sent for it, ever. The section is
   * shown out of date, and the history entry that sent it refuses from now
   * on.
   */
  const markResetMoved = useCallback(
    (
      key: string,
      templateId: string,
      link: ContentResetLink | null | undefined,
      /** Why it is out of date, when it is not the Document that moved. */
      reason: string = UNANSWERED_DOCUMENT_MOVED,
    ) => {
      if (link?.kind === "history") {
        movedHistoryEntriesRef.current.add(link.attempt.entryId);
      }
      if (!pendingPropsMapRef.current.has(key)) {
        movedResetKeysRef.current.add(key);
      }
      // Current at once, not only from the next render: the same press must
      // not send this key's input (`retryFailedContent`).
      contentConflictsRef.current = {
        ...contentConflictsRef.current,
        [key]: templateId,
      };
      setContentConflicts((current) => ({ ...current, [key]: templateId }));
      toast.error(reason);
    },
    [],
  );
  /**
   * The same history entry run again, in the same direction, while its own
   * earlier run's write is held unanswered: this run is refused by the hold
   * and sends nothing, but it is now the entry's open run, so the held write
   * completes this one if it is found to have landed.
   */
  const relinkHeldRun = useCallback((attempt: EditorHistoryAttempt) => {
    for (const [heldKey, held] of unconfirmedResetLinksRef.current) {
      if (
        held.kind === "history" &&
        held.attempt.entryId === attempt.entryId &&
        held.attempt.direction === attempt.direction
      ) {
        unconfirmedResetLinksRef.current.set(heldKey, {
          kind: "history",
          attempt,
        });
      }
    }
  }, []);

  /**
   * A held replay, sent again by the author's recovery after its read-back
   * found it not landed: exactly as first sent, so the draft generation it
   * carries is the one it was sent at, and the server's draft check refuses
   * it if the Document moved meanwhile. At that generation the Document is
   * the one its rows and basis were checked against when first sent. Only
   * the source generation is checked again here, as every write's is.
   */
  const resentReplay = useCallback(
    (sent: PendingContentEntry): PendingContentEntry => {
      if (
        sent.expectedSourceGeneration === undefined ||
        sent.expectedSourceGeneration !== currentContentSourceGeneration()
      ) {
        throw sourceSelectionFailure();
      }
      if (sent.expectedDraftGeneration === undefined) {
        throw draftConflictFailure();
      }
      return sent;
    },
    [currentContentSourceGeneration],
  );

  const previewKeyRef = useRef<string | null>(null);
  const previewReadyRoundRef = useRef(0);
  const previewFrameRecordRef = useRef<{
    previewKey: string;
    readyRound: number;
    capabilities: ReadonlySet<PreviewCapability>;
    documentId: string | null;
    /** What this round's ready said served the page; null when it said nothing. */
    servedInstance: PreviewServedInstanceReport | null;
    /**
     * The content snapshot this round's document names as rendered from
     * (`morph-content`, option B); absent or null when it named none, which
     * is every Start frame.
     */
    servedContent?: PreviewServedContent | null;
  } | null>(null);
  /**
   * Astro basis ack (option B): what Core said about the latest snapshot it
   * wrote for this editor (`noteAstroContentBasis`). Narrowing only: compared
   * with the frame's stamp before a basis token is issued or its ack taken.
   */
  const astroContentBasisRef = useRef<AstroContentBasis | null>(null);
  /**
   * The (ticket, page instance) pairs Core was already asked about at a
   * ready (`astroBasisConfirmKey`): each is asked once, never on every ready.
   */
  const astroBasisConfirmAskedRef = useRef<Set<string>>(new Set());
  /**
   * The ready-time confirms Core has not answered yet, by
   * `astroBasisConfirmKey`: a later ready for the same key is not asked
   * again, and waits for this answer instead. Removed once settled.
   */
  const astroBasisConfirmInFlightRef = useRef<Map<string, Promise<void>>>(
    new Map(),
  );
  /** Issues and posts a basis token for a confirmed Astro selection. */
  const issueAstroBasisPresentationRef = useRef<
    (selection: ConfirmedAstroDesignSelection) => void
  >(() => {});
  /**
   * M2 PR 3: the confirmed selection each basis token was issued for, by its
   * operation id, in the frame round it was issued in. A write proven by a
   * token sends that selection's identity and Core's digest
   * (`astroWriteIdentityForProof`), never the frame's. Only this round's
   * entries are kept: a proof of an earlier round is never current.
   */
  const astroBasisIssuedRef = useRef(
    new Map<
      string,
      {
        selection: ConfirmedAstroDesignSelection;
        previewKey: string;
        readyRound: number;
      }
    >(),
  );
  /**
   * M2 PR 3: the Astro sections Core confirmed on each page, by route path.
   * Their values are this page's document's (`templateIdForSection`); a page
   * has no other section structure on Astro.
   */
  const astroSectionsOnPageRef = useRef(new Map<string, Set<string>>());
  /**
   * What a confirmed Astro selection makes of the section, at a Design click
   * and again at its re-derive (Codex review P2): the source generation of
   * the Core view that confirmed it is what the section's input is staged
   * and sent at, and the section is one of the page's own.
   */
  const rememberAstroSelectionRef = useRef(
    (
      selection: ConfirmedAstroDesignSelection,
      sourceGeneration: number | null,
      routePath: string,
    ) => {
      if (sourceGeneration !== null) {
        const baselineKey = fieldSelectionKey(selection.sectionId, "", routePath);
        selectionSourceBaselinesRef.current.set(
          baselineKey,
          captureSelectionSourceBaseline(baselineKey, sourceGeneration),
        );
      }
      const onPage =
        astroSectionsOnPageRef.current.get(routePath) ?? new Set<string>();
      onPage.add(selection.sectionId);
      astroSectionsOnPageRef.current.set(routePath, onPage);
    },
  );
  /** Where the confirmed selection's click was located; "Open in Code" (D2). */
  const astroCodeTargetRef = useRef<{
    identity: string;
    filePath: string;
    line?: number;
    column?: number;
  } | null>(null);
  /**
   * On Core's answer to a ready-time confirm: the selected section's basis
   * hint is evaluated again, by issuing its token once more.
   */
  const reissueAstroBasisAfterConfirmRef = useRef<() => void>(() => {});
  const noteAstroContentBasisEvent = useCallback(
    (event: AstroContentBasisEvent) => {
      astroContentBasisRef.current = noteAstroContentBasis(
        astroContentBasisRef.current,
        event,
      );
    },
    [],
  );
  /**
   * The Astro section selected on the canvas and what Design says about it
   * (Q2/Q3, `stepAstroDesignFocus`). Shown at the Inspector top and on the
   * section's row instead of a toast. Set only from the Astro click path, so
   * it stays null on TanStack Start. Display state only: nothing is written
   * from it, and Core verifies every write again.
   */
  const [astroDesignFocus, setAstroDesignFocus] =
    useState<AstroDesignFocus | null>(null);
  const astroDesignFocusRef = useRef<AstroDesignFocus | null>(null);
  const dispatchAstroDesignFocus = useCallback(
    (event: AstroDesignFocusEvent) => {
      const next = stepAstroDesignFocus(astroDesignFocusRef.current, event);
      if (next === astroDesignFocusRef.current) return;
      astroDesignFocusRef.current = next;
      setAstroDesignFocus(next);
    },
    [],
  );
  const astroDesignNotice = useMemo(
    () => astroDesignNoticeOf(astroDesignFocus),
    [astroDesignFocus],
  );
  // Another page: its sections are not this one's, and Core's view for it
  // would never match the kept identity (that is not a reason to reload).
  const astroDesignFocusRoutePath = search.routePath;
  useEffect(() => {
    dispatchAstroDesignFocus({ kind: "deselected" });
  }, [astroDesignFocusRoutePath, dispatchAstroDesignFocus]);
  /**
   * Q3: after a new document's ready, the kept selection is matched again in
   * Core's binding view read for that document; set where the view's query
   * is in scope.
   */
  const rederiveAstroDesignFocusRef = useRef<
    (
      previewKey: string,
      readyRound: number,
      basisConfirming: Promise<void> | null,
    ) => void
  >(() => {});
  const [sectionPresentationReady, setSectionPresentationReady] =
    useState(false);
  const sectionPresentationReadyRef = useRef(false);
  const initialPresentationReplayRef = useRef<(() => void) | null>(null);
  const previewPropsRevisionRef = useRef(new Map<string, number>());
  const presentationRevisionRef = useRef(0);
  const pendingSectionPresentationRef = useRef(
    new Map<
      string,
      Readonly<{
        token: SectionPresentationToken;
        sectionKey: string;
        previewKey: string;
        readyRound: number;
        previewDocumentId: string;
      }>
    >(),
  );
  const latestSectionPresentationRef = useRef(
    new Map<string, SectionPresentationToken>(),
  );
  const acknowledgedSectionPresentationRef = useRef(
    new Map<string, SectionPresentationToken>(),
  );
  const appliedSectionPresentationRef = useRef(
    new Map<string, SectionPresentationToken>(),
  );
  /**
   * `[preview-presentation]` lines: one operation id from the post to the
   * accepted or rejected answer (`createSectionPresentationTrace`). A frame
   * is named by a per-tab ordinal, never by its URL, which can carry an
   * access token.
   */
  const presentationTraceRef = useRef(createSectionPresentationTrace());
  /**
   * The wait for this frame round's presentation to be confirmed: armed by
   * each token posted and each answer taken while the page is unconfirmed,
   * and spent on one re-send per frame, document and round.
   */
  const presentationAckWatchRef = useRef<{
    previewKey: string;
    readyRound: number;
    documentId: string;
    resent: boolean;
    stalled: boolean;
    recoveredSaid: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  /** Assigned below, beside the page readiness they read. */
  const schedulePresentationAckWatchRef = useRef<() => void>(() => {});
  const settlePresentationAckWatchRef = useRef<() => void>(() => {});
  const resendUnconfirmedPresentationRef = useRef<
    (only: ReadonlySet<string>, isCurrent: () => boolean) => void
  >(() => {});
  /** What a post is part of, when it is the re-send. */
  const presentationPostViaRef = useRef<"resend" | null>(null);
  const clearPresentationAckWatch = () => {
    const watch = presentationAckWatchRef.current;
    if (watch?.timer) clearTimeout(watch.timer);
    presentationAckWatchRef.current = null;
  };
  /** `[preview-frame]` lines: ready taken, structure taken or set aside. */
  const frameTraceRef = useRef(createPreviewFrameTrace());
  const presentationTraceFramesRef = useRef(new Map<string, number>());
  const presentationTraceFrameCountRef = useRef(0);
  const presentationTraceFrame = (previewKey: string | null | undefined) => {
    if (!previewKey) return null;
    const frames = presentationTraceFramesRef.current;
    let ordinal = frames.get(previewKey);
    if (ordinal === undefined) {
      presentationTraceFrameCountRef.current += 1;
      ordinal = presentationTraceFrameCountRef.current;
      frames.set(previewKey, ordinal);
      while (frames.size > 16) {
        const oldest = frames.keys().next().value;
        if (oldest === undefined) break;
        frames.delete(oldest);
      }
    }
    return `f${ordinal}`;
  };
  /** The frame round on screen, as the trace names it. */
  const presentationTraceScope = (): SectionPresentationTraceScope => {
    const frame = previewFrameRecordRef.current;
    return frame
      ? {
          frame: presentationTraceFrame(frame.previewKey),
          readyRound: frame.readyRound,
          documentId: frame.documentId,
        }
      : {
          frame: presentationTraceFrame(previewKeyRef.current),
          readyRound: previewReadyRoundRef.current,
          documentId: null,
        };
  };
  /**
   * The bound sections whose latest presentation in this round is not yet
   * acknowledged. Assigned below, beside the page readiness it reads.
   */
  const unconfirmedSectionPresentationsRef = useRef<
    () => readonly string[]
  >(() => []);
  /** Assigned below, where the content write path is defined. */
  const releasePresentationHeldDraftsRef = useRef<() => void>(() => {});
  /**
   * Leaving a field commits it. A commit the write checks held back (the
   * frame elsewhere, say) is kept here under the draft's key: the section,
   * the document it was typed for, and the very field edits that were left
   * (`draftIsAsCommitted`). The next valid acknowledgement sends it once,
   * through the blur's own checks (`continueCommittedContentDraftsRef`).
   */
  const contentCommitIntentRef = useRef(
    new Map<
      string,
      Readonly<{
        sectionId: string;
        documentId: string;
        fields: NonNullable<PendingContentEntry["fields"]>;
      }>
    >(),
  );
  /** Assigned below, beside the held-draft release. */
  const continueCommittedContentDraftsRef = useRef<() => void>(() => {});
  /**
   * The frame on screen named no section-presentation-ack-v1 and the bounded
   * wait for one ran out: content edits stay paused, and
   * what is said is that this preview cannot confirm what it shows.
   */
  const [presentationUnconfirmable, setPresentationUnconfirmable] =
    useState(false);
  /** Bumped whenever a ready replaces the frame record. */
  const [frameRecordSequence, setFrameRecordSequence] = useState(0);
  /**
   * The frame, in this ready round, named a page other than the editor's:
   * what the paused notice says. Read only for that notice; the write path
   * decides from the frame's own reports, as before.
   */
  const [frameShowsOtherPage, setFrameShowsOtherPage] = useState(false);
  /**
   * The frame round whose presentation went unconfirmed through the one
   * re-send (`PREVIEW_PRESENTATION_ACK_RESEND_AFTER_MS`): said as the
   * cannot-confirm state while that round is on screen, cleared by the
   * round's own confirmation or by a new round.
   */
  const [presentationAckStalled, setPresentationAckStalled] = useState<
    Readonly<{ previewKey: string; readyRound: number; documentId: string }>
    | null
  >(null);
  const presentationAckStalledNow =
    presentationAckStalled !== null &&
    previewFrameRecordRef.current?.previewKey ===
      presentationAckStalled.previewKey &&
    previewFrameRecordRef.current.readyRound ===
      presentationAckStalled.readyRound &&
    previewFrameRecordRef.current.documentId ===
      presentationAckStalled.documentId;
  const presentationCannotConfirm =
    presentationUnconfirmable || presentationAckStalledNow;
  const presentationUnconfirmableRef = useRef(false);
  presentationUnconfirmableRef.current = presentationCannotConfirm;
  const presentationHoldMessage = () =>
    presentationUnconfirmableRef.current
      ? PREVIEW_PRESENTATION_UNCONFIRMABLE_MESSAGE
      : PREVIEW_PRESENTATION_SYNCING_MESSAGE;
  /** `isSectionPresentationPageReady`, asked now; assigned beside it. */
  const sectionPresentationPageReadyNowRef = useRef<() => boolean>(
    () => false,
  );
  /**
   * M2 PR 3, the presentation proof on an Astro basis frame: only the
   * section's acknowledged **basis** token, and only while the frame's stamp
   * and Core's record still name its snapshot and the editor holds no newer
   * copy of its document (`astroBasisProofCurrent`). An overlay token is
   * never one there. On any other frame (every Start frame) a basis token is
   * never a proof, and an overlay token is judged exactly as before.
   */
  const astroBasisProofHolds = useCallback(
    (
      frame: { capabilities: ReadonlySet<PreviewCapability>; servedContent?: PreviewServedContent | null },
      token: SectionPresentationToken,
    ): boolean => {
      if (
        !isAstroBasisFrame(frame.capabilities, previewContentRefreshRef.current)
      ) {
        return !token.basis;
      }
      // The page as well, asked now (`expectedSectionPresentations`, its
      // basis branch): another section's unanswered basis, or a copy of the
      // page's document newer than the page shows, holds this section too,
      // at input, at release and where the write leaves.
      if (!sectionPresentationPageReadyNowRef.current()) return false;
      const createdId = routeTemplateIdsRef.current.get(token.templateId);
      const documentId = createdId ?? token.templateId;
      const sectionKey = sectionPresentationKey(
        token.templateId,
        token.sectionId,
      );
      return astroBasisProofCurrent({
        token,
        servedContent: frame.servedContent ?? null,
        basis: astroContentBasisRef.current,
        acceptedDraftGeneration:
          contentSnapshotsRef.current.get(documentId)?.draftGeneration,
        routeDocumentCreatedElsewhere:
          createdId !== undefined &&
          !routeDocumentsCreatedHereRef.current.has(createdId),
        // Codex review P1: only while it is still the section's latest
        // token and the one whose `applied` was taken for it.
        latest: latestSectionPresentationRef.current.get(sectionKey),
        acknowledged: acknowledgedSectionPresentationRef.current.get(sectionKey),
      });
    },
    [],
  );
  const isSectionPresentationProofCurrent = useCallback(
    (
      proof: SectionPresentationProof | undefined,
      templateId?: string,
      sectionId?: string,
    ) => {
      if (!proof) return false;
      const frame = previewFrameRecordRef.current;
      const proofTemplateId = proof.token.templateId;
      const resolveTemplateId = (id: string) =>
        routeTemplateIdsRef.current.get(id) ?? id;
      const sameTemplate =
        templateId === undefined ||
        resolveTemplateId(proofTemplateId) === resolveTemplateId(templateId);
      return Boolean(
        frame &&
        frame.previewKey === previewKeyRef.current &&
        frame.readyRound === previewReadyRoundRef.current &&
        frame.documentId === proof.previewDocumentId &&
        frame.capabilities.has("section-presentation-ack-v1") &&
        proof.previewKey === frame.previewKey &&
        proof.readyRound === frame.readyRound &&
        proof.token.workspaceKey ===
          `${context.storefront.id}:${context.theme.id}` &&
        proof.token.routePath === (currentSearchRoutePathRef.current ?? "/") &&
        sameTemplate &&
        (sectionId === undefined || proof.token.sectionId === sectionId) &&
        astroBasisProofHolds(frame, proof.token),
      );
    },
    [astroBasisProofHolds, context.storefront.id, context.theme.id],
  );
  const captureCurrentSectionPresentationProof = useCallback(
    (
      templateId: string,
      sectionId: string,
    ): SectionPresentationProof | null => {
      if (!sectionPresentationReadyRef.current) return null;
      const frame = previewFrameRecordRef.current;
      if (
        !frame ||
        frame.previewKey !== previewKeyRef.current ||
        frame.readyRound !== previewReadyRoundRef.current ||
        frame.documentId === null ||
        !frame.capabilities.has("section-presentation-ack-v1")
      ) {
        return null;
      }
      const resolvedTemplateId =
        routeTemplateIdsRef.current.get(templateId) ?? templateId;
      const token =
        currentAcknowledgedSectionPresentation({
          templateId: resolvedTemplateId,
          sectionId,
          latest: latestSectionPresentationRef.current,
          acknowledged: acknowledgedSectionPresentationRef.current,
        }) ??
        (resolvedTemplateId !== templateId
          ? currentAcknowledgedSectionPresentation({
              templateId,
              sectionId,
              latest: latestSectionPresentationRef.current,
              acknowledged: acknowledgedSectionPresentationRef.current,
            })
          : null);
      return token && astroBasisProofHolds(frame, token)
        ? {
            token,
            previewKey: frame.previewKey,
            readyRound: frame.readyRound,
            previewDocumentId: frame.documentId,
          }
        : null;
    },
    [astroBasisProofHolds],
  );

  const commitSectionPending = useCallback(
    async (
      tid: string,
      key: string,
      recordHistory = true,
      /**
       * Sent because the author asked (try again, save, publish), after
       * `settleUnconfirmedContent`. Anything else is held while a content
       * write is unanswered.
       */
      confirmed = false,
      /**
       * A history run's own write (`ContentReplay`), sent instead of the
       * section's pending input and apart from it: recorded never, held as
       * unconfirmed with its link when unanswered, and on success it leaves
       * the pending input (typed while it was out) untouched.
       */
      replay?: ContentReplay,
      /**
       * The write's own history entry, recorded instead of the generic
       * Content one (with `recordHistory` false): called once with the
       * answered draft generation when the write is answered, or kept with
       * the unanswered write and called once when a read-back finds it
       * landed or its resend is answered (`unconfirmedRecordersRef`).
       */
      recordAnswered?: (answeredDraftGeneration: unknown) => void,
      /** What started this commit, for the `[morph:content-hold]` lines. */
      trigger: ContentHoldCommitTrigger = "other",
    ) => {
      /**
       * One `[morph:content-hold]` line per field of `entry`, for the
       * section's own pending input only (a history run or a resend writes
       * an entry of its own and is not logged here).
       */
      const logEntryFields = (
        event: ContentHoldEvent,
        outcome: ContentHoldOutcome,
        entry: PendingContentEntry | undefined,
        extra: {
          presentationReady: boolean;
          t1?: boolean;
          sentFieldCount?: number;
          only?: readonly string[];
        },
      ) => {
        if (replay || !entry?.fields) return;
        const paths = extra.only ?? Object.keys(entry.fields);
        for (const path of paths) {
          logContentHoldField({
            event,
            outcome,
            trigger,
            sectionId: entry.sectionId,
            lookupPath: path,
            field: entry.fields[path],
            t1: extra.t1,
            presentationReady: extra.presentationReady,
            debounceArmed: pendingPropsTimersRef.current.has(key),
            heldFieldCount: Object.keys(entry.fields).length,
            sentFieldCount: extra.sentFieldCount,
          });
        }
      };
      // A resend of an unanswered write is not gated on the
      // presentation: it is the frozen write the server may already hold,
      // sent as first sent at its original draft and source generations,
      // so CAS refuses it if the document moved. Its presentation was proven
      // when it was first sent; a frame reload since must not drop it.
      const presentationGated = !replay?.resend;
      const heldBeforePresentationCheck = presentationGated
        ? pendingPropsMapRef.current.get(key)
        : undefined;
      const heldSection = replay?.entry ?? heldBeforePresentationCheck;
      // The proof the input was made with, while it is still current. One
      // a reload or a new ready round ended is replaced, on an explicit save
      // only, by the presentation acknowledged now; a
      // write on its own timer never borrows a later proof.
      const heldProof = heldSection?.presentationProof;
      const presentationProof =
        heldProof &&
        isSectionPresentationProofCurrent(
          heldProof,
          tid,
          heldSection?.sectionId,
        )
          ? heldProof
          : confirmed && heldSection
            ? (captureCurrentSectionPresentationProof(
                tid,
                heldSection.sectionId,
              ) ?? undefined)
            : undefined;
      if (
        presentationGated &&
        !isSectionPresentationProofCurrent(
          presentationProof,
          tid,
          heldSection?.sectionId,
        )
      ) {
        if (heldBeforePresentationCheck && !replay) {
          pendingPropsMapRef.current.set(key, {
            ...heldBeforePresentationCheck,
            presentationProof: undefined,
            presentationBlocked: true,
            // It was shown once (it had a proof on this same document): every
            // later presentation of the section carries it, so the next
            // acknowledged round releases it (`releasePresentationHeldDrafts`).
            // Unbasised placeholder-keyed drafts and drafts adopted from a
            // placeholder stay held for explicit save.
            ...((routePathFromTemplatePlaceholder(tid) === null ||
              (heldBeforePresentationCheck.fields !== undefined &&
                Object.values(heldBeforePresentationCheck.fields).every(
                  (field) => field.basisDraftGeneration !== undefined,
                ))) &&
            ((heldBeforePresentationCheck.presentationProof &&
              (routeTemplateIdsRef.current.get(
                heldBeforePresentationCheck.presentationProof.token.templateId,
              ) ??
                heldBeforePresentationCheck.presentationProof.token
                  .templateId) ===
                (routeTemplateIdsRef.current.get(tid) ?? tid)) ||
              heldBeforePresentationCheck.presentationReleasable)
              ? { presentationReleasable: true }
              : {}),
          });
          syncContentWritesRef.current();
        }
        logEntryFields(
          "presentation-refused",
          "held",
          heldBeforePresentationCheck,
          { presentationReady: false },
        );
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
      }
      if (heldBeforePresentationCheck?.presentationBlocked) {
        if (!confirmed) {
          logEntryFields(
            "presentation-refused",
            "held",
            heldBeforePresentationCheck,
            { presentationReady: true },
          );
          throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
        }
      }
      if (
        heldBeforePresentationCheck &&
        (heldBeforePresentationCheck.presentationBlocked ||
          heldBeforePresentationCheck.presentationProof !== presentationProof)
      ) {
        // Released by this explicit save, under the proof it is sent with.
        pendingPropsMapRef.current.set(key, {
          ...heldBeforePresentationCheck,
          presentationBlocked: undefined,
          presentationReleasable: undefined,
          presentationProof,
        });
        syncContentWritesRef.current();
      }
      if (!confirmed && unconfirmedContentRef.current.size > 0) {
        setDraftSaveState("error");
        throw new Error(UNANSWERED_EARLIER_SAVE);
      }
      // What records this write's own entry: a resend's carried recorder, or
      // the caller's for a write first sent. A history run records nothing.
      const recorder = replay ? replay.record : recordAnswered;
      const holdRecorder = () => {
        if (recorder) unconfirmedRecordersRef.current.set(key, recorder);
        else unconfirmedRecordersRef.current.delete(key);
      };
      const clearConflict = () => {
        setContentConflicts((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        setListConflicts((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      };

      contentSendingRef.current += 1;
      contentSendingKeysRef.current.set(
        key,
        (contentSendingKeysRef.current.get(key) ?? 0) + 1,
      );
      syncContentWritesRef.current();
      // What was actually sent, once it was: a write that failed before
      // leaving is not one that may have landed.
      let sentEntry: PendingContentEntry | undefined;
      try {
        // The snapshot the write is composed on, taken when it is sent.
        let writeSnapshot: ContentSnapshot | undefined;
        let sentDraftGeneration = 0;
        // The draft generation the answer gave this write: what an undo of
        // it is checked against (`basisWithinOwnRange`).
        let answeredDraftGeneration: number | undefined;
        let sentTemplateId = tid;
        // Typed while the route had no document of its own: made on the
        // document as created, never on whatever it has become since.
        const madeBeforeDocument =
          routePathFromTemplatePlaceholder(tid) !== null;
        // Composed, with no copy held, on the document as its ensure answered
        // it (generation 1, checked above): an answer at 2 then shows the step
        // 1 -> 2 was this write's.
        let composedOnCreatedDocument = false;
        // The route-document exception: input made before the document
        // existed counts as made on generation 1 only on a document this
        // editor's own ensure created (`routeDocumentsCreatedHereRef`). Set
        // once the document's id is known, before the write is composed.
        let onDocumentCreatedHere = false;
        const result = await commitPendingContent({
          key,
          pending: pendingPropsMapRef.current,
          baselines: pendingPropsBaselineRef.current,
          own: replay?.entry,
          acknowledgeOwn: Boolean(replay?.resend && replay.link === null),
          failureCode: (result) => result.error,
          select: (entry) => {
            if (replay?.resend) return resentReplay(entry);
            let selected: PendingContentEntry;
            try {
              selected = selectCurrentContentFields(
                entry,
                currentContentSourceGeneration(),
                writeSnapshot
                  ? snapshotSectionProps(writeSnapshot, entry.sectionId)
                  : storedSectionPropsRef.current(entry.sectionId, tid),
                writeSnapshot,
                onDocumentCreatedHere
                  ? { missingBasis: ROUTE_DOCUMENT_CREATED_GENERATION }
                  : undefined,
              );
            } catch (error) {
              logEntryFields(
                "select-refused",
                (error as { code?: string }).code === SELECTION_SOURCE_CONFLICT
                  ? "all"
                  : "other-refusal",
                entry,
                { presentationReady: true, sentFieldCount: 0 },
              );
              throw error;
            }
            // Fields this write leaves out stay held, unsent: each is
            // logged, as the section's own refusal of it.
            if (entry.fields) {
              const sent = selected.fields ?? {};
              const left = Object.keys(entry.fields).filter(
                (path) => !(path in sent),
              );
              if (left.length > 0) {
                logEntryFields("select-refused", "partial", entry, {
                  presentationReady: true,
                  sentFieldCount: Object.keys(sent).length,
                  only: left,
                });
              }
            }
            return selected;
          },
          saveWhenSent: (prepare) =>
            enqueueTemplateMutation(
              tid,
              async (generation, templateId, reportSent) => {
                // Having waited behind another write is not leave to send: if
                // one of them went unanswered meanwhile, this one is held as
                // it would have been had it started after.
                if (!confirmed && unconfirmedContentRef.current.size > 0) {
                  throw Object.assign(new Error(UNANSWERED_EARLIER_SAVE), {
                    code: UNANSWERED_EARLIER_SAVE_CODE,
                  });
                }
                // Composed here, after anything queued ahead of it: the
                // stored copy, its draft generation and the rows checked are
                // the ones current now, all from one snapshot. A resend is
                // not composed again: it goes exactly as first sent.
                writeSnapshot = replay?.resend
                  ? undefined
                  : await contentSnapshotForWrite(templateId);
                // A history replay is checked against its step's own basis
                // (`basisWithinOwnRange`), which needs the copy it goes onto.
                // With none held it is not sent: never at whatever generation
                // the queue holds now.
                if (replay && !replay.resend && !writeSnapshot) {
                  throw draftConflictFailure();
                }
                onDocumentCreatedHere =
                  madeBeforeDocument &&
                  routeDocumentsCreatedHereRef.current.has(templateId);
                if (!replay?.resend && !writeSnapshot) {
                  // No copy of an existing document held: nothing names the
                  // version this input was made on. Refused before anything
                  // is sent, never sent at the generation the queue holds.
                  if (!onDocumentCreatedHere) throw missingBasisFailure();
                  // The only copy such input can go onto is the document as
                  // this editor created it. One already past that (written
                  // by someone since) has not been read here: refused as
                  // out of date, never sent over what it holds.
                  if (generation !== ROUTE_DOCUMENT_CREATED_GENERATION) {
                    throw draftConflictFailure();
                  }
                }
                composedOnCreatedDocument =
                  !replay?.resend && madeBeforeDocument && !writeSnapshot;
                const entry = prepare();
                // The presentation proven is the one the write's basis was
                // made on (the proof must match the write basis): one older than the basis is
                // refused, before anything is sent, as a missing basis is.
                if (
                  !replay &&
                  presentationGated &&
                  presentationProof &&
                  !presentationShowsWriteBasis(
                    presentationProof.token.documentBasis,
                    Object.values(entry.fields ?? {}).map(
                      (field) =>
                        field.basisDraftGeneration ??
                        (onDocumentCreatedHere
                          ? ROUTE_DOCUMENT_CREATED_GENERATION
                          : undefined),
                    ),
                    onDocumentCreatedHere
                      ? {
                          createdDocumentGeneration:
                            ROUTE_DOCUMENT_CREATED_GENERATION,
                        }
                      : undefined,
                  )
                ) {
                  toast.error(PREVIEW_PRESENTATION_BASIS_MESSAGE, {
                    id: "preview-presentation-basis",
                  });
                  throw draftConflictFailure();
                }
                // Codex review P1: an Astro basis proof is checked again
                // here, where the write leaves, after the queue it waited in
                // and the snapshot read above. A write answered meanwhile (a
                // newer accepted copy than the page shows), a newer token or
                // a dropped ack for the section, another frame, round or
                // document, or a Core record that moved: the proof no longer
                // shows the copy this write is composed on, and it is refused
                // as a proof older than the write's basis is, the draft kept.
                // A Start proof carries no basis and is not asked again.
                if (
                  !replay?.resend &&
                  presentationGated &&
                  presentationProof?.token.basis &&
                  !isSectionPresentationProofCurrent(
                    presentationProof,
                    templateId,
                    entry.sectionId,
                  )
                ) {
                  toast.error(PREVIEW_PRESENTATION_BASIS_MESSAGE, {
                    id: "preview-presentation-basis",
                  });
                  throw draftConflictFailure();
                }
                // M2 PR 3: a write proven by an Astro basis token is sent
                // with the identity that token named and Core's digest, as
                // Core confirmed them for the selection it was issued for
                // (`astroBasisIssuedRef`), never read from the frame. With
                // no such selection it is refused before anything is sent,
                // as a proof that does not show the write's basis is. A
                // Start proof carries no basis: its write is sent as before.
                let astroIdentity: Readonly<{
                  identity: string;
                  componentDigest: string;
                }> | null = null;
                if (!replay?.resend && presentationProof?.token.basis) {
                  astroIdentity = astroWriteIdentityForProof({
                    token: presentationProof.token,
                    issued: astroBasisIssuedRef.current.get(
                      presentationProof.token.operationId,
                    )?.selection,
                    sectionId: entry.sectionId,
                  });
                  if (!astroIdentity) {
                    toast.error(PREVIEW_PRESENTATION_BASIS_MESSAGE, {
                      id: "preview-presentation-basis",
                    });
                    throw draftConflictFailure();
                  }
                }
                // Re-review N1: the sent entry keeps the identity it was sent
                // with, so a resend of it (unanswered) goes exactly as first
                // sent, identity and digest included, and Core answers it
                // as any write: landed, or refused by its CAS.
                if (replay?.resend) astroIdentity = entry.astroIdentity ?? null;
                sentDraftGeneration =
                  entry.expectedDraftGeneration ?? generation;
                reportSent(sentDraftGeneration);
                sentTemplateId = templateId;
                sentEntry = astroIdentity
                  ? { ...entry, astroIdentity }
                  : entry;
                logEntryFields("send", "sent", entry, {
                  presentationReady: true,
                  sentFieldCount: Object.keys(entry.fields ?? {}).length,
                });
                return updatePropsMutation.mutateAsync({
                  templateId,
                  sectionId: entry.sectionId,
                  props: entry.props,
                  expectedDraftGeneration: sentDraftGeneration,
                  routePath: entry.routePath,
                  // A queued edit must keep the generation captured when typed.
                  // Missing bookkeeping fails validation, never borrows a later
                  // selection's generation when this queue eventually runs.
                  expectedSourceGeneration: entry.expectedSourceGeneration!,
                  ...(astroIdentity ?? {}),
                  ...(replay?.resend ? { quietConflict: true } : {}),
                });
              },
              {
                onResult: (result) => {
                  const answered = sentEntry as PendingContentEntry | undefined;
                  const hiddenBefore = answered
                    ? previewVisibilityRef.current.isHidden(answered.sectionId)
                    : undefined;
                  // Answered, either way: nothing is left to find out.
                  if (unconfirmedContentRef.current.delete(key)) {
                    syncUnconfirmedContentCount();
                  }
                  const data = (
                    result as {
                      success: boolean;
                      data?: {
                        draftGeneration?: unknown;
                        document?: { sections?: readonly SnapshotSection[] };
                      };
                    }
                  ).data;
                  let acceptedAnsweredSnapshot = false;
                  // The document our write produced, with its generation: the
                  // next write composes on it, not on a read from before it.
                  // Accepted here, before the write's pending input is
                  // acknowledged, so this editor's copy is never older than
                  // what it has just stopped holding as pending.
                  if (
                    result.success &&
                    typeof data?.draftGeneration === "number" &&
                    Number.isSafeInteger(data.draftGeneration)
                  ) {
                    answeredDraftGeneration = data.draftGeneration;
                  }
                  if (result.success && data) {
                    const next = acceptAnsweredWrite(
                      contentSnapshotsRef.current.get(sentTemplateId),
                      {
                        sentAt: sentDraftGeneration,
                        draftGeneration: data.draftGeneration,
                        sections: data.document?.sections,
                      },
                      composedOnCreatedDocument
                        ? { ownStepFrom: ROUTE_DOCUMENT_CREATED_GENERATION }
                        : undefined,
                    );
                    if (next) {
                      contentSnapshotsRef.current.set(sentTemplateId, next);
                      acceptedAnsweredSnapshot = true;
                    }
                  }
                  // A visibility this write carried is answered: the preview
                  // is told what the editor holds now, which a newer toggle
                  // still pending decides over this answer.
                  if (answered) {
                    reconcileAfterRemoval(
                      answered.sectionId,
                      answered,
                      hiddenBefore,
                    );
                  }
                  // The accepted snapshot changed this page's Document
                  // generation. Every section token on that page must name
                  // the copy now held by the editor before another input can
                  // use its presentation proof. The pending overlay remains
                  // in place until commitPendingContent acknowledges it.
                  if (result.success && acceptedAnsweredSnapshot) {
                    for (const sectionId of sectionModelRef.current.bindings.keys()) {
                      previewVisibilityRef.current.reconcile(sectionId);
                    }
                  }
                  return result;
                },
                onError: (error: unknown): never => {
                  // Sent, and no answer came back: it may have landed. A
                  // refusal answered for an earlier sign-in is an answer.
                  if (
                    sentEntry &&
                    !isEditorWritePaused(error) &&
                    !isEditorWriteRefusedEarlier(error) &&
                    (error as { code?: string }).code !==
                      "SELECTION_SOURCE_CONFLICT"
                  ) {
                    const frozen = sentContentWrite(
                      sentEntry,
                      sentDraftGeneration,
                      recordHistory,
                    );
                    // The copy it was composed on, kept with it (its frozen
                    // entry): what a later read-back compares its lists with
                    // (R3-4, R5). A resend keeps the first send's copy.
                    captureBasis(
                      unconfirmedBasesRef.current,
                      key,
                      frozen,
                      writeSnapshot
                        ? snapshotSectionProps(
                            writeSnapshot,
                            sentEntry.sectionId,
                          )
                        : storedSectionPropsRef.current(
                            sentEntry.sectionId,
                            sentTemplateId,
                          ),
                      replay?.resend ? replay.entry : undefined,
                    );
                    if (replay) {
                      // A history run's write: held as sent, frozen, with the
                      // run it completes, and decided by its own read-back.
                      unconfirmedContentRef.current.set(key, frozen);
                      if (replay.link) {
                        unconfirmedResetLinksRef.current.set(key, replay.link);
                      } else {
                        unconfirmedResetLinksRef.current.delete(key);
                      }
                    } else {
                      unconfirmedContentRef.current.set(key, frozen);
                    }
                    // Its own entry, if it records one, waits with it.
                    holdRecorder();
                    syncUnconfirmedContentCount();
                  } else if (replay?.resend && isEditorWritePaused(error)) {
                    // Paused before it left: still not landed, still the
                    // author's to send again once writes resume.
                    unconfirmedContentRef.current.set(key, replay.entry);
                    if (replay.link) {
                      unconfirmedResetLinksRef.current.set(key, replay.link);
                    } else {
                      unconfirmedResetLinksRef.current.delete(key);
                    }
                    holdRecorder();
                    syncUnconfirmedContentCount();
                  }
                  throw error;
                },
              },
            ),
          onSaved: recordHistory
            ? (entry, baseline) =>
                recordSavedContentHistory(
                  tid,
                  entry,
                  baseline,
                  answeredDraftGeneration,
                )
            : undefined,
        });
        if (replay) {
          // Answered: the preview is told what the Document now holds. The
          // section's pending input, its conflicts and failures are not this
          // write's, and stay as they are.
          if (result) {
            previewResetRef.current(
              replay.entry.sectionId,
              { ...replay.entry.props },
              [],
            );
          }
          if (replay.resend) {
            // The step a held replay was for happened now: completed once.
            completeResetLink(replay.link, answeredDraftGeneration);
            // A resent ordinary write records what its first answer would
            // have: its own entry, once.
            replay.record?.(answeredDraftGeneration);
            // Its outcome was unknown, and this answer confirms it landed,
            // compared with the copy it was first composed on (R3-4).
            if (result) {
              noteSavedListChange(
                key,
                replay.entry,
                endBasis(
                  unconfirmedBasesRef.current,
                  key,
                  replay.entry,
                  "landed",
                ) ?? pendingPropsBaselineRef.current.get(key),
              );
            }
          } else {
            if (replay.link?.kind === "history") {
              // Answered: the entry's next step goes onto the copy this made.
              noteHistoryStepAnswered(
                replay.link.attempt,
                answeredDraftGeneration,
              );
              // The Content panel's own copy of a list this step wrote is
              // now behind the accepted copy; it is told so (see
              // `InspectorHistoryAnswered`).
              if (result) {
                historyAnsweredEpochRef.current += 1;
                setHistoryAnswered({
                  templateId: tid,
                  sectionId: replay.entry.sectionId,
                  keys: [
                    ...Object.keys(replay.entry.props),
                    ...(replay.entry.resetProps ?? []),
                  ],
                  epoch: historyAnsweredEpochRef.current,
                });
              }
            }
            // A history step or a field reset of a list, answered, is newer
            // than any earlier record of it (R3-5).
            if (result) {
              supersedeSavedListChange(
                key,
                replay.entry,
                writeSnapshot
                  ? snapshotSectionProps(writeSnapshot, replay.entry.sectionId)
                  : undefined,
              );
            }
          }
          return result;
        }
        clearConflict();
        failedContentKeysRef.current.delete(key);
        if (result) {
          recordAnswered?.(answeredDraftGeneration);
          // An ordinary answered write is just saved (not recorded), and is
          // newer than any earlier record of the lists it changed.
          const answered = sentEntry as PendingContentEntry | undefined;
          supersedeSavedListChange(
            key,
            answered,
            writeSnapshot && answered
              ? snapshotSectionProps(writeSnapshot, answered.sectionId)
              : undefined,
          );
        }
        return result;
      } catch (error) {
        const code = (error as { code?: string }).code;
        // A refused resend says why below, as what it means for the write.
        if (code === SELECTION_SOURCE_CONFLICT && !replay?.resend) {
          // Refused by the server (T1) only once it was sent; a refusal in
          // preparing it was logged there (`select-refused`).
          const refusedEntry = sentEntry as PendingContentEntry | undefined;
          if (refusedEntry) {
            logEntryFields("server-refused", "first-send", refusedEntry, {
              presentationReady: true,
              t1: true,
              sentFieldCount: Object.keys(refusedEntry.fields ?? {}).length,
            });
          }
          setDraftSaveState("error");
          toast.error(RESELECT_CONTENT_MESSAGE, {
            id: "selection-source-conflict",
          });
          if (
            sentEntry &&
            heldSection &&
            (latestSectionPresentationRef.current.has(
              sectionPresentationKey(tid, heldSection.sectionId),
            ) ||
              latestSectionPresentationRef.current.has(
                sectionPresentationKey(
                  routeTemplateIdsRef.current.get(tid) ?? tid,
                  heldSection.sectionId,
                ),
              ))
          ) {
            previewVisibilityRef.current.reconcile(heldSection.sectionId);
          }
        }
        if (replay) {
          // A refused resend is decided by `resendUnconfirmedWrites`
          // (`settleRefused`): held again only while its outcome is
          // unknown (unanswered or paused, held in `onError` above).
          if (replay.resend && !unconfirmedContentRef.current.has(key)) {
            setDraftSaveState("error");
          }
          throw error;
        }
        // M3 Hide: a hide the source cannot carry out, refused before anything
        // was written. The same source refuses it again, so it is not kept
        // for "Try again": rolled back (`rollBackUnhiddenSection`), recorded
        // never (only an answered write calls `recordAnswered`). The mutation
        // has shown the server's reason.
        const refusedHide = sentEntry as PendingContentEntry | undefined;
        if (
          code === SECTION_HIDE_UNSUPPORTED &&
          refusedHide?.props.enabled === false
        ) {
          rollBackUnhiddenSection(key, refusedHide.sectionId);
          throw error;
        }
        // The payload is retained either way; what differs is what the author
        // can do about it, so a conflict is recorded rather than only reported.
        if ((error as { code?: string }).code === TEMPLATE_DRAFT_CONFLICT) {
          // Made with no version basis: nothing was sent. The author is told
          // why; "Load latest, keep mine" is how it goes on, never a resend
          // of its own with a newer basis.
          if (isMissingBasisFailure(error)) {
            toast.error(MISSING_BASIS_MESSAGE, { id: "content-missing-basis" });
          }
          setContentConflicts((current) => ({ ...current, [key]: tid }));
          if (
            sentEntry &&
            heldSection &&
            (latestSectionPresentationRef.current.has(
              sectionPresentationKey(tid, heldSection.sectionId),
            ) ||
              latestSectionPresentationRef.current.has(
                sectionPresentationKey(
                  routeTemplateIdsRef.current.get(tid) ?? tid,
                  heldSection.sectionId,
                ),
              ))
          ) {
            previewVisibilityRef.current.reconcile(heldSection.sectionId);
          }
        } else if (
          (error as { code?: string }).code === UNANSWERED_EARLIER_SAVE_CODE
        ) {
          // Held, as at the top: nothing was sent, nothing failed.
          setDraftSaveState("error");
        } else if (!isEditorWritePaused(error)) {
          // Kept per key, so another section's save landing later cannot
          // make this one read as saved.
          failedContentKeysRef.current.add(key);
        }
        throw error;
      } finally {
        contentSendingRef.current -= 1;
        const sendingForKey = (contentSendingKeysRef.current.get(key) ?? 1) - 1;
        if (sendingForKey > 0) {
          contentSendingKeysRef.current.set(key, sendingForKey);
        } else {
          contentSendingKeysRef.current.delete(key);
        }
        syncContentWritesRef.current();
      }
    },
    [
      enqueueTemplateMutation,
      logContentHoldField,
      updatePropsMutation,
      syncUnconfirmedContentCount,
      context.storefront.id,
      context.theme.id,
      currentContentSourceGeneration,
      contentSnapshotForWrite,
      reconcileAfterRemoval,
      completeResetLink,
      markResetMoved,
      resentReplay,
      noteHistoryStepAnswered,
      recordSavedContentHistory,
      captureCurrentSectionPresentationProof,
      isSectionPresentationProofCurrent,
      noteSavedListChange,
      supersedeSavedListChange,
      unnamedCopyBasis,
      rollBackUnhiddenSection,
    ],
  );

  /**
   * Asks the server whether the content writes that were never answered
   * landed, before anything is sent again.
   *
   * By draft generation first, then content (`classifyUnconfirmedContent`).
   * A landed write is acknowledged, a moved write becomes a recoverable
   * conflict, and a same-generation non-landing may be resent once at its
   * frozen basis. Read failure decides nothing and mutates no local state.
   *
   * Throws, deciding nothing, when the server cannot be asked.
   */

  const settleUnconfirmedContent = useCallback(
    (
      options: {
        /**
         * Keys whose resend was just refused as out of date: read back once
         * more, landed is confirmed, and anything else is moved (never sent
         * a third time).
         */
        refusedAt?: ReadonlySet<string>;
      } = {},
    ): Promise<void> => {
      if (settlingUnconfirmedContentRef.current) {
        const running = settlingUnconfirmedContentRef.current;
        // A pass with its own rule waits for the one in flight, then reads
        // again: never decided by a read taken before its refusal.
        return options.refusedAt
          ? running.then(
              () => settleUnconfirmedContent(options),
              () => settleUnconfirmedContent(options),
            )
          : running;
      }
      const refusedAt = options.refusedAt;
      const unconfirmed = Array.from(unconfirmedContentRef.current);
      if (unconfirmed.length === 0) return Promise.resolve();
      /**
       * Version first, then content (`classifyUnconfirmedContent`), with two
       * rules of the editor's own: on a route document this editor created,
       * still at the generation the write was sent at, a section not there yet
       * is the write not landed (it would have added it); and a resend
       * refused as out of date is never "not landed".
       */
      const classify = (
        key: string,
        sent: PendingContentEntry,
        template:
          | {
              id: string;
              draftGeneration?: number;
              document: { sections: readonly { id: string }[] };
            }
          | undefined,
        section: { props?: unknown; enabled?: boolean } | undefined,
      ) => {
        let outcome = classifyUnconfirmedContent(sent, {
          ok: true,
          template: template
            ? { draftGeneration: template.draftGeneration, section }
            : undefined,
        });
        if (
          outcome === "moved" &&
          template &&
          !section &&
          !Object.prototype.hasOwnProperty.call(sent, "resetProps") &&
          typeof sent.expectedDraftGeneration === "number" &&
          template.draftGeneration === sent.expectedDraftGeneration &&
          routeDocumentsCreatedHereRef.current.has(template.id)
        ) {
          outcome = "not-landed";
        }
        if (outcome === "not-landed" && refusedAt?.has(key)) outcome = "moved";
        return outcome;
      };
      const movedReason = (key: string) =>
        refusedAt?.has(key) ? UNANSWERED_RESEND_REFUSED : undefined;
      const settling = (async () => {
        // After a refusal, a read of the shared query already in flight
        // may have left before it, and would be the one answered here. This
        // read is asked for now, apart from that query, which is left to
        // answer its own awaiters (cancelling it would hand them the cache's
        // older answer, or CancelledError). Its answer is not written to
        // the cache; the snapshots take it below (`acceptReadTemplates`).
        const fresh = refusedAt
          ? await getStorefrontThemeEditor({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
              },
            })
          : await queryClient.fetchQuery({
              ...storefrontThemeQueries.detail(
                context.storefront.id,
                context.theme.id,
              ),
              staleTime: 0,
            });
        if (!fresh.success) {
          throw new Error(
            fresh.message ?? "Could not check whether your changes were saved.",
          );
        }
        const hiddenBefore = new Map(
          unconfirmed.map(([key, sent]) => [
            key,
            previewVisibilityRef.current.isHidden(sent.sectionId),
          ]),
        );
        const firstReadOwnBases = new Map<string, number>();
        const resolved: Array<[string, PendingContentEntry]> = [];
        // An unanswered write found to have landed is our own step, but only
        // when the document is exactly one generation past the one it was sent
        // at: anything more means someone else wrote too, and is theirs.
        for (const [key, sent] of unconfirmed) {
          if (unconfirmedContentRef.current.get(key) !== sent) continue;
          const templateId = templateIdOfPendingContentKey(key, sent.sectionId);
          if (!templateId || sent.expectedDraftGeneration === undefined)
            continue;
          const realId =
            routeTemplateIdsRef.current.get(templateId) ?? templateId;
          const template = fresh.data.templates.find(
            (entry) => entry.id === realId,
          );
          const section = template?.document.sections.find(
            (entry) => entry.id === sent.sectionId,
          );
          if (
            template &&
            template.draftGeneration === sent.expectedDraftGeneration + 1 &&
            sectionContentLanded(sent, section)
          ) {
            ownDraftSteps(realId).set(
              sent.expectedDraftGeneration,
              template.draftGeneration,
            );
            if (!contentSnapshotsRef.current.has(realId)) {
              const prior = firstReadOwnBases.get(realId);
              firstReadOwnBases.set(
                realId,
                prior === undefined
                  ? sent.expectedDraftGeneration
                  : Math.min(prior, sent.expectedDraftGeneration),
              );
            }
          }
        }
        const priorDraftGenerations = new Map(
          fresh.data.templates.map((template) => [
            template.id,
            contentSnapshotsRef.current.get(template.id)?.draftGeneration,
          ]),
        );
        acceptReadTemplates(fresh.data.templates, firstReadOwnBases);
        const readAdvancedDocument = fresh.data.templates.some((template) => {
          const before = priorDraftGenerations.get(template.id);
          const after = contentSnapshotsRef.current.get(
            template.id,
          )?.draftGeneration;
          return after !== undefined && after !== before;
        });
        for (const [key, sent] of unconfirmed) {
          // Another recovery may have settled or replaced this exact write while
          // this read was in flight. Only its current owner may move history.
          if (unconfirmedContentRef.current.get(key) !== sent) continue;
          const templateId = templateIdOfPendingContentKey(key, sent.sectionId);
          if (!templateId) continue;
          // A route document may have been created by the write itself.
          const routePath = routePathFromTemplatePlaceholder(templateId);
          const realId =
            routeTemplateIdsRef.current.get(templateId) ?? templateId;
          const template =
            fresh.data.templates.find((entry) => entry.id === realId) ??
            (routePath !== null
              ? fresh.data.templates.find(
                  (entry) => entry.routePath === routePath,
                )
              : undefined);
          const section = template?.document.sections.find(
            (entry) => entry.id === sent.sectionId,
          );
          // A write that removes keys, or a history run's replay: decided version
          // first, then content, by its own rule, and never merged with pending
          // input of the section.
          if (
            Object.prototype.hasOwnProperty.call(sent, "resetProps") ||
            unconfirmedResetLinksRef.current.has(key)
          ) {
            const outcome = classify(key, sent, template, section);
            // Kept, retryable: sent again only by the author's recovery, as
            // first sent (`resendUnconfirmedWrites`).
            if (outcome === "not-landed") continue;
            const link = unconfirmedResetLinksRef.current.get(key);
            unconfirmedContentRef.current.delete(key);
            unconfirmedResetLinksRef.current.delete(key);
            unconfirmedRecordersRef.current.delete(key);
            resolved.push([key, sent]);
            if (outcome === "landed") {
              // Unknown, now found landed: a reset or history step of a list
              // is recorded as an ordinary write is (R2-3). Its basis is the
              // copy captured when it was first sent (a field reset: the copy
              // it was pressed on; a history run's write: the copy it was
              // composed on), kept across resends (R3-4, R4-1); the editor's
              // copy now only if none was captured.
              noteSavedListChange(
                key,
                sent,
                endBasis(unconfirmedBasesRef.current, key, sent, "landed") ??
                  storedSectionPropsRef.current(sent.sectionId, templateId),
              );
              previewResetRef.current(sent.sectionId, { ...sent.props }, [
                ...(sent.resetProps ?? []),
              ]);
              // Landed exactly one generation on (`classifyUnconfirmedContent`):
              // that copy is the next step's basis.
              completeResetLink(link, template?.draftGeneration);
            } else {
              // Ended (moved): its basis goes with it (R4-1).
              endBasis(unconfirmedBasesRef.current, key, sent, "moved");
              markResetMoved(key, templateId, link, movedReason(key));
            }
            continue;
          }
          const outcome = classify(key, sent, template, section);
          // The transport error does not cancel the original server request. A
          // same-generation read proves it did not land, so one explicit resend
          // at this frozen basis is safe. A moved basis can no longer accept the
          // original request and becomes a recoverable conflict.
          if (outcome === "not-landed") continue;
          if (outcome === "moved") {
            const link = unconfirmedResetLinksRef.current.get(key) ?? null;
            unconfirmedContentRef.current.delete(key);
            unconfirmedResetLinksRef.current.delete(key);
            unconfirmedRecordersRef.current.delete(key);
            // Ended (moved): its basis goes with it (R4-1).
            endBasis(unconfirmedBasesRef.current, key, sent, "moved");
            resolved.push([key, sent]);
            markResetMoved(key, templateId, link, movedReason(key));
            continue;
          }
          if (outcome !== "landed") continue;
          // Its own history entry, taken once: no other recovery records it.
          const recorder = unconfirmedRecordersRef.current.get(key);
          unconfirmedContentRef.current.delete(key);
          unconfirmedResetLinksRef.current.delete(key);
          unconfirmedRecordersRef.current.delete(key);
          resolved.push([key, sent]);
          const baseline = pendingPropsBaselineRef.current.get(key);
          // Unknown, now found landed: the one place a read-back confirms an
          // ordinary write (the refusedAt read-back included).
          noteSavedListChange(
            key,
            sent,
            endBasis(unconfirmedBasesRef.current, key, sent, "landed") ??
              baseline,
          );
          if (acknowledgeContentFields(pendingPropsMapRef.current, key, sent)) {
            if (!pendingPropsMapRef.current.has(key))
              pendingPropsBaselineRef.current.delete(key);
            else
              pendingPropsBaselineRef.current.set(key, {
                ...pendingPropsBaselineRef.current.get(key),
                ...sent.props,
              });
          } else {
            const now = pendingPropsMapRef.current.get(key);
            // Compared by content, not by reference: the same values can be
            // pending again under a new entry (a field re-emits on blur), and the
            // server holding them leaves nothing to send.
            if (!now || now === sent || sectionContentLanded(now, section)) {
              pendingPropsMapRef.current.delete(key);
              pendingPropsBaselineRef.current.delete(key);
            } else {
              // A newer edit stays pending, on top of what landed.
              pendingPropsBaselineRef.current.set(key, {
                ...pendingPropsBaselineRef.current.get(key),
                ...sent.props,
              });
            }
          }
          // Recorded as its answer would have: the generic Content entry, or
          // the write's own (a reorder, a Show / Hide), once, at the
          // generation it produced.
          if (sent.recordHistory !== false) {
            recordSavedContentHistory(
              templateId,
              sent,
              baseline,
              template?.draftGeneration,
            );
          } else {
            recorder?.(template?.draftGeneration);
          }
        }
        if (readAdvancedDocument) {
          // Re-present the accepted generation before another input can use its
          // section token; the page-wide barrier waits for every ack.
          for (const sectionId of sectionModelRef.current.bindings.keys()) {
            previewVisibilityRef.current.reconcile(sectionId);
          }
        } else {
          // Each answer found: the preview is told the visibility it leaves.
          for (const [key, sent] of resolved) {
            reconcileAfterRemoval(sent.sectionId, sent, hiddenBefore.get(key));
          }
        }
        syncUnconfirmedContentCount();
      })();
      let tracked!: Promise<void>;
      tracked = settling.finally(() => {
        if (settlingUnconfirmedContentRef.current === tracked) {
          settlingUnconfirmedContentRef.current = null;
        }
      });
      settlingUnconfirmedContentRef.current = tracked;
      return tracked;
    },
    [
      acceptReadTemplates,
      completeResetLink,
      context.storefront.id,
      context.theme.id,
      markResetMoved,
      noteSavedListChange,
      ownDraftSteps,
      queryClient,
      recordSavedContentHistory,
      reconcileAfterRemoval,
      syncUnconfirmedContentCount,
    ],
  );

  /**
   * Sends every unanswered write found not landed once, exactly as first sent
   * and at its original draft and source generations. A document that moved
   * meanwhile refuses it. If a replay gets no answer, it is held again with
   * its link; an ordinary write keeps its history policy and acknowledges its
   * frozen pending fields only when the resend is answered.
   */
  const resendUnconfirmedWrites = useCallback(async () => {
    // Keys whose resend did not succeed, with their section: not sent again
    // in the same pass.
    const refused = new Map<string, string>();
    /**
     * A resend that came back refused, or failed before it left. Held again
     * only while its outcome is unknown (unanswered or paused: `onError`
     * holds it). Otherwise, by what the refusal proves (the user's rule, as
     * on #388's reset path):
     * - refused by the server as out of date: the original unanswered write
     *   may have won meanwhile, so it is read back once more; landed is
     *   confirmed, with its history, and anything else is moved;
     * - never sent for want of a generation: moved;
     * - the Theme source moved: released, nothing sent, said per kind;
     * - anything else: refused by an answer, so it did not land and nothing
     *   is recorded for it. Its reason was reported by the mutation. An
     *   ordinary write's input stays pending as a failed save; a run's write
     *   is let go, its entry still on the stack for the author to run again.
     */
    const settleRefused = async (
      key: string,
      sent: PendingContentEntry,
      link: ContentResetLink | null,
      record: ((answeredDraftGeneration: unknown) => void) | undefined,
      code: string | undefined,
      /** The refusal's message, where a section-source reason is read. */
      message?: string,
    ) => {
      if (unconfirmedContentRef.current.has(key)) return;
      // A run's or a reset's own write is not the section's input: input
      // typed meanwhile is the author's own and still goes in this press.
      const isRun =
        link !== null ||
        Object.prototype.hasOwnProperty.call(sent, "resetProps");
      if (!isRun) refused.set(key, sent.sectionId);
      // A resend goes exactly as first sent, an Astro write's identity and
      // digest included (`astroIdentity`, re-review N1). Should Core still
      // refuse one as preview-identity-legacy (a write held from before its
      // identity was kept), that answers the resend only: the first write
      // may have landed. It is read back once, as a resend refused out of
      // date is (`refusedAt`): landed is confirmed; anything else is
      // released as moved, so it is never sent again on its own and no
      // later write is held behind it. Never a loop.
      if (
        parseSectionSourceRefusal(message ?? "")?.reason ===
        "preview-identity-legacy"
      ) {
        setDraftSaveState("error");
        unconfirmedContentRef.current.set(key, sent);
        if (link) unconfirmedResetLinksRef.current.set(key, link);
        if (record) unconfirmedRecordersRef.current.set(key, record);
        syncUnconfirmedContentCount();
        await settleUnconfirmedContent({ refusedAt: new Set([key]) }).catch(
          () => {
            // No answer to the read: still unknown, so still held.
          },
        );
        return;
      }
      const templateId =
        templateIdOfPendingContentKey(key, sent.sectionId) ?? key;
      // Every outcome below but the one that holds it again for a read-back
      // ends this write: the copy it was composed on goes with it (R4-1).
      const releaseBasis = () =>
        endBasis(unconfirmedBasesRef.current, key, sent, "refused");
      if (code === TEMPLATE_DRAFT_CONFLICT) {
        setDraftSaveState("error");
        if (typeof sent.expectedDraftGeneration !== "number") {
          releaseBasis();
          markResetMoved(key, templateId, link);
          return;
        }
        unconfirmedContentRef.current.set(key, sent);
        if (link) unconfirmedResetLinksRef.current.set(key, link);
        if (record) unconfirmedRecordersRef.current.set(key, record);
        syncUnconfirmedContentCount();
        await settleUnconfirmedContent({ refusedAt: new Set([key]) }).catch(
          () => {
            // No answer to the read: still unknown, so still held.
          },
        );
        return;
      }
      releaseBasis();
      if (code === SELECTION_SOURCE_CONFLICT) {
        if (!isRun) {
          for (const [path, field] of Object.entries(sent.fields ?? {})) {
            logContentHoldField({
              event: "server-refused",
              outcome: "resend",
              trigger: "resend",
              sectionId: sent.sectionId,
              lookupPath: path,
              field,
              t1: true,
              presentationReady: true,
              debounceArmed: pendingPropsTimersRef.current.has(key),
              heldFieldCount: Object.keys(sent.fields ?? {}).length,
              sentFieldCount: Object.keys(sent.fields ?? {}).length,
            });
          }
          // The section's own input, as sent, needs reselection: its fields
          // are marked so, as a first send refused by the source marks them.
          setDraftSaveState("error");
          const now = pendingPropsMapRef.current.get(key);
          if (sent.fields && now?.fields) {
            const fields = { ...now.fields };
            for (const [path, field] of Object.entries(sent.fields)) {
              if (fields[path] === field)
                fields[path] = { ...field, rejected: true };
            }
            pendingPropsMapRef.current.set(key, { ...now, fields });
          }
          failedContentKeysRef.current.add(key);
          syncContentWritesRef.current();
          toast.error(UNANSWERED_SOURCE_MOVED, {
            id: "selection-source-conflict",
          });
          return;
        }
        // A run's or a reset's own write: nothing was sent, the canvas is
        // told what the Document holds, and the author is told which.
        reconcileAfterRemoval(
          sent.sectionId,
          sent,
          previewVisibilityRef.current.isHidden(sent.sectionId),
        );
        toast.error(
          link?.kind === "history"
            ? UNANSWERED_RUN_SOURCE_MOVED
            : UNANSWERED_RESET_SOURCE_MOVED,
          { id: "selection-source-conflict" },
        );
        return;
      }
      // M3 Hide: a hide resent after a lost answer (read back as not
      // hidden) and refused as one the source cannot carry out: an answer,
      // as a first send's refusal is. Rolled back, recorded never, and not
      // kept for a retry; the mutation showed the reason.
      if (
        !isRun &&
        code === SECTION_HIDE_UNSUPPORTED &&
        sent.props.enabled === false
      ) {
        rollBackUnhiddenSection(key, sent.sectionId);
        return;
      }
      if (!isRun) {
        failedContentKeysRef.current.add(key);
        syncContentWritesRef.current();
        setDraftSaveState("error");
        return;
      }
      // A run's write refused by an answer: the canvas is told what the
      // Document holds; the run is not completed and nothing is held.
      reconcileAfterRemoval(
        sent.sectionId,
        sent,
        previewVisibilityRef.current.isHidden(sent.sectionId),
      );
    };
    for (const [key, sent] of Array.from(unconfirmedContentRef.current)) {
      if (unconfirmedContentRef.current.get(key) !== sent) continue;
      const link = unconfirmedResetLinksRef.current.get(key) ?? null;
      // Taken with the write: the resend records it once if answered, and
      // holds it again only if the resend goes unanswered too.
      const record = unconfirmedRecordersRef.current.get(key);
      const isReset = Object.prototype.hasOwnProperty.call(sent, "resetProps");
      const templateId = templateIdOfPendingContentKey(key, sent.sectionId);
      if (!templateId) continue;
      unconfirmedContentRef.current.delete(key);
      unconfirmedResetLinksRef.current.delete(key);
      unconfirmedRecordersRef.current.delete(key);
      syncUnconfirmedContentCount();
      if (!isReset) {
        // An ordinary write or history replay: sent through the content
        // write path with its own frozen generation and history policy.
        await commitSectionPending(
          templateId,
          key,
          sent.recordHistory !== false,
          true,
          {
            entry: sent,
            link,
            resend: true,
            ...(record ? { record } : {}),
          },
          undefined,
          "resend",
        ).catch((error: unknown) =>
          settleRefused(
            key,
            sent,
            link,
            record,
            (error as { code?: string }).code,
            error instanceof Error ? error.message : undefined,
          ),
        );
        continue;
      }
      let resetCode: string | undefined;
      let resetMessage: string | undefined;
      let resetRefused = false;
      await resetContentFieldsRef
        .current?.(sent.sectionId, [...(sent.resetProps ?? [])], {
          recordHistory: false,
          historyGeneration: sent.expectedSourceGeneration,
          restore: sent.props,
          resend: { key, sent, link },
        })
        .then((answer) => {
          if (!answer.success) {
            resetRefused = true;
            resetCode = answer.error;
            resetMessage = answer.message;
          }
        })
        .catch((error: unknown) => {
          resetRefused = true;
          resetCode = (error as { code?: string }).code;
          resetMessage = error instanceof Error ? error.message : undefined;
        });
      if (resetRefused) {
        await settleRefused(key, sent, link, record, resetCode, resetMessage);
      }
    }
    return refused;
  }, [
    commitSectionPending,
    logContentHoldField,
    markResetMoved,
    reconcileAfterRemoval,
    rollBackUnhiddenSection,
    settleUnconfirmedContent,
    syncUnconfirmedContentCount,
  ]);

  /**
   * Rebases conflicted content onto the document as it is now, then saves it.
   *
   * One pass per press, never a loop: if the document moves again in between,
   * the write is refused again and the section stays conflicted, so the author
   * decides whether to keep going. Retrying on its own would be a busy loop in
   * a room with more than one editor, and each turn of it would widen what the
   * author's copy is allowed to overwrite.
   *
   * The rebase is the whole point. Re-sending the payload unchanged would write
   * the author's stale copy of every field over whatever the other writer
   * changed — the outcome the refusal exists to prevent.
   */
  const resolveContentConflicts = useCallback(async () => {
    const conflicts = Object.entries(contentConflictsRef.current);
    if (conflicts.length === 0) return;

    const detailKey = storefrontThemeQueries.detail(
      context.storefront.id,
      context.theme.id,
    ).queryKey;
    await queryClient.invalidateQueries({ queryKey: detailKey });
    const fresh =
      queryClient.getQueryData<ServerResult<StorefrontThemeEditorDTO>>(
        detailKey,
      );
    const freshTemplates = fresh?.success ? fresh.data.templates : null;
    if (!freshTemplates) return;
    const priorDraftGenerations = new Map(
      freshTemplates.map((template) => [
        template.id,
        contentSnapshotsRef.current.get(template.id)?.draftGeneration,
      ]),
    );
    acceptReadTemplates(freshTemplates);
    const readAdvancedDocument = freshTemplates.some((template) => {
      const before = priorDraftGenerations.get(template.id);
      const after = contentSnapshotsRef.current.get(
        template.id,
      )?.draftGeneration;
      return after !== undefined && after !== before;
    });
    const rebasedKeys: Array<{ key: string; templateId: string }> = [];

    for (const [key, templateId] of conflicts) {
      const pending = pendingPropsMapRef.current.get(key);
      // Recorded under the id it was sent by: a route placeholder is read
      // back as the document this session created from it.
      const documentId =
        routeTemplateIdsRef.current.get(templateId) ?? templateId;
      const template = freshTemplates.find((entry) => entry.id === documentId);
      // Out of date only because an unanswered reset was read back as moved:
      // the latest version is now read, and nothing of the author's is
      // pending to keep. Its history entry still refuses.
      if (!pending && movedResetKeysRef.current.delete(key)) {
        setContentConflicts((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        continue;
      }
      if (!pending || !template) continue;
      const section = template.document.sections.find(
        (entry) => entry.id === pending.sectionId,
      );
      const incoming = (section?.props as Record<string, unknown>) ?? {};
      const baseline = pendingPropsBaselineRef.current.get(key) ?? {};

      // A list both sides changed has no safe automatic answer: the author's
      // copy is the whole array as their panel drew it, and sending it would
      // overwrite the other writer's rows. Nothing is sent for this section;
      // it stays out of date with the author's content kept, and they are
      // told why rather than having either side's work replaced.
      const conflictedLists = conflictingListKeys({
        incoming,
        baseline,
        local: pending.props,
      });
      if (conflictedLists.length > 0) {
        setListConflicts((current) => ({
          ...current,
          [key]: {
            templateId,
            sectionId: pending.sectionId,
            lists: conflictedLists,
          },
        }));
        // The way out this list has, named as the editor knows it: its own
        // discard control, or "Discard mine…" where it has none.
        const controls = conflictedLists.map((path) =>
          listDiscardControlRef.current(templateId, pending.sectionId, path),
        );
        const ownedHere = listOwnedHereRef.current({
          templateId,
          sectionId: pending.sectionId,
        });
        // This page's label only for this page's section (R3-1).
        const sectionLabel = ownedHere
          ? sectionLabelRef.current(pending.sectionId)
          : (section?.name ?? pending.sectionId);
        const what = `${conflictedLists.join(", ")} also changed elsewhere since you edited ${conflictedLists.length === 1 ? "it" : "them"}, so your version was not written over theirs. Your changes are kept.`;
        toast.error(
          !ownedHere
            ? `${what} That list is in ${sectionLabel} on another page (${template.name ?? template.id}). Open that page to discard your changes to it there.`
            : controls.every((label) => label !== null)
            ? `${what} Select ${sectionLabel} and use ${controls
                .map((label) => `"Discard unsaved changes to ${label}"`)
                .join(
                  " or ",
                )} beside the list in the Content panel; it discards only your changes to that list.`
            : `${what} Use Discard mine… in the toolbar to discard all of your unsaved changes to ${sectionLabel} and load the latest version.`,
        );
        continue;
      }

      const rebased: PendingContentEntry = {
        ...pending,
        sectionId: pending.sectionId,
        routePath: pending.routePath,
        expectedSourceGeneration: pending.expectedSourceGeneration,
        props: rebaseContentProps({
          incoming,
          baseline,
          local: pending.props,
        }),
      };
      // "Keep mine" is the author's answer to the other writer's change: the
      // kept input now counts as made on the latest copy. Its rows are not
      // re-pointed — one no longer at its path still refuses.
      pendingPropsMapRef.current.set(
        key,
        typeof template.draftGeneration === "number"
          ? rebaseFieldBasis(rebased, template.draftGeneration)
          : rebased,
      );
      pendingPropsBaselineRef.current.set(key, { ...incoming });
      // The refused write left this session's observed generation behind the
      // document's, and reusing it would be refused for the same reason.
      if (typeof template.draftGeneration === "number") {
        templateDraftGenerationRef.current.set(
          documentId,
          template.draftGeneration,
        );
      }
      rebasedKeys.push({ key, templateId });
    }

    if (readAdvancedDocument) {
      // The author asked to keep this draft, but the accepted latest Document
      // has not yet been shown by this frame. Present the rebased page and
      // leave the draft unsaved; a second explicit action after its acks is
      // required to write it.
      for (const sectionId of sectionModelRef.current.bindings.keys()) {
        previewVisibilityRef.current.reconcile(sectionId);
      }
      if (rebasedKeys.length > 0) {
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
      }
      return;
    }

    const proofs = new Map<string, SectionPresentationProof>();
    for (const { key, templateId } of rebasedKeys) {
      const pending = pendingPropsMapRef.current.get(key);
      if (!pending) continue;
      const proof = captureCurrentSectionPresentationProof(
        templateId,
        pending.sectionId,
      );
      if (
        !proof ||
        !isSectionPresentationProofCurrent(proof, templateId, pending.sectionId)
      ) {
        for (const sectionId of sectionModelRef.current.bindings.keys()) {
          previewVisibilityRef.current.reconcile(sectionId);
        }
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        return;
      }
      proofs.set(key, proof);
    }

    for (const { key } of rebasedKeys) {
      const pending = pendingPropsMapRef.current.get(key);
      const proof = proofs.get(key);
      if (pending && proof) {
        pendingPropsMapRef.current.set(key, {
          ...pending,
          presentationProof: proof,
          presentationBlocked: undefined,
        });
      }
    }

    for (const { key, templateId } of rebasedKeys) {
      await commitSectionPending(
        templateId,
        key,
        true,
        true,
        undefined,
        undefined,
        "keep-mine",
      ).catch(() => {
        // Reported by the mutation, and recorded again if it conflicted.
      });
    }
  }, [
    acceptReadTemplates,
    captureCurrentSectionPresentationProof,
    commitSectionPending,
    context.storefront.id,
    context.theme.id,
    isSectionPresentationProofCurrent,
    queryClient,
  ]);

  /**
   * Sends content that a failed save left pending, once, when the author asks.
   *
   * A write that was never answered may have landed, so the server is asked
   * first (`settleUnconfirmedContent`), and only what did not land is sent.
   * Nothing is rebased here; conflicted content is not touched — that has to
   * go through the update, not a resend.
   */
  const retryFailedContent = useCallback(async () => {
    if (retryingFailedContentRef.current) {
      toast.error(
        "A content save check is already in progress. Wait for it to finish.",
      );
      return;
    }
    retryingFailedContentRef.current = true;
    try {
      try {
        await settleUnconfirmedContent();
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not check whether your changes were saved.",
        );
        return;
      }
      // Resend unanswered writes before anything held behind them.
      const refused = await resendUnconfirmedWrites();
      // A resent write still lacks an answer: explain the hold and stop before
      // any pending section can be sent out of order.
      if (unconfirmedContentRef.current.size > 0) {
        toast.error(
          "An earlier save is still unresolved. Check again before trying other changes.",
        );
        return;
      }
      // The section of a document a key names. The section id comes from the
      // entry or the record that names it, never parsed out of the key; the
      // document is compared under any of its ids (`sameSectionTarget`, the
      // editor's one notion of the same section).
      const targetOf = (key: string, sectionId: string) => ({
        sectionId,
        templateId: templateIdOfPendingContentKey(key, sectionId) ?? key,
      });
      const sameTarget = sameSectionTarget;
      // A conflict is recorded under its key with its template id: the
      // section id is the rest of the key.
      const conflicted = Object.entries(contentConflictsRef.current).flatMap(
        ([key, templateId]) =>
          key.startsWith(`${templateId}:`)
            ? [targetOf(key, key.slice(templateId.length + 1))]
            : [],
      );
      const refusedTargets = Array.from(refused, ([key, sectionId]) =>
        targetOf(key, sectionId),
      );
      for (const [key, entry] of Array.from(pendingPropsMapRef.current)) {
        const target = targetOf(key, entry.sectionId);
        // Out of date, found now or before (read back as moved in this very
        // press too): only "Load latest, keep mine" sends it.
        if (
          key in contentConflictsRef.current ||
          conflicted.some((other) => sameTarget(other, target))
        ) {
          continue;
        }
        // Its resend was just refused, and the author told why: not sent
        // again in the same press.
        if (refusedTargets.some((other) => sameTarget(other, target))) {
          continue;
        }
        const templateId = templateIdOfPendingContentKey(key, entry.sectionId);
        if (!templateId) continue;
        await commitSectionPending(
          templateId,
          key,
          true,
          true,
          undefined,
          undefined,
          "retry",
        ).catch(() => {
          // Reported by the mutation, and still pending if it failed again.
        });
      }
      // Everything landed or was sent: nothing is left to try again.
      if (
        pendingPropsMapRef.current.size === 0 &&
        unconfirmedContentRef.current.size === 0
      ) {
        setDraftSaveState("idle");
      }
    } finally {
      retryingFailedContentRef.current = false;
    }
  }, [
    commitSectionPending,
    resendUnconfirmedWrites,
    sameSectionTarget,
    settleUnconfirmedContent,
  ]);

  const flushTemplatePendingProps = useCallback(
    async (targetTemplateId?: string) => {
      const tid = targetTemplateId ?? pageTemplateId;
      if (!tid) return;
      // The document, under every id its writes were queued and kept under:
      // edits made before its route document existed are keyed by the
      // placeholder, later ones by the real id.
      const aliases = templateQueueAliases(tid);
      const aliasOf = (key: string) =>
        aliases.find((alias) => key.startsWith(`${alias}:`));
      await Promise.allSettled(
        aliases.flatMap((alias) => {
          const tail = templateMutationQueueRef.current.get(alias);
          return tail ? [tail] : [];
        }),
      );
      // A flush runs ahead of another step (publish, a structural edit) and
      // is not the author asking to save, so a write that was never answered
      // stops it here: nothing is checked or sent until Check and save.
      if (unconfirmedContentRef.current.size > 0) {
        throw new Error(UNCONFIRMED_SAVE_HOLD);
      }
      for (const key of Array.from(pendingPropsMapRef.current.keys())) {
        const keyTemplateId = aliasOf(key);
        if (keyTemplateId === undefined) continue;
        // Content a save already failed or was refused for stays held, under
        // whichever of the document's ids it is kept and whichever id the
        // step asked by: only the author's own recovery (try again, load
        // latest and keep mine) sends it. It keeps the step from going on.
        if (
          key in contentConflictsRef.current ||
          failedContentKeysRef.current.has(key)
        ) {
          continue;
        }
        const timer = pendingPropsTimersRef.current.get(key);
        if (timer !== undefined) clearTimeout(timer);
        pendingPropsTimersRef.current.delete(key);
        await commitSectionPending(
          keyTemplateId,
          key,
          true,
          false,
          undefined,
          undefined,
          "flush",
        );
      }
      const heldKeys = [...pendingPropsMapRef.current.keys()].filter(
        (key) => aliasOf(key) !== undefined,
      );
      if (heldKeys.length > 0) {
        // A conflicted write is not waiting on a retry — sending the same
        // payload again is what the refusal was protecting against — so the
        // message names the action that resolves it. Told from this
        // document's own held entries: another document's conflict does not
        // make a plain failure here read as one.
        throw new Error(
          heldFlushMessage({
            heldKeys,
            conflicts: contentConflictsRef.current,
            listConflicts: listConflictsRef.current,
            genericListConflictKeys: genericListConflictKeysOf(
              listConflictsRef.current,
              listDiscardControlRef.current,
              listOwnedHereRef.current,
            ),
            otherPageListConflictKeys: otherPageListConflictKeysOf(
              listConflictsRef.current,
              listOwnedHereRef.current,
            ),
          }),
        );
      }
    },
    [pageTemplateId, commitSectionPending, templateQueueAliases],
  );

  const previewSourceOriginRef = useRef<string | null>(null);
  // The Live Preview has one renderer: the Theme's real React/Vite server.
  // While that server starts or reconnects the lifecycle UI is shown instead
  // of framing the old AST interpreter as a visually similar substitute.
  const previewServer = useQuery(
    themePreviewServerQueries.forTheme(context.storefront.id, context.theme.id),
  );
  const refetchPreviewServer = previewServer.refetch;
  // What the client-only preview cannot run in this Theme, as the start that
  // is serving it reported when it started; null for the full Start preview.
  // Not recomputed on file apply: the notice says it reflects that start.
  const previewClientOnlyNotice = previewClientOnlyNoticeContent(
    previewServer.data,
  );
  const previewServerUrl =
    previewLifecycle.phase !== "reconnecting" &&
    // A route change's start runs under the frame on screen: its files are
    // laid out under the server that frame is loaded from.
    (!previewServer.isFetching || previewLifecycle.routeChangePending) &&
    previewServer.data?.success === true
      ? previewServer.data.data.url
      : null;
  const previewServerOrigin = previewServerUrl
    ? safeOrigin(previewServerUrl)
    : null;
  const livePreviewSecurity = resolveLivePreviewSecurity({
    editorOrigin: context.previewChannel?.editorOrigin ?? "",
    configuredPreviewOrigin:
      previewServerOrigin ??
      import.meta.env.VITE_STOREFRONT_LIVE_PREVIEW_ORIGIN,
    executionMode: "user-code",
  });

  const livePreviewWorkspaceKey = `${context.storefront.id}:${context.theme.id}`;
  const stablePreviewSession = useStableLivePreviewSession(
    livePreviewWorkspaceKey,
    context.previewChannel?.sessionId ?? "",
  );
  const livePreviewChannel = {
    // The origin messages are posted to has to be the one actually framed: a
    // preview server answers from its own host, not from Morph's.
    targetOrigin: livePreviewSecurity.enabled
      ? (previewSourceOriginRef.current ?? livePreviewSecurity.previewOrigin)
      : (context.previewChannel?.editorOrigin ?? ""),
    previewSession: stablePreviewSession,
  };
  // Keep the iframe document stable while the editor changes route search
  // state. The initial path still travels in the URL for a correct first
  // paint; subsequent paths are switched in-place through the preview bridge.
  const previewRouteSeedRef = useRef<{
    templateId: string | null;
    routePath?: string;
  }>({
    templateId: activeTemplate?.id ?? null,
    routePath: search.routePath,
  });
  const previewTemplateId = activeTemplate?.id ?? null;
  if (previewRouteSeedRef.current.templateId === null && previewTemplateId) {
    previewRouteSeedRef.current = {
      templateId: previewTemplateId,
      routePath: search.routePath,
    };
  }
  const previewSeedRevisionRef = useRef(previewRevision);
  if (previewSeedRevisionRef.current !== previewRevision) {
    // A deliberate preview refresh recreates the iframe. Carry the current
    // route/template into that new document instead of returning to the path
    // that happened to be open on the first editor paint.
    previewSeedRevisionRef.current = previewRevision;
    previewRouteSeedRef.current = {
      templateId: previewTemplateId,
      routePath: search.routePath,
    };
  }
  const previewSource =
    activeTemplate && livePreviewSecurity.enabled
      ? resolveLivePreviewSource({
          editorOrigin: context.previewChannel?.editorOrigin ?? "",
          previewSession: stablePreviewSession,
          previewServerUrl,
        })
      : null;
  const previewUrl = previewSource?.url ?? null;
  previewSourceOriginRef.current = previewSource?.origin ?? null;
  const previewKey = previewUrl ? `${previewUrl}-${previewRevision}` : null;
  previewKeyRef.current = previewKey;
  // A preview on its `pv-` host is framed through the authorization flow
  // first (#214 P2): one flow per framed document, answered at most once.
  const previewAccessMode =
    previewServer.data?.success === true &&
    previewServer.data.data.access === "pv-exchange"
      ? "pv-exchange"
      : "open";
  const previewAccessFlowRef = useRef<{
    key: string;
    flow: LivePreviewAccessFlow;
    /** The frame's code was issued, bound to this editor and session. */
    issued: boolean;
    /** The flow failed or its access ended: a late answer is for nobody. */
    cancelled: boolean;
  } | null>(null);
  // The offers made to the frame's documents (preview-channel-bootstrap.ts);
  // a replaced frame, or a new session, leaves none alive.
  const previewChannelOffersRef = useRef(createPreviewChannelOffers());
  const previewSessionRef = useRef(stablePreviewSession);
  if (previewSessionRef.current !== stablePreviewSession) {
    previewSessionRef.current = stablePreviewSession;
    previewChannelOffersRef.current.clear();
  }
  if (
    previewAccessMode === "pv-exchange" &&
    previewKey &&
    previewAccessFlowRef.current?.key !== previewKey
  ) {
    previewChannelOffersRef.current.clear();
    previewAccessFlowRef.current = {
      key: previewKey,
      flow: startLivePreviewAccessFlow(Date.now()),
      issued: false,
      cancelled: false,
    };
  }
  const framedPreviewSrc =
    previewAccessMode === "pv-exchange" &&
    previewUrl &&
    previewAccessFlowRef.current
      ? livePreviewAccessBeginUrl({
          framedUrl: previewUrl,
          flowId: previewAccessFlowRef.current.flow.flowId,
          editorOrigin: context.previewChannel?.editorOrigin ?? "",
        })
      : previewUrl;
  const previewUrlRef = useRef(previewUrl);
  previewUrlRef.current = previewUrl;
  // A preview tab the editor opened runs its own flow, with its own grant
  // (#214 P3, design §4b); one at a time, answered at most once.
  const previewAccessTabRef = useRef<LivePreviewAccessTab | null>(null);
  const previewTabEditorOrigin = context.previewChannel?.editorOrigin ?? null;
  const openPreviewTab = useCallback(() => {
    const framedUrl = previewUrlRef.current;
    if (!framedUrl || !previewTabEditorOrigin) return;
    const previous = previewAccessTabRef.current;
    if (previous) previous.flow.ended = true;
    const flow = startLivePreviewAccessFlow(Date.now());
    // Opened with an opener: the tab's begin page reports to this window.
    // It drops the opener itself before the Theme loads.
    const opened = window.open(
      livePreviewAccessBeginUrl({
        framedUrl,
        flowId: flow.flowId,
        editorOrigin: previewTabEditorOrigin,
        mode: "tab",
      }),
      "_blank",
    );
    if (!opened) {
      previewAccessTabRef.current = null;
      toast.error(
        "The browser blocked the preview tab. Allow pop-ups for Morph, then try again.",
      );
      return;
    }
    previewAccessTabRef.current = { flow, window: opened };
  }, [previewTabEditorOrigin]);
  const previewRevisionRef = useRef(previewRevision);
  previewRevisionRef.current = previewRevision;
  /**
   * Text is being typed on the canvas. It lives only in the preview until it
   * is committed, so it counts as unsaved and leaving asks the author first.
   * Kept in a ref too, for the leave check and the unload warning, which run
   * outside a render.
   */
  const [inlineEditOpen, setInlineEditOpen] = useState(false);
  const inlineEditOpenRef = useRef(false);
  const [inspectorComposing, setInspectorComposing] = useState(false);
  const inspectorComposingRef = useRef(false);
  const [unsupportedRefreshFailed, setUnsupportedRefreshFailed] =
    useState(false);
  /** `${scope}::${buildId}` of every serving build this tab refreshed for. */
  const unsupportedBridgeAttemptedRef = useRef(new Set<string>());
  const unsupportedBridgeReloadingRef = useRef(false);
  /**
   * A refresh decided while the author was composing or editing inline,
   * held until that ends, with the frame round it was decided for: it runs
   * only if that round is still the one on screen and still cannot
   * acknowledge. `attemptKey` is the serving build it was counted against
   * (`unsupportedBridgeAttemptedRef`).
   */
  const deferredUnsupportedRefreshRef = useRef<{
    previewKey: string;
    readyRound: number;
    record: object;
    attemptKey: string;
    run: () => void;
  } | null>(null);
  /**
   * A held refresh let go without running. It never refreshed anything, so
   * it no longer counts as the one refresh for its serving build: a later
   * round of the same build can still be refreshed once by itself.
   */
  const dropDeferredUnsupportedRefresh = useCallback(() => {
    const pending = deferredUnsupportedRefreshRef.current;
    if (!pending) return;
    deferredUnsupportedRefreshRef.current = null;
    unsupportedBridgeAttemptedRef.current.delete(pending.attemptKey);
  }, []);
  /** A check of what is serving is out, for the frame round it names. */
  const unsupportedBridgeCheckRef = useRef<{
    previewKey: string;
    readyRound: number;
  } | null>(null);
  /** The serving report the one refresh was made on, until its frame is up. */
  const unsupportedRefreshServingRef = useRef<PreviewServing | null>(null);
  /**
   * What serving reports this tab got said, by the instance they named: how
   * an earlier frame's version can be known. Bounded; the oldest goes first.
   */
  const servingByInstanceRef = useRef(
    new Map<string, PreviewBridgeIdentity>(),
  );
  /** Called with true when the edit was finished, false when it was lost. */
  const inlineEditEndedRef = useRef(new Set<(finished: boolean) => void>());
  /** The finish this editor asked for and has not seen answered; one at most. */
  const inlineFinishRequestRef = useRef<InlineFinishRequest | null>(null);
  const inlineFinishSequenceRef = useRef(0);
  /**
   * C5: canvas posts held while an inline edit is open
   * (`preview-update-queue.ts`). A content post that re-renders the section
   * being typed in can take the edited element away, so `update-section-props`
   * and `update-selection-field` posts are held, as composed, and sent in
   * their order when the edit ends, each through its own poster then. Only
   * the messages wait: what is saved, pending or accepted is not touched.
   */
  const canvasDeferralRef = useRef(initialDeferralState(previewKey));
  /** Sends one post the deferral released; assigned below, beside the posters. */
  const sendReleasedCanvasPostRef = useRef<(entry: PreviewUpdateEntry) => void>(
    () => {},
  );
  /** Where a committed section is rebuilt from at flush; assigned below. */
  const canvasRebuildSourceRef = useRef<RebuildSource>({
    storedCopy: () => undefined,
    pendingProps: () => undefined,
  });
  /** The page on screen: a held post is sent only to the page it was made for. */
  const canvasScopeRef = useRef("");
  canvasScopeRef.current = `${activeTemplate?.id ?? ""}\u0000${search.routePath ?? "/"}`;
  const stepCanvasDeferral = useCallback((event: DeferralEvent) => {
    const step = stepDeferral(canvasDeferralRef.current, event, {
      compact: true,
      rebuildFrom: canvasRebuildSourceRef.current,
      inScope: (scope) => scope === canvasScopeRef.current,
    });
    canvasDeferralRef.current = step.state;
    for (const entry of step.output.posts) {
      sendReleasedCanvasPostRef.current(entry);
    }
    return step.output;
  }, []);
  /** Holds `entry` when an inline edit is open; false when it is to be posted now. */
  const holdCanvasPost = useCallback(
    (entry: PreviewUpdateEntry) => {
      if (!canvasDeferralRef.current.open) return false;
      stepCanvasDeferral({ type: "post", entry });
      return true;
    },
    [stepCanvasDeferral],
  );
  /**
   * A frame put back on the source order (a withdrawn or refused frame
   * reorder, W1 change 1) waiting for an inline edit to close: replacing the
   * frame under an open edit would lose its text. Released below, once the
   * edit is over and its commit, which the page sends first, is pending.
   */
  const frameResetHeldRef = useRef(false);
  /** Replaces the frame now, or once the inline edit open in it is over. */
  const requestFrameReset = useCallback(() => {
    if (inlineEditOpenRef.current) {
      frameResetHeldRef.current = true;
      return;
    }
    frameResetHeldRef.current = false;
    setPreviewRevision((revision) => revision + 1);
  }, []);
  const reportInlineEdit = useCallback(
    (editing: boolean, finished = true) => {
      inlineEditOpenRef.current = editing;
      setInlineEditOpen(editing);
      if (editing) {
        stepCanvasDeferral({ type: "editing", editing: true });
        return;
      }
      // What the edit held goes to the canvas first, in order, before anything
      // below can replace the frame; an edit that was lost discards it.
      stepCanvasDeferral(
        finished ? { type: "editing", editing: false } : { type: "lost" },
      );
      // The edit is over: a commit arriving now answers nothing.
      inlineFinishRequestRef.current = null;
      for (const ended of inlineEditEndedRef.current) ended(finished);
      inlineEditEndedRef.current.clear();
      // A content refresh held back while it was open can be shown now.
      previewContentSyncRef.current?.editEnded();
      // So can a frame reload held for the same reason. Any commit of the edit
      // arrived before this (the page sends it first) and is already pending.
      previewInstanceWatchRef.current?.editEnded();
      if (frameResetHeldRef.current) {
        frameResetHeldRef.current = false;
        setPreviewRevision((revision) => revision + 1);
      }
    },
    [stepCanvasDeferral],
  );
  // A new preview document has no edit open, whatever the last one said.
  // An edit that was open went with the old one, unfinished: a frame
  // replaced while the author is finishing it must not read as finished.
  // What it held is discarded with it, and so is a replay armed for the
  // frame before.
  useEffect(() => {
    stepCanvasDeferral({ type: "key-change", previewKey });
    reportInlineEdit(false, false);
  }, [previewKey, reportInlineEdit, stepCanvasDeferral]);
  /**
   * A frame whose dev server was restarted on the same address gets a new
   * frame, and only that — see `createPreviewInstanceWatch`. Fed by the ready
   * message and by the sync and renewal answers below.
   */
  const previewInstanceWatchRef = useRef<PreviewInstanceWatch | null>(null);
  /**
   * The content the frame that watch brings up is given once it is on its
   * route (`createInstanceContentReplay`). Set below, beside the content
   * messages it sends.
   */
  const instanceContentReplayRef = useRef<InstanceContentReplay | null>(null);
  /** Whether the frame on screen said, in this round, that it can `capability`. */
  const frameCan = useCallback((capability: PreviewCapability) => {
    const record = previewFrameRecordRef.current;
    return (
      record !== null &&
      record.previewKey === previewKeyRef.current &&
      record.readyRound === previewReadyRoundRef.current &&
      record.capabilities.has(capability)
    );
  }, []);
  /**
   * #270's `frameShowsEditorPage`, for the frame on screen; assigned in the
   * effect that defines it, unchanged. Until then, and for a frame that
   * effect is not listening to, nothing is shown.
   */
  const frameShowsEditorPageRef = useRef<() => boolean>(() => false);
  const frameOnAnotherRouteRef = useRef<() => boolean>(() => false);
  /**
   * Whether the frame on screen answered the editor's latest route request
   * in this round (`latestRouteRequestAnswered`); assigned with the two above.
   */
  const frameAnsweredRouteRequestRef = useRef<() => boolean>(() => false);
  // The editor's own page can change too (and a ready ends the round the
  // frame's report was for): the paused notice is read again then.
  useEffect(() => {
    setFrameShowsOtherPage(frameOnAnotherRouteRef.current());
  }, [search.routePath, frameRecordSequence]);
  /**
   * The page the frame last named, in a structure report or a route answer,
   * and the frame and ready round that named it; null for a frame that
   * answered that it has no router. A selection or an edit from the frame
   * names a slot id, not a page, so it is taken only while this says the
   * frame shows the editor's page (`frameShowsEditorPage`). Unknown — no
   * record for this frame in this round — is not that.
   */
  const frameRouteRef = useRef<{
    key: string;
    round: number;
    routePath: string | null;
  } | null>(null);
  /**
   * The page and navigation count (`frameNavigationEpoch`) of the frame's
   * last structure report that gave both, with the frame and ready round
   * that sent it; null after a report that names a page with no count.
   * Read only as a route request's starting point (`frameLeftTarget`).
   */
  const frameCountedReportRef = useRef<{
    key: string;
    round: number;
    routePath: string;
    epoch: number;
  } | null>(null);
  /** The route on screen, for that replay's binding. */
  const replayRoutePathRef = useRef(search.routePath ?? "/");
  replayRoutePathRef.current = search.routePath ?? "/";
  useEffect(() => {
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    const watch = createPreviewInstanceWatch({
      currentKey: () => previewKeyRef.current,
      // Called only for the frame on screen (`currentKey`).
      reloadFrame: () => {
        // The key the reloaded frame comes up under: the next revision of
        // this address. Anything else replacing the frame meanwhile moves
        // the revision further, and the replay is dropped.
        const url = previewUrlRef.current;
        if (url) {
          instanceContentReplayRef.current?.frameReloaded(
            `${url}-${previewRevisionRef.current + 1}`,
            previewReadyRoundRef.current,
            replayRoutePathRef.current,
          );
        }
        initialPreviewSyncRef.current = null;
        setPreviewRevision((revision) => revision + 1);
      },
      // The renewal's own question, asked once now.
      confirm: async () => {
        const previewOrigin = previewSourceOriginRef.current;
        if (!previewOrigin || editorSignedOut(scope)) return null;
        const result = await touchThemePreviewServer({
          data: { ...scope, previewOrigin },
        });
        return result?.success === true &&
          result.data.serving &&
          "servedInstance" in result.data
          ? parsePreviewServedInstance(result.data.servedInstance)
          : null;
      },
      log: (line) => console.info(line),
      // Text being typed on the canvas lives only in the frame until it is
      // committed; replacing the frame now would lose it.
      canReload: () => !inlineEditOpenRef.current,
      onDeferred: () => {
        toast.info(PREVIEW_RELOAD_DEFERRED_MESSAGE, {
          id: "preview-reload-deferred",
        });
      },
    });
    previewInstanceWatchRef.current = watch;
    return () => {
      watch.dispose();
      if (previewInstanceWatchRef.current === watch) {
        previewInstanceWatchRef.current = null;
      }
    };
  }, [context.storefront.id, context.theme.id]);

  useEffect(() => {
    dispatchPreviewLifecycle({ type: "reset" });
  }, [livePreviewWorkspaceKey]);

  // The authorization flow's two messages from the framed begin page. Only
  // the frame's own window, on the preview's origin, for the flow being
  // waited on, is answered, and only once (live-preview-access.ts).
  useEffect(() => {
    if (previewAccessMode !== "pv-exchange") return;
    const storefrontId = context.storefront.id;
    const themeId = context.theme.id;
    const failed = () =>
      dispatchPreviewLifecycle({
        type: "server-failed",
        message: LIVE_PREVIEW_ACCESS_FAILED_NOTICE,
      });
    const onMessage = (event: MessageEvent) => {
      const tab = previewAccessTabRef.current;
      if (tab && tab.window && event.source === tab.window) {
        const fromTab = {
          origin: previewSourceOriginRef.current ?? "",
          window: tab.window,
        };
        // The tab shows its own failure; the editor only lets go of it.
        if (isLivePreviewAccessFailure(tab.flow, event, fromTab)) {
          tab.flow.ended = true;
          tab.window = null;
          return;
        }
        const tabBinderHash = acceptLivePreviewAccessBegin(
          tab.flow,
          event,
          fromTab,
          Date.now(),
        );
        if (!tabBinderHash) return;
        const tabWindow = tab.window as Window;
        void issueThemePreviewAccess({
          data: {
            storefrontId,
            themeId,
            flowId: tab.flow.flowId,
            binderHash: tabBinderHash,
            kind: "tab",
          },
        }).then(
          (result) => {
            if (previewAccessTabRef.current !== tab) return;
            tab.window = null;
            if (!result.success) {
              tabWindow.close();
              toast.error("The preview tab could not sign in. Try again.");
              return;
            }
            tabWindow.postMessage(
              livePreviewAccessCodeMessage(tab.flow, result.data.code),
              fromTab.origin,
            );
          },
          () => {
            if (previewAccessTabRef.current !== tab) return;
            tab.window = null;
            tabWindow.close();
            toast.error("The preview tab could not sign in. Try again.");
          },
        );
        return;
      }
      const entry = previewAccessFlowRef.current;
      if (!entry) return;
      const frame = previewIframeRef.current?.contentWindow ?? null;
      const expected = {
        origin: previewSourceOriginRef.current ?? "",
        window: frame,
      };
      if (isLivePreviewAccessFailure(entry.flow, event, expected)) {
        entry.flow.ended = true;
        entry.issued = false;
        entry.cancelled = true;
        previewChannelOffersRef.current.clear();
        failed();
        return;
      }
      if (isLivePreviewAccessEnded(event, expected)) {
        entry.flow.ended = true;
        entry.issued = false;
        entry.cancelled = true;
        previewChannelOffersRef.current.clear();
        dispatchPreviewLifecycle({
          type: "server-failed",
          message: LIVE_PREVIEW_ACCESS_ENDED_NOTICE,
        });
        return;
      }
      const binderHash = acceptLivePreviewAccessBegin(
        entry.flow,
        event,
        expected,
        Date.now(),
      );
      if (!binderHash) return;
      void previewSessionHash(previewSessionRef.current)
        .then((sessionHash) =>
          issueThemePreviewAccess({
            data: {
              storefrontId,
              themeId,
              flowId: entry.flow.flowId,
              binderHash,
              previewSessionHash: sessionHash,
            },
          }),
        )
        .then(
        (result) => {
          // A newer frame has its own flow; this answer is for nobody. Nor is
          // it for a flow that failed or whose access ended meanwhile.
          if (previewAccessFlowRef.current !== entry || entry.cancelled) return;
          if (!result.success) {
            failed();
            return;
          }
          entry.issued = true;
          frame?.postMessage(
            livePreviewAccessCodeMessage(entry.flow, result.data.code),
            expected.origin,
          );
        },
        () => {
          if (previewAccessFlowRef.current === entry && !entry.cancelled) {
            failed();
          }
        },
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [previewAccessMode, context.storefront.id, context.theme.id]);

  useEffect(() => {
    if (previewLifecycle.phase === "reconnecting" || previewServer.isFetching) {
      return;
    }
    if (previewServer.isError) {
      dispatchPreviewLifecycle({
        type: "server-failed",
        message: "Live Preview server could not be started. Retry Preview.",
      });
      return;
    }
    if (previewServer.data?.success === false) {
      dispatchPreviewLifecycle({
        type: "server-failed",
        message: previewServer.data.message,
      });
      return;
    }
    if (previewServer.data?.success === true && !livePreviewSecurity.enabled) {
      dispatchPreviewLifecycle({
        type: "server-failed",
        message: `Live Preview is unavailable: ${livePreviewSecurity.reason}.`,
      });
      return;
    }
    if (previewKey) {
      dispatchPreviewLifecycle({ type: "server-ready", key: previewKey });
    }
  }, [
    livePreviewSecurity,
    previewKey,
    previewLifecycle.phase,
    previewServer.data,
    previewServer.isError,
    previewServer.isFetching,
  ]);

  useEffect(() => {
    if (previewLifecycle.phase !== "reconnecting") return;
    const recoveryId = previewLifecycle.recoveryId;
    initialPreviewSyncRef.current = null;
    setPreviewRevision((revision) => revision + 1);
    const finishRecoveryRequest = () => {
      dispatchPreviewLifecycle({
        type: "recovery-request-finished",
        recoveryId,
      });
    };
    void refetchPreviewServer().then(
      finishRecoveryRequest,
      finishRecoveryRequest,
    );
  }, [
    previewLifecycle.recoveryId,
    previewLifecycle.phase,
    refetchPreviewServer,
  ]);

  const previewServerDataRef = useRef(previewServer.data);
  previewServerDataRef.current = previewServer.data;

  // A page added or deleted under a preview that keeps its server: the start
  // is asked again with the frame left in place. Its answer is read from the
  // query once a newer one has arrived, and only says whether the server was
  // kept. A kept server has the framework's reload waiting for the page:
  // the page is told the files were written, takes that reload, and
  // announces its new document. An added page is opened only then, since
  // the document on screen before it has no such route.
  const routeChangeGoToRef = useRef<string | null>(null);
  type FixedPageChange = {
    routePath: string;
    added: boolean;
    sourceGeneration: number;
  };
  const routeChangeMutationRef = useRef<FixedPageChange | null>(null);
  const pageOpTimingRef = useRef<{
    op: "add" | "delete";
    routePath: string;
    confirmedAt: number;
    savedAt?: number;
    previewStartAt?: number;
    previewReadyAt?: number;
    serverPageWriteMs?: number;
    serverWarmSyncMs?: number;
    warmSyncStatus?: "applied" | "fallback" | "failed";
  } | null>(null);
  /**
   * An added page the editor has asked the frame to open and the frame has
   * not yet reported. `[preview-page-timing]` above ends when the route
   * change settles, which is before that switch; this carries the same
   * operation on to the first structure report naming the page, from the
   * document that was in the frame when the add settled.
   */
  const pageStructureTimingRef = useRef<{
    routePath: string;
    confirmedAt: number;
    appliedAt: number;
    previewKey: string | null;
    readyRound: number;
  } | null>(null);
  const routeChangeAfterLeavingRef = useRef<string | null>(null);
  const routeChangeLeaveTimerRef = useRef<number | null>(null);
  const pendingRouteChangeAnnounceRef = useRef<(() => void) | null>(null);
  const searchRoutePathRef = useRef(search.routePath);
  searchRoutePathRef.current = search.routePath;
  const routeChangeReloadRef = useRef<{
    key: string | null;
    readySequence: number;
    styleRevision: number;
    fixedPageAttempt?: {
      id: string;
      sourceGeneration: number;
      /**
       * Baseline `previewServerDataRef.current?.data.attemptId` captured when
       * a server-side warm route-delta sync succeeded without calling
       * `refetchPreviewServer()`.
       */
      serverAttemptId?: string;
    };
    timer: number;
  } | null>(null);
  /** Ends a route change: what it still owed is done or given up. */
  const settleRouteChange = useCallback((reconnect: boolean) => {
    const timing = pageOpTimingRef.current;
    pageOpTimingRef.current = null;
    if (reconnect || timing) pageStructureTimingRef.current = null;
    if (!reconnect && timing) {
      const now = Date.now();
      if (timing.op === "add" && routeChangeGoToRef.current !== null) {
        pageStructureTimingRef.current = {
          routePath: routeChangeGoToRef.current,
          confirmedAt: timing.confirmedAt,
          appliedAt: now,
          previewKey: previewKeyRef.current,
          readyRound: previewReadyRoundRef.current,
        };
      }
      console.info(
        "[preview-page-timing]",
        JSON.stringify({
          op: timing.op,
          routePath: timing.routePath,
          // Confirm to the create response. The dialog itself closes on
          // submit (`optimisticClose`), long before this; its close time is
          // read from the DOM, not from this log.
          confirmToSaveMs: timing.savedAt ? timing.savedAt - timing.confirmedAt : null,
          serverPageWriteMs: timing.serverPageWriteMs ?? null,
          serverWarmSyncMs: timing.serverWarmSyncMs ?? null,
          warmSyncStatus: timing.warmSyncStatus ?? null,
          saveToPreviewStartMs:
            timing.savedAt && timing.previewStartAt
              ? timing.previewStartAt - timing.savedAt
              : null,
          previewStartToReadyMs:
            timing.previewStartAt && timing.previewReadyAt
              ? timing.previewReadyAt - timing.previewStartAt
              : null,
          readyToAppliedMs: timing.previewReadyAt ? now - timing.previewReadyAt : null,
          totalMs: now - timing.confirmedAt,
        }),
      );
    }
    const reload = routeChangeReloadRef.current;
    if (reload) window.clearTimeout(reload.timer);
    routeChangeReloadRef.current = null;
    routeChangeMutationRef.current = null;
    routeChangeAfterLeavingRef.current = null;
    if (routeChangeLeaveTimerRef.current !== null) {
      window.clearTimeout(routeChangeLeaveTimerRef.current);
      routeChangeLeaveTimerRef.current = null;
    }
    pendingRouteChangeAnnounceRef.current = null;
    const goTo = routeChangeGoToRef.current;
    routeChangeGoToRef.current = null;
    if (reconnect) dispatchPreviewLifecycle({ type: "manual-recovery" });
    if (goTo !== null) setPendingRoutePath(goTo);
  }, []);
  /** Tells the kept frame its files were written; set where it can post. */
  const announceRouteChangeToFrameRef = useRef<
    (fixedPage?: FixedPageChange) => number | null
  >(
    () => null,
  );
  const previewServerAnsweredAtRef = useRef({ data: 0, error: 0 });
  previewServerAnsweredAtRef.current = {
    data: previewServer.dataUpdatedAt,
    error: previewServer.errorUpdatedAt,
  };
  const routeChangeStartRef = useRef<{
    id: number;
    data: number;
    error: number;
  } | null>(null);
  useEffect(() => {
    if (!previewLifecycle.routeChangePending) return;
    if (pageOpTimingRef.current && pageOpTimingRef.current.previewStartAt === undefined) {
      pageOpTimingRef.current.previewStartAt = Date.now();
    }
    routeChangeStartRef.current = {
      id: previewLifecycle.routeChangeId,
      ...previewServerAnsweredAtRef.current,
    };
    void refetchPreviewServer();
  }, [
    previewLifecycle.routeChangeId,
    previewLifecycle.routeChangePending,
    refetchPreviewServer,
  ]);
  useEffect(() => {
    const asked = routeChangeStartRef.current;
    if (
      !previewLifecycle.routeChangePending ||
      asked === null ||
      asked.id !== previewLifecycle.routeChangeId ||
      previewServer.isFetching ||
      (previewServer.dataUpdatedAt === asked.data &&
        previewServer.errorUpdatedAt === asked.error)
    ) {
      return;
    }
    routeChangeStartRef.current = null;
    if (pageOpTimingRef.current && pageOpTimingRef.current.previewReadyAt === undefined) {
      pageOpTimingRef.current.previewReadyAt = Date.now();
    }
    const reused =
      !previewServer.isError &&
      previewServer.data?.success === true &&
      previewServer.data.data.timings?.reusedProcess === true;
    dispatchPreviewLifecycle({
      type: "route-change-finished",
      id: asked.id,
      reused,
    });
    const answer = previewServer.data?.success ? previewServer.data.data : null;
    const mutation = routeChangeMutationRef.current;
    const verified = answer?.verifiedFixedPage;
    const fixedPage =
      mutation &&
      answer?.attemptId &&
      verified?.routePath === mutation.routePath &&
      verified.added === mutation.added &&
      verified.sourceGeneration === mutation.sourceGeneration
        ? mutation
        : undefined;
    const finishAnnouncement = () => {
      const styleRevision = reused
        ? announceRouteChangeToFrameRef.current(fixedPage)
        : null;
      if (reused && mutation && !fixedPage) {
        const reason = !verified ? "no-verified-route" :
          !answer?.attemptId ? "no-start-attempt" :
          verified.sourceGeneration !== mutation.sourceGeneration
            ? "source-generation-mismatch"
            : "route-identity-mismatch";
        console.info(
          "[preview-fixed-route] outcome=editor-fallback revision=" +
          styleRevision + " reason=" + reason,
        );
      }
      if (styleRevision === null) {
        // The server was replaced, and the frame with it (the event above).
        settleRouteChange(false);
        return;
      }
      const waiting = routeChangeReloadRef.current;
      if (waiting) window.clearTimeout(waiting.timer);
      const lifecycle = previewLifecycleRef.current;
      routeChangeReloadRef.current = {
        key: lifecycle.key,
        readySequence: lifecycle.readySequence,
        styleRevision,
        ...(fixedPage && answer?.attemptId
          ? { fixedPageAttempt: { id: answer.attemptId, sourceGeneration: fixedPage.sourceGeneration } }
          : {}),
        timer: window.setTimeout(
          () => settleRouteChange(true),
          ROUTE_CHANGE_RELOAD_WAIT_MS,
        ),
      };
    };
    const leavingDeleted = routeChangeAfterLeavingRef.current;
    if (
      reused &&
      leavingDeleted !== null &&
      editorRoutePathsMatch(leavingDeleted, searchRoutePathRef.current)
    ) {
      pendingRouteChangeAnnounceRef.current = finishAnnouncement;
      return;
    }
    routeChangeAfterLeavingRef.current = null;
    finishAnnouncement();
  }, [
    previewLifecycle.key,
    previewLifecycle.readySequence,
    previewLifecycle.routeChangeId,
    previewLifecycle.routeChangePending,
    previewServer.data,
    previewServer.dataUpdatedAt,
    previewServer.errorUpdatedAt,
    previewServer.isError,
    previewServer.isFetching,
    settleRouteChange,
  ]);
  // The frame's new document (or another frame altogether) is up.
  useEffect(() => {
    const reload = routeChangeReloadRef.current;
    if (
      reload === null ||
      (previewLifecycle.key === reload.key &&
        previewLifecycle.readySequence === reload.readySequence)
    ) {
      return;
    }
    settleRouteChange(false);
  }, [previewLifecycle.key, previewLifecycle.readySequence, settleRouteChange]);
  // A recovery took a pending route change over (the frame was interrupted,
  // or reconnected for another reason): its start's answer is no longer
  // waited for, so the added page is opened by the next document that is
  // up, and given up when the preview failed instead.
  useEffect(() => {
    if (
      previewLifecycle.routeChangePending ||
      routeChangeReloadRef.current !== null ||
      routeChangeGoToRef.current === null
    ) {
      return;
    }
    const owed = interruptedRouteChangeGoTo(previewLifecycle);
    if (owed === "wait") return;
    routeChangeStartRef.current = null;
    if (owed === "drop") {
      pageOpTimingRef.current = null;
      routeChangeGoToRef.current = null;
      return;
    }
    settleRouteChange(false);
  }, [previewLifecycle, settleRouteChange]);
  useEffect(
    () => () => {
      const reload = routeChangeReloadRef.current;
      if (reload) window.clearTimeout(reload.timer);
      if (routeChangeLeaveTimerRef.current !== null) {
        window.clearTimeout(routeChangeLeaveTimerRef.current);
        routeChangeLeaveTimerRef.current = null;
      }
    },
    [],
  );
  /**
   * Tells the preview a page was added or deleted. `goTo` is the added page:
   * the editor opens it once the preview has a document that knows it. One
   * page is owed at a time: a second add while the first is still pending
   * opens only the last page added.
   */
  const notifyPreviewOfRouteChange = useCallback((goTo: string | null) => {
    const answer = previewServerDataRef.current;
    const reload = routeChangeReloadRef.current;
    if (reload) window.clearTimeout(reload.timer);
    routeChangeReloadRef.current = null;
    pendingRouteChangeAnnounceRef.current = null;
    if (
      answer?.success === true &&
      previewKeepsFrameAcrossRouteChange(answer.data) &&
      routeChangeKeepsFrame(previewLifecycleRef.current)
    ) {
      routeChangeGoToRef.current = goTo;
      dispatchPreviewLifecycle({ type: "route-change" });
      return;
    }
    routeChangeGoToRef.current = null;
    dispatchPreviewLifecycle({ type: "manual-recovery" });
    if (goTo !== null) setPendingRoutePath(goTo);
  }, []);
  // A deleted page the frame is showing: the start runs immediately in
  // parallel with leaving the page, while the frame announcement waits until
  // the editor has left that page (below) or this timeout fires.
  useEffect(() => {
    const leaving = routeChangeAfterLeavingRef.current;
    if (leaving === null || editorRoutePathsMatch(leaving, search.routePath)) {
      return;
    }
    routeChangeAfterLeavingRef.current = null;
    if (routeChangeLeaveTimerRef.current !== null) {
      window.clearTimeout(routeChangeLeaveTimerRef.current);
      routeChangeLeaveTimerRef.current = null;
    }
    const pendingAnnounce = pendingRouteChangeAnnounceRef.current;
    pendingRouteChangeAnnounceRef.current = null;
    pendingAnnounce?.();
  }, [search.routePath]);
  const unsupportedBridgeFailedRef = useRef(false);

  // Every serving report this tab gets, by the instance it named: the start
  // that laid out the frame on screen, and each check below. A report that
  // names no instance (a container) is not kept: it is never any frame's.
  const rememberServing = useCallback((serving: PreviewServing | null) => {
    if (!serving?.instance) return;
    const seen = servingByInstanceRef.current;
    const id = formatPreviewServedInstance(serving.instance);
    seen.delete(id);
    seen.set(id, serving.bridge);
    while (seen.size > 8) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }, []);
  useEffect(() => {
    rememberServing(
      previewServer.data?.success === true
        ? parsePreviewServing(
            (previewServer.data.data as { servingBridge?: unknown })
              .servingBridge,
          )
        : null,
    );
  }, [previewServer.data, rememberServing]);

  useEffect(() => {
    if (!inspectorComposing && !inlineEditOpen) {
      const pending = deferredUnsupportedRefreshRef.current;
      if (pending) {
        const frame = previewFrameRecordRef.current;
        const ack = "section-presentation-ack-v1";
        if (
          frame !== null &&
          frame === pending.record &&
          frame.previewKey === pending.previewKey &&
          frame.readyRound === pending.readyRound &&
          previewKeyRef.current === pending.previewKey &&
          !frame.capabilities.has(ack)
        ) {
          deferredUnsupportedRefreshRef.current = null;
          pending.run();
        } else {
          // Decided for a round no longer on screen, or one that can now
          // acknowledge: its answer is not this frame's. A frame still unable
          // to acknowledge, which no check decided for, is offered the
          // manual reload. Not having run, it does not use up the one
          // refresh for its build: a later round can still get it.
          dropDeferredUnsupportedRefresh();
          console.info(
            "[preview-bridge] held refresh dropped: the frame round it was decided for is no longer on screen or can acknowledge",
          );
          if (
            frame !== null &&
            frame.previewKey === previewKeyRef.current &&
            !frame.capabilities.has(ack)
          ) {
            unsupportedBridgeFailedRef.current = true;
            setUnsupportedRefreshFailed(true);
            setPresentationUnconfirmable(true);
          }
        }
      }
    }
  }, [dropDeferredUnsupportedRefresh, inlineEditOpen, inspectorComposing]);

  useEffect(() => {
    const record = previewFrameRecordRef.current;
    if (!previewKey || !record || record.previewKey !== previewKey) {
      return;
    }
    if (record.capabilities.has("section-presentation-ack-v1")) {
      const refreshedOn = unsupportedRefreshServingRef.current;
      if (unsupportedBridgeReloadingRef.current && refreshedOn) {
        // Which instance served the refreshed frame decides nothing: writes
        // wait for this frame's own acknowledgement, as any frame's do. It
        // is said, so a frame served by another instance than the one that
        // answered is not taken for the refresh it was meant to be.
        const served = record.servedInstance;
        const answered = refreshedOn.instance
          ? formatPreviewServedInstance(refreshedOn.instance)
          : null;
        const frameInstance =
          served?.kind === "known"
            ? formatPreviewServedInstance(served.instance)
            : null;
        if (answered === null) {
          console.info(
            "[preview-bridge] refreshed frame can acknowledge; the service named no instance, so which one served it is unknown",
          );
        } else if (frameInstance !== answered) {
          console.info(
            `[preview-bridge] refreshed frame served by ${frameInstance ?? served?.kind ?? "an unnamed instance"}, not ${answered} that answered; not refreshing again`,
          );
        }
      }
      unsupportedRefreshServingRef.current = null;
      unsupportedBridgeReloadingRef.current = false;
      unsupportedBridgeFailedRef.current = false;
      dropDeferredUnsupportedRefresh();
      setUnsupportedRefreshFailed(false);
      setPresentationUnconfirmable(false);
      return;
    }

    if (unsupportedBridgeReloadingRef.current) {
      console.info(
        "[preview-bridge] refreshed frame still cannot acknowledge: stopped",
      );
      unsupportedRefreshServingRef.current = null;
      unsupportedBridgeReloadingRef.current = false;
      unsupportedBridgeFailedRef.current = true;
      setUnsupportedRefreshFailed(true);
      setPresentationUnconfirmable(true);
      return;
    }

    if (deferredUnsupportedRefreshRef.current) {
      return;
    }

    // The one refresh is per serving build, read from what the service says
    // it laid out, never from the fingerprint: a Theme save moves that and
    // leaves the bridge as it was.
    const serverData = previewServerDataRef.current?.success
      ? previewServerDataRef.current.data
      : null;
    const baseScope = previewUrlRef.current ?? previewKey;
    const knownServing = parsePreviewServing(
      (serverData as { servingBridge?: unknown } | null)?.servingBridge,
    );

    if (
      knownServing &&
      unsupportedBridgeAttemptedRef.current.has(
        `${baseScope}::${knownServing.bridge.buildId}`,
      )
    ) {
      if (unsupportedBridgeFailedRef.current) {
        setUnsupportedRefreshFailed(true);
        setPresentationUnconfirmable(true);
        return;
      }
      setPresentationUnconfirmable(false);
      setUnsupportedRefreshFailed(false);
      const round = record.readyRound;
      const timer = setTimeout(() => {
        const now = previewFrameRecordRef.current;
        if (
          now &&
          now.previewKey === previewKeyRef.current &&
          now.readyRound === round &&
          !now.capabilities.has("section-presentation-ack-v1")
        ) {
          unsupportedBridgeFailedRef.current = true;
          setUnsupportedRefreshFailed(true);
          setPresentationUnconfirmable(true);
        }
      }, PREVIEW_PRESENTATION_UNCONFIRMABLE_AFTER_MS);
      return () => clearTimeout(timer);
    }

    // One question at a time for a frame: its answer decides for whatever
    // round is on screen when it comes.
    if (unsupportedBridgeCheckRef.current?.previewKey === previewKey) return;

    setPresentationUnconfirmable(false);
    setUnsupportedRefreshFailed(false);
    unsupportedBridgeFailedRef.current = false;
    unsupportedBridgeCheckRef.current = {
      previewKey,
      readyRound: record.readyRound,
    };
    const checkedPreviewKey = previewKey;
    const storefrontId = context.storefront.id;
    const themeId = context.theme.id;
    const settleCheck = () => {
      if (unsupportedBridgeCheckRef.current?.previewKey === checkedPreviewKey) {
        unsupportedBridgeCheckRef.current = null;
      }
    };
    const stop = (line: string) => {
      console.info(line);
      unsupportedBridgeFailedRef.current = true;
      setUnsupportedRefreshFailed(true);
      setPresentationUnconfirmable(true);
    };
    void startThemePreviewServer({
      data: { storefrontId, themeId },
    }).then(
      (result) => {
        settleCheck();
        if (previewKeyRef.current !== checkedPreviewKey) return;
        const frame = previewFrameRecordRef.current;
        if (
          !frame ||
          frame.previewKey !== checkedPreviewKey ||
          frame.capabilities.has("section-presentation-ack-v1")
        ) {
          return;
        }
        // Refreshed only when the service now serving says, in its own
        // report, that its bridge acknowledges, and what served this frame
        // is unknown. A frame on that very instance, or on one known to
        // have served another build, is not refreshed: the old frame says
        // what it is, and a refresh would not change it. The capability
        // unlocks nothing; only the new frame's own acknowledgement does.
        const nextData = result?.success ? result.data : null;
        const current = parsePreviewServing(
          (nextData as { servingBridge?: unknown } | null)?.servingBridge,
        );
        const previous = previousPreviewBridgeVersion(
          frame.servedInstance,
          current,
          servingByInstanceRef.current,
        );
        rememberServing(current);
        const supports =
          current?.bridge.capabilities.includes(
            "section-presentation-ack-v1",
          ) ?? false;
        const serving =
          current === null ? "unknown" : supports ? "supports" : "does not";
        if (!current || !supports || previous !== "unknown") {
          stop(
            `[preview-bridge] frame cannot acknowledge; serving ${serving}, previous version ${previous}: not refreshing`,
          );
          return;
        }
        const attemptKey = `${baseScope}::${current.bridge.buildId}`;
        if (unsupportedBridgeAttemptedRef.current.has(attemptKey)) {
          stop(
            "[preview-bridge] frame cannot acknowledge; already refreshed once for this serving build: not refreshing",
          );
          return;
        }
        unsupportedBridgeAttemptedRef.current.add(attemptKey);
        console.info(
          `[preview-bridge] frame cannot acknowledge; serving supports, previous version unknown: refreshing once for build ${current.bridge.buildId.slice(0, 12)}`,
        );
        const runReload = () => {
          queryClient.setQueryData(
            themePreviewServerQueries.forTheme(storefrontId, themeId).queryKey,
            result,
          );
          unsupportedRefreshServingRef.current = current;
          unsupportedBridgeReloadingRef.current = true;
          setPreviewRevision((revision) => revision + 1);
        };
        if (inspectorComposingRef.current || inlineEditOpenRef.current) {
          deferredUnsupportedRefreshRef.current = {
            previewKey: checkedPreviewKey,
            readyRound: frame.readyRound,
            record: frame,
            attemptKey,
            run: runReload,
          };
        } else {
          runReload();
        }
      },
      () => {
        settleCheck();
        if (previewKeyRef.current !== checkedPreviewKey) return;
        stop(
          "[preview-bridge] frame cannot acknowledge; asking what is serving failed: not refreshing",
        );
      },
    );
  }, [
    previewKey,
    frameRecordSequence,
    context.storefront.id,
    context.theme.id,
    dropDeferredUnsupportedRefresh,
    queryClient,
    rememberServing,
  ]);
  const previewFrameReady =
    previewLifecycle.key && previewLifecycle.readySequence > 0
      ? {
          key: previewLifecycle.key,
          sequence: previewLifecycle.readySequence,
        }
      : null;
  const previewLifecycleStatus = livePreviewLifecycleLabel(
    previewLifecycle.phase,
  );
  const isPreviewLoading = Boolean(
    activeTemplate &&
    previewLifecycle.phase !== "ready" &&
    previewLifecycle.phase !== "failed" &&
    previewLifecycle.phase !== "theme-error",
  );
  const previewFrameHeight =
    previewContentSize?.key === previewKey
      ? previewContentSize.height
      : previewDefaultHeights[search.viewport];
  const ActiveViewportIcon =
    viewportOptions.find((option) => option.value === search.viewport)?.icon ??
    Monitor;

  const [editorMode, setEditorMode] = useState<"design" | "code">("design");
  // Read by callbacks that must not be rebuilt on every mode change.
  const editorModeRef = useRef(editorMode);
  editorModeRef.current = editorMode;
  const [shouldPreloadCodeWorkspace, setShouldPreloadCodeWorkspace] =
    useState(false);
  const [previewMode, setPreviewMode] = useState<"live" | "build">("live");

  /**
   * Leaves the compiled build and returns to the editor.
   *
   * Stable so the shared Escape hook does not rebind on every render.
   */
  const returnToLivePreview = useCallback(() => {
    setPreviewMode((mode) => (mode === "build" ? "live" : mode));
    setReleasePreview(null);
  }, []);

  // Esc closes the full-screen build the same way it closes every other
  // full-screen surface in the app.
  useCloseOnEscape(returnToLivePreview);
  const isImmutableBuildPreview = previewMode === "build";
  const [activeBuildPreview, setActiveBuildPreview] =
    useState<StorefrontThemeBuildDTO | null>(null);
  const [activeBuildSourceGeneration, setActiveBuildSourceGeneration] =
    useState<number | null>(null);
  const [activePreviewToken, setActivePreviewToken] = useState<string | null>(
    null,
  );
  /**
   * The isolated Build Preview's address (`bp-<token>.<preview host>`), when
   * this environment can run one: the build's own Worker, on a host of its
   * own. Without it the static `/preview-build/` page is shown instead. Kept
   * with the build it was opened for, so a later build shown here (a failed
   * one, say) can never be framed with an earlier build's address.
   */
  const [isolatedPreview, setIsolatedPreview] = useState<{
    buildId: string;
    url: string;
  } | null>(null);
  const activeIsolatedPreviewUrl =
    isolatedPreview && isolatedPreview.buildId === activeBuildPreview?.id
      ? isolatedPreview.url
      : null;
  const isolatedPreviewSecurity = activeIsolatedPreviewUrl
    ? resolveLivePreviewSecurity({
        editorOrigin: context.previewChannel?.editorOrigin ?? "",
        configuredPreviewOrigin: activeIsolatedPreviewUrl,
        executionMode: "user-code",
      })
    : null;
  const releasePreviewSecurity = releasePreview
    ? resolveLivePreviewSecurity({
        editorOrigin: context.previewChannel?.editorOrigin ?? "",
        configuredPreviewOrigin: releasePreview.url,
        executionMode: "user-code",
      })
    : null;
  const [isBuildPending, setIsBuildPending] = useState(false);
  /**
   * True only for a build that publishing started for itself.
   *
   * Separate from `isBuildPending` because the Publish button must report the
   * publish it was asked for, not any build that happens to be running.
   */
  const [isPublishBuilding, setIsPublishBuilding] = useState(false);
  const { buildOwnsRun: isOwnBuildPending } = resolveBuildRunOwnership({
    isBuildPending,
    isPublishBuilding,
  });
  const [isPublishNoteOpen, setIsPublishNoteOpen] = useState(false);
  const [publishNote, setPublishNote] = useState("");
  /**
   * Stops waiting on a build, and on an explicit cancel also stops the build.
   *
   * Unmounting only abandons the wait: leaving the editor is not a decision
   * about the build. A cancel additionally asks the server to claim the build
   * and destroy its Sandbox, so the work actually ends instead of running on
   * and competing with the next build.
   */
  const buildWaitAbortRef = useRef<AbortController | null>(null);
  const buildIdRef = useRef<string | null>(null);
  const abortBuildWait = useCallback((reason: "user" | "unmount") => {
    const controller = buildWaitAbortRef.current;
    if (!controller || controller.signal.aborted) return;
    controller.abort(reason);
  }, []);

  useEffect(
    () => () => abortBuildWait("unmount"),
    [abortBuildWait, context.storefront.id, context.theme.id],
  );

  const handleCancelBuild = useCallback(async () => {
    const buildId = buildIdRef.current;
    abortBuildWait("user");
    if (!buildId) return;
    try {
      const result = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          cancelThemeBuild({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              buildId,
            },
          }),
      );
      if (!result.success) {
        toast.error(result.message || "Failed to cancel the build.");
        return;
      }
      toast.success(result.message ?? "Theme build cancelled");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to cancel the build.",
      );
    }
  }, [abortBuildWait, context.storefront.id, context.theme.id]);
  const [isReleaseHistoryOpen, setIsReleaseHistoryOpen] = useState(false);
  const releaseHistoryTriggerRef = useRef<HTMLButtonElement>(null);
  const [buildDiagnostics, setBuildDiagnostics] = useState<unknown>(null);

  const [activeCodeFilePath, setActiveCodeFilePath] = useState<
    string | undefined
  >();
  const [jumpLocation, setJumpLocation] = useState<
    { filePath: string; line?: number; column?: number } | undefined
  >();

  const handleJumpToCode = useCallback(
    (filePath?: string, line?: number, column?: number) => {
      if (filePath) {
        setActiveCodeFilePath(filePath);
        setJumpLocation({ filePath, line, column });
      }
      setEditorMode("code");
    },
    [],
  );

  /**
   * Selection the side panels may act on.
   *
   * Build Preview shows an immutable artifact: its iframe carries no editor
   * channel, so nothing in it can be selected, and the workspace source it was
   * built from may already have moved on. Presenting a stale Live selection
   * there would let the panels edit source that does not correspond to what is
   * on screen. The selection is kept in state, so switching back to Live
   * restores it.
   */
  const [activeSelection, setActiveSelection] =
    useState<EditorSelectionDescriptor | null>(null);
  /**
   * The shell owns selection identity for both side panels. The iframe only
   * confirms the same target with computed-style data; it is never allowed to
   * replace a newer sidebar intent with an older section-level response.
   */
  const editableSelection = isImmutableBuildPreview ? null : activeSelection;
  /**
   * The last inline style preview is already painted in the iframe. When its
   * source patch commits, the iframe can compile the new CSS without asking
   * React to rebuild the entire Theme tree. Empty values are excluded because
   * removing an old utility requires the source render to remove its class.
   */
  const pendingSelectionStyleRef = useRef<{
    selectionKey: string;
    targetElement: string;
    styles: Record<string, string>;
  } | null>(null);
  const [activeComputedStyleRevision, setActiveComputedStyleRevision] =
    useState(0);
  const latestStyleRevisionRef = useRef(0);
  const latestAppliedStyleRevisionRef = useRef(0);
  const [monacoDirtyFiles, setMonacoDirtyFiles] = useState<string[]>([]);
  const [isFlushingCodeChanges, setIsFlushingCodeChanges] = useState(false);
  const editorCodeWorkspaceRef = useRef<EditorCodeWorkspaceHandle>(null);
  // The Command Palette opens the same Starter upgrade review as the notice,
  // also when no notice is shown.
  const [starterReviewRequest, setStarterReviewRequest] = useState(0);
  const requestStarterReview = useCallback(
    () => setStarterReviewRequest((current) => current + 1),
    [],
  );

  const themeFilesQuery = useQuery({
    ...storefrontThemeFileQueries.tree(context.storefront.id, context.theme.id),
  });
  const refetchThemeFiles = themeFilesQuery.refetch;
  const retryLivePreview = useCallback(() => {
    void refetchThemeFiles();
    dispatchPreviewLifecycle({ type: "manual-recovery" });
  }, [refetchThemeFiles]);
  const themeFiles = themeFilesQuery.data?.files ?? EMPTY_THEME_FILES;
  const themeTree = themeFilesQuery.data?.tree ?? EMPTY_THEME_TREE;
  type ThemeFilesTreeQueryData = NonNullable<typeof themeFilesQuery.data>;
  const starterInitAttemptRef = useRef<string | null>(null);
  const starterInitMutation = useMutation({
    mutationFn: async () => {
      const result = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          initStorefrontStarterTheme({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
            },
          }),
      );
      // The code is kept: a refusal for the preview runtime has a next step
      // of its own (`EditorStarterInitNextStep`), not just a toast.
      if (!result.success) throw new StarterInitError(result.message, result.error);
      return result.data;
    },
    onSuccess: async (data) => {
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(data.sourceGeneration, {
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
        });
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(
          context.storefront.id,
          context.theme.id,
        ).queryKey,
      });
      setPreviewRevision((revision) => revision + 1);
    },
    onError: (error) => {
      if (isStarterInitStartRequired(error)) return;
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to initialize theme source workspace",
      );
    },
  });

  useEffect(() => {
    if (!themeFilesQuery.isSuccess || themeFiles.length > 0) return;
    const workspaceKey = `${context.storefront.id}:${context.theme.id}`;
    if (starterInitAttemptRef.current === workspaceKey) return;
    starterInitAttemptRef.current = workspaceKey;
    starterInitMutation.mutate();
  }, [
    context.storefront.id,
    context.theme.id,
    starterInitMutation,
    themeFiles.length,
    themeFilesQuery.isSuccess,
  ]);

  useEffect(() => {
    if (!previewKey || !themeFilesQuery.isError) return;
    dispatchPreviewLifecycle({
      type: "source-failed",
      key: previewKey,
      message:
        "Live Preview could not load the Theme source. Apply the latest database migration, then retry Preview.",
    });
  }, [previewKey, themeFilesQuery.isError]);

  const workspaceFiles = useThemeWorkspaceStore((state) => state.files);
  const activeWorkspaceKey = useThemeWorkspaceStore(
    (state) => state.activeWorkspaceKey,
  );
  const setActiveWorkspace = useThemeWorkspaceStore(
    (state) => state.setActiveWorkspace,
  );
  const hydrateWorkspace = useThemeWorkspaceStore(
    (state) => state.hydrateFromQuery,
  );
  const updateWorkspaceLocal = useThemeWorkspaceStore(
    (state) => state.updateLocalContent,
  );
  const markWorkspaceDebouncing = useThemeWorkspaceStore(
    (state) => state.markDebouncing,
  );
  const markWorkspaceSaving = useThemeWorkspaceStore(
    (state) => state.markSaving,
  );
  const markWorkspaceSaved = useThemeWorkspaceStore((state) => state.markSaved);
  const discardWorkspaceLocal = useThemeWorkspaceStore(
    (state) => state.discardLocalChanges,
  );
  const markWorkspaceError = useThemeWorkspaceStore((state) => state.markError);
  const markWorkspaceConflict = useThemeWorkspaceStore(
    (state) => state.markConflict,
  );
  const resolveWorkspaceConflict = useThemeWorkspaceStore(
    (state) => state.resolveConflict,
  );

  const workspaceScope = useMemo(
    () => ({
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    }),
    [context.storefront.id, context.theme.id],
  );
  const [pageSourceFloor, setPageSourceFloor] = useState<{
    scope: typeof workspaceScope;
    generation: number;
    addedRoute: string | null;
  } | null>(null);
  const requirePageSource = useCallback(
    (generation: number, addedRoute: string | null) => {
      setPageSourceFloor((previous) =>
        previous?.scope === workspaceScope && previous.generation > generation
          ? previous
          : { scope: workspaceScope, generation, addedRoute },
      );
    },
    [workspaceScope],
  );
  // A route mutation can start the preview from its committed workspace while
  // the editor reads back its file list. A frame that answers first must never
  // receive files (or a source ticket) from the editor's previous generation.
  const [hydratedPageSource, setHydratedPageSource] =
    useState<ThemeFilesTreeQueryData["files"] | null>(null);
  const pageSourceGeneration =
    pageSourceFloor?.scope === workspaceScope ? pageSourceFloor.generation : null;
  const awaitingPageSource =
    pageSourceGeneration !== null &&
    ((themeFilesQuery.data?.sourceGeneration ?? -1) < pageSourceGeneration ||
      hydratedPageSource !== themeFilesQuery.data?.files);
  const unsavedWorkspaceFileCount = useThemeWorkspaceStore(
    (state) => state.getDirtyFiles(workspaceScope).length,
  );

  // Package requests must be tied to the exact source snapshot that was
  // successfully built.  Once source files move on (or a conflict/error is
  // present), fail closed until the user saves and builds a fresh preview.
  const dependencySourceRevisionId = useMemo(() => {
    if (
      !activeBuildPreview ||
      activeBuildPreview.status !== "succeeded" ||
      activeBuildSourceGeneration === null ||
      monacoDirtyFiles.length > 0
    ) {
      return undefined;
    }
    const workspace = useThemeWorkspaceStore.getState();
    if (
      activeBuildSourceGeneration !==
        workspace.getBaseSourceGeneration(workspaceScope) ||
      workspace.hasUnsavedEdits(workspaceScope) ||
      workspace.hasActiveConflictsOrErrors(workspaceScope)
    ) {
      return undefined;
    }
    return activeBuildPreview.sourceRevisionId;
  }, [
    activeBuildPreview,
    activeBuildSourceGeneration,
    monacoDirtyFiles.length,
    workspaceScope,
    workspaceFiles,
  ]);

  useEffect(() => {
    setActiveWorkspace(context.storefront.id, context.theme.id);
  }, [context.storefront.id, context.theme.id, setActiveWorkspace]);

  useEffect(() => {
    if (themeFilesQuery.data?.files) {
      hydrateWorkspace(
        context.storefront.id,
        context.theme.id,
        themeFilesQuery.data.files,
        themeFilesQuery.data.sourceGeneration,
        (themeFilesQuery.data.binaryFiles ?? []).map((file) => file.path),
      );
      if (pageSourceGeneration !== null) {
        // Query data may render before the workspace overlay has reconciled.
        setHydratedPageSource(themeFilesQuery.data.files);
      }
    }
  }, [
    context.storefront.id,
    context.theme.id,
    themeFilesQuery.data?.files,
    themeFilesQuery.data?.sourceGeneration,
    themeFilesQuery.data?.binaryFiles,
    hydrateWorkspace,
    pageSourceGeneration,
  ]);

  // A component's `.fields.ts` that a fresh read of the Theme no longer has —
  // deleted by another tab, or by anything else that writes the source. The
  // Inspector follows the files on its own; the canvas is marked by the
  // preview, which nobody re-marked. So the component is sent again the way
  // a deletion in this tab's Code mode sends it, re-marked from what remains.
  // Deleted in this tab, it is sent twice; the second write changes nothing.
  const previousThemeFilePathsRef = useRef<{
    themeKey: string;
    paths: ReadonlySet<string>;
  } | null>(null);
  useEffect(() => {
    const files = themeFilesQuery.data?.files;
    if (!files) return;
    const themeKey = `${context.storefront.id}:${context.theme.id}`;
    const paths = new Set(files.map((file) => file.path));
    const previous = previousThemeFilePathsRef.current;
    previousThemeFilePathsRef.current = { themeKey, paths };
    if (!previous || previous.themeKey !== themeKey) return;
    const components = new Set<string>();
    for (const path of previous.paths) {
      if (paths.has(path) || !isContentFieldsSidecarPath(path)) continue;
      const component = contentFieldsComponentPath(path, paths);
      if (component) components.add(component);
    }
    if (components.size === 0) return;
    const workspace = useThemeWorkspaceStore
      .getState()
      .getWorkspaceFiles(context.storefront.id, context.theme.id);
    const resend = files
      .filter((file) => components.has(file.path))
      .map((file) => ({
        path: file.path,
        content: workspace[file.path]?.localContent ?? file.content,
      }));
    postPreviewThemeFilesRef.current?.(resend, {
      preserveCanvasPosition: true,
      justSavedPaths: [...components],
    });
  }, [context.storefront.id, context.theme.id, themeFilesQuery.data?.files]);

  const effectiveThemeFiles = useMemo<StorefrontThemeFileDTO[]>(() => {
    const serverPaths = new Set(themeFiles.map((file) => file.path));
    return [
      ...themeFiles.map((file) => ({
        ...file,
        content: workspaceFiles[file.path]?.localContent ?? file.content,
      })),
      ...Object.values(workspaceFiles)
        .filter(
          (file) =>
            !serverPaths.has(file.path) && !isThemePublicPath(file.path),
        )
        .map((file) => ({
          id: `local:${file.path}`,
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
          path: file.path,
          content: file.localContent,
          mimeType: file.path.endsWith(".css") ? "text/css" : "text/plain",
          isEntry: false,
          version: 1,
          createdAt: "",
          updatedAt: "",
        })),
    ];
  }, [context.storefront.id, context.theme.id, themeFiles, workspaceFiles]);
  /**
   * The Theme's routes, read the way its recorded framework reads them
   * (`themeRoutesFor`; NULL is TanStack Start), never from the file shape: a
   * workspace can hold both Start's and Astro's. Read-only on any framework
   * (D2); what may be written stays with Core. A framework the editor does
   * not know has no routes here.
   */
  const themeRouteRegistry = useMemo<ThemeRouteRegistry>(() => {
    const read = themeRoutesFor(context.theme.framework, effectiveThemeFiles);
    return read.ok
      ? read.registry
      : { valid: false, routes: [], diagnostics: [] };
  }, [context.theme.framework, effectiveThemeFiles]);
  /**
   * How the preview moves between pages, from the recorded framework
   * (theme-preview-navigation.ts). `document` (Astro): a page switch loads
   * another document in the frame, and nothing from the frame is taken until
   * that document has answered for the page asked for. Never inferred from a
   * missing router: a Start Theme without one keeps its one page.
   */
  const documentNavigation =
    previewNavigationFor(context.theme.framework) === "document";
  const documentNavigationRef = useRef(documentNavigation);
  documentNavigationRef.current = documentNavigation;
  const [documentNavigationState, dispatchDocumentNavigation] = useReducer(
    reducePreviewDocumentNavigation,
    initialPreviewDocumentNavigationState,
  );
  /**
   * The route-owned page the address names, when the Theme's saved source has
   * no such page (`routePageInThemeSource`, the rule a publish also seals by).
   * A page deleted in Code keeps its Document, and an address can still name
   * it (by id, or by path): the editor says so and offers Home, and Publish
   * refuses. Judged only once the Theme's files are read.
   */
  const missingRoutePage = useMemo(() => {
    if (
      themeFilesQuery.data === undefined ||
      // A page switch (a Code rename among them) is still settling.
      pendingRoutePath !== null ||
      !search.routePath ||
      !routeOwnsDocument(search.routePath)
    ) {
      return null;
    }
    const page = routePageInThemeSource(
      context.theme.framework,
      effectiveThemeFiles,
      search.routePath,
    );
    // A registry with errors says nothing either way: no claim the page is
    // gone (a publish still refuses it, against the revision it seals).
    return page.ok || page.unknown ? null : { routePath: search.routePath };
  }, [
    context.theme.framework,
    effectiveThemeFiles,
    pendingRoutePath,
    search.routePath,
    themeFilesQuery.data,
  ]);
  /**
   * The document this page may use (`editorPageDocument`): the one rule for
   * what a publish and a build prepare, seal and send, for what the publish
   * state and its confirmation are read from, and (without the page-missing
   * half) for the id the address carries. `none` when the loaded template is
   * only borrowed (Home of a Theme with no `index` document) or the Theme's
   * source no longer has the page: nothing of it is then written, prepared,
   * sealed or published, and a build is of the source alone.
   */
  const pageDocument = useMemo(
    () =>
      editorPageDocument(
        activeTemplate,
        {
          routePath: search.routePath,
          template: search.template,
          templateId: search.templateId,
        },
        { pageMissing: missingRoutePage !== null },
      ),
    [
      activeTemplate,
      missingRoutePage,
      search.routePath,
      search.template,
      search.templateId,
    ],
  );
  /** The page's own document, when it has one. */
  const pageOwnTemplate =
    pageDocument.kind === "document" ? pageDocument.template : undefined;
  /** Why this page cannot be published, or null when it can. */
  const publishUnavailableReason =
    pageDocument.kind !== "none"
      ? null
      : pageDocument.reason === "page-missing"
        ? `${missingRoutePage?.routePath ?? "This page"} is not a page of this Theme. Go back to Home, or restore the page in Code mode.`
        : "this page has no content of its own yet. Edit a section on it first.";
  // Checked when the confirmation opens, so broken images are named before
  // the release goes live rather than after. Of the page's own document
  // only: a borrowed one's images are not this page's, and a route whose
  // document does not exist yet has none to check.
  const publishMediaCheckResult = useQuery({
    ...publishMediaCheckQuery({
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
      templateId: pageOwnTemplate?.id ?? "",
    }),
    enabled: isPublishNoteOpen && Boolean(pageOwnTemplate?.id),
  });
  const publishMediaCheck: PublishMediaCheckState = pageOwnTemplate
    ? publishMediaCheckState(publishMediaCheckResult)
    : { status: "done", brokenImages: [] };
  const publishConfirm = publishConfirmation(publishMediaCheck);
  /** For the preview message handler, which is not rebuilt for it. */
  const themeRouteRegistryRef = useRef(themeRouteRegistry);
  themeRouteRegistryRef.current = themeRouteRegistry;
  /** The files an Astro canvas location is checked against; see below. */
  const effectiveThemeFilesRef = useRef(effectiveThemeFiles);
  effectiveThemeFilesRef.current = effectiveThemeFiles;
  const handleJumpToCodeRef = useRef(handleJumpToCode);
  handleJumpToCodeRef.current = handleJumpToCode;
  /**
   * Whether this Theme's preview is proven to be one document; null until
   * the Theme's files are read.
   *
   * Proven only for a Theme recorded as TanStack Start (`framework`, NULL
   * reading as TanStack Start: `StorefrontThemeEditorDTO`), whose preview is
   * planned by `createThemeBuildBootstrap`, and whose source has no router
   * (`readRouterFramework`, the function that bootstrap decides with): the
   * generated entry then mounts the one entry component and nothing else,
   * with no router to show another page. Such a frame never names a page.
   * Any other framework — Astro navigates page to page as documents — or a
   * framework the editor does not know is not proven, and a frame of it that
   * names no page is never taken as the editor's.
   */
  const previewIsSingleDocument = useMemo(
    () =>
      themeFilesQuery.data
        ? (context.theme.framework ?? "tanstack-start") === "tanstack-start" &&
          readRouterFramework(effectiveThemeFiles) !== "tanstack-start"
        : null,
    [context.theme.framework, effectiveThemeFiles, themeFilesQuery.data],
  );
  const previewIsSingleDocumentRef = useRef(previewIsSingleDocument);
  previewIsSingleDocumentRef.current = previewIsSingleDocument;
  /**
   * The canvas is not available at all for a Theme recorded with another
   * framework than TanStack Start (NULL reads as TanStack Start): Astro, or
   * one the editor does not know. Its frame names no page and its preview is
   * not proven one document, so what the canvas sends is never taken.
   */
  const canvasUnavailableForFramework =
    (context.theme.framework ?? "tanstack-start") !== "tanstack-start";
  const canvasUnavailableForFrameworkRef = useRef(false);
  canvasUnavailableForFrameworkRef.current = canvasUnavailableForFramework;
  /**
   * Pages and sections are TanStack Start structure: route files and their
   * `content()` slots. On another framework the stored Document sections are
   * not proven against anything it renders, and Core refuses every Design
   * write (`designWritesUnavailableReason`), so the panel offers none of it.
   */
  const sectionsUnavailableForFramework =
    (context.theme.framework ?? "tanstack-start") !== "tanstack-start";
  // Parse every source route once per workspace revision. Route switching then
  // reads from this derived cache instead of waiting for a second render or a
  // preview round-trip to rebuild the left-hand tree.
  const themeRouteStructureCache = useMemo(() => {
    const cache = new Map<
      string,
      ReturnType<typeof deriveThemeRouteSections>
    >();
    for (const route of themeRouteRegistry.routes) {
      if (route.kind !== "route" || isThemeEndpointRoute(route)) continue;
      cache.set(
        route.sourcePath,
        // `content()` slots are Start structure, read by parsing the route as
        // TSX. Another framework's page is never parsed so: it has none here.
        sectionsUnavailableForFramework
          ? NO_ROUTE_STRUCTURE
          : deriveThemeRouteSections(effectiveThemeFiles, route.sourcePath),
      );
    }
    return cache;
  }, [
    effectiveThemeFiles,
    sectionsUnavailableForFramework,
    themeRouteRegistry.routes,
  ]);
  const handlePrefetchThemeRoute = useCallback(
    (route: ThemeRouteRecord) => {
      // The editor and preview loaders already hydrate these queries in
      // parallel. ensureQueryData is intentionally used here so hover/focus
      // never forces a refetch of a fresh workspace; this is an intent signal
      // for future route-specific data loaders as well.
      void queryClient
        .ensureQueryData(
          storefrontThemeQueries.detail(
            context.storefront.id,
            context.theme.id,
          ),
        )
        .catch(() => undefined);
      void queryClient
        .ensureQueryData(
          storefrontThemeFileQueries.tree(
            context.storefront.id,
            context.theme.id,
          ),
        )
        .catch(() => undefined);
      // Touch the derived entry so this callback remains useful even when the
      // route is not yet the active one. The map is populated synchronously
      // above and therefore does not trigger a render or a loading state.
      void themeRouteStructureCache.get(route.sourcePath);
    },
    [
      context.storefront.id,
      context.theme.id,
      queryClient,
      themeRouteStructureCache,
    ],
  );
  const activeThemeRoute = useMemo(() => {
    if (!activeTemplate) return null;
    if (search.routePath) {
      const route = themeRouteRegistry.routes.find(
        (candidate) =>
          candidate.kind === "route" && candidate.path === search.routePath,
      );
      if (route) return route;
    }
    const prefix =
      activeTemplate.type === "index"
        ? "/"
        : activeTemplate.type === "product"
          ? "/products/"
          : activeTemplate.type === "collection"
            ? "/collections/"
            : activeTemplate.type === "page"
              ? "/pages/"
              : activeTemplate.type === "blog"
                ? "/blogs/"
                : null;
    if (!prefix) return null;
    return (
      themeRouteRegistry.routes.find(
        (route) =>
          route.kind === "route" &&
          (prefix === "/" ? route.path === "/" : route.path.startsWith(prefix)),
      ) ?? null
    );
  }, [activeTemplate, search.routePath, themeRouteRegistry.routes]);
  const pendingThemeRoute = useMemo(
    () =>
      pendingRoutePath
        ? (themeRouteRegistry.routes.find(
            (route) =>
              route.kind === "route" && route.path === pendingRoutePath,
          ) ?? null)
        : null,
    [pendingRoutePath, themeRouteRegistry.routes],
  );

  // A Code Mode route rename updates the source tree asynchronously. Wait for
  // the new route to be present in the registry before changing the editor URL
  // so the preview never receives a pathname that its current files cannot
  // resolve.
  useEffect(() => {
    if (
      !pendingRoutePath ||
      editorRoutePathsMatch(pendingRoutePath, search.routePath) ||
      // Already on its way there. `search` changes only once the router has
      // loaded the new location; asking again before then restarts that load.
      editorRoutePathsMatch(
        pendingRoutePath,
        navigatingRoutePath ?? search.routePath,
      ) ||
      !pendingThemeRoute ||
      (awaitingPageSource && pendingRoutePath === pageSourceFloor?.addedRoute)
    ) {
      return;
    }
    // The editor context is fetched per template, so the URL always needs a
    // valid id even for a route that has no template of its own. Borrow one
    // to keep the editor loading; `editorPageDocument` is what stops the
    // panel presenting it as this page's content.
    const routeTemplate =
      templateForRoute(context.templates, pendingRoutePath) ??
      borrowableTemplate(context.templates, activeTemplate);
    if (!routeTemplate) return;
    // W1 change 3: a switch the frame started is checked here, where the
    // editor actually navigates, not only when the frame reported: an edit
    // may have become unsaved since. Read only; nothing is sent from here.
    const follow = frameFollowRef.current;
    if (follow !== null && editorRoutePathsMatch(follow, pendingRoutePath)) {
      const confirmed = frameFollowConfirmedRef.current;
      frameFollowConfirmedRef.current = null;
      if (confirmed === null || !editorRoutePathsMatch(confirmed, follow)) {
        if (hasAnyUnsavedEdit()) {
          holdFrameFollow(pendingRoutePath);
          return;
        }
        frameFollowNavigationRef.current = pendingRoutePath;
      }
    }
    onSearchChange(toEditorRouteSearch(routeTemplate, pendingRoutePath));
  }, [
    activeTemplate,
    awaitingPageSource,
    context.templates,
    hasAnyUnsavedEdit,
    holdFrameFollow,
    pageSourceFloor?.addedRoute,
    navigatingRoutePath,
    onSearchChange,
    pendingRoutePath,
    pendingThemeRoute,
    search.routePath,
  ]);
  /**
   * Core's binding view of the Astro page the editor is on (M2 PR-D/PR-F),
   * read for the saved source generation the workspace holds: a new
   * generation is a new key. What Design may offer on the page is decided by
   * this view's status (`astroDesignPageStatus`), never by the framework's
   * name; it is a hint only, as every write is verified again by Core.
   */
  const astroBindingSourceGeneration = useThemeWorkspaceStore((state) => {
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    return Math.max(
      state.getAcceptedSourceGeneration(scope),
      state.getObservedSourceGeneration(scope),
    );
  });
  const astroBindingRoutePath =
    context.theme.framework === "astro" &&
    activeThemeRoute?.kind === "route" &&
    !isThemeEndpointRoute(activeThemeRoute)
      ? activeThemeRoute.path
      : null;
  const astroBindingsQuery = useQuery({
    ...storefrontThemeQueries.routeBindings(
      context.storefront.id,
      context.theme.id,
      astroBindingRoutePath ?? "/",
      astroBindingSourceGeneration,
    ),
    enabled:
      astroBindingRoutePath !== null &&
      Number.isSafeInteger(astroBindingSourceGeneration) &&
      astroBindingSourceGeneration >= 1,
  });
  /**
   * For the preview message handler, which is not rebuilt for it. Only a
   * read that succeeded is a view: a re-read that failed keeps the last
   * view as its data (hints review finding 4), and that view was read for
   * another document, so it is no view until a read succeeds again.
   */
  const astroBindingViewRef = useRef<AstroRouteBindingsView | null>(null);
  astroBindingViewRef.current =
    astroBindingRoutePath !== null &&
    astroBindingsQuery.status === "success" &&
    astroBindingsQuery.data?.success === true
      ? astroBindingsQuery.data.data
      : null;
  /**
   * Re-reads the view once a new document is on screen (plan v2 §5.1: the
   * reload after an Astro edit re-confirms explicitly). Not on every
   * keystroke: the key changes only with the source generation.
   */
  const refetchAstroBindingsRef = useRef<() => void>(() => {});
  refetchAstroBindingsRef.current = () => {
    // The first read is the query's own; only a later document re-reads.
    if (
      astroBindingRoutePath === null ||
      !astroBindingsQuery.isFetched ||
      astroBindingsQuery.isFetching
    ) {
      return;
    }
    void astroBindingsQuery.refetch();
  };
  /**
   * Review finding 3: a re-derive answered before the frame said which page
   * it shows waits here, as the click path does not take a click then
   * either (`frameShowsEditorPage`). One at a time: a newer ready drops it.
   */
  const astroRederiveAwaitingPageRef = useRef<{
    previewKey: string;
    readyRound: number;
    identity: string;
    settle: () => void;
  } | null>(null);
  /**
   * Settles the waiting re-derive once the page is known: on the editor's
   * page it is matched; answered from another page, the kept selection is
   * cleared without a hint (a section not on screen is not "uneditable").
   * Unknown keeps waiting. Run after every preview message.
   */
  const resumeAstroRederiveOnPageRef = useRef<() => void>(() => {});
  resumeAstroRederiveOnPageRef.current = () => {
    const parked = astroRederiveAwaitingPageRef.current;
    if (!parked) return;
    if (
      parked.previewKey !== previewKeyRef.current ||
      parked.readyRound !== previewReadyRoundRef.current
    ) {
      astroRederiveAwaitingPageRef.current = null;
      return;
    }
    if (!documentNavigationRef.current || frameShowsEditorPageRef.current()) {
      astroRederiveAwaitingPageRef.current = null;
      parked.settle();
      return;
    }
    if (!frameAnsweredRouteRequestRef.current()) return;
    astroRederiveAwaitingPageRef.current = null;
    const focus = astroDesignFocusRef.current;
    if (focus?.rederiving && focus.selection?.identity === parked.identity) {
      dispatchAstroDesignFocus({ kind: "deselected" });
    }
  };
  /**
   * Review finding 6: the bound on "Checking…" for the latest re-derive
   * (`ASTRO_SELECTION_RECHECK_TIMEOUT_MS`). A newer ready replaces it.
   */
  const astroRederiveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  useEffect(
    () => () => {
      if (astroRederiveTimerRef.current !== null) {
        clearTimeout(astroRederiveTimerRef.current);
        astroRederiveTimerRef.current = null;
      }
    },
    [],
  );
  rederiveAstroDesignFocusRef.current = (
    readyPreviewKey,
    readyRound,
    basisConfirming,
  ) => {
    astroRederiveAwaitingPageRef.current = null;
    if (astroRederiveTimerRef.current !== null) {
      clearTimeout(astroRederiveTimerRef.current);
      astroRederiveTimerRef.current = null;
    }
    const selection = astroDesignFocusRef.current?.selection ?? null;
    dispatchAstroDesignFocus({ kind: "document-replaced" });
    if (!selection) return;
    // Not answered in time (a read or confirm that never settles, a frame
    // that never says its page, or an answer dropped for a frame that never
    // became ready): fail closed as for no view. The reducer ignores this
    // once the focus is no longer this selection's re-derive.
    astroRederiveTimerRef.current = setTimeout(() => {
      astroRederiveTimerRef.current = null;
      if (astroRederiveAwaitingPageRef.current?.readyRound === readyRound) {
        astroRederiveAwaitingPageRef.current = null;
      }
      dispatchAstroDesignFocus({
        kind: "rederived",
        identity: selection.identity,
        result: { status: "checking" },
      });
    }, ASTRO_SELECTION_RECHECK_TIMEOUT_MS);
    // The view read for this document: the refetch the ready just started,
    // or the read already in flight (`cancelRefetch: false` joins it and
    // never starts a second one). A page with no view to read has none. A
    // read that failed is none either, whatever data it kept from an earlier
    // read (finding 4): that view is not this document's.
    const viewRead: Promise<AstroRouteBindingsView | null> =
      astroBindingRoutePath === null ||
      !Number.isSafeInteger(astroBindingSourceGeneration) ||
      astroBindingSourceGeneration < 1
        ? Promise.resolve(null)
        : astroBindingsQuery
            .refetch({ cancelRefetch: false })
            .then((result) =>
              result.status === "success" && result.data?.success === true
                ? result.data.data
                : null,
            );
    // A basis the ready asked Core to confirm is waited for, so the token is
    // issued on Core's answer rather than refused before it arrives.
    void Promise.all([viewRead, basisConfirming ?? Promise.resolve()])
      .then(([view]) => view)
      .catch(() => null)
      .then((view) => {
        // A later document asks again for itself.
        if (
          previewKeyRef.current !== readyPreviewKey ||
          previewReadyRoundRef.current !== readyRound
        ) {
          return;
        }
        // Matched, and its basis asked for, only on a frame that shows the
        // editor's page; until the frame says so this waits (finding 3).
        astroRederiveAwaitingPageRef.current = {
          previewKey: readyPreviewKey,
          readyRound,
          identity: selection.identity,
          settle: () => {
            if (astroRederiveTimerRef.current !== null) {
              clearTimeout(astroRederiveTimerRef.current);
              astroRederiveTimerRef.current = null;
            }
            const result = rederiveAstroDesignSelection({
              selection,
              view,
              workspaceSourceGeneration: currentContentSourceGeneration(),
              routePath: currentSearchRoutePathRef.current ?? "/",
            });
            dispatchAstroDesignFocus({
              kind: "rederived",
              identity: selection.identity,
              result,
            });
            // Only when the focus took it: a click meanwhile has its own
            // token, which this must not replace.
            if (
              result.status === "confirmed" &&
              astroDesignFocusRef.current?.selection === result
            ) {
              // Codex review P2: confirmed again in the view of the source
              // the workspace holds now, so the section's input is staged
              // at that view's source generation, as a click's is. An
              // unrelated source save keeps identity and digest but moves
              // the generation; the old baseline would refuse every input.
              if (view) {
                rememberAstroSelectionRef.current(
                  result,
                  view.sourceGeneration,
                  currentSearchRoutePathRef.current ?? "/",
                );
              }
              issueAstroBasisPresentationRef.current(result);
            }
          },
        };
        resumeAstroRederiveOnPageRef.current();
      });
  };
  /**
   * Hints review finding 5: the workspace's source generation can move on
   * after the frame's ready was answered (the store sees it later than the
   * frame). A kept selection was then matched against the old source's view
   * and nothing matched it again in the new one. Any change of generation
   * matches it again, in the view read for the source the workspace now
   * holds, on the frame shown now.
   */
  const astroRederivedSourceGenerationRef = useRef(
    astroBindingSourceGeneration,
  );
  useEffect(() => {
    const previous = astroRederivedSourceGenerationRef.current;
    astroRederivedSourceGenerationRef.current = astroBindingSourceGeneration;
    if (previous === astroBindingSourceGeneration) return;
    if (!astroDesignFocusRef.current?.selection) return;
    const previewKey = previewKeyRef.current;
    if (!previewKey) return;
    rederiveAstroDesignFocusRef.current(
      previewKey,
      previewReadyRoundRef.current,
      null,
    );
  }, [astroBindingSourceGeneration]);
  const routeStructurePending = Boolean(
    (pendingRoutePath !== null &&
      !editorRoutePathsMatch(pendingRoutePath, search.routePath) &&
      (!pendingThemeRoute ||
        !themeRouteStructureCache.has(pendingThemeRoute.sourcePath))) ||
    (search.routePath &&
      !activeThemeRoute &&
      (!themeFilesQuery.data ||
        (effectiveThemeFiles.length === 0 &&
          !starterInitMutation.isSuccess &&
          !starterInitMutation.isError))),
  );
  const activeRouteStructure = useMemo(
    () =>
      activeThemeRoute && !sectionsUnavailableForFramework
        ? (themeRouteStructureCache.get(activeThemeRoute.sourcePath) ??
          deriveThemeRouteSections(
            effectiveThemeFiles,
            activeThemeRoute.sourcePath,
          ))
        : NO_ROUTE_STRUCTURE,
    [
      activeThemeRoute,
      effectiveThemeFiles,
      sectionsUnavailableForFramework,
      themeRouteStructureCache,
    ],
  );
  const activeRouteSections = activeRouteStructure.sections;
  // A source-authored route is the structure owner even when it does not use
  // `content(...)` slots.  The editor still needs to scope the Sections panel
  // to that route; otherwise the template document's legacy sections (for
  // example Home's `hero`/`promo`) leak into every direct route such as
  // `/product`.
  const routeOwnsStructure = Boolean(
    search.routePath &&
    activeThemeRoute?.kind === "route" &&
    activeThemeRoute.path === search.routePath,
  );
  /**
   * Sections the shell declares, which every route renders inside.
   *
   * Derived from the same `content("slot")` contract a route uses, so a header
   * is a section that happens to be on every page rather than a second kind of
   * thing with its own editor.
   */
  const layoutStructure = useMemo(
    () => deriveThemeLayoutSections(effectiveThemeFiles),
    [effectiveThemeFiles],
  );
  const layoutSections = layoutStructure.sections;
  const sourceLayoutRoots = useMemo(
    () => ({
      before: layoutSections
        .filter((section) => section.layoutPlacement !== "after-page")
        .map((section) => section.slotId),
      after: layoutSections
        .filter((section) => section.layoutPlacement === "after-page")
        .map((section) => section.slotId),
    }),
    [layoutSections],
  );
  const layoutTemplate = useMemo(
    () => context.templates.find((template) => template.type === "layout"),
    [context.templates],
  );
  // Asked when the confirmation opens, from the same selection the publish
  // seals: whether the shared layout goes live with this page. The layout's
  // pending edits are committed first so they are part of the answer.
  // Never for a page that cannot be published (`pageDocument` none): the
  // question would be asked of a borrowed or deleted page's document, and
  // asking it commits the layout's queued edits for a publish that is then
  // refused. A route whose document does not exist yet asks through the
  // template the editor loaded with: the answer is about the layout alone,
  // and the server needs a template of the Theme to scope the read.
  const publishScopeLayoutId = layoutTemplate?.id;
  const publishScopeTemplateId =
    pageDocument.kind === "none"
      ? undefined
      : (pageOwnTemplate?.id ?? activeTemplate?.id);
  const publishScopeQueryResult = useQuery({
    ...publishScopeQuery(
      {
        storefrontId: context.storefront.id,
        themeId: context.theme.id,
        templateId: publishScopeTemplateId ?? "",
      },
      publishScopeLayoutId
        ? () =>
            // Content the flush holds back stops the publish itself, with
            // its own reason (`handlePublish` flushes again); here it only
            // must not hide what the server already has pending.
            flushTemplatePendingProps(publishScopeLayoutId).catch(() => {})
        : undefined,
    ),
    enabled: isPublishNoteOpen && Boolean(publishScopeTemplateId),
  });
  const publishScope = publishScopeState(publishScopeQueryResult);
  const publishScopeConfirm = publishScopeConfirmation(
    publishConfirm,
    publishScope,
  );
  /**
   * Every section this page's Document stores, whether its source shows it
   * or not. A new section must not take one of their ids.
   */
  const storedPageSections =
    activeTemplate && activeTemplate.id === pageTemplateId
      ? activeTemplate.document.sections
      : EMPTY_ROUTE_DOCUMENT.sections;
  /**
   * The route a content write to this template was made on.
   *
   * Read when the edit is queued, not when it is sent: a debounced write can
   * land after the author has moved to another page, and the server checks it
   * against the component the named route renders. The layout belongs to no
   * route, so its writes name none.
   */
  const routePathForTemplate = useCallback(
    (templateId: string): string | undefined =>
      templateId === pageTemplateId ? activeThemeRoute?.path : undefined,
    [pageTemplateId, activeThemeRoute?.path],
  );
  /**
   * What is on this page and which document stores each part.
   *
   * One derivation, read by the tree, the inspector, the write path and the
   * undo snapshot alike. Working it out separately in each of them is how they
   * came to disagree about where a header edit belongs.
   */
  const sectionModel = useMemo(
    () =>
      resolveEditorSectionModel({
        pageTemplate:
          pageTemplateId === null
            ? undefined
            : pageTemplateId === activeTemplate?.id
              ? activeTemplate
              : { id: pageTemplateId, document: EMPTY_ROUTE_DOCUMENT },
        shellTemplate: layoutTemplate,
        pageSections: activeRouteSections,
        pageUnboundSections: activeRouteStructure.unboundSections,
        pageOwnsStructure:
          activeRouteStructure.hasContentImport || routeOwnsStructure,
        shellSections: layoutSections,
        shellUnboundSections: layoutStructure.unboundSections,
      }),
    [
      activeRouteSections,
      activeRouteStructure.hasContentImport,
      activeRouteStructure.unboundSections,
      activeTemplate,
      layoutStructure.unboundSections,
      layoutSections,
      layoutTemplate,
      pageTemplateId,
      routeOwnsStructure,
    ],
  );
  /**
   * The template that stores a section's values.
   *
   * A shell section is on the canvas of whichever page is open, but writing it
   * into that page's document would make the "Global" scope a lie the moment a second
   * page was edited.
   */
  const templateIdForSection = useCallback(
    (sectionId: string): string | null =>
      sectionModel.bindings.get(sectionId)?.templateId ??
      // M2 PR 3: an Astro page has no Start section structure; a section
      // Core confirmed on it stores its values in the page's own document.
      (sectionsUnavailableForFramework &&
      astroSectionsOnPageRef.current
        .get(currentSearchRoutePathRef.current ?? "/")
        ?.has(sectionId)
        ? pageTemplateId
        : null),
    [pageTemplateId, sectionModel, sectionsUnavailableForFramework],
  );
  /**
   * The key one section's content is kept under in a document. A section has
   * one. Typed while its route had no document of its own, it is kept under
   * the route placeholder; an edit made after the page took up the document
   * that placeholder created joins it there for as long as anything is held
   * for it (pending, waiting on its debounce, failed, refused or unanswered),
   * never as a second entry under the real id. Two entries for one section
   * let a recovery send the older value after the newer one was stored. Once
   * nothing is held under the placeholder, edits go under the real id.
   */
  const contentKeyFor = useCallback(
    (templateId: string, sectionId: string): string => {
      for (const [placeholder, id] of routeTemplateIdsRef.current) {
        if (id !== templateId || placeholder === templateId) continue;
        const held = `${placeholder}:${sectionId}`;
        if (
          pendingPropsMapRef.current.has(held) ||
          pendingPropsTimersRef.current.has(held) ||
          unconfirmedContentRef.current.has(held) ||
          failedContentKeysRef.current.has(held) ||
          held in contentConflictsRef.current ||
          held in listConflictsRef.current
        ) {
          return held;
        }
      }
      return `${templateId}:${sectionId}`;
    },
    [],
  );
  /**
   * What the editor holds about one section's visibility, read at the moment
   * it is asked: the accepted copy, and the pending and unanswered entries,
   * keyed as the write path keys them (`previewSectionHidden`). Nothing here
   * is stored or changed; null for a section no template owns.
   */
  const previewSectionState = useCallback(
    (sectionId: string) => {
      const templateId = templateIdForSection(sectionId);
      if (!templateId) return null;
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);
      return {
        snapshot: contentSnapshotsRef.current.get(
          routeTemplateIdsRef.current.get(templateId) ?? templateId,
        ),
        sectionId,
        pending: pendingPropsMapRef.current.get(key),
        unconfirmed: unconfirmedContentRef.current.get(key),
        missingBasis:
          routePathFromTemplatePlaceholder(keyTemplateId) !== null
            ? unnamedCopyBasis(keyTemplateId)
            : undefined,
      };
    },
    [contentKeyFor, templateIdForSection, unnamedCopyBasis],
  );
  /** Read by the preview poster, which is created once. */
  const previewSectionStateRef = useRef(previewSectionState);
  previewSectionStateRef.current = previewSectionState;
  const previewSectionIsHidden = useCallback((sectionId: string) => {
    const state = previewSectionStateRef.current(sectionId);
    return state !== null && previewSectionHidden(state);
  }, []);
  previewVisibilityRef.current.isHidden = previewSectionIsHidden;
  sectionDocumentRef.current = (sectionId) => {
    const templateId = templateIdForSection(sectionId);
    return templateId === null
      ? null
      : (routeTemplateIdsRef.current.get(templateId) ?? templateId);
  };

  const routeBackedContext = useMemo<StorefrontThemeEditorDTO>(() => {
    if (!activeTemplate) return context;
    if (sectionModel.document.sections === activeTemplate.document.sections) {
      return context;
    }
    return {
      ...context,
      templates: context.templates.map((template) =>
        template.id === activeTemplate.id
          ? { ...template, document: sectionModel.document }
          : template,
      ),
    };
  }, [activeTemplate, context, sectionModel]);

  /**
   * Modules the layout supplies rather than this route.
   *
   * Editing one changes every page that uses the layout, which the panels have
   * to be able to say. Derived here so the tree and the inspector agree.
   */
  /**
   * Source Design mode must not write: the section library and whatever its
   * entries re-export. See `listSectionTemplateSourcePaths`.
   */
  const sectionTemplatePaths = useMemo(
    () => listSectionTemplateSourcePaths(effectiveThemeFiles),
    [effectiveThemeFiles],
  );
  /**
   * Refuses a Design write into section library source, with the way out.
   * Returns true when the write must not happen.
   */
  const refuseSectionTemplateWrite = useCallback(
    (filePath: string): boolean => {
      if (!sectionTemplatePaths.has(filePath)) return false;
      toast.warning(
        `${filePath} is section library source. Detach the section to edit it for this page only, or edit the template in Code mode.`,
      );
      return true;
    },
    [sectionTemplatePaths],
  );
  const sharedLayoutPaths = useMemo(() => {
    // A shell section is shared by construction: it is declared once and every
    // page renders it. Named by both its slot and its source so the tree and
    // the inspector, which identify a row differently, both recognise it.
    const shared = new Set([
      ...sectionModel.sharedSectionIds,
      ...sectionModel.sharedSourcePaths,
    ]);
    // A layout candidate can be unbound while the preview is already showing
    // it. It is still shared by every page, so protect its source just like a
    // bound Header/Footer section.
    for (const section of [
      ...layoutStructure.sections,
      ...layoutStructure.unboundSections,
    ]) {
      shared.add(section.componentSourcePath);
    }
    // A component source used by more than one route is a shared definition
    // even when each route has its own section document. Deleting one child
    // from the source would otherwise change every route using that file.
    const routeSourceUseCount = new Map<string, number>();
    for (const structure of themeRouteStructureCache.values()) {
      for (const section of [
        ...structure.sections,
        ...structure.unboundSections,
      ]) {
        const path = section.componentSourcePath;
        routeSourceUseCount.set(path, (routeSourceUseCount.get(path) ?? 0) + 1);
      }
    }
    for (const [path, count] of routeSourceUseCount) {
      if (count > 1) shared.add(path);
    }
    // Section library source is shared even when one route renders it: it is
    // also what every later Add section copies from. A route that still
    // renders it predates page-owned copies, and gets the same detach offer as
    // any other shared source instead of a Design edit that reaches the library.
    for (const path of sectionTemplatePaths) shared.add(path);
    const nodes =
      previewStructure?.key === previewKey ? previewStructure.nodes : undefined;
    if (!nodes || !activeThemeRoute) return shared;
    // Only the page's own sections split the page. Counting the shell's would
    // move every root after it into the "below the template" half.
    const pageSectionIds = new Set(
      [...sectionModel.bindings.values()]
        .filter((binding) => binding.owner === "page")
        .map((binding) => binding.sectionId),
    );
    for (const sectionId of splitPageRoots({
      editableNodes: nodes,
      templateSectionIds: pageSectionIds,
      routeSourcePath: activeThemeRoute.sourcePath,
    }).shared) {
      shared.add(sectionId);
    }
    return shared;
  }, [
    activeThemeRoute,
    layoutStructure.sections,
    layoutStructure.unboundSections,
    previewKey,
    previewStructure,
    sectionModel,
    sectionTemplatePaths,
    themeRouteStructureCache,
  ]);

  /**
   * A detach is offered only for a page-owned route section whose component
   * source is available as an editable Theme file. Layout-owned sections and
   * route modules stay Code-mode-only: copying either would create a second
   * routing/layout architecture rather than a page-specific component.
   */
  const detachableSectionIds = useMemo(() => {
    const detachable = new Set<string>();
    if (!activeThemeRoute) return detachable;
    for (const section of activeRouteStructure.sections) {
      const binding = sectionModel.bindings.get(section.slotId);
      if (binding?.owner !== "page") continue;
      if (section.componentSourcePath.startsWith("src/routes/")) continue;
      if (
        !/\.(?:tsx?|jsx?)$/i.test(section.componentSourcePath) ||
        !effectiveThemeFiles.some(
          (file) => file.path === section.componentSourcePath,
        )
      ) {
        continue;
      }
      if (sharedLayoutPaths.has(section.componentSourcePath)) {
        detachable.add(section.slotId);
      }
    }
    return detachable;
  }, [
    activeRouteStructure.sections,
    activeThemeRoute,
    effectiveThemeFiles,
    sectionModel.bindings,
    sharedLayoutPaths,
  ]);

  const routeSectionOptions = useMemo(
    () => listThemeRouteSectionOptions(effectiveThemeFiles),
    [effectiveThemeFiles],
  );
  // Picking a page changes what the canvas shows, nothing else. This used to
  // jump into Code unconditionally, so a list that looks like a page switcher
  // threw anyone in Design mode into a source file they did not ask for. Code
  // is still followed along when that is already the mode being worked in.
  /**
   * Adds a page, then makes the preview aware a route now exists.
   *
   * A new route is not an incremental file update: the workspace is planned
   * again by a start. A full Start preview in a container takes the new
   * route file under its running server, and its frame stays
   * (`notifyPreviewOfRouteChange`); any other preview lists its routes in
   * what it was built with, and is reconnected so that is regenerated.
   * Either way the editor opens the new page once the preview can show it.
   */
  const [pendingPageMutations, setPendingPageMutations] = useState<
    readonly PendingPageMutation[]
  >([]);
  const addPendingPageMutation = useCallback(
    (mutation: PendingPageMutation) => {
      setPendingPageMutations((current) => [
        ...current.filter(
          (entry) =>
            !(
              entry.sourcePath === mutation.sourcePath &&
              entry.kind === mutation.kind
            ),
        ),
        mutation,
      ]);
    },
    [],
  );
  const removePendingPageMutation = useCallback(
    (sourcePath: string, kind: PendingPageMutation["kind"]) => {
      setPendingPageMutations((current) =>
        current.filter(
          (entry) =>
            !(entry.sourcePath === sourcePath && entry.kind === kind),
        ),
      );
    },
    [],
  );

  /**
   * Reads the whole file list without going through the list query's own
   * state, so a failed read cannot turn a committed page into a "Live Preview
   * could not load the Theme source" error. A list older than what the editor
   * already holds (or than `committedGeneration`) is dropped, never applied
   * over it. Returns the list the editor now holds, or null if it could not
   * be read.
   */
  const readBackThemeFiles = useCallback(
    async (committedGeneration = 0) => {
      const treeQueryKey = storefrontThemeFileQueries.tree(
        context.storefront.id,
        context.theme.id,
      ).queryKey;
      try {
        const read = await listStorefrontThemeFiles({
          data: { storefrontId: context.storefront.id, themeId: context.theme.id },
        });
        if (!read.success) throw new Error(read.message);
        queryClient.setQueryData(treeQueryKey, (current) =>
          mergeRefreshedThemeFiles<ThemeFilesTreeQueryData>(
            current,
            read.data,
            committedGeneration,
          ),
        );
        return queryClient.getQueryData(treeQueryKey) ?? null;
      } catch (error) {
        console.warn(
          "[page-add] could not read the file list back; keeping what the editor holds",
          error,
        );
        return null;
      }
    },
    [context.storefront.id, context.theme.id, queryClient],
  );

  const handleAddPage = useCallback(
    async (routePath: string) => {
      const planned = planNewThemePage({
        requestedPath: routePath,
        existingPaths: themeFiles.map((file) => file.path),
      });
      const optimisticRoutePath = planned.ok ? planned.routePath : routePath;
      const optimisticSourcePath = planned.ok
        ? planned.sourcePath
        : `src/routes/${routePath.replace(/^\//, "")}.tsx`;
      addPendingPageMutation({
        routePath: optimisticRoutePath,
        sourcePath: optimisticSourcePath,
        kind: "adding",
      });
      pageStructureTimingRef.current = null;
      pageOpTimingRef.current = {
        op: "add",
        routePath: optimisticRoutePath,
        confirmedAt: Date.now(),
      };
      const expectedSourceGeneration = useThemeWorkspaceStore
        .getState()
        .getAcceptedSourceGeneration(workspaceScope);
      const canWarmSync = Boolean(
        previewServerDataRef.current?.success === true &&
          previewKeepsFrameAcrossRouteChange(previewServerDataRef.current.data) &&
          routeChangeKeepsFrame(previewLifecycleRef.current),
      );
      // This add's receipt. The server stores it on the row it creates, so a
      // read-back after a lost response can tell this tab's page from the
      // same path added by another tab.
      const writeAttemptId = crypto.randomUUID();
      let result: Awaited<ReturnType<typeof createStorefrontThemePage>> | undefined;
      try {
        result = await sendEditorWrite(
          { storefrontId: context.storefront.id, themeId: context.theme.id },
          "theme",
          () =>
            createStorefrontThemePage({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                routePath,
                expectedSourceGeneration,
                writeAttemptId,
                ...(canWarmSync ? { warmPreviewSync: true } : {}),
              },
            }),
        );
      } catch (error) {
        pageOpTimingRef.current = null;
        if (isEditorWritePaused(error) || isEditorWriteRefusedEarlier(error)) {
          // Refused before it was sent, or by the server for who is asking:
          // nothing was written.
          removePendingPageMutation(optimisticSourcePath, "adding");
          throw error;
        }
        // Anything else (a dropped connection, a Worker that was cut off) says
        // nothing about whether the page was written. The workspace is read
        // back before the page is called added or not added.
        const readBack = await readBackThemeFiles();
        const landed = readBack?.files.find(
          (entry) => entry.path === optimisticSourcePath,
        );
        removePendingPageMutation(optimisticSourcePath, "adding");
        if (!readBack || !landed) {
          // Not seeing it yet is not proof it was not written (a write that
          // was cut off from this tab can still finish), so the author is
          // told to look before sending it again.
          throw new Error(
            `Could not confirm that ${optimisticRoutePath} was added. Check the Pages list before trying again.`,
            { cause: error },
          );
        }
        // It is there, but the path alone does not say whose add it was:
        // another tab can have added the same page. Only the row carrying
        // this add's receipt is this tab's write; anything else is left for
        // the author to check, and its generation is not taken.
        if (landed.lastWriteAttemptId !== writeAttemptId) {
          throw new Error(
            `${optimisticRoutePath} exists, but it may have been added elsewhere, possibly from ${POSSIBLE_SAVE_SOURCES}. Check the Pages list before trying again.`,
            { cause: error },
          );
        }
        // It is this tab's. This tab can take the generation only if that is
        // exactly the one its own write produces; anything further along holds
        // changes this tab has not seen.
        if (
          typeof expectedSourceGeneration === "number" &&
          readBack.sourceGeneration === expectedSourceGeneration + 1
        ) {
          useThemeWorkspaceStore
            .getState()
            .acceptRemoteGeneration(readBack.sourceGeneration, workspaceScope);
        }
        requirePageSource(readBack.sourceGeneration, optimisticRoutePath);
        notifyPreviewOfRouteChange(optimisticRoutePath);
        toast.success(`Added ${optimisticRoutePath}`);
        return { ok: true };
      }
      if (result?.success !== true) {
        pageOpTimingRef.current = null;
        removePendingPageMutation(optimisticSourcePath, "adding");
        // A conflict is somebody else's work, not a bad path. Refreshing is
        // what lets the author see it before deciding what to do, and is the
        // one thing that must not happen quietly.
        if (result?.error === "SOURCE_GENERATION_CONFLICT") {
          await queryClient.invalidateQueries({
            queryKey: storefrontThemeFileQueries.tree(
              context.storefront.id,
              context.theme.id,
            ).queryKey,
          });
        }
        return {
          ok: false,
          reason: result?.message ?? "Could not add the page.",
        };
      }
      // Adopting the generation this write produced is safe only because the
      // write was held to the one the editor already had: nothing can have
      // moved in between, so there is nothing here to swallow.
      if (result.data.sourceGeneration !== undefined) {
        useThemeWorkspaceStore
          .getState()
          .acceptRemoteGeneration(result.data.sourceGeneration, workspaceScope);
      }
      const resultData = result.data as {
        pageWriteMs?: unknown;
        previewSync?: {
          status: "applied" | "fallback" | "failed";
          attemptId?: string;
          syncMs?: unknown;
          verifiedFixedPage?: {
            routePath: string;
            added: boolean;
            sourceGeneration: number;
          };
        };
      };
      const previewSync = resultData.previewSync;
      if (pageOpTimingRef.current?.op === "add") {
        pageOpTimingRef.current.routePath = result.data.routePath;
        pageOpTimingRef.current.savedAt = Date.now();
        if (typeof resultData.pageWriteMs === "number") {
          pageOpTimingRef.current.serverPageWriteMs = resultData.pageWriteMs;
        }
        if (typeof previewSync?.syncMs === "number") {
          pageOpTimingRef.current.serverWarmSyncMs = previewSync.syncMs;
        }
        if (previewSync?.status) {
          pageOpTimingRef.current.warmSyncStatus = previewSync.status;
        }
      }
      const generation = result.data.sourceGeneration;
      if (typeof generation === "number") {
        routeChangeMutationRef.current = {
          routePath: result.data.routePath,
          added: true,
          sourceGeneration: generation,
        };
        requirePageSource(generation, result.data.routePath);
        // The server has committed this page and says which file it wrote:
        // list it now, from the response, and read the full file list back in
        // the background. Only a list at exactly the generation the write was
        // held to takes the page this way (`withCommittedPage`); otherwise the
        // full list decides, as before.
        const committedPage = committedPageFromResponse(
          result.data,
          expectedSourceGeneration,
        );
        const treeQueryKey = storefrontThemeFileQueries.tree(
          context.storefront.id,
          context.theme.id,
        ).queryKey;
        let listedFromResponse = false;
        if (committedPage) {
          // A read that began before the write would otherwise land after it
          // and take the page back out of the list.
          await queryClient.cancelQueries({ queryKey: treeQueryKey });
          const withPage = withCommittedPage<ThemeFilesTreeQueryData>(
            queryClient.getQueryData(treeQueryKey),
            committedPage,
          );
          if (withPage) {
            queryClient.setQueryData(treeQueryKey, withPage);
            listedFromResponse = true;
          }
        }
        if (committedPage && listedFromResponse) {
          removePendingPageMutation(optimisticSourcePath, "adding");
          void readBackThemeFiles(committedPage.sourceGeneration);
        } else {
          void refetchThemeFiles().finally(() =>
            removePendingPageMutation(optimisticSourcePath, "adding"),
          );
        }
        const currentServer = previewServerDataRef.current;
        const lifecycle = previewLifecycleRef.current;
        const warmApplied =
          previewSync?.status === "applied" &&
          typeof previewSync.attemptId === "string" &&
          previewSync.verifiedFixedPage?.routePath === result.data.routePath &&
          previewSync.verifiedFixedPage.added === true &&
          previewSync.verifiedFixedPage.sourceGeneration === generation &&
          currentServer?.success === true &&
          typeof currentServer.data.attemptId === "string" &&
          previewKeepsFrameAcrossRouteChange(currentServer.data) &&
          routeChangeKeepsFrame(lifecycle);
        let announcedWarm = false;
        if (warmApplied && previewSync.attemptId && currentServer?.success && currentServer.data.attemptId) {
          const reload = routeChangeReloadRef.current;
          if (reload) window.clearTimeout(reload.timer);
          routeChangeReloadRef.current = null;
          pendingRouteChangeAnnounceRef.current = null;
          routeChangeAfterLeavingRef.current = null;
          routeChangeGoToRef.current = result.data.routePath;
          const styleRevision = announceRouteChangeToFrameRef.current(
            routeChangeMutationRef.current,
          );
          if (styleRevision !== null) {
            announcedWarm = true;
            if (pageOpTimingRef.current) {
              pageOpTimingRef.current.previewStartAt ??=
                pageOpTimingRef.current.savedAt ?? Date.now();
              pageOpTimingRef.current.previewReadyAt = Date.now();
            }
            routeChangeReloadRef.current = {
              key: lifecycle.key,
              readySequence: lifecycle.readySequence,
              styleRevision,
              fixedPageAttempt: {
                id: previewSync.attemptId,
                serverAttemptId: currentServer.data.attemptId,
                sourceGeneration: generation,
              },
              timer: window.setTimeout(
                () => settleRouteChange(true),
                ROUTE_CHANGE_RELOAD_WAIT_MS,
              ),
            };
          } else {
            routeChangeGoToRef.current = null;
          }
        }
        if (!announcedWarm) {
          notifyPreviewOfRouteChange(result.data.routePath);
        }
      } else {
        void refetchThemeFiles().finally(() =>
          removePendingPageMutation(optimisticSourcePath, "adding"),
        );
        notifyPreviewOfRouteChange(result.data.routePath);
      }
      toast.success(`Added ${result.data.routePath}`);
      if (previewSync?.status === "failed") {
        toast.warning("Page added, but Live Preview sync failed; retrying preview…");
      }
      return { ok: true };
    },
    [
      addPendingPageMutation,
      context.storefront.id,
      context.theme.id,
      notifyPreviewOfRouteChange,
      queryClient,
      readBackThemeFiles,
      refetchThemeFiles,
      removePendingPageMutation,
      requirePageSource,
      settleRouteChange,
      themeFiles,
      workspaceScope,
    ],
  );

  const handleDeletePage = useCallback(
    async (route: ThemeRouteRecord) => {
      // The file's own identity, not just its path: deleting by path alone
      // would remove whatever now sits there if it had been replaced.
      const file = themeFiles.find((entry) => entry.path === route.sourcePath);
      if (!file) {
        return { ok: false, reason: "This page is no longer in the theme." };
      }
      addPendingPageMutation({
        routePath: route.path,
        sourcePath: route.sourcePath,
        kind: "deleting",
      });
      pageStructureTimingRef.current = null;
      pageOpTimingRef.current = {
        op: "delete",
        routePath: route.path,
        confirmedAt: Date.now(),
      };
      const expectedSourceGeneration = useThemeWorkspaceStore
        .getState()
        .getAcceptedSourceGeneration(workspaceScope);
      let result: Awaited<ReturnType<typeof deleteStorefrontThemePage>> | undefined;
      try {
        result = await sendEditorWrite(
          { storefrontId: context.storefront.id, themeId: context.theme.id },
          "theme",
          () =>
            deleteStorefrontThemePage({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                sourcePath: route.sourcePath,
                expectedFileId: file.id,
                expectedVersion: file.version,
                expectedSourceGeneration,
              },
            }),
        );
      } catch (error) {
        pageOpTimingRef.current = null;
        removePendingPageMutation(route.sourcePath, "deleting");
        throw error;
      }
      if (result?.success !== true) {
        pageOpTimingRef.current = null;
        removePendingPageMutation(route.sourcePath, "deleting");
        if (result?.error === "SOURCE_GENERATION_CONFLICT") {
          await queryClient.invalidateQueries({
            queryKey: storefrontThemeFileQueries.tree(
              context.storefront.id,
              context.theme.id,
            ).queryKey,
          });
        }
        return {
          ok: false,
          reason: result?.message ?? "Could not delete the page.",
        };
      }
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(result.data.sourceGeneration, workspaceScope);
      if (pageOpTimingRef.current?.op === "delete") {
        pageOpTimingRef.current.routePath = result.data.routePath;
        pageOpTimingRef.current.savedAt = Date.now();
      }
      routeChangeMutationRef.current = {
        routePath: result.data.routePath,
        added: false,
        sourceGeneration: result.data.sourceGeneration,
      };
      requirePageSource(result.data.sourceGeneration, null);
      void refetchThemeFiles().finally(() =>
        removePendingPageMutation(route.sourcePath, "deleting"),
      );
      // The routes the preview was built with no longer match the theme, and
      // the author may be standing on the page that just went. A preview
      // that keeps its frame is sent to the home page first, so the reload
      // that follows the delete does not land on the deleted address.
      const answer = previewServerDataRef.current;
      const leaveFirst =
        answer?.success === true &&
        previewKeepsFrameAcrossRouteChange(answer.data)
          ? routeChangeFrameDestination({
              framedRoutePath: search.routePath,
              deletedRoutePath: route.path,
            })
          : null;
      if (leaveFirst !== null) {
        routeChangeAfterLeavingRef.current = route.path;
        if (routeChangeLeaveTimerRef.current !== null) {
          window.clearTimeout(routeChangeLeaveTimerRef.current);
        }
        setPendingRoutePath(leaveFirst);
        notifyPreviewOfRouteChange(null);
        routeChangeLeaveTimerRef.current = window.setTimeout(() => {
          routeChangeLeaveTimerRef.current = null;
          if (routeChangeAfterLeavingRef.current !== route.path) return;
          routeChangeAfterLeavingRef.current = null;
          const pendingAnnounce = pendingRouteChangeAnnounceRef.current;
          pendingRouteChangeAnnounceRef.current = null;
          pendingAnnounce?.();
        }, ROUTE_CHANGE_LEAVE_WAIT_MS);
      } else {
        notifyPreviewOfRouteChange(null);
        if ((search.routePath ?? "/") === route.path) {
          setPendingRoutePath("/");
        }
      }
      toast.success(`Deleted ${result.data.routePath}`);
      return { ok: true };
    },
    [
      addPendingPageMutation,
      context.storefront.id,
      context.theme.id,
      notifyPreviewOfRouteChange,
      queryClient,
      refetchThemeFiles,
      removePendingPageMutation,
      requirePageSource,
      search.routePath,
      themeFiles,
      workspaceScope,
    ],
  );

  const handleOpenThemeRoute = useCallback(
    (route: ThemeRouteRecord) => {
      if (isThemeEndpointRoute(route)) {
        handleJumpToCode(route.sourcePath, 1, 1);
        return;
      }
      // A document-navigating preview opens an address, and a dynamic route
      // is a pattern: its parameters are not known here and are not made up.
      if (documentNavigationRef.current && route.dynamic) {
        toast.info(ROUTE_PATTERN_NOT_OPENABLE_MESSAGE, {
          id: "route-pattern-not-openable",
        });
        return;
      }
      // Selecting the page root is a selection request, and a selection
      // request turns select mode on (handleSectionsSearchChange). A
      // document-navigating preview (Astro, D92) only switches the page and
      // keeps the author's mode: in interact mode its links stay links. In
      // select mode the page root is selected as before. Start is unchanged.
      // The selection the page left behind is let go by the context reset
      // (useEditorContextReset) once the route changes; one still waiting for
      // a page opened in select mode is dropped here, or a later open of that
      // page would take it and turn select mode on (D93-1).
      if (!documentNavigationRef.current || isSelectionModeRef.current) {
        setPendingRouteSelection({
          routePath: route.path,
          sectionId: route.path,
        });
      } else {
        setPendingRouteSelection(null);
      }
      setPendingRoutePath(route.path);
      const routeTemplate =
        templateForRoute(context.templates, route.path) ??
        borrowableTemplate(context.templates, activeTemplate);
      // The page the editor already shows, while the frame is on another
      // one: the editor's route does not change, so the route sync that
      // answers a switch never runs. This pick is the author's navigation
      // back, sent the way the leave guard sends the frame back. Only for
      // this frame and document in this ready round, after it named another
      // page and answered the latest route request, and with no switch
      // waiting on a save.
      const frame = frameRouteRef.current;
      const frameRecord = previewFrameRecordRef.current;
      const routeRequest = lastRouteRequestRef.current;
      const previewKeyNow = previewKeyRef.current;
      const roundNow = previewReadyRoundRef.current;
      const sendFrameBack =
        !!routeTemplate &&
        routeTemplate.id === activeTemplateIdRef.current &&
        editorRoutePathsMatch(
          route.path,
          currentSearchRoutePathRef.current ?? "/",
        ) &&
        !leaveGuard.waiting &&
        previewKeyNow !== null &&
        frameRecord !== null &&
        frameRecord.previewKey === previewKeyNow &&
        frameRecord.readyRound === roundNow &&
        frameRecord.documentId !== null &&
        frame !== null &&
        frame.key === previewKeyNow &&
        frame.round === roundNow &&
        frame.routePath !== null &&
        !previewStructureMatchesRoute(
          frame.routePath,
          currentSearchRoutePathRef.current,
        ) &&
        routeRequest !== null &&
        routeRequest.key === previewKeyNow &&
        routeRequest.round === roundNow &&
        routeRequest.id === routeRequestIdRef.current &&
        (routeRequest.answered ||
          // Unanswered, this pick still replaces it when this frame, in
          // this round, has proven it left that request's page by itself
          // (`frameLeftTarget`). Only this explicit pick: a frame's own
          // report never replaces a request. Not for a document-navigating
          // frame, whose count restarts with each document.
          (!documentNavigationRef.current &&
            routeRequest.frameLeftTarget &&
            editorRoutePathsMatch(routeRequest.routePath, route.path)));
      if (sendFrameBack) {
        // The switch this pick replaces, if the frame started one, is over.
        frameFollowRef.current = null;
        frameFollowOriginRef.current = null;
      }
      if (routeTemplate) {
        onSearchChange(toEditorRouteSearch(routeTemplate, route.path));
      }
      if (sendFrameBack) returnFrameToPageRef.current();
      if (editorModeRef.current === "code") {
        handleJumpToCode(route.sourcePath, 1, 1);
      }
    },
    [
      activeTemplate,
      context.templates,
      handleJumpToCode,
      leaveGuard,
      onSearchChange,
    ],
  );

  /** Explicit request for a route's source, from the page row's own control. */
  const handleOpenThemeRouteCode = useCallback(
    (route: ThemeRouteRecord) => {
      // Endpoints have no Design page/template. Opening their source must not
      // navigate the canvas or create a content document for that URL.
      if (
        !isThemeEndpointRoute(route) &&
        !(documentNavigationRef.current && route.dynamic)
      ) {
        handleOpenThemeRoute(route);
      }
      handleJumpToCode(route.sourcePath, 1, 1);
    },
    [handleJumpToCode, handleOpenThemeRoute],
  );
  const handleOpenSelectedCode = useCallback(() => {
    const selectedSection = activeTemplate?.document.sections.find(
      (section) => section.id === search.section,
    );
    const target = resolveCodeSelectionTarget({
      section: selectedSection ?? null,
      selection: activeSelection,
      themeFiles: effectiveThemeFiles,
    });

    if (target) {
      handleJumpToCode(target.filePath, target.line, target.column);
      return;
    }

    setEditorMode("code");
  }, [
    activeSelection,
    activeTemplate,
    effectiveThemeFiles,
    handleJumpToCode,
    search.section,
  ]);
  const handlePreloadCodeWorkspace = useCallback(() => {
    preloadEditorCodeWorkspace();
    setShouldPreloadCodeWorkspace(true);
  }, []);
  const workspaceKey = toWorkspaceKey(context.storefront.id, context.theme.id);
  // On first paint the server tree can be used before the Zustand workspace
  // has hydrated. Once the active workspace is ready, the same path overlays
  // unsaved local content without recreating the iframe.
  const previewThemeFiles =
    activeWorkspaceKey === workspaceKey ? effectiveThemeFiles : themeFiles;
  // The saved files, read by the frame's diagnostics, which must not
  // resubscribe per keystroke.
  const savedThemeFilesRef = useRef(themeFiles);
  savedThemeFilesRef.current = themeFiles;
  const previewThemeFilePaths = useMemo(
    () => new Set(previewThemeFiles.map((file) => file.path)),
    [previewThemeFiles],
  );

  /** Source writes waiting out a debounce, kept with what they would send. */
  const pendingSaveWritesRef = useRef(createDebouncedWrites());
  /**
   * Style edits whose first file write was held by the auth gate. They are
   * not history until the existing resume/read-back path proves the text was
   * saved. Keep the original file precondition and source generation with the
   * edit while it waits.
   */
  type PausedStyleHistoryIntent = {
    storefrontId: string;
    themeId: string;
    path: string;
    label: string;
    before: string;
    after: string;
    serverExists: boolean;
    serverFileId: string | null;
    serverVersion: number | null;
    sourceGeneration: number;
  };
  type UnconfirmedStyleHistoryReplay = Readonly<{
    attempt: EditorHistoryAttempt;
    writeAttemptId: string;
    content: string;
    serverExists: boolean;
    serverFileId: string | null;
    serverVersion: number | null;
    sourceGeneration: number;
  }>;
  const pausedStyleHistoryRef = useRef(
    new Map<string, PausedStyleHistoryIntent[]>(),
  );
  /** A lost Style Undo/Redo answer, linked to the exact history run and file basis. */
  const unconfirmedStyleHistoryRef = useRef(
    new Map<string, UnconfirmedStyleHistoryReplay>(),
  );
  const recordPausedStyleHistoryRef = useRef<
    ((intent: PausedStyleHistoryIntent) => void) | null
  >(null);
  // Ordering and supersession live in `theme-file-save-queue`, where both rules
  // can be stated as tests instead of reproduced by typing quickly.
  const saveQueueRef = useRef(createThemeFileSaveQueue());
  /**
   * How many saves of each file are queued or running in `saveQueueRef`.
   * Load the latest keeps such a file: replacing it under a save on its way
   * would leave that save's answer, or its send, over the replaced text.
   */
  const savesOnTheirWayRef = useRef(new Map<string, number>());
  /**
   * What each pending Design write of a file was, with the text it wrote; see
   * `pending-design-writes`. A file whose unsaved content is still exactly
   * that text holds that write, and sending it again sends the same
   * operation: a section structure edit is checked against the newest Theme
   * first (`saveSourceConflicts`); a Design element edit or a code default
   * goes as itself, for the server to judge again.
   */
  const pendingDesignWritesRef = useRef(createPendingDesignWrites());
  /** The save options that send `content` of `path` as the write it holds. */
  const pendingDesignSaveOptions = useCallback(
    (path: string, content: string) => {
      const pending = pendingDesignWritesRef.current.get(path);
      return pending && pending.content === content
        ? saveOptionsForOrigin(pending.origin)
        : {};
    },
    [],
  );
  /**
   * Files Code mode must not save as its own while it saves everything
   * unsaved: what it holds is still exactly a pending Design write. Each is
   * left to the path that settles its own state (a source conflict, a
   * pause, an unanswered save), whichever one is running now.
   */
  const pendingDesignWritesToLeave = useCallback(
    () => pendingDesignWritesRef.current.texts(),
    [],
  );
  const previewIframeRef = useRef<HTMLIFrameElement>(null);
  const previewHeartbeatRef = useRef<{
    key: string;
    nextId: number;
    lastSentAt: number;
    lastPongAt: number;
    failed: boolean;
  } | null>(null);
  /** The watchdog for the frame still loading, if one is, and whose it is. */
  const previewFrameLoadWatchdogRef = useRef<{
    key: string;
    watchdog: PreviewFrameLoadWatchdog;
  } | null>(null);
  /**
   * The frame on screen, while it is one on an older bridge that said it is
   * ready again: what it now shows cannot be confirmed, so nothing was taken
   * from it, and the author is asked to reload. Null otherwise.
   */
  const [olderBridgeReloaded, setOlderBridgeReloaded] = useState<string | null>(
    null,
  );
  useEffect(() => {
    setOlderBridgeReloaded(null);
  }, [previewKey]);
  // Takes a frame message only from the document the frame shows (C5): a
  // ready only once the active document confirmed it (option A).
  // `previewDocumentOf` says, for a ready, which document it is.
  const {
    parseMessage: parseLivePreviewMessage,
    postMessage: postEditorToPreviewMessage,
    previewDocumentOf,
  } = useLivePreviewMessageBridge(
    livePreviewChannel,
    previewIframeRef,
    () => previewKeyRef.current,
    {
      onUnconfirmableReady: () => setOlderBridgeReloaded(previewKeyRef.current),
      acceptBootstrapNonce: (nonce) =>
        previewChannelOffersRef.current.consume(
          previewKeyRef.current,
          nonce,
          Date.now(),
        ),
    },
  );

  /**
   * The selection round trip's own state, kept out of this component: which
   * request is outstanding, which reply answers it, and which reply may move the
   * canvas. The rules live in `preview-reveal-request`; the bookkeeping and the
   * commands live in `use-preview-selection`.
   */
  const postSelectionMessage = useCallback(
    (message: Parameters<typeof postEditorToPreviewMessage>[1]) => {
      postEditorToPreviewMessage(
        previewIframeRef.current?.contentWindow,
        message,
      );
    },
    [postEditorToPreviewMessage],
  );
  const readLatestStyleRevision = useCallback(
    () => latestStyleRevisionRef.current,
    [],
  );
  const previewSelection = usePreviewSelection({
    post: postSelectionMessage,
    previewKey,
    latestStyleRevision: readLatestStyleRevision,
  });
  const previewSizeMeasurementRevisionRef = useRef(0);
  const beginPreviewSizeMeasurement = useCallback(() => {
    previewSizeMeasurementRevisionRef.current += 1;
    return previewSizeMeasurementRevisionRef.current;
  }, []);
  const requestPreviewSize = useCallback(
    (measurementRevision = beginPreviewSizeMeasurement()) => {
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-request-size",
        measurementRevision,
      });
    },
    [beginPreviewSizeMeasurement, postEditorToPreviewMessage],
  );

  // Code and Design intentionally keep their child trees mounted so switching
  // modes does not reset the editor cursor, preview scroll, or canvas state.
  // The selection is transient, though: leaving Design must not leave the
  // Inspector pointing at an image while the source is being edited.
  const previousEditorModeRef = useRef(editorMode);
  useEffect(() => {
    const previousMode = previousEditorModeRef.current;
    previousEditorModeRef.current = editorMode;
    if (previousMode === editorMode || editorMode !== "code") return;

    previewSelection.leaveSelectionMode();
    setActiveSelection(null);
  }, [editorMode, previewSelection]);

  /**
   * Sections the stored documents hold as hidden, by the document that owns
   * them: the same reading the Sections panel shows its Show/Hide control
   * from. Only a confirmed hide is in here. The canvas toggles at once, but a
   * hide whose save was refused, failed or got no answer never changes these
   * documents, so it never reaches the effect below.
   */
  const confirmedHiddenSections = useMemo(() => {
    const hidden = new Set<string>();
    for (const section of sectionModel.document.sections) {
      if (section.enabled !== false) continue;
      const templateId = sectionModel.bindings.get(section.id)?.templateId;
      if (templateId) hidden.add(`${templateId}\u0000${section.id}`);
    }
    return hidden;
  }, [sectionModel]);
  const previousConfirmedHiddenRef = useRef(confirmedHiddenSections);
  // A hidden section is not selectable (content binding contract §6). When a
  // section the author has selected becomes hidden, the selection and the
  // Inspector entry it feeds are let go, as when a section is deleted. Only
  // the selection: anything typed and not yet saved stays where it is held
  // (the pending content map), and nothing is restored when the section is
  // shown again — the author selects it afresh, at a fresh source baseline.
  useEffect(() => {
    const previous = previousConfirmedHiddenRef.current;
    previousConfirmedHiddenRef.current = confirmedHiddenSections;
    const newlyHidden = new Set<string>();
    for (const key of confirmedHiddenSections) {
      if (!previous.has(key)) newlyHidden.add(key.split("\u0000")[1] ?? "");
    }
    if (newlyHidden.size === 0) return;
    if (newlyHidden.has(previewSelection.currentTarget()?.sectionId ?? "")) {
      previewSelection.forget();
    }
    if (activeSelection && newlyHidden.has(activeSelection.sectionId)) {
      setActiveSelection(null);
      setActiveComputedStyleRevision(0);
    }
    if (search.section && newlyHidden.has(search.section)) {
      onSearchChange({ section: "" });
    }
  }, [
    activeSelection,
    confirmedHiddenSections,
    onSearchChange,
    previewSelection,
    search.section,
  ]);

  // A surface stays mounted so Monaco and the preview keep their local state,
  // but focus must not remain inside the surface that just became hidden. A
  // focused hidden descendant can keep browser/Monaco paint state alive and
  // make the next mode appear over the previous one.
  useEffect(() => {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement)) return;
    if (
      focused.closest<HTMLElement>(
        '[data-editor-mode-surface][aria-hidden="true"]',
      )
    ) {
      focused.blur();
    }
  }, [editorMode]);

  const arrayItemReorderHandlerRef = useRef<
    (
      sectionId: string,
      draggedFieldPath: string,
      targetFieldPath: string,
    ) => void
  >(() => {});
  // Held in a ref for the same reason the array handler is: the message
  // listener is registered once, and reading the handler through a ref keeps it
  // from capturing a stale section list. A source-writing reorder dropped in
  // the frame is only proposed (W1 change 1); set beside `frameReorderProposal`.
  const frameReorderProposeRef = useRef<
    (
      request:
        | {
            kind: "section";
            draggedSectionId: string;
            targetSectionId: string;
          }
        | {
            kind: "sibling";
            filePath: string;
            draggedNodeId: string;
            targetNodeId: string;
          },
    ) => void
  >(() => {});
  const inlineTextCommitHandlerRef = useRef<
    (message: {
      sectionId: string;
      fieldKey: string;
      fieldPath: string;
      value: string;
      originalValue: string;
    }) => void
  >(() => {});
  /**
   * What to say when the canvas would not open text for typing. It points to
   * the right-hand field only where the panel offers one: a Document field, or
   * a component default the canvas really shows. Asked as the panel asks.
   */
  const inlineTextRefusedMessageRef = useRef<
    (sectionId: string, fieldPath: string) => string
  >(() => INLINE_TEXT_REFUSED_MESSAGE);
  useEffect(() => {
    inlineTextRefusedMessageRef.current = (sectionId, fieldPath) => {
      const selection =
        editableSelection?.sectionId === sectionId ? editableSelection : null;
      const stored = resolveEditorTemplate(
        routeBackedContext,
        search,
      )?.document.sections.some((section) => section.id === sectionId);
      if (stored && selection?.bindingState !== "code-default") {
        return selection?.bindingState && selection.bindingState !== "cms-field"
          ? INLINE_TEXT_CODE_CONTROLLED_MESSAGE
          : INLINE_TEXT_REFUSED_MESSAGE;
      }
      const refused = sourceDefaultRefusalReader(
        effectiveThemeFiles,
        codeComponentSourcePath(selection, effectiveThemeFiles),
      )(fieldPath.split(".")[0] ?? fieldPath);
      return refused
        ? INLINE_TEXT_CODE_CONTROLLED_MESSAGE
        : INLINE_TEXT_REFUSED_MESSAGE;
    };
  }, [editableSelection, effectiveThemeFiles, routeBackedContext, search]);
  /**
   * The last value an inline canvas edit wrote, for the Inspector.
   *
   * The Inspector shows stored values; this is one, written before the save
   * and refetch that would otherwise bring it there.
   */
  const [inlineTextCommit, setInlineTextCommit] =
    useState<InspectorInlineTextCommit | null>(null);
  const inlineRefusalIdRef = useRef(0);
  const [refusedInlineText, setRefusedInlineText] = useState<{
    id: number;
    sectionId: string;
    fieldPath: string;
    value: string;
  } | null>(null);
  const previewSelectionStyle = useCallback(
    (styles: Record<string, string>, targetElement: string) => {
      const selection = previewSelection.currentTarget();
      const sourceLocation = selection?.sourceLocation ?? null;
      const selectionKey = [
        selection?.sectionId ?? "",
        sourceLocation ?? "",
        selection?.nodeId ?? "",
        selection?.elementKey ?? "",
        selection?.fieldPath ?? "",
        targetElement,
      ].join("|");
      const current = pendingSelectionStyleRef.current;
      pendingSelectionStyleRef.current = {
        selectionKey,
        targetElement,
        styles:
          current?.selectionKey === selectionKey
            ? { ...current.styles, ...styles }
            : { ...styles },
      };
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-update-selection-style",
        styles,
        targetElement,
        // An unmarked element's `targetElement` is only `line:column`, which
        // matches no DOM attribute; the full position is how the preview finds
        // it for live feedback while a control is being dragged.
        sourceLocation:
          previewSelection.currentTarget()?.sourceLocation ?? null,
      });
    },
    [previewSelection],
  );
  /**
   * A field is being typed in whose value has not reached the save path (one
   * that stages only on blur, a number say): nothing is pending — but the
   * edit is not stored either, and the toolbar must not say otherwise. A
   * field that stages as it is typed ends this at its staging
   * (`handleSectionPropsChange`): from then on the pending input says it.
   */
  const [fieldDraft, setFieldDraft] = useState(false);
  /** The field the draft was last typed in, as the preview call named it. */
  const fieldDraftTargetRef = useRef<TypedFieldDraftTarget | null>(null);
  useEffect(() => {
    if (!fieldDraft) return;
    // After the field's own blur handler has committed it, if it changed.
    const settle = () => {
      fieldDraftTargetRef.current = null;
      setFieldDraft(false);
    };
    document.addEventListener("focusout", settle);
    return () => document.removeEventListener("focusout", settle);
  }, [fieldDraft]);
  /**
   * The frame on screen, and round, for which the author was told live
   * typing is unavailable there; null while it is not.
   */
  const [liveTypingUnavailable, setLiveTypingUnavailable] = useState<
    string | null
  >(null);
  const loggedLiveTypingUnavailableRef = useRef<string | null>(null);
  // A new frame says for itself on its ready; until then nothing is claimed.
  useEffect(() => {
    setLiveTypingUnavailable(null);
  }, [previewKey]);
  const previewSelectionField = useCallback(
    (
      sectionId: string,
      fieldKey: string,
      fieldPath: string | null,
      value: string,
      /** C5: sent now because the inline edit it was held for ended; not input. */
      released = false,
    ) => {
      if (!released) {
        fieldDraftTargetRef.current = { sectionId, fieldKey, fieldPath };
        setFieldDraft(true);
        leaveGuard.noteInput();
      }
      // The canvas is told as the author types only when every one of these
      // holds, as it is typed and again when a held post is sent; otherwise
      // the field still saves as it would, and the canvas shows the value
      // once it is saved.
      // 1. The Inspector types into the section selected — never another
      //    one, and never in its place.
      if (sectionId !== activeSelection?.sectionId) return;
      // 2. A hidden section's text stays out of the page.
      if (previewSectionIsHidden(sectionId)) return;
      // 3. The frame shows the editor's page (#270).
      if (!frameShowsEditorPageRef.current()) return;
      // 4. The frame said, in this round, that it reads the section a post
      //    names. One that did not would apply it to its own selection.
      if (!frameCan("selection-field-section")) {
        const frame = `${previewKeyRef.current ?? ""}#${previewReadyRoundRef.current}`;
        setLiveTypingUnavailable(frame);
        if (loggedLiveTypingUnavailableRef.current !== frame) {
          loggedLiveTypingUnavailableRef.current = frame;
          console.info(
            `[preview] live typing unavailable: the preview (${frame}) did not say it reads the section a field edit names; reload the preview to restore it.`,
          );
        }
        return;
      }
      // 5. Not while an inline edit is open on the canvas (C5): held, and
      //    sent through here again, checked again, when it ends.
      if (
        !released &&
        holdCanvasPost({
          kind: "field",
          sectionId,
          fieldKey,
          fieldPath,
          value,
          scope: canvasScopeRef.current,
        })
      ) {
        return;
      }
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-update-selection-field",
        sectionId,
        fieldKey,
        fieldPath,
        value,
      });
      schedulePreviewRemeasureRef.current();
    },
    [
      activeSelection?.sectionId,
      frameCan,
      holdCanvasPost,
      leaveGuard,
      previewSectionIsHidden,
    ],
  );
  const previewSelectionFieldRef = useRef(previewSelectionField);
  previewSelectionFieldRef.current = previewSelectionField;
  // Assigned below, where the canvas geometry it needs is in scope.
  const schedulePreviewRemeasureRef = useRef<() => void>(() => {});
  /**
   * A presentation replay posts every bound section at once. Each section
   * post on its own schedules a remeasure, and scheduling one starts a new
   * measurement revision, so a replay of N sections discarded the size answer
   * already on its way N times over and left the canvas at its old height
   * until a later answer came back. While a replay runs, its posts only note
   * here that they were sent; the replay then schedules one remeasure, and
   * none when it told the frame nothing that can change its layout
   * (`runPresentationReplayBatch`, which returns what its posts noted).
   */
  const presentationReplayBatchRef = useRef<{
    posted: boolean;
    mayChangeLayout: boolean;
  } | null>(null);
  const runPresentationReplayBatch = useCallback(
    (
      send: (batch: { posted: boolean; mayChangeLayout: boolean }) => void,
    ): Readonly<{ posted: boolean; mayChangeLayout: boolean }> => {
      const outer = presentationReplayBatchRef.current;
      const batch = { posted: false, mayChangeLayout: false };
      presentationReplayBatchRef.current = batch;
      try {
        send(batch);
      } finally {
        presentationReplayBatchRef.current = outer;
      }
      if (!batch.posted || !batch.mayChangeLayout) return batch;
      if (outer) {
        outer.posted = true;
        outer.mayChangeLayout = true;
        return batch;
      }
      schedulePreviewRemeasureRef.current();
      return batch;
    },
    [],
  );
  const resyncUnackedSectionPresentationRef = useRef<() => void>(() => {});
  const resyncReturnedPagePresentationRef = useRef<
    (includePreviouslyAcknowledged?: boolean) => void
  >(() => {});

  // A preview that reads content on its server shows a saved edit only once
  // the drafts are synced into it and it confirms reading them (A6b-2,
  // docs/astro-theme-plan.md 6.5). Null for the client-only preview, which
  // the content messages above already keep current.
  const previewContentRefresh =
    previewServer.data?.success === true
      ? previewServer.data.data.contentRefresh
      : null;
  useEffect(() => {
    if (!previewContentRefresh) return;
    const scope = {
      storefrontId: context.storefront.id,
      themeId: context.theme.id,
    };
    // What Core says it wrote and who confirmed it is kept for the Astro
    // basis ack (option B); the answers themselves go on unchanged.
    const noteAnswer = <T,>(
      source: "sync" | "confirm",
      answer: T,
      ticket?: number,
    ): T => {
      if (previewContentRefresh === "reload") {
        for (const event of astroContentBasisEvents(source, answer, ticket)) {
          noteAstroContentBasisEvent(event);
        }
      }
      return answer;
    };
    const sync = createPreviewContentSync({
      // Promise.resolve: the answer is passed on exactly as it came.
      sync: () =>
        Promise.resolve(syncThemePreviewContent({ data: scope })).then(
          (answer) => noteAnswer("sync", answer),
        ),
      confirm: (ticket) =>
        Promise.resolve(
          confirmThemePreviewContent({ data: { ...scope, ticket } }),
        ).then((answer) => noteAnswer("confirm", answer, ticket)),
      refresh: () => {
        if (previewContentRefresh === "reload") {
          // The page is rendered on the server; only loading it again shows
          // what the server now reads (6.3).
          setPreviewRevision((revision) => revision + 1);
          return;
        }
        postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
          type: "morph:storefront-preview-refresh-content",
        });
        resyncUnackedSectionPresentationRef.current();
        schedulePreviewRemeasureRef.current();
      },
      // Text typed on the canvas lives only in the page until committed;
      // reloading the content under it would end the edit.
      canRefresh: () => !inlineEditOpenRef.current,
      onBehind: () => {
        // One notice, replaced rather than stacked. The changes are saved;
        // nothing is sent again on its own, and the next save syncs again.
        toast.warning(
          "The Live Preview may not show your latest changes yet. They are saved; your next edit updates the preview.",
          { id: "preview-content-behind", duration: 10_000 },
        );
      },
      // The local transport stopped this preview's server to make room for
      // another one: reconnect now, as for a sandbox that is gone, rather
      // than at the next once-a-minute check.
      onServerGone: () => {
        const key = previewKeyRef.current;
        if (!key) return;
        dispatchPreviewLifecycle({
          type: "automatic-recovery",
          key,
          message: PREVIEW_SANDBOX_GONE_MESSAGE,
          at: Date.now(),
        });
      },
    });
    previewContentSyncRef.current = sync;
    return () => {
      sync.dispose();
      if (previewContentSyncRef.current === sync) {
        previewContentSyncRef.current = null;
      }
    };
  }, [
    context.storefront.id,
    context.theme.id,
    noteAstroContentBasisEvent,
    postEditorToPreviewMessage,
    previewContentRefresh,
  ]);
  /** For the preview message handler and posts, which are not rebuilt for it. */
  const previewContentRefreshRef = useRef(previewContentRefresh);
  previewContentRefreshRef.current = previewContentRefresh;
  // A start's own snapshot (Astro, option B): the first basis an Astro page
  // can be acknowledged on, before any sync. Its instance is asked once the
  // page names it (`astroBasisInstanceToConfirm`).
  const previewServerAnswer = previewServer.data;
  useEffect(() => {
    if (previewContentRefresh !== "reload") return;
    for (const event of astroContentBasisEvents("start", previewServerAnswer)) {
      noteAstroContentBasisEvent(event);
    }
  }, [noteAstroContentBasisEvent, previewContentRefresh, previewServerAnswer]);
  const confirmPreviewStyleRevision = useCallback(
    (confirmation: { previewKey: string; styleRevision: number }) => {
      const initialPreviewSync = initialPreviewSyncRef.current;
      if (
        !shouldConfirmPreviewStyleRevision({
          confirmationPreviewKey: confirmation.previewKey,
          currentPreviewKey: previewKeyRef.current,
          initialPreviewKey: initialPreviewSync?.key ?? null,
          revision: confirmation.styleRevision,
          latestRequested: latestStyleRevisionRef.current,
          initialPreviewRevision: initialPreviewSync?.styleRevision ?? null,
        })
      ) {
        return;
      }
      dispatchPreviewLifecycle({
        type: "source-confirmed",
        key: confirmation.previewKey,
        at: Date.now(),
      });
      const candidate = previewSourceCandidateRef.current;
      if (
        candidate?.key === confirmation.previewKey &&
        candidate.revision === confirmation.styleRevision &&
        candidate.generation === currentContentSourceGeneration()
      ) {
        confirmedPreviewSourceRef.current = {
          key: candidate.key,
          generation: candidate.generation,
        };
      }
      latestAppliedStyleRevisionRef.current = confirmation.styleRevision;
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-request-selection-style",
        styleRevision: confirmation.styleRevision,
      });
    },
    [postEditorToPreviewMessage, currentContentSourceGeneration],
  );
  // Once per set of files: every keystroke re-sends them, and one notice
  // says everything the next hundred would.
  const lastStaleNoticeRef = useRef<string | null>(null);
  /** What this tab last wrote into the shared preview, by path. */
  const previewWrittenRef = useRef(new Map<string, string>());
  /**
   * What the editor knows the preview's workspace holds: what this tab wrote
   * into it, and the saved files for the rest. Not the drafts: a diagnosis of
   * the page has to be read from the source the page was built from.
   */
  const readPreviewSourceCopy = useCallback((): PreviewSourceCopy => {
    const written = previewWrittenRef.current;
    const saved = new Map(
      savedThemeFilesRef.current.map((file) => [file.path, file.content]),
    );
    return {
      paths: new Set([...saved.keys(), ...written.keys()]),
      contentOf: (path) => written.get(path) ?? saved.get(path) ?? null,
    };
  }, []);
  /** The latest sync this tab sent for each path, to tell a retry is moot. */
  const previewSyncSequenceRef = useRef(0);
  const lastPreviewSyncByPathRef = useRef(new Map<string, number>());
  /**
   * Paths whose latest write to the preview is not settled yet: sent and
   * unanswered, or refused and waiting to be sent again once this tab's own
   * save is back. The preview may yet end up holding that write's content,
   * so `previewWrittenRef` does not say what it will show.
   */
  const previewSyncUnsettledRef = useRef(new Map<string, number>());
  const postPreviewThemeFilesRef = useRef<
    ((...args: Parameters<typeof postPreviewThemeFiles>) => number) | null
  >(null);
  const reportStalePreviewSync = useCallback((stalePaths: string[]) => {
    const key = [...stalePaths].sort().join("\n");
    if (lastStaleNoticeRef.current === key) return;
    lastStaleNoticeRef.current = key;
    const names = stalePaths.slice(0, 3).join(", ");
    const more =
      stalePaths.length > 3 ? ` and ${stalePaths.length - 3} more` : "";
    toast.warning(
      `Newer versions of ${names}${more} were saved elsewhere, possibly from ${POSSIBLE_SAVE_SOURCES}. This tab's copy is out of date, so its edits were not sent to the Live Preview. Reload to continue from the latest version.`,
      { duration: 20_000 },
    );
  }, []);
  const postPreviewThemeFiles = useCallback(
    (
      files: Array<{ path: string; content: string }>,
      options?: {
        renderDocument?: boolean;
        preserveCanvasPosition?: boolean;
        initialSync?: {
          key: string;
          readySequence: number;
        };
        /** Sent again once this tab's own save returned; see `awaitsOwnSave`. */
        retryAfterOwnSave?: boolean;
        /** A server-side authoring operation saved these files, not the container. */
        justSavedPaths?: readonly string[];
      },
    ) => {
      const styleRevision = latestStyleRevisionRef.current + 1;
      latestStyleRevisionRef.current = styleRevision;
      const targetPreviewKey =
        options?.initialSync?.key ?? previewKeyRef.current;
      // Only the full saved-source initial sync proves this whole-workspace
      // generation. A partial HMR update or a latest query alone cannot do so.
      const store = useThemeWorkspaceStore.getState();
      const scope = {
        storefrontId: context.storefront.id,
        themeId: context.theme.id,
      };
      const sourceGeneration = themeFilesQuery.data?.sourceGeneration;
      previewSourceCandidateRef.current =
        options?.initialSync &&
        targetPreviewKey &&
        sourceGeneration &&
        !store.hasUnsavedEdits(scope) &&
        !store.hasActiveConflictsOrErrors(scope)
          ? {
              key: targetPreviewKey,
              revision: styleRevision,
              generation: sourceGeneration,
            }
          : null;
      if (options?.initialSync) {
        // Register the request before starting the async write. A no-op write
        // can resolve immediately, and its truthful confirmation
        // must not outrun the record it is checked against.
        initialPreviewSyncRef.current = {
          ...options.initialSync,
          styleRevision,
        };
      }
      // A fresh preview holds the saved files, not what this tab wrote into
      // the one before it.
      if (options?.initialSync) previewWrittenRef.current = new Map();
      // A file matching what this tab last wrote and saved is skipped as
      // already there — unless a write of it is still unsettled. Undoing B
      // back to A while B's refused write waits for its retry, or while B's
      // write is unanswered, matched both, so the undo sent nothing and the
      // preview kept B. Sending it makes it the latest write of that file,
      // which also stands down the waiting retry (`superseded` below).
      const planned = planPreviewSync(
        files,
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(context.storefront.id, context.theme.id),
        previewWrittenRef.current,
        new Set([
          ...(options?.justSavedPaths ?? []),
          ...previewSyncUnsettledRef.current.keys(),
        ]),
      );
      // Every revision is told to the page, written or not. It is the
      // handshake the page stamps its selection reports with, and the editor
      // accepts only a report on the latest revision it asked for; a revision
      // the page never heard of would make every later click on the canvas
      // look stale.
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-update-theme-files",
        files: planned.map(({ path, content }) => ({ path, content })),
        styleRevision,
        ...(options?.renderDocument === undefined
          ? {}
          : { renderDocument: options.renderDocument }),
      });
      // The preview already holds everything this tab has saved, so there is
      // nothing to write and no hot update coming to confirm.
      if (planned.length === 0) {
        if (targetPreviewKey) {
          confirmPreviewStyleRevision({
            previewKey: targetPreviewKey,
            styleRevision,
          });
          // Saved into the preview by a server-side authoring operation: new
          // source there all the same.
          if (options?.justSavedPaths?.length) {
            previewCompileRecoveryRef.current.noteSourceWritten();
            reloadFrameAfterCompileFailure(targetPreviewKey);
          }
        }
        return styleRevision;
      }
      // Signed out, the write would only be refused, and it carries this
      // tab's unsaved drafts to the server; the page catches up once writes
      // resume and the drafts are saved through the ordinary path. Once the
      // same account is verified back it goes out again, saves still waiting
      // for the author: a frame that came up meanwhile needs it to confirm.
      if (
        editorSignedOut({
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
        })
      )
        return styleRevision;
      const sequence = ++previewSyncSequenceRef.current;
      for (const file of planned) {
        lastPreviewSyncByPathRef.current.set(file.path, sequence);
        previewSyncUnsettledRef.current.set(file.path, sequence);
      }
      // This write's paths are settled once it is answered for good, unless
      // a later write of the same path has taken them over.
      const settle = () => {
        for (const file of planned) {
          if (previewSyncUnsettledRef.current.get(file.path) === sequence) {
            previewSyncUnsettledRef.current.delete(file.path);
          }
        }
      };
      let awaitingRetry = false;
      // Only a write the server made is announced as written: that is what
      // makes the page pull the hot update and confirm the revision.
      const announceWritten = () => {
        postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
          type: "morph:storefront-preview-theme-files-written",
          styleRevision,
        });
      };
      // Files always go through the real preview server's filesystem. Vite
      // watches those files and applies them through HMR, preserving component
      // state. A write failure is also a reliable container-liveness signal,
      // unlike a browser-only ping that can survive after the port expires.
      void applyThemePreviewFiles({
        data: {
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
          files: planned,
        },
      })
        .then((result) => {
          // Which instance wrote, compared with the one this frame came
          // from. It may replace the frame; it changes nothing below.
          previewInstanceWatchRef.current?.observe(
            targetPreviewKey,
            result?.success === true
              ? parsePreviewServedInstance(result.data.servedInstance)
              : null,
          );
          // Nothing to update means nothing to wait for. The container was
          // started from this source, so the page is already showing it, and
          // no hot update is coming to say so. Confirming here is reporting
          // what the server checked, not assuming it — the alternative is an
          // editor that waits forever for an event that cannot arrive.
          if (
            result?.success === true &&
            result.data.changed.length === 0 &&
            targetPreviewKey
          ) {
            for (const file of planned) {
              previewWrittenRef.current.set(file.path, file.content);
            }
            confirmPreviewStyleRevision({
              previewKey: targetPreviewKey,
              styleRevision,
            });
            return;
          }
          if (result?.success === true) {
            for (const file of planned) {
              previewWrittenRef.current.set(file.path, file.content);
            }
            announceWritten();
            previewCompileRecoveryRef.current.noteSourceWritten();
            reloadFrameAfterCompileFailure(targetPreviewKey);
            return;
          }
          // Nothing was written: another tab has saved newer versions. The
          // preview is fine and shows that save; this tab is what is behind,
          // so it is told so rather than reconnected.
          if (result?.success === false && "stalePaths" in result) {
            // This revision is acknowledged as settled, not as our source
            // having landed. Never grant a fresh content baseline from it.
            if (previewSourceCandidateRef.current?.revision === styleRevision)
              previewSourceCandidateRef.current = null;
            const stalePaths = result.stalePaths as string[];
            const workspaceStore = useThemeWorkspaceStore.getState();
            // This tab's own save may have landed a moment ago and not yet
            // come back. Tried once more when it has, unless a later sync of
            // the same files has been sent meanwhile.
            if (
              !options?.retryAfterOwnSave &&
              awaitsOwnSave(
                stalePaths,
                workspaceStore.getWorkspaceFiles(
                  context.storefront.id,
                  context.theme.id,
                ),
              )
            ) {
              awaitingRetry = true;
              void waitForOwnSaves(
                () =>
                  useThemeWorkspaceStore
                    .getState()
                    .getWorkspaceFiles(context.storefront.id, context.theme.id),
                stalePaths,
              ).then(() => {
                // Settled here, before deciding: either a later write owns
                // these paths, or the retry below is that write.
                settle();
                const superseded = stalePaths.some(
                  (path) =>
                    lastPreviewSyncByPathRef.current.get(path) !== sequence,
                );
                if (superseded) return;
                postPreviewThemeFilesRef.current?.(files, {
                  ...options,
                  retryAfterOwnSave: true,
                });
              });
              return;
            }
            reportStalePreviewSync(stalePaths);
            // Nothing changed on the page, so this revision is what it shows
            // now: confirmed as such, which also ends a first sync. The notice
            // above is what says this tab's edit is not in it.
            if (targetPreviewKey) {
              confirmPreviewStyleRevision({
                previewKey: targetPreviewKey,
                styleRevision,
              });
            }
            return;
          }
          if (targetPreviewKey) {
            dispatchPreviewLifecycle({
              type: "automatic-recovery",
              key: targetPreviewKey,
              message:
                "Live Preview could not update its sandbox after one automatic reconnect. Retry Preview.",
              at: Date.now(),
            });
          }
        })
        .catch((error) => {
          // Refused for who is asking, not a sandbox that is gone:
          // reconnecting would be refused the same way.
          if (refusalOfError(error, "read")) {
            reportEditorReadFailure(
              {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
              },
              error,
            );
            return;
          }
          if (!targetPreviewKey) return;
          dispatchPreviewLifecycle({
            type: "automatic-recovery",
            key: targetPreviewKey,
            message:
              "Live Preview could not update its sandbox after one automatic reconnect. Retry Preview.",
            at: Date.now(),
          });
        })
        .finally(() => {
          if (!awaitingRetry) settle();
        });
      schedulePreviewRemeasureRef.current();
      return styleRevision;
    },
    [
      confirmPreviewStyleRevision,
      context.storefront.id,
      context.theme.id,
      reloadFrameAfterCompileFailure,
      reportStalePreviewSync,
      themeFilesQuery.data?.sourceGeneration,
    ],
  );
  postPreviewThemeFilesRef.current = postPreviewThemeFiles;
  // A route change wrote nothing through this tab: the start laid the route
  // files out. The page is given a revision with no files and told it was
  // written, which is what makes it pull what the dev server broadcast for
  // them (the framework's full reload).
  announceRouteChangeToFrameRef.current = (fixedPage) => {
    const frame = previewIframeRef.current?.contentWindow;
    if (!frame) return null;
    const styleRevision = latestStyleRevisionRef.current + 1;
    latestStyleRevisionRef.current = styleRevision;
    postEditorToPreviewMessage(frame, {
      type: "morph:storefront-preview-update-theme-files",
      files: [],
      styleRevision,
    });
    postEditorToPreviewMessage(frame, {
      type: "morph:storefront-preview-theme-files-written",
      styleRevision,
      ...(fixedPage ? { fixedPage: { added: fixedPage.added, routePath: fixedPage.routePath } } : {}),
    });
    return styleRevision;
  };
  useEffect(() => {
    if (
      !previewKey ||
      previewFrameReady?.key !== previewKey ||
      awaitingPageSource ||
      previewThemeFiles.length === 0 ||
      !shouldStartInitialPreviewSync(
        { key: previewKey, readySequence: previewFrameReady.sequence },
        initialPreviewSyncRef.current,
      )
    ) {
      return;
    }

    postPreviewThemeFiles(
      previewThemeFiles.map((file) => ({
        path: file.path,
        content: file.content,
      })),
      {
        initialSync: {
          key: previewKey,
          readySequence: previewFrameReady.sequence,
        },
      },
    );
  }, [
    awaitingPageSource,
    postPreviewThemeFiles,
    previewFrameReady,
    previewKey,
    previewThemeFiles,
  ]);

  useEffect(() => {
    previewHeartbeatRef.current = null;

    if (previewLifecycle.phase === "starting-server") {
      const timer = window.setTimeout(() => {
        dispatchPreviewLifecycle({
          type: "server-failed",
          message: "Live Preview server did not start in time. Retry Preview.",
        });
      }, PREVIEW_SERVER_TIMEOUT_MS);
      return () => window.clearTimeout(timer);
    }

    if (previewLifecycle.phase === "loading-frame" && previewLifecycle.key) {
      const key = previewLifecycle.key;
      const watchdog = createPreviewFrameLoadWatchdog({
        visibility: documentVisibility(),
        onExpire: (reason) => {
          dispatchPreviewLifecycle({
            type: "automatic-recovery",
            key,
            message: PREVIEW_FRAME_LOAD_FAILURE_MESSAGES[reason],
            at: Date.now(),
          });
        },
      });
      const entry = { key, watchdog };
      previewFrameLoadWatchdogRef.current = entry;
      return () => {
        watchdog.dispose();
        if (previewFrameLoadWatchdogRef.current === entry) {
          previewFrameLoadWatchdogRef.current = null;
        }
      };
    }

    if (previewLifecycle.phase === "syncing-source" && previewLifecycle.key) {
      const key = previewLifecycle.key;
      const timer = window.setTimeout(() => {
        dispatchPreviewLifecycle({
          type: "automatic-recovery",
          key,
          message: PREVIEW_SOURCE_FAILURE_MESSAGE,
          at: Date.now(),
        });
      }, PREVIEW_SOURCE_TIMEOUT_MS);
      return () => window.clearTimeout(timer);
    }

    if (previewLifecycle.phase !== "ready" || !previewLifecycle.key) {
      return;
    }

    const key = previewLifecycle.key;
    const heartbeat = {
      key,
      nextId: 0,
      lastSentAt: 0,
      lastPongAt: Date.now(),
      failed: false,
    };
    previewHeartbeatRef.current = heartbeat;

    const sendHeartbeat = () => {
      if (previewHeartbeatRef.current !== heartbeat) return;
      heartbeat.nextId += 1;
      heartbeat.lastSentAt = Date.now();
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-ping",
        heartbeatId: heartbeat.nextId,
      });
    };
    const checkHeartbeat = () => {
      if (previewHeartbeatRef.current !== heartbeat || heartbeat.failed) return;
      if (
        heartbeat.lastSentAt > heartbeat.lastPongAt &&
        Date.now() - heartbeat.lastPongAt >= PREVIEW_HEARTBEAT_TIMEOUT_MS
      ) {
        heartbeat.failed = true;
        dispatchPreviewLifecycle({
          type: "automatic-recovery",
          key,
          message: PREVIEW_LIVENESS_FAILURE_MESSAGE,
          at: Date.now(),
        });
      }
    };

    sendHeartbeat();
    const heartbeatTimer = window.setInterval(
      sendHeartbeat,
      PREVIEW_HEARTBEAT_INTERVAL_MS,
    );
    const checkTimer = window.setInterval(checkHeartbeat, 1_000);

    return () => {
      window.clearInterval(heartbeatTimer);
      window.clearInterval(checkTimer);
      if (previewHeartbeatRef.current === heartbeat) {
        previewHeartbeatRef.current = null;
      }
    };
  }, [
    postEditorToPreviewMessage,
    previewLifecycle.key,
    previewLifecycle.phase,
  ]);

  // ...and run it for as long as a frame is on its way to ready: while it
  // loads, and while it confirms the current source — a frame whose bridge
  // came up can still be stranded there by a restart. One probe spans both
  // phases, so reaching the second does not restart its clock. The timeouts
  // above stay the backstop. Only a server-confirmed "stale" acts, through
  // the same bounded recovery as every other failure.
  const previewProbeKey =
    previewLifecycle.key &&
    (previewLifecycle.phase === "loading-frame" ||
      previewLifecycle.phase === "syncing-source")
      ? previewLifecycle.key
      : null;
  useEffect(() => {
    if (!previewProbeKey) return;
    const key = previewProbeKey;
    const probe = startPreviewStaleProbe({
      probe: async () => {
        const previewOrigin = previewSourceOriginRef.current;
        if (!previewOrigin) return "unknown";
        const result = await probeThemePreviewAddress({
          data: {
            storefrontId: context.storefront.id,
            themeId: context.theme.id,
            previewOrigin,
          },
        }).catch((error: unknown) => {
          reportEditorReadFailure(
            { storefrontId: context.storefront.id, themeId: context.theme.id },
            error,
          );
          throw error;
        });
        const answer = result?.success === true ? result.data.state : "unknown";
        console.info(`[preview-probe] ${answer}`);
        return answer;
      },
      onStale: () =>
        dispatchPreviewLifecycle({
          type: "automatic-recovery",
          key,
          message: PREVIEW_ADDRESS_STALE_MESSAGE,
          at: Date.now(),
        }),
    });
    previewStaleProbeRef.current = probe;
    return () => {
      probe.stop();
      if (previewStaleProbeRef.current === probe) {
        previewStaleProbeRef.current = null;
      }
    };
  }, [context.storefront.id, context.theme.id, previewProbeKey]);

  useEffect(() => {
    // Only while the author actually has a preview to keep. A failed or
    // starting one has nothing to renew, and renewing for an editor nobody is
    // watching is how a container gets pinned awake for no reason. A Theme
    // that does not compile is still a preview the author is working on:
    // its fix is about to be written into this sandbox.
    if (
      (previewLifecycle.phase !== "ready" &&
        previewLifecycle.phase !== "theme-error") ||
      !previewLifecycle.key
    ) {
      return;
    }
    const key = previewLifecycle.key;
    let cancelled = false;

    const renew = () => {
      // The origin is part of the question. A dev server can keep running
      // behind a lapsed port, and re-exposing mints a new address, so asking
      // only whether the sandbox is busy would answer yes for a preview this
      // iframe can no longer reach.
      const previewOrigin = previewSourceOriginRef.current;
      if (!previewOrigin) return;
      if (
        editorSignedOut({
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
        })
      )
        return;
      const sentKey = previewKeyRef.current;
      void touchThemePreviewServer({
        data: {
          storefrontId: context.storefront.id,
          themeId: context.theme.id,
          previewOrigin,
        },
      })
        .then((result) => {
          if (cancelled) return;
          if (
            result?.success === true &&
            result.data.serving &&
            "servedInstance" in result.data
          ) {
            previewInstanceWatchRef.current?.observe(
              sentKey,
              parsePreviewServedInstance(result.data.servedInstance),
            );
          }
          // Only a definite "not serving" is acted on. A request that failed
          // for its own reasons says nothing about the sandbox, and tearing
          // down a working preview over a lost network call would be worse
          // than the stale frame this is here to catch.
          if (result?.success === true && result.data.serving === false) {
            dispatchPreviewLifecycle({
              type: "automatic-recovery",
              key,
              message: PREVIEW_SANDBOX_GONE_MESSAGE,
              at: Date.now(),
            });
          }
        })
        .catch((error) =>
          reportEditorReadFailure(
            { storefrontId: context.storefront.id, themeId: context.theme.id },
            error,
          ),
        );
    };

    const timer = window.setInterval(
      renew,
      PREVIEW_SANDBOX_RENEWAL_INTERVAL_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    context.storefront.id,
    context.theme.id,
    previewLifecycle.key,
    previewLifecycle.phase,
  ]);

  const getScopedOpKey = useCallback(
    (filePath: string) =>
      `${workspaceScope.storefrontId}:${workspaceScope.themeId}:${filePath}`,
    [workspaceScope],
  );

  const themeFileSaveStatus = useMemo(
    () =>
      Object.fromEntries(
        Object.values(workspaceFiles).map((file) => [
          file.path,
          file.saveState === "dirty"
            ? "dirty"
            : file.saveState === "debouncing" || file.saveState === "saving"
              ? "saving"
              : file.saveState === "error"
                ? "error"
                : file.saveState === "conflict"
                  ? "conflict"
                  : "saved",
        ]),
      ) as Record<string, "saved" | "dirty" | "saving" | "error" | "conflict">,
    [workspaceFiles],
  );

  const themeFileSaveErrors = useMemo(
    () =>
      Object.fromEntries(
        Object.values(workspaceFiles)
          .filter((file) => file.errorMessage)
          .map((file) => [file.path, file.errorMessage!]),
      ),
    [workspaceFiles],
  );

  const latestPublishedRevision = themeFilesQuery.data?.latestPublishedRevision;

  const publishedSnapshotMap = useMemo(
    () => publishedFileStates(latestPublishedRevision?.snapshot),
    [latestPublishedRevision],
  );
  const themeBinaryFiles = themeFilesQuery.data?.binaryFiles;

  // Source by its text, including unsaved drafts; binary files by digest, so
  // an image uploaded, replaced or removed since publishing counts too.
  const themeSourceDiff = useMemo(
    () =>
      describeThemeSourceChanges(
        [
          ...effectiveThemeFiles,
          ...(themeBinaryFiles ?? []).map((file) => ({
            path: file.path,
            digest: file.blobDigest,
          })),
        ],
        publishedSnapshotMap,
      ),
    [effectiveThemeFiles, themeBinaryFiles, publishedSnapshotMap],
  );

  // What this page's publish would seal: the page and the shared layout,
  // the same scope the server seals (`publishTemplate`). The page's own
  // document only (`pageDocument`): a borrowed or deleted page's draft is
  // not this page's unpublished change.
  const contentDiff = describeContentChanges({
    page: pageOwnTemplate,
    layout: layoutTemplate,
  });
  const hasUnpublishedChanges = contentDiff.changed || themeSourceDiff.changed;
  // Publish being lit with nothing edited is unfalsifiable from the outside,
  // so the reason travels with the state instead of having to be guessed.
  const unpublishedReason = describeUnpublishedChanges(
    themeSourceDiff,
    contentDiff,
  );

  type SavedThemeFile = StorefrontThemeFileDTO & {
    sourceGeneration?: number | null;
  };
  const saveThemeFileSequentially = useCallback(
    async (
      filePath: string,
      contentToSave: string,
      targetRevision: number,
      /**
       * The author asked for this save (a keyboard save, Check and save,
       * Save my changes). Only such a save may go while a save of this
       * Theme is unanswered; anything else is held. See `unconfirmedContent`.
       */
      confirmed = false,
      operationSave?:
        | {
            operation: "code-default";
            codeDefault: CodeDefaultWriteProof;
          }
        | {
            operation: "design-element";
            designElement: DesignElementOperation;
          }
        | { operation: "design-structure" },
      historyAttempt?: EditorHistoryAttempt,
    ): Promise<
      | { status: "saved"; file: SavedThemeFile }
      | { status: "superseded" }
      | { status: "source-conflict" }
      | { status: "auth-paused" }
      | { status: "file-conflict" }
    > => {
      if (historyAttempt && isEditablePublicTextPath(filePath)) {
        throw new Error(
          "Style history replay receipts are only supported for Theme source files.",
        );
      }
      const fileOpKey = getScopedOpKey(filePath);
      const themeOpKey = `${workspaceScope.storefrontId}:${workspaceScope.themeId}`;
      const onTheirWay = savesOnTheirWayRef.current;
      onTheirWay.set(filePath, (onTheirWay.get(filePath) ?? 0) + 1);
      const settled = () => {
        const left = (onTheirWay.get(filePath) ?? 1) - 1;
        if (left > 0) onTheirWay.set(filePath, left);
        else onTheirWay.delete(filePath);
      };

      return saveQueueRef.current.enqueue({
        queueKey: themeOpKey,
        fileKey: fileOpKey,
        revision: targetRevision,
        superseded: () => ({ status: "superseded" }) as const,
        task: async (): Promise<
          | { status: "saved"; file: SavedThemeFile }
          | { status: "superseded" }
          | { status: "source-conflict" }
          | { status: "auth-paused" }
          | { status: "file-conflict" }
        > => {
          const readCurrent = () =>
            useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[filePath];
          let current = readCurrent();
          if (!current)
            throw new Error(`Workspace file "${filePath}" is missing`);
          if (current.conflict)
            throw new Error("File has an unresolved conflict.");
          if (
            !confirmed &&
            unconfirmedPaths(
              useThemeWorkspaceStore
                .getState()
                .getWorkspaceFiles(
                  workspaceScope.storefrontId,
                  workspaceScope.themeId,
                ),
            ).length > 0
          ) {
            throw new Error(UNCONFIRMED_SAVE_HOLD);
          }

          // Read here, in the queue, after every save ahead of this one has
          // settled what it owned; see `styleReplayRole`.
          const styleReplay = liveStyleReplay(
            unconfirmedStyleHistoryRef.current,
            filePath,
            current.unconfirmedContent,
          );
          const replayRole = styleReplay
            ? styleReplayRole(
                styleReplay,
                historyAttempt,
                confirmed,
                contentToSave,
              )
            : undefined;
          const writeAttemptId =
            styleReplay &&
            (replayRole === "same-run" || replayRole === "check-and-save")
              ? styleReplay.writeAttemptId
              : historyAttempt
                ? crypto.randomUUID()
                : undefined;
          /**
           * Completes the stored replay's own history run, once, when this
           * save is not that run (which completes itself) but the evidence
           * says its write landed.
           */
          const confirmStoredReplay = (replay: UnconfirmedStyleHistoryReplay) => {
            if (unconfirmedStyleHistoryRef.current.get(filePath) === replay) {
              unconfirmedStyleHistoryRef.current.delete(filePath);
            }
            history.confirm(
              replay.attempt.entryId,
              replay.attempt.direction,
              replay.attempt.attemptId,
            );
          };

          markWorkspaceSaving(filePath, workspaceScope);

          try {
            // An earlier save of this file was sent and never answered. It
            // may have landed, so the server is asked before anything is
            // sent again; see `confirmLostSave`. With no answer this throws,
            // and the file stays as it is.
            if (current.unconfirmedContent !== undefined) {
              const confirmed: { file?: SavedThemeFile } = {};
              let styleReplayLanded = false;
              let latestDuringRecovery:
                StorefrontThemeFileDTO | null | undefined;
              let sourceGenerationDuringRecovery: number | undefined;
              await confirmLostSave({
                unconfirmedContent: current.unconfirmedContent,
                ...(styleReplay ? { isLanded: () => styleReplayLanded } : {}),
                readLatest: async () => {
                  const latestFile = await getStorefrontThemeFile({
                    data: {
                      storefrontId: context.storefront.id,
                      themeId: context.theme.id,
                      path: filePath,
                    },
                  }).catch((error: unknown) => {
                    reportEditorReadFailure(workspaceScope, error);
                    throw error;
                  });
                  let file: StorefrontThemeFileDTO | null;
                  if (latestFile.success) {
                    file = latestFile.data ?? null;
                  } else if (latestFile.error === "NOT_FOUND") {
                    file = null;
                  } else {
                    throw new Error(latestFile.message);
                  }

                  // A single-file read has the file id/version but no source
                  // generation. Read the existing workspace snapshot too;
                  // if the file moved between the two reads, decide nothing.
                  const latest = await listStorefrontThemeFiles({
                    data: {
                      storefrontId: context.storefront.id,
                      themeId: context.theme.id,
                    },
                  }).catch((error: unknown) => {
                    reportEditorReadFailure(workspaceScope, error);
                    throw error;
                  });
                  if (!latest.success) {
                    throw new Error(latest.message);
                  }
                  if (
                    !Number.isSafeInteger(latest.data.sourceGeneration) ||
                    latest.data.sourceGeneration < 1
                  ) {
                    throw new Error(
                      "Theme source generation was unavailable during save recovery.",
                    );
                  }
                  const snapshotFile = latest.data.files.find(
                    (candidate) => candidate.path === filePath,
                  );
                  const sameFileRead = file
                    ? snapshotFile?.id === file.id &&
                      snapshotFile.version === file.version &&
                      snapshotFile.lastWriteAttemptId ===
                        file.lastWriteAttemptId
                    : snapshotFile === undefined;
                  if (!sameFileRead) {
                    throw new Error(
                      "Theme file changed during save recovery read-back.",
                    );
                  }
                  sourceGenerationDuringRecovery = latest.data.sourceGeneration;
                  if (styleReplay) {
                    const exactLandedVersion = styleReplay.serverExists
                      ? Boolean(
                          file &&
                          file.id === styleReplay.serverFileId &&
                          styleReplay.serverVersion !== null &&
                          file.version === styleReplay.serverVersion + 1,
                        )
                      : Boolean(file && file.version === 1);
                    const landed = Boolean(
                      file &&
                      file.lastWriteAttemptId === styleReplay.writeAttemptId &&
                      // The receipt names the write; the bytes must still
                      // be the ones it wrote.
                      file.content === styleReplay.content &&
                      exactLandedVersion &&
                      sourceGenerationDuringRecovery ===
                        styleReplay.sourceGeneration + 1,
                    );
                    styleReplayLanded = landed;
                    const sameFileAtOriginalVersion = styleReplay.serverExists
                      ? Boolean(
                          file &&
                          file.id === styleReplay.serverFileId &&
                          file.version === styleReplay.serverVersion,
                        )
                      : file === null;
                    const notLanded =
                      sameFileAtOriginalVersion &&
                      sourceGenerationDuringRecovery ===
                        styleReplay.sourceGeneration;
                    if (!landed && !notLanded) {
                      const sameFileAtLandedVersion = file
                        ? styleReplay.serverExists
                          ? file.id === styleReplay.serverFileId &&
                            styleReplay.serverVersion !== null &&
                            file.version === styleReplay.serverVersion + 1 &&
                            file.lastWriteAttemptId ===
                              styleReplay.writeAttemptId
                          : file.version === 1 &&
                            file.lastWriteAttemptId ===
                              styleReplay.writeAttemptId
                        : false;
                      // Only the Theme moved: this file is as the replay
                      // left it (untouched, or holding exactly the replay's
                      // write) and the generation is past where that leaves
                      // it. Anything else about the file is a file conflict.
                      const overtakenBySource =
                        (sameFileAtOriginalVersion &&
                          sourceGenerationDuringRecovery !==
                            styleReplay.sourceGeneration) ||
                        (sameFileAtLandedVersion &&
                          file?.content === styleReplay.content &&
                          sourceGenerationDuringRecovery !==
                            styleReplay.sourceGeneration + 1);
                      if (overtakenBySource) {
                        // This file is where the replay left it, but the
                        // Theme moved on: the replay can no longer be
                        // confirmed (no evidence), and is not sent again.
                        // That answers the unknown write: the file is no
                        // longer unconfirmed, so its stored replay is no
                        // longer live (`liveStyleReplay` drops it); its
                        // history step stays open (not moved). The author's
                        // text stays as a source conflict against what the
                        // server holds now: saved plainly at that basis (no
                        // receipt), or replaced by the latest.
                        useThemeWorkspaceStore
                          .getState()
                          .keepAfterOvertakenSave(
                            filePath,
                            file
                              ? {
                                  id: file.id,
                                  version: file.version,
                                  content: file.content,
                                }
                              : null,
                            workspaceScope,
                          );
                        throw new Error(STYLE_REPLAY_OVERTAKEN_MESSAGE);
                      } else {
                        markWorkspaceConflict(
                          filePath,
                          file
                            ? {
                                kind: current.serverExists
                                  ? "modified"
                                  : "created",
                                remoteExists: true,
                                remoteFileId: file.id,
                                remoteVersion: file.version,
                                remoteContent: file.content,
                              }
                            : {
                                kind: "deleted",
                                remoteExists: false,
                                remoteFileId: null,
                                remoteVersion: null,
                                remoteContent: null,
                              },
                          workspaceScope,
                        );
                      }
                      throw new Error(
                        "The Theme file or source changed during Style history recovery. The original replay was not sent again.",
                      );
                    }
                  }
                  latestDuringRecovery = file;
                  return latestDuringRecovery;
                },
                markLanded: (latest) => {
                  confirmed.file = latest;
                  markWorkspaceSaved(
                    latest,
                    workspaceScope,
                    sourceGenerationDuringRecovery,
                  );
                },
              });
              if (styleReplay && confirmed.file) {
                if (
                  (replayRole !== "other" &&
                    styleReplay.content !== contentToSave) ||
                  confirmed.file.lastWriteAttemptId !==
                    styleReplay.writeAttemptId
                ) {
                  throw new Error(
                    "The Style history replay receipt did not match the original write.",
                  );
                }
                // Landed, proven by its receipt. A history run of it
                // completes itself when this returns; any other save
                // completes that run here.
                if (replayRole !== "same-run") confirmStoredReplay(styleReplay);
                if (replayRole !== "other") {
                  pendingDesignWritesRef.current.landed(
                    filePath,
                    targetRevision,
                  );
                  return {
                    status: "saved",
                    file: {
                      ...confirmed.file,
                      sourceGeneration: sourceGenerationDuringRecovery,
                    },
                  };
                }
                // Another save of the file: its own text goes next, as a
                // plain save against the version the replay landed as.
              }
              // What would be sent is what the server already holds.
              if (confirmed.file?.content === contentToSave) {
                pendingDesignWritesRef.current.landed(filePath, targetRevision);
                return {
                  status: "saved",
                  file: {
                    ...confirmed.file,
                    sourceGeneration: sourceGenerationDuringRecovery,
                  },
                };
              }
              if (!confirmed.file && latestDuringRecovery !== undefined) {
                const latest = latestDuringRecovery;
                const sameFileBaseline = latest
                  ? current.serverExists === true &&
                    current.serverFileId === latest.id &&
                    current.serverVersion === latest.version &&
                    (styleReplay || current.serverContent === latest.content)
                  : current.serverExists !== true;
                const acceptedGeneration = useThemeWorkspaceStore
                  .getState()
                  .getAcceptedSourceGeneration(workspaceScope);
                if (!sameFileBaseline) {
                  markWorkspaceConflict(
                    filePath,
                    latest
                      ? {
                          kind: current.serverExists ? "modified" : "created",
                          remoteExists: true,
                          remoteFileId: latest.id,
                          remoteVersion: latest.version,
                          remoteContent: latest.content,
                        }
                      : {
                          kind: "deleted",
                          remoteExists: false,
                          remoteFileId: null,
                          remoteVersion: null,
                          remoteContent: null,
                        },
                    workspaceScope,
                  );
                  return { status: "file-conflict" };
                }
                if (sourceGenerationDuringRecovery !== acceptedGeneration) {
                  useThemeWorkspaceStore
                    .getState()
                    .markSourceConflict(filePath, workspaceScope);
                  return { status: "source-conflict" };
                }
                if (latest) {
                  markWorkspaceSaved(
                    latest,
                    workspaceScope,
                    sourceGenerationDuringRecovery,
                  );
                }
                if (!styleReplay && latest?.content === contentToSave) {
                  pendingDesignWritesRef.current.landed(
                    filePath,
                    targetRevision,
                  );
                  return { status: "saved", file: latest };
                }
              }
              current = readCurrent();
              if (!current)
                throw new Error(`Workspace file "${filePath}" is missing`);
              if (current.conflict)
                throw new Error("File has an unresolved conflict.");
              markWorkspaceSaving(filePath, workspaceScope);
            }

            const acceptedGeneration = useThemeWorkspaceStore
              .getState()
              .getAcceptedSourceGeneration(workspaceScope);

            let res: Awaited<ReturnType<typeof saveStorefrontThemeFile>>;
            const sentAgainst = {
              serverFileId: current.serverFileId,
              serverVersion: current.serverVersion,
            };
            try {
              res = await sendEditorWrite(workspaceScope, "theme", () =>
                isEditablePublicTextPath(filePath)
                  ? writeThemePublicTextFile({
                      storefrontId: context.storefront.id,
                      themeId: context.theme.id,
                      path: filePath,
                      content: contentToSave,
                      precondition: themeFileWritePrecondition(current),
                      expectedSourceGeneration: acceptedGeneration,
                    })
                  : saveStorefrontThemeFile({
                      data: {
                        storefrontId: context.storefront.id,
                        themeId: context.theme.id,
                        path: filePath,
                        content: contentToSave,
                        ...themeFileWritePrecondition(current),
                        expectedSourceGeneration: acceptedGeneration,
                        ...(writeAttemptId ? { writeAttemptId } : {}),
                        ...(operationSave ?? {}),
                      },
                    }),
              );
            } catch (error) {
              if (isEditorWriteRefusedEarlier(error)) {
                // Answered: refused, for a sign-in that has been verified
                // since. Not unanswered, and not paused again. Reported as
                // this save's failure, with the edit kept — unless a newer
                // save of the file landed meanwhile, which it does not undo.
                if (!earlierRefusalStillApplies(sentAgainst, readCurrent())) {
                  return { status: "superseded" };
                }
                useThemeWorkspaceStore
                  .getState()
                  .markRefusedEarlier(filePath, workspaceScope);
                throw error;
              }
              if (!isEditorWritePaused(error)) {
                // Sent, and no answer came back: it may have landed. Nothing
                // more goes on its own until the server has been asked.
                useThemeWorkspaceStore
                  .getState()
                  .markUnconfirmed(filePath, contentToSave, workspaceScope);
                // A Check and save resend lost again keeps its stored replay
                // as it was: same run, same receipt, same basis.
                if (historyAttempt) {
                  unconfirmedStyleHistoryRef.current.set(filePath, {
                    attempt: historyAttempt,
                    content: contentToSave,
                    serverExists: current.serverExists,
                    serverFileId: current.serverFileId,
                    serverVersion: current.serverVersion,
                    writeAttemptId: writeAttemptId!,
                    sourceGeneration: acceptedGeneration,
                  });
                }
                throw new UnconfirmedThemeFileWriteError(error);
              }
              // Not sent, or refused for who is asking: the edit stays in the
              // workspace, marked, and goes when writes are resumed.
              useThemeWorkspaceStore
                .getState()
                .markAuthPaused(filePath, workspaceScope);
              return { status: "auth-paused" };
            }

            if (!res.success) {
              if (res.error === "SOURCE_GENERATION_CONFLICT") {
                // Shown by `EditorSourceConflictNotice` until it is resolved:
                // the edit is kept, and saving it is one press away.
                useThemeWorkspaceStore
                  .getState()
                  .markSourceConflict(filePath, workspaceScope);
                await queryClient.invalidateQueries({
                  queryKey: storefrontThemeFileQueries.tree(
                    context.storefront.id,
                    context.theme.id,
                  ).queryKey,
                });
                return { status: "source-conflict" };
              }

              if (
                res.error === "FILE_VERSION_CONFLICT" ||
                res.error === "VERSION_CONFLICT"
              ) {
                const latestRes = await getStorefrontThemeFile({
                  data: {
                    storefrontId: context.storefront.id,
                    themeId: context.theme.id,
                    path: filePath,
                  },
                }).catch(() => null);

                if (latestRes?.success && latestRes.data) {
                  markWorkspaceConflict(
                    filePath,
                    {
                      kind: current.serverExists ? "modified" : "created",
                      remoteExists: true,
                      remoteFileId: latestRes.data.id,
                      remoteVersion: latestRes.data.version,
                      remoteContent: latestRes.data.content,
                    },
                    workspaceScope,
                  );
                } else {
                  markWorkspaceConflict(
                    filePath,
                    {
                      kind: "deleted",
                      remoteExists: false,
                      remoteFileId: null,
                      remoteVersion: null,
                      remoteContent: null,
                    },
                    workspaceScope,
                  );
                }
              }
              if (
                operationSave?.operation === "design-element" &&
                res.error?.startsWith("DESIGN_ELEMENT_")
              ) {
                // Refused, and known to be: not an unknown outcome any more,
                // whatever an earlier unanswered send of it left marked.
                useThemeWorkspaceStore
                  .getState()
                  .markRefused(filePath, res.message, workspaceScope);
                throw new DesignElementRefusedError(res.message);
              }
              if (
                operationSave?.operation === "design-structure" &&
                res.error?.startsWith("DESIGN_STRUCTURE_")
              ) {
                // Refused by the structure guard: nothing was written, and
                // that is known.
                useThemeWorkspaceStore
                  .getState()
                  .markRefused(filePath, res.message, workspaceScope);
                throw new DesignStructureRefusedError(res.message);
              }
              throw new Error(res.message);
            }

            markWorkspaceSaved(res.data, workspaceScope);
            // The resend of a replay proven not landed, answered: this very
            // send carried the replay's receipt and basis, so the answer is
            // the evidence for that history run.
            if (
              replayRole === "check-and-save" &&
              styleReplay &&
              res.data.lastWriteAttemptId === styleReplay.writeAttemptId
            ) {
              confirmStoredReplay(styleReplay);
            }
            queryClient.setQueryData<ThemeFilesTreeQueryData | undefined>(
              storefrontThemeFileQueries.tree(
                context.storefront.id,
                context.theme.id,
              ).queryKey,
              (old) => {
                if (!old?.files || isThemePublicPath(filePath)) return old;
                const exists = old.files.some((file) => file.path === filePath);
                return {
                  ...old,
                  sourceGeneration:
                    res.data.sourceGeneration ?? old.sourceGeneration,
                  files: exists
                    ? old.files.map((file) =>
                        file.path === filePath
                          ? { ...file, ...res.data }
                          : file,
                      )
                    : [...old.files, res.data],
                };
              },
            );

            // Landed: this send's pending Design write, if it recorded one,
            // ends here, inside the queue, before anything queued behind it
            // runs. A record a newer send of the file owns stays.
            pendingDesignWritesRef.current.landed(filePath, targetRevision);
            return { status: "saved", file: res.data };
          } catch (error) {
            const afterError = useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[filePath];
            if (
              afterError?.saveState !== "conflict" &&
              afterError?.saveState !== "dirty"
            ) {
              markWorkspaceError(
                filePath,
                error instanceof Error ? error.message : "Save failed",
                workspaceScope,
              );
            }
            throw error;
          }
        },
      }).finally(settled);
    },
    [
      context.storefront.id,
      context.theme.id,
      getScopedOpKey,
      history,
      markWorkspaceConflict,
      markWorkspaceError,
      markWorkspaceSaved,
      markWorkspaceSaving,
      queryClient,
      workspaceScope,
    ],
  );

  /**
   * Lets a recorded entry call back into the saver that recorded it.
   *
   * The entry outlives the render that created it, so capturing the callback
   * directly would pin a stale closure over `themeFiles`.
   */
  /**
   * Lets publishing run a build even though the build handler is declared
   * after it. Following the same indirection this file already uses for
   * `handleUnifiedSaveFile`: naming the callback directly in a dependency
   * array would read it during render, before it exists.
   */
  const handleBuildPreviewRef = useRef<
    | ((
        publicationDraft?: PublicationBuildDraft,
        options?: { show?: boolean },
      ) => Promise<BuildAttempt>)
    | null
  >(null);
  /**
   * The drafts a toolbar build sealed into its content snapshot, by build.
   * Publishing reuses that build only while they are still the drafts being
   * published (`buildContentCurrent`).
   */
  const buildContentSealRef = useRef<{
    buildId: string;
    templateId: string;
    draftRevisionId: string;
    layoutDraftRevisionId: string | null;
  } | null>(null);

  const handleUnifiedSaveFileRef = useRef<
    | ((
        filePath: string,
        content: string,
        options?: {
          fromHistory?: boolean;
          renderDocument?: boolean;
          preserveCanvasPosition?: boolean;
          confirmed?: boolean;
          operation?: "code-default" | "design-element";
          codeDefault?: CodeDefaultWriteProof;
          designElement?: DesignElementOperation;
          historyReplay?: boolean;
          historyAttempt?: EditorHistoryAttempt;
          structureEdit?: boolean;
        },
      ) => Promise<unknown>)
    | null
  >(null);

  const handleUnifiedSaveFile = useCallback(
    async (
      filePath: string,
      content: string,
      options?: {
        fromHistory?: boolean;
        renderDocument?: boolean;
        preserveCanvasPosition?: boolean;
        /** The author asked for this save; see `saveThemeFileSequentially`. */
        confirmed?: boolean;
        operation?: "code-default" | "design-element";
        codeDefault?: CodeDefaultWriteProof;
        /**
         * A Design element edit (delete, sibling reorder). The server
         * recomputes and judges it rather than taking the content as is.
         */
        designElement?: DesignElementOperation;
        /**
         * A Design section structure edit (reorder, remove, bind) computed
         * on this tab's files. Recorded so that saving it again later, after
         * the Theme moved on, asks the structure lock again first.
         */
        structureEdit?: boolean;
        /**
         * The author takes the file over as theirs, in Code (Keep Mine): its
         * text goes as a plain save even if a Design write wrote it, and that
         * write is no longer pending.
         */
        codeOverwrite?: boolean;
        /**
         * Code mode saving text the author typed in this file; see
         * `PendingDesignSender.codeEdit`.
         */
        codeEdit?: boolean;
        /**
         * An undo or redo replaying a recorded edit. Refused by the server, it
         * is taken back like an edit is: the file returns to what it held
         * before the replay. (A resend, also `fromHistory`, is not: its draft
         * is the author's and is kept.)
         */
        historyReplay?: boolean;
        /** The exact Style history run whose unknown write is being sent. */
        historyAttempt?: EditorHistoryAttempt;
      },
    ) => {
      // Another history run of a file whose Style replay is still unknown —
      // a Style entry's, or any other entry's of the file (Code, Design
      // element, structure) — is refused before the workspace or the frame
      // shows its text; the queue asks the same again for Style runs, and
      // holds any other unconfirmed-file save.
      if (options?.historyAttempt || options?.historyReplay) {
        const stored = liveStyleReplay(
          unconfirmedStyleHistoryRef.current,
          filePath,
          useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            )[filePath]?.unconfirmedContent,
        );
        if (stored) {
          if (!options.historyAttempt) {
            throw new Error(STYLE_REPLAY_OTHER_RUN_MESSAGE);
          }
          styleReplayRole(
            stored,
            options.historyAttempt,
            options.confirmed ?? false,
            content,
          );
        }
      }
      // What this write is. Named by the caller, or else the pending Design
      // write whose very text this is, sent again by whoever asks (Code, a
      // publish flush, a resend): the same write, judged the same way.
      const sender = {
        origin: options?.structureEdit
          ? ({ kind: "structure-edit" } as const)
          : options?.operation === "design-element" && options.designElement
            ? ({
                kind: "design-element",
                designElement: options.designElement,
              } as const)
            : options?.operation === "code-default" && options.codeDefault
              ? ({
                  kind: "code-default",
                  codeDefault: options.codeDefault,
                } as const)
              : null,
        codeEdit: options?.codeEdit,
        codeOverwrite: options?.codeOverwrite,
      };
      let verdict = pendingDesignWritesRef.current.verdict(
        filePath,
        content,
        sender,
      );
      // Recorded here rather than at each call site: reordering siblings,
      // reordering sections, adding one and saving in Code mode all write a
      // whole file through this one path, and each would otherwise need its own
      // copy of the same before/after bookkeeping.
      //
      // Entries for this file stack rather than replace each other. Each one
      // holds the whole file before and after that write, so reversing them
      // newest-first walks the file back through exactly the states it passed
      // through — swapping two elements twice takes two presses to undo. That
      // only holds while every write to the file records an entry; the two
      // places that write one without recording retire its history instead.
      const priorLocal =
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          )[filePath]?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content ??
        null;
      const before = options?.fromHistory ? null : priorLocal;
      // What a refused Design element write is taken back to: the text before
      // an edit, or before an undo or redo replayed it.
      const takeBackTo = before ?? (options?.historyReplay ? priorLocal : null);
      const opKey = getScopedOpKey(filePath);
      pendingSaveWritesRef.current.cancel(opKey);

      updateWorkspaceLocal(filePath, content, workspaceScope);

      postPreviewThemeFiles(
        themeFiles.map((file) => ({
          path: file.path,
          content:
            useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[file.path]?.localContent ?? file.content,
        })),
        {
          preserveCanvasPosition: options?.preserveCanvasPosition,
          renderDocument: options?.renderDocument,
        },
      );

      if (verdict.kind === "held") {
        // Other text on top of a Design write of this file not yet saved. That
        // write may still be on its way: once the saves queued ahead have
        // run, it has landed (and this is an ordinary save) or not — refused,
        // or unanswered, and this stays held. A newer send or newer text of
        // the file while this waited replaces it: it stops here, and does not
        // claim a revision that would put older text after newer.
        const claimedBefore = saveQueueRef.current.latestRevision(opKey);
        await saveQueueRef.current
          .pending(`${workspaceScope.storefrontId}:${workspaceScope.themeId}`)
          ?.catch(() => {});
        const replaced =
          saveQueueRef.current.latestRevision(opKey) !== claimedBefore ||
          useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            )[filePath]?.localContent !== content;
        if (replaced) return null;
        verdict = pendingDesignWritesRef.current.verdict(
          filePath,
          content,
          sender,
        );
      }
      if (verdict.kind === "held") {
        // Sent as a plain save, it would carry the Design write's change
        // unchecked. Kept here, unsaved and marked; nothing is sent.
        markWorkspaceError(
          filePath,
          PENDING_DESIGN_WRITE_HELD_MESSAGE,
          workspaceScope,
        );
        throw new PendingDesignWriteHeldError(
          PENDING_DESIGN_WRITE_HELD_MESSAGE,
        );
      }
      const origin = verdict.kind === "operation" ? verdict.origin : null;

      const nextRevision = saveQueueRef.current.claimRevision(opKey);
      // Kept with its text and this send's revision for as long as the file
      // holds it unsaved; the revision says which send owns the record.
      pendingDesignWritesRef.current.sent(
        filePath,
        content,
        verdict,
        nextRevision,
      );

      let result: Awaited<ReturnType<typeof saveThemeFileSequentially>>;
      try {
        result = await saveThemeFileSequentially(
          filePath,
          content,
          nextRevision,
          options?.confirmed ?? false,
          origin?.kind === "code-default"
            ? { operation: "code-default", codeDefault: origin.codeDefault }
            : origin?.kind === "design-element"
              ? {
                  operation: "design-element",
                  designElement: origin.designElement,
                }
              : origin?.kind === "structure-edit"
                ? { operation: "design-structure" }
                : undefined,
          options?.historyAttempt,
        );
      } catch (error) {
        // A Design element edit the server refused is taken back, in the
        // workspace and in the frame, while it is still the latest thing in
        // this file: no later save of the file was asked for, and the file
        // still holds this edit's content. An edit made while the refusal was
        // on its way is the author's newest, and stays. Any other failure,
        // an unanswered save above all, keeps the content as it is.
        // A structure write the guard refused is the author's draft and is
        // kept (no revert, no resend); only an undo or redo replaying one is
        // taken back, as a replayed element edit is.
        const takeBack =
          takeBackTo !== null &&
          (error instanceof DesignElementRefusedError ||
            (error instanceof DesignStructureRefusedError &&
              options?.historyReplay === true));
        if (takeBack) {
          const stillThisEdit =
            saveQueueRef.current.latestRevision(opKey) === nextRevision &&
            useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[filePath]?.localContent === content;
          if (stillThisEdit && takeBackTo !== null) {
            updateWorkspaceLocal(filePath, takeBackTo, workspaceScope);
            postPreviewThemeFiles(
              themeFiles.map((file) => ({
                path: file.path,
                content:
                  useThemeWorkspaceStore
                    .getState()
                    .getWorkspaceFiles(
                      workspaceScope.storefrontId,
                      workspaceScope.themeId,
                    )[file.path]?.localContent ?? file.content,
              })),
            );
          }
        }
        throw error;
      }
      if (
        result.status === "superseded" ||
        result.status === "source-conflict" ||
        result.status === "auth-paused"
      ) {
        if (options?.historyReplay) {
          throw new Error(HISTORY_REPLAY_REFUSAL_MESSAGES[result.status]);
        }
        return null;
      }
      if (result.status === "file-conflict") {
        if (options?.historyReplay) {
          throw new Error(HISTORY_REPLAY_FILE_CONFLICT_MESSAGE);
        }
        return null;
      }
      // Only a landed write is reversible, and only one that actually changed
      // something: recording a no-op would spend an undo press doing nothing.
      if (before !== null && before !== content) {
        const codeDefaultOption =
          options?.operation === "code-default" && options.codeDefault
            ? options.codeDefault
            : undefined;
        // A Design element edit is replayed as itself (redo) or as its undo,
        // for the server to judge again on the files as they are then
        // (decision A, Q2). Never as a plain save of the recorded text.
        const designElementEdit =
          options?.operation === "design-element" &&
          options.designElement &&
          options.designElement.kind !== "undo"
            ? options.designElement
            : undefined;
        // A section structure edit is replayed as one, both ways, for the
        // structure guard to judge on the files as they are then.
        const structureEdit = options?.structureEdit === true;
        // A replay that did not land (superseded, a source conflict, a pause)
        // has not reversed anything: it throws, so the entry stays where it
        // is instead of the stack claiming a reversal storage never took.
        const replay = async (
          text: string,
          replayOptions: Parameters<
            NonNullable<typeof handleUnifiedSaveFileRef.current>
          >[2],
        ) => {
          const saved = await handleUnifiedSaveFileRef.current?.(
            filePath,
            text,
            replayOptions,
          );
          if (saved === null || saved === undefined) {
            throw new Error(HISTORY_REPLAY_NOT_SAVED_MESSAGE);
          }
          return saved;
        };
        history.record({
          label: `Edit · ${filePath.slice(filePath.lastIndexOf("/") + 1)}`,
          scope: themeFileHistoryScope(filePath),
          undo: () =>
            replay(before, {
              fromHistory: true,
              historyReplay: true,
              renderDocument: true,
              ...(codeDefaultOption
                ? {
                    operation: "code-default" as const,
                    codeDefault: {
                      ...codeDefaultOption,
                      expectedCurrentDefault: codeDefaultOption.value,
                      value: codeDefaultOption.expectedCurrentDefault,
                    },
                  }
                : designElementEdit
                  ? {
                      operation: "design-element" as const,
                      designElement: {
                        kind: "undo" as const,
                        edit: designElementEdit,
                      },
                    }
                  : structureEdit
                    ? { structureEdit: true }
                    : {}),
            }),
          redo: () =>
            replay(content, {
              fromHistory: true,
              historyReplay: true,
              renderDocument: true,
              ...(codeDefaultOption
                ? {
                    operation: "code-default" as const,
                    codeDefault: codeDefaultOption,
                  }
                : designElementEdit
                  ? {
                      operation: "design-element" as const,
                      designElement: designElementEdit,
                    }
                  : structureEdit
                    ? { structureEdit: true }
                    : {}),
            }),
        });
      }

      return result.file;
    },
    [
      getScopedOpKey,
      markWorkspaceError,
      saveThemeFileSequentially,
      themeFiles,
      updateWorkspaceLocal,
      workspaceScope,
      postPreviewThemeFiles,
    ],
  );

  handleUnifiedSaveFileRef.current = handleUnifiedSaveFile;

  const recordPausedStyleHistory = useCallback(
    (intent: PausedStyleHistoryIntent) => {
      const replayStyle = async (
        content: string,
        attempt: EditorHistoryAttempt,
      ) => {
        const files = useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          );
        const hasOnlyThisUnconfirmedFile =
          files[intent.path]?.unconfirmedContent !== undefined &&
          unconfirmedPaths(files).every((path) => path === intent.path);
        const previous = unconfirmedStyleHistoryRef.current.get(intent.path);
        if (
          previous?.attempt.entryId === attempt.entryId &&
          previous.attempt.direction === attempt.direction
        ) {
          unconfirmedStyleHistoryRef.current.set(intent.path, {
            ...previous,
            attempt,
          });
        }
        const save = handleUnifiedSaveFileRef.current;
        if (!save) throw new Error("Theme file history is not ready.");
        const saved = await save(intent.path, content, {
          fromHistory: true,
          historyReplay: true,
          renderDocument: true,
          confirmed: hasOnlyThisUnconfirmedFile,
          historyAttempt: attempt,
        });
        if (saved === null || saved === undefined) {
          throw new Error("The Style change was not saved.");
        }
        const pending = unconfirmedStyleHistoryRef.current.get(intent.path);
        if (pending?.attempt.attemptId === attempt.attemptId) {
          unconfirmedStyleHistoryRef.current.delete(intent.path);
        }
        return saved;
      };

      history.record({
        label: intent.label,
        scope: themeFileHistoryScope(intent.path),
        undo: (attempt) => {
          resetPreviewSelectionStyle();
          return replayStyle(intent.before, attempt);
        },
        redo: (attempt) => {
          resetPreviewSelectionStyle();
          return replayStyle(intent.after, attempt);
        },
      });
    },
    [history, resetPreviewSelectionStyle, workspaceScope],
  );
  recordPausedStyleHistoryRef.current = recordPausedStyleHistory;

  const settlePausedStyleHistoryWrite = useCallback(
    (filePath: string, content: string, result: unknown) => {
      const pending = pausedStyleHistoryRef.current.get(filePath);
      if (!pending?.length) return;
      if (result === null || typeof result !== "object") {
        pausedStyleHistoryRef.current.delete(filePath);
        return;
      }
      const saved = result as Partial<SavedThemeFile>;
      const first = pending[0];
      const last = pending[pending.length - 1];
      const sameBaseline = pending.every(
        (intent) =>
          intent.storefrontId === workspaceScope.storefrontId &&
          intent.themeId === workspaceScope.themeId &&
          intent.serverExists === first.serverExists &&
          intent.serverFileId === first.serverFileId &&
          intent.serverVersion === first.serverVersion &&
          intent.sourceGeneration === first.sourceGeneration,
      );
      const continuous = pending.every(
        (intent, index) =>
          index === 0 || pending[index - 1]?.after === intent.before,
      );
      if (
        !sameBaseline ||
        !continuous ||
        saved.path !== filePath ||
        saved.content !== content ||
        content !== last.after ||
        (first.serverExists &&
          (first.serverFileId === null ||
            first.serverVersion === null ||
            saved.id !== first.serverFileId ||
            typeof saved.version !== "number" ||
            saved.version <= first.serverVersion))
      ) {
        pausedStyleHistoryRef.current.delete(filePath);
        return;
      }
      const record = recordPausedStyleHistoryRef.current;
      if (!record) return;
      for (const intent of pending) record(intent);
      pausedStyleHistoryRef.current.delete(filePath);
    },
    [workspaceScope],
  );

  const handleRepairThemeLinkBinding = useCallback(
    async (filePath: string, fieldKey: string): Promise<boolean> => {
      if (refuseSectionTemplateWrite(filePath)) return false;
      const source =
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          )[filePath]?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content;
      if (!source) {
        toast.error(
          `Cannot repair link: source file ${filePath} is unavailable.`,
        );
        return false;
      }

      const result = patchThemeLinkBinding(source, fieldKey);
      if (!result.editable) {
        toast.warning(
          result.reason === "ambiguous"
            ? "This component has multiple hard-coded Links. Connect the intended one in Code mode."
            : "This link cannot be connected safely. Edit the binding in Code mode.",
        );
        return false;
      }

      try {
        const saved = await handleUnifiedSaveFile(filePath, result.code, {
          preserveCanvasPosition: true,
        });
        if (!saved) return false;
        toast.success("Link connected. The Page selector is now available.");
        return true;
      } catch {
        return false;
      }
    },
    [
      handleUnifiedSaveFile,
      refuseSectionTemplateWrite,
      themeFiles,
      workspaceScope,
    ],
  );

  /**
   * Switches a link between the router's `<Link>` and a plain `<a>`.
   *
   * Which element renders the link is what decides where it may point, so
   * choosing "this store" or "external" has to rewrite the source rather than
   * only change the stored value. Anything the rewrite cannot do unambiguously
   * is reported instead of guessed at.
   */
  const handleSwitchThemeLinkElement = useCallback(
    async (
      filePath: string,
      fieldKey: string,
      target: "router" | "anchor",
    ): Promise<boolean> => {
      if (refuseSectionTemplateWrite(filePath)) return false;
      const source =
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          )[filePath]?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content;
      if (!source) {
        toast.error(
          `Cannot switch link: source file ${filePath} is unavailable.`,
        );
        return false;
      }

      const result = patchThemeLinkElement(source, fieldKey, target);
      if (!result.editable) {
        toast.warning(
          result.reason === "ambiguous"
            ? "This component has several links bound to the same field. Switch the intended one in Code mode."
            : "This link cannot be switched safely. Edit it in Code mode.",
        );
        return false;
      }
      if (result.code === source) return true;

      try {
        const saved = await handleUnifiedSaveFile(filePath, result.code, {
          preserveCanvasPosition: true,
        });
        if (!saved) return false;
        toast.success(
          target === "router"
            ? "Switched to an in-store link."
            : "Switched to an external link.",
        );
        return true;
      } catch {
        return false;
      }
    },
    [
      handleUnifiedSaveFile,
      refuseSectionTemplateWrite,
      themeFiles,
      workspaceScope,
    ],
  );

  /**
   * The source a sibling swap would write, or null when it is refused (said,
   * and the preview put back) or changes nothing. Writes nothing.
   */
  const planThemeFileSiblingSwap = useCallback(
    (filePath: string, draggedNodeId: string, targetNodeId: string) => {
      // Every refusal puts the frame back: the bridge has already swapped
      // the two elements on the canvas.
      if (refuseSectionTemplateWrite(filePath)) {
        requestFrameReset();
        return null;
      }
      const workspaceFile = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        filePath
      ];
      const currentSource =
        workspaceFile?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content;
      if (!currentSource) {
        toast.error(`Cannot reorder: source file ${filePath} is unavailable.`);
        requestFrameReset();
        return null;
      }

      // The frame names the file and the two elements; that is not trusted
      // to mean an ordinary reorder. What the swap would move is judged here,
      // and again by the server, against the sections the file renders.
      const designElement = {
        kind: "swap-siblings",
        firstKey: draggedNodeId,
        secondKey: targetNodeId,
      } as const;
      const result = hasUnsavedThemeFileChanges(workspaceFile)
        ? null
        : applyDesignElementOperation(
            themeFiles,
            filePath,
            currentSource,
            designElement,
          );
      if (result?.status !== "ok") {
        const message =
          result === null
            ? DESIGN_ELEMENT_UNSAVED_MESSAGE
            : result.status === "unchanged"
              ? // Dropped where it already was. Nothing changed and nothing failed.
                null
              : result.error !== "DESIGN_ELEMENT_NOT_APPLICABLE"
                ? result.message
                : result.reason === "not-siblings"
                  ? "Only elements under the same source parent can be reordered."
                  : result.reason === "parse-error"
                    ? `Cannot reorder because ${filePath} contains a syntax error.`
                    : "This rendered element cannot be mapped to one unique source sibling.";
        if (message) {
          toast.warning(message);
          // The bridge has already swapped the two elements on the canvas.
          // Sending the unchanged source would not move them back (it is not
          // sent again), so the frame is replaced, as a withdrawn proposal's
          // is; never under an open inline edit (`requestFrameReset`).
          requestFrameReset();
        }
        return null;
      }
      return { code: result.code, designElement };
    },
    [requestFrameReset, refuseSectionTemplateWrite, themeFiles, workspaceScope],
  );

  const handleSwapThemeFileSiblings = useCallback(
    async (filePath: string, draggedNodeId: string, targetNodeId: string) => {
      const plan = planThemeFileSiblingSwap(
        filePath,
        draggedNodeId,
        targetNodeId,
      );
      if (!plan) return;
      try {
        await handleUnifiedSaveFile(filePath, plan.code, {
          operation: "design-element",
          designElement: plan.designElement,
        });
      } catch (error) {
        // Refused: `handleUnifiedSaveFile` has taken the edit back if it was
        // still the latest. Anything else may have landed (an unanswered
        // save is marked unconfirmed and asked about before anything else
        // goes), so the reorder stays as it is.
        if (error instanceof DesignElementRefusedError) {
          toast.warning(error.message);
          return;
        }
        toast.error(
          `Failed to reorder source elements: ${error instanceof Error ? error.message : "Save failed"}`,
        );
      }
    },
    [handleUnifiedSaveFile, planThemeFileSiblingSwap],
  );

  const handleResolveConflict = useCallback(
    async (filePath: string, resolution: "reload" | "force_mine") => {
      const resolved = resolveWorkspaceConflict(
        filePath,
        resolution,
        workspaceScope,
      );
      if (!resolved) return;

      if (resolution === "reload") {
        await queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.tree(
            context.storefront.id,
            context.theme.id,
          ).queryKey,
        });
        const workspace = useThemeWorkspaceStore.getState();
        if (!workspace.hasActiveConflictsOrErrors(workspaceScope)) {
          workspace.acceptRemoteGeneration(undefined, workspaceScope);
        }
        // The local content is now the remote version. Every entry for this
        // file describes the local edits that were just discarded, so replaying
        // one would bring them back over the version that won.
        history.discardScope(themeFileHistoryScope(filePath));
        postPreviewThemeFiles(
          themeFiles.flatMap((file) => {
            const current = useThemeWorkspaceStore
              .getState()
              .getWorkspaceFiles(
                workspaceScope.storefrontId,
                workspaceScope.themeId,
              )[file.path];
            return current
              ? [{ path: file.path, content: current.localContent }]
              : [];
          }),
        );
        toast.info(`Reloaded remote state of ${filePath}`);
        return;
      }

      const local = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        filePath
      ]?.localContent;
      if (local === undefined) return;
      toast.info(`Applying local version of ${filePath}...`);
      await handleUnifiedSaveFile(filePath, local, { codeOverwrite: true });
    },
    [
      context.storefront.id,
      context.theme.id,
      handleUnifiedSaveFile,
      history,
      queryClient,
      resolveWorkspaceConflict,
      themeFiles,
      workspaceScope,
    ],
  );

  // A build can finish after the author switches pages. Never apply the old
  // publish intent to the new page merely because its build completed.
  const publishTargetRef = useRef("");
  const publishDirtyFilesRef = useRef(monacoDirtyFiles);
  publishDirtyFilesRef.current = monacoDirtyFiles;
  const publishMountedRef = useRef(true);
  useEffect(() => {
    publishMountedRef.current = true;
    return () => {
      publishMountedRef.current = false;
    };
  }, []);
  // A source-only route initially borrows a template identity. Materializing
  // its own document is not a page switch; changing to another borrowed route
  // is. Bind the publish intent to the route when the URL names one.
  publishTargetRef.current = editorPublishTargetKey(
    workspaceScope,
    activeTemplate?.id,
    search.routePath,
  );

  /**
   * The page's own content Document and the shell's, as drafts a build can
   * seal: the route's Document confirmed (a source-only route borrows the
   * homepage until it has one) and each draft prepared by the Document writer
   * when it has none yet, or always when `alwaysPrepare`. What publishing this
   * page seals, and what a Build Preview of it shows. Null when it refused
   * and said why.
   */
  const prepareContentDraftForBuild = useCallback(
    async ({
      currentGeneration,
      verb,
      alwaysPrepare,
    }: {
      currentGeneration: number;
      verb: "publish" | "build";
      alwaysPrepare: boolean;
    }): Promise<{
      templateId: string;
      draftRevisionId: string | null;
      draftGeneration: number;
    } | null> => {
      if (!activeTemplate) return null;
      // One rule for a publish and a build (`pageDocument`): a document
      // borrowed for a page that has none of its own (Home of a Theme with no
      // `index` document), or the document of a page the Theme no longer
      // has, is not this page's content. Nothing of it is ensured, prepared
      // or sealed. A build of such a page is of the source alone and does
      // not come here (`handleToolbarBuildPreview`); a publish is refused
      // before it flushes anything (`handlePublish`).
      if (pageDocument.kind === "none") {
        toast.error(`Cannot ${verb}: ${publishUnavailableReason}`);
        return null;
      }
      const refreshTheme = () =>
        void queryClient.invalidateQueries({
          queryKey: storefrontThemeQueries.detail(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          ).queryKey,
        });
      let template = {
        id: activeTemplate.id,
        draftRevisionId: activeTemplate.draftRevisionId,
        draftGeneration: activeTemplate.draftGeneration,
      };
      let draftRevisionId =
        templateDraftRevisionIdRef.current.get(activeTemplate.id) ??
        activeTemplate.draftRevisionId;
      let draftGeneration =
        templateDraftGenerationRef.current.get(activeTemplate.id) ??
        activeTemplate.draftGeneration ??
        1;
      if (pageDocument.kind === "route-uncreated") {
        const routePath = pageDocument.routePath;
        // Extend the same idempotent route-document path used by Design writes.
        // No guessed document from the borrowed homepage enters publication.
        const ensured = await sendEditorWrite(workspaceScope, "theme", () =>
          ensureStorefrontThemeRouteTemplate({
            data: { ...workspaceScope, routePath },
          }),
        ).catch(() => null);
        if (!ensured?.success) {
          toast.error(
            ensured?.message ??
              `Cannot ${verb}: could not confirm this route's content document. Review the latest state and try again.`,
          );
          refreshTheme();
          return null;
        }
        template = ensured.data;
        draftRevisionId =
          templateDraftRevisionIdRef.current.get(template.id) ??
          template.draftRevisionId;
        draftGeneration =
          templateDraftGenerationRef.current.get(template.id) ??
          template.draftGeneration ??
          1;
      }
      for (const each of [template, layoutTemplate]) {
        const currentDraftId = each
          ? (templateDraftRevisionIdRef.current.get(each.id) ??
            each.draftRevisionId)
          : null;
        if (!each || (currentDraftId && !alwaysPrepare)) continue;
        const prepared = await sendEditorWrite(workspaceScope, "theme", () =>
          prepareInitialStorefrontThemeTemplateDraft({
            data: {
              storefrontId: workspaceScope.storefrontId,
              themeId: workspaceScope.themeId,
              templateId: each.id,
              expectedDraftGeneration:
                templateDraftGenerationRef.current.get(each.id) ??
                each.draftGeneration ??
                1,
              expectedSourceGeneration: currentGeneration,
              expectedDraftRevisionId: currentDraftId ?? undefined,
            },
          }),
        ).catch(() => {
          // Preparation may have landed even if its response was lost. Do not
          // retry it automatically or go on without the confirmed revision.
          toast.error(
            `Cannot ${verb}: could not confirm the initial content draft. Review the latest state and try again.`,
          );
          refreshTheme();
          return null;
        });
        if (!prepared) return null;
        if (!prepared.success) {
          toast.error(prepared.message);
          refreshTheme();
          return null;
        }
        templateDraftRevisionIdRef.current.set(
          each.id,
          prepared.data.draftRevisionId,
        );
        templateDraftGenerationRef.current.set(
          each.id,
          prepared.data.draftGeneration,
        );
        if (each.id === template.id) {
          draftRevisionId = prepared.data.draftRevisionId;
          draftGeneration = prepared.data.draftGeneration;
        }
        if (layoutTemplate && each.id === layoutTemplate.id) {
          layoutPreparationRef.current = chainLayoutPreparation(
            layoutPreparationRef.current,
            currentDraftId ?? null,
            prepared.data.draftRevisionId,
          );
        }
      }
      return { templateId: template.id, draftRevisionId, draftGeneration };
    },
    [
      activeTemplate,
      layoutTemplate,
      pageDocument,
      publishUnavailableReason,
      queryClient,
      workspaceScope,
    ],
  );

  const handlePublish = useCallback(
    async (
      /**
       * What the author confirmed goes live besides the page: the shared
       * layout draft the confirmation named, or null for this page only.
       * Sent with the publish, which is refused if the layout moved on.
       */
      scope: PublishScopeExpectation,
      note?: string,
      /**
       * `rebuild`: the author asked for a new build of this source after a
       * publish said its build cannot hide a section (M3 Hide). Nothing else
       * about the publish changes.
       */
      options: Readonly<{ rebuild?: boolean }> = {},
    ) => {
      lastPublishNoteRef.current = note;
      lastPublishScopeRef.current = scope;
      layoutPreparationRef.current = null;
      const publishTarget = publishTargetRef.current;
      // Publishing is not asking to save: whatever is unanswered is checked
      // and saved first, through Check and save, or nothing is published.
      if (
        unconfirmedContentRef.current.size > 0 ||
        unconfirmedPaths(
          useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            ),
        ).length > 0
      ) {
        toast.error(`Cannot publish: ${UNCONFIRMED_SAVE_HOLD}`);
        return;
      }
      if (monacoDirtyFiles.length > 0) {
        toast.error(
          `Cannot publish: save Code Editor changes first (${monacoDirtyFiles.join(", ")}).`,
        );
        return;
      }

      if (
        useThemeWorkspaceStore
          .getState()
          .hasActiveConflictsOrErrors(workspaceScope)
      ) {
        toast.error(
          "Cannot publish: resolve source conflicts/save errors first.",
        );
        return;
      }

      if (!activeTemplate) {
        toast.error("Cannot publish: template is missing.");
        return;
      }

      // A page that cannot be published (`pageDocument` none: its document
      // is borrowed, or the Theme no longer has the page) is refused here,
      // before anything is flushed: a queued shared-layout edit must not be
      // committed by a publish that then publishes nothing.
      if (pageDocument.kind === "none") {
        toast.error(`Cannot publish: ${publishUnavailableReason}`);
        return;
      }

      // 1. Flush any pending debounced props saves and await queued template mutations
      // Content the flush holds back (refused, failed or unanswered) stops
      // the publish here, with the reason it was held; nothing is resent.
      try {
        await flushTemplatePendingProps();
        // The shell is published with whatever page is being published, so its
        // pending edits have to be committed in the same breath.
        if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);
      } catch (error) {
        toast.error(
          `Cannot publish: ${
            error instanceof Error ? error.message : "Content is still saving."
          }`,
        );
        return;
      }

      const scopedPrefix = `${workspaceScope.storefrontId}:${workspaceScope.themeId}:`;
      for (const opKey of pendingSaveWritesRef.current.keys()) {
        if (opKey.startsWith(scopedPrefix)) {
          pendingSaveWritesRef.current.cancel(opKey);
          const filePath = opKey.slice(scopedPrefix.length);
          const content = useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            )[filePath]?.localContent;
          if (content !== undefined) {
            try {
              await handleUnifiedSaveFile(filePath, content);
            } catch (error) {
              toast.error(
                `Failed to save ${filePath}: ${
                  error instanceof Error ? error.message : "Save failed"
                }`,
              );
              return;
            }
          }
        }
      }

      const themeOpKey = `${workspaceScope.storefrontId}:${workspaceScope.themeId}`;
      const pendingThemeSave = saveQueueRef.current.pending(themeOpKey);
      if (pendingThemeSave) {
        await pendingThemeSave.catch(() => null);
      }

      const workspace = useThemeWorkspaceStore.getState();
      if (
        workspace.hasActiveConflictsOrErrors(workspaceScope) ||
        workspace.hasUnsavedEdits(workspaceScope)
      ) {
        toast.error(
          "Cannot publish: source workspace is not fully saved and conflict-free.",
        );
        return;
      }

      const currentGeneration = useThemeWorkspaceStore
        .getState()
        .getBaseSourceGeneration(workspaceScope);

      // Verify with server that no remote changes occurred behind user's back
      const refreshed = await themeFilesQuery.refetch();
      const serverGeneration = refreshed.data?.sourceGeneration;
      if (
        typeof serverGeneration === "number" &&
        serverGeneration !== currentGeneration
      ) {
        toast.error(
          "Cannot publish: remote source changes detected. Please reload/review files before publishing.",
        );
        return;
      }

      // Code-only authoring does not create a content revision. Publishing is
      // the explicit write that materializes the existing Document; it is not
      // a fake Design edit or a bypass of the normal publish preconditions.
      // Source generation alone cannot prove non-SSR HTML contains this draft.
      // SSR keeps the existing content-only publication behavior.
      // The page's own document's policy; a route whose document this
      // publish creates has none yet (a borrowed template's is not its).
      const pageRenderPolicy =
        pageDocument.kind === "document"
          ? pageDocument.template.document.renderPolicy
          : undefined;
      const requiresContentBuild =
        (pageRenderPolicy !== undefined &&
          pageRenderPolicy.mode !== "inherit" &&
          pageRenderPolicy.mode !== "ssr") ||
        (layoutTemplate?.document.websiteRenderPolicy !== undefined &&
          layoutTemplate.document.websiteRenderPolicy.mode !== "ssr");
      const buildPlan = (buildContentCurrent: boolean) =>
        resolvePublishBuildPlan({
          requiresContentBuild,
          hasBuild: Boolean(activeBuildPreview),
          buildSourceGeneration: activeBuildSourceGeneration,
          buildContentCurrent,
          currentSourceGeneration: currentGeneration,
          activeReleaseSourceGeneration:
            context.theme.activeRelease?.sourceGeneration ?? null,
          activeReleaseBuildBoundToContent:
            context.theme.activeRelease?.buildBoundToContent ?? false,
        });
      // A build this publish makes is sealed with the draft it publishes, and
      // sealing needs the draft in the Document writer's form. Known before
      // preparing whenever the build is not just stale content, so the draft
      // is prepared once.
      const preparedForSeal =
        requiresContentBuild ||
        options.rebuild === true ||
        buildPlan(true).action === "build";
      const prepared = await prepareContentDraftForBuild({
        currentGeneration,
        verb: "publish",
        alwaysPrepare: preparedForSeal,
      });
      if (!prepared) return;
      const publishTemplate = { id: prepared.templateId };
      let publishDraftRevisionId = prepared.draftRevisionId;
      let publishDraftGeneration = prepared.draftGeneration;
      if (!publishDraftRevisionId) {
        toast.error("Cannot publish: template draft revision is missing.");
        return;
      }

      if (
        activeBuildPreview &&
        (activeBuildPreview.status !== "succeeded" ||
          activeBuildSourceGeneration === null)
      ) {
        toast.error("Cannot publish: the selected Build Preview is not ready.");
        return;
      }

      // Publishing needs an artifact that matches the source being published.
      // Building is a step of publishing, not a thing to remember to do first:
      // every comparable platform either builds as part of publishing or has
      // already built automatically, and none makes the person trigger it.
      // A build carrying a content snapshot is the store as it was sealed;
      // it stands in for this publish only while that is the content now.
      const seal = buildContentSealRef.current;
      const buildContentCurrent =
        !activeBuildPreview?.contentPublicationId ||
        // Proven to hold none of its sealed content: any content may go out.
        activeBuildPreview.contentDependency === "independent" ||
        (seal !== null &&
          seal.buildId === activeBuildPreview.id &&
          seal.templateId === publishTemplate.id &&
          seal.draftRevisionId === publishDraftRevisionId &&
          seal.layoutDraftRevisionId ===
            (layoutTemplate
              ? (templateDraftRevisionIdRef.current.get(layoutTemplate.id) ??
                layoutTemplate.draftRevisionId ??
                null)
              : null));
      const plan: ReturnType<typeof buildPlan> = options.rebuild
        ? { action: "build" }
        : buildPlan(buildContentCurrent);

      let publishBuild = activeBuildPreview;
      if (plan.action === "build") {
        // Marked as publishing's own build so only this path reports progress on
        // the Publish button. A build the person started themselves is not a
        // publish in progress, and saying so would claim their store is about to
        // go live when nothing of the sort was asked for.
        setIsPublishBuilding(true);
        try {
          // The build publishing makes is sealed with the draft it publishes,
          // as a toolbar build is: whatever the build prerenders reads that
          // content, never none (a native build refuses to prerender content
          // it was not given), and Core's content check holds it to the same.
          // Only a build made because the sealed content went stale gets
          // here unprepared; its drafts exist, so this is the one preparation.
          if (!preparedForSeal) {
            const sealed = await prepareContentDraftForBuild({
              currentGeneration,
              verb: "publish",
              alwaysPrepare: true,
            });
            if (!sealed) return;
            if (
              sealed.templateId !== publishTemplate.id ||
              !sealed.draftRevisionId
            ) {
              toast.error(
                "Cannot publish: the page's content draft changed while preparing it. Review your changes and publish again.",
              );
              return;
            }
            publishDraftRevisionId = sealed.draftRevisionId;
            publishDraftGeneration = sealed.draftGeneration;
          }
          const layoutDraftRevisionId = layoutTemplate
            ? (templateDraftRevisionIdRef.current.get(layoutTemplate.id) ??
              layoutTemplate.draftRevisionId ??
              null)
            : null;
          const attempt = await handleBuildPreviewRef.current?.(
            {
              templateId: publishTemplate.id,
              expectedDraftRevisionId: publishDraftRevisionId,
              expectedDraftGeneration: publishDraftGeneration,
              expectedSourceGeneration: currentGeneration,
              expectedReleaseGeneration: context.theme.releaseGeneration ?? 1,
            },
            { show: false },
          );
          if (!attempt?.ok || !attempt.build) {
            // The build reported why it failed. Saying "publish failed" on top of
            // that would name the wrong step.
            return;
          }
          publishBuild = attempt.build;
          buildContentSealRef.current = {
            buildId: attempt.build.id,
            templateId: publishTemplate.id,
            draftRevisionId: publishDraftRevisionId,
            layoutDraftRevisionId,
          };
        } finally {
          setIsPublishBuilding(false);
        }
      }

      // Waiting is not permission to publish edits made during the build.
      // Keep the frozen build and the original draft/release CAS conditions;
      // refuse a changed target/source instead of rebuilding or replaying.
      const latestWorkspace = useThemeWorkspaceStore.getState();
      if (
        !publishMountedRef.current ||
        publishTargetRef.current !== publishTarget ||
        publishDirtyFilesRef.current.length > 0 ||
        latestWorkspace.hasUnsavedEdits(workspaceScope) ||
        latestWorkspace.hasActiveConflictsOrErrors(workspaceScope) ||
        latestWorkspace.getBaseSourceGeneration(workspaceScope) !==
          currentGeneration
      ) {
        toast.error(
          "Cannot publish: the page or source changed while building. Review your changes and publish again.",
        );
        return;
      }
      const latestFiles = await themeFilesQuery.refetch();
      if (
        !publishMountedRef.current ||
        publishTargetRef.current !== publishTarget ||
        publishDirtyFilesRef.current.length > 0 ||
        latestFiles.isError ||
        latestFiles.data?.sourceGeneration !== currentGeneration ||
        useThemeWorkspaceStore.getState().hasUnsavedEdits(workspaceScope) ||
        useThemeWorkspaceStore
          .getState()
          .hasActiveConflictsOrErrors(workspaceScope)
      ) {
        toast.error(
          "Cannot publish: could not confirm the unchanged source after building.",
        );
        return;
      }

      // The layout revision this publish's own preparation left stands for
      // the one the author confirmed; kept so a rebuild repeats this scope.
      const sealedScope = publishScopeAfterPreparation(
        scope,
        layoutPreparationRef.current,
      );
      lastPublishScopeRef.current = sealedScope;
      await publishMutation.mutateAsync({
        templateId: publishTemplate.id,
        sourceRevisionId: publishBuild?.sourceRevisionId,
        themeBuildId: publishBuild?.id,
        note: note?.trim() || undefined,
        expectedDraftRevisionId: publishDraftRevisionId,
        expectedDraftGeneration: publishDraftGeneration,
        expectedReleaseGeneration: context.theme.releaseGeneration ?? 1,
        expectedSharedLayoutRevisionId:
          sealedScope.expectedSharedLayoutRevisionId,
      });
    },
    [
      activeTemplate,
      pageDocument,
      publishUnavailableReason,
      search.routePath,
      activeBuildPreview,
      activeBuildSourceGeneration,
      context.storefront.id,
      context.theme.id,
      handleUnifiedSaveFile,
      monacoDirtyFiles,
      layoutTemplate,
      prepareContentDraftForBuild,
      publishMutation,
      queryClient,
      themeFilesQuery,
      updatePropsMutation,
      workspaceScope,
    ],
  );

  rebuildAndPublishRef.current = async () => {
    const scope = lastPublishScopeRef.current;
    if (!scope) return;
    await handlePublish(scope, lastPublishNoteRef.current, { rebuild: true });
  };

  const confirmPublish = useCallback(async () => {
    // Only a scope the confirmation established may be confirmed; unknown
    // never stands in for "this page only".
    const scope = publishScopeExpectation(publishScope);
    if (!scope) return;
    // Closed first: the run reports itself on the toolbar button, and leaving
    // the panel open over a disabled field only invites a second click.
    setIsPublishNoteOpen(false);
    const note = publishNote;
    setPublishNote("");
    await handlePublish(scope, note);
  }, [handlePublish, publishNote, publishScope]);

  const pendingSourceConflicts = useMemo(
    () => sourceConflictPaths(workspaceFiles),
    [workspaceFiles],
  );
  const [isSavingSourceConflicts, setIsSavingSourceConflicts] = useState(false);
  /**
   * Saves the edits a moved-on Theme refused, on top of what is there now.
   *
   * Accepting the newer generation only lets the saves be attempted; each
   * file is still written against the version this tab holds, so a file the
   * other side also changed comes back as a file conflict to resolve.
   *
   * A Design structure edit is sent only against a source the structure lock
   * was judged on and the generation of that same read: one read of the
   * newest Theme, made before anything is sent, and read again before such an
   * edit if a save earlier in the run moved the generation on. Accepting
   * whatever this tab had observed instead let a press during a read still in
   * flight resend against the generation already refused, and a lock judged
   * on this tab's older copies of files it never changed answer "not locked"
   * for a route the newest Theme locks.
   */
  const saveSourceConflicts = useCallback(async () => {
    const readFiles = () =>
      useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
    const acceptedGeneration = () =>
      useThemeWorkspaceStore
        .getState()
        .getAcceptedSourceGeneration(workspaceScope);
    /**
     * The newest stored Theme, its generation accepted to send against; null,
     * with the author told, when it cannot be read, or reads older than a save
     * this tab has already seen land.
     */
    const readNewest = async (): Promise<{
      files: readonly StorefrontThemeFileDTO[];
      sourceGeneration: number;
    } | null> => {
      const atLeast = acceptedGeneration();
      try {
        const read = await queryClient.fetchQuery({
          ...storefrontThemeFileQueries.tree(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          ),
          staleTime: 0,
        });
        if (
          Number.isInteger(read.sourceGeneration) &&
          read.sourceGeneration >= atLeast
        ) {
          useThemeWorkspaceStore
            .getState()
            .acceptRemoteGeneration(read.sourceGeneration, workspaceScope);
          return read;
        }
      } catch {
        // Told below.
      }
      toast.error(
        "Your changes were not saved: the latest version of the Theme could not be read. Your changes are kept; try again.",
      );
      return null;
    };
    setIsSavingSourceConflicts(true);
    try {
      // Nothing is sent, and nothing discarded, without it: the edits stay
      // unsaved and marked.
      let newest = await readNewest();
      if (!newest) return;
      // Design writes still exactly as Design wrote them. Code mode tracks
      // every unsaved file, these included, so it is told to leave them all:
      // the conflicted ones are sent below as the operation they were — a
      // structure edit checked against the structure lock first, a Design
      // element edit or a code default for the server to judge again — and
      // the rest (held by a pause, or unanswered) wait for their own path.
      // Only the author changing such a file in Code makes it theirs: then it
      // no longer matches, and Code saves it. Code being open, or showing the
      // file as unsaved, does not.
      //
      // Code mode keeps its own drafts, and its own record of which are
      // unsaved; saving through it is what clears that record. Whatever it
      // did not cover — an edit made in Design mode — goes through the same
      // save path directly.
      await editorCodeWorkspaceRef.current?.saveAll({
        confirmed: true,
        leave: pendingDesignWritesToLeave(),
      });
      const files = readFiles();
      for (const path of sourceConflictPaths(files)) {
        const content = files[path]?.localContent;
        if (content === undefined) continue;
        const resendAs = pendingDesignSaveOptions(path, content);
        if (resendAs.structureEdit) {
          // A save in this run landed and moved the generation on: the read
          // the lock would be judged on no longer matches what would be sent.
          if (newest.sourceGeneration !== acceptedGeneration()) {
            newest = await readNewest();
            if (!newest) return;
          }
          // The route as stored, among the newest stored files, except where
          // this tab holds an edit of its own not yet saved: is a structure
          // edit on it still allowed? A file this tab never changed counts as
          // stored, never as this tab's possibly older copy of it.
          const current = readFiles();
          const locked = themeRouteStructureLock(
            newest.files.map((file) => {
              const local = current[file.path];
              return file.path !== path &&
                local &&
                (local.dirty || local.saveState !== "clean")
                ? { ...file, content: local.localContent }
                : file;
            }),
            path,
          );
          if (locked) {
            // Not sent, not discarded: the edit stays here, unsaved and
            // marked, and the author decides, in Code if they want it.
            toast.error(`Your section change was not saved. ${locked}`);
            continue;
          }
        }
        await handleUnifiedSaveFile(path, content, {
          fromHistory: true,
          confirmed: true,
          ...resendAs,
        });
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not save your changes.",
      );
    } finally {
      setIsSavingSourceConflicts(false);
    }
  }, [
    handleUnifiedSaveFile,
    pendingDesignSaveOptions,
    pendingDesignWritesToLeave,
    queryClient,
    workspaceScope,
  ]);

  /**
   * The other way out of a source conflict: the author drops this tab's text
   * of those files and takes what the newest Theme holds. Nothing is sent.
   * Each file's history entries describe the text just replaced, so they are
   * retired (as Reload Remote does). A file whose last save is still
   * unanswered, that has a file conflict, or whose save is on its way, is
   * left to its own path; the newer generation is accepted only once no
   * source conflict remains, and never below what is accepted already.
   *
   * Asked first (`loadLatestPlan`, shown in a confirmation) and checked
   * again at confirm and once more when it runs. It runs as a task of the
   * Theme's save queue: saves queued before it finish first, and saves
   * queued after it see what it loaded.
   */
  const [loadLatestPlan, setLoadLatestPlan] =
    useState<LoadLatestPlan | null>(null);
  /** Loads queued or running; the notice's buttons wait for them. */
  const [loadsInProgress, setLoadsInProgress] = useState(0);
  const loadSequenceRef = useRef(0);
  const planLoadLatestNow = useCallback(
    () =>
      planLoadLatest(
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId),
        (path) =>
          savesOnTheirWayRef.current.has(path) ||
          pendingSaveWritesRef.current.has(getScopedOpKey(path)),
      ),
    [getScopedOpKey, workspaceScope],
  );
  const loadLatestForSourceConflicts = useCallback(
    async (confirmed: LoadLatestPlan) => {
      const store = () => useThemeWorkspaceStore.getState();
      const workspaceFiles = () =>
        store().getWorkspaceFiles(
          workspaceScope.storefrontId,
          workspaceScope.themeId,
        );
      const replaced: string[] = [];
      const removed: string[] = [];
      const kept: Array<{ path: string; reason: string }> = [
        ...confirmed.kept,
      ];
      const wanted = [...confirmed.replace];
      if (wanted.length === 0) {
        toast.info(describeLoadLatest({ replaced, removed, kept }));
        return;
      }
      const themeOpKey = `${workspaceScope.storefrontId}:${workspaceScope.themeId}`;
      // Each load its own key: a second one queues behind, never supersedes.
      loadSequenceRef.current += 1;
      const loadKey = `${themeOpKey}:load-latest:${loadSequenceRef.current}`;
      setLoadsInProgress((count) => count + 1);
      try {
        const done = await saveQueueRef.current.enqueue({
          queueKey: themeOpKey,
          fileKey: loadKey,
          revision: saveQueueRef.current.claimRevision(loadKey),
          superseded: () => false,
          task: async () => {
            const atLeast = store().getAcceptedSourceGeneration(workspaceScope);
            let read: {
              files: readonly StorefrontThemeFileDTO[];
              binaryFiles?: ReadonlyArray<{ path: string }>;
              sourceGeneration: number;
            } | null = null;
            try {
              const fetched = await queryClient.fetchQuery({
                ...storefrontThemeFileQueries.tree(
                  workspaceScope.storefrontId,
                  workspaceScope.themeId,
                ),
                staleTime: 0,
              });
              if (
                Number.isInteger(fetched.sourceGeneration) &&
                fetched.sourceGeneration >= atLeast
              ) {
                read = fetched;
              }
            } catch {
              // Told below.
            }
            if (!read) {
              toast.error(
                "The latest version of the Theme could not be read. Your changes are kept; try again.",
              );
              return false;
            }
            // Checked once more as it runs: what the saves ahead of it left.
            const now = planLoadLatestNow();
            for (const path of wanted) {
              const keptNow = now.kept.find((entry) => entry.path === path);
              if (keptNow) {
                kept.push(keptNow);
                continue;
              }
              if (!now.replace.includes(path)) {
                kept.push({ path, reason: LOAD_LATEST_KEPT_SETTLED });
                continue;
              }
              let latest: StorefrontThemeFileDTO | null = null;
              const text = read.files.find((file) => file.path === path);
              if (text) {
                latest = text;
              } else if (read.binaryFiles?.some((file) => file.path === path)) {
                if (!isEditablePublicTextPath(path)) {
                  kept.push({ path, reason: LOAD_LATEST_KEPT_UNREADABLE });
                  continue;
                }
                // Editable public text is listed with the binary files; its
                // text is read on its own.
                const single = await getStorefrontThemeFile({
                  data: {
                    storefrontId: workspaceScope.storefrontId,
                    themeId: workspaceScope.themeId,
                    path,
                  },
                }).catch(() => null);
                if (single?.success && single.data) {
                  latest = single.data;
                } else if (!(single && !single.success && single.error === "NOT_FOUND")) {
                  kept.push({ path, reason: LOAD_LATEST_KEPT_UNREADABLE });
                  continue;
                }
              }
              store().loadServerFile(
                path,
                latest
                  ? {
                      id: latest.id,
                      version: latest.version,
                      content: latest.content,
                    }
                  : null,
                workspaceScope,
              );
              (latest ? replaced : removed).push(path);
              pendingDesignWritesRef.current.forget(path);
              pausedStyleHistoryRef.current.delete(path);
              unconfirmedStyleHistoryRef.current.delete(path);
              history.discardScope(themeFileHistoryScope(path));
            }
            if (sourceConflictPaths(workspaceFiles()).length === 0) {
              store().acceptRemoteGeneration(
                Math.max(
                  read.sourceGeneration,
                  store().getAcceptedSourceGeneration(workspaceScope),
                ),
                workspaceScope,
              );
            }
            // The preview gets the files as they are now, from this read.
            const files = workspaceFiles();
            postPreviewThemeFiles(
              read.files.flatMap((file) => {
                const current = files[file.path];
                return current
                  ? [{ path: file.path, content: current.localContent }]
                  : [{ path: file.path, content: file.content }];
              }),
            );
            return true;
          },
        });
        if (done) toast.info(describeLoadLatest({ replaced, removed, kept }));
      } finally {
        setLoadsInProgress((count) => count - 1);
      }
    },
    [history, planLoadLatestNow, postPreviewThemeFiles, queryClient, workspaceScope],
  );

  /**
   * Writes paused on who is signed in, and what getting them going again
   * involves; see `editor-write-gate` and `EditorWritesPausedNotice`.
   */
  const writeGate = useEditorWriteGateStore((state) =>
    editorWriteGateFor(state.gates, workspaceScope),
  );
  const authPausedFiles = useMemo(
    () => authPausedPaths(workspaceFiles),
    [workspaceFiles],
  );
  const writesPaused = isEditorWriteGatePaused(writeGate);
  const pausedUnsavedCount =
    authPausedFiles.length +
    (writesPaused ? pendingPropsMapRef.current.size : 0);
  const [isResumingWrites, setIsResumingWrites] = useState(false);

  // A read that finds nobody signed in pauses writes too, before any write
  // has to be refused to find out.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "error") {
          reportEditorReadFailure(workspaceScope, event.action.error);
        }
      }),
    [queryClient, workspaceScope],
  );

  /**
   * The Theme refused or gone, as the latest read of it says — unless that
   * read was sent before a check of who is signed in that has read the Theme
   * since. A refusal stops writes here as one from a save would; reads alone
   * do not do that (`refusalOfError`), but this read is the Theme itself.
   */
  const currentThemeRead = currentThemeReadFailure(
    writeGate,
    themeRead,
    themeReadSentUnder,
  );
  const themeRefused =
    currentThemeRead === "access-denied" || currentThemeRead === "missing";
  useEffect(() => {
    if (!themeRefused) return;
    useEditorWriteGateStore
      .getState()
      .pause(workspaceScope, "ACCESS_DENIED", "theme");
  }, [themeRefused, workspaceScope]);

  /**
   * Closed to the author while another account is signed in, or the Theme is
   * refused or gone; see `resolveEditorLock`. Nothing is unmounted: the
   * unsaved work stays in this tab, out of reach, and no write sends it (reads
   * still go out; see `resolveEditorLock` for what is and is not sent).
   * Derived from the gate on every render; nothing is remembered between
   * renders, so a render React discards cannot leave a stale answer behind.
   */
  const editorLock = resolveEditorLock(writeGate, currentThemeRead);

  /**
   * Whether the author's edits are stored, decided from what is held now —
   * never from a response arriving, which may answer an older write. See
   * `resolveEditorSaveState`. Shown apart from the publish state, which only
   * means anything once this is "saved".
   */
  const saveState = resolveEditorSaveState({
    saving:
      contentWrites.sending ||
      draftSaveState === "saving" ||
      Object.values(workspaceFiles).some((file) => file.saveState === "saving"),
    outOfDate: Object.keys(contentConflicts).length > 0,
    failed:
      draftSaveState === "error" ||
      contentWrites.failed ||
      Object.keys(themeFileSaveErrors).length > 0,
    unsaved:
      fieldDraft ||
      inlineEditOpen ||
      contentWrites.pending ||
      unconfirmedContentCount > 0 ||
      monacoDirtyFiles.length > 0 ||
      Object.values(workspaceFiles).some(
        (file) => file.dirty || file.saveState === "debouncing",
      ),
  });
  const fieldsAwaitingReselection = Array.from(
    pendingPropsMapRef.current.values(),
  ).flatMap((entry) =>
    fieldsNeedingReselection(entry, currentContentSourceGeneration()).map(
      (path) => `${entry.sectionId}.${path}`,
    ),
  );

  // What leaving or switching pages has to wait for, and how it is sent.
  // Everything goes through the save paths the edits would have used anyway;
  // nothing here is a second way to write.
  leavePortsRef.current = {
    hasOpenEdit: () => inlineEditOpenRef.current,
    finishOpenEdit: (commit) => {
      if (!inlineEditOpenRef.current) return Promise.resolve(true);
      const requestId = (inlineFinishSequenceRef.current += 1);
      // What is being asked for, recorded here: the field the author is
      // editing, in the document now framed. The answer is checked against
      // this, not taken from the preview's word.
      const target = previewSelection.currentTarget();
      inlineFinishRequestRef.current =
        commit &&
        previewKeyRef.current &&
        target?.sectionId &&
        target.fieldKey &&
        target.fieldPath
          ? {
              id: requestId,
              previewKey: previewKeyRef.current,
              sectionId: target.sectionId,
              fieldKey: target.fieldKey,
              fieldPath: target.fieldPath,
            }
          : null;
      return new Promise<boolean>((resolve) => {
        // A preview that never answers must not hold the author here.
        const timer = setTimeout(() => {
          inlineEditEndedRef.current.delete(ended);
          inlineFinishRequestRef.current = null;
          resolve(false);
        }, INLINE_EDIT_FINISH_TIMEOUT_MS);
        const ended = (finished: boolean) => {
          clearTimeout(timer);
          resolve(finished);
        };
        inlineEditEndedRef.current.add(ended);
        postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
          type: "morph:storefront-preview-finish-inline-text",
          commit,
          requestId,
        });
      });
    },
    hasPendingWrites: (kind) => {
      const files = Object.values(
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          ),
      );
      // Waiting out a debounce, or sent and not answered: what a page switch
      // would race.
      if (
        contentSendingRef.current > 0 ||
        pendingPropsTimersRef.current.size > 0 ||
        pendingSaveWritesRef.current.size > 0 ||
        files.some(
          (file) =>
            file.saveState === "debouncing" || file.saveState === "saving",
        )
      ) {
        return true;
      }
      // Held, not waiting: a failed save, a conflict, an unanswered write, a
      // paused one. Nothing here sends it, but the author is told before the
      // page changes, as before leaving: the draft stays either way.
      if (
        pendingPropsMapRef.current.size > 0 ||
        unconfirmedContentRef.current.size > 0 ||
        files.some(
          (file) =>
            file.dirty ||
            file.saveState === "conflict" ||
            file.saveState === "error",
        )
      ) {
        return true;
      }
      // Code drafts save themselves and stay across a page switch; leaving
      // the editor takes them away. Read now: the dirty-path summary reaches
      // the shell a render after a save.
      if (kind === "switch-page") return false;
      return editorCodeWorkspaceRef.current?.hasUnsavedDrafts() ?? false;
    },
    flush: async (kind) => {
      const readFiles = () =>
        useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          );
      // Paused: nothing may be sent, and leaving is not the author saying to.
      const refusal = editorWriteRefusal(
        editorWriteGateFor(
          useEditorWriteGateStore.getState().gates,
          workspaceScope,
        ),
        "theme",
      );
      if (refusal) {
        return { saved: false, reason: new EditorWritePaused(refusal).message };
      }
      // An earlier save went unanswered: nothing more is sent until the
      // author checks, and leaving is not checking.
      if (
        unconfirmedContentRef.current.size > 0 ||
        unconfirmedPaths(readFiles()).length > 0
      ) {
        return { saved: false, reason: UNCONFIRMED_SAVE_HOLD };
      }

      const failures: string[] = [];
      // Content waiting out its debounce goes now, through the same commit
      // its timer would have run. Content held after a failure or a conflict
      // is not sent again: that stays the author's call.
      for (const [key, timer] of Array.from(pendingPropsTimersRef.current)) {
        clearTimeout(timer);
        pendingPropsTimersRef.current.delete(key);
        const entry = pendingPropsMapRef.current.get(key);
        const templateId = entry
          ? templateIdOfPendingContentKey(key, entry.sectionId)
          : null;
        if (!templateId || key in contentConflictsRef.current) continue;
        await commitSectionPending(
          templateId,
          key,
          true,
          false,
          undefined,
          undefined,
          "leave",
        ).catch((error: unknown) => {
          failures.push(
            error instanceof Error && error.message
              ? error.message
              : "Content could not be saved.",
          );
        });
      }
      // Content already sent: its answer, not a guess about it.
      await Promise.all(
        Array.from(templateMutationQueueRef.current.values(), (queued) =>
          queued.catch(() => {}),
        ),
      );

      const scopedPrefix = `${workspaceScope.storefrontId}:${workspaceScope.themeId}:`;
      const flushedPaths = pendingSaveWritesRef.current
        .keys()
        .filter((key) => key.startsWith(scopedPrefix))
        .map((key) => key.slice(scopedPrefix.length));
      await pendingSaveWritesRef.current.flush((key) =>
        key.startsWith(scopedPrefix),
      );
      await saveQueueRef.current
        .pending(`${workspaceScope.storefrontId}:${workspaceScope.themeId}`)
        ?.catch(() => {});
      for (const path of flushedPaths) {
        const file = readFiles()[path];
        if (file && file.saveState !== "clean") {
          failures.push(file.errorMessage ?? `${path} could not be saved.`);
        }
      }

      // Code drafts save on their own after a pause; leaving the editor
      // sends them now, as switching to Design does.
      if (
        kind === "leave-editor" &&
        (editorCodeWorkspaceRef.current?.hasUnsavedDrafts() ?? false)
      ) {
        const flushed =
          (await editorCodeWorkspaceRef.current?.flushPendingChanges()) ??
          false;
        if (!flushed) failures.push("Code changes could not be saved.");
      }

      if (failures.length > 0) return { saved: false, reason: failures[0]! };
      if (leavePortsRef.current.hasPendingWrites(kind)) {
        return {
          saved: false,
          reason:
            // "Keep mine" does not save a list both sides changed; see
            // `heldContentMessage`.
            Object.keys(listConflictsRef.current).length > 0
              ? heldContentMessage({
                  hasListConflict: true,
                  listExits: listExitsOf(
                    listConflictsRef.current,
                    listDiscardControlRef.current,
                    listOwnedHereRef.current,
                  ),
                })
              : Object.keys(contentConflictsRef.current).length > 0
                ? "Some content is out of date with the document. Use Load latest, keep mine first."
                : Object.values(readFiles()).some(
                      (file) => file.saveState === "conflict",
                    )
                  ? "A source file was changed elsewhere. Resolve the conflict first; your changes are kept."
                  : (Object.values(readFiles()).find(
                      (file) => file.errorMessage,
                    )?.errorMessage ?? "Some changes have not been saved."),
        };
      }
      return { saved: true };
    },
    discard: (kind) => {
      // A page switch keeps the drafts in this tab; leaving takes them away,
      // and nothing may be sent for an author who chose not to wait.
      if (kind !== "leave-editor") return;
      for (const timer of pendingPropsTimersRef.current.values()) {
        clearTimeout(timer);
      }
      pendingPropsTimersRef.current.clear();
      for (const key of pendingSaveWritesRef.current.keys()) {
        pendingSaveWritesRef.current.cancel(key);
      }
    },
    onBlocked: (_kind, why) => {
      // A newer navigation took over, and owns the pending route now.
      if (why === "superseded") return;
      // The switch asked for is not happening. Left pending, the route
      // would be asked for again on a later render, and the author would be
      // taken there after all.
      setPendingRoutePath(null);
      setPendingRouteSelection(null);
      // The frame went to that page by itself and is still there. Asked
      // nothing, it would report that page again, and the switch would be
      // asked for, and the author asked, again.
      if (frameFollowRef.current !== null) {
        frameFollowRef.current = null;
        frameFollowOriginRef.current = null;
        returnFrameToPageRef.current();
      }
      if (why === "kept-editing") {
        toast.info("Stayed on this page because you kept editing.", {
          id: "editor-leave-kept-editing",
        });
      }
    },
  };

  /**
   * Commits a text field the author is still typing in.
   *
   * Inspector fields hand their value to the save path on blur. A navigation
   * or a reload does not blur them, so the typed text would be neither saved
   * nor warned about. Blurring runs the field's own commit synchronously,
   * which puts the edit in the pending writes before they are looked at.
   */
  const commitFocusedField = useCallback(() => {
    const focused = document.activeElement;
    if (
      (focused instanceof HTMLInputElement ||
        focused instanceof HTMLTextAreaElement) &&
      focused.closest("[data-morph-editor]")
    ) {
      focused.blur();
    }
  }, []);

  // The value a focused editor text field holds in the save paths, for
  // `hasAnyUnsavedEdit`: taken when it gains focus, moved on when content is
  // staged from it (`focusedFieldTracker.staged`), dropped when it blurs.
  useEffect(() => {
    const entered = (event: FocusEvent) => {
      const field = event.target;
      if (isEditorTextField(field)) {
        focusedFieldTracker.focused(field, field.value);
      }
    };
    const left = (event: FocusEvent) => {
      if (event.target instanceof Element) {
        focusedFieldTracker.left(event.target);
      }
    };
    // Around React's own handlers, which run between the two: captured on the
    // way down, cleared on the way back up.
    const inputStarted = (event: Event) => {
      inputDispatchFieldRef.current = isEditorTextField(event.target)
        ? event.target
        : null;
    };
    const inputEnded = () => {
      inputDispatchFieldRef.current = null;
    };
    document.addEventListener("focusin", entered, true);
    document.addEventListener("focusout", left, true);
    document.addEventListener("input", inputStarted, true);
    document.addEventListener("input", inputEnded);
    return () => {
      document.removeEventListener("focusin", entered, true);
      document.removeEventListener("focusout", left, true);
      document.removeEventListener("input", inputStarted, true);
      document.removeEventListener("input", inputEnded);
    };
  }, [focusedFieldTracker]);

  // Read when a navigation is asked about, so the guard needs no re-register.
  const contextTemplatesRef = useRef(context.templates);
  contextTemplatesRef.current = context.templates;

  /**
   * What `isRouteDocumentAdoption` is judged on, read when asked: the route
   * documents the server answered this editor's own creates with, and which
   * of this Theme's documents are shared rather than a route's own. The leave
   * guard and the selection reset both decide from this one reading.
   */
  const routeDocumentAdoptionKnown = useCallback(
    () => ({
      createdRouteDocuments: new Map(
        Array.from(routeTemplateIdsRef.current).flatMap(([placeholder, id]) => {
          const routePath = routePathFromTemplatePlaceholder(placeholder);
          return routePath === null ? [] : [[routePath, id] as const];
        }),
      ),
      isSharedDocument: (templateId: string) =>
        contextTemplatesRef.current.some(
          (template) => template.id === templateId && !template.routePath,
        ),
    }),
    [],
  );

  useEffect(() => {
    if (!navigationGuardRef) return;
    navigationGuardRef.current = (kind, navigation) => {
      // The editor moving its own URL onto the route document its write just
      // created: same page, nothing to wait for or to commit.
      if (
        kind === "switch-page" &&
        navigation &&
        isRouteDocumentAdoption(
          navigation.current,
          navigation.next,
          routeDocumentAdoptionKnown(),
        )
      ) {
        return Promise.resolve(false);
      }
      // W1 change 3: the switch the editor asked for because the frame went
      // there (`frame-follow`) is refused while anything is unsaved, before
      // any field is blurred or any edit finished: only the author's Go
      // there may send what is held.
      const followTo = frameFollowNavigationRef.current;
      frameFollowNavigationRef.current = null;
      const nextRoutePath = navigation?.next.search.routePath;
      if (
        kind === "switch-page" &&
        followTo !== null &&
        (!navigation ||
          editorRoutePathsMatch(
            followTo,
            typeof nextRoutePath === "string" ? nextRoutePath : undefined,
          )) &&
        hasAnyUnsavedEdit()
      ) {
        holdFrameFollow(followTo);
        return Promise.resolve(true);
      }
      commitFocusedField();
      return leaveGuard.request(kind);
    };
    return () => {
      navigationGuardRef.current = null;
    };
  }, [
    commitFocusedField,
    hasAnyUnsavedEdit,
    holdFrameFollow,
    leaveGuard,
    navigationGuardRef,
    routeDocumentAdoptionKnown,
  ]);

  // Reloading or closing the tab cannot be held for a save, only warned
  // about. Asked at the moment of leaving, so an edit made a moment earlier
  // counts; and only when something is not stored. The browser's own words
  // are shown, and they never claim anything will be saved.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      commitFocusedField();
      // Text still open on the canvas cannot be committed from here: the
      // preview would answer after this page is gone. It is warned about.
      if (
        !inlineEditOpenRef.current &&
        !leavePortsRef.current.hasPendingWrites("leave-editor")
      ) {
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [commitFocusedField]);

  // Another tab can sign this browser out, or into another account, without
  // any request of this editor being refused — the other account may be
  // allowed to write. So each time the editor comes back into view it asks
  // who is signed in, before the author's next edit can be sent.
  useEffect(() => {
    const ownerUserId = currentUser?.id;
    if (!ownerUserId) return;
    let inFlight = false;
    let lastAskedAt = 0;
    const ask = () => {
      if (document.visibilityState !== "visible" || inFlight) return;
      if (Date.now() - lastAskedAt < 2_000) return;
      inFlight = true;
      lastAskedAt = Date.now();
      // An answer asked before the author's latest sign-in was verified says
      // nothing about it; see `isEarlierSignInRefusal`.
      const sentUnder = currentRequestStamp();
      void getSession()
        .then((session) => {
          const gates = useEditorWriteGateStore.getState();
          const userId = session?.user?.id;
          if (!userId)
            gates.pause(workspaceScope, "AUTH_REQUIRED", "theme", sentUnder);
          else if (userId !== ownerUserId) gates.writerChanged(workspaceScope);
        })
        // No answer is no evidence either way; the next write will tell.
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    window.addEventListener("focus", ask);
    document.addEventListener("visibilitychange", ask);
    return () => {
      window.removeEventListener("focus", ask);
      document.removeEventListener("visibilitychange", ask);
    };
  }, [currentUser?.id, workspaceScope]);

  // The drafts held while paused belong to the account that made them.
  useEffect(() => {
    if (!writesPaused || !currentUser?.id) return;
    useEditorWriteGateStore
      .getState()
      .claimOwner(workspaceScope, currentUser.id);
  }, [currentUser?.id, workspaceScope, writesPaused]);

  // Every request this editor makes says which account it belongs to, and
  // the server refuses one whose session belongs to someone else.
  useEffect(() => {
    setActiveEditorWriter(currentUser?.id ?? null);
    return () => setActiveEditorWriter(null);
  }, [currentUser?.id]);

  const openSignInTab = useCallback(() => {
    window.open("/sign-in", "_blank", "noopener");
  }, []);

  const checkWriterAgain = useCallback(async () => {
    const epoch = useEditorWriteGateStore
      .getState()
      .beginVerification(workspaceScope);
    if (epoch === null) return;
    // The account the held drafts belong to — recorded when writes paused —
    // not whoever this editor was opened by since: another account can
    // open the same Theme in this tab while the first one's drafts wait.
    const ownerUserId = writeGate.ownerUserId ?? currentUser?.id;
    const answer = ownerUserId
      ? await verifyEditorWriter({
          ownerUserId,
          readSession: () => getSession(),
          readTheme: () =>
            getStorefrontThemeEditor({
              data: {
                storefrontId: workspaceScope.storefrontId,
                themeId: workspaceScope.themeId,
              },
            }),
        })
      : // No record of who opened the editor, so no way to tell them apart.
        ("different-account" as const);
    const gate = useEditorWriteGateStore
      .getState()
      .finishVerification(workspaceScope, epoch, answer);
    if (answer === "unanswered") {
      toast.error("Could not check your sign-in. Try again.");
      return;
    }
    if (answer === "access-denied") {
      // Read the Theme again, so the editor shows what the check found: a
      // Theme refused or gone closes it (`resolveEditorLock`).
      void queryClient.invalidateQueries({
        queryKey: storefrontThemeQueries.detail(
          workspaceScope.storefrontId,
          workspaceScope.themeId,
        ).queryKey,
      });
    }
    if (gate.recovery !== "verified") return;
    // Reads and the preview can come back now; the paused writes wait for
    // the author to choose to save them.
    void queryClient.invalidateQueries();
    if (previewLifecycle.phase === "failed") {
      dispatchPreviewLifecycle({ type: "manual-recovery" });
    }
  }, [
    currentUser?.id,
    previewLifecycle.phase,
    queryClient,
    workspaceScope,
    writeGate.ownerUserId,
  ]);

  /**
   * Sends what paused writes kept, once the author confirms after a current
   * verification.
   *
   * Not a replay of the requests that were refused. Each file is compared
   * with what the server holds now: a save whose answer was lost may have
   * landed, and then the content is already there and nothing is sent. The
   * rest go through the ordinary save paths, whose version checks decide —
   * a Theme that moved on comes back as the usual conflict, never overwritten.
   * Content goes through its own path the same way. One-off actions — delete,
   * move, publish, build — are not repeated; the author presses them again.
   */
  const resumePausedWrites = useCallback(async () => {
    if (
      !useEditorWriteGateStore
        .getState()
        .confirmResume(workspaceScope, writeGate.epoch)
    ) {
      return;
    }
    setIsResumingWrites(true);
    const readFiles = () =>
      useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
    try {
      // Code mode keeps its own drafts; its save goes through the same path.
      // Pending Design writes are left to the paths that settle them: a held
      // one to the loop below, which sends it as the operation it was.
      await editorCodeWorkspaceRef.current?.saveAll({
        confirmed: true,
        leave: pendingDesignWritesToLeave(),
      });
      let unanswered = 0;
      for (const path of authPausedPaths(readFiles())) {
        const settled = await settleHeldFile({
          readDraft: () => readFiles()[path],
          readLatest: async () => {
            const latest = await getStorefrontThemeFile({
              data: {
                storefrontId: workspaceScope.storefrontId,
                themeId: workspaceScope.themeId,
                path,
              },
            });
            if (latest.success) return latest.data ?? null;
            // Only the server saying the file is not there reads as absent.
            // Any other failure is no answer: nothing is sent on a guess.
            if (latest.error === "NOT_FOUND") return null;
            throw new Error(latest.message);
          },
          markLanded: (latest) => {
            pendingDesignWritesRef.current.heldByServer(path, latest.content);
            markWorkspaceSaved(latest, workspaceScope);
          },
          save: async (content) => {
            try {
              const saved = await handleUnifiedSaveFile(path, content, {
                fromHistory: true,
                confirmed: true,
                ...pendingDesignSaveOptions(path, content),
              });
              settlePausedStyleHistoryWrite(path, content, saved);
              return saved;
            } catch (error) {
              // An unanswered send is resolved only by the existing
              // read-back path. An answered refusal cannot create history.
              const remainsUnconfirmed =
                readFiles()[path]?.unconfirmedContent !== undefined;
              if (
                !(error instanceof UnconfirmedThemeFileWriteError) &&
                !remainsUnconfirmed
              ) {
                pausedStyleHistoryRef.current.delete(path);
              }
              throw error;
            }
          },
        });
        if (settled === "landed" || settled === "skipped") {
          // The read already found the draft (or could not safely send it);
          // it was not a resumed write that this Style operation can own.
          pausedStyleHistoryRef.current.delete(path);
        }
        if (settled === "unanswered") unanswered += 1;
      }
      if (unanswered > 0) {
        toast.error(
          `${unanswered === 1 ? "A file was" : `${unanswered} files were`} not saved: what the server holds could not be read. Your changes are kept; try again.`,
        );
      }
      // Content goes through the same recovery as Try again, behind the same
      // guard: never a second pass sending a section's input while the
      // resend of its unanswered write is out.
      await retryFailedContent();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not save your changes.",
      );
    } finally {
      setIsResumingWrites(false);
    }
  }, [
    handleUnifiedSaveFile,
    markWorkspaceSaved,
    pendingDesignSaveOptions,
    pendingDesignWritesToLeave,
    retryFailedContent,
    settlePausedStyleHistoryWrite,
    workspaceScope,
    writeGate.epoch,
  ]);

  /**
   * Saves that went out and were never answered; see
   * `EditorUnconfirmedSavesNotice`. Checking is the author's confirmation:
   * each save path asks the server first and sends only what did not land.
   */
  const unconfirmedFiles = useMemo(
    () => unconfirmedPaths(workspaceFiles),
    [workspaceFiles],
  );
  const [isCheckingUnconfirmed, setIsCheckingUnconfirmed] = useState(false);
  const checkUnconfirmedSaves = useCallback(async () => {
    const readFiles = () =>
      useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
    setIsCheckingUnconfirmed(true);
    try {
      // Code mode keeps its own drafts; its save goes through the same path.
      // Pending Design writes are left to the paths that settle them: an
      // unanswered one to the loop below, which sends it as the operation it
      // was if it did not land.
      await editorCodeWorkspaceRef.current?.saveAll({
        confirmed: true,
        leave: pendingDesignWritesToLeave(),
      });
      for (const path of unconfirmedPaths(readFiles())) {
        const content = readFiles()[path]?.localContent;
        if (content === undefined) continue;
        try {
          const saved = await handleUnifiedSaveFile(path, content, {
            fromHistory: true,
            confirmed: true,
            ...pendingDesignSaveOptions(path, content),
          });
          settlePausedStyleHistoryWrite(path, content, saved);
        } catch (error) {
          const remainsUnconfirmed =
            readFiles()[path]?.unconfirmedContent !== undefined;
          if (
            !(error instanceof UnconfirmedThemeFileWriteError) &&
            !remainsUnconfirmed
          ) {
            pausedStyleHistoryRef.current.delete(path);
            unconfirmedStyleHistoryRef.current.delete(path);
          }
          throw error;
        }
      }
      await retryFailedContent();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not check whether your changes were saved.",
      );
    } finally {
      setIsCheckingUnconfirmed(false);
    }
  }, [
    handleUnifiedSaveFile,
    pendingDesignSaveOptions,
    pendingDesignWritesToLeave,
    retryFailedContent,
    settlePausedStyleHistoryWrite,
    workspaceScope,
  ]);

  const handleBuildPreview = useCallback(
    async (
      publicationDraft?: PublicationBuildDraft,
      options?: {
        /**
         * Shows the build when it succeeds. Off for a build publishing makes:
         * the publish may still be refused, and a build shown then reads as
         * the store having gone live. The release is shown once it has.
         */
        show?: boolean;
      },
    ): Promise<BuildAttempt> => {
      const show = options?.show ?? true;
      if (isBuildPending || buildWaitAbortRef.current) return { ok: false };

      if (themeFiles.length === 0) {
        toast.error(
          "Cannot build preview: initialize starter theme files in Code Workspace first.",
        );
        return { ok: false };
      }

      if (
        monacoDirtyFiles.length > 0 ||
        useThemeWorkspaceStore.getState().hasUnsavedEdits(workspaceScope)
      ) {
        toast.error(
          `Cannot build preview: save Code Editor changes first (${monacoDirtyFiles.join(", ")}).`,
        );
        return { ok: false };
      }

      if (
        useThemeWorkspaceStore
          .getState()
          .hasActiveConflictsOrErrors(workspaceScope)
      ) {
        toast.error(
          "Cannot build preview: resolve source conflicts/save errors first.",
        );
        return { ok: false };
      }

      setIsBuildPending(true);
      setBuildDiagnostics(null);
      const abortController = new AbortController();
      buildWaitAbortRef.current = abortController;

      try {
        const currentGeneration = useThemeWorkspaceStore
          .getState()
          .getBaseSourceGeneration(workspaceScope);

        // 1. Freeze current source files into a revision snapshot
        if (
          publicationDraft &&
          publicationDraft.expectedSourceGeneration !== currentGeneration
        ) {
          toast.error(
            "Cannot build: source changed after preparing the content draft.",
          );
          return { ok: false };
        }
        const freezeResult = await sendEditorWrite(
          { storefrontId: context.storefront.id, themeId: context.theme.id },
          "theme",
          () =>
            createStorefrontThemeRevision({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                expectedSourceGeneration: currentGeneration,
                message: "Build Preview Snapshot",
                source: "manual",
              },
            }),
        );

        if (abortController.signal.aborted) return { ok: false };
        if (!freezeResult.success || !freezeResult.data?.id) {
          toast.error(
            freezeResult.message || "Failed to snapshot source files for build",
          );
          setIsBuildPending(false);
          return { ok: false };
        }

        // 2. Request compilation & immutable R2 artifact persistence
        const buildResult = await sendEditorWrite(
          { storefrontId: context.storefront.id, themeId: context.theme.id },
          "theme",
          () =>
            createPreviewBuild({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                sourceRevisionId: freezeResult.data.id,
                publicationDraft,
              },
            }),
        );

        if (abortController.signal.aborted) return { ok: false };
        if (!buildResult.success || !buildResult.data) {
          toast.error(buildResult.message || "Theme build failed");
          setBuildDiagnostics({ error: buildResult.message });
          setIsBuildPending(false);
          return { ok: false };
        }

        let build: StorefrontThemeBuildDTO = buildResult.data;
        buildIdRef.current = build.id;

        const waitResult = await waitForThemeBuild({
          build,
          signal: abortController.signal,
          poll: async (buildId) => {
            const pollResult = await getThemeBuild({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                buildId,
              },
            });
            return pollResult.success && pollResult.data
              ? pollResult.data
              : null;
          },
        });
        build = waitResult.build;

        // Abandoning the wait says nothing about the build, so nothing is
        // reported about it. Unmounting must not raise UI at all.
        if (waitResult.outcome === "aborted") {
          if (waitResult.reason !== "unmount") {
            toast.info(
              `Stopped waiting. Build ${build.id.slice(0, 8)} is still running — reopen Build Preview to pick up the result.`,
            );
          }
          return { ok: false };
        }

        if (build.status === "succeeded") {
          let token = (buildResult.data as StorefrontThemeBuildPreviewDTO)
            .previewToken;
          if (abortController.signal.aborted) return { ok: false };

          // The isolated Build Preview first: the build's own Worker on a
          // host of its own. Refused where this environment has no executor,
          // and then the static page below is shown as before.
          const isolated = await openBuildPreview({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              buildId: build.id,
            },
          }).catch(() => null);
          if (abortController.signal.aborted) return { ok: false };
          const isolatedUrl =
            isolated?.success && isolated.data ? isolated.data.url : null;
          setIsolatedPreview(
            isolatedUrl ? { buildId: build.id, url: isolatedUrl } : null,
          );

          if (!token && !isolatedUrl) {
            const tokenResult = await getPreviewBuildToken({
              data: {
                storefrontId: context.storefront.id,
                themeId: context.theme.id,
                buildId: build.id,
              },
            });
            if (tokenResult.success && tokenResult.data) {
              token = tokenResult.data.token;
            }
          }

          if (abortController.signal.aborted) return { ok: false };
          if (!token && !isolatedUrl) {
            toast.error(
              "Build succeeded but preview capability token missing.",
            );
            setBuildDiagnostics({
              error:
                "Missing preview capability token. Ensure THEME_PREVIEW_SECRET is configured.",
            });
            setActiveBuildPreview(build);
            setActivePreviewToken(null);
            return { ok: false };
          }

          setActiveBuildPreview(build);
          setActivePreviewToken(token ?? null);
          setActiveBuildSourceGeneration(currentGeneration);
          if (show) {
            setPreviewMode("build");
            toast.success(
              `Build ${build.id.slice(0, 8)} succeeded! Showing immutable preview.`,
            );
          }
          return { ok: true, build, sourceGeneration: currentGeneration };
        } else if (waitResult.outcome === "timeout") {
          // Running out of polls is not a build failure. Saying "failed" here
          // both misreports the build and hides that its result is still coming.
          toast.info(
            `Build ${build.id.slice(0, 8)} is taking longer than expected and is still running — reopen Build Preview to pick up the result.`,
          );
        } else {
          toast.error(build.errorMessage || `Build status: ${build.status}`);
          setBuildDiagnostics(build.diagnosticsJson);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(message || "Failed to create preview build");
        setBuildDiagnostics({
          error: message || "Failed to create preview build",
        });
        return { ok: false };
      } finally {
        buildWaitAbortRef.current = null;
        buildIdRef.current = null;
        setIsBuildPending(false);
      }
      // Reached when the build failed or was still running when the wait ended.
      // Neither produced an artifact, so neither is a usable build.
      return { ok: false };
    },
    [
      context.storefront.id,
      context.theme.id,
      isBuildPending,
      monacoDirtyFiles,
      themeFiles,
      workspaceScope,
    ],
  );

  handleBuildPreviewRef.current = handleBuildPreview;

  /**
   * Build, from the toolbar or the command palette: the page's content is
   * sealed with the build, the way publishing this page seals it, so the
   * Build Preview shows the store publishing it would ship rather than the
   * Theme's defaults. Without a page there is no content to seal, and the
   * build is source only, as before.
   */
  const handleToolbarBuildPreview = useCallback(async () => {
    if (isBuildPending || buildWaitAbortRef.current) return;
    const workspace = useThemeWorkspaceStore.getState();
    if (
      !activeTemplate ||
      // No content of this page's to seal (`pageDocument` none): the
      // template the editor loaded with is borrowed, or the Theme no longer
      // has the page. The build is of the source alone: nothing is flushed,
      // ensured or prepared, and no other page's draft is sealed into it.
      pageDocument.kind === "none" ||
      themeFiles.length === 0 ||
      monacoDirtyFiles.length > 0 ||
      workspace.hasUnsavedEdits(workspaceScope) ||
      workspace.hasActiveConflictsOrErrors(workspaceScope)
    ) {
      // Nothing to seal, or the build refuses and says why on its own.
      await handleBuildPreview();
      return;
    }
    // Pending field edits are part of the content being sealed. Content the
    // flush holds back stops the build here, with the reason it was held.
    try {
      await flushTemplatePendingProps();
      if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);
    } catch (error) {
      toast.error(
        `Cannot build: ${
          error instanceof Error ? error.message : "Content is still saving."
        }`,
      );
      return;
    }
    const currentGeneration = workspace.getBaseSourceGeneration(workspaceScope);
    const prepared = await prepareContentDraftForBuild({
      currentGeneration,
      verb: "build",
      // A sealed draft must already be in the Document writer's form.
      alwaysPrepare: true,
    });
    if (!prepared) return;
    if (!prepared.draftRevisionId) {
      toast.error("Cannot build: template draft revision is missing.");
      return;
    }
    const layoutDraftRevisionId = layoutTemplate
      ? (templateDraftRevisionIdRef.current.get(layoutTemplate.id) ??
        layoutTemplate.draftRevisionId ??
        null)
      : null;
    const attempt = await handleBuildPreview({
      templateId: prepared.templateId,
      expectedDraftRevisionId: prepared.draftRevisionId,
      expectedDraftGeneration: prepared.draftGeneration,
      expectedSourceGeneration: currentGeneration,
      expectedReleaseGeneration: context.theme.releaseGeneration ?? 1,
    });
    if (attempt.ok && attempt.build) {
      buildContentSealRef.current = {
        buildId: attempt.build.id,
        templateId: prepared.templateId,
        draftRevisionId: prepared.draftRevisionId,
        layoutDraftRevisionId,
      };
    }
  }, [
    activeTemplate,
    context.theme.releaseGeneration,
    flushTemplatePendingProps,
    handleBuildPreview,
    isBuildPending,
    layoutTemplate,
    monacoDirtyFiles,
    pageDocument,
    prepareContentDraftForBuild,
    themeFiles,
    workspaceScope,
  ]);

  const handleCodeComponentPropsChange = useCallback(
    (filePath: string, nextProps: Record<string, unknown>) => {
      if (refuseSectionTemplateWrite(filePath)) return;
      const workspaceFilesMap = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const workspaceFile = workspaceFilesMap[filePath];
      const currentSource =
        workspaceFile?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content;
      if (!currentSource) return;

      const entries = Object.entries(nextProps);
      if (entries.length === 0) return;

      const currentFiles = themeFiles.map((file) => ({
        path: file.path,
        content: workspaceFilesMap[file.path]?.localContent ?? file.content,
      }));

      let nextSource = currentSource;
      let codeDefaultProof: CodeDefaultWriteProof | undefined;
      for (const [fieldKey, value] of entries) {
        if (typeof value !== "string") {
          toast.error(
            "Cannot edit this code default: only static string literal defaults can be edited here.",
          );
          return;
        }
        const resolved = resolveSourceDefaultNode({
          files: currentFiles,
          componentSourcePath: filePath,
          fieldKey,
        });
        if (resolved.status !== "default") {
          toast.error(
            "Cannot edit this code default: the component's default value is not a static string literal.",
          );
          return;
        }
        if (resolved.value === value) {
          continue;
        }
        if (codeDefaultProof) {
          toast.error(
            "Cannot edit multiple code defaults in a single operation.",
          );
          return;
        }
        const patched = patchStringLiteralAt(
          currentSource,
          resolved.target,
          value,
        );
        if (!patched || patched === currentSource) {
          toast.error(
            "Cannot edit this code default: failed to patch the component's string literal default.",
          );
          return;
        }
        nextSource = patched;
        const componentName =
          resolved.component.localName ??
          resolved.component.exportNames[0] ??
          undefined;
        codeDefaultProof = {
          componentPath: filePath,
          ...(componentName ? { componentName } : {}),
          fieldKey,
          expectedCurrentDefault: resolved.value,
          value,
        };
      }
      if (!codeDefaultProof || nextSource === currentSource) return;

      void handleUnifiedSaveFile(filePath, nextSource, {
        preserveCanvasPosition: true,
        operation: "code-default",
        codeDefault: codeDefaultProof,
      });
    },
    [
      handleUnifiedSaveFile,
      refuseSectionTemplateWrite,
      themeFiles,
      workspaceScope,
    ],
  );

  const handleUpdateThemeFileStyle = useCallback(
    (
      filePath: string,
      elementName: string,
      updater: (prevClasses: string) => string,
      instanceTarget?: ThemeInstanceStyleTarget,
    ) => {
      if (refuseSectionTemplateWrite(filePath)) return;
      const workspaceFileSnapshot = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const currentSource =
        workspaceFileSnapshot[filePath]?.localContent ??
        themeFiles.find((file) => file.path === filePath)?.content;
      if (!currentSource) return;

      const queueRelatedFileSave = (
        relatedPath: string,
        relatedCurrent: string,
        relatedNext: string,
      ) => {
        if (relatedNext === relatedCurrent) return;
        leaveGuard.noteInput();
        // Written without an entry of its own, so anything the history still
        // holds for this file describes a state this write has moved past.
        history.discardScope(themeFileHistoryScope(relatedPath));
        updateWorkspaceLocal(relatedPath, relatedNext, workspaceScope);
        const operationKey = getScopedOpKey(relatedPath);
        const revision = saveQueueRef.current.claimRevision(operationKey);
        pendingSaveWritesRef.current.schedule(operationKey, 300, () =>
          saveThemeFileSequentially(relatedPath, relatedNext, revision).catch(
            (err) => {
              toast.error(
                "Failed to save source file " +
                  relatedPath +
                  ": " +
                  err.message,
              );
            },
          ),
        );
        markWorkspaceDebouncing(relatedPath, workspaceScope);
      };

      let targetFilePath = filePath;
      let targetCurrentSource = currentSource;
      let updatedContent: string;

      if (instanceTarget) {
        const currentFiles = effectiveThemeFiles;
        const legacyStyleSheet = findLegacyThemeInstanceStyleSheet(
          currentFiles,
          filePath,
          instanceTarget,
        );
        const legacyClasses = legacyStyleSheet
          ? readLegacyThemeInstanceStyleClasses(
              workspaceFileSnapshot[legacyStyleSheet.path]?.localContent ??
                legacyStyleSheet.content,
              instanceTarget,
            )
          : null;
        const instancePatch = patchThemeInstanceStyleClasses(
          currentSource,
          instanceTarget,
          elementName,
          (previousClasses) => updater(legacyClasses ?? previousClasses),
        );
        if (!instancePatch.editable) {
          if (instancePatch.reason === "dynamic-classname") {
            toast.warning(
              "Element " +
                elementName +
                " uses an unsupported dynamic className. Use Code mode to preserve component logic.",
            );
          } else if (instancePatch.reason === "parse-error") {
            toast.error(
              "Cannot modify styles: syntax error in " +
                filePath +
                ". Fix TSX in Code mode.",
            );
          } else {
            toast.warning(
              "Cannot safely isolate " +
                instanceTarget.fieldPath +
                " in this component. Add stable Morph metadata or use Code mode.",
            );
          }
          return;
        }
        updatedContent = instancePatch.code;

        if (legacyStyleSheet && legacyClasses !== null) {
          const legacyCurrent =
            workspaceFileSnapshot[legacyStyleSheet.path]?.localContent ??
            legacyStyleSheet.content;
          const nextLegacy = removeLegacyThemeInstanceStyle(
            legacyCurrent,
            instanceTarget,
          );
          queueRelatedFileSave(
            legacyStyleSheet.path,
            legacyCurrent,
            nextLegacy,
          );

          if (
            legacyStyleSheet.path.endsWith(".morph.css") &&
            nextLegacy.trim() === ""
          ) {
            const globalStyleSheet = effectiveThemeFiles.find(
              (file) => file.path === "src/styles/global.css",
            );
            if (globalStyleSheet) {
              const globalCurrent =
                workspaceFileSnapshot[globalStyleSheet.path]?.localContent ??
                globalStyleSheet.content;
              const globalNext = removeLegacyThemeInstanceStyleImport(
                globalCurrent,
                legacyStyleSheet.path,
                globalStyleSheet.path,
              );
              queueRelatedFileSave(
                globalStyleSheet.path,
                globalCurrent,
                globalNext,
              );
            }
          }
        }
      } else {
        const patchResult = patchElementClassNameResult(
          currentSource,
          elementName,
          updater,
        );

        if (!patchResult.editable) {
          // Every reason this result type can carry has to be reported. The
          // sibling call sites already do that — `swapSiblingMorphNodes` and
          // `removeJsxElement` each answer their whole reason union — and this
          // one answered two of its three, so a style edit whose element had
          // moved in the source produced no feedback at all: the control moved,
          // the file did not change, and nothing said why. `not-found` is the
          // common case rather than the exotic one, since it is what a
          // refactor in Code mode leaves behind.
          if (patchResult.reason === "dynamic-classname") {
            toast.warning(
              `Element "${elementName}" has a dynamic className expression (e.g. cn(...)). Edit in Code mode to preserve component logic.`,
            );
          } else if (patchResult.reason === "parse-error") {
            toast.error(
              `Cannot modify styles: syntax error in ${filePath}. Fix TSX in Code mode.`,
            );
          } else if (patchResult.reason === "not-found") {
            toast.warning(
              `Element "${elementName}" no longer maps to a unique source node in ${filePath}. Refresh the preview or edit in Code mode.`,
            );
          }
          return;
        }
        updatedContent = patchResult.code;
      }

      if (updatedContent !== targetCurrentSource) {
        leaveGuard.noteInput();
        updateWorkspaceLocal(targetFilePath, updatedContent, workspaceScope);

        const previewFiles = effectiveThemeFiles.map((file) => ({
          path: file.path,
          content:
            file.path === targetFilePath
              ? updatedContent
              : (useThemeWorkspaceStore
                  .getState()
                  .getWorkspaceFiles(
                    workspaceScope.storefrontId,
                    workspaceScope.themeId,
                  )[file.path]?.localContent ?? file.content),
        }));
        if (!previewFiles.some((file) => file.path === targetFilePath)) {
          previewFiles.push({
            path: targetFilePath,
            content: updatedContent,
          });
        }
        const selection = previewSelection.currentTarget();
        const selectionKey = [
          selection?.sectionId ?? "",
          selection?.sourceLocation ?? "",
          selection?.nodeId ?? "",
          selection?.elementKey ?? "",
          selection?.fieldPath ?? "",
          elementName,
        ].join("|");
        const pendingSelectionStyle = pendingSelectionStyleRef.current;
        const canKeepPreviewTree =
          !instanceTarget &&
          pendingSelectionStyle?.selectionKey === selectionKey &&
          pendingSelectionStyle.targetElement === elementName &&
          Object.values(pendingSelectionStyle.styles).every(
            (value) => value !== "",
          );
        const styleRevision = postPreviewThemeFiles(previewFiles, {
          renderDocument: !canKeepPreviewTree,
        });
        pendingSelectionStyleRef.current = null;

        // Debounce save to database (300ms)
        const opKey = getScopedOpKey(targetFilePath);
        const nextRevision = saveQueueRef.current.claimRevision(opKey);

        // Recorded against the same write path the edit used, so reversing it
        // inherits the version checks, debouncing and preview sync rather than
        // reaching around them. The value is captured now because the workspace
        // has already moved on by the time anyone presses undo.
        //
        // The ordering — recorded before the debounced write, taken back if it
        // never lands — lives in `scheduleDeferredWrite`, where it is stated as
        // tests. It is deliberately not the order the unified save path uses.
        const styleBefore = targetCurrentSource;
        const styleAfter = updatedContent;
        const stylePath = targetFilePath;
        const styleWorkspaceFile = useThemeWorkspaceStore
          .getState()
          .getWorkspaceFiles(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          )[stylePath];
        const styleServerFile = themeFiles.find(
          (file) => file.path === stylePath,
        );
        const pausedStyleIntent: PausedStyleHistoryIntent = {
          storefrontId: workspaceScope.storefrontId,
          themeId: workspaceScope.themeId,
          path: stylePath,
          label: `Style · ${elementName}`,
          before: styleBefore,
          after: styleAfter,
          serverExists:
            styleWorkspaceFile?.serverExists ?? Boolean(styleServerFile),
          serverFileId:
            styleWorkspaceFile?.serverFileId ?? styleServerFile?.id ?? null,
          serverVersion:
            styleWorkspaceFile?.serverVersion ??
            styleServerFile?.version ??
            null,
          sourceGeneration: useThemeWorkspaceStore
            .getState()
            .getAcceptedSourceGeneration(workspaceScope),
        };
        const replayStyle = async (
          content: string,
          attempt: EditorHistoryAttempt,
        ) => {
          const files = useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            );
          const hasOnlyThisUnconfirmedFile =
            files[stylePath]?.unconfirmedContent !== undefined &&
            unconfirmedPaths(files).every((path) => path === stylePath);
          const previous = unconfirmedStyleHistoryRef.current.get(stylePath);
          if (
            previous?.attempt.entryId === attempt.entryId &&
            previous.attempt.direction === attempt.direction
          ) {
            unconfirmedStyleHistoryRef.current.set(stylePath, {
              ...previous,
              attempt,
            });
          }
          const saved = await handleUnifiedSaveFile(stylePath, content, {
            fromHistory: true,
            historyReplay: true,
            renderDocument: true,
            // A person pressing this file's Style Undo/Redo explicitly resumes
            // its unanswered write. Other files remain behind the normal hold.
            confirmed: hasOnlyThisUnconfirmedFile,
            historyAttempt: attempt,
          });
          if (saved === null || saved === undefined) {
            throw new Error("The Style change was not saved.");
          }
          const pending = unconfirmedStyleHistoryRef.current.get(stylePath);
          if (pending?.attempt.attemptId === attempt.attemptId) {
            unconfirmedStyleHistoryRef.current.delete(stylePath);
          }
          return saved;
        };
        scheduleDeferredWrite({
          writes: pendingSaveWritesRef.current,
          key: opKey,
          delayMs: 300,
          record: () =>
            history.record({
              label: `Style · ${elementName}`,
              scope: themeFileHistoryScope(stylePath),
              undo: (attempt) => {
                resetPreviewSelectionStyle();
                return replayStyle(styleBefore, attempt);
              },
              redo: (attempt) => {
                resetPreviewSelectionStyle();
                return replayStyle(styleAfter, attempt);
              },
            }),
          discard: (id) => history.discard(id),
          save: async () => {
            const result = await saveThemeFileSequentially(
              targetFilePath,
              updatedContent,
              nextRevision,
            );
            if (result.status === "auth-paused") {
              const existing =
                pausedStyleHistoryRef.current.get(stylePath) ?? [];
              const pending = existing.every(
                (intent) =>
                  intent.storefrontId === workspaceScope.storefrontId &&
                  intent.themeId === workspaceScope.themeId,
              )
                ? existing
                : [];
              pausedStyleHistoryRef.current.set(stylePath, [
                ...pending,
                pausedStyleIntent,
              ]);
            }
            return result;
          },
          isNotLanded: (result) =>
            result.status === "source-conflict" ||
            result.status === "auth-paused" ||
            result.status === "superseded",
          retainOnError: (error) =>
            error instanceof UnconfirmedThemeFileWriteError,
          onError: (error) => {
            toast.error(
              `Failed to save source file ${targetFilePath}: ${
                (error as { message?: string }).message
              }`,
            );
          },
        });

        markWorkspaceDebouncing(targetFilePath, workspaceScope);
        return styleRevision;
      }
    },
    [
      leaveGuard,
      getScopedOpKey,
      effectiveThemeFiles,
      markWorkspaceDebouncing,
      saveThemeFileSequentially,
      themeFiles,
      postPreviewThemeFiles,
      refuseSectionTemplateWrite,
      updateWorkspaceLocal,
      workspaceScope,
    ],
  );

  const normalWidthSessionKey = activeTemplate
    ? `morph:editor-normal-width:${context.storefront.id}:${context.theme.id}:${activeTemplate.id}`
    : null;
  const lastNormalWidthRef = useRef<number>(previewDefaultWidths.desktop);

  useEffect(() => {
    if (typeof window !== "undefined" && normalWidthSessionKey) {
      try {
        const saved = sessionStorage.getItem(normalWidthSessionKey);
        if (saved) {
          const parsed = parseInt(saved, 10);
          if (parsed > 0) {
            lastNormalWidthRef.current = parsed;
          }
        }
      } catch {}
    }
  }, [normalWidthSessionKey]);

  const previewWidthRef = useRef(previewWidth);
  const previewFrameHeightRef = useRef(previewFrameHeight);
  const {
    transform: canvasTransform,
    transformRef: canvasTransformRef,
    viewportRef: canvasViewportRef,
    viewportHeightRef: canvasViewportHeightRef,
    renderFrameRef: canvasRenderFrameRef,
    commitTimerRef: canvasTransformCommitTimerRef,
    schedule: scheduleCanvasTransform,
  } = useEditorCanvasTransform({ previewWidthRef, previewFrameHeightRef });
  const previewRemeasureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const previewWidthRenderFrameRef = useRef(0);
  /** The preview's pointer and wheel reports, counted once a minute. */
  const [allowFrameActivity] = useState(() =>
    createActivityRateLimiter(FRAME_ACTIVITY_INTERVAL_MS),
  );
  const panOriginRef = useRef<{
    pointerId: number;
    pointerX: number;
    pointerY: number;
    canvasX: number;
    canvasY: number;
    source: "canvas" | "preview";
  } | null>(null);
  const resizeOriginRef = useRef<{
    pointerId: number;
    pointerX: number;
    width: number;
    edge: "left" | "right";
    scale: number;
  } | null>(null);

  // The iframe keeps its current dimensions while the preview settles. Theme
  // viewport units resolve against the separate viewport-height token inside
  // the preview, so changing the frame first would only create a visible jump
  // and reintroduce a frame/content feedback loop.
  const schedulePreviewRemeasure = useCallback(() => {
    const measurementRevision = beginPreviewSizeMeasurement();
    if (previewRemeasureTimerRef.current) {
      clearTimeout(previewRemeasureTimerRef.current);
    }
    previewRemeasureTimerRef.current = setTimeout(() => {
      previewRemeasureTimerRef.current = null;
      const key = previewKeyRef.current;
      const frameWindow = previewIframeRef.current?.contentWindow;
      if (!key || !frameWindow) return;
      // Two frames give route/source React updates and browser layout time to
      // settle. The revision was advanced before the delay, so any response
      // still in flight for the previous route/source is ignored.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (
            measurementRevision !== previewSizeMeasurementRevisionRef.current
          ) {
            return;
          }
          requestPreviewSize(measurementRevision);
        }),
      );
    }, PREVIEW_REMEASURE_DELAY_MS);
  }, [beginPreviewSizeMeasurement, requestPreviewSize]);

  useEffect(() => {
    schedulePreviewRemeasureRef.current = schedulePreviewRemeasure;
  }, [schedulePreviewRemeasure]);

  useEffect(
    () => () => {
      if (previewRemeasureTimerRef.current) {
        clearTimeout(previewRemeasureTimerRef.current);
      }
    },
    [],
  );

  const scheduleCanvasScroll = useCallback(
    (deltaY: number) => {
      scheduleCanvasTransform((current) => ({
        ...current,
        y: current.y - deltaY,
      }));
    },
    [scheduleCanvasTransform],
  );

  /**
   * Route navigation keeps the preview iframe mounted, so the editor canvas
   * transform would otherwise carry the previous page's vertical scroll into
   * the newly rendered route. Keep the current zoom and horizontal position,
   * but always start a different route at the top of the canvas.
   */
  const resetCanvasScrollPosition = useCallback(() => {
    scheduleCanvasTransform((current) =>
      current.y === 0 ? current : { ...current, y: 0 },
    );
  }, [scheduleCanvasTransform]);

  const centerCanvasOnThread = useCallback(
    (thread: StorefrontCommentThreadDTO, frameHeight: number) => {
      if (typeof thread.positionY !== "number") return;
      scheduleCanvasTransform((current) => {
        const viewportHeight = canvasViewportHeightRef.current || 800;
        const pinYInFrame = (thread.positionY / 100) * frameHeight;
        const centeredY =
          viewportHeight / 2 -
          CANVAS_TOP_INSET -
          pinYInFrame * current.scale -
          40;

        return {
          ...current,
          y: centeredY,
        };
      });
    },
    [scheduleCanvasTransform],
  );

  useEffect(() => {
    previewFrameHeightRef.current = previewFrameHeight;
    if (activeCommentThreadId) {
      const activeThread = commentThreads.find(
        (t) => t.id === activeCommentThreadId,
      );
      if (activeThread) {
        centerCanvasOnThread(activeThread, previewFrameHeight);
        return;
      }
    }
    scheduleCanvasTransform((current) => current);
  }, [
    previewFrameHeight,
    previewKey,
    activeCommentThreadId,
    commentThreads,
    centerCanvasOnThread,
    scheduleCanvasTransform,
  ]);

  const resetEditorContext = useCallback(() => {
    previewSelection.clear();
    setActiveSelection(null);
    resetCanvasScrollPosition();
  }, [previewSelection, resetCanvasScrollPosition]);

  useEditorContextReset({
    templateId: search.templateId,
    routePath: search.routePath,
    onReset: resetEditorContext,
    // The editor taking up the route document its own write just created is
    // the same page, as the leave guard judges it: the selection, the
    // Inspector it feeds and the canvas scroll stay. Only while the section
    // selected is still one of this page's; otherwise it is let go as on any
    // other change. Every other change of page, document or Theme resets.
    isSamePage: (previous, next) =>
      isRouteDocumentAdoption(
        { pathname: "", search: previous },
        { pathname: "", search: next },
        routeDocumentAdoptionKnown(),
      ) &&
      (!activeSelection ||
        sectionModel.document.sections.some(
          (section) => section.id === activeSelection.sectionId,
        )),
  });

  // The address names the document it shows; a document borrowed for
  // another page is never written into it (`canonicalEditorTemplateId`).
  useCanonicalTemplateIdInAddress(activeTemplate, search, onSearchChange);

  useEffect(() => {
    const nextWidth =
      search.canvasWidth ?? previewDefaultWidths[search.viewport];
    previewWidthRef.current = nextWidth;
    cancelAnimationFrame(previewWidthRenderFrameRef.current);
    previewWidthRenderFrameRef.current = 0;
    setPreviewWidth(nextWidth);
  }, [search.canvasWidth, search.viewport]);

  useEffect(
    () => () => {
      cancelAnimationFrame(canvasRenderFrameRef.current);
      cancelAnimationFrame(previewWidthRenderFrameRef.current);
      window.clearTimeout(canvasTransformCommitTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (draftCommentPin) {
          e.preventDefault();
          e.stopPropagation();
          setDraftCommentPin(null);
        } else if (activeCommentThreadId) {
          e.preventDefault();
          e.stopPropagation();
          setActiveCommentThreadId(null);
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleGlobalKeyDown, true);
  }, [draftCommentPin, activeCommentThreadId]);

  useEffect(() => {
    if (!previewKey) return;

    const handlePreviewMessage = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (message?.type !== "morph:storefront-preview-size") return;

      // A validated size response proves that the preview has installed its
      // editor message bridge. This recovers when the preview's one-shot
      // `ready` message was emitted before the parent listener was attached,
      // without sending Theme files prematurely from the iframe load event.
      dispatchPreviewLifecycle({ type: "frame-signal", key: previewKey });
      if (
        message.measurementRevision !==
        previewSizeMeasurementRevisionRef.current
      ) {
        return;
      }

      const height = Math.min(30_000, Math.max(320, Math.ceil(message.height)));
      setPreviewContentSize((current) =>
        current?.key === previewKey && Math.abs(current.height - height) < 1
          ? current
          : { key: previewKey, height },
      );
    };

    window.addEventListener("message", handlePreviewMessage);
    requestPreviewSize();
    return () => window.removeEventListener("message", handlePreviewMessage);
  }, [parseLivePreviewMessage, previewKey, requestPreviewSize]);

  // What the frame reports about its own loading, before any bridge exists to
  // report it — which module scripts failed and which requests were refused.
  // Logged, and taken as a reason to ask the server now rather than at the
  // next scheduled check.
  //
  // One report is acted on: a module graph broken by the proxy's interruption
  // status. The server cannot see that failure — the runtime is serving again
  // by the time it is asked — and the document never recovers by itself, so
  // the frame is reconnected now instead of after the load watchdog's minute
  // of silence. The frame runs Theme JavaScript and can forge the report, but
  // all it buys is what stalling already buys: the same one bounded reconnect
  // of its own preview, then the failure and Retry.
  //
  // A Theme's own failure — a compile error is Vite's 500 — is not that
  // status and is never reconnected. It is told to the author instead: the
  // report may only name which of the Theme's own files failed, and what is
  // wrong with that file is read from the editor's copy of it
  // (preview-compile-failure.ts), so a forged one can point the editor at a
  // Theme file and no further.
  useEffect(() => {
    if (!previewKey) return;
    const handlePreviewDiagnostic = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (message?.type !== "morph:storefront-preview-diagnostic") return;
      if (message.kind === "progress") {
        // A document's first report: it starts loading the source the
        // preview holds now. Later reports are a heartbeat, seconds on.
        if (
          message.reached.length === 1 &&
          message.reached[0] === "script" &&
          message.elapsedMs < 1_000
        ) {
          previewCompileRecoveryRef.current.noteDocumentStarted(previewKey);
        }
        // Only the watchdog for this frame may be kept waiting by it.
        const loading = previewFrameLoadWatchdogRef.current;
        if (loading?.key === previewKey) loading.watchdog.progress(message);
        return;
      }
      const failures = message.failures
        .map((failure) => `${failure.status} ${failure.path}`)
        .join(", ");
      console.warn(
        `[preview-frame] ${message.kind} after ${message.elapsedMs}ms` +
          (message.failedScripts.length
            ? ` | failed scripts: ${message.failedScripts.join(", ")}`
            : "") +
          (failures ? ` | failed requests: ${failures}` : ""),
      );
      if (previewLoadWasInterrupted(message)) {
        dispatchPreviewLifecycle({
          type: "frame-interrupted",
          key: previewKey,
          message: PREVIEW_INTERRUPTED_MESSAGE,
          at: Date.now(),
        });
        return;
      }
      const compileFailure = readPreviewCompileFailure(
        message,
        readPreviewSourceCopy(),
      );
      if (compileFailure) {
        // Source landed after this document started loading: it failed on a
        // version the preview no longer holds, so a new frame answers better
        // than a reason read from source the page never compiled.
        if (previewCompileRecoveryRef.current.takeReload(previewKey)) {
          setPreviewRevision((revision) => revision + 1);
          return;
        }
        dispatchPreviewLifecycle({
          type: "frame-compile-failed",
          key: previewKey,
          failure: compileFailure,
        });
        return;
      }
      previewStaleProbeRef.current?.hint();
    };
    window.addEventListener("message", handlePreviewDiagnostic);
    return () => window.removeEventListener("message", handlePreviewDiagnostic);
  }, [parseLivePreviewMessage, previewKey, readPreviewSourceCopy]);

  // A new frame starts a document on whatever the preview holds now.
  useEffect(() => {
    clearPresentationAckWatch();
    setPresentationAckStalled(null);
    pendingSectionPresentationRef.current.clear();
    latestSectionPresentationRef.current.clear();
    acknowledgedSectionPresentationRef.current.clear();
    appliedSectionPresentationRef.current.clear();
    sectionPresentationBindingRef.current = null;
    sectionPresentationReadyRef.current = false;
    setSectionPresentationReady(false);
    if (previewKey)
      previewCompileRecoveryRef.current.noteDocumentStarted(previewKey);
  }, [previewKey]);

  useEffect(() => {
    if (!previewKey) return;

    /** The frame answered the editor's latest route request, in `round`. */
    const latestRouteRequestAnswered = (round: number) => {
      const routeRequest = lastRouteRequestRef.current;
      return (
        routeRequest !== null &&
        routeRequest.key === previewKey &&
        routeRequest.round === round &&
        routeRequest.id === routeRequestIdRef.current &&
        routeRequest.answered
      );
    };
    /**
     * Whether what this frame sends is about the editor's page.
     *
     * A frame with a router names its page in every structure report and
     * route answer, its boot report included: it shows the editor's page
     * while the page it last named, in this ready round, is that page.
     *
     * A frame that navigates as documents (Astro, D3) names its own path
     * too, but shows the editor's page only once it has also answered the
     * editor's latest route request in this round: until then it may be the
     * page it is leaving.
     *
     * A frame that names no page shows the editor's page only when that is
     * proven: the preview is one document (`previewIsSingleDocument`), and
     * the frame answered the editor's latest route request in this round
     * with no route, so the document on it is the one the editor last sent.
     *
     * Anything else is unknown — a frame just reloaded, one that never
     * answers, one behind a newer request, a page-to-page preview that names
     * no page, a Theme whose files are not read — and unknown is not the
     * editor's page.
     */
    const frameShowsEditorPage = () => {
      const frame = frameRouteRef.current;
      const round = previewReadyRoundRef.current;
      const named =
        frame !== null && frame.key === previewKey && frame.round === round;
      if (documentNavigationRef.current && !latestRouteRequestAnswered(round)) {
        return false;
      }
      if (named && frame.routePath !== null) {
        return previewStructureMatchesRoute(
          frame.routePath,
          currentSearchRoutePathRef.current,
        );
      }
      // No page named: only a preview proven to be one document, whose frame
      // said so (no route) in answer to the editor's latest request, in this
      // round. Then the document it shows is the one the editor sent.
      if (previewIsSingleDocumentRef.current !== true || !named) return false;
      return latestRouteRequestAnswered(round);
    };
    const frameOnAnotherRoute = () => {
      const frame = frameRouteRef.current;
      const round = previewReadyRoundRef.current;
      return (
        frame !== null &&
        frame.key === previewKey &&
        frame.round === round &&
        frame.routePath !== null &&
        !previewStructureMatchesRoute(
          frame.routePath,
          currentSearchRoutePathRef.current,
        )
      );
    };
    /**
     * Whether the canvas is unavailable here, rather than on another page:
     * a Theme of another framework whose frame has named no page in this
     * round. A frame that named a page is judged by that page.
     */
    const canvasUnavailableHere = () => {
      if (!canvasUnavailableForFrameworkRef.current) return false;
      const frame = frameRouteRef.current;
      const named =
        frame !== null &&
        frame.key === previewKey &&
        frame.round === previewReadyRoundRef.current &&
        frame.routePath !== null;
      return !named;
    };
    /** Refuses an edit from a frame not on the editor's page, and says so. */
    const refuseOtherPageEdit = () => {
      if (frameShowsEditorPage()) return false;
      if (canvasUnavailableHere()) {
        toast.info(CANVAS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE, {
          id: "canvas-unavailable-for-framework",
        });
      } else {
        toast.info(PREVIEW_OTHER_PAGE_NOT_SAVED_MESSAGE, {
          id: "preview-other-page-not-saved",
        });
      }
      return true;
    };
    const handlePreviewSelection = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (!message) {
        // A new document is first read as a candidate while its ping/pong
        // identity check completes. That is a valid handshake step, not a
        // malformed preview message.
        if (previewDocumentOf(event)?.kind === "candidate") return;
        if (
          import.meta.env.DEV &&
          typeof (event.data as { type?: unknown })?.type === "string" &&
          (event.data as { type: string }).type.startsWith(
            "morph:storefront-preview-",
          )
        ) {
          console.warn(
            "[morph] preview message rejected by validation:",
            (event.data as { type: string }).type,
          );
        }
        return;
      }
      if (message.type === "morph:storefront-preview-select-section") {
      }

      if (message.type === "morph:storefront-preview-pong") {
        const heartbeat = previewHeartbeatRef.current;
        if (
          !heartbeat ||
          heartbeat.key !== previewKeyRef.current ||
          message.heartbeatId > heartbeat.nextId
        ) {
          return;
        }
        heartbeat.lastPongAt = Date.now();
        heartbeat.failed = false;
        return;
      }

      if (
        message.type === "morph:storefront-preview-section-presentation-ack"
      ) {
        const record = previewFrameRecordRef.current;
        const pending = pendingSectionPresentationRef.current.get(
          message.operationId,
        );
        const documentVerdict = previewDocumentOf(event);
        // A withdrawal of presentation acknowledgement: the frame no longer shows what it
        // acknowledged for this token (its document was reset to the server
        // copy). Only for the token acknowledged now, from the frame, round
        // and document it came from; the section is presented again, and
        // nothing is written until that presentation is acknowledged.
        if (
          !pending &&
          message.status === "not-applied" &&
          record &&
          record.previewKey === previewKeyRef.current &&
          record.readyRound === previewReadyRoundRef.current &&
          record.capabilities.has("section-presentation-ack-v1") &&
          record.documentId !== null &&
          documentVerdict?.kind === "message" &&
          documentVerdict.verified
        ) {
          const withdrawn = Array.from(
            acknowledgedSectionPresentationRef.current,
          ).find(([, token]) =>
            sameSectionPresentationToken(token, message.token),
          );
          const appliedKey = sectionPresentationKey(
            message.token.routePath,
            message.token.sectionId,
          );
          const applied = appliedSectionPresentationRef.current.get(appliedKey);
          const withdrawnApplied =
            applied !== undefined &&
            sameSectionPresentationToken(applied, message.token);
          if (withdrawn || withdrawnApplied) {
            presentationTraceRef.current.record({
              type: "ack-withdrawn",
              scope: presentationTraceScope(),
              token: message.token,
            });
            if (withdrawn) {
              acknowledgedSectionPresentationRef.current.delete(withdrawn[0]);
            }
            if (withdrawnApplied) {
              appliedSectionPresentationRef.current.delete(appliedKey);
            }
            refreshSectionPresentationReady();
            previewVisibilityRef.current.reconcile(message.token.sectionId);
          } else {
            presentationTraceRef.current.record({
              type: "ack-rejected",
              scope: presentationTraceScope(),
              token: message.token,
              status: message.status,
              reason: message.reason,
              guard: "no-pending",
            });
          }
          return;
        }
        // The first guard that refuses the answer, in the order checked; said
        // with the answer's identity, so a refusal is never silent.
        const latestForPending = pending
          ? latestSectionPresentationRef.current.get(pending.sectionKey)
          : undefined;
        const rejection: SectionPresentationAckRejection | null = !record
          ? "no-frame-record"
          : !pending
            ? "no-pending"
            : record.previewKey !== previewKeyRef.current
              ? "other-frame"
              : record.readyRound !== previewReadyRoundRef.current
                ? "other-round"
                : !record.capabilities.has("section-presentation-ack-v1")
                  ? "no-ack-capability"
                  : record.documentId === null
                    ? "no-document-id"
                    : pending.previewKey !== record.previewKey
                      ? "pending-other-frame"
                      : pending.readyRound !== record.readyRound
                        ? "pending-other-round"
                        : pending.previewDocumentId !== record.documentId
                          ? "pending-other-document"
                          : documentVerdict?.kind !== "message" ||
                              !documentVerdict.verified
                            ? "unverified-document"
                            : !sameSectionPresentationToken(
                                  pending.token,
                                  message.token,
                                )
                              ? "token-mismatch"
                              : latestForPending === undefined ||
                                  !sameSectionPresentationToken(
                                    latestForPending,
                                    message.token,
                                  )
                                ? "not-latest"
                                : null;
        if (rejection !== null || !record || !pending) {
          presentationTraceRef.current.record({
            type: "ack-rejected",
            scope: presentationTraceScope(),
            token: message.token,
            status: message.status,
            ...(message.status === "not-applied"
              ? { reason: message.reason }
              : {}),
            guard: rejection ?? "no-pending",
          });
          return;
        }
        // Option B: a basis token's `applied` is taken only while the frame's
        // stamp and Core's confirmation still name the token's snapshot and
        // generation. A Start token never carries a basis and skips this.
        if (message.status === "applied" && message.token.basis) {
          const basisAck = acceptAstroBasisAck({
            token: message.token,
            servedContent: record.servedContent ?? null,
            basis: astroContentBasisRef.current,
          });
          if (!basisAck.accept) {
            pendingSectionPresentationRef.current.delete(message.operationId);
            presentationTraceRef.current.record({
              type: "ack-rejected",
              scope: presentationTraceScope(),
              token: message.token,
              status: message.status,
              guard: "basis-unconfirmed",
            });
            presentationTraceRef.current.anomaly(
              presentationTraceScope(),
              `basis ack held op=${message.token.operationId} reason=${basisAck.reason}`,
            );
            dispatchAstroDesignFocus({
              kind: "basis-unconfirmed",
              sectionId: message.token.sectionId,
              reason: basisAck.reason,
            });
            return;
          }
        }
        // Option B, Q2: what the frame answered about a basis is said on the
        // section. `not-applied` (the frame does not hold the boundary once,
        // or names another snapshot) was silent before; a newer token
        // superseding this one says nothing, as that token is answered next.
        if (message.token.basis) {
          if (message.status === "applied") {
            dispatchAstroDesignFocus({
              kind: "basis-acknowledged",
              sectionId: message.token.sectionId,
            });
          } else if (
            message.reason !== "superseded" &&
            // A frame on another page has no such section on screen: that
            // is not "can't be edited" (finding 3; the applied map below
            // sets the same case aside).
            !(
              message.reason === "section-missing" &&
              !frameShowsEditorPageRef.current()
            )
          ) {
            dispatchAstroDesignFocus({
              kind: "basis-unconfirmed",
              sectionId: message.token.sectionId,
              reason: `not-applied-${message.reason ?? "unknown"}`,
            });
          }
        }
        pendingSectionPresentationRef.current.delete(message.operationId);
        const appliedKey = sectionPresentationKey(
          message.token.routePath,
          message.token.sectionId,
        );
        if (message.status === "applied") {
          acknowledgedSectionPresentationRef.current.set(
            pending.sectionKey,
            message.token,
          );
          appliedSectionPresentationRef.current.set(appliedKey, message.token);
        } else {
          acknowledgedSectionPresentationRef.current.delete(pending.sectionKey);
          if (
            message.reason !== "superseded" &&
            !(
              message.reason === "section-missing" &&
              !frameShowsEditorPageRef.current()
            )
          ) {
            appliedSectionPresentationRef.current.delete(appliedKey);
          }
        }
        const pageReadyAfterAck = refreshSectionPresentationReady();
        presentationTraceRef.current.record({
          type: "ack-accepted",
          scope: presentationTraceScope(),
          token: message.token,
          status: message.status,
          ...(message.status === "not-applied"
            ? { reason: message.reason }
            : {}),
          pageReady: pageReadyAfterAck,
          unconfirmed: unconfirmedSectionPresentationsRef.current().length,
        });
        if (pageReadyAfterAck) {
          settlePresentationAckWatchRef.current();
        } else {
          schedulePresentationAckWatchRef.current();
        }
        if (pageReadyAfterAck) {
          releasePresentationHeldDraftsRef.current();
          // A draft the author already committed by leaving its field, held
          // by the checks then, goes on now through those same checks.
          if (message.status === "applied") {
            continueCommittedContentDraftsRef.current();
          }
        }
        return;
      }

      if (message.type === "morph:storefront-preview-catalog-request") {
        void getStorefrontPreviewCatalog({
          data: {
            storefrontId: context.storefront.id,
            themeId: context.theme.id,
            page: message.page,
            ...(message.handle ? { handle: message.handle } : {}),
          },
        })
          .then((result) => {
            // Passed through as the server decided it. Image bytes reach the
            // preview inlined as `data:` URLs or not at all: an asset over the
            // size budget, of an unlisted type, or past the total comes back
            // null and is dropped from the list, so the Theme renders its own
            // placeholder. Resolving a relative path against the editor's
            // origin here would undo exactly that — handing Theme code a Morph
            // address for bytes the server had declined to hand over.
            const data = result.success
              ? result.data
              : { error: result.message };
            // Server functions can preserve Date instances for admin callers,
            // while the isolated preview protocol intentionally accepts JSON
            // only. The public Theme contract does not expose those dates, so
            // normalize the DTO at the trust boundary before posting it.
            const body = JSON.parse(
              JSON.stringify(data),
            ) as PreviewCatalogResponseBody;
            postEditorToPreviewMessage(
              previewIframeRef.current?.contentWindow,
              {
                type: "morph:storefront-preview-catalog-response",
                requestId: message.requestId,
                ok: result.success,
                status: result.success ? 200 : 503,
                body,
              },
            );
          })
          .catch(() => {
            postEditorToPreviewMessage(
              previewIframeRef.current?.contentWindow,
              {
                type: "morph:storefront-preview-catalog-response",
                requestId: message.requestId,
                ok: false,
                status: 503,
                body: { error: "Catalog preview unavailable" },
              },
            );
          });
        return;
      }

      if (
        message.type === "morph:storefront-preview-commit-array-item-reorder"
      ) {
        if (refuseOtherPageEdit()) return;
        arrayItemReorderHandlerRef.current(
          message.sectionId,
          message.draggedFieldPath,
          message.targetFieldPath,
        );
        return;
      }

      if (message.type === "morph:storefront-preview-open-file-history") {
        // The gap is in the canvas; the history is in the Code workspace. Both
        // moves belong to one click, or the author lands in Code with no idea
        // why they are there.
        setEditorMode("code");
        useThemeWorkspaceStore.getState().requestFileHistory(message.path);
        return;
      }

      if (message.type === "morph:storefront-preview-commit-inline-text") {
        if (refuseOtherPageEdit()) return;
        inlineTextCommitHandlerRef.current(message);
        return;
      }

      if (message.type === "morph:storefront-preview-inline-text-editing") {
        reportInlineEdit(message.editing);
        return;
      }

      if (message.type === "morph:storefront-preview-inline-text-refused") {
        toast.info(
          inlineTextRefusedMessageRef.current(
            message.sectionId,
            message.fieldPath,
          ),
          { id: "inline-text-refused" },
        );
        return;
      }

      // W1 change 1: both reorders rewrite Theme source, so a drop in the
      // frame only proposes the move; Apply in editor chrome commits it.
      if (message.type === "morph:storefront-preview-commit-section-reorder") {
        if (refuseOtherPageEdit()) return;
        frameReorderProposeRef.current({
          kind: "section",
          draggedSectionId: message.draggedSectionId,
          targetSectionId: message.targetSectionId,
        });
        return;
      }

      if (message.type === "morph:storefront-preview-commit-sibling-reorder") {
        if (refuseOtherPageEdit()) return;
        frameReorderProposeRef.current({
          kind: "sibling",
          filePath: message.sourceFilePath,
          draggedNodeId: message.draggedNodeId,
          targetNodeId: message.targetNodeId,
        });
        return;
      }

      if (message.type === "morph:storefront-preview-ready") {
        // Only a ready from a new document reaches here, and only once the
        // document active in the frame confirmed it (option A): the same
        // document announcing itself again, one replaced, one the active
        // document did not answer for, was not taken
        // (`classifyPreviewDocument`). `documentId` is null for a frame on
        // an older bridge, whose first ready on this frame is the only one
        // taken.
        const frameDocument = previewDocumentOf(event);
        const documentId =
          frameDocument?.kind === "ready" ? frameDocument.documentId : null;
        // C5: the new document has no edit open, whatever the last one said.
        // What an open edit held is discarded, not sent, and the existing
        // content replay is armed for this frame before the round moves, so
        // the new document is sent what the editor holds once it confirms
        // its route (`createInstanceContentReplay`).
        const deferral = stepCanvasDeferral({
          type: "ready",
          verified: documentId !== null,
        });
        // A newly identified iframe document starts from whatever snapshot
        // its preview request loaded. Read the latest editor Document and
        // replay every bound section into this round so the page-wide
        // presentation barrier is based on post-commit acknowledgements for
        // the complete page, not only sections with pending edits.
        if (
          deferral.armReplay ||
          (documentId !== null && previewReadyRoundRef.current > 0)
        ) {
          instanceContentReplayRef.current?.frameReloaded(
            previewKey,
            previewReadyRoundRef.current,
            replayRoutePathRef.current,
          );
        }
        dispatchPreviewLifecycle({ type: "frame-ready", key: previewKey });
        clearPresentationAckWatch();
        setPresentationAckStalled(null);
        pendingSectionPresentationRef.current.clear();
        latestSectionPresentationRef.current.clear();
        acknowledgedSectionPresentationRef.current.clear();
        sectionPresentationBindingRef.current = null;
        sectionPresentationReadyRef.current = false;
        setSectionPresentationReady(false);
        previewReadyRoundRef.current += 1;
        // This round's record replaces the last one: a capability counts only
        // for the ready that named it.
        previewFrameRecordRef.current = {
          previewKey,
          readyRound: previewReadyRoundRef.current,
          capabilities: new Set(message.capabilities ?? []),
          documentId,
          servedInstance: message.servedInstance ?? null,
          // Only a page that navigates as documents names one (option B).
          ...(message.servedContent
            ? { servedContent: message.servedContent }
            : {}),
        };
        frameTraceRef.current.say(
          `ready accepted ${presentationTraceScopeFields(presentationTraceScope())} acknowledges=${(message.capabilities ?? []).includes("section-presentation-ack-v1") ? "yes" : "no"} served=${message.servedInstance ? "named" : "unnamed"}`,
        );
        presentationTraceRef.current.record({
          type: "round-started",
          scope: presentationTraceScope(),
          acknowledges: (message.capabilities ?? []).includes(
            "section-presentation-ack-v1",
          ),
        });
        setFrameRecordSequence((sequence) => sequence + 1);
        // An Astro page shows an edit only in a new document (reload, 6.3):
        // what Core confirms on it is read again for that document.
        refetchAstroBindingsRef.current();
        // Option B: a page naming Core's latest snapshot from an instance
        // Core has not named for it (after a start, or a dev server restart
        // that kept the ticket) is asked about once per (ticket, page
        // instance), so its basis can be acknowledged. Writes nothing.
        const readyServedContent = message.servedContent ?? null;
        const instanceToConfirm = isAstroBasisFrame(
          new Set(message.capabilities ?? []),
          previewContentRefreshRef.current,
        )
          ? astroBasisInstanceToConfirm(
              readyServedContent,
              astroContentBasisRef.current,
              astroBasisConfirmAskedRef.current,
            )
          : null;
        let basisConfirming: Promise<void> | null = null;
        if (instanceToConfirm !== null && readyServedContent) {
          const asked = astroBasisConfirmAskedRef.current;
          // Only this ticket's asks are kept: an older ticket is never
          // Core's latest again (`noteAstroContentBasis` only moves forward).
          for (const key of asked) {
            if (!key.startsWith(`${instanceToConfirm}:`)) asked.delete(key);
          }
          const confirmKey = astroBasisConfirmKey(readyServedContent);
          asked.add(confirmKey);
          const inFlight = astroBasisConfirmInFlightRef.current;
          const confirming: Promise<void> = Promise.resolve()
            .then(() =>
              confirmThemePreviewContent({
                data: {
                  storefrontId: context.storefront.id,
                  themeId: context.theme.id,
                  ticket: instanceToConfirm,
                },
              }),
            )
            .then((answer) => {
              for (const event of astroContentBasisEvents(
                "confirm",
                answer,
                instanceToConfirm,
              )) {
                noteAstroContentBasisEvent(event);
              }
              // A selection whose basis was refused while Core had not
              // answered yet is asked about again on the answer (review
              // finding 2); never left saying "reload" on a confirmed basis.
              reissueAstroBasisAfterConfirmRef.current();
            })
            .catch(() => {
              // Unanswered: the basis stays unconfirmed and Design says so.
            })
            .finally(() => {
              if (inFlight.get(confirmKey) === confirming) {
                inFlight.delete(confirmKey);
              }
            });
          inFlight.set(confirmKey, confirming);
          basisConfirming = confirming;
        } else if (
          readyServedContent &&
          isAstroBasisFrame(
            new Set(message.capabilities ?? []),
            previewContentRefreshRef.current,
          )
        ) {
          // Not asked again, because an earlier ready already asked about
          // this (ticket, page instance) and Core has not answered it yet:
          // this document waits for that same answer (review finding 2).
          basisConfirming =
            astroBasisConfirmInFlightRef.current.get(
              astroBasisConfirmKey(readyServedContent),
            ) ?? null;
        }
        // Q3: an Astro selection is not kept from the old document; it is
        // matched again in Core's view read for this one. Never on TanStack
        // Start, whose canvas selection is not this path.
        if (canvasUnavailableForFrameworkRef.current) {
          rederiveAstroDesignFocusRef.current(
            previewKey,
            previewReadyRoundRef.current,
            basisConfirming,
          );
        }
        // Tell this document what the editor can read back, only when this
        // ready carries a document id and the bridge said it reads the token.
        // The id names the round, not a permission: the bridge ignores any
        // announcement for another document.
        if (
          documentId &&
          (message.capabilities ?? []).includes("code-default-selection")
        ) {
          postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
            type: "morph:storefront-preview-editor-capabilities",
            capabilities: [...EDITOR_CAPABILITIES],
            previewDocument: documentId,
          });
        }
        setLiveTypingUnavailable(null);
        instanceContentReplayRef.current?.frameReady(
          previewKey,
          previewReadyRoundRef.current,
        );
        refreshSectionPresentationReady();
        previewInstanceWatchRef.current?.frameReady(
          previewKey,
          message.servedInstance ?? null,
        );
        // E1: an unfinished edit never reads as finished. After the watch has
        // taken the new frame, so a reload it held for the edit goes with
        // the document it was held for.
        if (deferral.editEnded || inlineEditOpenRef.current) {
          reportInlineEdit(false, false);
        }
        // An id-less ready while that replay is still unsettled: it is
        // dropped there with a log line only, so the author is told.
        if (deferral.notice === "replay-unconfirmed") {
          toast.warning(PREVIEW_RELOAD_CONTENT_UNREAD_MESSAGE, {
            id: "preview-reload-content-unread",
            duration: 10_000,
          });
        }
        // A frame that arrives late answers the only question that notice
        // asked. Cleared by message, so a slower sandbox than the timeout
        // allows for corrects itself instead of needing a retry.
        return;
      }
      if (message.type === "morph:storefront-preview-structure") {
        // Whether the frame names routes at all: one that does has a router,
        // and its "no router" answer to a route request is no confirmation.
        instanceContentReplayRef.current?.structure(
          previewKey,
          previewReadyRoundRef.current,
          message.routePath,
        );
        const structureTiming = pageStructureTimingRef.current;
        if (
          structureTiming !== null &&
          (structureTiming.previewKey !== previewKey ||
            structureTiming.readyRound !== previewReadyRoundRef.current)
        ) {
          // Another frame, or this one with a new document: whatever it
          // reports is that document coming up, not the add's switch.
          pageStructureTimingRef.current = null;
        } else if (
          structureTiming !== null &&
          message.routePath !== undefined &&
          previewStructureMatchesRoute(
            message.routePath,
            structureTiming.routePath,
          )
        ) {
          // The first report naming the added page. It is when the report
          // was received, which is not a measure of the page being painted.
          pageStructureTimingRef.current = null;
          const now = Date.now();
          if (
            now - structureTiming.appliedAt <=
            PAGE_STRUCTURE_TIMING_WAIT_MS
          ) {
            console.info(
              "[preview-page-timing]",
              JSON.stringify({
                op: "add",
                routePath: structureTiming.routePath,
                phase: "structure-reported",
                appliedToStructureReportedMs: now - structureTiming.appliedAt,
                // Confirm to that report being received.
                structureReportedMs: now - structureTiming.confirmedAt,
              }),
            );
          }
        }
        const previousFrameRoute = frameRouteRef.current;
        const frameRecord = previewFrameRecordRef.current;
        const returnedToEditorPage =
          message.routePath !== undefined &&
          previewStructureMatchesRoute(message.routePath, search.routePath) &&
          previousFrameRoute !== null &&
          previousFrameRoute.key === previewKey &&
          previousFrameRoute.round === previewReadyRoundRef.current &&
          previousFrameRoute.routePath !== null &&
          !previewStructureMatchesRoute(
            previousFrameRoute.routePath,
            search.routePath,
          ) &&
          frameRecord !== null &&
          frameRecord.previewKey === previewKey &&
          frameRecord.readyRound === previewReadyRoundRef.current &&
          frameRecord.documentId !== null &&
          frameRecord.capabilities.has("section-presentation-ack-v1");
        if (message.routePath !== undefined) {
          frameRouteRef.current = {
            key: previewKey,
            round: previewReadyRoundRef.current,
            routePath: message.routePath,
          };
          const epoch = message.frameNavigationEpoch;
          frameCountedReportRef.current =
            typeof epoch === "number" && message.routePath !== null
              ? {
                  key: previewKey,
                  round: previewReadyRoundRef.current,
                  routePath: message.routePath,
                  epoch,
                }
              : null;
          // Whether this frame, in the latest request's round, has now left
          // that request's page by itself: seen on it at one count, then on
          // another page at a later one.
          const routeRequest = lastRouteRequestRef.current;
          const counted = frameCountedReportRef.current;
          if (
            routeRequest !== null &&
            counted !== null &&
            routeRequest.key === previewKey &&
            routeRequest.round === previewReadyRoundRef.current
          ) {
            if (
              previewStructureMatchesRoute(
                counted.routePath,
                routeRequest.routePath,
              )
            ) {
              routeRequest.targetEpoch ??= counted.epoch;
            } else if (
              routeRequest.targetEpoch !== null &&
              counted.epoch > routeRequest.targetEpoch
            ) {
              routeRequest.frameLeftTarget = true;
            }
          }
        }
        const structureSummary = `${previewStructureCounts(message.nodes)} route=${message.routePath ?? "none"} epoch=${message.frameNavigationEpoch ?? "none"}`;
        // A report sent while the preview was still on another route — it
        // boots on `/` — describes that route, not the selected one.
        if (
          !previewStructureMatchesRoute(message.routePath, search.routePath)
        ) {
          const traceScope = presentationTraceScopeFields(
            presentationTraceScope(),
          );
          frameTraceRef.current.changed(
            `structure|${traceScope}`,
            `aside|${structureSummary}`,
            `structure set aside reason=other-route editorRoute=${search.routePath ?? "/"} ${structureSummary} ${traceScope}`,
          );
          // Still set aside. But a report that names another page while
          // the editor is asking the frame for nothing is the author moving
          // inside the frame, by a link or back and forward: the editor
          // follows, through the same switch a page row asks for (the leave
          // guard, a borrowed template, the set-route that answers it). The
          // report the frame sends once that request is answered is the one
          // taken.
          const reportedRoutePath = message.routePath;
          const routeRequest = lastRouteRequestRef.current;
          const searchRoutePath = currentSearchRoutePathRef.current;
          if (
            reportedRoutePath !== undefined &&
            // Code Mode never follows; returning to Design asks again.
            editorModeRef.current !== "code" &&
            !previewStructureMatchesRoute(reportedRoutePath, searchRoutePath) &&
            // The latest request, sent to this frame in this ready round,
            // answered. The boot report a frame sends with its ready comes
            // before this round's request; a report from the old page comes
            // before the answer to a switch the editor asked for.
            routeRequest !== null &&
            routeRequest.key === previewKey &&
            routeRequest.round === previewReadyRoundRef.current &&
            routeRequest.id === routeRequestIdRef.current &&
            routeRequest.answered
          ) {
            const follow = frameFollowRef.current;
            // No switch of the editor's own waiting or under way.
            const editorSettled =
              pendingRoutePathRef.current === null &&
              editorRoutePathsMatch(
                navigatingRoutePathRef.current ?? searchRoutePath,
                searchRoutePath,
              );
            // Or the switch under way is one the frame started, and the
            // router has not landed it: the frame has moved on again, and
            // the switch goes where the frame is now. Once the route is on
            // screen its set-route is out, and the frame's word waits for
            // that answer like any other.
            const followUnderWay =
              follow !== null &&
              pendingRoutePathRef.current === follow &&
              !editorRoutePathsMatch(searchRoutePath, follow);
            const route =
              editorSettled || followUnderWay
                ? previewFrameNavigationRoute(
                    reportedRoutePath,
                    themeRouteRegistryRef.current.routes,
                  )
                : null;
            if (
              route &&
              !(followUnderWay && editorRoutePathsMatch(route.path, follow))
            ) {
              frameFollowRef.current = route.path;
              frameFollowOriginRef.current = {
                previewKey,
                readyRound: previewReadyRoundRef.current,
                routePath: route.path,
                epoch: message.frameNavigationEpoch ?? null,
              };
              setPendingRoutePath(route.path);
            }
          }
          return;
        }
        setPreviewStructure({
          key: previewKey,
          routePath: search.routePath ?? "/",
          nodes: message.nodes,
        });
        {
          const traceScope = presentationTraceScopeFields(
            presentationTraceScope(),
          );
          frameTraceRef.current.changed(
            `structure|${traceScope}`,
            `taken|${structureSummary}`,
            `structure accepted applied=${previewStructureCounts(message.nodes)} route=${message.routePath ?? "none"} epoch=${message.frameNavigationEpoch ?? "none"} ${traceScope}`,
          );
        }
        if (returnedToEditorPage) {
          resyncReturnedPagePresentationRef.current();
        }
        return;
      }
      if (message.type === "morph:storefront-preview-route-applied") {
        const superseded = message.status === "superseded";
        frameRouteRef.current = {
          key: previewKey,
          round: previewReadyRoundRef.current,
          routePath: message.routePath,
        };
        // Only a genuinely applied route releases content replay; a superseded
        // answer only retires the stale wait so the editor can follow the frame.
        if (!superseded) {
          instanceContentReplayRef.current?.routeApplied(
            previewKey,
            previewReadyRoundRef.current,
            message.routeRequestId,
            message.routePath,
          );
        }
        // Answered only by this frame, in this ready round, for the latest
        // request: an id alone carries over from the frame before.
        const routeRequest = lastRouteRequestRef.current;
        if (
          routeRequest !== null &&
          routeRequest.key === previewKey &&
          routeRequest.round === previewReadyRoundRef.current &&
          routeRequest.id === message.routeRequestId
        ) {
          routeRequest.answered = true;
          if (!superseded && documentNavigationRef.current) {
            dispatchDocumentNavigation({
              type: "route-answered",
              key: previewKey,
              routePath: message.routePath,
            });
          }
        }
        if (
          previewReadyRoundRef.current === 1 &&
          previewStructureMatchesRoute(
            message.routePath ?? undefined,
            search.routePath,
          )
        ) {
          // The first document was already rendered from the editor's loaded
          // snapshot. Send that complete page once its route is confirmed;
          // later documents use the read-before-replay recovery path above.
          initialPresentationReplayRef.current?.();
        }
        return;
      }
      if (message.type === "morph:storefront-preview-theme-files-applied") {
        const waiting = routeChangeReloadRef.current;
        if (
          waiting?.fixedPageAttempt &&
          waiting.styleRevision === message.styleRevision
        ) {
          if (!message.fixedPageApplied) return;
          const answer = previewServerDataRef.current;
          const accepted = useThemeWorkspaceStore
            .getState()
            .getAcceptedSourceGeneration(workspaceScope);
          const expectedServerAttemptId =
            waiting.fixedPageAttempt.serverAttemptId ?? waiting.fixedPageAttempt.id;
          const superseded =
            answer?.success !== true ||
            answer.data.attemptId !== expectedServerAttemptId ||
            accepted !== waiting.fixedPageAttempt.sourceGeneration ||
            message.styleRevision !== latestStyleRevisionRef.current;
          const deleted = routeChangeMutationRef.current?.added === false;
          if (superseded) {
            routeChangeGoToRef.current = null;
          } else {
            confirmPreviewStyleRevision({
              previewKey,
              styleRevision: message.styleRevision,
            });
          }
          settleRouteChange(superseded);
          if (!superseded && deleted) {
            // The home document can report while the editor still names the
            // deleted route. Ask again with the editor's current route and
            // replay its saved presentation through the existing checks.
            returnFrameToPageRef.current();
            resyncReturnedPagePresentationRef.current(true);
          }
          return;
        }
        if (message.fixedPageApplied) return;
        confirmPreviewStyleRevision({
          previewKey,
          styleRevision: message.styleRevision,
        });
        return;
      }
      if (message.type === "morph:storefront-preview-theme-files-failed") {
        // The page could not take a route change's reload: reconnected, as
        // a page add or delete always was before.
        if (
          routeChangeReloadRef.current?.styleRevision === message.styleRevision
        ) {
          settleRouteChange(true);
          return;
        }
        const initialPreviewSync = initialPreviewSyncRef.current;
        if (
          !shouldConfirmPreviewStyleRevision({
            confirmationPreviewKey: previewKey,
            currentPreviewKey: previewKeyRef.current,
            initialPreviewKey: initialPreviewSync?.key ?? null,
            revision: message.styleRevision,
            latestRequested: latestStyleRevisionRef.current,
            initialPreviewRevision: initialPreviewSync?.styleRevision ?? null,
          })
        ) {
          return;
        }
        dispatchPreviewLifecycle({
          type: "source-failed",
          key: previewKey,
          message:
            "Live Preview could not apply the current Theme source. Check the Theme compile diagnostic, then retry.",
        });
        return;
      }
      if (message.type !== "morph:storefront-preview-select-section") return;
      // Astro (L1.5a, docs/astro-theme-plan.md 3.6.2): a click only locates.
      // It opens the clicked element's source in Code, checked against the
      // file the editor holds; it is never a Design selection, and nothing is
      // written. The location is the preview's hint, not a write target.
      if (
        canvasUnavailableForFrameworkRef.current &&
        message.sectionId.startsWith(PREVIEW_SOURCE_SECTION_PREFIX)
      ) {
        // The frame's answer to a request of the editor's own is not a click
        // by the author, so it neither selects nor deselects (finding 7
        // deliberately leaves this return as it is).
        if (!previewSelection.isNewCanvasIntent(message)) return;
        // Paused while a document-navigating frame has not answered for the
        // editor's page (D3): the click may be on the page it is leaving.
        // Answered from another page (a link the author followed to a page
        // the editor does not list): off there.
        if (documentNavigationRef.current && !frameShowsEditorPage()) {
          if (latestRouteRequestAnswered(previewReadyRoundRef.current)) {
            toast.info(PREVIEW_PAGE_NOT_EDITABLE_MESSAGE, {
              id: "preview-page-not-editable",
            });
          } else {
            toast.info(PREVIEW_PAGE_OPENING_MESSAGE, {
              id: "preview-page-opening",
            });
          }
          // The author clicked something other than the selected section
          // (finding 7): its status is not left behind.
          dispatchAstroDesignFocus({ kind: "deselected" });
          return;
        }
        const target = resolveSourceLocatedTarget({
          selection: {
            sectionId: message.sectionId,
            sourceLocation: message.sourceLocation ?? null,
            sourceVersion: message.sourceVersion ?? null,
            tagName: message.tagName ?? null,
          } as EditorSelectionDescriptor,
          themeFiles: effectiveThemeFilesRef.current,
        });
        if (!target) {
          toast.info(SOURCE_LOCATION_STALE_MESSAGE, {
            id: "source-location-stale",
          });
          // A click on something else all the same (finding 7).
          dispatchAstroDesignFocus({ kind: "deselected" });
          return;
        }
        // M2 PR-F: what Core's binding view says of the clicked instance
        // (plan v2 §6.2, display 1). A click on no section says nothing new.
        const astroSelection = resolveAstroDesignSelection({
          request: astroDesignSelectionRequest(
            message,
            previewFrameRecordRef.current?.previewKey === previewKey &&
              previewFrameRecordRef.current.readyRound ===
                previewReadyRoundRef.current
              ? previewFrameRecordRef.current.capabilities
              : new Set<PreviewCapability>(),
          ),
          view: astroBindingViewRef.current,
          workspaceSourceGeneration: currentContentSourceGeneration(),
          routePath: currentSearchRoutePathRef.current ?? "/",
        });
        if (
          astroSelection.status === "refused" &&
          astroSelection.hint.reason !== "outside-section"
        ) {
          toast.info(astroSelection.hint.message, {
            id: "astro-design-status",
          });
        }
        // Owner decision D2 (M2 PR 3): in Design, a click Core confirmed on
        // a frame that takes the basis path selects the section and opens
        // its declared fields in the Inspector, as on TanStack Start; "Open
        // in Code" is then the selection's explicit action. Every other
        // click still locates (L1.5a): a refused one, any click in Code, and
        // a click on a frame whose basis can never be acknowledged, whose
        // input could never be sent.
        const frameRecord = previewFrameRecordRef.current;
        const selectsInDesign =
          astroSelection.status === "confirmed" &&
          editorModeRef.current === "design" &&
          frameRecord !== null &&
          frameRecord.previewKey === previewKey &&
          frameRecord.readyRound === previewReadyRoundRef.current &&
          isAstroBasisFrame(
            frameRecord.capabilities,
            previewContentRefreshRef.current,
          );
        if (!selectsInDesign) {
          handleJumpToCodeRef.current(
            target.filePath,
            target.line,
            target.column,
          );
        }
        // Option B: a confirmed instance asks this document to acknowledge
        // it as the basis a write would be made on; the click itself writes
        // nothing. The selection is kept (Q2/Q3) so its basis status can be
        // said on the section and matched again after a reload; any other
        // click selects nothing.
        if (astroSelection.status !== "confirmed") {
          dispatchAstroDesignFocus({ kind: "deselected" });
        } else if (!selectsInDesign) {
          // Codex review P3: a locate only (a click in Code, or on a frame
          // whose basis can never be acknowledged) stores no selection, so
          // Design never shows inputs no qualifying Design click made. Like
          // any other click it clears the status of the one before.
          dispatchAstroDesignFocus({ kind: "deselected" });
        } else {
          // The source generation Core's view confirmed the instance at,
          // which `resolveAstroDesignSelection` matched to the workspace's:
          // what the section's input is staged and sent at.
          const view = astroBindingViewRef.current;
          const routePath = currentSearchRoutePathRef.current ?? "/";
          rememberAstroSelectionRef.current(
            astroSelection,
            view?.sourceGeneration ?? null,
            routePath,
          );
          astroCodeTargetRef.current = {
            identity: astroSelection.identity,
            filePath: target.filePath,
            line: target.line,
            column: target.column,
          };
          dispatchAstroDesignFocus({
            kind: "selected",
            selection: astroSelection,
          });
          issueAstroBasisPresentationRef.current(astroSelection);
        }
        return;
      }
      // An element of another page, or of a page not known yet: its slot id
      // may be one this page has too, and the Inspector would then edit this
      // page's copy of it.
      if (!frameShowsEditorPage()) {
        // A click on a canvas that is never taken is said; the frame's answer
        // to a selection the panel asked for is set aside as before.
        if (
          canvasUnavailableHere() &&
          previewSelection.isNewCanvasIntent(message)
        ) {
          toast.info(CANVAS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE, {
            id: "canvas-unavailable-for-framework",
          });
        }
        return;
      }

      // A page stand-in (a route path, not a section) is taken only from the
      // confirmed current document, after it answered the editor's latest
      // route request in this round, and only for the route asked for.
      if (isPageStandInId(message.sectionId)) {
        const frameDocument = previewDocumentOf(event);
        const routeRequest = lastRouteRequestRef.current;
        if (
          !acceptsPageStandIn({
            sectionId: message.sectionId,
            requestedRoutePath: currentSearchRoutePathRef.current,
            fromConfirmedDocument:
              frameDocument?.kind === "message" && frameDocument.verified,
            routeRequestAnswered:
              routeRequest !== null &&
              routeRequest.key === previewKey &&
              routeRequest.round === previewReadyRoundRef.current &&
              routeRequest.id === routeRequestIdRef.current &&
              routeRequest.answered,
          })
        ) {
          return;
        }
      }

      const outcome = previewSelection.acceptReport(message);
      if (!outcome.accepted) return;
      if (
        outcome.newCanvasIntent ||
        !selectionSourceBaselinesRef.current.has(
          fieldSelectionKey(
            message.sectionId,
            outcome.target.fieldPath ?? outcome.target.fieldKey ?? "",
            search.routePath ?? "/",
          ),
        )
      ) {
        captureSourceForSelection(
          outcome.target,
          outcome.newCanvasIntent ? "canvas" : "canvas-echo",
        );
      }

      if (outcome.reveal && message.documentRect) {
        const rect = message.documentRect;
        // A frame later: the preview reports where the element is as it marks
        // it, and React may not have finished committing around it yet.
        // Reading the viewport after that commit costs nothing and avoids
        // centring against a height that is about to change.
        window.requestAnimationFrame(() => {
          const viewportHeight =
            canvasViewportHeightRef.current ||
            canvasViewportRef.current?.clientHeight ||
            0;
          if (viewportHeight <= 0) return;
          scheduleCanvasTransform((current) => ({
            ...current,
            y: canvasYToCenterElement({
              elementTop: rect.top,
              elementHeight: rect.height,
              viewportHeight,
              scale: current.scale,
            }),
          }));
        });
      }
      const sectionId = message.sectionId;
      const nodeId = message.nodeId ?? null;
      const sourceFilePath =
        message.sourceFilePath ??
        (message.isSection && sectionId === (search.routePath ?? "/")
          ? (activeThemeRoute?.sourcePath ?? null)
          : null);
      const elementKey = message.elementKey;
      const fieldKey = message.fieldKey ?? message.field;
      const fieldPath = message.fieldPath ?? fieldKey;
      const descendantFields = message.descendantFields;
      const tagName = message.tagName;
      const role = message.role;
      const inputType = message.inputType;
      const selectionKind = message.kind;
      const className = message.className;
      const selectionIsSection = message.isSection;
      const computedStyle = message.computedStyle;
      const parentComputedStyle = message.parentComputedStyle;
      const sectionComputedStyle = message.sectionComputedStyle;
      const inspectorOverride = message.inspectorOverride;
      const componentType =
        sectionId === (search.routePath ?? "/")
          ? "page"
          : (activeRouteSections.find((section) => section.slotId === sectionId)
              ?.sectionType ??
            activeTemplate?.document.sections.find(
              (section) => section.id === sectionId,
            )?.type ??
            "custom");

      setActiveSelection({
        sectionId,
        kind: selectionKind,
        componentType,
        tagName,
        role,
        inputType,
        nodeId,
        sourceFilePath,
        sourceLocation: message.sourceLocation ?? null,
        sourceVersion: message.sourceVersion ?? null,
        elementKey,
        fieldKey,
        fieldPath,
        itemId: message.itemId ?? null,
        contentUnavailable: message.contentUnavailable ?? null,
        bindingState: message.bindingState ?? null,
        descendantFields,
        className,
        isSection: selectionIsSection,
        computed: computedStyle,
        parentComputed: parentComputedStyle,
        sectionComputed: sectionComputedStyle,
        inspectorOverride,
      });
      setActiveComputedStyleRevision(message.styleRevision);

      if (sectionId !== search.section) {
        onSearchChange({ section: sectionId });
      }
    };

    // The same predicate, for the Inspector's live typing.
    frameShowsEditorPageRef.current = frameShowsEditorPage;
    frameOnAnotherRouteRef.current = frameOnAnotherRoute;
    const frameAnsweredRouteRequest = () =>
      latestRouteRequestAnswered(previewReadyRoundRef.current);
    frameAnsweredRouteRequestRef.current = frameAnsweredRouteRequest;
    // After each message is handled: whether the frame now names another
    // page, for the paused notice only.
    const noteFrameShowsOtherPage = () =>
      setFrameShowsOtherPage(frameOnAnotherRoute());
    // And an Astro re-derive waiting for the frame to say which page it
    // shows (review finding 3) is settled once it has.
    const resumeAstroRederiveOnPage = () =>
      resumeAstroRederiveOnPageRef.current();
    window.addEventListener("message", handlePreviewSelection);
    window.addEventListener("message", noteFrameShowsOtherPage);
    window.addEventListener("message", resumeAstroRederiveOnPage);
    noteFrameShowsOtherPage();
    return () => {
      window.removeEventListener("message", handlePreviewSelection);
      window.removeEventListener("message", noteFrameShowsOtherPage);
      window.removeEventListener("message", resumeAstroRederiveOnPage);
      if (frameShowsEditorPageRef.current === frameShowsEditorPage) {
        frameShowsEditorPageRef.current = () => false;
      }
      if (frameOnAnotherRouteRef.current === frameOnAnotherRoute) {
        frameOnAnotherRouteRef.current = () => false;
      }
      if (
        frameAnsweredRouteRequestRef.current === frameAnsweredRouteRequest
      ) {
        frameAnsweredRouteRequestRef.current = () => false;
      }
    };
  }, [
    activeTemplate,
    activeRouteSections,
    activeThemeRoute,
    confirmPreviewStyleRevision,
    context.storefront.id,
    context.theme.id,
    currentContentSourceGeneration,
    handleUpdateThemeFileStyle,
    isSelectionMode,
    onSearchChange,
    postEditorToPreviewMessage,
    previewDocumentOf,
    previewKey,
    previewSelection,
    search.section,
    search.viewport,
    settleRouteChange,
    stepCanvasDeferral,
  ]);

  // Keyed by the id, not the template: every fetch of the Theme hands over a
  // new object for the same document, and the route sent again would end an
  // inline edit open on the page (a Theme with a router finishes it first).
  const activeTemplateId = activeTemplate?.id;
  const activeTemplateIdRef = useRef(activeTemplateId);
  activeTemplateIdRef.current = activeTemplateId;
  // The id the route was last sent for, kept across the editor taking up the
  // route document its own write created. That is the same page (as the leave
  // guard and the selection reset judge it), and the frame may have moved by
  // itself in the meantime: sending the route again then would take it back
  // to the editor's page. Any other change of document sends it again.
  const routeSyncTemplateIdRef = useRef(activeTemplateId);
  const previousRouteSyncTemplateId = routeSyncTemplateIdRef.current;
  const routeSyncTemplateId =
    previousRouteSyncTemplateId &&
    activeTemplateId &&
    previousRouteSyncTemplateId !== activeTemplateId &&
    isRouteDocumentAdoption(
      {
        pathname: "",
        search: {
          templateId: previousRouteSyncTemplateId,
          routePath: search.routePath,
        },
      },
      {
        pathname: "",
        search: { templateId: activeTemplateId, routePath: search.routePath },
      },
      routeDocumentAdoptionKnown(),
    )
      ? previousRouteSyncTemplateId
      : activeTemplateId;
  useEffect(() => {
    routeSyncTemplateIdRef.current = routeSyncTemplateId;
  }, [routeSyncTemplateId]);
  /** Counts route requests, of any frame; the page echoes the one it answers. */
  const routeRequestIdRef = useRef(0);
  /**
   * The latest route request: the frame and ready round it was sent to, and
   * whether that frame has answered it in that round. Until it has, a report
   * naming another page is the editor's own switch on its way, or the page
   * the frame booted on, and is never followed.
   */
  const lastRouteRequestRef = useRef<{
    key: string;
    round: number;
    id: number;
    answered: boolean;
    /** The page asked for. */
    routePath: string;
    /**
     * The first navigation count this frame reported from that page, in
     * this round: its last counted report when the request was sent (a
     * frame-follow is sent for the page the frame is on), or a later one.
     */
    targetEpoch: number | null;
    /**
     * This frame, in this round, has since reported another page at a
     * later count: it left the page asked for by itself. Only an explicit
     * author pick of that page reads it (`handleOpenThemeRoute`).
     */
    frameLeftTarget: boolean;
  } | null>(null);
  /** The record of a route request just sent to `key`'s frame. */
  const routeRequestRecord = useCallback((key: string, id: number) => {
    const round = previewReadyRoundRef.current;
    // The route on screen, which `syncPreviewRoute` just sent.
    const routePath = replayRoutePathRef.current;
    const counted = frameCountedReportRef.current;
    return {
      key,
      round,
      id,
      answered: false,
      routePath,
      targetEpoch:
        counted !== null &&
        counted.key === key &&
        counted.round === round &&
        previewStructureMatchesRoute(counted.routePath, routePath)
          ? counted.epoch
          : null,
      frameLeftTarget: false,
    };
  }, []);
  /** Sends the route on screen; the request's id, or null when none was sent. */
  const syncPreviewRoute = useCallback((): number | null => {
    const templateId = activeTemplateIdRef.current;
    if (!routeSyncTemplateId || !templateId) return null;
    routeRequestIdRef.current += 1;
    const routeRequestId = routeRequestIdRef.current;
    const origin = frameFollowOriginRef.current;
    const isFrameFollow =
      origin !== null &&
      origin.previewKey === previewKeyRef.current &&
      origin.readyRound === previewReadyRoundRef.current &&
      editorRoutePathsMatch(origin.routePath, search.routePath ?? "/");
    if (isFrameFollow) {
      frameFollowOriginRef.current = null;
    }
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-set-route",
      templateId,
      routePath: search.routePath ?? null,
      routeRequestId,
      navigationIntent: isFrameFollow ? "frame-follow" : "author",
      ...(isFrameFollow && origin.epoch !== null
        ? { followEpoch: origin.epoch }
        : {}),
    });
    return routeRequestId;
  }, [routeSyncTemplateId, postEditorToPreviewMessage, search.routePath]);
  /**
   * A route request sent to a document-navigating frame: the page switch the
   * canvas now waits on (D3). Nothing for a Theme whose preview has a router.
   */
  const noteDocumentRouteSent = useCallback(
    (key: string) => {
      if (!documentNavigationRef.current) return;
      dispatchDocumentNavigation({
        type: "route-sent",
        key,
        routePath: search.routePath ?? "/",
        at: Date.now(),
      });
    },
    [search.routePath],
  );
  // Stops waiting on a page switch that does not answer, and says so. Ends
  // the wait only; a late answer still opens the page.
  useEffect(() => {
    if (documentNavigationState.status !== "opening") return;
    const { key, routePath, startedAt } = documentNavigationState;
    const timer = window.setTimeout(
      () =>
        dispatchDocumentNavigation({
          type: "timed-out",
          key,
          routePath,
          startedAt,
        }),
      Math.max(
        0,
        startedAt + PREVIEW_DOCUMENT_NAVIGATION_TIMEOUT_MS - Date.now(),
      ),
    );
    return () => window.clearTimeout(timer);
  }, [documentNavigationState]);
  const documentNavigationNotice = documentNavigation
    ? previewDocumentNavigationNotice(
        documentNavigationState,
        previewKey,
        // The pages the frame follow takes the editor to.
        (framePath) =>
          previewFrameNavigationRoute(framePath, themeRouteRegistry.routes) !==
          null,
      )
    : null;

  useEffect(() => {
    if (!previewKey || previewFrameReady?.key !== previewKey) return;

    const measurementRevision = beginPreviewSizeMeasurement();
    const routeRequestId = syncPreviewRoute();
    if (routeRequestId !== null) {
      lastRouteRequestRef.current = routeRequestRecord(
        previewKey,
        routeRequestId,
      );
      noteDocumentRouteSent(previewKey);
      // A reloaded frame's content waits for the answer to this request
      // (`createInstanceContentReplay`); sending it is not the answer.
      instanceContentReplayRef.current?.routeSent(
        previewKey,
        previewReadyRoundRef.current,
        replayRoutePathRef.current,
        routeRequestId,
      );
    }
    // Let the preview commit the route state before asking for its structure
    // and size. This avoids reading the previous page's DOM in the same task.
    const frame = window.requestAnimationFrame(() => {
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-request-structure",
      });
      requestPreviewSize(measurementRevision);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    postEditorToPreviewMessage,
    previewFrameReady?.key,
    previewFrameReady?.sequence,
    previewKey,
    beginPreviewSizeMeasurement,
    noteDocumentRouteSent,
    requestPreviewSize,
    routeRequestRecord,
    syncPreviewRoute,
  ]);
  // The route on screen sent again, as above, to a frame that moved away by
  // itself; its answer and its report then come from this page.
  returnFrameToPageRef.current = () => {
    if (!previewKey || previewFrameReady?.key !== previewKey) return;
    const routeRequestId = syncPreviewRoute();
    if (routeRequestId === null) return;
    lastRouteRequestRef.current = routeRequestRecord(
      previewKey,
      routeRequestId,
    );
    noteDocumentRouteSent(previewKey);
    instanceContentReplayRef.current?.routeSent(
      previewKey,
      previewReadyRoundRef.current,
      replayRoutePathRef.current,
      routeRequestId,
    );
  };

  const syncPreviewSection = useCallback(() => {
    const currentSectionId = search.section ?? null;
    // A section change can be followed immediately by another tree click
    // before React has flushed the first URL update. Do not let the stale
    // effect for that first section send a wrapper-only restore and overwrite
    // the newer explicit target. The pending target is cleared only after the
    // preview confirms it, so this guard also covers a slow iframe.
    previewSelection.syncSection({
      sectionId: currentSectionId,
      enabled: isSelectionMode,
    });
  }, [isSelectionMode, previewSelection, search.section]);

  const handleSectionsSearchChange = useCallback(
    (next: Partial<StorefrontThemeEditorSearch>) => {
      if (next.section !== undefined) {
        const sectionId = next.section ?? null;
        if (!sectionId) {
          previewSelection.forget();
          setActiveSelection(null);
          setActiveComputedStyleRevision(0);
        } else {
          const target = {
            sectionId,
            isSection: true,
          } satisfies PreviewSelectionRestoreTarget;
          captureSourceForSelection(target, "layers-wrapper-section");
          const componentType =
            sectionId === (search.routePath ?? "/")
              ? "page"
              : (activeRouteSections.find(
                  (section) => section.slotId === sectionId,
                )?.sectionType ??
                activeTemplate?.document.sections.find(
                  (section) => section.id === sectionId,
                )?.type ??
                "custom");
          setActiveSelection(
            createEditorSelectionDescriptor(target, null, componentType),
          );
          setActiveComputedStyleRevision(0);
          // A tree row is an explicit selection request. Always enter select
          // mode and send it to the iframe; previously this branch updated the
          // URL and right panel only when select mode was off, leaving the
          // canvas with no matching highlight.
          setIsSelectionMode(true);
          previewSelection.askForSelection({ target, reveal: false });
        }
      }
      onSearchChange(next);
    },
    [
      activeRouteSections,
      activeTemplate,
      onSearchChange,
      previewSelection.askForSelection,
      previewSelection.forget,
      search.routePath,
    ],
  );

  // A page row changes the route before it can select the page root. Wait for
  // the structure response for that same route, then use the normal section
  // selection path so the iframe and both side panels share one identity.
  useEffect(() => {
    const pending = pendingRouteSelection;
    if (!pending) return;
    // A document-navigating preview (Astro) queued it only because the author
    // was in select mode, for the page then being opened (D94-2). A page the
    // editor is no longer on or going to never takes it.
    if (
      documentNavigationRef.current &&
      (search.routePath ?? "/") !== pending.routePath &&
      pendingRoutePathRef.current !== pending.routePath
    ) {
      setPendingRouteSelection(null);
      return;
    }
    if ((search.routePath ?? "/") !== pending.routePath) return;
    if (!previewKey || previewFrameReady?.key !== previewKey) return;
    if (
      previewStructure?.key !== previewKey ||
      previewStructure.routePath !== pending.routePath
    ) {
      return;
    }

    setPendingRouteSelection(null);
    // A late answer never turns select mode back on after the author turned
    // it off while the page was opening.
    if (documentNavigationRef.current && !isSelectionModeRef.current) return;
    handleSectionsSearchChange({ section: pending.sectionId });
  }, [
    handleSectionsSearchChange,
    pendingRouteSelection,
    previewFrameReady?.key,
    previewKey,
    previewStructure,
    search.routePath,
  ]);

  const handleEditableNodeSelect = useCallback(
    (
      target: PreviewSelectionRestoreTarget,
      /** Which tree row asked: a section row's single root, or a field row. */
      row: EditableNodeSelectRow,
    ) => {
      reportAuthenticatedUserActivity();
      const previewNodes =
        previewStructure?.key === previewKey ? previewStructure.nodes : [];
      const selectedNode =
        previewNodes.find((node) =>
          previewSelectionTargetMatches(node.target, target),
        ) ?? null;
      const componentType =
        activeRouteSections.find(
          (section) => section.slotId === target.sectionId,
        )?.sectionType ??
        activeTemplate?.document.sections.find(
          (section) => section.id === target.sectionId,
        )?.type ??
        "custom";
      const nextSelection = createEditorSelectionDescriptor(
        target,
        selectedNode,
        componentType,
        collectEditableNodeDescendantFields(selectedNode, previewNodes),
      );
      captureSourceForSelection(
        target,
        row === "section-root" ? "layers-single-root" : "layers-field-row",
      );
      setActiveSelection(nextSelection);
      setActiveComputedStyleRevision(0);
      if (target.sectionId !== search.section) {
        onSearchChange({ section: target.sectionId });
      }
      setIsSelectionMode(true);
      // Only a selection made here brings the canvas to it. Clicking something
      // on the canvas means the author is already looking at it.
      previewSelection.askForSelection({ target, reveal: true });
    },
    [
      activeRouteSections,
      activeTemplate,
      onSearchChange,
      previewKey,
      previewStructure,
      search.section,
    ],
  );

  const handleDetachSection = useCallback(
    async (sectionId: string): Promise<EditorEditableNodeDeleteResult> => {
      reportAuthenticatedUserActivity();

      if (isPageStandInId(sectionId)) {
        return {
          success: false,
          message: "The page itself is not a section of this page.",
        };
      }
      if (!activeThemeRoute) {
        return {
          success: false,
          message: "The active template has no source-authored route.",
        };
      }
      const binding = sectionModel.bindings.get(sectionId);
      if (binding?.owner !== "page") {
        return {
          success: false,
          message:
            "This section is owned by the shared layout and cannot be detached from this page.",
        };
      }

      const section = activeRouteStructure.sections.find(
        (candidate) => candidate.slotId === sectionId,
      );
      if (!section) {
        return {
          success: false,
          message:
            "The section is no longer present in the current route. Refresh the preview and try again.",
        };
      }
      const componentPath = section.componentSourcePath;
      if (componentPath.startsWith("src/routes/")) {
        return {
          success: false,
          message:
            "Route modules cannot be detached from Design mode. Edit the route in Code mode instead.",
        };
      }

      const componentFile = effectiveThemeFiles.find(
        (file) => file.path === componentPath,
      );
      const routeFile = effectiveThemeFiles.find(
        (file) => file.path === activeThemeRoute.sourcePath,
      );
      if (!componentFile || !routeFile) {
        return {
          success: false,
          message:
            "The component or route source is unavailable. Refresh the Theme files and try again.",
        };
      }

      // The same folder Add section would have written, so a detached section
      // and an added one are indistinguishable afterwards.
      const copyPlan = planPageSectionCopy({
        entryPath: componentPath,
        routeSourcePath: activeThemeRoute.sourcePath,
        slotId: sectionId,
        files: effectiveThemeFiles,
      });
      if (!copyPlan.ok) {
        return { success: false, message: copyPlan.message };
      }

      const routeSource = routeFile.content;
      const replacement = replaceThemeRouteSectionComponent({
        source: routeSource,
        files: [
          ...effectiveThemeFiles,
          ...copyPlan.files.map((file) => ({
            path: file.path,
            content: file.content,
          })),
        ],
        routeSourcePath: activeThemeRoute.sourcePath,
        slotId: sectionId,
        componentSourcePath: componentPath,
        nextComponentSourcePath: copyPlan.entryPath,
      });
      if (!replacement.changed) {
        return {
          success: false,
          message:
            replacement.diagnostic ??
            "The route cannot be detached safely from Design mode.",
        };
      }

      const workspaceFiles = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const routeWorkspaceFile = workspaceFiles[routeFile.path];
      const routePrecondition = routeWorkspaceFile
        ? themeFileWritePrecondition(routeWorkspaceFile)
        : {
            expectMissing: false as const,
            expectedFileId: routeFile.id,
            expectedVersion: routeFile.version,
          };
      const result = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          saveStorefrontThemeFilesBatch({
            data: {
              storefrontId: workspaceScope.storefrontId,
              themeId: workspaceScope.themeId,
              files: [
                ...copyPlan.files.map((file) => ({
                  path: file.path,
                  content: file.content,
                  mimeType: file.mimeType,
                  expectMissing: true as const,
                })),
                {
                  path: routeFile.path,
                  content: replacement.code,
                  mimeType: routeFile.mimeType,
                  ...routePrecondition,
                },
              ],
              deletions: [],
              expectedSourceGeneration: useThemeWorkspaceStore
                .getState()
                .getAcceptedSourceGeneration(workspaceScope),
              createRevision: true,
              revisionMessage: `Create page-specific copy of ${componentPath}`,
              operation: "design-structure",
            },
          }),
      );
      if (!result.success) {
        return { success: false, message: result.message };
      }

      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(result.data.sourceGeneration, workspaceScope);
      for (const saved of result.data.files ?? []) {
        // The batch was planned from the current editor snapshot, but this
        // handler has not queued those two files through the normal save path.
        // Seed the local snapshot before markSaved so the workspace does not
        // retain the pre-detach route as a phantom dirty edit.
        updateWorkspaceLocal(saved.path, saved.content, workspaceScope);
        markWorkspaceSaved(saved, workspaceScope, result.data.sourceGeneration);
        // Written outside the history: entries for it now hold text this
        // batch moved past (decision B).
        history.discardScope(themeFileHistoryScope(saved.path));
      }

      const previewFiles = effectiveThemeFiles.map((file) => ({
        path: file.path,
        content: file.path === routeFile.path ? replacement.code : file.content,
      }));
      for (const file of copyPlan.files) {
        previewFiles.push({ path: file.path, content: file.content });
      }
      postPreviewThemeFiles(previewFiles, {
        renderDocument: true,
        preserveCanvasPosition: true,
      });
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(
          workspaceScope.storefrontId,
          workspaceScope.themeId,
        ).queryKey,
      });
      toast.success(`Created page-specific copy ${copyPlan.entryPath}.`);
      return { success: true };
    },
    [
      activeRouteStructure.sections,
      activeThemeRoute,
      effectiveThemeFiles,
      markWorkspaceSaved,
      postPreviewThemeFiles,
      queryClient,
      sectionModel.bindings,
      updateWorkspaceLocal,
      workspaceScope,
    ],
  );

  const handleDeleteEditableNode = useCallback(
    async (
      node: PreviewEditableNode,
    ): Promise<EditorEditableNodeDeleteResult> => {
      reportAuthenticatedUserActivity();

      if (node.target.isSection) {
        return {
          success: false,
          message: "Sections are managed from the page structure tree.",
        };
      }

      // A repeated runtime item is rendered from one shared JSX node. Deleting
      // it from the source would silently remove every item, so keep this
      // destructive action bounded to the shared, non-repeated component tree.
      if (
        node.target.fieldPath?.split(".").some((part) => /^\d+$/.test(part))
      ) {
        return {
          success: false,
          message:
            "Repeated items cannot be deleted from one preview row. Use Code mode to remove the shared component safely.",
        };
      }

      const sourceLocation = parseThemeSourceLocation(
        node.target.sourceLocation,
      );
      const filePath = sourceLocation?.filePath ?? null;
      if (
        sharedLayoutPaths.has(node.target.sectionId) ||
        (filePath !== null && sharedLayoutPaths.has(filePath))
      ) {
        return {
          success: false,
          message:
            "This element belongs to a shared component used by multiple pages. Edit the component in Code mode, or create a page-specific component before changing its structure.",
        };
      }
      const targetKey =
        node.target.nodeId ?? sourceLocationKey(node.target.sourceLocation);
      if (!filePath || !targetKey) {
        return {
          success: false,
          message:
            "This element has no stable source mapping. Open Code mode to remove it safely.",
        };
      }

      const sourceFile = effectiveThemeFiles.find(
        (file) => file.path === filePath,
      );
      const workspaceFile = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId)[
        filePath
      ];
      const currentSource = workspaceFile?.localContent ?? sourceFile?.content;
      if (!sourceFile || currentSource === undefined) {
        return {
          success: false,
          message: `The source file ${filePath} is unavailable.`,
        };
      }
      if (hasUnsavedThemeFileChanges(workspaceFile)) {
        return { success: false, message: DESIGN_ELEMENT_UNSAVED_MESSAGE };
      }

      const designElement = {
        kind: "remove-element",
        targetKey,
      } as const;
      const result = applyDesignElementOperation(
        effectiveThemeFiles,
        filePath,
        currentSource,
        designElement,
      );
      if (result.status !== "ok") {
        const message =
          result.status === "unchanged"
            ? "This element no longer maps to one unique source node. Refresh the preview and try again."
            : result.error !== "DESIGN_ELEMENT_NOT_APPLICABLE"
              ? result.message
              : result.reason === "parse-error"
                ? `Cannot delete from ${filePath}: fix its TSX syntax in Code mode first.`
                : result.reason === "not-direct-child"
                  ? "This element is inside a dynamic expression and cannot be removed safely from the tree."
                  : "This element no longer maps to one unique source node. Refresh the preview and try again.";
        return { success: false, message };
      }

      try {
        const saved = await handleUnifiedSaveFile(filePath, result.code, {
          preserveCanvasPosition: true,
          operation: "design-element",
          designElement,
        });
        if (saved === null) {
          return {
            success: false,
            message: `Could not delete from ${filePath} because the source changed remotely.`,
          };
        }
      } catch (error) {
        // Refused: taken back by `handleUnifiedSaveFile` if still the latest.
        if (error instanceof DesignElementRefusedError) {
          return { success: false, message: error.message };
        }
        return {
          success: false,
          message:
            error instanceof Error
              ? error.message
              : `Failed to delete from ${filePath}.`,
        };
      }

      previewSelection.forget();
      setActiveSelection(null);
      setActiveComputedStyleRevision(0);
      return { success: true };
    },
    [
      effectiveThemeFiles,
      handleUnifiedSaveFile,
      sharedLayoutPaths,
      workspaceScope,
    ],
  );

  const handleDeleteSection = useCallback(
    async (sectionId: string): Promise<EditorEditableNodeDeleteResult> => {
      reportAuthenticatedUserActivity();

      if (!activeThemeRoute) {
        return {
          success: false,
          message: "The active template has no source-authored route.",
        };
      }
      if (activeTemplate) await flushTemplatePendingProps();
      if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);

      const routeFile = effectiveThemeFiles.find(
        (file) => file.path === activeThemeRoute.sourcePath,
      );
      if (!routeFile) {
        return {
          success: false,
          message: "The active route source is unavailable.",
        };
      }

      const result = removeThemeRouteSection(
        routeFile.content,
        effectiveThemeFiles,
        activeThemeRoute.sourcePath,
        sectionId,
      );
      if (result.diagnostic) {
        return { success: false, message: result.diagnostic };
      }
      if (!result.changed) {
        return {
          success: false,
          message: `Section "${sectionId}" could not be removed from the route source.`,
        };
      }

      // A page-owned copy goes with its section, in the same revision as the
      // route edit, so undoing the removal brings both back together.
      const removedSection = activeRouteStructure.sections.find(
        (section) => section.slotId === sectionId,
      );
      const removal = removedSection
        ? planPageSectionRemoval({
            componentSourcePath: removedSection.componentSourcePath,
            routeSourcePath: activeThemeRoute.sourcePath,
            routePath: activeThemeRoute.path,
            slotId: sectionId,
            files: effectiveThemeFiles.map((file) =>
              file.path === routeFile.path
                ? { path: file.path, content: result.code }
                : file,
            ),
          })
        : { paths: [] as readonly string[] };
      const workspaceFiles = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const deletions: Array<{
        path: string;
        expectedFileId: string;
        expectedVersion: number;
      }> = [];
      for (const path of removal.paths) {
        const workspaceFile = workspaceFiles[path];
        // Unsaved edits are in no revision yet, so deleting the file would lose
        // them for good rather than for one undo.
        if (workspaceFile?.dirty) {
          return {
            success: false,
            message: `${path} has unsaved changes. Save or discard them before removing this section.`,
          };
        }
        const serverFile = effectiveThemeFiles.find(
          (file) => file.path === path,
        );
        const expectedFileId = workspaceFile?.serverFileId ?? serverFile?.id;
        const expectedVersion =
          workspaceFile?.serverVersion ?? serverFile?.version;
        if (!expectedFileId || expectedVersion === undefined) {
          return {
            success: false,
            message: `${path} is not saved yet, so this section cannot be removed with it. Save the Theme and try again.`,
          };
        }
        deletions.push({ path, expectedFileId, expectedVersion });
      }

      try {
        if (deletions.length === 0) {
          const saved = await handleUnifiedSaveFile(
            activeThemeRoute.sourcePath,
            result.code,
            { preserveCanvasPosition: true, structureEdit: true },
          );
          if (saved === null) {
            return {
              success: false,
              message:
                "Could not delete the section because the source changed remotely.",
            };
          }
        } else {
          const routeWorkspaceFile = workspaceFiles[routeFile.path];
          const routePrecondition = routeWorkspaceFile
            ? themeFileWritePrecondition(routeWorkspaceFile)
            : {
                expectMissing: false as const,
                expectedFileId: routeFile.id,
                expectedVersion: routeFile.version,
              };
          const saved = await sendEditorWrite(
            { storefrontId: context.storefront.id, themeId: context.theme.id },
            "theme",
            () =>
              saveStorefrontThemeFilesBatch({
                data: {
                  storefrontId: workspaceScope.storefrontId,
                  themeId: workspaceScope.themeId,
                  files: [
                    {
                      path: routeFile.path,
                      content: result.code,
                      mimeType: routeFile.mimeType,
                      ...routePrecondition,
                    },
                  ],
                  deletions,
                  expectedSourceGeneration: useThemeWorkspaceStore
                    .getState()
                    .getAcceptedSourceGeneration(workspaceScope),
                  createRevision: true,
                  revisionMessage: `Remove section ${sectionId}`,
                  operation: "design-structure",
                },
              }),
          );
          if (!saved.success) {
            return { success: false, message: saved.message };
          }
          useThemeWorkspaceStore
            .getState()
            .acceptRemoteGeneration(
              saved.data.sourceGeneration,
              workspaceScope,
            );
          for (const savedFile of saved.data.files ?? []) {
            updateWorkspaceLocal(
              savedFile.path,
              savedFile.content,
              workspaceScope,
            );
            markWorkspaceSaved(
              savedFile,
              workspaceScope,
              saved.data.sourceGeneration,
            );
          }
          for (const deletion of deletions) {
            discardWorkspaceLocal(deletion.path, workspaceScope);
          }
          // Written outside the history: entries for these files now hold
          // text this batch moved past (decision B).
          for (const path of [
            ...(saved.data.files ?? []).map((savedFile) => savedFile.path),
            ...deletions.map((deletion) => deletion.path),
          ]) {
            history.discardScope(themeFileHistoryScope(path));
          }
          await queryClient.invalidateQueries({
            queryKey: storefrontThemeFileQueries.tree(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            ).queryKey,
          });
        }
        if (removal.keptReason) toast.info(removal.keptReason);
        // A route object captures its component when the preview route tree is
        // assembled. Updating the route module alone is therefore not enough
        // to guarantee that TanStack Router adopts a structural edit. Replan
        // the real React preview from the saved source so the section that
        // disappeared from the file also disappears from the canvas.
        dispatchPreviewLifecycle({ type: "manual-recovery" });
      } catch (error) {
        return {
          success: false,
          message:
            error instanceof Error
              ? error.message
              : "Failed to delete the section from the route source.",
        };
      }

      if (search.section === sectionId) {
        const nextSectionId = activeRouteSections.find(
          (section) => section.slotId !== sectionId,
        )?.slotId;
        onSearchChange({ section: nextSectionId ?? "" });
      }
      previewSelection.forget();
      setActiveSelection(null);
      setActiveComputedStyleRevision(0);
      return { success: true };
    },
    [
      activeRouteSections,
      activeRouteStructure.sections,
      activeTemplate,
      activeThemeRoute,
      discardWorkspaceLocal,
      effectiveThemeFiles,
      flushTemplatePendingProps,
      layoutTemplate,
      handleUnifiedSaveFile,
      markWorkspaceSaved,
      onSearchChange,
      queryClient,
      search.section,
      updateWorkspaceLocal,
      workspaceScope,
    ],
  );

  const syncPreviewSectionOrder = useCallback((sectionIds: string[]) => {
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-set-section-order",
      sectionIds,
    });
    schedulePreviewRemeasureRef.current();
  }, []);

  // Library media in a live edit is posted with signed addresses, since the
  // preview page cannot read the session-gated CMS URL the content stores.
  const [previewMediaCache] = useState(() =>
    createPreviewMediaCache({
      sign: async (assetIds) => {
        const result = await signThemePreviewMedia({ data: { assetIds } });
        return result.success ? result.data : null;
      },
    }),
  );
  const sectionPresentationBindingRef = useRef<string | null>(null);
  const sectionModelRef = useRef(sectionModel);
  sectionModelRef.current = sectionModel;
  const presentationContextRef = useRef({
    workspaceKey: `${context.storefront.id}:${context.theme.id}`,
    templates: context.templates,
    activeTemplate,
    layoutTemplate,
    routePath: search.routePath ?? "/",
  });
  const acceptedPresentationGeneration = useCallback(
    (
      snapshot: { draftGeneration: number } | undefined,
      ownerTemplate: { draftGeneration?: number } | undefined,
    ) => {
      const snapshotGeneration = snapshot?.draftGeneration;
      const contextGeneration = ownerTemplate?.draftGeneration;
      const validContextGeneration =
        typeof contextGeneration === "number" &&
        Number.isSafeInteger(contextGeneration) &&
        contextGeneration > 0;
      // The editor context can receive another tab's newer Document before a
      // later write/read-back refreshes our retained snapshot. Presentation
      // attestations must name the copy currently shown by the Inspector.
      if (
        validContextGeneration &&
        (snapshotGeneration === undefined ||
          contextGeneration >= snapshotGeneration)
      ) {
        return contextGeneration;
      }
      return snapshotGeneration ?? contextGeneration;
    },
    [],
  );
  presentationContextRef.current = {
    workspaceKey: `${context.storefront.id}:${context.theme.id}`,
    templates: context.templates,
    activeTemplate,
    layoutTemplate,
    routePath: search.routePath ?? "/",
  };
  const expectedSectionPresentations =
    useCallback((): ExpectedSectionPresentation[] => {
      const current = presentationContextRef.current;
      // Lead decision (container run inspector-write-run-01 on 226d1de,
      // option b with Codex, handoff/2026-11-27/astro-pr3-ready-gate-codex.txt):
      // an Astro basis frame shows no overlay, so a bound section is never
      // presented as one there, and a page that expected it never became
      // ready. On such a frame the page is the sections this round issued
      // a basis token for, each expected at its own token's overlay
      // revision (0) and at the copy the editor holds of its document now:
      // a section whose latest basis is unanswered, or whose document the
      // editor holds newer than the page shows (another section's answered
      // write), keeps the page from being ready. Every Start frame, and an
      // Astro frame without the basis path, is expected exactly as before.
      const frame = previewFrameRecordRef.current;
      if (
        frame &&
        isAstroBasisFrame(frame.capabilities, previewContentRefreshRef.current)
      ) {
        const expected: ExpectedSectionPresentation[] = [];
        for (const token of latestSectionPresentationRef.current.values()) {
          if (
            !token.basis ||
            token.workspaceKey !== current.workspaceKey ||
            token.routePath !== current.routePath
          ) {
            continue;
          }
          // Re-review N2: only a token still awaiting the frame's answer, or
          // the one acknowledged, is part of the page. One answered
          // not-applied, or whose `applied` was held (`basis-unconfirmed`),
          // is answered: it is no proof for its own section (its proof
          // needs the latest token acknowledged), and it does not hold the
          // others. A click on that section issues a new token as before.
          const awaited = pendingSectionPresentationRef.current.has(
            token.operationId,
          );
          const acknowledged = acknowledgedSectionPresentationRef.current.get(
            sectionPresentationKey(token.templateId, token.sectionId),
          );
          if (
            !awaited &&
            !(acknowledged && sameSectionPresentationToken(acknowledged, token))
          ) {
            continue;
          }
          const documentId =
            routeTemplateIdsRef.current.get(token.templateId) ??
            token.templateId;
          const template =
            current.templates.find((candidate) => candidate.id === documentId) ??
            (current.activeTemplate?.id === documentId
              ? current.activeTemplate
              : undefined);
          const draftGeneration = acceptedPresentationGeneration(
            contentSnapshotsRef.current.get(documentId),
            template,
          );
          expected.push({
            workspaceKey: current.workspaceKey,
            templateId: token.templateId,
            routePath: current.routePath,
            sectionId: token.sectionId,
            documentBasis:
              typeof draftGeneration === "number" &&
              Number.isSafeInteger(draftGeneration) &&
              draftGeneration > 0
                ? { kind: "existing", draftGeneration }
                : // A route with no Document of its own, as its basis was
                  // issued (`newRouteDocument`): until this editor's write to
                  // it is answered.
                  routePathFromTemplatePlaceholder(token.templateId) !== null
                  ? { kind: "new-document", createEpoch: token.templateId }
                  : null,
            overlayRevision: token.overlayRevision,
          });
        }
        return expected;
      }
      return [...sectionModelRef.current.bindings].map(
        ([sectionId, binding]) => {
          const templateId = binding.templateId;
          const template =
            current.templates.find(
              (candidate) => candidate.id === templateId,
            ) ??
            (current.activeTemplate?.id === templateId
              ? current.activeTemplate
              : current.layoutTemplate?.id === templateId
                ? current.layoutTemplate
                : undefined);
          const snapshotKey =
            routeTemplateIdsRef.current.get(templateId) ?? templateId;
          const draftGeneration = acceptedPresentationGeneration(
            contentSnapshotsRef.current.get(snapshotKey),
            template,
          );
          const createdTemplateId =
            routeTemplateIdsRef.current.get(templateId) ?? templateId;
          const documentBasis =
            typeof draftGeneration === "number" &&
            Number.isSafeInteger(draftGeneration) &&
            draftGeneration > 0
              ? ({ kind: "existing", draftGeneration } as const)
              : routePathFromTemplatePlaceholder(createdTemplateId) !== null ||
                  routeDocumentsCreatedHereRef.current.has(createdTemplateId)
                ? ({
                    kind: "new-document",
                    createEpoch: createdTemplateId,
                  } as const)
                : null;
          return {
            workspaceKey: current.workspaceKey,
            templateId,
            routePath: current.routePath,
            sectionId,
            documentBasis,
            overlayRevision:
              previewPropsRevisionRef.current.get(sectionId) ?? 0,
          };
        },
      );
    }, [acceptedPresentationGeneration]);
  const isSectionPresentationPageReady = useCallback(() => {
    const frame = previewFrameRecordRef.current;
    if (
      !frame ||
      frame.previewKey !== previewKeyRef.current ||
      frame.readyRound !== previewReadyRoundRef.current ||
      frame.documentId === null ||
      !frame.capabilities.has("section-presentation-ack-v1")
    ) {
      return false;
    }
    return isSectionPresentationPageReadyInModel({
      page: expectedSectionPresentations(),
      latest: latestSectionPresentationRef.current,
      acknowledged: acknowledgedSectionPresentationRef.current,
    });
  }, [expectedSectionPresentations]);
  sectionPresentationPageReadyNowRef.current = isSectionPresentationPageReady;
  unconfirmedSectionPresentationsRef.current = () =>
    expectedSectionPresentations()
      .filter((expected) => {
        const key = sectionPresentationKey(
          expected.templateId,
          expected.sectionId,
        );
        const latest = latestSectionPresentationRef.current.get(key);
        const acknowledged = acknowledgedSectionPresentationRef.current.get(key);
        return !(
          latest &&
          acknowledged &&
          sameSectionPresentationToken(latest, acknowledged)
        );
      })
      .map((expected) => expected.sectionId);
  /** Unconfirmed sections that were sent a token this round: what is waited on. */
  const waitedSectionPresentations = () =>
    expectedSectionPresentations().flatMap((expected) => {
      const key = sectionPresentationKey(
        expected.templateId,
        expected.sectionId,
      );
      const latest = latestSectionPresentationRef.current.get(key);
      if (!latest) return [];
      const acknowledged = acknowledgedSectionPresentationRef.current.get(key);
      return acknowledged && sameSectionPresentationToken(latest, acknowledged)
        ? []
        : [{ sectionId: expected.sectionId, operationId: latest.operationId }];
    });
  const presentationAckWatchFrame = () => {
    const frame = previewFrameRecordRef.current;
    return frame &&
      frame.previewKey === previewKeyRef.current &&
      frame.readyRound === previewReadyRoundRef.current &&
      frame.documentId !== null &&
      frame.capabilities.has("section-presentation-ack-v1")
      ? { ...frame, documentId: frame.documentId }
      : null;
  };
  const presentationAckWatchIsCurrent = (
    watch: NonNullable<typeof presentationAckWatchRef.current>,
  ) => {
    const frame = presentationAckWatchFrame();
    return (
      presentationAckWatchRef.current === watch &&
      frame !== null &&
      frame.previewKey === watch.previewKey &&
      frame.readyRound === watch.readyRound &&
      frame.documentId === watch.documentId
    );
  };
  const checkPresentationAckWatch = (
    watch: NonNullable<typeof presentationAckWatchRef.current>,
  ) => {
    if (presentationAckWatchRef.current !== watch) return;
    watch.timer = null;
    // Only the frame, document and round it was armed for: a new round has
    // its own wait, and nothing is sent to it for this one.
    if (!presentationAckWatchIsCurrent(watch)) {
      presentationAckWatchRef.current = null;
      return;
    }
    if (isSectionPresentationPageReady()) return;
    const waiting = waitedSectionPresentations();
    if (waiting.length === 0) return;
    // Another page on screen has its own notice; an open edit holds posts.
    // The wait is kept, unspent, for when they are over.
    if (
      !frameShowsEditorPageRef.current() ||
      inlineEditOpenRef.current ||
      inspectorComposingRef.current
    ) {
      schedulePresentationAckWatchRef.current();
      return;
    }
    const sections = waiting.map((entry) => entry.sectionId).join(",");
    const ops = waiting.map((entry) => entry.operationId).join(",");
    if (!watch.resent) {
      watch.resent = true;
      presentationTraceRef.current.anomaly(
        presentationTraceScope(),
        `ack wait expired after=${PREVIEW_PRESENTATION_ACK_RESEND_AFTER_MS}ms; re-sending once sections=${sections} ops=${ops}`,
      );
      resendUnconfirmedPresentationRef.current(
        new Set(waiting.map((entry) => entry.sectionId)),
        () => presentationAckWatchIsCurrent(watch),
      );
      // Waits again from now, whether or not the re-send could post.
      schedulePresentationAckWatchRef.current();
      return;
    }
    watch.stalled = true;
    presentationTraceRef.current.anomaly(
      presentationTraceScope(),
      `ack wait expired after re-send after=${PREVIEW_PRESENTATION_ACK_RESEND_AFTER_MS}ms; cannot confirm sections=${sections} ops=${ops}`,
    );
    setPresentationAckStalled({
      previewKey: watch.previewKey,
      readyRound: watch.readyRound,
      documentId: watch.documentId,
    });
  };
  schedulePresentationAckWatchRef.current = () => {
    const frame = presentationAckWatchFrame();
    if (!frame) return;
    let watch = presentationAckWatchRef.current;
    if (
      !watch ||
      watch.previewKey !== frame.previewKey ||
      watch.readyRound !== frame.readyRound ||
      watch.documentId !== frame.documentId
    ) {
      clearPresentationAckWatch();
      watch = {
        previewKey: frame.previewKey,
        readyRound: frame.readyRound,
        documentId: frame.documentId,
        resent: false,
        stalled: false,
        recoveredSaid: false,
        timer: null,
      };
      presentationAckWatchRef.current = watch;
    }
    if (watch.stalled) return;
    if (watch.timer !== null) clearTimeout(watch.timer);
    const armed = watch;
    watch.timer = setTimeout(
      () => checkPresentationAckWatch(armed),
      PREVIEW_PRESENTATION_ACK_RESEND_AFTER_MS,
    );
  };
  settlePresentationAckWatchRef.current = () => {
    const watch = presentationAckWatchRef.current;
    if (!watch || !presentationAckWatchIsCurrent(watch)) return;
    if (watch.timer !== null) clearTimeout(watch.timer);
    watch.timer = null;
    if (watch.stalled) {
      // The round confirmed itself after all: what it shows is proven.
      watch.stalled = false;
      setPresentationAckStalled(null);
    }
    if (watch.resent && !watch.recoveredSaid) {
      watch.recoveredSaid = true;
      presentationTraceRef.current.anomaly(
        presentationTraceScope(),
        "page confirmed after re-send",
      );
    }
  };
  useEffect(() => () => clearPresentationAckWatch(), []);
  const isSectionPresentationPageEstablished = useCallback(() => {
    if (presentationUnconfirmableRef.current) return false;
    const frame = previewFrameRecordRef.current;
    if (
      !frame ||
      frame.previewKey !== previewKeyRef.current ||
      frame.readyRound !== previewReadyRoundRef.current ||
      frame.documentId === null ||
      !frame.capabilities.has("section-presentation-ack-v1")
    ) {
      return false;
    }
    const page = expectedSectionPresentations();
    return page.every((expected) => {
      if (expected.documentBasis === null) return false;
      const applied = appliedSectionPresentationRef.current.get(
        sectionPresentationKey(expected.routePath, expected.sectionId),
      );
      if (!applied) return false;
      const appliedOwner =
        routeTemplateIdsRef.current.get(applied.templateId) ??
        applied.templateId;
      const expectedOwner =
        routeTemplateIdsRef.current.get(expected.templateId) ??
        expected.templateId;
      return (
        applied.workspaceKey === expected.workspaceKey &&
        applied.routePath === expected.routePath &&
        applied.sectionId === expected.sectionId &&
        appliedOwner === expectedOwner
      );
    });
  }, [expectedSectionPresentations]);
  // Keep the event-side guard current during the render that changes the
  // expected page, before a passive effect can update the visible state.
  sectionPresentationReadyRef.current = isSectionPresentationPageReady();
  const refreshSectionPresentationReady = useCallback(() => {
    const ready = isSectionPresentationPageReady();
    sectionPresentationReadyRef.current = ready;
    setSectionPresentationReady((current) =>
      current === ready ? current : ready,
    );
    return ready;
  }, [isSectionPresentationPageReady]);
  const hasCurrentSectionPresentation = useCallback(() => {
    const ready = isSectionPresentationPageReady();
    if (ready !== sectionPresentationReadyRef.current) {
      sectionPresentationReadyRef.current = ready;
      setSectionPresentationReady(ready);
    }
    return ready;
  }, [isSectionPresentationPageReady]);
  useEffect(() => {
    refreshSectionPresentationReady();
  }, [
    activeTemplate,
    context.templates,
    layoutTemplate,
    previewKey,
    search.routePath,
    sectionModel,
    refreshSectionPresentationReady,
  ]);
  useEffect(() => {
    const frame = previewFrameRecordRef.current;
    if (
      !frame ||
      frame.previewKey !== previewKeyRef.current ||
      frame.readyRound !== previewReadyRoundRef.current ||
      frame.documentId === null ||
      !frame.capabilities.has("section-presentation-ack-v1")
    ) {
      return;
    }
    const frameRoute = frameRouteRef.current;
    if (
      frameRoute !== null &&
      frameRoute.key === frame.previewKey &&
      frameRoute.round === frame.readyRound &&
      frameRoute.routePath !== null &&
      !previewStructureMatchesRoute(
        frameRoute.routePath,
        currentSearchRoutePathRef.current,
      )
    ) {
      return;
    }
    const page = expectedSectionPresentations();
    if (
      isSectionPresentationPagePresented({
        page,
        latest: latestSectionPresentationRef.current,
      })
    ) {
      return;
    }
    // A newer editor read can advance the Document without a write callback
    // (for example, another tab saved while this page stayed open). Re-send
    // every bound section at that copy; inputs remain held until all of these
    // post-commit acknowledgements arrive.
    for (const sectionId of sectionModelRef.current.bindings.keys()) {
      previewVisibilityRef.current.reconcile(sectionId);
    }
  }, [
    activeTemplate,
    context.templates,
    expectedSectionPresentations,
    layoutTemplate,
    previewKey,
    search.routePath,
    sectionModel,
  ]);
  /**
   * Per section, the post still waiting on media signing: its revision, and
   * the validity of the work that made it — a replay's frame, ready round and
   * route (`stillCurrent`); none for an ordinary edit. An edit that posts no
   * section content of its own replaces that post
   * (`supersedeAwaitingSignedPost`); nothing else reads it.
   */
  const awaitingSignedPostRef = useRef(
    new Map<
      string,
      Readonly<{ revision: number; stillCurrent?: () => boolean }>
    >(),
  );
  const postPreviewSectionProps = useCallback(
    (
      sectionId: string,
      resolvedProps: PreviewSectionProps | undefined,
      enabled: boolean | undefined,
      resetKeys?: string[],
      /**
       * A signed repost's own check (its section revision, its replay's
       * frame): asked again when a post held for an inline edit is sent.
       */
      stillCurrent?: () => boolean,
    ) => {
      // While an inline edit is open the post is held as composed (C5), and
      // comes back through here when the edit ends: everything below is
      // decided then, the hidden check included.
      if (
        holdCanvasPost({
          kind: "section",
          sectionId,
          ...(resolvedProps ? { props: resolvedProps } : {}),
          ...(enabled === undefined ? {} : { enabled }),
          ...(resetKeys?.length ? { resetKeys: [...resetKeys] } : {}),
          ...(stillCurrent ? { stillCurrent } : {}),
          scope: canvasScopeRef.current,
        })
      ) {
        if (
          previewFrameRecordRef.current?.capabilities.has(
            "section-presentation-ack-v1",
          )
        ) {
          presentationTraceRef.current.record({
            type: "not-sent",
            scope: presentationTraceScope(),
            sectionId,
            reason: "held-for-inline-edit",
          });
        }
        return;
      }
      if (frameOnAnotherRouteRef.current()) {
        if (
          previewFrameRecordRef.current?.capabilities.has(
            "section-presentation-ack-v1",
          )
        ) {
          presentationTraceRef.current.record({
            type: "not-sent",
            scope: presentationTraceScope(),
            sectionId,
            reason: "frame-on-another-route",
          });
        }
        return;
      }
      // Decided as it is posted, from what the editor holds now: a section
      // held as hidden is told it is hidden and nothing else, whatever this
      // post was composed from. Only the message is changed; what is saved,
      // pending or accepted is not touched.
      const hidden = previewSectionIsHidden(sectionId);
      let presentationToken: SectionPresentationToken | undefined;
      const frame = previewFrameRecordRef.current;
      const templateId = templateIdForSection(sectionId);
      const snapshotKey = templateId
        ? (routeTemplateIdsRef.current.get(templateId) ?? templateId)
        : null;
      const snapshot = snapshotKey
        ? contentSnapshotsRef.current.get(snapshotKey)
        : undefined;
      const ownerTemplate = templateId
        ? (context.templates.find((template) => template.id === templateId) ??
          (activeTemplate?.id === templateId
            ? activeTemplate
            : layoutTemplate?.id === templateId
              ? layoutTemplate
              : undefined))
        : undefined;
      const draftGeneration = acceptedPresentationGeneration(
        snapshot,
        ownerTemplate,
      );
      const createdTemplateId = templateId
        ? (routeTemplateIdsRef.current.get(templateId) ?? templateId)
        : null;
      const documentBasis =
        typeof draftGeneration === "number" &&
        Number.isSafeInteger(draftGeneration) &&
        draftGeneration > 0
          ? ({ kind: "existing", draftGeneration } as const)
          : createdTemplateId &&
              (routePathFromTemplatePlaceholder(createdTemplateId) !== null ||
                routeDocumentsCreatedHereRef.current.has(createdTemplateId))
            ? ({
                kind: "new-document",
                createEpoch: createdTemplateId,
              } as const)
            : null;
      // Option B: an Astro frame never shows an overlay, so an input posts
      // no overlay token there and does not un-ready the page; its basis is
      // acknowledged separately (`issueAstroBasisPresentationRef`). Never
      // true for a Start frame, which names no `astro-basis-ack-v1`.
      const astroBasisFrame =
        frame !== null &&
        isAstroBasisFrame(frame.capabilities, previewContentRefreshRef.current);
      if (
        !astroBasisFrame &&
        frame &&
        frame.previewKey === previewKeyRef.current &&
        frame.readyRound === previewReadyRoundRef.current &&
        frame.documentId !== null &&
        frame.capabilities.has("section-presentation-ack-v1") &&
        templateId &&
        documentBasis
      ) {
        const presentationRevision = presentationRevisionRef.current + 1;
        presentationRevisionRef.current = presentationRevision;
        presentationToken = {
          workspaceKey: `${context.storefront.id}:${context.theme.id}`,
          templateId,
          routePath: search.routePath ?? "/",
          sectionId,
          documentBasis,
          overlayRevision: previewPropsRevisionRef.current.get(sectionId) ?? 0,
          presentationRevision,
          operationId: `section-presentation-${presentationRevision}`,
        };
        const sectionKey = sectionPresentationKey(templateId, sectionId);
        for (const [
          operationId,
          pending,
        ] of pendingSectionPresentationRef.current) {
          if (pending.sectionKey === sectionKey) {
            pendingSectionPresentationRef.current.delete(operationId);
          }
        }
        latestSectionPresentationRef.current.set(sectionKey, presentationToken);
        acknowledgedSectionPresentationRef.current.delete(sectionKey);
        sectionPresentationReadyRef.current = false;
        setSectionPresentationReady(false);
        pendingSectionPresentationRef.current.set(
          presentationToken.operationId,
          {
            token: presentationToken,
            sectionKey,
            previewKey: frame.previewKey,
            readyRound: frame.readyRound,
            previewDocumentId: frame.documentId,
          },
        );
      } else if (
        !astroBasisFrame &&
        frame?.capabilities.has("section-presentation-ack-v1")
      ) {
        // A frame that acknowledges is sent this section with nothing to
        // acknowledge: the page cannot be confirmed until a later post
        // carries a token, so why is said.
        presentationTraceRef.current.record({
          type: "posted-without-token",
          scope: presentationTraceScope(),
          sectionId,
          reason:
            frame.previewKey !== previewKeyRef.current ||
            frame.readyRound !== previewReadyRoundRef.current
              ? "frame-record-stale"
              : frame.documentId === null
                ? "no-document-id"
                : !templateId
                  ? "no-template"
                  : "no-document-basis",
        });
      }
      if (presentationToken) {
        if (previewIframeRef.current?.contentWindow) {
          presentationTraceRef.current.record({
            type: "posted",
            scope: presentationTraceScope(),
            token: presentationToken,
            via:
              presentationPostViaRef.current ??
              (presentationReplayBatchRef.current ? "replay" : "edit"),
          });
          schedulePresentationAckWatchRef.current();
        } else {
          presentationTraceRef.current.anomaly(
            presentationTraceScope(),
            `not delivered op=${presentationToken.operationId} section=${sectionId} reason=no-frame-window`,
          );
        }
      }
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-update-section-props",
        sectionId,
        props: hidden ? undefined : resolvePreviewSectionLinks(resolvedProps),
        enabled: hidden ? false : enabled,
        ...(!hidden && resetKeys?.length ? { resetKeys } : {}),
        ...(presentationToken ? { presentationToken } : {}),
      });
      // Anything that changes what the canvas renders has to re-measure,
      // not just a file write. The theme's own `min-h-screen` resolves
      // against the frame, so content that becomes shorter cannot report
      // itself shorter — hiding a section or shortening a heading would
      // otherwise leave the space it used to occupy behind. A replay's posts
      // are measured once, by the replay (`presentationReplayBatchRef`).
      const replayBatch = presentationReplayBatchRef.current;
      if (replayBatch) {
        replayBatch.posted = true;
      } else {
        schedulePreviewRemeasureRef.current();
      }
    },
    [
      activeTemplate,
      acceptedPresentationGeneration,
      context.storefront.id,
      context.templates,
      context.theme.id,
      holdCanvasPost,
      layoutTemplate,
      previewSectionIsHidden,
      search.routePath,
      templateIdForSection,
    ],
  );
  // Option B: a confirmed Astro selection is presented as a basis — the
  // section's boundary, in the document Core's confirmed snapshot rendered —
  // never as an overlay. The token is registered as the section's latest,
  // like an overlay token, so the ordinary ack intake and readiness apply;
  // `acceptAstroBasisAck` is checked on top of them. Nothing is written.
  issueAstroBasisPresentationRef.current = (selection) => {
    const { sectionId, identity } = selection;
    const frame = previewFrameRecordRef.current;
    if (
      !frame ||
      frame.previewKey !== previewKeyRef.current ||
      frame.readyRound !== previewReadyRoundRef.current ||
      frame.documentId === null
    ) {
      return;
    }
    // Codex review P2: the basis is the document this page's sections are
    // stored in (`pageTemplateId`, as `templateIdForSection` names it), never
    // a template the editor borrowed to load the route. A static route with
    // no Document of its own is presented under its placeholder, as a new
    // document; its first write creates it through the route ensure.
    if (pageTemplateId === null) {
      presentationTraceRef.current.anomaly(
        presentationTraceScope(),
        `basis not issued section=${sectionId} reason=no-page-document`,
      );
      dispatchAstroDesignFocus({
        kind: "basis-unconfirmed",
        sectionId,
        reason: "no-core-generation",
      });
      return;
    }
    const templateId =
      routeTemplateIdsRef.current.get(pageTemplateId) ?? pageTemplateId;
    const presentationRevision = presentationRevisionRef.current + 1;
    const issued = astroBasisTokenFor({
      newRouteDocument: routePathFromTemplatePlaceholder(templateId) !== null,
      capabilities: frame.capabilities,
      contentRefresh: previewContentRefreshRef.current,
      servedContent: frame.servedContent ?? null,
      basis: astroContentBasisRef.current,
      workspaceKey: `${context.storefront.id}:${context.theme.id}`,
      templateId,
      routePath: search.routePath ?? "/",
      sectionId,
      identity,
      presentationRevision,
    });
    if (issued.status !== "token") {
      presentationTraceRef.current.anomaly(
        presentationTraceScope(),
        `basis not issued section=${sectionId} reason=${issued.reason}`,
      );
      // A frame without the basis path says nothing new: the click hint
      // already did. Any other refusal is class A, "reload preview", said on
      // the section (Inspector top and its row), not in a toast.
      if (issued.reason !== "not-basis-frame") {
        dispatchAstroDesignFocus({
          kind: "basis-unconfirmed",
          sectionId,
          reason: issued.reason,
        });
      }
      return;
    }
    presentationRevisionRef.current = presentationRevision;
    const token = issued.token;
    const issuedFor = astroBasisIssuedRef.current;
    for (const [operationId, entry] of issuedFor) {
      if (
        entry.previewKey !== frame.previewKey ||
        entry.readyRound !== frame.readyRound
      ) {
        issuedFor.delete(operationId);
      }
    }
    issuedFor.set(token.operationId, {
      selection,
      previewKey: frame.previewKey,
      readyRound: frame.readyRound,
    });
    const sectionKey = sectionPresentationKey(templateId, sectionId);
    for (const [operationId, pending] of pendingSectionPresentationRef.current) {
      if (pending.sectionKey === sectionKey) {
        pendingSectionPresentationRef.current.delete(operationId);
      }
    }
    latestSectionPresentationRef.current.set(sectionKey, token);
    acknowledgedSectionPresentationRef.current.delete(sectionKey);
    pendingSectionPresentationRef.current.set(token.operationId, {
      token,
      sectionKey,
      previewKey: frame.previewKey,
      readyRound: frame.readyRound,
      previewDocumentId: frame.documentId,
    });
    refreshSectionPresentationReady();
    presentationTraceRef.current.record({
      type: "posted",
      scope: presentationTraceScope(),
      token,
      via: "edit",
    });
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-confirm-section-basis",
      presentationToken: token,
    });
  };
  // Review finding 2: a click while the ready-time confirm is in flight is
  // refused for want of Core's answer, and the hint would outlive it. When
  // Core answers, the selected section's token is issued again: refused
  // again (the hint stays, with the new reason), or posted, and then the
  // frame's `applied` clears the hint (`basis-acknowledged`). A focus still
  // being re-derived is left to the re-derive, which waits for the confirm.
  reissueAstroBasisAfterConfirmRef.current = () => {
    const focus = astroDesignFocusRef.current;
    if (
      !focus?.selection ||
      focus.rederiving ||
      focus.hint === null ||
      !focus.hint.reason.startsWith("basis-")
    ) {
      return;
    }
    if (documentNavigationRef.current && !frameShowsEditorPageRef.current()) {
      return;
    }
    issueAstroBasisPresentationRef.current(focus.selection);
  };
  const syncPreviewSectionProps = useCallback(
    (
      sectionId: string,
      props?: PreviewSectionProps,
      enabled?: boolean,
      resetKeys?: string[],
      /** False once these values no longer belong to the frame on screen. */
      stillCurrent?: () => boolean,
    ) => {
      if (stillCurrent && !stillCurrent()) return;
      if (frameOnAnotherRouteRef.current()) return;
      const revisions = previewPropsRevisionRef.current;
      const revision = (revisions.get(sectionId) ?? 0) + 1;
      revisions.set(sectionId, revision);

      const first = props
        ? previewMediaCache.resolve(props)
        : { content: props, missing: [] };
      postPreviewSectionProps(sectionId, first.content, enabled, resetKeys);
      if (!props || first.missing.length === 0) return;
      // Posted again once the new assets are signed, unless a later edit to
      // the same section has been posted, or has replaced it, meanwhile.
      const waiting = { revision, stillCurrent };
      awaitingSignedPostRef.current.set(sectionId, waiting);
      void previewMediaCache.ensure(first.missing).then(() => {
        if (revisions.get(sectionId) !== revision) return;
        // Only its own entry: a newer one belongs to newer work.
        if (awaitingSignedPostRef.current.get(sectionId) === waiting) {
          awaitingSignedPostRef.current.delete(sectionId);
        }
        if (stillCurrent && !stillCurrent()) return;
        const signed = previewMediaCache.resolve(props);
        if (signed.missing.length < first.missing.length) {
          // Held for an open inline edit, the same checks are asked again
          // when it is sent (M3).
          postPreviewSectionProps(
            sectionId,
            signed.content,
            undefined,
            resetKeys,
            () =>
              revisions.get(sectionId) === revision &&
              (!stillCurrent || stillCurrent()),
          );
        }
      });
    },
    [previewMediaCache, postPreviewSectionProps],
  );
  /**
   * An edit that posts no section content of its own — an Inspector text
   * field previews on the element itself (`skipPreviewSync`) — still makes
   * the section's content newer than a post waiting on media signing, which
   * would otherwise put the older text back once signed. That post is
   * replaced by one with `props`, the edit's own, sent once the same media is
   * signed. With no post waiting, nothing is posted or signed: the edit stays
   * the element-level preview it is.
   *
   * A waiting post made by a replay belongs to the frame that replay was for.
   * Once that frame, its ready round or its route is gone, there is nothing
   * left to replace: the edit posts nothing, as with no post waiting. The
   * replacement keeps the same limit, checked again once signed.
   */
  const supersedeAwaitingSignedPost = useCallback(
    (sectionId: string, props: PreviewSectionProps) => {
      const revisions = previewPropsRevisionRef.current;
      const waiting = awaitingSignedPostRef.current.get(sectionId);
      if (!waiting || revisions.get(sectionId) !== waiting.revision) return;
      if (waiting.stillCurrent && !waiting.stillCurrent()) {
        awaitingSignedPostRef.current.delete(sectionId);
        return;
      }
      const replacement = {
        revision: waiting.revision + 1,
        stillCurrent: waiting.stillCurrent,
      };
      revisions.set(sectionId, replacement.revision);
      awaitingSignedPostRef.current.set(sectionId, replacement);
      const { missing } = previewMediaCache.resolve(props);
      void previewMediaCache.ensure(missing).then(() => {
        if (revisions.get(sectionId) !== replacement.revision) return;
        if (awaitingSignedPostRef.current.get(sectionId) === replacement) {
          awaitingSignedPostRef.current.delete(sectionId);
        }
        if (replacement.stillCurrent && !replacement.stillCurrent()) return;
        postPreviewSectionProps(
          sectionId,
          previewMediaCache.resolve(props).content,
          undefined,
          undefined,
          () =>
            revisions.get(sectionId) === replacement.revision &&
            (!replacement.stillCurrent || replacement.stillCurrent()),
        );
      });
    },
    [previewMediaCache, postPreviewSectionProps],
  );
  const cancelAwaitingSignedPost = useCallback((sectionId: string) => {
    const waiting = awaitingSignedPostRef.current.get(sectionId);
    if (!waiting) return;
    const revisions = previewPropsRevisionRef.current;
    if (revisions.get(sectionId) === waiting.revision) {
      revisions.set(sectionId, waiting.revision + 1);
    }
    awaitingSignedPostRef.current.delete(sectionId);
  }, []);
  // C5: a post an inline edit held, sent once the edit ended, through the
  // poster it was held by — so the hidden check, the selection-field gates and
  // the transport checks are asked now, not when it was held. A committed
  // section's post rebuilt from stored+pending holds stored values, which go
  // through the edit path's own media resolution like any edit's.
  sendReleasedCanvasPostRef.current = (entry) => {
    if (entry.kind === "field") {
      previewSelectionFieldRef.current(
        entry.sectionId,
        entry.fieldKey,
        entry.fieldPath,
        entry.value,
        true,
      );
      return;
    }
    const resetKeys = entry.resetKeys ? [...entry.resetKeys] : undefined;
    if (entry.rebuilt) {
      const props = entry.props
        ? parsePreviewSectionProps(entry.props)
        : undefined;
      if (props === null) {
        console.info(
          `[preview] held content for ${entry.sectionId} is not JSON; not sent`,
        );
        return;
      }
      syncPreviewSectionProps(entry.sectionId, props, entry.enabled, resetKeys);
      return;
    }
    postPreviewSectionProps(
      entry.sectionId,
      entry.props as PreviewSectionProps | undefined,
      entry.enabled,
      resetKeys,
    );
  };
  /**
   * Tells the preview a section's visibility as the editor holds it now: a
   * hidden section as `{ enabled: false }`, a shown one with the accepted copy
   * and the pending fields on top, shown in the same message
   * (`previewSectionPost`). Through the one poster, so it is checked again as
   * it is posted. Nothing is stored or changed.
   */
  const reconcilePreviewSection = useCallback(
    (sectionId: string) => {
      const state = previewSectionStateRef.current(sectionId);
      if (!state) return;
      const post = previewSectionPost({
        ...state,
        sourceGeneration: currentContentSourceGeneration(),
      });
      syncPreviewSectionProps(
        sectionId,
        post?.props
          ? (parsePreviewSectionProps(post.props) ?? undefined)
          : undefined,
        post?.enabled ?? true,
      );
    },
    [currentContentSourceGeneration, syncPreviewSectionProps],
  );
  initialPresentationReplayRef.current = () => {
    const frame = previewFrameRecordRef.current;
    if (
      !frame ||
      frame.readyRound !== 1 ||
      frame.previewKey !== previewKeyRef.current ||
      !frame.capabilities.has("section-presentation-ack-v1")
    ) {
      // A frame that cannot acknowledge is not asked to: nothing to say.
      if (frame?.capabilities.has("section-presentation-ack-v1") !== false) {
        presentationTraceRef.current.record({
          type: "replay-skipped",
          scope: presentationTraceScope(),
          reason: !frame
            ? "no-frame-record"
            : frame.readyRound !== 1
              ? "not-round-one"
              : "other-frame",
        });
      }
      return;
    }
    presentationTraceRef.current.record({
      type: "replay",
      scope: presentationTraceScope(),
      sections: sectionModelRef.current.bindings.size,
      mode: "initial",
    });
    // A held draft or an unanswered hide or show on top of the accepted copy
    // changes the page, and the replay then measures once, after its posts.
    //
    // A section whose post is the accepted copy alone starts no measurement,
    // so the size answer already on its way is not thrown away. But that
    // copy is the editor's now, and the frame's document is the one its
    // preview request loaded: a read or a confirmed write since then (a hide
    // before ready, say) moves the copy without a new frame, and such a
    // replay can still change the page, shorter included. So the frame is
    // asked once more after the replay's posts, on the revision it was
    // already asked on: the answer on its way stays valid, and an answer
    // measured after the replay always comes back.
    const replayKey = previewKeyRef.current;
    const replay = runPresentationReplayBatch((batch) => {
      const sourceGeneration = currentContentSourceGeneration();
      for (const sectionId of sectionModelRef.current.bindings.keys()) {
        const state = previewSectionStateRef.current(sectionId);
        if (
          state &&
          !previewSectionPostShowsAccepted({ ...state, sourceGeneration })
        ) {
          batch.mayChangeLayout = true;
        }
        reconcilePreviewSection(sectionId);
      }
    });
    if (!replay.posted || replay.mayChangeLayout) return;
    // Two frames, as a remeasure waits, for the posts to commit and lay out.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (previewKeyRef.current !== replayKey) return;
        requestPreviewSize(previewSizeMeasurementRevisionRef.current);
      }),
    );
  };
  previewVisibilityRef.current.reconcile = reconcilePreviewSection;

  // The frame `createPreviewInstanceWatch` brought up is given, once it is on
  // the route it was reloaded on, the latest accepted content with the
  // pending fields the write path would still send on its own
  // (`createInstanceContentReplay`). Its page renders from the snapshot of
  // the last start, which this tab's saves since then do not reach. Only
  // content messages: no save, no start, no baseline moved.
  const replayBoundSections = useCallback(
    (
      isCurrent?: () => boolean,
      unackedMode: false | "skip-pending" | "replace-pending" = false,
      /** Only these sections (the re-send of those still unconfirmed). */
      only?: ReadonlySet<string>,
    ) => {
      if (unackedMode !== false) {
        const capable = previewFrameRecordRef.current?.capabilities.has(
          "section-presentation-ack-v1",
        );
        if (!frameShowsEditorPageRef.current() || !capable) {
          if (capable) {
            presentationTraceRef.current.record({
              type: "replay-skipped",
              scope: presentationTraceScope(),
              reason: "frame-not-on-editor-page",
            });
          }
          return;
        }
        presentationTraceRef.current.record({
          type: "replay",
          scope: presentationTraceScope(),
          sections: only
            ? only.size
            : unconfirmedSectionPresentationsRef.current().length,
          mode: only ? "resend" : "unacked",
        });
      }
      // The page this replay is for was rendered from a start snapshot, or
      // has come back to the editor's page, so the editor cannot say it
      // already shows these values: one remeasure after the posts, never one
      // per section (`presentationReplayBatchRef`).
      runPresentationReplayBatch((batch) => {
        batch.mayChangeLayout = true;
        const sourceGeneration = currentContentSourceGeneration();
        for (const [sectionId, binding] of sectionModelRef.current.bindings) {
          if (only && !only.has(sectionId)) continue;
          const templateId = binding.templateId;
          if (unackedMode !== false) {
            const sectionKey = sectionPresentationKey(templateId, sectionId);
            if (acknowledgedSectionPresentationRef.current.has(sectionKey)) {
              continue;
            }
            if (unackedMode === "skip-pending") {
              let hasPending = false;
              for (const pending of pendingSectionPresentationRef.current.values()) {
                if (pending.sectionKey === sectionKey) {
                  hasPending = true;
                  break;
                }
              }
              if (hasPending) continue;
            } else {
              for (const [opId, pending] of pendingSectionPresentationRef.current) {
                if (pending.sectionKey === sectionKey) {
                  pendingSectionPresentationRef.current.delete(opId);
                }
              }
            }
          }
          const key = contentKeyFor(templateId, sectionId);
          const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);
          // A hidden section is replayed as hidden, with no props: its
          // stored values stay with the editor (`previewSectionPost`).
          const section = previewSectionPost({
            snapshot: contentSnapshotsRef.current.get(
              routeTemplateIdsRef.current.get(templateId) ?? templateId,
            ),
            sectionId,
            pending: pendingPropsMapRef.current.get(key),
            unconfirmed: unconfirmedContentRef.current.get(key),
            sourceGeneration,
            missingBasis:
              routePathFromTemplatePlaceholder(keyTemplateId) !== null
                ? unnamedCopyBasis(keyTemplateId)
                : undefined,
          });
          syncPreviewSectionProps(
            sectionId,
            section?.props
              ? (parsePreviewSectionProps(section.props) ?? undefined)
              : undefined,
            section?.enabled ?? true,
            undefined,
            isCurrent,
          );
        }
      });
    },
    [
      currentContentSourceGeneration,
      runPresentationReplayBatch,
      syncPreviewSectionProps,
    ],
  );
  resyncUnackedSectionPresentationRef.current = () => {
    replayBoundSections(undefined, "replace-pending");
  };
  // A preview message only: the sections' accepted copy with what is pending
  // on top, as any replay sends; no write is sent again from here.
  resendUnconfirmedPresentationRef.current = (only, isCurrent) => {
    presentationPostViaRef.current = "resend";
    try {
      replayBoundSections(isCurrent, "replace-pending", only);
    } finally {
      presentationPostViaRef.current = null;
    }
  };
  resyncReturnedPagePresentationRef.current = (includePreviouslyAcknowledged) => {
    if (!frameShowsEditorPageRef.current()) return;
    // Layout slots keep the same template and section IDs across pages, but
    // their acknowledgement still names the page it was issued for.
    replayBoundSections(undefined, includePreviouslyAcknowledged ? false : "replace-pending");
  };

  useEffect(() => {
    const replay = createInstanceContentReplay({
      readLatest: async () => {
        const fresh = await queryClient.fetchQuery({
          ...storefrontThemeQueries.detail(
            context.storefront.id,
            context.theme.id,
          ),
          staleTime: 0,
        });
        if (!fresh.success) {
          throw new Error(fresh.message ?? "Could not read the Theme.");
        }
        acceptReadTemplates(fresh.data.templates);
      },
      current: () => {
        const key = previewKeyRef.current;
        return key
          ? {
              key,
              round: previewReadyRoundRef.current,
              routePath: replayRoutePathRef.current,
            }
          : null;
      },
      replay: (_frame, isCurrent) => {
        // Replayed: a replay armed for a lost inline edit is settled (C5).
        stepCanvasDeferral({ type: "replay-settled" });
        replayBoundSections(isCurrent, false);
      },
      onReadFailed: () => {
        stepCanvasDeferral({ type: "replay-settled" });
        toast.warning(PREVIEW_RELOAD_CONTENT_UNREAD_MESSAGE, {
          id: "preview-reload-content-unread",
          duration: 10_000,
        });
      },
      // Not on a route it confirmed: the same notice, for the same outcome.
      onUnconfirmed: () => {
        stepCanvasDeferral({ type: "replay-settled" });
        toast.warning(PREVIEW_RELOAD_CONTENT_UNREAD_MESSAGE, {
          id: "preview-reload-content-unread",
          duration: 10_000,
        });
      },
      log: (line) => console.info(line),
    });
    instanceContentReplayRef.current = replay;
    return () => {
      replay.dispose();
      if (instanceContentReplayRef.current === replay) {
        instanceContentReplayRef.current = null;
      }
    };
  }, [
    acceptReadTemplates,
    context.storefront.id,
    context.theme.id,
    currentContentSourceGeneration,
    queryClient,
    stepCanvasDeferral,
    syncPreviewSectionProps,
    unnamedCopyBasis,
  ]);

  // A content write the server took only in part: the source it checked no
  // longer declares the fields named, so their values went nowhere — the way
  // this tab finds out that another tab or session changed the declaration it
  // has been editing from. The Theme's files are read again, which updates
  // the Inspector and re-marks the canvas (see the deleted-declaration resend
  // above), and the canvas is loaded again: the Inspector typed the value
  // straight into its DOM, which no re-render with the stored props undoes.
  droppedContentHandlerRef.current = (droppedProps) => {
    const names = droppedProps.map((key) => `"${key}"`).join(", ");
    toast.warning(
      `Not saved: ${names} ${droppedProps.length === 1 ? "is not an editable field" : "are not editable fields"} in the current Theme source, which may have been changed elsewhere, possibly from ${POSSIBLE_SAVE_SOURCES}. This tab has read it again.`,
      { duration: 20_000 },
    );
    void queryClient
      .invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(
          context.storefront.id,
          context.theme.id,
        ).queryKey,
      })
      .finally(() => setPreviewRevision((revision) => revision + 1));
  };

  /**
   * Makes fixed text in a component a field, storing this page's value.
   *
   * The server writes the source and the document together; here the editor
   * catches up with both the way a detach does — the saved file, the new
   * source generation, the preview, and the document read back.
   */
  const handlePromoteText = useCallback(
    async (request: TextPromotionRequest): Promise<TextPromotionOutcome> => {
      reportAuthenticatedUserActivity();
      const failed = (message: string): TextPromotionOutcome => ({
        status: "failed",
        message,
      });

      const templateId = isDocumentWriteTarget(
        request.sectionId,
        templateIdForSection,
      )
        ? templateIdForSection(request.sectionId)
        : null;
      if (!templateId) {
        return failed("This section has no document to store the text in.");
      }
      const store = useThemeWorkspaceStore.getState();
      const promotionBaseline = selectedFieldBaseline(
        request.sectionId,
        request.fieldName,
      );
      if (!promotionBaseline)
        return failed("Select the text again before making it editable.");
      const workspaceFile = store.getWorkspaceFiles(
        workspaceScope.storefrontId,
        workspaceScope.themeId,
      )[request.componentSourcePath];
      const baseFile = effectiveThemeFiles.find(
        (file) => file.path === request.componentSourcePath,
      );
      if (!workspaceFile?.serverExists || !baseFile) {
        return failed(`${request.componentSourcePath} is not saved yet.`);
      }
      // The server rewrites what is saved; an unsaved edit would be lost
      // under it, or overwrite it on the next save.
      if (workspaceFile.dirty || workspaceFile.saveState !== "clean") {
        return failed(
          `${request.componentSourcePath} has unsaved Code changes. Save or discard them first.`,
        );
      }

      try {
        await flushTemplatePendingProps(templateId);
      } catch (error) {
        return failed(
          error instanceof Error
            ? error.message
            : "Content is still saving. Try again.",
        );
      }

      // Where the promotion was sent: its answer is accepted into the content
      // snapshot only as the direct successor of the copy at that generation.
      let sentDraftGeneration = 0;
      let sentTemplateId = templateId;
      const result = await enqueueTemplateMutation(
        templateId,
        (expectedDraftGeneration, resolvedTemplateId) => {
          sentDraftGeneration = expectedDraftGeneration;
          sentTemplateId = resolvedTemplateId;
          return promoteStorefrontThemeText({
            data: {
              storefrontId: workspaceScope.storefrontId,
              themeId: workspaceScope.themeId,
              templateId: resolvedTemplateId,
              sectionId: request.sectionId,
              ...(routePathForTemplate(templateId)
                ? { routePath: routePathForTemplate(templateId) }
                : {}),
              componentSourcePath: request.componentSourcePath,
              targetKey: request.targetKey,
              fieldName: request.fieldName,
              value: request.value,
              expectedSourceGeneration: promotionBaseline.sourceGeneration,
              expectedFileVersion: workspaceFile.serverVersion,
              expectedDraftGeneration,
              ...(request.confirmedImpact
                ? { confirmedImpact: [...request.confirmedImpact] }
                : {}),
            },
          });
        },
      );
      if (!result.success) {
        if (result.error === "SHARED_IMPACT_UNCONFIRMED") {
          return { status: "shared", impact: result.errors?.impact ?? [] };
        }
        return failed(result.message);
      }

      const saved = (
        result as Extract<
          Awaited<ReturnType<typeof promoteStorefrontThemeText>>,
          { success: true }
        >
      ).data;
      // The document the promotion wrote, with its generation, taken by the
      // same rule as a content write's answer (`acceptAnsweredWrite`): only
      // as the direct successor of the copy it was sent on, so a late or
      // out-of-order answer changes nothing and the next read brings the
      // document. Without it, the newest-copy decision (`newestAcceptedCopy`)
      // saw neither copy holding the promoted value until the refetch.
      const promotedSnapshot = acceptAnsweredWrite(
        contentSnapshotsRef.current.get(sentTemplateId),
        {
          sentAt: sentDraftGeneration,
          draftGeneration: saved.draftGeneration,
          sections: saved.document?.sections,
        },
      );
      if (promotedSnapshot) {
        contentSnapshotsRef.current.set(sentTemplateId, promotedSnapshot);
      }
      const promotionKey = fieldSelectionKey(
        request.sectionId,
        request.fieldName,
        search.routePath ?? "/",
      );
      const currentBaseline = selectedFieldBaseline(
        request.sectionId,
        request.fieldName,
      );
      const advancedBaseline = advanceSelectionAfterTextPromotion(
        currentBaseline,
        {
          selectionKey: promotionBaseline.selectionKey,
          sentSourceGeneration: promotionBaseline.sourceGeneration,
          acceptedSourceGeneration: saved.sourceGeneration,
          confirmed: true,
        },
      );
      if (advancedBaseline)
        selectionSourceBaselinesRef.current.set(promotionKey, advancedBaseline);
      // The page's value is a saved draft now, like any content write.
      previewContentSyncRef.current?.requestSync();
      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(saved.sourceGeneration, workspaceScope);
      updateWorkspaceLocal(saved.file.path, saved.file.content, workspaceScope);
      markWorkspaceSaved(
        {
          ...baseFile,
          content: saved.file.content,
          version: saved.file.version,
          updatedAt: saved.file.updatedAt,
        },
        workspaceScope,
        saved.sourceGeneration,
      );
      postPreviewThemeFiles(
        effectiveThemeFiles.map((file) => ({
          path: file.path,
          content:
            file.path === saved.file.path ? saved.file.content : file.content,
        })),
        {
          renderDocument: true,
          preserveCanvasPosition: true,
          justSavedPaths: [saved.file.path],
        },
      );
      // The value is this page's; the preview hears it the way it hears any
      // content edit, since the files it was just sent only hold the default.
      const promotedSection = saved.document.sections.find(
        (candidate) => candidate.id === request.sectionId,
      );
      if (promotedSection) {
        syncPreviewSectionProps(
          request.sectionId,
          promotedSection.props,
          promotedSection.enabled,
        );
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: storefrontThemeQueries.detail(
            context.storefront.id,
            context.theme.id,
          ).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: storefrontThemeFileQueries.tree(
            workspaceScope.storefrontId,
            workspaceScope.themeId,
          ).queryKey,
        }),
      ]);
      toast.success(`"${saved.fieldName}" is now an editable field.`);
      return { status: "promoted", fieldName: saved.fieldName };
    },
    [
      context.storefront.id,
      context.theme.id,
      effectiveThemeFiles,
      enqueueTemplateMutation,
      flushTemplatePendingProps,
      markWorkspaceSaved,
      postPreviewThemeFiles,
      queryClient,
      routePathForTemplate,
      syncPreviewSectionProps,
      templateIdForSection,
      updateWorkspaceLocal,
      workspaceScope,
      selectedFieldBaseline,
      search.routePath,
    ],
  );

  /**
   * The stored props of one section, as a plain object to restore later.
   *
   * Read from the active template rather than from the Inspector's local state,
   * because the Inspector has already applied the edit optimistically by the
   * time this runs.
   */
  const sectionPropsSnapshot = useCallback(
    (sectionId: string, ownerTemplateId?: string): Record<string, unknown> => {
      const owner = ownerTemplateId
        ? context.templates.find(
            (template) =>
              template.id ===
              (routeTemplateIdsRef.current.get(ownerTemplateId) ??
                ownerTemplateId),
          )
        : sectionModel.bindings.get(sectionId)?.owner === "shell"
          ? layoutTemplate
          : activeTemplate;
      const section = owner?.document.sections.find(
        (candidate) => candidate.id === sectionId,
      );
      return { ...((section?.props ?? {}) as Record<string, unknown>) };
    },
    [activeTemplate, layoutTemplate, sectionModel, context.templates],
  );
  useEffect(() => {
    // Publish the reader only for a committed render, never an abandoned one.
    storedSectionPropsRef.current = sectionPropsSnapshot;
  }, [sectionPropsSnapshot]);

  /**
   * The stored props of one section in the newest copy this editor has
   * accepted of its document (`newestAcceptedCopy`).
   *
   * A write's answer reaches the accepted snapshot before its pending input
   * is dropped, while the editor context only catches up on the next render.
   * Read from the context alone in between, an input is compared with the
   * copy from before that write: typing the earlier value back looks like no
   * change, and is neither sent nor held. The snapshot is read only when it is
   * strictly newer, so a later read of someone else's change still wins.
   */
  const acceptedSectionProps = useCallback(
    (sectionId: string): Record<string, unknown> => {
      const templateId = templateIdForSection(sectionId) ?? activeTemplate?.id;
      if (!templateId) return sectionPropsSnapshot(sectionId);
      const newest = newestAcceptedCopy({
        templateId: routeTemplateIdsRef.current.get(templateId) ?? templateId,
        snapshots: contentSnapshotsRef.current,
        contextTemplates: context.templates,
      });
      return newest.from === "snapshot"
        ? snapshotSectionProps(newest.snapshot, sectionId)
        : sectionPropsSnapshot(sectionId);
    },
    [
      activeTemplate?.id,
      context.templates,
      sectionPropsSnapshot,
      templateIdForSection,
    ],
  );

  /**
   * This section's unanswered content inputs in its document, pending or of
   * unknown outcome: the entries that keep a shown value from counting as
   * behind the accepted copy (`listBehindAccepted`, `valueBehindAccepted`).
   * Null when the section has no document here.
   */
  const unansweredContentOfSection = useCallback(
    (sectionId: string): PendingContentEntry[] | null => {
      const requested = templateIdForSection(sectionId);
      if (!requested) return null;
      const ownerId = routeTemplateIdsRef.current.get(requested) ?? requested;
      const unanswered: PendingContentEntry[] = [];
      for (const entries of [
        pendingPropsMapRef.current,
        unconfirmedContentRef.current,
      ]) {
        for (const [key, entry] of entries) {
          if (entry.sectionId !== sectionId) continue;
          const templateId = templateIdOfPendingContentKey(key, sectionId);
          if (templateId === null || !sameTemplateOwner(templateId, ownerId))
            continue;
          unanswered.push(entry);
        }
      }
      return unanswered;
    },
    [sameTemplateOwner, templateIdForSection],
  );

  /**
   * The accepted value of a section's list, when the list `shown` for it
   * (in the Inspector, or as the canvas reorder builds it) is behind it
   * (`shownListIsBehind`); null when it is not. A list action on a list
   * that is behind is refused: nothing is sent, and the list shown is
   * replaced by the value returned. The unanswered inputs that keep a list
   * from counting as behind are this section's entries in its document,
   * pending or of unknown outcome.
   */
  const listBehindAccepted = useCallback(
    (
      sectionId: string,
      listRoot: string,
      shown: unknown,
    ): { accepted: unknown } | null => {
      const unanswered = unansweredContentOfSection(sectionId);
      if (!unanswered) return null;
      const accepted = acceptedSectionProps(sectionId);
      return shownListIsBehind({ shown, accepted, listRoot, unanswered })
        ? { accepted: accepted[listRoot] }
        : null;
    },
    [acceptedSectionProps, unansweredContentOfSection],
  );

  /**
   * The accepted value of any top-level content key of a section (a scalar
   * such as a heading's text, or a list), when the value `shown` for it is
   * behind it (`shownValueIsBehind`); null when it is not. Kept from counting
   * as behind by the same entries as `listBehindAccepted`. Display only:
   * asked by the Content panel after an answered Undo or Redo, never by a
   * write.
   */
  const valueBehindAccepted = useCallback(
    (
      sectionId: string,
      contentKey: string,
      shown: unknown,
    ): { accepted: unknown } | null => {
      const unanswered = unansweredContentOfSection(sectionId);
      if (!unanswered) return null;
      const accepted = acceptedSectionProps(sectionId);
      return shownValueIsBehind({
        shown,
        accepted,
        key: contentKey,
        unanswered,
      })
        ? { accepted: accepted[contentKey] }
        : null;
    },
    [acceptedSectionProps, unansweredContentOfSection],
  );

  /**
   * Removes this page's value for declared fields, so the component's own
   * default renders again.
   *
   * Not a debounced edit: a merge can only add or replace a key, so removal
   * is its own write, queued behind anything still pending for the template.
   * Undo writes the removed values back as an ordinary content edit.
   */
  const resetContentFieldsRef = useRef<
    | ((
        sectionId: string,
        fieldKeys: string[],
        options?: ContentResetOptions,
      ) => Promise<{ success: boolean; message?: string; error?: string }>)
    | null
  >(null);
  const handleResetContentFields = useCallback(
    async (
      sectionId: string,
      fieldKeys: string[],
      options: ContentResetOptions = {},
    ): Promise<{ success: boolean; message?: string; error?: string }> => {
      const recordHistory = options.recordHistory ?? true;
      const historyGeneration = options.historyGeneration;
      const restore = { ...options.restore };
      reportAuthenticatedUserActivity();
      // A resend goes as first sent, CAS-guarded, without a fresh proof
      // (an unanswered write resend bypasses the presentation gate; see `commitSectionPending`).
      const presentationGated = !options.resend;
      const presentationTemplateId = templateIdForSection(sectionId);
      const presentationProof =
        presentationGated && presentationTemplateId
          ? captureCurrentSectionPresentationProof(
              presentationTemplateId,
              sectionId,
            )
          : null;
      if (presentationGated && !presentationProof) {
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        return {
          success: false,
          message: PREVIEW_PRESENTATION_SYNCING_MESSAGE,
        };
      }
      if (!isDocumentWriteTarget(sectionId, templateIdForSection)) {
        return { success: false, message: "Nothing to reset here." };
      }
      const resend = options.resend;
      const templateId = resend
        ? (templateIdOfPendingContentKey(resend.key, sectionId) ??
          templateIdForSection(sectionId))
        : templateIdForSection(sectionId);
      if (!templateId || fieldKeys.length === 0) {
        return { success: false, message: "Nothing to reset here." };
      }
      // The author's own press (not a history run, not a resend): made on
      // the copy the Inspector showed when it was pressed, or, if it named
      // none, on the latest accepted snapshot now, at the press. Never
      // filled in later, when the removal is sent.
      const authorPress = !resend && !options.attempt;
      const basisDraftGeneration = authorPress
        ? options.basisUnknown
          ? unnamedCopyBasis(templateId)
          : earlierBasis(
              options.basisDraftGeneration,
              // `contentBasisFor`, which is declared below this handler.
              contentSnapshotsRef.current.get(
                routeTemplateIdsRef.current.get(templateId) ?? templateId,
              )?.draftGeneration,
            )
        : options.basisDraftGeneration;
      // With no basis it is not sent, unless the input was made before the
      // route had a document at all (decided when the document is known).
      const madeBeforeDocument =
        routePathFromTemplatePlaceholder(templateId) !== null;
      if (
        authorPress &&
        basisDraftGeneration === undefined &&
        !madeBeforeDocument
      ) {
        toast.error(MISSING_BASIS_MESSAGE, { id: "content-missing-basis" });
        return { success: false, message: MISSING_BASIS_MESSAGE };
      }
      // The press was made on what the acknowledged presentation showed
      // (the proof must match the write basis): a basis newer than that is refused before sending.
      if (
        authorPress &&
        presentationProof &&
        !presentationShowsWriteBasis(presentationProof.token.documentBasis, [
          basisDraftGeneration,
        ])
      ) {
        toast.error(PREVIEW_PRESENTATION_BASIS_MESSAGE, {
          id: "preview-presentation-basis",
        });
        return { success: false, message: PREVIEW_PRESENTATION_BASIS_MESSAGE };
      }
      const generations = fieldKeys.map(
        (path) =>
          historyGeneration ??
          selectedFieldBaseline(sectionId, path)?.sourceGeneration,
      );
      const sourceGeneration = generations[0];
      if (
        !sourceGeneration ||
        !Number.isSafeInteger(sourceGeneration) ||
        sourceGeneration < 1 ||
        generations.some((generation) => generation !== sourceGeneration) ||
        sourceGeneration !== currentContentSourceGeneration()
      ) {
        toast.error(RESELECT_CONTENT_MESSAGE, {
          id: "selection-source-conflict",
        });
        return { success: false, message: RESELECT_CONTENT_MESSAGE };
      }
      // A history run's removal is checked against the basis of the step it
      // reverses or re-applies (`historyStepBasis`); with none it is not sent.
      if (!resend && options.attempt && basisDraftGeneration === undefined) {
        const message = draftConflictFailure().message;
        return { success: false, message };
      }
      // A resend is the author's recovery itself, run after the read-back
      // and before anything held behind it; the hold is not its to meet.
      if (!resend) {
        // The same history entry pressed again while its own earlier run's
        // write is held unanswered (`relinkHeldRun`).
        const attempt = options.attempt;
        if (attempt) relinkHeldRun(attempt);
        try {
          await flushTemplatePendingProps(templateId);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Content is still saving.";
          toast.error(message);
          return { success: false, message };
        }
        // Saving input still pending recorded a newer step on top: this
        // run does not go over it, and the next Undo is that step's.
        if (attempt && !history.isOnTop(attempt.entryId, attempt.direction)) {
          return { success: false, message: HISTORY_NEWER_EDIT_MESSAGE };
        }
      }
      const key = resend?.key ?? contentKeyFor(templateId, sectionId);
      const before = sectionPropsSnapshot(sectionId);
      const removed = Object.fromEntries(
        fieldKeys
          .filter((key) => Object.prototype.hasOwnProperty.call(before, key))
          .map((key) => [key, before[key]]),
      );
      // `draftGeneration`: what the removal was answered with (or found
      // landed at), the basis of the entry's undo.
      const recordReset = (draftGeneration: unknown) => {
        if (Object.keys(removed).length === 0) return;
        const entryId = history.record(
          fenceSectionHistory(sectionId, templateId, {
            label: "Use code default",
            undo: (attempt) =>
              contentChangeRef.current?.(sectionId, removed, {
                historySourceGeneration: sourceGeneration,
                historyAttempt: attempt,
              }),
            redo: async (attempt) => {
              const replay = await handleResetContentFields(
                sectionId,
                fieldKeys,
                {
                  recordHistory: false,
                  historyGeneration: sourceGeneration,
                  basisDraftGeneration: historyStepBasis(attempt),
                  attempt,
                },
              );
              if (!replay.success) throw sourceSelectionFailure();
            },
          }),
        );
        setHistoryStepBasis(entryId, "undo", draftGeneration);
      };
      // What a lost answer completes once it is read back as landed.
      const link: ContentResetLink | null = resend
        ? resend.link
        : options.attempt
          ? { kind: "history", attempt: options.attempt }
          : recordHistory && Object.keys(removed).length > 0
            ? { kind: "record", record: recordReset }
            : null;

      // What was actually sent, once it was: a write that failed before
      // leaving is not one that may have landed.
      let sentEntry: Readonly<PendingContentEntry> | undefined;
      const result = (await enqueueTemplateMutation(
        templateId,
        async (generation, resolvedTemplateId, reportSent) => {
          if (
            presentationGated &&
            !isSectionPresentationProofCurrent(
              presentationProof ?? undefined,
              resolvedTemplateId,
              sectionId,
            )
          ) {
            throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
          }
          // Having waited behind another write is not leave to send: if one
          // went unanswered meanwhile, this one is held as a content write is.
          if (!resend && unconfirmedContentRef.current.size > 0) {
            throw Object.assign(new Error(UNANSWERED_EARLIER_SAVE), {
              code: UNANSWERED_EARLIER_SAVE_CODE,
            });
          }
          let expectedDraftGeneration = generation;
          if (resend) {
            // Exactly as first sent: a document that moved since refuses it.
            if (resend.sent.expectedDraftGeneration === undefined) {
              throw draftConflictFailure();
            }
            expectedDraftGeneration = resend.sent.expectedDraftGeneration;
          } else if (basisDraftGeneration !== undefined) {
            // The undo of a recorded write, checked against the copy it is
            // sent onto, as a content write is: every step since the write
            // it reverses must be this editor's own.
            // With no copy held, the basis cannot be checked: not sent.
            const snapshot = await contentSnapshotForWrite(resolvedTemplateId);
            if (
              !snapshot ||
              !basisWithinOwnRange(snapshot, basisDraftGeneration)
            ) {
              throw draftConflictFailure();
            }
            expectedDraftGeneration = snapshot.draftGeneration;
          } else if (
            !madeBeforeDocument ||
            !routeDocumentsCreatedHereRef.current.has(resolvedTemplateId) ||
            contentSnapshotsRef.current.has(resolvedTemplateId) ||
            generation !== ROUTE_DOCUMENT_CREATED_GENERATION
          ) {
            // No basis: only onto a route document this editor's ensure
            // created, as created (generation 1, no copy read since). Never
            // at whatever generation the queue holds now.
            throw missingBasisFailure();
          }
          // Codex review P2 (global Undo): a removal on an Astro section is
          // a write like any other there. Its basis proof is asked again
          // here, after the queue and the snapshot read, and the write
          // carries the identity that proof's token named and Core's digest
          // (`astroWriteIdentityForProof`); with neither it is refused before
          // anything is sent, never sent identity-free. A resend goes as
          // first sent; a Start proof carries no basis.
          let astroIdentity: Readonly<{
            identity: string;
            componentDigest: string;
          }> | null = null;
          if (presentationGated && presentationProof?.token.basis) {
            astroIdentity = isSectionPresentationProofCurrent(
              presentationProof,
              resolvedTemplateId,
              sectionId,
            )
              ? astroWriteIdentityForProof({
                  token: presentationProof.token,
                  issued: astroBasisIssuedRef.current.get(
                    presentationProof.token.operationId,
                  )?.selection,
                  sectionId,
                })
              : null;
            if (!astroIdentity) {
              toast.error(PREVIEW_PRESENTATION_BASIS_MESSAGE, {
                id: "preview-presentation-basis",
              });
              throw draftConflictFailure();
            }
          }
          // Re-review N1: a resend goes as first sent, the identity it was
          // sent with included.
          if (resend) astroIdentity = resend.sent.astroIdentity ?? null;
          reportSent(expectedDraftGeneration);
          const sent =
            resend?.sent ??
            sentContentWrite({
              sectionId,
              props: restore,
              resetProps: fieldKeys,
              routePath: routePathForTemplate(templateId),
              expectedSourceGeneration: sourceGeneration,
              expectedDraftGeneration,
              ...(astroIdentity ? { astroIdentity } : {}),
            });
          sentEntry = sent;
          return updatePropsMutation.mutateAsync({
            templateId: resolvedTemplateId,
            sectionId,
            props: { ...sent.props },
            resetProps: [...(sent.resetProps ?? [])],
            expectedDraftGeneration,
            expectedSourceGeneration: sourceGeneration,
            ...(sent.routePath ? { routePath: sent.routePath } : {}),
            ...(astroIdentity ?? {}),
            ...(resend ? { quietConflict: true } : {}),
          });
        },
        {
          onResult: (answer) => answer,
          onError: (error: unknown): never => {
            // Sent, and no answer came back: it may have landed. Held as an
            // unconfirmed content write, with what it completes, before the
            // next write to this document starts. A refusal answered for an
            // earlier sign-in is an answer.
            if (
              sentEntry &&
              !isEditorWritePaused(error) &&
              !isEditorWriteRefusedEarlier(error) &&
              (error as { code?: string }).code !== "SELECTION_SOURCE_CONFLICT"
            ) {
              unconfirmedContentRef.current.set(key, sentEntry);
              if (link) unconfirmedResetLinksRef.current.set(key, link);
              else unconfirmedResetLinksRef.current.delete(key);
              // The copy the reset was pressed on, captured on its first
              // send and kept across resends: what its read-back compares
              // the lists it removed with (R4-1).
              captureBasis(
                unconfirmedBasesRef.current,
                key,
                sentEntry,
                before,
                resend ? resend.sent : undefined,
              );
              syncUnconfirmedContentCount();
            } else if (resend && isEditorWritePaused(error)) {
              // Paused before it left: still not landed, still the author's
              // to send again once writes resume.
              unconfirmedContentRef.current.set(key, resend.sent);
              if (link) unconfirmedResetLinksRef.current.set(key, link);
              syncUnconfirmedContentCount();
            }
            throw error;
          },
        },
      ).catch((error: unknown) => {
        // Refused before it was sent for want of a basis: nothing left, the
        // value stays, and the author is told why.
        if (!isMissingBasisFailure(error)) throw error;
        toast.error(MISSING_BASIS_MESSAGE, { id: "content-missing-basis" });
        return { success: false, message: MISSING_BASIS_MESSAGE };
      })) as {
        success: boolean;
        message?: string;
        error?: string;
        data?: { draftGeneration?: unknown };
      };
      if (!result.success) {
        // A resend's refusal, with its code, is decided by the caller
        // (`resendUnconfirmedWrites`): out of date is read back once more.
        return { success: false, message: result.message, error: result.error };
      }

      // Only once the whole write is answered: the restored values and the
      // removal reach the preview together, or neither does.
      syncPreviewSectionProps(
        sectionId,
        parsePreviewSectionProps(restore) ?? {},
        undefined,
        fieldKeys,
      );
      const answeredDraftGeneration = answeredDraftGenerationOf(result);
      if (resend) {
        // The step this write was for happened now: completed once.
        completeResetLink(link, answeredDraftGeneration);
      } else if (options.attempt) {
        // A history run's removal, answered: its entry's next step goes onto
        // the copy this made.
        noteHistoryStepAnswered(options.attempt, answeredDraftGeneration);
      } else if (recordHistory) {
        recordReset(answeredDraftGeneration);
      }
      return { success: true };
    },
    [
      completeResetLink,
      contentKeyFor,
      contentSnapshotForWrite,
      enqueueTemplateMutation,
      fenceSectionHistory,
      flushTemplatePendingProps,
      history,
      markResetMoved,
      relinkHeldRun,
      routePathForTemplate,
      sectionPropsSnapshot,
      syncPreviewSectionProps,
      syncUnconfirmedContentCount,
      templateIdForSection,
      updatePropsMutation,
      selectedFieldBaseline,
      currentContentSourceGeneration,
      historyStepBasis,
      setHistoryStepBasis,
      noteHistoryStepAnswered,
      unnamedCopyBasis,
      captureCurrentSectionPresentationProof,
      isSectionPresentationProofCurrent,
    ],
  );
  resetContentFieldsRef.current = handleResetContentFields;
  previewResetRef.current = (sectionId, restore, reset) => {
    // `enabled` is the section's visibility, not one of its values: a replay
    // of a Show / Hide step tells the preview so through the visibility
    // reconcile its answer runs (`reconcileAfterRemoval`), never as a prop.
    const { enabled: _visibility, ...values } = restore;
    syncPreviewSectionProps(
      sectionId,
      parsePreviewSectionProps(values) ?? {},
      undefined,
      reset,
    );
  };

  /**
   * The draft generation of the document an input is being made on now: the
   * snapshot a write to this template would compose on.
   */
  const contentBasisFor = useCallback(
    (templateId: string): number | undefined =>
      contentSnapshotsRef.current.get(
        routeTemplateIdsRef.current.get(templateId) ?? templateId,
      )?.draftGeneration,
    [],
  );
  /** The same, for the template a section's content is written to. */
  const contentBasisForSection = useCallback(
    (sectionId: string): number | undefined => {
      const templateId = templateIdForSection(sectionId);
      return templateId ? contentBasisFor(templateId) : undefined;
    },
    [contentBasisFor, templateIdForSection],
  );
  /** The section's pending entry on the page shown; assigned below. */
  const heldEntryForSectionRef = useRef<
    (sectionId: string) => PendingContentEntry | undefined
  >(() => undefined);
  /**
   * The unsaved input this editor holds for a section of the page shown: of
   * the section's pending entry (under the key the write path uses for this
   * page's document), only the keys it really holds (`heldContentProps`).
   * The Inspector shows them when it opens the section, so a field opened
   * again shows what the canvas shows, and opens their baseline on the
   * accepted copy. The entry's `props` is the Inspector's whole copy, so
   * passing all of it would pin every untouched key at the copy's value
   * (H1). Read only.
   */
  const heldContentForSection = useCallback(
    (sectionId: string) =>
      heldContentProps(heldEntryForSectionRef.current(sectionId)),
    [],
  );

  /** See `provenFieldSourceGeneration`. */
  const provenFieldGeneration = useCallback(
    (
      sectionId: string,
      path: string,
      proven: NonNullable<InspectorPropsChangeOptions["provenFieldBaseline"]>,
    ): number | null =>
      provenFieldSourceGeneration({
        stored: sectionPropsSnapshot(sectionId),
        path,
        itemId: proven.itemId,
        selectionBaseline: selectedFieldBaseline(
          sectionId,
          proven.selectionFieldPath,
        ),
        readPath: getFieldPathValue,
      }),
    [sectionPropsSnapshot, selectedFieldBaseline],
  );

  /**
   * A history run's content write (an Undo or Redo putting values back), as
   * its own awaited write rather than through the 300 ms debounce:
   *
   * 1. Input of the section still pending is sent first, as its own write,
   *    and recorded as usual. If that recorded a newer step on top, this run
   *    does not go over it (`HISTORY_NEWER_EDIT_MESSAGE`); the next Undo is
   *    that step's.
   * 2. The run's values are staged apart from any pending input and sent
   *    through `commitSectionPending` as a `ContentReplay`: every check a
   *    content write meets (source generation, basis, rows, draft OCC) is
   *    met, nothing is recorded, and input typed meanwhile is neither merged
   *    into it nor changes what a resend sends.
   * 3. The promise is the history run's: answered, the history moves; refused
   *    or unanswered, it rejects and the history stays. An unanswered one is
   *    held as unconfirmed with this run as its link, read back by Check and
   *    save, and completes this run at most once.
   */
  const replaySectionProps = useCallback(
    async (
      sectionId: string,
      nextProps: Record<string, unknown>,
      historySourceGeneration: number | undefined,
      attempt: EditorHistoryAttempt,
      // A structural change staged as one field (a canvas reorder's list),
      // as the step it replays was.
      inputPath?: string,
      presentationProof?: SectionPresentationProof | null,
    ): Promise<void> => {
      // A history record keeps its original version; it is never re-read.
      if (historySourceGeneration === undefined) {
        throw sourceSelectionFailure();
      }
      // Nothing to write to, or nothing to write: refused, never resolved,
      // since resolving moves the history as if the step had been written.
      const templateId = templateIdForSection(sectionId);
      if (!templateId) throw new Error(HISTORY_OTHER_PAGE_MESSAGE);
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);
      // Run again while its own earlier run's write is held unanswered: the
      // hold below refuses it, and the held write completes this run.
      relinkHeldRun(attempt);
      if (pendingPropsMapRef.current.has(key)) {
        // Held by a failed or conflicted save: only the author's own
        // recovery sends it, and this run does not go around it.
        if (
          key in contentConflictsRef.current ||
          failedContentKeysRef.current.has(key)
        ) {
          throw new Error(
            heldFlushMessage({
              heldKeys: [key],
              conflicts: contentConflictsRef.current,
              listConflicts: listConflictsRef.current,
              genericListConflictKeys: genericListConflictKeysOf(
                listConflictsRef.current,
                listDiscardControlRef.current,
                listOwnedHereRef.current,
              ),
              otherPageListConflictKeys: otherPageListConflictKeysOf(
                listConflictsRef.current,
                listOwnedHereRef.current,
              ),
            }),
          );
        }
        const timer = pendingPropsTimersRef.current.get(key);
        if (timer !== undefined) clearTimeout(timer);
        pendingPropsTimersRef.current.delete(key);
        await commitSectionPending(
          keyTemplateId,
          key,
          true,
          false,
          undefined,
          undefined,
          "history",
        );
      }
      if (!history.isOnTop(attempt.entryId, attempt.direction)) {
        throw new Error(HISTORY_NEWER_EDIT_MESSAGE);
      }
      // Made on the copy the step it reverses or re-applies was answered
      // with, never the one held now: the write's own check
      // (`selectCurrentContentFields` -> `basisWithinOwnRange`) then refuses
      // it over any step since that was not this editor's own.
      const basisDraftGeneration = historyStepBasis(attempt);
      const stage = (stored: Record<string, unknown>) =>
        stageContentFields({
          sectionId,
          next: nextProps,
          stored,
          routePath: routePathForTemplate(templateId),
          inputPath,
          basisDraftGeneration,
          sourceForPath: () => historySourceGeneration,
        });
      // Staged on the copy shown, as an edit is. When that copy already
      // shows every value (it can be older than the Document: the route
      // re-reads after a write), they are all sent anyway: a run that moves
      // the history writes what it says.
      const staged =
        stage(storedSectionPropsRef.current(sectionId)) ?? stage({});
      if (!staged) throw sourceSelectionFailure();
      if (!presentationProof) {
        throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
      }
      if (!requestedFinishCommitRef.current) leaveGuard.noteInput();
      await commitSectionPending(
        keyTemplateId,
        key,
        false,
        false,
        {
          entry: { ...staged, presentationProof },
          link: { kind: "history", attempt },
        },
        undefined,
        "history",
      );
    },
    [
      commitSectionPending,
      contentKeyFor,
      history,
      historyStepBasis,
      leaveGuard,
      relinkHeldRun,
      routePathForTemplate,
      templateIdForSection,
    ],
  );

  const handleSectionPropsChange = useCallback(
    (
      sectionId: string,
      nextProps: Record<string, unknown>,
      options?: InspectorPropsChangeOptions,
    ) => {
      // A page stand-in is not a section: nothing to write, and nothing to
      // show the canvas either.
      if (isPageStandInId(sectionId)) return;
      // A history record keeps its original version, even after reselection.
      // Throw before changing the panel/preview so the history stays retryable.
      if (
        options?.historySourceGeneration !== undefined &&
        (!Number.isSafeInteger(options.historySourceGeneration) ||
          options.historySourceGeneration < 1 ||
          options.historySourceGeneration !== currentContentSourceGeneration())
      ) {
        throw sourceSelectionFailure();
      }
      const presentationTemplateId = templateIdForSection(sectionId);
      const presentationProof = presentationTemplateId
        ? captureCurrentSectionPresentationProof(
            presentationTemplateId,
            sectionId,
          )
        : null;
      const presentationReadyAtInput = presentationProof !== null;
      // A history run's write: its own, awaited, and shown once answered.
      if (options?.historyAttempt) {
        if (!presentationReadyAtInput) {
          // A newer edit that cannot be presented yet must still prevent an
          // older media-signing callback from restoring stale section props.
          cancelAwaitingSignedPost(sectionId);
          toast.warning(presentationHoldMessage(), {
            id: "preview-presentation-syncing",
          });
          throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
        }
        return replaySectionProps(
          sectionId,
          nextProps,
          options.historySourceGeneration,
          options.historyAttempt,
          options.inputFieldPath,
          presentationProof,
        );
      }
      // 1. Visual sync to the iframe canvas (`showInput`, once the input is
      // staged below). A held input is shown too when the frame on screen
      // can acknowledge what it shows: the round that acknowledges it is
      // what releases it
      // (coalesced presentation release), and a post still waiting on signing is
      // superseded, so rapid edits coalesce into its one post. A frame that
      // cannot acknowledge is told nothing new, and an older
      // signing callback is stopped from restoring stale props.
      const frameRecord = previewFrameRecordRef.current;
      const frameCanAcknowledge = Boolean(
        frameRecord &&
        frameRecord.previewKey === previewKeyRef.current &&
        frameRecord.readyRound === previewReadyRoundRef.current &&
        frameRecord.documentId !== null &&
        frameRecord.capabilities.has("section-presentation-ack-v1"),
      );
      const shownWhileHeld = !presentationReadyAtInput && frameCanAcknowledge;
      // M2 PR 3: an Astro section's input is never shown as an overlay; its
      // proof is the basis the page was rendered from. Held while no current
      // basis proves it (the page is reloading onto the editor's own write,
      // or Core wrote a newer snapshot), it is released by the next
      // acknowledged basis, which is checked again against the input's own
      // basis (`presentationShowsWriteBasis`) and Core's record before it is
      // sent, exactly as a shown Start draft is.
      const heldForAstroBasis =
        !presentationReadyAtInput &&
        sectionsUnavailableForFramework &&
        Boolean(
          astroSectionsOnPageRef.current
            .get(currentSearchRoutePathRef.current ?? "/")
            ?.has(sectionId),
        );
      const awaitingSignedBefore = awaitingSignedPostRef.current.has(sectionId);
      if (!presentationReadyAtInput && !frameCanAcknowledge) {
        cancelAwaitingSignedPost(sectionId);
      }
      /**
       * Shows the canvas `props` for this input, as the frame on screen may
       * be told it (above). Called once, wherever the input ends below.
       */
      const showInput = (props: Record<string, unknown>) => {
        if (!presentationReadyAtInput && !frameCanAcknowledge) return;
        const previewProps = parsePreviewSectionProps(props);
        if (!previewProps) return;
        if (!options?.skipPreviewSync) {
          syncPreviewSectionProps(sectionId, previewProps);
        } else {
          supersedeAwaitingSignedPost(sectionId, previewProps);
        }
      };
      /**
       * The section as the editor holds it now: the accepted copy with the
       * unanswered and pending fields on top (`inspectorInputSectionProps`),
       * never the Inspector's whole copy. The post is stamped with the
       * accepted copy's generation, so what it carries has to be that copy.
       */
      const heldSectionView = () => {
        const state = previewSectionStateRef.current(sectionId);
        return inspectorInputSectionProps({
          accepted: acceptedSectionProps(sectionId),
          unconfirmed: state?.unconfirmed,
          pending: state?.pending,
        });
      };

      // The paths staging asked a source generation for, with where it came
      // from: read back by `logStage` for the `[morph:content-hold]` lines.
      const stagedSources: Array<{
        path: string;
        lookupPath: string;
        sourceFrom: ContentHoldSourceFrom;
      }> = [];
      const logStage = (
        outcome: ContentHoldOutcome,
        entry: PendingContentEntry | undefined,
        debounceArmed: boolean,
      ) => {
        const heldFieldCount = entry?.fields
          ? Object.keys(entry.fields).length
          : undefined;
        if (stagedSources.length === 0) {
          logContentHoldField({
            event: "stage",
            outcome,
            sectionId,
            lookupPath: options?.selectionFieldPath ?? options?.inputFieldPath,
            presentationReady: presentationReadyAtInput,
            debounceArmed,
            heldFieldCount,
          });
          return;
        }
        for (const staged of stagedSources) {
          logContentHoldField({
            event: "stage",
            outcome,
            sectionId,
            lookupPath: staged.lookupPath,
            sourceFrom: staged.sourceFrom,
            field: entry?.fields?.[staged.path],
            presentationReady: presentationReadyAtInput,
            debounceArmed,
            heldFieldCount,
          });
        }
      };

      const templateId = presentationTemplateId;
      // No document owns the section: nothing is accepted or pending for it,
      // and no post of it is stamped with a generation.
      if (!templateId) {
        showInput(nextProps);
        logStage("no-document", undefined, false);
        return;
      }
      /**
       * The typed field's own draft (`fieldDraft`) ends once its input is
       * held by the queue or matches the accepted copy: from then on the
       * pending input says what waits. A draft of another field (one that
       * stages only on blur, or another row's field of the same name) is
       * left alone, and so is this one when its input is refused.
       */
      const settleTypedFieldDraft = () => {
        if (
          !typedDraftMatchesInput(
            fieldDraftTargetRef.current,
            sectionId,
            options?.inputFieldPath,
          )
        ) {
          return;
        }
        fieldDraftTargetRef.current = null;
        setFieldDraft(false);
      };
      // One entry per section: an edit still held under the route
      // placeholder takes this one in, and is sent as the placeholder's.
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);

      // 2. Debounced per-section timer (does NOT cancel edits on other sections)
      const existingTimer = pendingPropsTimersRef.current.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      const prior = pendingPropsMapRef.current.get(key);
      // A list action may use the clicked row's baseline, but must not turn
      // retained inputs in the rest of that list into confirmed content.
      if (
        options?.selectionFieldPath &&
        options.inputFieldPath &&
        prior?.fields &&
        Object.entries(prior.fields).some(
          ([path, field]) =>
            (path === options.inputFieldPath ||
              path.startsWith(`${options.inputFieldPath}.`)) &&
            (field.rejected ||
              field.sourceGeneration !==
                selectedFieldBaseline(sectionId, options.selectionFieldPath!)
                  ?.sourceGeneration),
        )
      ) {
        toast.error(RESELECT_CONTENT_MESSAGE, {
          id: "selection-source-conflict",
        });
        showInput(heldSectionView());
        logStage("list-reselect-refused", prior, false);
        return;
      }
      const existingProps = prior?.props ?? {};
      // A real change means the author is still here, and a navigation
      // waiting on the save is cancelled. A field re-emitting the value it
      // already holds (on blur, say, as focus moves to the question) is not.
      // "Stored" here and below is the newest accepted copy: a write answered
      // but not yet rendered is what the input is compared with and staged on.
      const storedProps = acceptedSectionProps(sectionId);
      const heldProps = {
        ...storedProps,
        ...existingProps,
      };
      if (
        !requestedFinishCommitRef.current &&
        Object.entries(nextProps).some(
          ([field, value]) => !sameContent(heldProps[field], value),
        )
      ) {
        leaveGuard.noteInput();
      }
      // The value to go back to is whatever was stored before this run of edits
      // began — not the previous keystroke. Captured once per debounce window so
      // typing a word is one undo, not one per character.
      if (!pendingPropsMapRef.current.has(key)) {
        pendingPropsBaselineRef.current.set(key, { ...storedProps });
      }
      let staged = stageContentFields({
        pending: prior,
        sectionId,
        next: nextProps,
        stored: storedProps,
        routePath: routePathForTemplate(templateId),
        inputPath: options?.inputFieldPath,
        listActionPath: options?.listActionPath,
        // The copy the author was looking at when they began this input, if
        // the Inspector knows it is older than the one the editor holds now;
        // otherwise the latest accepted snapshot generation now, at the
        // input. None when the Inspector says the input began on a copy it
        // could not name: not filled in from the copy held now.
        basisDraftGeneration: options?.basisUnknown
          ? unnamedCopyBasis(templateId)
          : earlierBasis(
              options?.basisDraftGeneration,
              contentBasisFor(templateId),
            ),
        sourceForPath: (path) => {
          const lookupPath =
            options?.selectionFieldPath && path === options.inputFieldPath
              ? options.selectionFieldPath
              : path;
          if (options?.historySourceGeneration !== undefined) {
            stagedSources.push({ path, lookupPath, sourceFrom: "history" });
            return options.historySourceGeneration;
          }
          if (options?.provenFieldBaseline && path === options.inputFieldPath) {
            stagedSources.push({ path, lookupPath, sourceFrom: "proven" });
            return provenFieldGeneration(
              sectionId,
              path,
              options.provenFieldBaseline,
            );
          }
          stagedSources.push({ path, lookupPath, sourceFrom: "selection" });
          return (
            selectedFieldBaseline(sectionId, lookupPath)?.sourceGeneration ??
            null
          );
        },
      });
      if (!staged) {
        showInput(heldSectionView());
        settleTypedFieldDraft();
        logStage("unchanged", prior, false);
        return;
      }
      // Staged from the field the author is typing in, by its own input:
      // what it holds is now in the save paths (W1 change 3,
      // `hasAnyUnsavedEdit`). Any other stage leaves that field as it was.
      {
        const focused = document.activeElement;
        if (
          isEditorTextField(focused) &&
          inputDispatchFieldRef.current === focused
        ) {
          focusedFieldTracker.staged(focused, focused.value);
        }
      }
      // A top-level field typed back to the accepted copy (A -> B -> A
      // within one debounce) is no longer an edit: it leaves the pending
      // entry, the section's other fields kept, when no earlier write of
      // this section can still land a different value (none sending, none
      // unanswered; `revertedFieldMayLeaveQueue`). Otherwise it stays
      // queued, to follow the write that is out; a list row's path always
      // does, to reach the row-identity check.
      const revertedPath = options?.inputFieldPath;
      if (
        // Typed text only: an input previewed on its element as it is
        // typed (`skipPreviewSync`), not a chosen control's write.
        options?.skipPreviewSync &&
        revertedPath &&
        !options?.listActionPath &&
        staged.fields?.[revertedPath] &&
        sameContent(
          staged.fields[revertedPath].value,
          getFieldPathValue(storedProps, revertedPath),
        ) &&
        revertedFieldMayLeaveQueue({
          path: revertedPath,
          sectionId,
          sendingKeys: contentSendingKeysRef.current.keys(),
          unconfirmedKeys: unconfirmedContentRef.current.keys(),
        })
      ) {
        const remaining = { ...staged.fields };
        delete remaining[revertedPath];
        if (Object.keys(remaining).length === 0) {
          pendingPropsTimersRef.current.delete(key);
          pendingPropsMapRef.current.delete(key);
          pendingPropsBaselineRef.current.delete(key);
          contentCommitIntentRef.current.delete(key);
          syncContentWritesRef.current();
          showInput(heldSectionView());
          settleTypedFieldDraft();
          logStage("unchanged", undefined, false);
          return;
        }
        staged = { ...staged, fields: remaining };
      }
      // New input after the author left a field, to it or to a sibling the
      // commit never held: that commit is over, and only leaving a field
      // again commits what is there now.
      const committedIntent = contentCommitIntentRef.current.get(key);
      if (committedIntent && inputEndsCommit(staged, committedIntent.fields)) {
        contentCommitIntentRef.current.delete(key);
      }
      pendingPropsMapRef.current.set(
        key,
        presentationReadyAtInput
          ? { ...staged, presentationProof: presentationProof! }
          : {
              ...staged,
              presentationBlocked: true,
              ...((shownWhileHeld || heldForAstroBasis) &&
              (routePathFromTemplatePlaceholder(keyTemplateId) === null ||
                (staged.fields !== undefined &&
                  Object.values(staged.fields).every(
                    (field) => field.basisDraftGeneration !== undefined,
                  )))
                ? { presentationReleasable: true }
                : {}),
            },
      );
      // 1. Instant visual sync to the iframe canvas, of the section with
      // this input staged in it.
      showInput(heldSectionView());
      if (!presentationReadyAtInput) {
        if (existingTimer) pendingPropsTimersRef.current.delete(key);
        // Held, not sent, and shown (above): the round that acknowledges
        // the section as the editor now holds it is the proof this input is
        // released with (`releasePresentationHeldDrafts`,
        // coalesced presentation release). An input previewed on its element only, with no section
        // post waiting to carry it, gets one, so that round exists.
        if (
          shownWhileHeld &&
          options?.skipPreviewSync &&
          !awaitingSignedBefore
        ) {
          previewVisibilityRef.current.reconcile(sectionId);
        }
        syncContentWritesRef.current();
        settleTypedFieldDraft();
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        logStage(
          "presentation-held",
          pendingPropsMapRef.current.get(key),
          false,
        );
        return;
      }

      const timer = setTimeout(() => {
        pendingPropsTimersRef.current.delete(key);
        void commitSectionPending(
          keyTemplateId,
          key,
          true,
          false,
          undefined,
          undefined,
          "debounce",
        ).catch(() => {
          // Mutation UI reports the error; the shared queue keeps the input.
        });
      }, 300);

      pendingPropsTimersRef.current.set(key, timer);
      settleTypedFieldDraft();
      logStage("debounce-armed", pendingPropsMapRef.current.get(key), true);
    },
    [
      acceptedSectionProps,
      commitSectionPending,
      logContentHoldField,
      contentKeyFor,
      leaveGuard,
      enqueueTemplateMutation,
      syncPreviewSectionProps,
      supersedeAwaitingSignedPost,
      cancelAwaitingSignedPost,
      templateIdForSection,
      routePathForTemplate,
      updatePropsMutation,
      selectedFieldBaseline,
      currentContentSourceGeneration,
      hasCurrentSectionPresentation,
      captureCurrentSectionPresentationProof,
      provenFieldGeneration,
      replaySectionProps,
      sectionsUnavailableForFramework,
      unnamedCopyBasis,
    ],
  );

  contentChangeRef.current = handleSectionPropsChange;

  /**
   * What leaving a field does for a held draft: sends it when every check
   * below passes. Refused after the draft is known to be one this path
   * commits, it says so with the commit to remember (the very field edits
   * left, and the document they were typed for). The acknowledgement that
   * later continues that commit runs exactly these checks again.
   */
  const sendCommittedHeldDraft = useCallback(
    (
      sectionId: string,
      /** For the `[morph:content-hold]` lines: a blur, or its continuation. */
      trigger: ContentHoldCommitTrigger,
    ):
      | { sent: true; key: string }
      | {
          sent: false;
          commit?: {
            key: string;
            sectionId: string;
            documentId: string;
            fields: NonNullable<PendingContentEntry["fields"]>;
          };
        } => {
      const templateId = templateIdForSection(sectionId);
      if (!templateId) return { sent: false };
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);
      const held = pendingPropsMapRef.current.get(key);
      if (!held || (!held.presentationBlocked && held.presentationProof)) {
        return { sent: false };
      }
      if (routePathFromTemplatePlaceholder(keyTemplateId) === null) {
        return { sent: false };
      }
      const createdTemplateId = routeTemplateIdsRef.current.get(keyTemplateId);
      if (
        !createdTemplateId ||
        !routeDocumentsCreatedHereRef.current.has(createdTemplateId)
      ) {
        return { sent: false };
      }
      const heldFields = held.fields;
      const refused = () =>
        heldFields
          ? {
              sent: false as const,
              commit: {
                key,
                sectionId,
                documentId: createdTemplateId,
                fields: heldFields,
              },
            }
          : { sent: false as const };
      const frame = previewFrameRecordRef.current;
      // Only the section's own presentation acknowledged in this ready round
      // and still its latest: the acknowledged map is emptied on every
      // ready, and a newer post replaces the latest. What a frame applied in
      // an earlier round, or before a newer post, proves nothing now.
      const fallbackToken =
        !sectionPresentationReadyRef.current &&
        !frameShowsEditorPageRef.current() &&
        frame &&
        frame.previewKey === previewKeyRef.current &&
        frame.readyRound === previewReadyRoundRef.current &&
        frame.documentId !== null &&
        frame.capabilities.has("section-presentation-ack-v1")
          ? (currentAcknowledgedSectionPresentation({
              templateId: createdTemplateId,
              sectionId,
              latest: latestSectionPresentationRef.current,
              acknowledged: acknowledgedSectionPresentationRef.current,
            }) ??
            currentAcknowledgedSectionPresentation({
              templateId: keyTemplateId,
              sectionId,
              latest: latestSectionPresentationRef.current,
              acknowledged: acknowledgedSectionPresentationRef.current,
            }))
          : null;
      const proof =
        captureCurrentSectionPresentationProof(keyTemplateId, sectionId) ??
        (fallbackToken && frame && frame.documentId !== null
          ? {
              token: fallbackToken,
              previewKey: frame.previewKey,
              readyRound: frame.readyRound,
              previewDocumentId: frame.documentId,
            }
          : null);
      if (
        !proof ||
        !isSectionPresentationProofCurrent(proof, keyTemplateId, sectionId)
      ) {
        return refused();
      }
      const basisGen = contentBasisFor(createdTemplateId);
      const presentedGeneration =
        proof.token.documentBasis.kind === "existing"
          ? proof.token.documentBasis.draftGeneration
          : proof.token.documentBasis.kind === "new-document"
            ? ROUTE_DOCUMENT_CREATED_GENERATION
            : null;
      if (
        presentedGeneration === null ||
        basisGen === undefined ||
        presentedGeneration > basisGen
      ) {
        return refused();
      }
      // A presentation of the route before its document existed proves only
      // the write that creates it, onto the document as created. Once the
      // document has moved past that, it is no proof for the next write: the
      // draft stays held until the document itself is presented.
      if (
        proof.token.documentBasis.kind === "new-document" &&
        basisGen !== ROUTE_DOCUMENT_CREATED_GENERATION
      ) {
        return refused();
      }
      if (
        unconfirmedContentRef.current.size > 0 ||
        key in contentConflictsRef.current ||
        failedContentKeysRef.current.has(key)
      ) {
        return refused();
      }
      const snapshot = contentSnapshotsRef.current.get(createdTemplateId);
      const sourceGen = currentContentSourceGeneration();
      const missingBasis = unnamedCopyBasis(keyTemplateId);
      if (
        !snapshot ||
        !held.fields ||
        Object.values(held.fields).some((field) => {
          const basis = field.basisDraftGeneration ?? missingBasis;
          return (
            field.rejected ||
            field.sourceGeneration !== sourceGen ||
            basis === undefined ||
            !basisWithinOwnRange(snapshot, basis) ||
            presentedGeneration < basis
          );
        })
      ) {
        return refused();
      }
      pendingPropsMapRef.current.set(key, {
        ...held,
        presentationBlocked: undefined,
        presentationReleasable: undefined,
        presentationProof: proof,
      });
      syncContentWritesRef.current();
      void commitSectionPending(
        keyTemplateId,
        key,
        true,
        false,
        undefined,
        undefined,
        trigger,
      ).catch(() => {
        // Mutation UI reports the error; the shared queue keeps the input.
      });
      return { sent: true, key };
    },
    [
      captureCurrentSectionPresentationProof,
      commitSectionPending,
      contentBasisFor,
      contentKeyFor,
      currentContentSourceGeneration,
      isSectionPresentationProofCurrent,
      templateIdForSection,
      unnamedCopyBasis,
    ],
  );
  /**
   * Whether a remembered commit still stands: the draft under its key is
   * held and is still exactly what was left, and the section is still on
   * the document it was typed for.
   */
  const contentCommitIntentHolds = useCallback(
    (
      key: string,
      intent: Readonly<{
        sectionId: string;
        documentId: string;
        fields: NonNullable<PendingContentEntry["fields"]>;
      }>,
    ) => {
      const held = pendingPropsMapRef.current.get(key);
      if (!held || (!held.presentationBlocked && held.presentationProof)) {
        return false;
      }
      if (!draftIsAsCommitted(held, intent.fields)) return false;
      const shownIn = templateIdForSection(intent.sectionId);
      return (
        shownIn !== null &&
        (routeTemplateIdsRef.current.get(shownIn) ?? shownIn) ===
          intent.documentId
      );
    },
    [templateIdForSection],
  );
  const handleSectionContentBlur = useCallback(
    (sectionId: string) => {
      const result = sendCommittedHeldDraft(sectionId, "blur");
      if (result.sent) {
        contentCommitIntentRef.current.delete(result.key);
        return;
      }
      if (result.commit) {
        const { key, ...intent } = result.commit;
        contentCommitIntentRef.current.set(key, intent);
      }
    },
    [sendCommittedHeldDraft],
  );
  /**
   * Owner decision D2 (M2 PR 3): the Content tab of an Astro section Core
   * confirmed. Its fields are those `.fields.ts` declares and Core proves
   * for the call site (`astroInspectorFields`); an input goes through the
   * same content write path as a Start Inspector edit
   * (`handleSectionPropsChange`), so the #399 gate holds it until the
   * section's basis is acknowledged and sends it with Core's identity.
   */
  // Codex review P2: the generation of the copy the Astro inputs show, read
  // on every render as `acceptedSectionProps` reads the copy itself (the
  // context's when it is as new, else this editor's snapshot).
  const astroShownDocumentId =
    sectionsUnavailableForFramework && pageTemplateId
      ? (routeTemplateIdsRef.current.get(pageTemplateId) ?? pageTemplateId)
      : null;
  const astroShownGeneration = astroShownDocumentId
    ? acceptedPresentationGeneration(
        contentSnapshotsRef.current.get(astroShownDocumentId),
        context.templates.find(
          (template) => template.id === astroShownDocumentId,
        ),
      )
    : undefined;
  const astroInspectorContent = useMemo<EditorAstroContent | null>(() => {
    const selection = astroDesignFocus?.selection;
    if (!sectionsUnavailableForFramework || !selection) return null;
    const componentPath = selection.componentRef.split("#")[0] || null;
    const { capability } = resolveSectionContentDeclaration(
      effectiveThemeFiles,
      {
        componentRef: selection.componentRef,
        componentPath,
        sectionComponentPath: componentPath,
      },
    );
    const sectionId = selection.sectionId;
    return {
      sectionId,
      resetKey: `${pageTemplateId ?? ""}:${sectionId}:${selection.identity}`,
      // The accepted copy, not held input: Core checks the stored section.
      fields: astroInspectorFields(
        selection,
        capability?.fields ?? null,
        acceptedSectionProps(sectionId),
      ),
      values: () => ({
        ...acceptedSectionProps(sectionId),
        ...heldContentForSection(sectionId),
      }),
      shown: { generation: astroShownGeneration, selection },
      heldFields: () =>
        new Set(Object.keys(heldContentForSection(sectionId) ?? {})),
      // Staged as made on the copy the field showed: an input over a value
      // older than the copy now held is composed as out of date, never over
      // the newer Document (`earlierBasis`, `selectCurrentContentFields`).
      onChange: (fieldKey, value, shownGeneration) =>
        handleSectionPropsChange(
          sectionId,
          { [fieldKey]: value },
          {
            inputFieldPath: fieldKey,
            ...(shownGeneration !== undefined
              ? { basisDraftGeneration: shownGeneration }
              : {}),
          },
        ),
      onBlur: () => handleSectionContentBlur(sectionId),
      onOpenInCode: () => {
        const target = astroCodeTargetRef.current;
        if (target && target.identity === selection.identity) {
          handleJumpToCode(target.filePath, target.line, target.column);
          return;
        }
        handleJumpToCode(componentPath ?? undefined, 1, 1);
      },
    };
  }, [
    acceptedSectionProps,
    astroDesignFocus,
    astroShownGeneration,
    effectiveThemeFiles,
    handleJumpToCode,
    handleSectionContentBlur,
    handleSectionPropsChange,
    heldContentForSection,
    pageTemplateId,
    sectionsUnavailableForFramework,
  ]);
  /**
   * A commit held back when the author left the field goes on once the
   * page's presentation is acknowledged again: taken first, so a repeated
   * acknowledgement finds nothing to send, then sent through the blur's own
   * checks. Refused again, the draft is still the one left and still held
   * with its notice, so the commit stays for the next acknowledgement, and
   * leaving the field again works as before. A send that was made is never
   * remembered again: a failure or an unanswered write keeps its own
   * recovery (try again, the unanswered save).
   */
  continueCommittedContentDraftsRef.current = () => {
    for (const [key, intent] of Array.from(contentCommitIntentRef.current)) {
      contentCommitIntentRef.current.delete(key);
      if (!contentCommitIntentHolds(key, intent)) continue;
      const result = sendCommittedHeldDraft(intent.sectionId, "blur-after-ack");
      if (
        !result.sent &&
        result.commit?.key === key &&
        contentCommitIntentHolds(key, intent)
      ) {
        contentCommitIntentRef.current.set(key, intent);
      }
    }
  };
  // The editor on another document: a commit made for one it no longer
  // shows the section on is over. Back on that document, only leaving the
  // field again commits.
  useEffect(() => {
    for (const [key, intent] of Array.from(contentCommitIntentRef.current)) {
      if (!contentCommitIntentHolds(key, intent)) {
        contentCommitIntentRef.current.delete(key);
      }
    }
  }, [sectionModel, contentCommitIntentHolds]);
  /**
   * Held drafts the canvas was shown (`presentationReleasable`) go once the
   * page's presentation is acknowledged again: each takes the proof of the
   * round that now shows it, and is sent on its usual debounce, as typed
   * input is. Nothing without a proof; nothing a
   * conflict, a failed save or an earlier unanswered write holds (the write
   * path refuses the last one itself).
   */
  releasePresentationHeldDraftsRef.current = () => {
    if (!sectionPresentationReadyRef.current) return;
    let released = false;
    for (const [key, entry] of Array.from(pendingPropsMapRef.current)) {
      if (!entry.presentationBlocked || !entry.presentationReleasable) continue;
      if (
        key in contentConflictsRef.current ||
        failedContentKeysRef.current.has(key)
      ) {
        continue;
      }
      const shownIn = templateIdForSection(entry.sectionId);
      const proof = shownIn
        ? captureCurrentSectionPresentationProof(shownIn, entry.sectionId)
        : null;
      if (!proof) continue;
      const keyTemplateId = key.slice(0, key.length - entry.sectionId.length - 1);
      const isPlaceholderKey =
        routePathFromTemplatePlaceholder(keyTemplateId) !== null;
      if (isPlaceholderKey) {
        if (proof.token.documentBasis.kind !== "existing" || !entry.fields) {
          continue;
        }
        const resolvedId =
          routeTemplateIdsRef.current.get(keyTemplateId) ?? keyTemplateId;
        const snapshot = contentSnapshotsRef.current.get(resolvedId);
        const presentedGeneration = (
          proof.token.documentBasis as {
            kind: "existing";
            draftGeneration: number;
          }
        ).draftGeneration;
        if (
          !snapshot ||
          Object.values(entry.fields).some(
            (field) =>
              field.basisDraftGeneration === undefined ||
              !basisWithinOwnRange(snapshot, field.basisDraftGeneration) ||
              presentedGeneration < field.basisDraftGeneration,
          )
        ) {
          continue;
        }
      } else if (
        entry.fields &&
        proof.token.documentBasis.kind === "existing" &&
        Object.values(entry.fields).some(
          (field) => field.basisDraftGeneration === undefined,
        )
      ) {
        continue;
      }
      pendingPropsMapRef.current.set(key, {
        ...entry,
        presentationBlocked: undefined,
        presentationReleasable: undefined,
        presentationProof: proof,
      });
      released = true;
      // Sent now, as its debounce would: the typing it waited behind is over.
      const existing = pendingPropsTimersRef.current.get(key);
      if (existing) clearTimeout(existing);
      pendingPropsTimersRef.current.delete(key);
      void commitSectionPending(
        keyTemplateId,
        key,
        true,
        false,
        undefined,
        undefined,
        "presentation-release",
      ).catch(() => {
        // Mutation UI reports the error; the shared queue keeps the input.
      });
    }
    if (released) syncContentWritesRef.current();
  };
  // Also when the page turns ready on a render (a read that made the
  // expected page match what was acknowledged), not only on an ack.
  useEffect(() => {
    if (sectionPresentationReady) releasePresentationHeldDraftsRef.current();
  }, [sectionPresentationReady]);
  // The section tree can be reordered (`[data-editor-tree-sortable]`) only
  // while every bound section's presentation is acknowledged: said when that
  // changes, with how many structure sections the tree has to show.
  useEffect(() => {
    if (!previewKey) return;
    const traceScope = presentationTraceScopeFields(presentationTraceScope());
    const nodes =
      previewStructure?.key === previewKey ? previewStructure.nodes : undefined;
    const summary = `sortable=${sectionPresentationReady ? "yes" : "no"} structure=${nodes ? previewStructureCounts(nodes) : "none"} bound=${sectionModel.bindings.size}`;
    frameTraceRef.current.changed(
      `tree|${traceScope}`,
      summary,
      `section tree ${summary} unconfirmed=${unconfirmedSectionPresentationsRef.current().length} ${traceScope}`,
    );
  }, [previewKey, previewStructure, sectionModel, sectionPresentationReady]);
  // C5: what a section an inline commit landed on is rebuilt from when the
  // held posts are sent — the newest copy this editor has accepted, decided
  // by `newestAcceptedCopy` (`acceptedSectionProps`) exactly as the commit
  // handler below and the Inspector's input path read it, with the section's
  // pending input on top. Read only; asked once per section, when the edit
  // ends.
  const pendingEntryForSection = (
    sectionId: string,
  ): PendingContentEntry | undefined => {
    if (!activeTemplate) return undefined;
    const templateId = templateIdForSection(sectionId) ?? activeTemplate.id;
    return pendingPropsMapRef.current.get(contentKeyFor(templateId, sectionId));
  };
  canvasRebuildSourceRef.current = {
    storedCopy: (sectionId) => {
      if (!activeTemplate) return undefined;
      return acceptedSectionProps(sectionId);
    },
    pendingProps: (sectionId) => pendingEntryForSection(sectionId)?.props,
  };
  heldEntryForSectionRef.current = pendingEntryForSection;
  useEffect(() => {
    inlineTextCommitHandlerRef.current = (message) => {
      const selection = activeSelection;
      const lastSelection = previewSelection.currentTarget();
      if (
        !selection ||
        !activeTemplate ||
        !isInlineTextEditCandidate({
          selectionEnabled: isSelectionMode,
          kind: selection.kind,
          sectionId: selection.sectionId,
          fieldKey: selection.fieldKey,
          fieldPath: selection.fieldPath,
          // An older/stale selection without descendant metadata is not safe
          // to treat as a direct text field; fail closed until Preview sends
          // the complete descriptor again.
          descendantFieldCount: selection.descendantFields?.length ?? 1,
          isSection: selection.isSection,
        }) ||
        (selection.bindingState !== undefined &&
          selection.bindingState !== null &&
          selection.bindingState !== "cms-field") ||
        selection.sectionId !== message.sectionId ||
        selection.fieldKey !== message.fieldKey ||
        selection.fieldPath !== message.fieldPath ||
        lastSelection?.sectionId !== message.sectionId ||
        lastSelection.fieldKey !== message.fieldKey ||
        lastSelection.fieldPath !== message.fieldPath ||
        // The page's own sections, or one the shared layout renders: that one
        // is stored in the layout's Document, and `templateIdForSection`
        // below sends the write there, as it does for the Inspector.
        !(
          hasInlineTextDocumentTarget(
            message.sectionId,
            activeTemplate.document.sections.map((section) => section.id),
            activeRouteSections.map((section) => section.slotId),
          ) || sectionModel.sharedSectionIds.has(message.sectionId)
        )
      ) {
        return;
      }

      const key = contentKeyFor(
        templateIdForSection(message.sectionId) ?? activeTemplate.id,
        message.sectionId,
      );
      // Typing over text is an edit of the field only when the text was the
      // stored value. The preview checks this before an edit begins; it is
      // asked again here, against this editor's own copy of the field the
      // selection above names, because the stored value may have moved since
      // (another tab's save, a late message) and the preview may predate the
      // rule. `originalValue` is the preview's claim and only ever refuses:
      // what is written still goes through the server's authorization, field
      // validation and draft generation check. Nothing is written back to
      // the canvas: the preview already restored what the Theme rendered.
      //
      // "This editor's own copy" is the newest one it has accepted. A write's
      // answer reaches the accepted snapshot before its pending input is
      // dropped, while the editor context only catches up on the next render;
      // reading the context alone in between compares the page's text with
      // the copy from before that write. The snapshot is read only when it
      // is strictly newer (`newestAcceptedCopy`), so a later read of someone
      // else's change still refuses. The commit below is built on the same
      // copy, so it never carries the context's older values for the other
      // fields of the section.
      const currentProps = {
        ...acceptedSectionProps(message.sectionId),
        ...(pendingPropsMapRef.current.get(key)?.props ?? {}),
      };
      if (
        !inlineTextMatchesStoredValue(
          message.originalValue,
          getFieldPathValue(currentProps, message.fieldPath),
        )
      ) {
        setRefusedInlineText({
          id: ++inlineRefusalIdRef.current,
          sectionId: message.sectionId,
          fieldPath: message.fieldPath,
          value: message.value,
        });
        toast.info(INLINE_TEXT_NOT_SAVED_MESSAGE, {
          id: "inline-text-refused",
        });
        return;
      }
      setRefusedInlineText(null);

      // Keep the Inspector's content control aligned with the value just
      // written: waiting for the debounced save and refetch would otherwise
      // leave the right panel showing the previous value.
      setInlineTextCommit((current) => ({
        id: (current?.id ?? 0) + 1,
        sectionId: message.sectionId,
        fieldPath: message.fieldPath,
        value: message.value,
      }));
      // The commit the author asked for by finishing the edit is handed on
      // without counting as new input — that one, once. Anything else that
      // arrives, a repeat or a late one included, is input as usual.
      const requestedFinish = isRequestedInlineFinishCommit(
        inlineFinishRequestRef.current,
        message,
        previewKeyRef.current,
      );
      if (requestedFinish) inlineFinishRequestRef.current = null;
      requestedFinishCommitRef.current = requestedFinish;
      // C5: while the edit is open, the echo below is held, and this section
      // is rebuilt from what the editor holds when the edit ends.
      stepCanvasDeferral({
        type: "commit",
        sectionId: message.sectionId,
        scope: canvasScopeRef.current,
      });
      try {
        handleSectionPropsChange(
          message.sectionId,
          setFieldPathValue(currentProps, message.fieldPath, message.value),
          { inputFieldPath: message.fieldPath },
        );
      } finally {
        requestedFinishCommitRef.current = false;
      }
    };
    return () => {
      inlineTextCommitHandlerRef.current = () => {};
    };
  }, [
    acceptedSectionProps,
    activeSelection,
    activeTemplate,
    activeRouteSections,
    handleSectionPropsChange,
    isSelectionMode,
    sectionModel.sharedSectionIds,
    stepCanvasDeferral,
    templateIdForSection,
  ]);

  /**
   * Retires a section's history after something rewrote its stored props
   * without going through the history.
   *
   * Those entries hold the props as they were before an earlier edit, so
   * replaying one would put them back and discard the newer write.
   */
  const invalidateSectionHistory = useCallback(
    (sectionId: string) => {
      sectionHistoryEpochRef.current.set(
        sectionId,
        (sectionHistoryEpochRef.current.get(sectionId) ?? 0) + 1,
      );
      history.discardScope(sectionHistoryScope(sectionId));
    },
    [history],
  );
  /**
   * A write's own history recorder, bound to its section's history as it is
   * when the write is sent: recording nothing if that history was retired
   * before the write is confirmed (answered, read back, or resent).
   */
  const scopedRecorder = useCallback(
    (sectionId: string, record: (answeredDraftGeneration: unknown) => void) => {
      const epoch = sectionHistoryEpochRef.current.get(sectionId) ?? 0;
      return (answeredDraftGeneration: unknown) => {
        if ((sectionHistoryEpochRef.current.get(sectionId) ?? 0) !== epoch) {
          return;
        }
        record(answeredDraftGeneration);
      };
    },
    [],
  );

  const handleSwapSectionArrayItems = useCallback(
    async (
      sectionId: string,
      draggedFieldPath: string,
      targetFieldPath: string,
    ) => {
      if (isPageStandInId(sectionId)) return;
      // The basis, taken as the drop arrives (the shell is not told when a
      // drag starts): the latest accepted snapshot generation of the
      // section's document now. With none, for a document that exists, the
      // swap is not sent (the write's own check refuses it) and the section's
      // history is not retired for it.
      const templateIdAtDrop = templateIdForSection(sectionId);
      const presentationProof = templateIdAtDrop
        ? captureCurrentSectionPresentationProof(templateIdAtDrop, sectionId)
        : null;
      const basisAtDrop = templateIdAtDrop
        ? contentBasisFor(templateIdAtDrop)
        : undefined;
      const noBasisAtDrop =
        templateIdAtDrop !== null &&
        basisAtDrop === undefined &&
        routePathFromTemplatePlaceholder(templateIdAtDrop) === null;
      if (presentationProof && !noBasisAtDrop) {
        invalidateSectionHistory(sectionId);
      }
      if (!activeTemplate) return;
      // The section as this page shows it: a slot its source proves is one
      // even before anything is stored for it. Read only — the stored copy
      // below (`sectionPropsSnapshot`) stays what the write is based on.
      const section =
        sectionModel.bindings.get(sectionId)?.owner === "page"
          ? sectionModel.document.sections.find(
              (candidate) => candidate.id === sectionId,
            )
          : undefined;
      if (!section) {
        toast.error("Cannot reorder: the selected section is unavailable.");
        return;
      }

      const templateId = templateIdForSection(sectionId);
      if (!templateId) {
        toast.error("This page has no document to store this section in.");
        return;
      }
      // One entry per section (`contentKeyFor`), sent as the key's own.
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);
      const pendingProps = pendingPropsMapRef.current.get(key)?.props ?? {};
      const currentProps = { ...section.props, ...pendingProps };
      const arrayRoot = draggedFieldPath.split(".")[0]!;
      // A list nothing stores yet is on screen as the component's declared
      // defaults; the swap starts from those rows, with the ids the Inspector
      // keys their cards by and the server derives for them. Given once, here:
      // from then on the list is the author's copy and keeps these ids.
      const unstoredRows =
        currentProps[arrayRoot] === undefined
          ? declaredUnstoredListRows(effectiveThemeFiles, section, {
              fieldKey: arrayRoot,
              scope: { templateId, sectionId },
              selectionSourceFilePath:
                activeSelection?.sectionId === sectionId
                  ? activeSelection.sourceFilePath
                  : null,
            })
          : undefined;
      const startProps = unstoredRows
        ? { ...currentProps, [arrayRoot]: unstoredRows }
        : currentProps;
      const result = swapArrayItemsAtFieldPaths(
        startProps,
        draggedFieldPath,
        targetFieldPath,
      );
      // `currentProps` is what the swap was built on. Restored to anything
      // else (`fromAccepted`: a list behind the accepted copy), the canvas
      // is told the accepted copy with the pending fields on top instead.
      const restoreSelectionAndProps = (fromAccepted = false) => {
        postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
          type: "morph:storefront-preview-set-selection-field-path",
          sectionId,
          fieldPath: draggedFieldPath,
        });
        setActiveSelection((current) => {
          if (!current?.fieldPath) return current;
          if (
            current.fieldPath !== targetFieldPath &&
            !current.fieldPath.startsWith(`${targetFieldPath}.`)
          ) {
            return current;
          }
          return {
            ...current,
            fieldPath: `${draggedFieldPath}${current.fieldPath.slice(targetFieldPath.length)}`,
          };
        });
        if (fromAccepted) {
          reconcilePreviewSection(sectionId);
          return;
        }
        const rollbackProps = parsePreviewSectionProps(currentProps);
        if (rollbackProps) syncPreviewSectionProps(sectionId, rollbackProps);
      };
      if (!result.editable) {
        restoreSelectionAndProps();
        toast.warning(
          result.reason === "different-arrays"
            ? "Only items in the same data array can be reordered."
            : "This repeated item cannot be mapped to a safe array position.",
        );
        return;
      }

      const previewProps = parsePreviewSectionProps(result.value);
      if (!previewProps) {
        restoreSelectionAndProps();
        toast.error("Cannot reorder: the resulting section data is invalid.");
        return;
      }

      // The swap was built on the list as the context and the pending input
      // hold it. Behind the accepted copy (a write answered but not yet
      // rendered), its indices name other rows than the canvas showed, and
      // the list sent would bring back what that write changed: refused,
      // nothing sent, the list shown again as accepted. Before the timer
      // below is touched, so other pending fields still go out on their own.
      const behind = listBehindAccepted(
        sectionId,
        arrayRoot,
        currentProps[arrayRoot],
      );
      if (behind) {
        restoreSelectionAndProps(true);
        listResetEpochRef.current += 1;
        setListReset({
          templateId,
          sectionId,
          fieldPath: arrayRoot,
          value: behind.accepted,
          epoch: listResetEpochRef.current,
        });
        toast.warning(LIST_BEHIND_MESSAGE, { id: "list-behind-accepted" });
        return;
      }

      const existingTimer = pendingPropsTimersRef.current.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
        pendingPropsTimersRef.current.delete(key);
      }
      const generation =
        selectedFieldBaseline(sectionId, draggedFieldPath)?.sourceGeneration ??
        selectedFieldBaseline(
          sectionId,
          activeSelection?.fieldPath ?? arrayRoot,
        )?.sourceGeneration;
      const priorPending = pendingPropsMapRef.current.get(key);
      if (
        !generation ||
        generation !== currentContentSourceGeneration() ||
        fieldsNeedingReselection(
          priorPending ?? { sectionId, props: {}, fields: {} },
          generation,
        ).some((path) => path === arrayRoot || path.startsWith(`${arrayRoot}.`))
      ) {
        restoreSelectionAndProps();
        toast.error(RESELECT_CONTENT_MESSAGE, {
          id: "selection-source-conflict",
        });
        return;
      }
      // The list the two rows belong to (a nested list's own path).
      const listPath = parseArrayItemFieldPath(draggedFieldPath)!.arrayPath;
      const reorderPending = stageContentFields({
        pending: priorPending,
        sectionId,
        stored: sectionPropsSnapshot(sectionId),
        next: { [arrayRoot]: result.value[arrayRoot] },
        // One structural change to the list, not an edit of each moved row.
        // Staged leaf by leaf, every field of a moved row would record the
        // row now at its index — the other one in the stored copy — and the
        // write would be refused as made on rows that moved. The rows that
        // hold the list (a nested list's parent rows) are still checked.
        inputPath: listPath,
        routePath: routePathForTemplate(templateId),
        sourceForPath: () => generation,
        // Taken as the drop arrived, never re-read here.
        basisDraftGeneration: basisAtDrop,
      });
      if (!reorderPending) return;
      const stagedReorder = presentationProof
        ? { ...reorderPending, presentationProof }
        : { ...reorderPending, presentationBlocked: true };
      if (!pendingPropsBaselineRef.current.has(key)) {
        pendingPropsBaselineRef.current.set(key, { ...section.props });
      }
      pendingPropsMapRef.current.set(key, stagedReorder);
      if (!presentationProof) {
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        return;
      }
      syncPreviewSectionProps(sectionId, previewProps);
      setActiveSelection((current) => {
        if (!current?.fieldPath) return current;
        if (
          current.fieldPath !== draggedFieldPath &&
          !current.fieldPath.startsWith(`${draggedFieldPath}.`)
        ) {
          return current;
        }
        return {
          ...current,
          fieldPath: `${targetFieldPath}${current.fieldPath.slice(draggedFieldPath.length)}`,
        };
      });

      // An earlier unanswered write of this section, if any: only one this send
      // leaves behind says the swap itself went out and got no answer.
      const unansweredBefore = unconfirmedContentRef.current.get(key);
      // The drag's own entry, recorded once its write is answered, or, if
      // that answer is lost, once a read-back finds it landed or its resend
      // is answered: the same entry either way (`recordAnswered`).
      const recordReorder = (answeredDraftGeneration: unknown) => {
        // Reversing a swap is the same swap again, so both directions write the
        // props the other one started from. A list nothing stored before the
        // drag is undone by storing nothing again: writing its drawn rows back
        // would look the same but pin the component's defaults in the
        // Document, where a later change to the Theme's defaults no longer
        // reaches them. The removal is the "Use code default" write.
        //
        // Both directions are history runs of their own, as #388's content
        // replays are: one awaited write each, checked against the draft
        // generation answered for the step it reverses or re-applies
        // (`historyStepBasis`), recording nothing new. A replay is staged on
        // the stored copy held when it runs (`storedSectionPropsRef`), never
        // on this render's, and as one change to the list, like the drag.
        const entryId = history.record(
          fenceSectionHistory(sectionId, templateId, {
            label: "Reorder · item",
            undo: unstoredRows
              ? async (attempt) => {
                  const reset = await handleResetContentFields(
                    sectionId,
                    [arrayRoot],
                    {
                      recordHistory: false,
                      historyGeneration: generation,
                      basisDraftGeneration: historyStepBasis(attempt),
                      attempt,
                    },
                  );
                  // Refused, or not sent: the entry stays where it is.
                  if (!reset.success) {
                    throw reset.message
                      ? new Error(reset.message)
                      : sourceSelectionFailure();
                  }
                }
              : (attempt) =>
                  handleSectionPropsChange(
                    sectionId,
                    { [arrayRoot]: startProps[arrayRoot] },
                    {
                      historySourceGeneration: generation,
                      historyAttempt: attempt,
                      inputFieldPath: listPath,
                    },
                  ),
            redo: (attempt) =>
              handleSectionPropsChange(
                sectionId,
                { [arrayRoot]: result.value[arrayRoot] },
                {
                  historySourceGeneration: generation,
                  historyAttempt: attempt,
                  inputFieldPath: listPath,
                },
              ),
          }),
        );
        // The undo goes onto the copy the drag's write was answered with; an
        // answer that reports none leaves it no basis, so that undo refuses.
        setHistoryStepBasis(entryId, "undo", answeredDraftGeneration);
      };
      try {
        await commitSectionPending(
          keyTemplateId,
          key,
          false,
          false,
          undefined,
          scopedRecorder(sectionId, recordReorder),
          "structural",
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === PREVIEW_PRESENTATION_SYNCING_MESSAGE
        ) {
          toast.warning(presentationHoldMessage(), {
            id: "preview-presentation-syncing",
          });
          return;
        }
        // Not sent for want of a basis: the swap is kept, pending and on the
        // canvas, as not saved (Out of date), for the author's "Load latest,
        // keep mine". Nothing was answered, so there is nothing to roll back.
        if (isMissingBasisFailure(error)) return;
        // Sent, and no answer: the swap may have landed. It stays pending and
        // on the canvas like any content write, so "Try again" asks the server
        // first and sends it once more only if it did not land. Dropping it
        // here left nothing to send, and the swap was lost while the editor
        // read as saved. A refusal is an answer, and is rolled back below.
        const unanswered = unconfirmedContentRef.current.get(key);
        if (
          unanswered &&
          unanswered !== unansweredBefore &&
          pendingPropsMapRef.current.get(key) === stagedReorder
        ) {
          return;
        }
        const hiddenBefore = previewSectionIsHidden(sectionId);
        if (pendingPropsMapRef.current.get(key) === stagedReorder) {
          if (priorPending) pendingPropsMapRef.current.set(key, priorPending);
          else pendingPropsMapRef.current.delete(key);
        }
        restoreSelectionAndProps();
        reconcileAfterRemoval(sectionId, reorderPending, hiddenBefore);
      }
    },
    [
      history,
      handleSectionPropsChange,
      handleResetContentFields,
      invalidateSectionHistory,
      commitSectionPending,
      previewSectionIsHidden,
      reconcileAfterRemoval,
      reconcilePreviewSection,
      listBehindAccepted,
      activeTemplate,
      enqueueTemplateMutation,
      syncPreviewSectionProps,
      routePathForTemplate,
      sectionModel,
      templateIdForSection,
      updatePropsMutation,
      selectedFieldBaseline,
      sectionPropsSnapshot,
      activeSelection?.fieldPath,
      activeSelection?.sectionId,
      activeSelection?.sourceFilePath,
      currentContentSourceGeneration,
      effectiveThemeFiles,
      historyStepBasis,
      setHistoryStepBasis,
      contentBasisFor,
      contentKeyFor,
      captureCurrentSectionPresentationProof,
    ],
  );

  useEffect(() => {
    arrayItemReorderHandlerRef.current = (
      sectionId,
      draggedFieldPath,
      targetFieldPath,
    ) => {
      void handleSwapSectionArrayItems(
        sectionId,
        draggedFieldPath,
        targetFieldPath,
      );
    };
  }, [handleSwapSectionArrayItems]);

  const handleSectionToggleEnabled = useCallback(
    async (sectionId: string, enabled: boolean) => {
      // A page stand-in is not a section: there is nothing to hide or show.
      if (isPageStandInId(sectionId)) return;
      // The basis, taken at the click: the latest accepted snapshot
      // generation of the section's document now.
      const templateIdAtClick = templateIdForSection(sectionId);
      const presentationProof = templateIdAtClick
        ? captureCurrentSectionPresentationProof(templateIdAtClick, sectionId)
        : null;
      const basisAtClick = templateIdAtClick
        ? contentBasisFor(templateIdAtClick)
        : undefined;
      // Everything below is checked before the history is retired or the
      // canvas is told anything (#391 review P2).
      //
      // An Undo / Redo of this section still out, or held unanswered with
      // the run it completes: retiring the section's history now would
      // delete that run, and it could land with the history unmoved.
      if (templateIdAtClick) {
        const heldKey = contentKeyFor(templateIdAtClick, sectionId);
        if (
          replayingSectionsRef.current.has(sectionId) ||
          (unconfirmedContentRef.current.has(heldKey) &&
            unconfirmedResetLinksRef.current.get(heldKey)?.kind === "history")
        ) {
          toast.error(HISTORY_RUN_PENDING_MESSAGE, {
            id: "history-run-pending",
          });
          return;
        }
      }
      const generation = freshContentSelectionGeneration();
      if (
        generation === null ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        generation !== currentContentSourceGeneration()
      ) {
        toast.error(RESELECT_CONTENT_MESSAGE, {
          id: "selection-source-conflict",
        });
        return;
      }
      // With no basis, for a document that exists: not sent (the write's own
      // check refuses it, and keeps the toggle as not saved), and neither the
      // history nor the canvas is changed for it.
      const noBasisAtClick =
        templateIdAtClick !== null &&
        basisAtClick === undefined &&
        routePathFromTemplatePlaceholder(templateIdAtClick) === null;
      const templateId = templateIdAtClick;
      if (!templateId) {
        // Nothing stores it, so nothing holds an intent: the canvas toggles.
        if (!noBasisAtClick) invalidateSectionHistory(sectionId);
        syncPreviewSectionProps(sectionId, undefined, enabled);
        return;
      }
      if (!presentationProof) {
        const key = contentKeyFor(templateId, sectionId);
        const blockedToggle = stageContentFields({
          pending: pendingPropsMapRef.current.get(key),
          sectionId,
          stored: { ...sectionPropsSnapshot(sectionId), enabled: !enabled },
          next: { enabled },
          routePath: routePathForTemplate(templateId),
          sourceForPath: () => generation,
          basisDraftGeneration: basisAtClick,
        });
        if (blockedToggle) {
          if (!pendingPropsBaselineRef.current.has(key)) {
            pendingPropsBaselineRef.current.set(
              key,
              sectionPropsSnapshot(sectionId),
            );
          }
          pendingPropsMapRef.current.set(key, {
            ...blockedToggle,
            presentationBlocked: true,
          });
        }
        toast.warning(presentationHoldMessage(), {
          id: "preview-presentation-syncing",
        });
        return;
      }
      // One entry per section (`contentKeyFor`), sent as the key's own.
      const key = contentKeyFor(templateId, sectionId);
      const keyTemplateId = key.slice(0, key.length - sectionId.length - 1);

      const existingTimer = pendingPropsTimersRef.current.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
        pendingPropsTimersRef.current.delete(key);
      }

      const togglePending = stageContentFields({
        pending: pendingPropsMapRef.current.get(key),
        sectionId,
        stored: { ...sectionPropsSnapshot(sectionId), enabled: !enabled },
        next: { enabled },
        routePath: routePathForTemplate(templateId),
        sourceForPath: () => generation,
        // Taken at the click, never re-read here.
        basisDraftGeneration: basisAtClick,
      });
      // A press that changes nothing the editor holds (the section already
      // held so, as while an unanswered Hide is out) retires nothing: the
      // history of a write that may have landed stays.
      if (
        !togglePending ||
        togglePending === pendingPropsMapRef.current.get(key)
      ) {
        reconcilePreviewSection(sectionId);
        return;
      }
      if (!noBasisAtClick) invalidateSectionHistory(sectionId);
      if (!pendingPropsBaselineRef.current.has(key)) {
        pendingPropsBaselineRef.current.set(
          key,
          sectionPropsSnapshot(sectionId),
        );
      }
      pendingPropsMapRef.current.set(key, {
        ...togglePending,
        presentationProof,
      });
      // 1. Instant 0ms visual toggle on canvas, posted once this toggle is
      // the intent the editor holds and before anything is awaited: a hide as
      // `{ enabled: false }`, a show with the section's values in the same
      // message (`reconcilePreviewSection`). Not for a toggle with no basis:
      // it is refused below before anything is sent, and stays as not saved.
      if (!noBasisAtClick) reconcilePreviewSection(sectionId);

      // The toggle's own entry, recorded once its write is answered, or, if
      // that answer is lost, once a read-back finds it landed or its resend
      // is answered: the same entry either way (`recordAnswered`).
      const recordToggle = (answeredDraftGeneration: unknown) => {
        // Undo and Redo are history runs of their own, as #388's content
        // replays are (`replaySectionProps`): one awaited write each, carrying
        // only `enabled`, sent after any input of the section still pending
        // and refused if that input recorded a newer step; checked against the
        // draft generation answered for the step it reverses or re-applies
        // (`historyStepBasis`), never the copy held now; recording nothing new;
        // and, unanswered, held with its run and decided by its own read-back.
        // The preview is told the visibility once the write is answered.
        const entryId = history.record(
          fenceSectionHistory(sectionId, templateId, {
            label: enabled ? "Show section" : "Hide section",
            undo: (attempt) =>
              handleSectionPropsChange(
                sectionId,
                { enabled: !enabled },
                {
                  historySourceGeneration: generation,
                  historyAttempt: attempt,
                },
              ),
            redo: (attempt) =>
              handleSectionPropsChange(
                sectionId,
                { enabled },
                {
                  historySourceGeneration: generation,
                  historyAttempt: attempt,
                },
              ),
          }),
        );
        // The undo goes onto the copy the toggle's write was answered with; an
        // answer that reports none leaves it no basis, so that undo refuses.
        setHistoryStepBasis(entryId, "undo", answeredDraftGeneration);
      };
      try {
        await commitSectionPending(
          keyTemplateId,
          key,
          false,
          false,
          undefined,
          scopedRecorder(sectionId, recordToggle),
          "structural",
        );
      } catch {
        return;
      }
    },
    [
      history,
      handleSectionPropsChange,
      setHistoryStepBasis,
      invalidateSectionHistory,
      sectionPropsSnapshot,
      commitSectionPending,
      activeTemplate,
      enqueueTemplateMutation,
      syncPreviewSectionProps,
      routePathForTemplate,
      templateIdForSection,
      updatePropsMutation,
      currentContentSourceGeneration,
      freshContentSelectionGeneration,
      reconcilePreviewSection,
      contentBasisFor,
      contentKeyFor,
      captureCurrentSectionPresentationProof,
    ],
  );

  /**
   * Stores the author's own name for one section placement.
   *
   * Not a props write: a name is not content, so it needs none of the field
   * validation that path performs — and it must not land in `props`, which is
   * spread into the component and travels to every visitor. It goes through
   * the same template queue so it takes its turn behind a pending content
   * edit rather than racing it for the draft generation.
   */
  /**
   * After a structural write was refused because the document moved: loads
   * the document as it is now, and makes its draft generation the one this
   * tab writes against next — so the author's next press is judged against
   * what they can now see, rather than refused for the same reason forever.
   *
   * Only while nothing of this document is pending: pending content carries
   * edits made against the older version and goes through its own rebase
   * ("Load latest, keep mine"), which takes the generation itself.
   */
  const adoptLatestDocument = useCallback(
    async (requestedTemplateId: string) => {
      const templateId =
        routeTemplateIdsRef.current.get(requestedTemplateId) ??
        requestedTemplateId;
      const fresh = await queryClient.fetchQuery({
        ...storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ),
        staleTime: 0,
      });
      if (!fresh.success) return;
      const template = fresh.data.templates.find(
        (entry) => entry.id === templateId,
      );
      if (typeof template?.draftGeneration !== "number") return;
      const pendingHere = Array.from(pendingPropsMapRef.current.keys()).some(
        (key) =>
          key.startsWith(`${templateId}:`) ||
          key.startsWith(`${requestedTemplateId}:`),
      );
      if (pendingHere) return;
      templateDraftGenerationRef.current.set(
        templateId,
        template.draftGeneration,
      );
    },
    [context.storefront.id, context.theme.id, queryClient],
  );

  const hasUnconfirmedContentForList = useCallback(
    (templateId: string, sectionId: string, fieldPath: string) =>
      hasUnconfirmedListWrite({
        entries: unconfirmedContentRef.current,
        sectionId,
        fieldPath,
        templateId,
        templateIdForKey: templateIdOfPendingContentKey,
        sameTemplateOwner,
      }),
    [sameTemplateOwner],
  );
  const hasSavedListChange = (
    target: NonNullable<typeof discardDialogTarget>,
  ) =>
    Object.entries(savedListChanges).some(([key, paths]) => {
      const templateId = templateIdOfPendingContentKey(key, target.sectionId);
      return (
        templateId !== null &&
        sameTemplateOwner(templateId, target.templateId) &&
        paths.includes(target.fieldPath)
      );
    });

  /**
   * Which held lists have a discard control of their own, decided as the
   * Content panel decides whether to draw one: a declared array field of a
   * section stored in this page's document and not hidden. The declaration is
   * read the way the Inspector reads it (`resolveSectionContentDeclaration`),
   * cached per file list.
   */
  const declarationCache = useMemo(
    () =>
      new Map<
        string,
        {
          declaration: ReturnType<typeof resolveSectionContentDeclaration>;
          propsSetInCode: SlotPropsSetInCode;
        }
      >(),
    [effectiveThemeFiles],
  );
  const activeDocumentSections =
    (
      routeBackedContext.templates.find(
        (template) => template.id === activeTemplate?.id,
      ) ?? activeTemplate
    )?.document.sections ?? [];
  const sectionLabel = (sectionId: string) =>
    activeDocumentSections.find((section) => section.id === sectionId)?.name ||
    sectionId;
  /**
   * Whether a held section is this page's: the document this page binds the
   * section id to (its route document, or a layout document it renders) is
   * the held entry's document. Section ids are unique only within a document.
   */
  const listOwnedHere: HeldSectionOwnedHere = (entry) => {
    const here = templateIdForSection(entry.sectionId);
    return (
      here !== null &&
      sameSectionTarget(entry, { templateId: here, sectionId: entry.sectionId })
    );
  };
  const listDiscardControl: ListDiscardControl = (
    templateId,
    sectionId,
    fieldPath,
  ) => {
    // The copy the Content panel reads the section from: none here means the
    // panel is in source mode.
    const section = activeDocumentSections.find(
      (candidate) => candidate.id === sectionId,
    );
    let cached: ReturnType<typeof declarationCache.get> = undefined;
    if (section) {
      const cacheKey = `${section.type}\u0000${section.componentRef ?? ""}\u0000${activeThemeRoute?.sourcePath ?? ""}\u0000${sectionId}`;
      cached = declarationCache.get(cacheKey);
      if (!cached) {
        const componentFile = getComponentFilePath(
          section.type,
          effectiveThemeFiles,
          section.componentRef ?? undefined,
        );
        cached = {
          declaration: resolveSectionContentDeclaration(effectiveThemeFiles, {
            componentRef: section.componentRef,
            componentPath: componentFile,
            sectionComponentPath: componentFile,
          }),
          // What the page's code sets of this section, read as the panel
          // reads it (`slotPropsSetInCode`).
          propsSetInCode: slotPropsSetInCode(
            effectiveThemeFiles,
            activeThemeRoute?.sourcePath ?? null,
            sectionId,
          ),
        };
        declarationCache.set(cacheKey, cached);
      }
    }
    // The panel's own rule, every check in it (`listOwnDiscardLabel`, Task
    // 41 R2-2/R3-2): this page's section, not hidden, stored, a declared
    // list with a resolved row shape that the page's code does not set. The
    // panel draws this control for a held list whatever the selection, so
    // null here is exactly where "Discard mine…" is the way out instead.
    return listOwnDiscardLabel({
      contentStore: section ? "document" : "source",
      fields: cached?.declaration.capability?.fields ?? {},
      propsSetInCode: cached?.propsSetInCode ?? null,
      fieldPath,
      ownedHere: listOwnedHere({ templateId, sectionId }),
      sectionHidden: section?.enabled === false,
    });
  };
  listDiscardControlRef.current = listDiscardControl;
  listOwnedHereRef.current = listOwnedHere;
  sectionLabelRef.current = sectionLabel;

  /** The held list conflicts "Discard mine…" is offered for. */
  const genericListConflictKeys = genericListConflictKeysOf(
    listConflicts,
    listDiscardControl,
    listOwnedHere,
  );
  const sectionDiscardScopes = genericListConflictKeys.flatMap((key) => {
    const entry = listConflicts[key];
    if (!entry) return [];
    const pending = pendingPropsMapRef.current.get(key);
    const fields = pending
      ? [
          ...new Set(
            [
              ...(pending.fields
                ? Object.keys(pending.fields)
                : Object.keys(pending.props)),
              ...(pending.listActionPaths ?? []),
              ...(pending.resetProps ?? []),
            ].map((path) => path.split(".")[0] ?? path),
          ),
        ]
      : [];
    return [
      {
        key,
        templateId: entry.templateId,
        sectionId: entry.sectionId,
        sectionLabel: sectionLabel(entry.sectionId),
        lists: entry.lists,
        fields,
      },
    ];
  });
  const sameSectionOf = (
    key: string,
    sectionId: string,
    templateId: string,
  ) => {
    const keyTemplateId = templateIdOfPendingContentKey(key, sectionId);
    return keyTemplateId !== null && sameTemplateOwner(keyTemplateId, templateId);
  };
  const sectionDiscardHasUnconfirmedWrite = sectionDiscardScopes.some((scope) =>
    Array.from(unconfirmedContentRef.current).some(
      ([key, entry]) =>
        entry.sectionId === scope.sectionId &&
        sameSectionOf(key, scope.sectionId, scope.templateId),
    ),
  );
  const sectionDiscardHasSavedChange = sectionDiscardScopes.some((scope) =>
    Object.entries(savedListChanges).some(
      ([key, paths]) =>
        paths.length > 0 &&
        sameSectionOf(key, scope.sectionId, scope.templateId),
    ),
  );

  /**
   * "Discard mine": discards every unsaved change of the sections whose held
   * list has no discard of its own, and loads the latest version — only once
   * the author has confirmed it in the dialog that names what goes.
   *
   * The whole section's unsaved content goes, not only the list: there is no
   * list-only discard for it, and what is left would be an edit made against
   * a version the author no longer sees. The Inspector's own copy is reset
   * with it (`contentResetEpoch`), so nothing typed before is sent again.
   * Sections whose lists have their own discard keep theirs.
   */
  const discardSectionConflicts = useCallback(async () => {
    const keys = genericListConflictKeysOf(
      listConflictsRef.current,
      listDiscardControlRef.current,
      listOwnedHereRef.current,
    );
    const entries = keys.flatMap((key) => {
      const entry = listConflictsRef.current[key];
      return entry ? [[key, entry] as const] : [];
    });
    if (discardingRef.current) return;
    // Refused with its reason, never silently (Task 41 R2-6).
    if (entries.length === 0) {
      toast.error(
        "Nothing here is held by a list both writers changed any more, so nothing was discarded.",
      );
      setSectionDiscardOpen(false);
      return;
    }
    // An unanswered write of one of these sections decides first.
    const unanswered = entries.some(([, entry]) =>
      Array.from(unconfirmedContentRef.current).some(([key, sent]) =>
        sameSectionTarget(
          {
            templateId:
              templateIdOfPendingContentKey(key, sent.sectionId) ?? key,
            sectionId: sent.sectionId,
          },
          entry,
        ),
      ),
    );
    if (unanswered) {
      toast.error(
        "A save of this section has not been answered yet, so nothing was discarded. Use Try again to check it first.",
      );
      return;
    }
    // What the author confirmed discarding, as it stood when they did. Every
    // edit stores a new draft object, so one that differs after the wait is
    // an edit made while the latest version was loading — not part of what
    // was confirmed, and not to be dropped with it.
    const confirmed = new Map(
      entries.map(([key]) => [key, pendingPropsMapRef.current.get(key)]),
    );
    discardingRef.current = true;
    setDiscarding(true);
    // The latest version is read first. If it cannot be, nothing is
    // discarded: dropping the draft without the version that replaces it
    // would lose the author's work and leave them where they were.
    const fresh = await queryClient
      .fetchQuery({
        ...storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ),
        staleTime: 0,
      })
      .catch(() => null)
      .finally(() => {
        discardingRef.current = false;
        setDiscarding(false);
      });
    if (!fresh?.success) {
      toast.error(
        "The latest version could not be loaded, so nothing was discarded. Try again.",
      );
      setSectionDiscardOpen(false);
      return;
    }
    const editedMeanwhile = [...confirmed].some(
      ([key, draft]) => pendingPropsMapRef.current.get(key) !== draft,
    );
    if (editedMeanwhile) {
      toast.error(
        "You edited this section while the latest version was loading, so nothing was discarded. Choose Discard mine again to discard your changes as they are now.",
      );
      setSectionDiscardOpen(false);
      return;
    }
    // Still what was confirmed: each section is still held by its conflict
    // (Task 41 R2-7).
    if (entries.some(([key]) => !(key in listConflictsRef.current))) {
      toast.error(
        "This section is no longer held by a list conflict, so nothing was discarded.",
      );
      setSectionDiscardOpen(false);
      return;
    }

    const discarded = new Set(entries.map(([key]) => key));
    const hiddenBefore = new Map(
      entries.map(([key, entry]) => [
        key,
        previewSectionIsHidden(entry.sectionId),
      ]),
    );
    // The version just read is the one the discard leaves, so it becomes the
    // accepted copy before the preview is told about it — as every other
    // read does.
    acceptReadTemplates(fresh.data.templates);
    for (const key of discarded) {
      pendingPropsMapRef.current.delete(key);
      pendingPropsBaselineRef.current.delete(key);
      // Nothing of the section is held unanswered here (checked above);
      // a basis left from an ended write goes too (R4-1).
      releaseUnheldBasis(
        unconfirmedBasesRef.current,
        key,
        unconfirmedContentRef.current.get(key),
      );
    }
    // The discarded draft may have held a hide: the preview is told the
    // visibility the latest version leaves.
    for (const [key, entry] of entries) {
      reconcileAfterRemoval(
        entry.sectionId,
        confirmed.get(key),
        hiddenBefore.get(key),
      );
    }
    // Current at once, as `markResetMoved` writes it: a step that reads the
    // held conflicts before the next render does not see the discarded ones.
    const remainingConflicts = { ...contentConflictsRef.current };
    for (const key of discarded) delete remainingConflicts[key];
    contentConflictsRef.current = remainingConflicts;
    setContentConflicts((current) => {
      const next = { ...current };
      for (const key of discarded) delete next[key];
      return next;
    });
    setListConflicts((current) => {
      const next = { ...current };
      for (const key of discarded) delete next[key];
      return next;
    });
    setSavedListChanges((current) => {
      const next: Record<string, string[]> = {};
      for (const [key, paths] of Object.entries(current)) {
        const sameSection = entries.some(([, entry]) => {
          const keyTemplateId = templateIdOfPendingContentKey(
            key,
            entry.sectionId,
          );
          return (
            keyTemplateId !== null &&
            sameTemplateOwner(keyTemplateId, entry.templateId)
          );
        });
        if (!sameSection) next[key] = paths;
      }
      return next;
    });
    setSectionDiscardOpen(false);
    // Edits from here on are made against the version just loaded.
    for (const requestedTemplateId of new Set(
      entries.map(([, entry]) => entry.templateId),
    )) {
      const templateId =
        routeTemplateIdsRef.current.get(requestedTemplateId) ??
        requestedTemplateId;
      const template = fresh.data.templates.find(
        (entry) => entry.id === templateId,
      );
      if (typeof template?.draftGeneration === "number") {
        templateDraftGenerationRef.current.set(
          templateId,
          template.draftGeneration,
        );
      }
    }
    setContentResetEpoch((epoch) => epoch + 1);
  }, [
    acceptReadTemplates,
    context.storefront.id,
    context.theme.id,
    previewSectionIsHidden,
    queryClient,
    reconcileAfterRemoval,
    sameSectionTarget,
    sameTemplateOwner,
  ]);

  /**
   * Opens the list-only discard for the section the Content panel shows: the
   * section of this page's document, never a same-id section of another page
   * (section ids are unique only within a document; Task 41 R2-1).
   */
  const openListDiscard = useCallback(
    (sectionId: string, fieldPath: string) => {
      if (discardingRef.current) return;
      const here = templateIdForSection(sectionId);
      if (!here) return;
      const conflict = Object.entries(listConflictsRef.current).find(
        ([, entry]) =>
          entry.lists.includes(fieldPath) &&
          sameSectionTarget(entry, { templateId: here, sectionId }),
      );
      if (!conflict) return;
      const [key, entry] = conflict;
      setDiscardDialogTarget({
        key,
        templateId: entry.templateId,
        sectionId,
        fieldPath,
      });
    },
    [sameSectionTarget, templateIdForSection],
  );

  // Applied only to this page's section of that id, as a list reset is (R2-1).
  const inspectorHistoryAnswered = useMemo<InspectorHistoryAnswered | null>(
    () => {
      if (!historyAnswered) return null;
      const here = templateIdForSection(historyAnswered.sectionId);
      return {
        sectionId: historyAnswered.sectionId,
        keys: historyAnswered.keys,
        epoch: historyAnswered.epoch,
        ownedHere:
          here !== null &&
          sameSectionTarget(historyAnswered, {
            templateId: here,
            sectionId: historyAnswered.sectionId,
          }),
      };
    },
    [historyAnswered, sameSectionTarget, templateIdForSection],
  );

  const acknowledgeListReset = useCallback((epoch: number) => {
    setListReset((current) => (current?.epoch === epoch ? null : current));
  }, []);

  /** Load the latest Document and discard only the confirmed list path. */
  const discardListConflict = useCallback(async () => {
    const target = discardDialogTarget;
    if (!target || discardingRef.current) return;
    const conflict = listConflictsRef.current[target.key];
    const confirmed = pendingPropsMapRef.current.get(target.key);
    // Refused with its reason, never silently (Task 41 R2-6).
    if (!conflict?.lists.includes(target.fieldPath) || !confirmed) {
      toast.error(
        "This list is no longer held by a conflict, so nothing was discarded.",
      );
      setDiscardDialogTarget(null);
      return;
    }
    if (
      hasUnconfirmedContentForList(
        target.templateId,
        target.sectionId,
        target.fieldPath,
      )
    ) {
      toast.error(
        "A save of this list has not been answered yet, so nothing was discarded. Use Try again to check it first.",
      );
      return;
    }
    const ownerId = routeTemplateIdsRef.current.get(target.templateId) ?? target.templateId;

    discardingRef.current = true;
    setDiscarding(true);
    const fresh = await queryClient
      .fetchQuery({
        ...storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ),
        staleTime: 0,
      })
      .catch(() => null)
      .finally(() => {
        discardingRef.current = false;
        setDiscarding(false);
      });
    if (!fresh?.success) {
      toast.error(
        "The latest version could not be loaded, so nothing was discarded. Try again.",
      );
      setDiscardDialogTarget(null);
      return;
    }
    if (pendingPropsMapRef.current.get(target.key) !== confirmed) {
      toast.error(
        "You edited this list while the latest version was loading, so nothing was discarded. Confirm the discard again for the current list.",
      );
      setDiscardDialogTarget(null);
      return;
    }
    // Still what was confirmed: the list is still held by its conflict
    // (Task 41 R2-7).
    if (!listConflictsRef.current[target.key]?.lists.includes(target.fieldPath)) {
      toast.error(
        "This list is no longer held by a conflict, so nothing was discarded.",
      );
      setDiscardDialogTarget(null);
      return;
    }

    const routePath =
      routePathFromTemplatePlaceholder(target.templateId) ??
      confirmed.routePath ??
      null;
    const template =
      fresh.data.templates.find((candidate) => candidate.id === ownerId) ??
      (routePath === null
        ? undefined
        : fresh.data.templates.find(
            (candidate) => candidate.routePath === routePath,
          ));
    const section = template?.document.sections.find(
      (candidate) => candidate.id === target.sectionId,
    );
    if (!template || !section) {
      toast.error(
        "The latest list could not be found, so nothing was discarded. Try again.",
      );
      setDiscardDialogTarget(null);
      return;
    }
    if (routePath !== null && target.templateId !== template.id) {
      routeTemplateIdsRef.current.set(target.templateId, template.id);
    }
    const incoming = (section.props as Record<string, unknown>) ?? {};
    const result = discardPendingContentPath({
      entry: confirmed,
      baseline: pendingPropsBaselineRef.current.get(target.key),
      incoming,
      fieldPath: target.fieldPath,
    });
    acceptReadTemplates(fresh.data.templates);
    if (result.pending) {
      pendingPropsMapRef.current.set(target.key, result.pending);
      pendingPropsBaselineRef.current.set(target.key, result.baseline);
    } else {
      pendingPropsMapRef.current.delete(target.key);
      pendingPropsBaselineRef.current.delete(target.key);
    }
    // Nothing of the list is held unanswered here (checked above); a basis
    // left from an ended write of the section goes too (R4-1).
    releaseUnheldBasis(
      unconfirmedBasesRef.current,
      target.key,
      unconfirmedContentRef.current.get(target.key),
    );
    setListConflicts((current) => {
      const existing = current[target.key];
      if (!existing) return current;
      const lists = existing.lists.filter((path) => path !== target.fieldPath);
      const next = { ...current };
      if (lists.length > 0) next[target.key] = { ...existing, lists };
      else delete next[target.key];
      return next;
    });
    if (!result.pending) {
      // Current at once, as `markResetMoved` writes it.
      if (target.key in contentConflictsRef.current) {
        const remaining = { ...contentConflictsRef.current };
        delete remaining[target.key];
        contentConflictsRef.current = remaining;
      }
      setContentConflicts((current) => {
        if (!(target.key in current)) return current;
        const next = { ...current };
        delete next[target.key];
        return next;
      });
    }
    setSavedListChanges((current) => {
      const next: Record<string, string[]> = {};
      for (const [key, paths] of Object.entries(current)) {
        const templateId = templateIdOfPendingContentKey(key, target.sectionId);
        const kept =
          templateId !== null &&
          sameTemplateOwner(templateId, target.templateId)
            ? paths.filter((path) => path !== target.fieldPath)
            : paths;
        if (kept.length > 0) next[key] = kept;
      }
      return next;
    });
    if (typeof template.draftGeneration === "number") {
      templateDraftGenerationRef.current.set(
        template.id,
        template.draftGeneration,
      );
    }
    listResetEpochRef.current += 1;
    setListReset({
      templateId: template.id,
      sectionId: target.sectionId,
      fieldPath: target.fieldPath,
      // A path, not a top-level key: a nested list resets to its own value.
      value: discardedListValue(incoming, target.fieldPath),
      epoch: listResetEpochRef.current,
    });
    // The confirmed read is now the preview's accepted copy too. Reconcile
    // through the shared visibility-aware poster so a hidden section carries
    // no values and a shown section displays the latest list plus any sibling
    // pending fields retained by the path-scoped discard.
    reconcilePreviewSection(target.sectionId);
    setDiscardDialogTarget(null);
  }, [
    acceptReadTemplates,
    context.storefront.id,
    context.theme.id,
    discardDialogTarget,
    queryClient,
    hasUnconfirmedContentForList,
    reconcilePreviewSection,
    sameTemplateOwner,
  ]);

  const handleRenameSection = useCallback(
    async (sectionId: string, name: string | null) => {
      if (isPageStandInId(sectionId)) {
        throw new Error("No template owns this section.");
      }
      // The binding, not the active template: on a page whose document is not
      // created yet that is a placeholder, and the queue creates it first.
      const boundTemplateId = sectionModel.bindings.get(sectionId)?.templateId;
      if (!boundTemplateId) throw new Error("No template owns this section.");
      await flushTemplatePendingProps(boundTemplateId);
      const result = await enqueueTemplateMutation(
        boundTemplateId,
        (generation, templateId) =>
          renameStorefrontThemeSection({
            data: {
              storefrontId: context.storefront.id,
              themeId: context.theme.id,
              templateId,
              sectionId,
              name,
              expectedDraftGeneration: generation,
            },
          }),
      );
      if (result && !result.success) {
        if ((result as { error?: string }).error === TEMPLATE_DRAFT_CONFLICT) {
          await adoptLatestDocument(boundTemplateId);
          // Thrown, so the dialog stays open with the name typed: pressing
          // Rename again applies it on top of the version just loaded. Not
          // sent again on its own.
          throw new Error(
            "This page was changed elsewhere. The latest version is loaded; press Rename again to apply your name.",
          );
        }
        toast.error(result.message);
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeQueries.detail(
          context.storefront.id,
          context.theme.id,
        ).queryKey,
      });
    },
    [
      activeTemplate,
      adoptLatestDocument,
      context.storefront.id,
      context.templates,
      context.theme.id,
      enqueueTemplateMutation,
      flushTemplatePendingProps,
      queryClient,
      sectionModel,
    ],
  );

  const handleReorderSections = useCallback(
    async (
      sectionIds: string[],
      options?: {
        /**
         * The route source the move was planned and shown on (a frame
         * proposal, W1 change 1). Checked against the source held after the
         * pending props are flushed; the move is refused if it changed.
         */
        expectedSource?: string;
      },
    ) => {
      if (!hasCurrentSectionPresentation()) {
        throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
      }
      if (!activeThemeRoute) {
        throw new Error("The active template has no source-authored route.");
      }
      if (activeTemplate) await flushTemplatePendingProps();
      if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);
      if (!hasCurrentSectionPresentation()) {
        throw new Error(PREVIEW_PRESENTATION_SYNCING_MESSAGE);
      }
      const routeFile = effectiveThemeFiles.find(
        (file) => file.path === activeThemeRoute.sourcePath,
      );
      if (!routeFile)
        throw new Error("The active route source is unavailable.");
      let routeSource = routeFile.content;
      if (options?.expectedSource !== undefined) {
        // Read now, after the flush: this render's copy may be older than
        // what the workspace accepted meanwhile, and the save is checked
        // against the workspace.
        const held =
          useThemeWorkspaceStore
            .getState()
            .getWorkspaceFiles(
              workspaceScope.storefrontId,
              workspaceScope.themeId,
            )[activeThemeRoute.sourcePath]?.localContent ??
          effectiveThemeFilesRef.current.find(
            (file) => file.path === activeThemeRoute.sourcePath,
          )?.content;
        if (held !== options.expectedSource) {
          throw new Error(
            "Could not reorder sections because the source changed remotely.",
          );
        }
        routeSource = held;
      }
      const result = reorderThemeRouteSections(
        routeSource,
        effectiveThemeFiles,
        activeThemeRoute.sourcePath,
        sectionIds,
      );
      if (result.diagnostic) throw new Error(result.diagnostic);
      if (!result.changed) return { success: true };
      const saved = await handleUnifiedSaveFile(
        activeThemeRoute.sourcePath,
        result.code,
        { structureEdit: true },
      );
      if (saved === null) {
        throw new Error(
          "Could not reorder sections because the source changed remotely.",
        );
      }
      dispatchPreviewLifecycle({ type: "manual-recovery" });
      return { success: true };
    },
    [
      activeTemplate,
      activeThemeRoute,
      effectiveThemeFiles,
      flushTemplatePendingProps,
      layoutTemplate,
      handleUnifiedSaveFile,
      hasCurrentSectionPresentation,
      workspaceScope,
    ],
  );

  /**
   * This page's section order after swapping two of its sections, or null
   * when the swap is refused (said) or moves nothing. Writes nothing.
   */
  const planPreviewSectionSwap = useCallback(
    (draggedSectionId: string, targetSectionId: string) => {
      if (
        isPageStandInId(draggedSectionId) ||
        isPageStandInId(targetSectionId)
      ) {
        return null;
      }
      // This page's own sections in the order it shows them, slots its source
      // proves included. A shell section is the layout's, never this page's
      // to move.
      const sectionIds = sectionModel.document.sections
        .filter(
          (section) => sectionModel.bindings.get(section.id)?.owner === "page",
        )
        .map((section) => section.id);
      const from = sectionIds.indexOf(draggedSectionId);
      const to = sectionIds.indexOf(targetSectionId);
      if (from < 0 || to < 0 || from === to) return null;
      // Stored content the source does not show has no position in that
      // order. The whole reorder is refused rather than leaving it somewhere
      // nobody chose; nothing is written.
      const shown = new Set(sectionIds);
      const stored =
        activeTemplate && activeTemplate.id === pageTemplateId
          ? activeTemplate.document.sections
          : [];
      if (stored.some((section) => !shown.has(section.id))) {
        toast.error(
          "Failed to reorder sections: this page stores content its source does not show, so nothing was moved.",
        );
        return null;
      }
      const next = [...sectionIds];
      next[from] = targetSectionId;
      next[to] = draggedSectionId;
      return next;
    },
    [activeTemplate, pageTemplateId, sectionModel],
  );

  const handleSwapPreviewSections = useCallback(
    async (
      draggedSectionId: string,
      targetSectionId: string,
      expectedSource?: string,
    ) => {
      const next = planPreviewSectionSwap(draggedSectionId, targetSectionId);
      if (!next) return;
      try {
        await handleReorderSections(next, { expectedSource });
      } catch (error) {
        toast.error(
          `Failed to reorder sections: ${error instanceof Error ? error.message : "Save failed"}`,
        );
      }
    },
    [handleReorderSections, planPreviewSectionSwap],
  );

  /**
   * W1 change 1: a source-writing reorder dropped in the preview, shown in
   * editor chrome and written only by Apply. The frame already shows the
   * move; Cancel puts it back.
   */
  const [frameReorderProposal, setFrameReorderProposal] =
    useState<FrameReorderProposal | null>(null);
  const frameReorderProposalRef = useRef(frameReorderProposal);
  frameReorderProposalRef.current = frameReorderProposal;
  /**
   * Drops the proposal and puts the frame back on the source order. The
   * bridge moved the elements itself and an unchanged source is not sent
   * again, so only a new frame shows the source order for certain;
   * replacing it touches nothing but the frame.
   */
  const withdrawFrameReorderProposal = useCallback(() => {
    setFrameReorderProposal(null);
    requestFrameReset();
  }, [requestFrameReset]);
  const frameReorderPageKey = `${search.templateId ?? ""}|${search.routePath ?? "/"}`;
  const frameReorderSourceOf = useCallback(
    (filePath: string) =>
      effectiveThemeFiles.find((file) => file.path === filePath)?.content,
    [effectiveThemeFiles],
  );
  useEffect(() => {
    frameReorderProposeRef.current = (request) => {
      // The frame still shows an earlier drop, put back only once the
      // inline edit open in it is over: a move proposed now would be planned
      // on the source while the canvas shows something else. Refused, and
      // the held reset is kept.
      if (frameResetHeldRef.current) {
        toast.info(FRAME_REORDER_EDIT_OPEN_NOTICE, {
          id: "frame-reorder-edit-open",
        });
        return;
      }
      // A second drop while a move is shown: the frame now shows both, which
      // is not one move Apply could commit. Both are withdrawn and the frame
      // goes back to the source order, so what is shown is what is stored.
      if (frameReorderProposalRef.current) {
        withdrawFrameReorderProposal();
        toast.info(FRAME_REORDER_ONE_AT_A_TIME_NOTICE, {
          id: "frame-reorder-one-at-a-time",
        });
        return;
      }
      const nodes =
        previewStructure?.key === previewKey ? previewStructure.nodes : [];
      if (request.kind === "sibling") {
        const plan = planThemeFileSiblingSwap(
          request.filePath,
          request.draggedNodeId,
          request.targetNodeId,
        );
        const baseSource = frameReorderSourceOf(request.filePath);
        // Refused: said, and the frame put back, by the planner.
        if (!plan) return;
        if (baseSource === undefined) {
          requestFrameReset();
          return;
        }
        const label = (key: string) =>
          nodes.find(
            (node) =>
              node.target.sourceLocation === `${request.filePath}:${key}`,
          )?.label || key;
        setFrameReorderProposal({
          ...request,
          baseSource,
          pageKey: frameReorderPageKey,
          draggedLabel: label(request.draggedNodeId),
          targetLabel: label(request.targetNodeId),
        });
        return;
      }
      const filePath = activeThemeRoute?.sourcePath;
      const baseSource =
        filePath === undefined ? undefined : frameReorderSourceOf(filePath);
      if (filePath === undefined || baseSource === undefined) {
        // Refused before anything is sent, and said, as before; the frame,
        // which already shows the swap, is put back.
        void handleSwapPreviewSections(
          request.draggedSectionId,
          request.targetSectionId,
        );
        requestFrameReset();
        return;
      }
      if (
        !planPreviewSectionSwap(
          request.draggedSectionId,
          request.targetSectionId,
        )
      ) {
        requestFrameReset();
        return;
      }
      const label = (sectionId: string) =>
        nodes.find(
          (node) => node.sectionId === sectionId && node.target.isSection,
        )?.label || sectionId;
      setFrameReorderProposal({
        ...request,
        filePath,
        baseSource,
        pageKey: frameReorderPageKey,
        draggedLabel: label(request.draggedSectionId),
        targetLabel: label(request.targetSectionId),
      });
    };
  }, [
    activeThemeRoute,
    frameReorderPageKey,
    frameReorderSourceOf,
    handleSwapPreviewSections,
    planPreviewSectionSwap,
    planThemeFileSiblingSwap,
    previewKey,
    previewStructure,
    requestFrameReset,
    withdrawFrameReorderProposal,
  ]);
  /** Whether the proposal still describes what Apply would write. */
  const frameReorderProposalStale = useCallback(
    (proposal: FrameReorderProposal) =>
      isFrameReorderProposalStale(proposal, {
        pageKey: frameReorderPageKey,
        mode: editorMode,
        source: frameReorderSourceOf(proposal.filePath),
      }),
    [editorMode, frameReorderPageKey, frameReorderSourceOf],
  );
  // Cancelled by navigation, a mode switch, or any change to its file; the
  // frame is put back as on Cancel.
  useEffect(() => {
    if (
      frameReorderProposal &&
      frameReorderProposalStale(frameReorderProposal)
    ) {
      withdrawFrameReorderProposal();
    }
  }, [
    frameReorderProposal,
    frameReorderProposalStale,
    withdrawFrameReorderProposal,
  ]);
  /** Commits exactly the move shown; nothing if it no longer applies. */
  const applyFrameReorderProposal = useCallback(() => {
    const proposal = frameReorderProposal;
    setFrameReorderProposal(null);
    if (!proposal || frameReorderProposalStale(proposal)) return;
    if (proposal.kind === "sibling") {
      void handleSwapThemeFileSiblings(
        proposal.filePath,
        proposal.draggedNodeId,
        proposal.targetNodeId,
      );
    } else {
      void handleSwapPreviewSections(
        proposal.draggedSectionId,
        proposal.targetSectionId,
        proposal.baseSource,
      );
    }
  }, [
    frameReorderProposal,
    frameReorderProposalStale,
    handleSwapPreviewSections,
    handleSwapThemeFileSiblings,
  ]);
  const cancelFrameReorderProposal = withdrawFrameReorderProposal;

  const handleAddSection = useCallback(
    async (option: ThemeRouteSectionOption) => {
      if (!activeThemeRoute) {
        throw new Error("The active template has no source-authored route.");
      }
      if (activeTemplate) await flushTemplatePendingProps();
      if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);
      const routeFile = effectiveThemeFiles.find(
        (file) => file.path === activeThemeRoute.sourcePath,
      );
      if (!routeFile)
        throw new Error("The active route source is unavailable.");

      // The slot is chosen first because it names the folder the copy lands in.
      const slotId = choosePageSectionSlotId({
        baseSlotId: option.sectionType || "section",
        usedSlotIds: reservedSectionSlotIds({
          routeSlotIds: activeRouteSections.map((section) => section.slotId),
          storedSectionIds: storedPageSections.map((section) => section.id),
        }),
        routeSourcePath: activeThemeRoute.sourcePath,
        existingPaths: effectiveThemeFiles.map((file) => file.path),
      });
      if (!slotId) {
        throw new Error("This route cannot hold page-specific sections.");
      }
      const copyPlan = planPageSectionCopy({
        entryPath: option.componentSourcePath,
        routeSourcePath: activeThemeRoute.sourcePath,
        slotId,
        files: effectiveThemeFiles,
      });
      if (!copyPlan.ok) throw new Error(copyPlan.message);
      const copiedFiles = copyPlan.files;
      const result = addThemeRouteSection({
        source: routeFile.content,
        files: [
          ...effectiveThemeFiles,
          ...copiedFiles.map((file) => ({
            path: file.path,
            content: file.content,
          })),
        ],
        routeSourcePath: activeThemeRoute.sourcePath,
        option: {
          ...option,
          componentRef: copyPlan.entryPath,
          componentSourcePath: copyPlan.entryPath,
        },
        slotId,
      });
      if (result.diagnostic) throw new Error(result.diagnostic);
      if (!result.changed) return;

      const workspaceFiles = useThemeWorkspaceStore
        .getState()
        .getWorkspaceFiles(workspaceScope.storefrontId, workspaceScope.themeId);
      const routeWorkspaceFile = workspaceFiles[routeFile.path];
      const routePrecondition = routeWorkspaceFile
        ? themeFileWritePrecondition(routeWorkspaceFile)
        : {
            expectMissing: false as const,
            expectedFileId: routeFile.id,
            expectedVersion: routeFile.version,
          };
      const saved = await sendEditorWrite(
        { storefrontId: context.storefront.id, themeId: context.theme.id },
        "theme",
        () =>
          saveStorefrontThemeFilesBatch({
            data: {
              storefrontId: workspaceScope.storefrontId,
              themeId: workspaceScope.themeId,
              files: [
                ...copiedFiles.map((file) => ({
                  path: file.path,
                  content: file.content,
                  mimeType: file.mimeType,
                  expectMissing: true as const,
                })),
                {
                  path: routeFile.path,
                  content: result.code,
                  mimeType: routeFile.mimeType,
                  ...routePrecondition,
                },
              ],
              deletions: [],
              expectedSourceGeneration: useThemeWorkspaceStore
                .getState()
                .getAcceptedSourceGeneration(workspaceScope),
              createRevision: true,
              revisionMessage: `Add page-specific copy of ${option.componentSourcePath}`,
              operation: "design-structure",
            },
          }),
      );
      if (!saved.success) throw new Error(saved.message);

      useThemeWorkspaceStore
        .getState()
        .acceptRemoteGeneration(saved.data.sourceGeneration, workspaceScope);
      for (const savedFile of saved.data.files ?? []) {
        updateWorkspaceLocal(savedFile.path, savedFile.content, workspaceScope);
        markWorkspaceSaved(
          savedFile,
          workspaceScope,
          saved.data.sourceGeneration,
        );
        // Written outside the history: entries for it now hold text this
        // batch moved past (decision B).
        history.discardScope(themeFileHistoryScope(savedFile.path));
      }

      const previewContents = new Map(
        effectiveThemeFiles.map((file) => [file.path, file.content]),
      );
      previewContents.set(routeFile.path, result.code);
      for (const file of copiedFiles) {
        previewContents.set(file.path, file.content);
      }
      postPreviewThemeFiles(
        [...previewContents].map(([path, content]) => ({ path, content })),
        { renderDocument: true, preserveCanvasPosition: true },
      );
      await queryClient.invalidateQueries({
        queryKey: storefrontThemeFileQueries.tree(
          workspaceScope.storefrontId,
          workspaceScope.themeId,
        ).queryKey,
      });
      // Adding a section changes the route component itself. Restart through
      // the existing lifecycle owner so the generated route tree and the
      // component captured by it are rebuilt from the landed source.
      dispatchPreviewLifecycle({ type: "manual-recovery" });
      onSearchChange({ section: slotId });
      toast.success(`Added page-specific section ${copyPlan.entryPath}.`);
    },
    [
      activeRouteSections,
      activeTemplate,
      activeThemeRoute,
      effectiveThemeFiles,
      flushTemplatePendingProps,
      layoutTemplate,
      markWorkspaceSaved,
      onSearchChange,
      postPreviewThemeFiles,
      queryClient,
      storedPageSections,
      updateWorkspaceLocal,
      workspaceScope,
    ],
  );

  const handleBindSection = useCallback(
    async (candidate: ThemeUnboundRouteSection) => {
      const isLayoutCandidate =
        layoutSections.some(
          (section) => section.routeSourcePath === candidate.routeSourcePath,
        ) ||
        layoutStructure.unboundSections.some(
          (section) => section.sourceLocation === candidate.sourceLocation,
        );
      if (
        (!activeThemeRoute ||
          candidate.routeSourcePath !== activeThemeRoute.sourcePath) &&
        !isLayoutCandidate
      ) {
        throw new Error(
          "The selected section is no longer on the active route.",
        );
      }
      if (activeTemplate) await flushTemplatePendingProps();
      if (layoutTemplate) await flushTemplatePendingProps(layoutTemplate.id);
      const routeFile = effectiveThemeFiles.find(
        (file) => file.path === candidate.routeSourcePath,
      );
      if (!routeFile)
        throw new Error("The active route source is unavailable.");

      const usedSlots = reservedSectionSlotIds({
        routeSlotIds: (isLayoutCandidate
          ? layoutSections
          : activeRouteSections
        ).map((section) => section.slotId),
        storedSectionIds: (isLayoutCandidate
          ? (layoutTemplate?.document.sections ?? [])
          : storedPageSections
        ).map((section) => section.id),
      });
      const baseSlot = candidate.sectionType || "section";
      let slotId = baseSlot;
      let suffix = 2;
      while (usedSlots.has(slotId)) {
        slotId = `${baseSlot}-${suffix}`;
        suffix += 1;
      }

      const result = bindThemeRouteSection({
        source: routeFile.content,
        files: effectiveThemeFiles,
        routeSourcePath: candidate.routeSourcePath,
        candidate,
        slotId,
      });
      if (result.diagnostic) throw new Error(result.diagnostic);
      if (!result.changed) return;
      const saved = await handleUnifiedSaveFile(
        candidate.routeSourcePath,
        result.code,
        { structureEdit: true },
      );
      if (saved === null) {
        throw new Error(
          "Could not bind the section because the source changed remotely.",
        );
      }
      dispatchPreviewLifecycle({ type: "manual-recovery" });
      onSearchChange({ section: slotId });
    },
    [
      activeRouteSections,
      activeTemplate,
      activeThemeRoute,
      effectiveThemeFiles,
      flushTemplatePendingProps,
      handleUnifiedSaveFile,
      layoutSections,
      layoutStructure.unboundSections,
      layoutTemplate,
      onSearchChange,
      storedPageSections,
    ],
  );

  useEffect(() => {
    if (!previewKey) return;
    syncPreviewSection();
  }, [previewKey, search.section, syncPreviewSection]);

  const syncPreviewSelectionMode = useCallback(() => {
    // The revision already in hand, not a new one. Turning selection mode on
    // re-asserts the selection the editor already has; it does not ask for a
    // different one. Minting here numbered this message above the request the
    // author had just made, and the answer to that request then failed the
    // staleness check below and was thrown away.
    //
    // It fell on exactly the first click of a session: that click is what turns
    // selection mode on, which changes this callback and re-runs the effect
    // that calls it. Afterwards the mode is already on, the callback is stable,
    // and the effect never runs again — so every later click worked.
    //
    // The preview takes the higher of its own counter and this one, so sending
    // the current value orders nothing differently. It just stops this message
    // from outranking a selection that is still waiting to be answered.
    previewSelection.reassertMode({ enabled: isSelectionMode });
  }, [isSelectionMode, previewSelection]);

  const syncPreviewSpacingOverlay = useCallback(() => {
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-set-spacing-overlay",
      mode: spacingOverlayMode,
    });
  }, [spacingOverlayMode]);

  const switchToDesign = useCallback(() => {
    setEditorMode("design");
    syncPreviewSpacingOverlay();
    // Code Mode does not follow the frame's own navigation. Asked where the
    // frame is now, its answer is followed, or set aside, as any report is.
    if (previewKey && previewFrameReady?.key === previewKey) {
      postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
        type: "morph:storefront-preview-request-structure",
      });
    }
    if (isCommentMode) return;

    previewSelection.askForCurrent({ enabled: isSelectionMode });
  }, [
    isCommentMode,
    isSelectionMode,
    postEditorToPreviewMessage,
    previewFrameReady?.key,
    previewKey,
    previewSelection,
    syncPreviewSpacingOverlay,
  ]);

  const handleSwitchToDesign = useCallback(async () => {
    if (isFlushingCodeChanges) return;
    // Switching modes would save Code drafts on the way; with a save
    // unanswered that is not the author's call to make for them.
    if (unconfirmedFiles.length > 0) {
      toast.error(UNCONFIRMED_SAVE_HOLD);
      return;
    }
    if (monacoDirtyFiles.length > 0) {
      setIsFlushingCodeChanges(true);
      try {
        const flushed =
          (await editorCodeWorkspaceRef.current?.flushPendingChanges()) ??
          false;
        if (!flushed) {
          toast.error(
            "Design mode is waiting for Code changes to save. Resolve the save error and try again.",
          );
          return;
        }
      } finally {
        setIsFlushingCodeChanges(false);
      }
    }
    switchToDesign();
  }, [
    isFlushingCodeChanges,
    monacoDirtyFiles.length,
    switchToDesign,
    unconfirmedFiles.length,
  ]);

  useEffect(() => {
    if (!previewKey) return;
    syncPreviewSelectionMode();
  }, [
    previewFrameReady?.key,
    previewFrameReady?.sequence,
    previewKey,
    syncPreviewSelectionMode,
  ]);

  useEffect(() => {
    if (!previewKey) return;
    syncPreviewSpacingOverlay();
  }, [previewKey, syncPreviewSpacingOverlay]);

  const syncPreviewViewportHeight = useCallback(() => {
    postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
      type: "morph:storefront-preview-set-viewport-height",
      height: previewDefaultHeights[search.viewport],
    });
  }, [search.viewport]);

  useEffect(() => {
    if (!previewKey) return;
    syncPreviewViewportHeight();
  }, [previewKey, syncPreviewViewportHeight]);

  const resetCanvas = useCallback(() => {
    scheduleCanvasTransform(initialCanvasTransform);
  }, [scheduleCanvasTransform]);

  const beginCanvasPan = useCallback(
    (
      source: "canvas" | "preview",
      pointerId: number,
      pointerX: number,
      pointerY: number,
    ) => {
      panOriginRef.current = {
        pointerId,
        pointerX,
        pointerY,
        canvasX: canvasTransformRef.current.x,
        canvasY: canvasTransformRef.current.y,
        source,
      };
      canvasViewportRef.current?.setAttribute("data-panning", "true");
    },
    [],
  );

  const moveCanvasPan = useCallback(
    (
      source: "canvas" | "preview",
      pointerId: number,
      pointerX: number,
      pointerY: number,
    ) => {
      const origin = panOriginRef.current;
      if (
        !origin ||
        origin.source !== source ||
        origin.pointerId !== pointerId
      ) {
        return;
      }

      scheduleCanvasTransform((current) => ({
        ...current,
        x: origin.canvasX + pointerX - origin.pointerX,
        y: origin.canvasY + pointerY - origin.pointerY,
      }));
    },
    [scheduleCanvasTransform],
  );

  const endCanvasPan = useCallback(
    (source: "canvas" | "preview", pointerId: number) => {
      const origin = panOriginRef.current;
      if (
        !origin ||
        origin.source !== source ||
        origin.pointerId !== pointerId
      ) {
        return;
      }

      panOriginRef.current = null;
      canvasViewportRef.current?.removeAttribute("data-panning");
    },
    [],
  );

  const handleCanvasWheel = useCallback(
    (event: WheelEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.("[data-thread-card]") ||
        target?.closest?.("[data-comment-popover]") ||
        target?.closest?.("[data-scroll-container]") ||
        target?.closest?.("[data-slot='scroll-area-viewport']") ||
        target?.closest?.("[data-slot='scroll-area']") ||
        target?.closest?.("[data-radix-scroll-area-viewport]") ||
        target?.closest?.(".overscroll-contain")
      ) {
        return;
      }

      event.preventDefault();

      const viewport = canvasViewportRef.current;
      if (!viewport) return;

      const viewportHeight =
        canvasViewportHeightRef.current || viewport.clientHeight;
      const deltaY = normalizeWheelDelta(
        event.deltaY,
        event.deltaMode,
        viewportHeight,
      );

      if (!event.ctrlKey) {
        scheduleCanvasScroll(deltaY);
        return;
      }

      const bounds = viewport.getBoundingClientRect();
      const pointerX = event.clientX - bounds.left - bounds.width / 2;
      const pointerY = event.clientY - bounds.top - bounds.height / 2;

      scheduleCanvasTransform((current) => {
        const zoomFactor = Math.exp(-deltaY * 0.001);
        const nextScale = snapCanvasScaleTowardDefault(
          current.scale,
          clampCanvasScale(current.scale * zoomFactor),
        );

        if (nextScale === current.scale) {
          return current;
        }

        const contentX = (pointerX - current.x) / current.scale;
        const contentY = (pointerY - current.y) / current.scale;

        return {
          scale: nextScale,
          x: pointerX - contentX * nextScale,
          y: pointerY - contentY * nextScale,
        };
      });
    },
    [scheduleCanvasScroll, scheduleCanvasTransform],
  );

  useEffect(() => {
    const viewport = canvasViewportRef.current;
    if (!viewport) return;

    viewport.addEventListener("wheel", handleCanvasWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleCanvasWheel);
  }, [handleCanvasWheel]);

  useEffect(() => {
    if (!previewKey) return;

    const handlePreviewWheel = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (message?.type !== "morph:storefront-preview-wheel") return;
      // W1 change 4: a frame report is not input the editor observed. It
      // still counts, at most once a minute (FRAME_ACTIVITY_INTERVAL_MS).
      if (allowFrameActivity(Date.now())) reportAuthenticatedUserActivity();

      const viewport = canvasViewportRef.current;
      const frame = previewIframeRef.current;
      if (!viewport || !frame) return;
      const viewportHeight =
        canvasViewportHeightRef.current || viewport.clientHeight;
      const deltaY = normalizeWheelDelta(
        message.deltaY,
        message.deltaMode,
        viewportHeight,
      );

      if (!message.ctrlKey) {
        scheduleCanvasScroll(deltaY);
        return;
      }

      const viewportBounds = viewport.getBoundingClientRect();
      const frameBounds = frame.getBoundingClientRect();
      const pointerX =
        frameBounds.left +
        message.clientX * canvasTransformRef.current.scale -
        viewportBounds.left -
        viewportBounds.width / 2;
      const pointerY =
        frameBounds.top +
        message.clientY * canvasTransformRef.current.scale -
        viewportBounds.top -
        viewportBounds.height / 2;

      scheduleCanvasTransform((current) => {
        const zoomFactor = Math.exp(-deltaY * 0.001);
        const nextScale = snapCanvasScaleTowardDefault(
          current.scale,
          clampCanvasScale(current.scale * zoomFactor),
        );
        if (nextScale === current.scale) return current;

        const contentX = (pointerX - current.x) / current.scale;
        const contentY = (pointerY - current.y) / current.scale;
        return {
          scale: nextScale,
          x: pointerX - contentX * nextScale,
          y: pointerY - contentY * nextScale,
        };
      });
    };

    window.addEventListener("message", handlePreviewWheel);
    return () => window.removeEventListener("message", handlePreviewWheel);
  }, [
    allowFrameActivity,
    parseLivePreviewMessage,
    previewKey,
    scheduleCanvasScroll,
    scheduleCanvasTransform,
  ]);

  // W1 change 4: input the editor itself observes over the preview. The
  // editor document gets no pointer movement from inside the frame, only the
  // pointer entering the frame element and the frame taking focus.
  useEffect(() => {
    const frame = previewIframeRef.current;
    if (!frame) return;
    const observed = () => reportAuthenticatedUserActivity();
    frame.addEventListener("pointerenter", observed);
    frame.addEventListener("focus", observed);
    return () => {
      frame.removeEventListener("pointerenter", observed);
      frame.removeEventListener("focus", observed);
    };
  }, [previewKey, previewUrl]);

  // Follows the pointer during a reorder drag. A native drag suppresses wheel
  // events, so without this only the sections already on screen could be
  // reached — the canvas has to come to the pointer instead.
  useEffect(() => {
    if (!previewKey) return;
    let pointerY: number | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
      pointerY = null;
    };

    const tick = () => {
      const viewport = canvasViewportRef.current;
      const frame = previewIframeRef.current;
      if (pointerY === null || !viewport || !frame) return stop();
      const viewportBounds = viewport.getBoundingClientRect();
      const frameBounds = frame.getBoundingClientRect();
      const step = dragAutoScrollStep({
        pointerY: frameBounds.top + pointerY * canvasTransformRef.current.scale,
        viewportTop: viewportBounds.top,
        viewportBottom: viewportBounds.bottom,
      });
      if (step !== 0) scheduleCanvasScroll(step);
    };

    const handleDragAutoScroll = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (message?.type !== "morph:storefront-preview-drag-autoscroll") return;
      if (message.phase === "end") return stop();
      pointerY = message.clientY;
      // A drop outside the canvas ends the drag without a further message, so
      // the loop is also bounded by the drag still reporting where it is.
      timer ??= setInterval(tick, 16);
    };

    window.addEventListener("message", handleDragAutoScroll);
    return () => {
      window.removeEventListener("message", handleDragAutoScroll);
      stop();
    };
  }, [parseLivePreviewMessage, previewKey, scheduleCanvasScroll]);

  useEffect(() => {
    if (!previewKey) return;

    const handlePreviewCanvasGesture = (event: MessageEvent<unknown>) => {
      const message = parseLivePreviewMessage(event);
      if (!message) return;

      if (message.type === "morph:storefront-preview-reset-canvas") {
        resetCanvas();
        return;
      }

      // The canvas is an iframe, so a shortcut pressed there never reaches the
      // editor's own listener. W1 change 2: the frame's word replays no
      // Undo/Redo write and moves no focus; it only says where Undo is.
      if (message.type === "morph:storefront-preview-history-shortcut") {
        toast.info(FRAME_HISTORY_SHORTCUT_NOTICE[message.direction], {
          id: "frame-history-shortcut",
        });
        return;
      }

      if (
        message.type !== "morph:storefront-preview-pointer" ||
        !("phase" in message) ||
        (message.phase !== "down" &&
          message.phase !== "move" &&
          message.phase !== "up" &&
          message.phase !== "cancel") ||
        !("pointerId" in message) ||
        typeof message.pointerId !== "number" ||
        !Number.isInteger(message.pointerId) ||
        !("screenX" in message) ||
        typeof message.screenX !== "number" ||
        !Number.isFinite(message.screenX) ||
        !("screenY" in message) ||
        typeof message.screenY !== "number" ||
        !Number.isFinite(message.screenY)
      ) {
        return;
      }
      // W1 change 4: as the wheel above, at most once a minute.
      if (allowFrameActivity(Date.now())) reportAuthenticatedUserActivity();

      if (message.phase === "down") {
        beginCanvasPan(
          "preview",
          message.pointerId,
          message.screenX,
          message.screenY,
        );
      } else if (message.phase === "move") {
        moveCanvasPan(
          "preview",
          message.pointerId,
          message.screenX,
          message.screenY,
        );
      } else {
        endCanvasPan("preview", message.pointerId);
      }
    };

    window.addEventListener("message", handlePreviewCanvasGesture);
    return () =>
      window.removeEventListener("message", handlePreviewCanvasGesture);
  }, [
    allowFrameActivity,
    beginCanvasPan,
    endCanvasPan,
    moveCanvasPan,
    parseLivePreviewMessage,
    previewKey,
    resetCanvas,
  ]);

  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // A press on a control drawn over the canvas — Retry Preview on a
      // failed load — is that control's. Panning would capture the pointer,
      // its release would go to the canvas, and the control would never be
      // clicked.
      if (isCanvasControl(event.target, event.currentTarget)) return;
      if (isCommentMode && (activeCommentThreadId || draftCommentPin)) {
        setActiveCommentThreadId(null);
        setDraftCommentPin(null);
      }

      // Middle click (button 1) always pans; left click (button 0) pans when not in comment mode
      if (event.button === 1 || (event.button === 0 && !isCommentMode)) {
        if (event.button === 1) {
          event.preventDefault();
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        beginCanvasPan("canvas", event.pointerId, event.clientX, event.clientY);
        return;
      }
    },
    [
      beginCanvasPan,
      isCommentMode,
      activeCommentThreadId,
      draftCommentPin,
      setActiveCommentThreadId,
      setDraftCommentPin,
    ],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      moveCanvasPan("canvas", event.pointerId, event.clientX, event.clientY);
    },
    [moveCanvasPan],
  );

  const finishCanvasPan = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      endCanvasPan("canvas", event.pointerId);
    },
    [endCanvasPan],
  );

  const handleCanvasKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const panStep = event.shiftKey ? 80 : 40;
      const actions: Partial<
        Record<string, (current: CanvasTransform) => CanvasTransform>
      > = {
        ArrowLeft: (current) => ({ ...current, x: current.x - panStep }),
        ArrowRight: (current) => ({ ...current, x: current.x + panStep }),
        ArrowUp: (current) => ({ ...current, y: current.y - panStep }),
        ArrowDown: (current) => ({ ...current, y: current.y + panStep }),
        "+": (current) => ({
          ...current,
          scale: clampCanvasScale(current.scale + CANVAS_SCALE_STEP),
        }),
        "=": (current) => ({
          ...current,
          scale: clampCanvasScale(current.scale + CANVAS_SCALE_STEP),
        }),
        "-": (current) => ({
          ...current,
          scale: clampCanvasScale(current.scale - CANVAS_SCALE_STEP),
        }),
        "0": () => initialCanvasTransform,
      };
      const action = actions[event.key];

      if (!action) return;
      event.preventDefault();
      scheduleCanvasTransform(action);
    },
    [scheduleCanvasTransform],
  );

  const updatePreviewWidth = useCallback((width: number) => {
    const nextWidth = clampPreviewWidth(Math.round(width));
    if (nextWidth === previewWidthRef.current) return;

    previewWidthRef.current = nextWidth;
    if (previewWidthRenderFrameRef.current !== 0) return;

    previewWidthRenderFrameRef.current = requestAnimationFrame(() => {
      previewWidthRenderFrameRef.current = 0;
      setPreviewWidth(previewWidthRef.current);
    });
  }, []);

  const applyPreviewWidth = useCallback(
    (width: number, skipGroupSync = false) => {
      const nextWidth = clampPreviewWidth(Math.round(width));
      updatePreviewWidth(nextWidth);
      onSearchChange({
        canvasWidth: nextWidth,
        viewport: resolvePreviewViewport(nextWidth),
      });
      if (!isCommentMode) {
        lastNormalWidthRef.current = nextWidth;
        if (typeof window !== "undefined" && normalWidthSessionKey) {
          try {
            sessionStorage.setItem(normalWidthSessionKey, String(nextWidth));
          } catch {}
        }
      }
      if (!skipGroupSync && isCommentMode && activeGroupId) {
        syncGroupWidthMutation.mutate({
          groupId: activeGroupId,
          viewportWidth: nextWidth,
        });
      }
    },
    [
      activeGroupId,
      isCommentMode,
      normalWidthSessionKey,
      onSearchChange,
      syncGroupWidthMutation,
      updatePreviewWidth,
    ],
  );

  // When entering Comment Mode (or when comment groups load while in Comment Mode),
  // automatically synchronize the preview width to match the active comment group
  const prevCommentModeRef = useRef(isCommentMode);
  useEffect(() => {
    const justEnteredCommentMode = !prevCommentModeRef.current && isCommentMode;
    prevCommentModeRef.current = isCommentMode;

    if (!isCommentMode || commentGroups.length === 0) return;

    if (justEnteredCommentMode) {
      const targetGroupId = activeGroupId ?? commentGroups[0].id;
      const targetGroup =
        commentGroups.find((g) => g.id === targetGroupId) ?? commentGroups[0];
      if (
        targetGroup &&
        targetGroup.viewportWidth > 0 &&
        targetGroup.viewportWidth !== previewWidthRef.current
      ) {
        applyPreviewWidth(targetGroup.viewportWidth, true);
        setIsWidthLocked(true);
      }
    }
  }, [isCommentMode, activeGroupId, commentGroups, applyPreviewWidth]);

  const handleExitCommentMode = useCallback(() => {
    setIsCommentMode(false);
    setDraftCommentPin(null);
    setActiveCommentThreadId(null);
    const restoredWidth =
      lastNormalWidthRef.current || previewDefaultWidths.desktop;
    applyPreviewWidth(restoredWidth, true);
    setIsWidthLocked(false);
  }, [applyPreviewWidth]);

  const handleResizePointerDown = useCallback(
    (edge: "left" | "right") => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      resizeOriginRef.current = {
        pointerId: event.pointerId,
        pointerX: event.clientX,
        width: previewWidthRef.current,
        edge,
        scale: canvasTransformRef.current.scale,
      };
    },
    [],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const origin = resizeOriginRef.current;
      if (!origin || origin.pointerId !== event.pointerId) return;
      event.stopPropagation();
      const deltaX =
        origin.edge === "right"
          ? event.clientX - origin.pointerX
          : origin.pointerX - event.clientX;
      const nextWidth = clampPreviewWidth(
        Math.round(origin.width + (2 * deltaX) / origin.scale),
      );
      updatePreviewWidth(nextWidth);
    },
    [updatePreviewWidth],
  );

  const finishPreviewResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (resizeOriginRef.current?.pointerId !== event.pointerId) return;
      event.stopPropagation();
      resizeOriginRef.current = null;
      const finalWidth = previewWidthRef.current;
      onSearchChange({
        canvasWidth: finalWidth,
        viewport: resolvePreviewViewport(finalWidth),
      });
      if (!isCommentMode) {
        lastNormalWidthRef.current = finalWidth;
        if (typeof window !== "undefined" && normalWidthSessionKey) {
          try {
            sessionStorage.setItem(normalWidthSessionKey, String(finalWidth));
          } catch {}
        }
      }
      if (isCommentMode && activeGroupId) {
        syncGroupWidthMutation.mutate({
          groupId: activeGroupId,
          viewportWidth: finalWidth,
        });
      }
    },
    [
      activeGroupId,
      isCommentMode,
      normalWidthSessionKey,
      onSearchChange,
      syncGroupWidthMutation,
    ],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowLeft" ? -1 : 1;
      const step = event.shiftKey ? PREVIEW_WIDTH_STEP * 4 : PREVIEW_WIDTH_STEP;
      const nextWidth = clampPreviewWidth(
        previewWidthRef.current + direction * step * 2,
      );
      applyPreviewWidth(nextWidth);
    },
    [applyPreviewWidth],
  );

  const handleViewportChange = useCallback(
    (viewport: StorefrontThemeEditorSearch["viewport"]) => {
      const nextWidth = previewDefaultWidths[viewport];
      updatePreviewWidth(nextWidth);
      onSearchChange({ viewport, canvasWidth: undefined });
      if (!isCommentMode) {
        lastNormalWidthRef.current = nextWidth;
        if (typeof window !== "undefined" && normalWidthSessionKey) {
          try {
            sessionStorage.setItem(normalWidthSessionKey, String(nextWidth));
          } catch {}
        }
      }
      if (isCommentMode && activeGroupId) {
        syncGroupWidthMutation.mutate({
          groupId: activeGroupId,
          viewportWidth: nextWidth,
        });
      }
    },
    [
      activeGroupId,
      isCommentMode,
      normalWidthSessionKey,
      onSearchChange,
      syncGroupWidthMutation,
      updatePreviewWidth,
    ],
  );

  const handleSelectGroup = useCallback(
    (groupId: string) => {
      setActiveGroupId(groupId);
      setActiveCommentThreadId(null);
      setDraftCommentPin(null);
      const targetGroup = commentGroups.find((g) => g.id === groupId);
      if (targetGroup && targetGroup.viewportWidth > 0) {
        applyPreviewWidth(targetGroup.viewportWidth, true);
        setIsWidthLocked(true);
      }
    },
    [commentGroups, applyPreviewWidth],
  );

  const handleSelectCommentThread = useCallback(
    (threadId: string | null) => {
      setActiveCommentThreadId(threadId);
      if (!threadId) return;
      const targetThread = commentThreads.find((t) => t.id === threadId);
      if (!targetThread) return;

      // 1. Group is the single source of truth for viewport width
      if (targetThread.groupId) {
        setActiveGroupId(targetThread.groupId);
        const parentGroup = commentGroups.find(
          (g) => g.id === targetThread.groupId,
        );
        if (
          parentGroup &&
          parentGroup.viewportWidth > 0 &&
          parentGroup.viewportWidth !== previewWidthRef.current
        ) {
          applyPreviewWidth(parentGroup.viewportWidth, true);
          setIsWidthLocked(true);
        }
      }

      // 2. Smoothly center the canvas vertically on the selected comment pin & popover
      centerCanvasOnThread(targetThread, previewFrameHeightRef.current);

      // 3. Select and highlight section if thread is anchored to a specific section
      if (targetThread.sectionId) {
        postEditorToPreviewMessage(previewIframeRef.current?.contentWindow, {
          type: "morph:storefront-preview-set-section",
          sectionId: targetThread.sectionId,
        });
      }
    },
    [commentThreads, commentGroups, applyPreviewWidth, centerCanvasOnThread],
  );

  return (
    <div
      // Marks where the editor ends and anything mounted beside it begins —
      // dev tools mount as a sibling of the app, and an accessibility check
      // that cannot tell them apart reports faults nobody here can fix.
      data-morph-editor
      className="grid h-svh min-h-0 grid-rows-[3.5rem_auto_minmax(0,1fr)] bg-background"
    >
      {/* Keep the canvas controls in a dedicated auto-sized center track with
          equal flexible gutters. The storefront name stays left and the save
          and publish actions stay right without shifting the center controls. */}
      <header
        inert={editorLock !== null}
        className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b bg-component px-3 lg:px-4"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon" asChild>
            <Link
              to="/dashboard/$slug"
              params={{ slug: "online-store" }}
              aria-label="Back to Online Store"
            >
              <ArrowLeft />
            </Link>
          </Button>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {context.storefront.name}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {context.theme.name} theme
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 justify-self-center">
          <div className="flex h-9 items-center rounded-lg border bg-popover p-1 text-popover-foreground shadow-sm">
            <div
              role="group"
              aria-label="Canvas zoom"
              className="flex shrink-0 items-center"
            >
              <span className="pl-2 pr-1 text-xs font-medium text-muted-foreground">
                Zoom
              </span>
              <ScrubbableNumberInput
                value={Math.round(canvasTransform.scale * 100)}
                min={MIN_CANVAS_SCALE * 100}
                max={MAX_CANVAS_SCALE * 100}
                step={1}
                scrubPixelsPerStep={2}
                suffix="%"
                ariaLabel="Canvas zoom percentage"
                // Both, and the same function: the canvas already batches
                // through `scheduleCanvasTransform`, so a drag following the
                // pointer and a drag committing on release are the same call
                // here. Stated rather than left to a fallback.
                onValuePreview={(value) =>
                  scheduleCanvasTransform((current) => ({
                    ...current,
                    scale: clampCanvasScale(value / 100),
                  }))
                }
                onValueChange={(value) =>
                  scheduleCanvasTransform((current) => ({
                    ...current,
                    scale: clampCanvasScale(value / 100),
                  }))
                }
                className="h-7 shrink-0"
                inputClassName="h-7 w-[4ch] rounded-none border-0 bg-transparent p-0 text-sm shadow-none focus-visible:border-0 focus-visible:ring-0"
              />
            </div>
            <Separator orientation="vertical" className="mx-1 h-5" />
            <div
              role="group"
              aria-label="Preview device"
              // Collapses into the dropdown below a wide viewport. At 1024 the
              // expanded row plus the mode switch is wider than the middle
              // column can be, and the overflow lands on the buttons beside it.
              className="hidden items-center gap-0.5 xl:flex"
            >
              {viewportOptions.map(({ value, label, icon: Icon }) => (
                <Button
                  key={value}
                  type="button"
                  variant={
                    search.viewport === value ? "toolbarActive" : "ghost"
                  }
                  size="icon"
                  disabled={isWidthLocked}
                  className="size-7"
                  aria-label={`${label} preview, ${previewDefaultWidths[value]} pixels`}
                  aria-pressed={search.viewport === value}
                  title={
                    isWidthLocked
                      ? "Width is locked to current comment group (Click lock icon to unlock)"
                      : `${label} · ${previewDefaultWidths[value]} px`
                  }
                  onClick={() => handleViewportChange(value)}
                >
                  <Icon className="size-3.5" />
                </Button>
              ))}
              <Separator orientation="vertical" className="mx-0.5 h-4" />
              <Button
                type="button"
                variant={isWidthLocked ? "toolbarActive" : "ghost"}
                size="icon"
                className="size-7"
                aria-label={
                  isWidthLocked
                    ? "Width locked (click to unlock)"
                    : "Width unlocked (click to lock)"
                }
                aria-pressed={isWidthLocked}
                title={
                  isWidthLocked
                    ? "Width is locked (Click to unlock device & width controls)"
                    : "Width is unlocked (Click to lock width to current size)"
                }
                onClick={() => setIsWidthLocked((prev) => !prev)}
              >
                {isWidthLocked ? (
                  <Lock className="size-3.5 text-primary" />
                ) : (
                  <Unlock className="size-3.5 text-muted-foreground" />
                )}
              </Button>
            </div>
            <div className="flex items-center gap-0.5 xl:hidden">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={isWidthLocked}
                    className="h-7 shrink-0 gap-1.5 px-2 shadow-none"
                    aria-label={`Preview device: ${search.viewport}`}
                    title={
                      isWidthLocked
                        ? "Width is locked to current comment group"
                        : undefined
                    }
                  >
                    <ActiveViewportIcon className="size-3.5" />
                    <ChevronDown className="size-3 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">
                    Preview device
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuRadioGroup
                    value={search.viewport}
                    onValueChange={(value) => {
                      const viewport = viewportOptions.find(
                        (option) => option.value === value,
                      );
                      if (viewport) handleViewportChange(viewport.value);
                    }}
                  >
                    {viewportOptions.map(({ value, label, icon: Icon }) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        <Icon />
                        <span>{label}</span>
                        <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                          {previewDefaultWidths[value]} px
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                type="button"
                variant={isWidthLocked ? "toolbarActive" : "ghost"}
                size="icon"
                className="size-7 shrink-0"
                aria-label={isWidthLocked ? "Width locked" : "Width unlocked"}
                title={
                  isWidthLocked
                    ? "Click to unlock width"
                    : "Click to lock width"
                }
                onClick={() => setIsWidthLocked((prev) => !prev)}
              >
                {isWidthLocked ? (
                  <Lock className="size-3.5 text-primary" />
                ) : (
                  <Unlock className="size-3.5 text-muted-foreground" />
                )}
              </Button>
            </div>
          </div>

          {/* Design | Code Mode Segment Switcher */}
          <div className="flex h-9 items-center rounded-lg border bg-popover p-1 text-popover-foreground shadow-sm max-md:hidden">
            <Button
              type="button"
              variant={editorMode === "design" ? "toolbarActive" : "ghost"}
              size="sm"
              className="h-7 gap-1.5 px-3 text-xs font-medium"
              onClick={handleSwitchToDesign}
              disabled={isFlushingCodeChanges}
              aria-busy={isFlushingCodeChanges}
            >
              <Layout className="size-3.5" />
              <span>{isFlushingCodeChanges ? "Saving…" : "Design"}</span>
            </Button>
            <Button
              type="button"
              variant={editorMode === "code" ? "toolbarActive" : "ghost"}
              size="sm"
              className="h-7 gap-1.5 px-3 text-xs font-medium"
              onPointerEnter={handlePreloadCodeWorkspace}
              onFocus={handlePreloadCodeWorkspace}
              onClick={handleOpenSelectedCode}
            >
              <Code2 className="size-3.5" />
              <span>Code</span>
            </Button>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-1 justify-self-end">
          {(() => {
            const firstThemeError = Object.values(themeFileSaveErrors)[0];
            const conflictCount = Object.keys(contentConflicts).length;
            const hasError = saveState === "failed";
            const isSaving =
              saveState === "saving" || publishMutation.isPending;
            // The save state first; the publish state only once everything
            // is stored. "Unpublished" used to stand beside an edit nothing
            // had sent yet, and read as though it had been saved.
            const statusLabel = editorSaveStatusLabel({
              publishing: publishMutation.isPending,
              saveState,
              failure: firstThemeError,
              hasUnpublishedChanges,
            });

            return (
              <>
                <span
                  data-editor-save-status
                  data-save-state={saveState}
                  data-publish-state={
                    hasUnpublishedChanges ? "unpublished" : "published"
                  }
                  className={cn(
                    // Below a wide viewport only the marker survives, because
                    // the toolbar overlaps on a 1024px laptop once the words
                    // are in it. One-word labels are about half the width the
                    // phrases were, so they now survive a step further down.
                    "hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:flex",
                    hasError && "text-destructive font-medium",
                  )}
                  title={firstThemeError ?? unpublishedReason}
                  data-unpublished-reason={unpublishedReason}
                  aria-label={statusLabel}
                >
                  {isSaving ? (
                    <LoaderCircle className="size-3.5 animate-spin text-primary" />
                  ) : hasError ? (
                    <CircleAlert className="size-3.5 text-destructive" />
                  ) : saveState === "unsaved" ? (
                    // Hollow: changed here, not stored yet. Filled dots are
                    // for settled states only.
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full border border-primary"
                    />
                  ) : (
                    // A dot, not a tick. The settled states differ only by
                    // this marker and one word, and a tick beside
                    // "Unpublished" says the opposite of the word next to it —
                    // it reads as "done" for the one state that is not.
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        hasUnpublishedChanges
                          ? "bg-primary"
                          : "bg-muted-foreground/40",
                      )}
                    />
                  )}
                  <span className="hidden xl:inline">{statusLabel}</span>
                </span>
                {conflictCount > 0 ? (
                  // The verb is "update", not "retry": the edit is kept, and
                  // what changes is the document it is saved on top of.
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-xs"
                    onClick={() => void resolveContentConflicts()}
                    title="Save your changes on top of the version someone else saved. Your edits stay; every other field comes from the latest version."
                  >
                    Load latest, keep mine
                  </Button>
                ) : draftSaveState === "error" ||
                  contentWrites.failed ||
                  (contentWrites.held && sectionPresentationReady) ? (
                  // Retry first confirms unknown outcomes. Retained source-
                  // conflict fields still need explicit reselection/new input.
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-xs"
                    onClick={() => void retryFailedContent()}
                    title="Check unanswered saves and send only fields whose source version is still current."
                  >
                    Try again
                  </Button>
                ) : null}
                {fieldsAwaitingReselection.length > 0 ? (
                  <span
                    data-editor-source-reselection
                    role="status"
                    className="max-w-44 truncate text-xs text-muted-foreground"
                    title={fieldsAwaitingReselection.join(", ")}
                  >
                    Refresh preview and reselect:{" "}
                    {fieldsAwaitingReselection.join(", ")}
                  </span>
                ) : null}
                {genericListConflictKeys.length > 0 ? (
                  // The way out where a held list has no discard of its own
                  // (the user's rule, Task 41 31-B). Nothing is discarded by
                  // the button itself: it asks first, naming what goes.
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-xs"
                    disabled={discarding}
                    onClick={() => setSectionDiscardOpen(true)}
                    title={`Discard all of your unsaved changes to ${sectionDiscardScopes
                      .map((scope) => scope.sectionLabel)
                      .join(", ")}, and load the latest version.`}
                  >
                    Discard mine…
                  </Button>
                ) : null}
                <SectionDiscardDialog
                  open={sectionDiscardOpen && sectionDiscardScopes.length > 0}
                  sections={sectionDiscardScopes}
                  hasUnconfirmedWrite={sectionDiscardHasUnconfirmedWrite}
                  hasSavedChange={sectionDiscardHasSavedChange}
                  discarding={discarding}
                  onOpenChange={setSectionDiscardOpen}
                  onConfirm={() => void discardSectionConflicts()}
                />
                <ListDiscardDialog
                  target={
                    discardDialogTarget
                      ? {
                          sectionLabel: sectionLabel(
                            discardDialogTarget.sectionId,
                          ),
                          fieldPath: discardDialogTarget.fieldPath,
                        }
                      : null
                  }
                  hasUnconfirmedWrite={Boolean(
                    discardDialogTarget &&
                      hasUnconfirmedContentForList(
                        discardDialogTarget.templateId,
                        discardDialogTarget.sectionId,
                        discardDialogTarget.fieldPath,
                      ),
                  )}
                  hasSavedChange={Boolean(
                    discardDialogTarget &&
                      hasSavedListChange(discardDialogTarget),
                  )}
                  discarding={discarding}
                  onOpenChange={(open) => {
                    if (!open) setDiscardDialogTarget(null);
                  }}
                  onConfirm={() => void discardListConflict()}
                />
                {/* Splits the bar into what is true and what you can do. The
                    status was the only item here with no container of its own,
                    so against a row of icon buttons it read as loose text. */}
                <span
                  aria-hidden="true"
                  className="mx-2 hidden h-4 w-px shrink-0 bg-border sm:block"
                />
              </>
            );
          })()}
          <Button
            variant="ghost"
            size="icon"
            disabled={!historyState.canUndo}
            onClick={history.undo}
            aria-label="Undo"
            // How many writes have landed, which `disabled` cannot express: it
            // is already false from the first edit. The end-to-end suite waits
            // for this count instead of guessing at a settled panel.
            data-editor-undo-depth={historyState.depth}
            title={
              historyState.undoLabel ? `Undo ${historyState.undoLabel}` : "Undo"
            }
          >
            <Undo2 />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={!historyState.canRedo}
            onClick={history.redo}
            aria-label="Redo"
            title={
              historyState.redoLabel ? `Redo ${historyState.redoLabel}` : "Redo"
            }
          >
            <Redo2 />
          </Button>
          {/*
            A toggle between the interpreted preview and the compiled artifact.
            The label names what it shows and stays put; whether it is on is
            carried by the pressed state and the active styling, which is what
            a toggle is read as.
          */}
          {activeBuildPreview && (
            <Button
              type="button"
              variant={previewMode === "build" ? "toolbarActive" : "ghost"}
              size="xs"
              className="gap-1 px-2.5 text-xs font-medium max-sm:hidden"
              aria-pressed={previewMode === "build"}
              aria-label="Show the compiled build instead of the live preview"
              onClick={() =>
                setPreviewMode((prev) => (prev === "build" ? "live" : "build"))
              }
              title={
                previewMode === "build"
                  ? "Showing the compiled build. Switch back to Live Preview."
                  : "Show the compiled build instead of the live preview."
              }
            >
              <Layers className="size-3.5" />
              <span className="hidden 2xl:inline">Built</span>
            </Button>
          )}
          <Button
            ref={releaseHistoryTriggerRef}
            type="button"
            variant="outline"
            size="icon"
            className="max-sm:hidden"
            onClick={() => setIsReleaseHistoryOpen(true)}
            aria-label="Release history"
            title="Review published releases and switch production to one of them"
          >
            <History className="size-3.5" />
          </Button>

          {/*
            Reports only the build it started itself. Publishing builds when it
            needs to, and showing that run here spun two controls for one job
            and — worse — offered to cancel it, from a button whose owner is
            waiting on the result. During a publish build this stays idle and
            disabled, and Publish is the one thing reporting progress.

            One control for a single running thing: while a build is in flight
            the only useful action on it is to stop it, so the button becomes
            that action instead of going dead and growing a second button.
            Icon-only, so the icon carries the state and the accessible name
            carries the action — which is why both change together.

            Placed beside Publish because publishing builds when it needs to;
            this is the same step, run on its own to look at the result first.
          */}
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={themeFiles.length === 0 || isPublishBuilding}
            // Stable across both states, so a test can address the control
            // without depending on the title that changes with it.
            data-editor-build-action
            data-build-pending={isOwnBuildPending ? "true" : "false"}
            className="group max-sm:hidden"
            aria-label={
              isOwnBuildPending ? "Cancel the running build" : "Build the theme"
            }
            onClick={
              isOwnBuildPending
                ? () => void handleCancelBuild()
                : () => void handleToolbarBuildPreview()
            }
            title={
              themeFiles.length === 0
                ? "Initialize starter theme files in Code Workspace before building"
                : isPublishBuilding
                  ? "Publishing is building this theme. Cancel it from Publish."
                  : isOwnBuildPending
                    ? "Cancel this build. A build that already finished keeps its result."
                    : "Compile and bundle theme into immutable R2 preview build"
            }
          >
            {isOwnBuildPending ? (
              <>
                {/* Focus reveals the stop marker as well as hover: the icon is
                    the only thing saying what activating the button now does,
                    and a keyboard reaches it without ever hovering. */}
                <LoaderCircle className="size-3.5 animate-spin text-primary group-hover:hidden group-focus-visible:hidden" />
                {/* Filled square, the stop marker a media transport uses, so it
                    pairs with the play marker the idle state shows. */}
                <Square className="hidden size-3.5 fill-current group-hover:block group-focus-visible:block" />
              </>
            ) : (
              <Play className="size-3.5" />
            )}
          </Button>

          {/*
            Publishing is disabled while it runs, and it is disabled for half a
            dozen other reasons too. Without a state of its own the button just
            greys out, which reads as "not allowed" rather than "working" — so
            the run says so itself. `aria-busy` carries the same fact to a
            screen reader, and the accessible name follows the visible label so
            the two never disagree.
          */}
          <Popover
            open={isPublishNoteOpen && publishUnavailableReason === null}
            onOpenChange={setIsPublishNoteOpen}
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="form"
                size="xs"
                className="gap-1.5"
                aria-busy={publishMutation.isPending || isPublishBuilding}
                data-publish-pending={
                  publishMutation.isPending || isPublishBuilding
                    ? "true"
                    : "false"
                }
                // A page with no content of its own, or one the Theme no
                // longer has, cannot be published from (`pageDocument`):
                // said on the button, so the confirmation never opens for
                // it (opening it commits the layout's queued edits).
                data-publish-unavailable={
                  publishUnavailableReason === null ? undefined : "true"
                }
                title={
                  publishUnavailableReason === null
                    ? undefined
                    : `Cannot publish: ${publishUnavailableReason}`
                }
                disabled={
                  publishUnavailableReason !== null ||
                  !hasUnpublishedChanges ||
                  draftSaveState !== "idle" ||
                  Object.values(themeFileSaveStatus).some(
                    (s) => s === "saving",
                  ) ||
                  Object.values(themeFileSaveErrors).length > 0 ||
                  monacoDirtyFiles.length > 0 ||
                  useThemeWorkspaceStore
                    .getState()
                    .hasUnsavedEdits(workspaceScope) ||
                  useThemeWorkspaceStore
                    .getState()
                    .hasActiveConflictsOrErrors(workspaceScope) ||
                  publishMutation.isPending ||
                  isBuildPending
                }
              >
                {publishMutation.isPending || isPublishBuilding ? (
                  <>
                    <LoaderCircle className="size-3.5 animate-spin" />
                    {/* Publishing builds first when nothing usable exists, so the
                        label names the step actually running rather than implying
                        the release is already being written. */}
                    {isPublishBuilding ? "Building…" : "Publishing…"}
                  </>
                ) : (
                  "Publish"
                )}
              </Button>
            </PopoverTrigger>
            {/*
              A release is otherwise identified by a hex fragment and a
              timestamp, which says nothing about what it contains — so picking
              one to roll back to means opening them one at a time. One line
              written here is what makes the history readable later.

              Optional on purpose: requiring it produces "update" and "fix",
              which is the same non-information with more friction in the way.
            */}
            <PopoverContent align="end" className="w-80 space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="publish-note" className="text-xs">
                  Describe this release{" "}
                  <span className="font-normal text-muted-foreground">
                    (optional)
                  </span>
                </Label>
                <Input
                  id="publish-note"
                  value={publishNote}
                  maxLength={MAX_RELEASE_NOTE_LENGTH}
                  placeholder="Reworded the homepage hero"
                  onChange={(event) => setPublishNote(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (!publishScopeConfirm.disabled) void confirmPublish();
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  You can rename it later from Release history.
                </p>
              </div>
              <EditorPublishScope
                state={publishScope}
                onRetry={() => void publishScopeQueryResult.refetch()}
              />
              <EditorPublishMediaCheck state={publishMediaCheck} />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => setIsPublishNoteOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="form"
                  size="xs"
                  data-publish-confirm
                  disabled={publishScopeConfirm.disabled}
                  onClick={() => void confirmPublish()}
                >
                  {publishScopeConfirm.label}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>
      <EditorLeaveDialog
        prompt={leavePrompt}
        onStay={leaveGuard.stay}
        onLeave={leaveGuard.leave}
        onFinishEdit={leaveGuard.finishEdit}
      />
      {/* Separate notices, never merged: signing in again does not settle
          a Theme that moved on, a dropped connection says nothing about
          either, and the reverse of each. */}
      <div className="col-start-1 row-start-2 flex flex-col">
        <EditorWritesPausedNotice
          gate={writeGate}
          unsavedCount={pausedUnsavedCount}
          saving={isResumingWrites}
          onSignIn={openSignInTab}
          onCheckAgain={() => void checkWriterAgain()}
          onSave={() => void resumePausedWrites()}
        />
        <EditorThemeReadNotice
          failed={currentThemeRead === "unavailable"}
          onRetry={onRetryThemeRead}
        />
        <div inert={editorLock !== null} className="flex flex-col">
          {/* Review finding 1: an Astro click opens Code, which hides the
              Design surface holding the Inspector and the section row. The
              same notice (one focus state) is said here, outside both mode
              surfaces, while Code is shown; in Design those two say it.
              Mounted for the whole Theme, empty while nothing is said, so
              its text is announced when it arrives. Never on TanStack
              Start, whose focus is always null. */}
          {canvasUnavailableForFramework ? (
            <EditorAstroDesignStatusBar
              notice={
                editorMode === "code" && editorLock === null
                  ? astroDesignNotice
                  : null
              }
            />
          ) : null}
          {missingRoutePage ? (
            <div
              role="alert"
              data-editor-page-not-found={missingRoutePage.routePath}
              className="border-b bg-destructive/5 px-4 py-2 text-xs"
            >
              <p className="font-medium text-destructive">Page not found</p>
              <p className="text-muted-foreground">
                {missingRoutePage.routePath} is not a page of this Theme. Its
                content cannot be edited or published here.
              </p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="mt-1"
                onClick={() => {
                  const home =
                    templateForRoute(context.templates, "/") ??
                    context.templates.find(
                      (template) =>
                        !template.routePath && template.type !== "layout",
                    );
                  onSearchChange(
                    home
                      ? toEditorRouteSearch(home, "/")
                      : {
                          template: "index",
                          templateId: undefined,
                          section: undefined,
                          routePath: undefined,
                        },
                  );
                }}
              >
                Back to Home
              </Button>
            </div>
          ) : null}
          {refusedInlineText ? (
            <div
              role="alert"
              data-inline-text-not-saved={refusedInlineText.id}
              className="border-b bg-destructive/5 px-4 py-2 text-xs"
            >
              <p className="font-medium text-destructive">
                Not saved — reselect then type.
              </p>
              <p className="text-muted-foreground">
                Your text for {refusedInlineText.fieldPath} in section{" "}
                {refusedInlineText.sectionId} was not applied. Copy it below;
                selecting the section again will not apply it automatically.
              </p>
              <textarea
                aria-label="Copy text that was not saved"
                readOnly
                rows={2}
                value={refusedInlineText.value}
                className="mt-1 w-full resize-y rounded border bg-background p-2 text-foreground"
              />
            </div>
          ) : null}
          <EditorUnconfirmedSavesNotice
            count={unconfirmedFiles.length + unconfirmedContentCount}
            checking={isCheckingUnconfirmed}
            onCheck={() => void checkUnconfirmedSaves()}
          />
          <EditorSourceConflictNotice
            paths={pendingSourceConflicts}
            saving={isSavingSourceConflicts || loadsInProgress > 0}
            onSave={() => void saveSourceConflicts()}
            onLoadLatest={() => setLoadLatestPlan(planLoadLatestNow())}
          />
          {/* Asks first, and says exactly what is replaced and what is kept:
              the button can replace several files from a general notice. */}
          <AlertDialog
            open={loadLatestPlan !== null}
            onOpenChange={(open) => {
              if (!open) setLoadLatestPlan(null);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Replace your changes with the latest version?
                </AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="space-y-2">
                    {loadLatestPlan && loadLatestPlan.replace.length > 0 ? (
                      <>
                        <p>
                          These files are replaced by the copy the Theme holds
                          now. Your unsaved text in them, and their Undo/Redo
                          history, are discarded. This cannot be undone.
                        </p>
                        <ul
                          className="list-disc pl-5"
                          aria-label="Files to replace"
                        >
                          {loadLatestPlan.replace.map((path) => (
                            <li key={path}>{path}</li>
                          ))}
                        </ul>
                      </>
                    ) : null}
                    {loadLatestPlan && loadLatestPlan.replace.length === 0 ? (
                      <p>No file can be replaced right now.</p>
                    ) : null}
                    {loadLatestPlan && loadLatestPlan.kept.length > 0 ? (
                      <>
                        <p>These files are kept as they are:</p>
                        <ul className="list-disc pl-5" aria-label="Files kept">
                          {loadLatestPlan.kept.map(({ path, reason }) => (
                            <li key={path}>
                              {path}: {reason}.
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : null}
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep my changes</AlertDialogCancel>
                <AlertDialogAction
                  disabled={
                    !loadLatestPlan || loadLatestPlan.replace.length === 0
                  }
                  onClick={() => {
                    if (!loadLatestPlan) return;
                    // Checked again at confirm: a file listed when the
                    // dialog opened may no longer be one to replace.
                    const shown = loadLatestPlan;
                    const now = planLoadLatestNow();
                    const confirmed: LoadLatestPlan = {
                      replace: shown.replace.filter((path) =>
                        now.replace.includes(path),
                      ),
                      kept: [
                        // Kept when the dialog opened, and said so there.
                        ...shown.kept,
                        ...shown.replace.flatMap((path) =>
                          now.replace.includes(path)
                            ? []
                            : [
                                now.kept.find(
                                  (entry) => entry.path === path,
                                ) ?? {
                                  path,
                                  reason: LOAD_LATEST_KEPT_SETTLED,
                                },
                              ],
                        ),
                      ],
                    };
                    setLoadLatestPlan(null);
                    void loadLatestForSourceConflicts(confirmed);
                  }}
                >
                  Replace with the latest
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <EditorPublishHiddenSections
            refusal={hiddenSectionsRefusal}
            activeTemplateId={activeTemplate?.id ?? null}
            onOpenChange={(open) => {
              if (!open) setHiddenSectionsRefusal(null);
            }}
            showAgain={showSectionAgain}
          />
          <EditorStarterUpgradeNotice
            status={context.starterUpgrade}
            reviewRequest={starterReviewRequest}
            storefrontId={workspaceScope.storefrontId}
            themeId={workspaceScope.themeId}
            unsavedCount={
              unsavedWorkspaceFileCount + pendingSourceConflicts.length
            }
            onApplied={async () => {
              await Promise.all([
                queryClient.invalidateQueries({
                  queryKey: storefrontThemeFileQueries.tree(
                    workspaceScope.storefrontId,
                    workspaceScope.themeId,
                  ).queryKey,
                }),
                queryClient.invalidateQueries({
                  queryKey: storefrontThemeQueries.detail(
                    workspaceScope.storefrontId,
                    workspaceScope.themeId,
                  ).queryKey,
                }),
              ]);
              // The Starter's files changed under the route tree: restart
              // through the lifecycle owner, as adding a section does.
              dispatchPreviewLifecycle({ type: "manual-recovery" });
            }}
            // An upgrade that needs Full Start offers the runtime switch the
            // menu uses; switching applies nothing.
            context={context}
            onPreviewRuntimeChanged={retryLivePreview}
          />
          {/* An empty Theme whose Starter init needs Full Start: the editor
              stays open and offers the switch, then initialises again. */}
          <EditorStarterInitNextStep
            context={context}
            error={starterInitMutation.error}
            onInitialise={() => starterInitMutation.mutate()}
            onRuntimeChanged={retryLivePreview}
          />
        </div>
      </div>
      {editorLock ? <EditorLockedPanel reason={editorLock} /> : null}

      {/*
        A build is the compiled artifact, not something the editor can act
        on: none of the section tree, inspector or canvas controls apply to
        it. Shown full-screen so it is read as the store itself rather than
        as one more panel inside the editor, and so the artifact is seen at
        the size a visitor gets instead of inside a scaled canvas.
      */}
      {/* Not over a closed editor: it would cover the notice that says why. */}
      {editorLock ? null : releasePreview ? (
        <RouteFullscreenSurface
          label="Published release"
          onClose={returnToLivePreview}
          bodyClassName="flex min-h-0 flex-col p-0"
          headerLeading={
            <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="size-3" />
                {releasePreview.live ? "Published" : "Published, not live"}
              </span>
              <span className="font-mono text-[11px]">
                {releasePreview.releaseId.slice(0, 8)}
              </span>
              {releasePreview.liveUrl ? (
                <Button variant="outline" size="xs" asChild>
                  <a
                    href={releasePreview.liveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-release-preview-live-site
                  >
                    Open live site
                    <ExternalLink className="size-3.5" />
                  </a>
                </Button>
              ) : null}
            </div>
          }
        >
          {/*
            The release's build, answered with the release's own content. Its
            own origin, granted on the same rule as the Build Preview's.
          */}
          {releasePreviewSecurity?.enabled ? (
            <iframe
              key={`release-preview-${releasePreview.releaseId}`}
              src={releasePreview.url}
              title={`${context.theme.name} published release`}
              sandbox={releasePreviewSecurity.sandbox}
              referrerPolicy="no-referrer"
              data-build-preview="release"
              className="block size-full flex-1 border-0 bg-stone-50"
            />
          ) : null}
        </RouteFullscreenSurface>
      ) : previewMode === "build" && activeBuildPreview ? (
        <RouteFullscreenSurface
          label="Build preview"
          onClose={returnToLivePreview}
          bodyClassName="flex min-h-0 flex-col p-0"
          headerLeading={
            <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="size-3" />
                Immutable Build
              </span>
              <span className="font-mono text-[11px]">
                {activeBuildPreview.id.slice(0, 8)}
              </span>
              <span>·</span>
              <span className="truncate">
                {activeBuildPreview.compilerId} v
                {activeBuildPreview.compilerVersion}
              </span>
            </div>
          }
        >
          {buildDiagnostics !== null && buildDiagnostics !== undefined && (
            <div className="border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
              <span className="font-semibold">Diagnostic: </span>
              {formatBuildDiagnostics(buildDiagnostics)}
            </div>
          )}
          {isolatedPreviewSecurity?.enabled && activeIsolatedPreviewUrl ? (
            // The build's own Worker. Cross-origin is required, not assumed:
            // the same rule as a user-code Live Preview grants the frame its
            // own origin only when that origin is not the editor's.
            <iframe
              key={`isolated-build-preview-${activeBuildPreview.id}`}
              src={activeIsolatedPreviewUrl}
              title={`${context.theme.name} build preview`}
              sandbox={isolatedPreviewSecurity.sandbox}
              referrerPolicy="no-referrer"
              data-build-preview="isolated"
              className="block size-full flex-1 border-0 bg-stone-50"
            />
          ) : activePreviewToken ? (
            <iframe
              key={`build-preview-${activeBuildPreview.id}`}
              src={`/preview-build/${encodeURIComponent(activeBuildPreview.id)}/${encodeURIComponent(activePreviewToken)}/`}
              title={`${context.theme.name} compiled build preview`}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              className="block size-full flex-1 border-0 bg-stone-50"
            />
          ) : (
            <div className="flex size-full flex-1 flex-col items-center justify-center bg-stone-50 p-8 text-center text-stone-700">
              <p className="text-sm font-medium">Preview Token Required</p>
              <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                Theme build succeeded, but preview capability token is missing.
                Please ensure THEME_PREVIEW_SECRET is configured.
              </p>
            </div>
          )}
        </RouteFullscreenSurface>
      ) : null}

      <EditorReleaseHistoryDialog
        open={isReleaseHistoryOpen}
        onOpenChange={(open) => {
          setIsReleaseHistoryOpen(open);
          // Focus is put back by hand rather than left to the dialog: the
          // editor re-renders constantly, and the node the dialog remembered
          // may be gone by the time it closes — which drops a keyboard user at
          // the top of the document with the whole toolbar to tab through
          // again.
          if (!open) {
            requestAnimationFrame(() =>
              releaseHistoryTriggerRef.current?.focus(),
            );
          }
        }}
        storefrontId={context.storefront.id}
        themeId={context.theme.id}
        activeReleaseId={context.storefront.activeReleaseId}
      />

      <EditorCodeModeSurface
        active={editorMode === "code"}
        preload={shouldPreloadCodeWorkspace}
        locked={editorLock !== null}
      >
        <Suspense
          fallback={
            <div
              className="flex flex-1 items-center justify-center gap-2 bg-background text-sm text-muted-foreground"
              role="status"
            >
              <LoaderCircle className="size-4 animate-spin text-primary" />
              Loading Code Workspace…
            </div>
          }
        >
          <EditorCodeWorkspace
            ref={editorCodeWorkspaceRef}
            storefrontId={context.storefront.id}
            themeId={context.theme.id}
            files={effectiveThemeFiles}
            tree={themeTree}
            binaryFiles={themeFilesQuery.data?.binaryFiles}
            initialActiveFilePath={activeCodeFilePath}
            jumpLocation={jumpLocation}
            onResolveConflict={handleResolveConflict}
            onRestartPreview={retryLivePreview}
            onReviewStarterUpgrade={requestStarterReview}
            onThemeFilesMoved={handleThemeFilesMoved}
            onDirtyFilesChange={setMonacoDirtyFiles}
            // Typing in Code while a navigation waits on a save cancels it,
            // as typing in the Inspector does.
            onAuthorInput={leaveGuard.noteInput}
            onSaveFile={handleUnifiedSaveFile}
            onPreviewFilesChange={(files, options) =>
              postPreviewThemeFiles(files, {
                preserveCanvasPosition: true,
                justSavedPaths: options?.resend,
              })
            }
            onBuildPreview={() => void handleToolbarBuildPreview()}
            externalDiagnostics={buildDiagnostics}
            dependencySourceRevisionId={dependencySourceRevisionId}
            framework={context.theme.framework}
          />
        </Suspense>
      </EditorCodeModeSurface>

      <EditorModeSurface
        active={editorMode === "design"}
        locked={editorLock !== null}
        className="flex-1 overflow-hidden bg-muted/40 max-md:flex-col"
        surfaceRef={designSurfaceRef}
        style={
          {
            [LEFT_PANEL_WIDTH_VARIABLE]: `${leftPanelWidth}px`,
            [RIGHT_PANEL_WIDTH_VARIABLE]: `${rightPanelWidth}px`,
          } as React.CSSProperties
        }
      >
        <EditorSectionsPanel
          style={LEFT_PANEL_STYLE}
          documentPresentationReady={sectionPresentationReady}
          documentPresentationPausedReason={
            presentationCannotConfirm
              ? PREVIEW_PRESENTATION_UNCONFIRMABLE_MESSAGE
              : frameShowsOtherPage
                ? PREVIEW_OTHER_PAGE_PAUSED_MESSAGE
                : null
          }
          context={routeBackedContext}
          search={search}
          onSearchChange={handleSectionsSearchChange}
          onSectionOrderChange={syncPreviewSectionOrder}
          onSaveStateChange={setDraftSaveState}
          onReorderSections={
            activeThemeRoute &&
            sectionPresentationReady &&
            !sectionsUnavailableForFramework
              ? handleReorderSections
              : undefined
          }
          onToggleSectionEnabled={
            sectionsUnavailableForFramework
              ? undefined
              : handleSectionToggleEnabled
          }
          activeRoute={activeThemeRoute}
          routeStructurePending={routeStructurePending}
          sharedSectionIds={sectionModel.sharedSectionIds}
          themeFilePaths={previewThemeFilePaths}
          sharedLayoutPaths={sharedLayoutPaths}
          detachableSectionIds={detachableSectionIds}
          sourceLayoutRoots={sourceLayoutRoots}
          editableNodes={
            previewStructure?.key === previewKey
              ? previewStructure.nodes
              : undefined
          }
          activeSelection={editableSelection}
          onSelectEditableNode={handleEditableNodeSelect}
          themeRoutes={themeRouteRegistry.routes.filter(
            (route) => route.kind === "route",
          )}
          dynamicRoutesNotOpenable={documentNavigation}
          onPrefetchThemeRoute={handlePrefetchThemeRoute}
          onOpenThemeRoute={handleOpenThemeRoute}
          onOpenThemeRouteCode={handleOpenThemeRouteCode}
          sectionsUnavailableForFramework={sectionsUnavailableForFramework}
          astroSectionNotice={astroDesignNotice}
          onAddPage={
            sectionsUnavailableForFramework ? undefined : handleAddPage
          }
          onDeletePage={
            sectionsUnavailableForFramework ? undefined : handleDeletePage
          }
          pendingPageMutations={pendingPageMutations}
          sectionOptions={routeSectionOptions}
          onAddSection={
            activeThemeRoute && !sectionsUnavailableForFramework
              ? handleAddSection
              : undefined
          }
          unboundSectionCandidates={sectionModel.unboundSections}
          onBindSection={
            (activeThemeRoute || layoutStructure.unboundSections.length > 0) &&
            !sectionsUnavailableForFramework
              ? handleBindSection
              : undefined
          }
          onDeleteSection={
            activeThemeRoute &&
            activeRouteSections.length > 0 &&
            !sectionsUnavailableForFramework
              ? handleDeleteSection
              : undefined
          }
          onDetachSection={
            activeThemeRoute && !sectionsUnavailableForFramework
              ? handleDetachSection
              : undefined
          }
          onRenameSection={
            sectionsUnavailableForFramework ? undefined : handleRenameSection
          }
          onDeleteEditableNode={
            sectionsUnavailableForFramework
              ? undefined
              : handleDeleteEditableNode
          }
        />

        {/* Left Panel Resizer */}
        <div
          role="separator"
          aria-label="Resize sections panel"
          aria-orientation="vertical"
          aria-valuemin={MIN_LEFT_PANEL_WIDTH}
          aria-valuemax={MAX_LEFT_PANEL_WIDTH}
          aria-valuenow={leftPanelWidth}
          tabIndex={0}
          {...leftPanelResize.handlers}
          className="group relative z-30 flex w-2 -ml-1 cursor-col-resize touch-none select-none items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset max-md:hidden"
          title="Drag to resize sections panel. Arrow keys adjust, Home/End jump to the limits, double-click resets."
        >
          <div className="h-8 w-1 rounded-full bg-border group-hover:bg-primary group-active:bg-primary transition-colors" />
        </div>

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-md:hidden">
          <div
            ref={canvasViewportRef}
            className="relative min-h-0 flex-1 touch-none select-none overflow-hidden cursor-grab data-[panning=true]:cursor-grabbing"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={finishCanvasPan}
            onPointerCancel={finishCanvasPan}
            onDoubleClick={resetCanvas}
            onKeyDown={handleCanvasKeyDown}
            role="region"
            tabIndex={0}
            aria-describedby="storefront-canvas-instructions"
            aria-label="Storefront preview canvas. Use the mouse wheel to scroll, Control plus wheel to zoom, and drag to pan."
            style={
              {
                "--morph-canvas-x": `${canvasTransform.x}px`,
                "--morph-canvas-y": `${canvasTransform.y}px`,
                "--morph-canvas-scale": String(canvasTransform.scale),
                "--morph-canvas-half-width": `${(previewWidth * canvasTransform.scale) / 2}px`,
                "--morph-canvas-scaled-height": `${previewFrameHeight * canvasTransform.scale}px`,
                contain: "strict",
              } as CSSProperties
            }
          >
            <span id="storefront-canvas-instructions" className="sr-only">
              Use the mouse wheel to scroll the storefront. Hold Control while
              using the mouse wheel, or use plus and minus keys, to zoom. Drag
              or use the arrow keys to pan. Press zero to reset the canvas.
            </span>
            <div
              className={cn(
                "absolute left-1/2 top-12 will-change-transform transition-opacity duration-200 z-30",
                isPreviewLoading && previewUrl
                  ? "pointer-events-none opacity-0"
                  : "opacity-100",
              )}
              style={{
                width: previewWidth,
                transform:
                  "translate3d(calc(-50% + var(--morph-canvas-x)), var(--morph-canvas-y), 0) scale(var(--morph-canvas-scale))",
                transformOrigin: "top center",
              }}
            >
              <div
                className={cn(
                  "relative overflow-hidden border bg-background shadow-xl",
                  search.viewport !== "desktop" && "rounded-lg",
                )}
                style={{
                  height: previewFrameHeight,
                }}
              >
                {previewUrl ? (
                  <iframe
                    ref={previewIframeRef}
                    key={previewKey}
                    src={framedPreviewSrc ?? previewUrl}
                    title={`${activeTemplate?.name ?? context.theme.name} storefront preview`}
                    sandbox={
                      livePreviewSecurity.enabled
                        ? livePreviewSecurity.sandbox
                        : undefined
                    }
                    referrerPolicy="same-origin"
                    scrolling="no"
                    className="block size-full border-0 bg-stone-50"
                    onLoad={() => {
                      if (!previewKey) return;
                      // A document with no channel in its URL (a link, a
                      // form or a redirect brought it here) is offered one:
                      // it takes it only after the preview host agrees this
                      // editor and session opened the frame.
                      const accessEntry = previewAccessFlowRef.current;
                      const offeredWindow = previewIframeRef.current?.contentWindow;
                      const offeredOrigin = previewSourceOriginRef.current;
                      if (
                        previewAccessMode === "pv-exchange" &&
                        accessEntry?.issued &&
                        accessEntry.key === previewKey &&
                        offeredWindow &&
                        offeredOrigin
                      ) {
                        offeredWindow.postMessage(
                          channelOfferMessage({
                            flowId: accessEntry.flow.flowId,
                            previewSession: previewSessionRef.current,
                            bootstrapNonce: previewChannelOffersRef.current.issue(
                              previewKey,
                              Date.now(),
                            ),
                          }),
                          offeredOrigin,
                        );
                      }
                      syncPreviewViewportHeight();
                      syncPreviewSection();
                      syncPreviewSelectionMode();
                      syncPreviewSpacingOverlay();
                      requestPreviewSize();
                    }}
                  />
                ) : activeTemplate ? (
                  <div className="size-full bg-muted/20" aria-hidden="true" />
                ) : (
                  <div className="flex size-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
                    No template is available for preview.
                  </div>
                )}

                {/* Comment Click Overlay when in Comment Mode & Open tab (disabled in Resolved tab) */}
                {isCommentMode && commentFilter === "open" ? (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label="Click to place comment pin"
                    className="absolute inset-0 z-20 cursor-crosshair select-none"
                    onPointerDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        beginCanvasPan(
                          "canvas",
                          e.pointerId,
                          e.clientX,
                          e.clientY,
                        );
                        return;
                      }
                      e.stopPropagation();
                    }}
                    onPointerMove={(e) => {
                      moveCanvasPan(
                        "canvas",
                        e.pointerId,
                        e.clientX,
                        e.clientY,
                      );
                    }}
                    onPointerUp={(e) => {
                      if (e.button === 1) {
                        endCanvasPan("canvas", e.pointerId);
                        return;
                      }
                      e.stopPropagation();
                    }}
                    onPointerCancel={(e) => {
                      if (e.button === 1) {
                        endCanvasPan("canvas", e.pointerId);
                        return;
                      }
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      // If an existing thread or draft pin is open, clicking outside closes it first
                      if (activeCommentThreadId || draftCommentPin) {
                        setActiveCommentThreadId(null);
                        setDraftCommentPin(null);
                        return;
                      }

                      const rect = e.currentTarget.getBoundingClientRect();
                      if (rect.width <= 0 || rect.height <= 0) return;
                      const x = ((e.clientX - rect.left) / rect.width) * 100;
                      const y = ((e.clientY - rect.top) / rect.height) * 100;
                      setDraftCommentPin({
                        x: Math.max(2, Math.min(98, Math.round(x * 10) / 10)),
                        y: Math.max(2, Math.min(98, Math.round(y * 10) / 10)),
                      });
                    }}
                  />
                ) : null}
              </div>

              {/* Canvas Comments Pins & Floating Thread Popovers (unclipped layer) */}
              {activeTemplate && isCommentMode ? (
                <div
                  className="pointer-events-none absolute inset-0 z-30"
                  style={{ height: previewFrameHeight }}
                >
                  <EditorCanvasComments
                    storefrontId={context.storefront.id}
                    themeId={context.theme.id}
                    templateId={activeTemplate.id}
                    activeGroupId={activeGroupId}
                    onActiveGroupChange={handleSelectGroup}
                    filter={commentFilter}
                    threads={commentThreads}
                    isCommentMode={isCommentMode}
                    activeThreadId={activeCommentThreadId}
                    onActiveThreadChange={handleSelectCommentThread}
                    draftPin={draftCommentPin}
                    onDraftPinChange={setDraftCommentPin}
                    previewWidth={previewWidth}
                    currentUser={currentUser}
                    canvasScale={canvasTransform.scale}
                  />
                </div>
              ) : null}
            </div>

            {isPreviewLoading ? (
              <div
                className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center gap-2 text-sm text-muted-foreground"
                role="status"
              >
                <LoaderCircle className="size-7 animate-spin text-muted-foreground" />
                <span>{previewLifecycleStatus}</span>
              </div>
            ) : (
              <>
                <PreviewSizeControl
                  width={previewWidth}
                  height={previewFrameHeight}
                  canvasTransform={canvasTransform}
                  onWidthPreview={updatePreviewWidth}
                  onWidthChange={applyPreviewWidth}
                  isWidthLocked={isWidthLocked}
                  onToggleLock={() => setIsWidthLocked((prev) => !prev)}
                />
                {!isWidthLocked ? (
                  <>
                    <div
                      role="separator"
                      aria-label="Resize storefront preview from its left edge"
                      aria-orientation="vertical"
                      aria-valuemin={MIN_PREVIEW_WIDTH}
                      aria-valuemax={MAX_PREVIEW_WIDTH}
                      aria-valuenow={previewWidth}
                      tabIndex={0}
                      className="group absolute z-20 flex w-5 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center outline-none"
                      style={{
                        left: "clamp(0.75rem, calc(50% + var(--morph-canvas-x) - var(--morph-canvas-half-width)), calc(100% - 0.75rem))",
                        top: "max(0px, calc(3rem + var(--morph-canvas-y)))",
                        bottom:
                          "max(0px, calc(100% - 3rem - var(--morph-canvas-y) - var(--morph-canvas-scaled-height)))",
                      }}
                      title="Drag the page edge to resize the preview symmetrically"
                      onPointerDown={handleResizePointerDown("left")}
                      onPointerMove={handleResizePointerMove}
                      onPointerUp={finishPreviewResize}
                      onPointerCancel={finishPreviewResize}
                      onKeyDown={handleResizeKeyDown}
                    >
                      <span className="h-full w-px bg-border/70 group-hover:bg-primary group-focus-visible:bg-primary" />
                      <span className="absolute top-1/2 h-16 w-1 -translate-y-1/2 rounded-full bg-border shadow-sm group-hover:bg-primary group-focus-visible:bg-primary" />
                    </div>
                    <div
                      role="separator"
                      aria-label="Resize storefront preview from its right edge"
                      aria-orientation="vertical"
                      aria-valuemin={MIN_PREVIEW_WIDTH}
                      aria-valuemax={MAX_PREVIEW_WIDTH}
                      aria-valuenow={previewWidth}
                      tabIndex={0}
                      className="group absolute z-20 flex w-5 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center outline-none"
                      style={{
                        left: "clamp(0.75rem, calc(50% + var(--morph-canvas-x) + var(--morph-canvas-half-width)), calc(100% - 0.75rem))",
                        top: "max(0px, calc(3rem + var(--morph-canvas-y)))",
                        bottom:
                          "max(0px, calc(100% - 3rem - var(--morph-canvas-y) - var(--morph-canvas-scaled-height)))",
                      }}
                      title="Drag the page edge to resize the preview symmetrically"
                      onPointerDown={handleResizePointerDown("right")}
                      onPointerMove={handleResizePointerMove}
                      onPointerUp={finishPreviewResize}
                      onPointerCancel={finishPreviewResize}
                      onKeyDown={handleResizeKeyDown}
                    >
                      <span className="h-full w-px bg-border/70 group-hover:bg-primary group-focus-visible:bg-primary" />
                      <span className="absolute top-1/2 h-16 w-1 -translate-y-1/2 rounded-full bg-border shadow-sm group-hover:bg-primary group-focus-visible:bg-primary" />
                    </div>
                  </>
                ) : null}
              </>
            )}

            {/* Always mounted: its live region must exist before the notice
                appears in it, or screen readers may not announce it. */}
            <PreviewClientOnlyNotice
              content={previewClientOnlyNotice}
              // One notice per start: a new start's answer replaces it, and
              // brings it back if the author dismissed the last one.
              startKey={previewServer.dataUpdatedAt}
              onOpenFile={handleJumpToCode}
            />

            {olderBridgeReloaded !== null &&
            olderBridgeReloaded === previewKey ? (
              // Quiet and in place: nothing was taken from the frame, and
              // only a reload the author asks for brings it back in step.
              <div
                role="status"
                className="pointer-events-none absolute right-3 top-12 z-30 max-w-[min(22rem,calc(100%-1.5rem))] rounded-md border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-sm"
              >
                {PREVIEW_OLDER_BRIDGE_RELOADED_MESSAGE}
              </div>
            ) : null}

            {liveTypingUnavailable !== null ? (
              // Quiet and in place, not a toast per keystroke: the field
              // still saves, and the canvas shows the value once it has.
              // Top right of the canvas, clear of the client-only notice
              // (bottom left) and the canvas toolbar (bottom centre).
              <div
                role="status"
                className="pointer-events-none absolute right-3 top-3 z-30 max-w-[min(22rem,calc(100%-1.5rem))] rounded-md border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-sm"
              >
                {LIVE_TYPING_UNAVAILABLE_MESSAGE}
              </div>
            ) : null}

            {frameReorderProposal ? (
              // W1 change 1: a move dropped in the preview that would rewrite
              // Theme source. Only these controls, in editor chrome, commit
              // it: a click, or Enter while Apply itself has focus. Nothing
              // takes focus here, so an Enter elsewhere never applies it.
              <div
                role="group"
                aria-label="Move proposed in the preview"
                data-frame-reorder-proposal=""
                className="absolute left-1/2 top-3 z-50 flex max-w-[min(36rem,calc(100%-1.5rem))] -translate-x-1/2 items-center gap-2 rounded-lg border bg-background/95 px-3 py-2 text-sm shadow-lg backdrop-blur-sm"
              >
                <span className="min-w-0 truncate text-foreground">
                  {frameReorderProposalText(frameReorderProposal)}
                </span>
                <Button
                  type="button"
                  size="sm"
                  onClick={applyFrameReorderProposal}
                >
                  Apply
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={cancelFrameReorderProposal}
                >
                  Cancel
                </Button>
              </div>
            ) : null}

            {frameFollowPrompt ? (
              // W1 change 3: the frame went to another page while something
              // was unsaved. The editor stayed; Go there is the author's
              // navigation, and only it lets the leave guard send anything.
              <div
                role="group"
                aria-label="The preview moved to another page"
                data-frame-follow-prompt=""
                className="absolute left-1/2 top-16 z-50 flex max-w-[min(36rem,calc(100%-1.5rem))] -translate-x-1/2 items-center gap-2 rounded-lg border bg-background/95 px-3 py-2 text-sm shadow-lg backdrop-blur-sm"
              >
                <span className="min-w-0 truncate text-foreground">
                  {frameFollowPromptText(frameFollowPrompt.routePath)}
                </span>
                <Button type="button" size="sm" onClick={goToFrameFollowPage}>
                  Go there
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={stayOffFrameFollowPage}
                >
                  Stay
                </Button>
              </div>
            ) : null}

            {presentationCannotConfirm ? (
              // The existing recovery surface, with the true reason: this
              // frame cannot acknowledge what it shows.
              <div
                role="alert"
                data-testid="preview-presentation-unconfirmable"
                className={cn(
                  "absolute left-1/2 z-50 flex max-w-md -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm",
                  // Below the failed-preview alert when both are shown.
                  previewLifecycle.phase === "failed" ? "top-40" : "top-16",
                )}
              >
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
                <div className="min-w-0">
                  <p className="text-foreground">
                    {PREVIEW_PRESENTATION_UNCONFIRMABLE_MESSAGE}
                  </p>
                  {unsupportedRefreshFailed ? (
                    <p className="mt-1 text-muted-foreground">
                      {PREVIEW_UNSUPPORTED_REFRESH_FAILED_MESSAGE}
                    </p>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={retryLivePreview}
                  >
                    {unsupportedRefreshFailed || presentationAckStalledNow
                      ? "Reload preview"
                      : "Retry Preview"}
                  </Button>
                </div>
              </div>
            ) : null}

            {documentNavigationNotice?.kind === "status" ? (
              // A page switch in a preview that navigates as documents (D3):
              // quiet while the other page loads.
              <div
                role="status"
                data-testid="preview-document-navigation"
                className="pointer-events-none absolute left-3 top-3 z-30 max-w-[min(22rem,calc(100%-1.5rem))] rounded-md border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-sm"
              >
                {documentNavigationNotice.message}
              </div>
            ) : null}

            {documentNavigationNotice?.kind === "alert" &&
            previewLifecycle.phase !== "failed" ? (
              <div
                role="alert"
                data-testid="preview-document-navigation"
                className="absolute left-1/2 top-16 z-50 flex max-w-md -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm"
              >
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
                <div className="min-w-0">
                  <p className="text-foreground">
                    {documentNavigationNotice.message}
                  </p>
                  {documentNavigationNotice.retry ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      onClick={retryLivePreview}
                    >
                      Retry Preview
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {previewLifecycle.phase === "theme-error" &&
            previewLifecycle.compileFailure ? (
              <PreviewCompileErrorAlert
                failure={previewLifecycle.compileFailure}
                files={previewThemeFiles}
                onOpenFile={handleJumpToCode}
              />
            ) : null}

            {previewLifecycle.phase === "failed" && previewLifecycle.message ? (
              <div
                role="alert"
                className="absolute left-1/2 top-16 z-50 flex max-w-md -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm"
              >
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
                <div className="min-w-0">
                  <p className="text-foreground">{previewLifecycle.message}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={retryLivePreview}
                  >
                    Retry Preview
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          <EditorControls
            context={context}
            search={search}
            onSearchChange={onSearchChange}
            onRouteIntent={handleRouteIntent}
            onPrefetchRoute={handlePrefetchThemeRoute}
            themeRoutes={themeRouteRegistry.routes.filter(
              (route) =>
                route.kind === "route" &&
                // The navigator only opens; a pattern has no address (D3).
                !(documentNavigation && route.dynamic),
            )}
            isSelectionMode={isSelectionMode}
            onSelectionModeChange={(enabled) => {
              autoEnabledSelectionForStylesRef.current = false;
              setIsSelectionMode(enabled);
              if (enabled && isCommentMode) {
                handleExitCommentMode();
              }
            }}
            spacingOverlayMode={spacingOverlayMode}
            onSpacingOverlayModeChange={setSpacingOverlayMode}
            onPreviewRuntimeChanged={retryLivePreview}
            onOpenPreviewTab={
              previewAccessMode === "pv-exchange" && previewUrl
                ? openPreviewTab
                : null
            }
            isCommentMode={isCommentMode}
            onCommentModeChange={(enabled) => {
              autoEnabledSelectionForStylesRef.current = false;
              if (enabled) {
                setIsCommentMode(true);
                setIsSelectionMode(false);
                if (commentGroups.length > 0) {
                  const targetGroupId = activeGroupId ?? commentGroups[0].id;
                  const targetGroup =
                    commentGroups.find((g) => g.id === targetGroupId) ??
                    commentGroups[0];
                  if (targetGroup && targetGroup.viewportWidth > 0) {
                    applyPreviewWidth(targetGroup.viewportWidth, true);
                    setIsWidthLocked(true);
                  }
                }
              } else {
                handleExitCommentMode();
              }
            }}
            onRefresh={retryLivePreview}
          />
        </main>

        {/* Right Panel Resizer */}
        <div
          role="separator"
          aria-label="Resize assistant and styles panel"
          aria-orientation="vertical"
          aria-valuemin={MIN_RIGHT_PANEL_WIDTH}
          aria-valuemax={MAX_RIGHT_PANEL_WIDTH}
          aria-valuenow={rightPanelWidth}
          tabIndex={0}
          {...rightPanelResize.handlers}
          className="group relative z-30 flex w-2 -mr-1 cursor-col-resize touch-none select-none items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset max-md:hidden"
          title="Drag to resize assistant panel. Arrow keys adjust, Home/End jump to the limits, double-click resets."
        >
          <div className="h-8 w-1 rounded-full bg-border group-hover:bg-primary group-active:bg-primary transition-colors" />
        </div>

        <div
          className="contents"
          onCompositionStart={() => {
            inspectorComposingRef.current = true;
            setInspectorComposing(true);
          }}
          onCompositionEnd={() => {
            inspectorComposingRef.current = false;
            setInspectorComposing(false);
          }}
        >
          <EditorAssistantPanel
          contentResetEpoch={contentResetEpoch}
          documentPresentationReady={sectionPresentationReady}
          documentPresentationEstablished={
            sectionPresentationReady || isSectionPresentationPageEstablished()
          }
          documentPresentationPausedReason={
            presentationCannotConfirm
              ? PREVIEW_PRESENTATION_UNCONFIRMABLE_MESSAGE
              : frameShowsOtherPage
                ? PREVIEW_OTHER_PAGE_PAUSED_MESSAGE
                : null
          }
          inspectorDocumentKey={inspectorDocumentKey}
          astroDesignNotice={astroDesignNotice}
          astroContent={astroInspectorContent}
          style={RIGHT_PANEL_STYLE}
          sharedLayoutPaths={sharedLayoutPaths}
          sectionTemplatePaths={sectionTemplatePaths}
          routeSourcePath={activeThemeRoute?.sourcePath ?? null}
          onPromoteText={handlePromoteText}
          onResetContentFields={handleResetContentFields}
          onCreatePageCopy={activeThemeRoute ? handleDetachSection : undefined}
          // Same nodes the sections tree uses, so the Content tab can fall back
          // to document order when a component declares no `contentFields`.
          editableNodes={
            previewStructure?.key === previewKey
              ? previewStructure.nodes
              : undefined
          }
          context={routeBackedContext}
          search={search}
          isCommentMode={isCommentMode}
          commentFilter={commentFilter}
          onCommentFilterChange={setCommentFilter}
          commentGroups={commentGroups}
          activeCommentGroupId={activeGroupId}
          onSelectCommentGroup={handleSelectGroup}
          onCreateCommentGroup={() => createGroupMutation.mutate()}
          commentThreads={commentThreads}
          activeCommentThreadId={activeCommentThreadId}
          onSelectCommentThread={handleSelectCommentThread}
          previewWidth={previewWidth}
          themeFiles={effectiveThemeFiles}
          selection={editableSelection}
          listWriteStatuses={(() => {
            const sectionId = editableSelection?.sectionId;
            const requestedTemplateId = sectionId
              ? templateIdForSection(sectionId)
              : null;
            if (!sectionId || !requestedTemplateId) return {};
            const ownerId =
              routeTemplateIdsRef.current.get(requestedTemplateId) ??
              requestedTemplateId;
            const matchesOwner = (key: string) => {
              const templateId = templateIdOfPendingContentKey(key, sectionId);
              return (
                templateId !== null && sameTemplateOwner(templateId, ownerId)
              );
            };
            const statuses: Record<string, InspectorListWriteStatus> = {};
            const mark = (
              fieldPath: string,
              update: Partial<InspectorListWriteStatus>,
            ) => {
              const next = Object.assign(
                {
                  notSaved: false,
                  conflict: false,
                  unknown: false,
                  savedChange: false,
                  busy: false,
                },
                statuses[fieldPath],
                update,
              );
              next.busy =
                discarding &&
                discardDialogTarget?.sectionId === sectionId &&
                discardDialogTarget.fieldPath === fieldPath;
              statuses[fieldPath] = next;
            };
            for (const entry of Object.values(listConflicts)) {
              if (entry.sectionId !== sectionId) continue;
              if (!sameTemplateOwner(entry.templateId, ownerId)) continue;
              for (const path of entry.lists)
                mark(path, { notSaved: true, conflict: true });
            }
            for (const [key, entry] of pendingPropsMapRef.current) {
              if (entry.sectionId !== sectionId || !matchesOwner(key)) continue;
              const serverRefused =
                Boolean(contentConflicts[key]) ||
                failedContentKeysRef.current.has(key);
              for (const path of entry.listActionPaths ?? []) {
                const blockedBeforeSend = Object.entries(
                  entry.fields ?? {},
                ).some(
                  ([fieldPath, field]) =>
                    (fieldPath === path || fieldPath.startsWith(`${path}.`)) &&
                    field.rejected,
                );
                if (serverRefused) {
                  mark(path, { notSaved: true, kind: "server-refused" });
                } else if (blockedBeforeSend) {
                  mark(path, { notSaved: true, kind: "blocked-before-send" });
                }
              }
            }
            for (const [key, entry] of unconfirmedContentRef.current) {
              if (entry.sectionId !== sectionId || !matchesOwner(key)) continue;
              // The discard guard's own overlap rule: a list (nested ones
              // included) is marked exactly when its discard is refused.
              for (const path of contentEntryStatusPaths(entry))
                mark(path, {
                  notSaved: true,
                  unknown: true,
                  kind: "outcome-unknown",
                });
            }
            for (const [key, paths] of Object.entries(savedListChanges)) {
              if (!matchesOwner(key)) continue;
              for (const path of paths) mark(path, { savedChange: true });
            }
            return statuses;
          })()}
          listReset={
            listReset && {
              ...listReset,
              // Applied only to this page's section of that id; another
              // page's reset is spent, never poured into it (R2-1).
              ownedHere: (() => {
                const here = templateIdForSection(listReset.sectionId);
                return (
                  here !== null &&
                  sameSectionTarget(listReset, {
                    templateId: here,
                    sectionId: listReset.sectionId,
                  })
                );
              })(),
            }
          }
          onListResetApplied={acknowledgeListReset}
          historyAnswered={inspectorHistoryAnswered}
          onDiscardListConflict={openListDiscard}
          activeComputedStyleRevision={activeComputedStyleRevision}
          activeViewport={search.viewport}
          onUpdateThemeFileStyle={handleUpdateThemeFileStyle}
          onPreviewSelectionStyle={previewSelectionStyle}
          onPreviewSelectionField={previewSelectionField}
          onRepairThemeLinkBinding={handleRepairThemeLinkBinding}
          onSwitchThemeLinkElement={handleSwitchThemeLinkElement}
          onSectionPropsChange={handleSectionPropsChange}
          onSectionContentBlur={handleSectionContentBlur}
          contentBasisForSection={contentBasisForSection}
          heldContentForSection={heldContentForSection}
          acceptedPropsForSection={acceptedSectionProps}
          listBehindAcceptedForSection={listBehindAccepted}
          valueBehindAcceptedForSection={valueBehindAccepted}
          inlineTextCommit={inlineTextCommit}
          onCodeComponentPropsChange={handleCodeComponentPropsChange}
          onJumpToCode={handleJumpToCode}
          onTabChange={setAssistantPanelTab}
          selectionSourceCurrent={isSelectionSourceCurrent(editableSelection)}
          />
        </div>

        <EditorSmallScreenNotice />
      </EditorModeSurface>
    </div>
  );
}

function PreviewSizeControl({
  width,
  height,
  canvasTransform,
  onWidthPreview,
  onWidthChange,
  isWidthLocked = false,
  onToggleLock,
}: {
  width: number;
  height: number;
  canvasTransform: CanvasTransform;
  onWidthPreview: (width: number) => void;
  onWidthChange: (width: number) => void;
  isWidthLocked?: boolean;
  onToggleLock?: () => void;
}) {
  const viewport = resolvePreviewViewport(width);
  const SizeIcon =
    viewport === "desktop"
      ? Monitor
      : viewport === "tablet"
        ? Tablet
        : Smartphone;

  return (
    <div
      className="absolute z-20 flex h-7 -translate-y-full items-center gap-2 rounded-md border bg-popover px-2 text-xs text-popover-foreground shadow-sm outline-none focus-within:ring-2 focus-within:ring-ring hover:bg-accent"
      style={{
        left: "max(0.5rem, calc(50% + var(--morph-canvas-x) - var(--morph-canvas-half-width)))",
        top: "calc(3rem + var(--morph-canvas-y) - 0.5rem)",
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <SizeIcon className="size-3.5 text-muted-foreground" />
      <ScrubbableNumberInput
        value={width}
        min={MIN_PREVIEW_WIDTH}
        max={MAX_PREVIEW_WIDTH}
        step={1}
        disabled={isWidthLocked}
        scrubPixelsPerStep={canvasTransform.scale}
        suffix={` × ${height}`}
        ariaLabel="Preview width in pixels"
        onValuePreview={(value) => onWidthPreview(clampPreviewWidth(value))}
        onValueChange={(value) => onWidthChange(clampPreviewWidth(value))}
        inputClassName="h-5 w-9 min-w-8 rounded-sm border-0 bg-transparent p-0 text-xs shadow-none focus-visible:ring-1"
      />
      <span className="sr-only capitalize">{viewport} breakpoint</span>

      {onToggleLock ? (
        <button
          type="button"
          onClick={onToggleLock}
          className={cn(
            "ml-0.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors select-none",
            isWidthLocked
              ? "bg-primary/15 text-primary hover:bg-primary/25 font-semibold"
              : "bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground",
          )}
          title={
            isWidthLocked
              ? "Width is locked (Click to unlock)"
              : "Width is unlocked (Click to lock)"
          }
        >
          {isWidthLocked ? (
            <Lock className="size-2.5" />
          ) : (
            <Unlock className="size-2.5" />
          )}
          <span>{isWidthLocked ? "Locked" : "Unlocked"}</span>
        </button>
      ) : null}
    </div>
  );
}

function EditorSmallScreenNotice() {
  return (
    <section className="hidden min-h-0 items-center justify-center p-6 text-center max-md:flex">
      <div className="max-w-sm">
        <div className="mx-auto flex size-10 items-center justify-center rounded-lg border bg-component shadow-xs">
          <AppWindow className="size-4 text-muted-foreground" />
        </div>
        <h1 className="mt-4 text-base font-semibold">
          A larger screen is required
        </h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          The visual editor currently supports desktop authoring. Increase the
          window width to access sections, the canvas, styles, and AI tools.
        </p>
      </div>
    </section>
  );
}

const editorCompactRadioItemClassName =
  "h-6 py-0 pr-1.5 pl-6 text-xs leading-none [&>span:first-child]:left-1.5";

function EditorControls({
  context,
  search,
  onSearchChange,
  onRouteIntent,
  onPrefetchRoute,
  themeRoutes,
  isSelectionMode,
  onSelectionModeChange,
  spacingOverlayMode,
  onSpacingOverlayModeChange,
  onPreviewRuntimeChanged,
  onOpenPreviewTab,
  isCommentMode,
  onCommentModeChange,
  onRefresh,
}: {
  context: StorefrontThemeEditorDTO;
  search: StorefrontThemeEditorSearch;
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void;
  onRouteIntent: (routePath?: string) => void;
  onPrefetchRoute: (route: ThemeRouteRecord) => void;
  themeRoutes: readonly ThemeRouteRecord[];
  isSelectionMode: boolean;
  onSelectionModeChange: (enabled: boolean) => void;
  spacingOverlayMode: PreviewSpacingOverlayMode;
  onSpacingOverlayModeChange: (mode: PreviewSpacingOverlayMode) => void;
  /** Restarts the Live Preview once the Theme records another runtime. */
  onPreviewRuntimeChanged: () => void;
  /** Opens the preview in its own tab; null while the preview has no `pv-` host. */
  onOpenPreviewTab: (() => void) | null;
  isCommentMode: boolean;
  onCommentModeChange: (enabled: boolean) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-5 z-40 flex justify-center px-3">
      <EditorToolbar
        aria-label="Storefront canvas controls"
        className="pointer-events-auto"
        // The toolbar lives inside the canvas pan surface. Stop its pointer
        // events from reaching the canvas handler, which otherwise captures
        // the pointer for panning and prevents the button click from firing.
        onPointerDown={(event) => event.stopPropagation()}
      >
        <Button
          variant={isSelectionMode ? "toolbarActive" : "ghost"}
          size="icon"
          className="size-7 shrink-0"
          aria-label={
            isSelectionMode
              ? "Disable section selection"
              : "Enable section selection"
          }
          aria-pressed={isSelectionMode}
          title={
            isSelectionMode
              ? "Exit section selection mode"
              : "Select sections on the page"
          }
          onClick={() => onSelectionModeChange(!isSelectionMode)}
        >
          <MousePointer2 />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant={spacingOverlayMode === "off" ? "ghost" : "toolbarActive"}
              size="icon"
              className="size-7 shrink-0"
              aria-label="Canvas spacing overlay"
              aria-pressed={spacingOverlayMode !== "off"}
              title="Show padding and margin on the canvas"
            >
              <Ruler />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            sideOffset={6}
            className="w-40 p-1 text-xs"
          >
            <DropdownMenuLabel className="px-1.5 py-1 text-[11px] leading-none text-muted-foreground">
              Spacing overlay
            </DropdownMenuLabel>
            <DropdownMenuSeparator className="my-0.5" />
            <DropdownMenuRadioGroup
              value={spacingOverlayMode}
              onValueChange={(value) => {
                if (isPreviewSpacingOverlayMode(value)) {
                  onSpacingOverlayModeChange(value);
                }
              }}
            >
              <DropdownMenuRadioItem
                value="off"
                className={editorCompactRadioItemClassName}
              >
                Off
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem
                value="selected"
                className={editorCompactRadioItemClassName}
              >
                Selected element
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem
                value="all"
                className={editorCompactRadioItemClassName}
              >
                All editable elements
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant={isCommentMode ? "toolbarActive" : "ghost"}
          size="icon"
          className="size-7 shrink-0"
          aria-label={
            isCommentMode ? "Disable comment mode" : "Enable comment mode"
          }
          aria-pressed={isCommentMode}
          title={
            isCommentMode
              ? "Exit comment mode"
              : "Click to place comments on the canvas"
          }
          onClick={() => onCommentModeChange(!isCommentMode)}
        >
          <MessageCircle />
        </Button>
        <EditorPreviewRuntimeMenu
          context={context}
          onRuntimeChanged={onPreviewRuntimeChanged}
        />
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 shadow-none"
          disabled={!onOpenPreviewTab}
          aria-label="Open preview in new tab"
          title={
            onOpenPreviewTab
              ? "Open preview in new tab"
              : "Open preview in a new tab is not available for this preview"
          }
          onClick={() => onOpenPreviewTab?.()}
        >
          <ExternalLink />
        </Button>
        <Separator orientation="vertical" className="mx-1 h-5" />
        <EditorToolbarGroup aria-label="Preview surface">
          <EditorToolbarMode active>Store</EditorToolbarMode>
          <EditorToolbarMode
            disabled
            title="Admin preview is not available yet"
          >
            Admin
          </EditorToolbarMode>
        </EditorToolbarGroup>
        <Separator orientation="vertical" className="mx-1 h-5" />
        <EditorPathNavigator
          context={context}
          search={search}
          onSearchChange={onSearchChange}
          onRouteIntent={onRouteIntent}
          onPrefetchRoute={onPrefetchRoute}
          onRefresh={onRefresh}
          themeRoutes={themeRoutes}
        />
      </EditorToolbar>
    </div>
  );
}
