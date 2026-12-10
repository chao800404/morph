import { missingSectionComponentPath } from "@/lib/storefront/editor/preview-compile-failure";
import {
  DEFAULT_ELEMENT_TARGET_KEY,
  resolveElementMeta,
  resolveElementTargetKey,
} from "@/lib/storefront/ast/element-target";
import {
  buildContentFieldOrder,
  orderContentBlocks,
  resolveContentFieldOrder,
  type ContentFieldOrderNode,
} from "@/lib/storefront/editor/content-field-order";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrubbableNumberInput } from "@/components/ui/scrubbable-number-input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { TailwindClassTokenInput } from "./tailwind-class-token-input";
import {
  getFieldPathValue,
  type ContentBindingState,
  setFieldPathValue,
  type ContentUnavailableReason,
  type EditorSelectionDescriptor,
} from "@/lib/storefront/editor/selection-taxonomy";
import {
  rebaseSelectedRowPath,
  type SelectedRowRefusal,
} from "@/lib/storefront/editor/selected-row-identity";
import { identifyUnstoredListRows } from "@/lib/storefront/editor/normalize-row-ids";
import { earlierBasis } from "@/lib/storefront/editor/content-write-snapshot";
import {
  LIST_BEHIND_MESSAGE,
  sameContent,
} from "@/lib/storefront/editor/pending-content-write";
import { resolveInspectorModules } from "@/lib/storefront/editor/inspector-modules";
import {
  findSourceLocation,
  getComponentFilePath,
  parseComponentSource,
  type ComponentElementMeta,
} from "@/lib/storefront/ast/theme-ast-transformer";
import {
  parseTailwindBackgroundColor,
  parseTailwindBorderColor,
  parseTailwindBorderRadii,
  parseTailwindBorderStyle,
  parseTailwindBorderWidth,
  parseTailwindFontFamily,
  parseTailwindFontSizeDetailed,
  parseTailwindFontWeight,
  parseTailwindLineHeight,
  parseTailwindPadding,
  parseTailwindTextAlign,
  parseTailwindTextColor,
} from "@/lib/storefront/ast/tailwind-style-parsers";
import {
  patchTailwindClasses as patchTailwindClassesBase,
  tokenizeTailwindClasses,
  type PatchTailwindOptions,
  type TailwindPropertyFamily,
  type TailwindToken,
} from "@/lib/storefront/ast/tailwind-token-engine";
import { isThemeEndpointRoute } from "@/lib/storefront/compiler/theme-route-registry";
import { themeRoutesFor } from "@/lib/storefront/theme-framework/theme-routes";
import {
  listOwnDiscardLabel,
  slotPropsSetInCode,
  SPECIALIZED_CONTENT_FIELD_KEYS,
} from "@/lib/storefront/editor/list-discard-control";
import {
  isThemeLinkFieldBound,
  resolveLinkFieldKeysForRenderedField,
  patchThemeLinkBinding,
  resolveThemeLinkBinding,
  type ThemeLinkBinding,
} from "@/lib/storefront/ast/theme-link-binding";
import {
  isExternalThemeLink,
  normalizeThemeLinkTarget,
  normalizeThemeLinkValue,
  type ThemeLinkValue,
} from "@/lib/storefront/theme-link";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import {
  declaredContentDefault,
  resolveSectionContentDeclaration,
} from "@/lib/storefront/editor/section-content-declaration";
import { parseThemeSourceLocation } from "@/lib/storefront/compiler/theme-source-location-plugin";
import {
  resolveObjectPositionTarget,
  type ObjectPositionTarget,
  type ObjectPositionUnavailableReason,
} from "@/lib/storefront/ast/object-position-binding";
import { analyzeTextPromotion } from "@/lib/storefront/editor/text-promotion";
import {
  describeSourceDefaultRefusal,
  type SourceDefaultRefusal,
} from "@/lib/storefront/editor/source-default-control";
import { sourceLocationKey } from "@/lib/storefront/ast/source-location-key";
import { EditorCodeTextNotice } from "./editor-code-text-notice";
import type {
  TextPromotionOutcome,
  TextPromotionRequest,
} from "@/lib/storefront/editor/text-promotion-request";
import {
  normalizeThemeImageValue,
  withThemeImageSource,
} from "@/lib/storefront/theme-media";
import { cn } from "@/lib/utils";
import {
  AlertTriangle,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Code2,
  Image as ImageIcon,
  Link,
  Paintbrush,
  Palette,
  Sliders,
  Type,
} from "lucide-react";
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { RxPadding } from "react-icons/rx";
import { InspectorColorField } from "./style-inspector/inspector-color-field";
import {
  isGradientPaint,
  paintPreviewStyles,
  parseTailwindBackgroundPaint,
  parseTailwindTextGradient,
  patchTailwindTextPaint,
  textPaintPreviewStyles,
  toBackgroundPaintUtility,
  toBorderColorUtility,
} from "./style-inspector/inspector-paint-utils";
import {
  InspectorModuleCard as InspectorGroup,
  InspectorModuleStaticSections,
} from "./style-inspector/inspector-module-card";
import { useInspectorContentProps } from "./style-inspector/use-inspector-content-props";
import {
  InspectorSelectContent,
  InspectorSelectControl,
  InspectorSelectItem,
  InspectorSelectTrigger,
} from "./style-inspector/inspector-select-control";
import { InspectorDisclosureField } from "./style-inspector/inspector-disclosure-field";
import { InspectorControlRow } from "./style-inspector/inspector-control-row";
import { InspectorSegmentedSwitch } from "./style-inspector/inspector-segmented-switch";
import { InspectorBreakpointIndicator } from "./style-inspector/inspector-breakpoint-indicator";
import { EditorMediaField } from "./editor-media-field";
import {
  canStoreLibraryAsset,
  imageFieldStorage,
  imageFieldValue,
} from "@/lib/storefront/editor/image-field-storage";
import {
  InspectorLengthControl,
  inspectorLengthUtility,
  resolveInspectorLength,
  type InspectorLengthValue,
  type NumericInspectorLengthUnit,
} from "./style-inspector/inspector-length-control";
import { patchBroadFamily } from "./style-inspector/inspector-family-edit";
import {
  hasInspectorDesignModule,
  renderInspectorDesignModule,
} from "./style-inspector/inspector-module-registry";
import {
  BorderRadiusInspectorModule,
  type BorderRadiusCorner,
  type BorderWidthSide,
} from "./style-inspector/border-radius-inspector-module";
import {
  AppearanceInspectorModule,
  EffectsInspectorModule,
  InteractionInspectorModule,
  LayoutInspectorModule,
  PositionInspectorModule,
  SizingInspectorModule,
} from "./style-inspector/box-style-modules";
import {
  arrayRowFields,
  MAX_ARRAY_CONTENT_FIELD_ROWS,
  type ThemeContentFieldDefinition,
} from "@/lib/storefront/theme-content-capabilities";
import { toast } from "sonner";
import { toStorableContentProps } from "@/lib/storefront/editor/content-write-value";
import {
  addArrayRowAtFieldPath,
  createMorphItemId,
  removeArrayRowAtFieldPath,
  swapArrayItemsAtFieldPaths,
} from "@/lib/storefront/editor/reorder-array-items";
import {
  canPatchThemeInstanceStyleClasses,
  isRepeatedFieldPath,
  readThemeElementBaseClasses,
  readThemeInstanceStyleClasses,
  type ThemeInstanceStyleTarget,
} from "@/lib/storefront/editor/theme-instance-style-source";
import type { EditorHistoryAttempt } from "@/lib/storefront/editor/editor-history";
import {
  GLOBAL_LAYOUT_LABEL,
  SECTION_TEMPLATE_HINT,
  SECTION_TEMPLATE_LABEL,
  SHARED_LAYOUT_HINT,
} from "./editor-layout-labels";

type EditorSection =
  StorefrontThemeEditorDTO["templates"][number]["document"]["sections"][number];

export type InspectorPropsChangeOptions = {
  skipPreviewSync?: boolean;
  /** A history replay retains its original source precondition. */
  historySourceGeneration?: number;
  /**
   * Set only by the shell's own history entries: the history run this
   * replay is. The write is then its own, awaited and never recorded.
   */
  historyAttempt?: EditorHistoryAttempt;
  /** Which control changed; the other props are only a display snapshot. */
  inputFieldPath?: string;
  /** The declared list changed by an explicit Add/Remove action. */
  listActionPath?: string;
  /** Selected row whose explicit action changes its list or creates an id. */
  selectionFieldPath?: string;
  /**
   * A field the selected element provably binds without being its selected
   * field (the image position beside its `image`): the write is held to the
   * baseline the selection captured, and, for a row, only while the row at
   * that index still has the id the selection named. Only this one field is
   * staged at that baseline; nothing else pending is confirmed by it.
   */
  provenFieldBaseline?: Readonly<{
    selectionFieldPath: string;
    itemId: string | null;
  }>;
  /**
   * The draft generation of the copy the author was looking at when they
   * began this input (`contentBasis` when the field was focused), when that
   * may be older than the one the editor holds by the time it is staged.
   */
  basisDraftGeneration?: number;
  /**
   * The input began on a copy the Inspector could not name (it was entered
   * while the editor held no copy of the document, or while such an update
   * was held back): the shell must not fill a basis in from the copy it
   * holds now, and the write is refused for want of one.
   */
  basisUnknown?: boolean;
};

/**
 * A value an inline canvas edit wrote to a section's stored props.
 *
 * It is what the author typed and what the Document is being given, not text
 * read off the canvas. `id` increases with each commit, so the same value
 * written twice is still two commits.
 */
export type InspectorInlineTextCommit = Readonly<{
  id: number;
  sectionId: string;
  fieldPath: string;
  value: string;
}>;

export type InspectorListWriteStatus = Readonly<{
  notSaved: boolean;
  conflict: boolean;
  unknown: boolean;
  kind?: "blocked-before-send" | "server-refused" | "outcome-unknown";
  savedChange: boolean;
  busy: boolean;
}>;

export type InspectorListReset = Readonly<{
  sectionId: string;
  fieldPath: string;
  value: unknown;
  epoch: number;
  /**
   * Whether the reset's document owns the section this panel shows under
   * that id. Section ids are unique only within a document: a reset for
   * another page's section of the same id is spent here, never applied
   * (Task 41 R2-1). Unset counts as owned.
   */
  ownedHere?: boolean;
}>;

/**
 * An Undo or Redo of this section's content was answered: the accepted copy
 * now holds what it wrote to the top-level keys `keys`. The panel's own copy
 * of a key among them (a list, or a scalar such as a heading's text) was made
 * before it, so it shows the accepted value instead, unless an input of the
 * author's to that key is still unanswered (`valueBehindAccepted` decides
 * both). Every other key is left as it is.
 */
export type InspectorHistoryAnswered = Readonly<{
  sectionId: string;
  keys: readonly string[];
  epoch: number;
  /** As `InspectorListReset.ownedHere`. */
  ownedHere?: boolean;
}>;

type EditorStyleInspectorProps = {
  /** Storefront/theme/template identity; section ids are only locally unique. */
  resourceKey?: string;
  /**
   * The template this section belongs to, which the rows of a list nothing
   * stores yet are identified under before their first edit — the ids the
   * server would give the same rows (`normalizeRowIds`), shown as their row
   * keys from the first render. Without it those rows keep no id, are keyed
   * by position, and an edit to one of them is refused when it is sent.
   */
  rowIdTemplateId?: string;
  /**
   * Modules the layout supplies rather than the previewed route.
   *
   * A header edited from here is the header on every page, and the panel looks
   * identical either way; naming the reach is the only thing that separates
   * them.
   */
  sharedLayoutPaths?: ReadonlySet<string>;
  /** Section library source, including what its entries re-export. */
  sectionTemplatePaths?: ReadonlySet<string>;
  section: EditorSection;
  /**
   * Where an edit to this section's content is written.
   *
   * `document` is a stored section: any value the component declares can be
   * saved. `source` is a component the editor found on the canvas with no
   * section behind it, so the only place to put a value is the component's own
   * default props — which hold string literals and nothing else. Offering a
   * list or a link there renders controls whose every keystroke is discarded.
   */
  contentStore?: "document" | "source";
  /**
   * With `contentStore` `source`: why rewriting a field's default would not
   * change what the canvas shows, or null when it would. A field refused here
   * is shown as controlled by code, with no control to edit it.
   */
  sourceDefaultRefusal?: (fieldKey: string) => SourceDefaultRefusal | null;
  themeFiles?: StorefrontThemeFileDTO[];
  /**
   * The Theme's recorded framework (NULL reads as TanStack Start): which
   * pages a link may point at. See `resolveInternalLinkPages`.
   */
  framework?: string | null;
  /** The route being edited, to find the page that renders the section. */
  routeSourcePath?: string | null;
  /** Makes fixed text a field; absent, the Content tab only describes it. */
  onPromoteText?: (
    request: TextPromotionRequest,
  ) => Promise<TextPromotionOutcome>;
  onCreatePageCopy?: (
    sectionId: string,
  ) => Promise<{ success: boolean; message?: string }>;
  /** Removes this page's value for fields, so the code default renders. */
  onResetContentFields?: (
    sectionId: string,
    fieldKeys: string[],
    /** The copy the panel showed when it was pressed, taken at the press. */
    options?: Readonly<{
      basisDraftGeneration?: number;
      basisUnknown?: boolean;
    }>,
  ) => Promise<{ success: boolean; message?: string }>;
  selection?: EditorSelectionDescriptor | null;
  /**
   * The preview's editable nodes, in document order. Used only to order the
   * Content fields when the component declares none of its own — see
   * `resolveContentFieldOrder`.
   */
  editableNodes?: readonly ContentFieldOrderNode[];
  activeComputedStyleRevision?: number;
  activeViewport?: "desktop" | "tablet" | "mobile";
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
  /** Rewrites the source between the router's `<Link>` and a plain `<a>`. */
  onSwitchThemeLinkElement?: (
    filePath: string,
    fieldKey: string,
    target: "router" | "anchor",
  ) => Promise<boolean> | boolean;
  onPropsChange: (
    next: Record<string, unknown>,
    options?: InspectorPropsChangeOptions,
  ) => void;
  listWriteStatuses?: Readonly<Record<string, InspectorListWriteStatus>>;
  listReset?: InspectorListReset | null;
  onListResetApplied?: (epoch: number) => void;
  /** See `InspectorHistoryAnswered`. */
  historyAnswered?: InspectorHistoryAnswered | null;
  onDiscardListConflict?: (sectionId: string, fieldPath: string) => void;
  /**
   * The draft generation of the document this section's content is being
   * shown from, as the editor holds it now. Read when a content input is
   * focused, so what the author types there counts as made on that copy.
   */
  contentBasis?: () => number | undefined;
  /**
   * What the editor still holds unsaved for this section of the document
   * shown, read when the panel starts showing it; see
   * `useInspectorContentProps`. Display only.
   */
  heldContentProps?: () => Record<string, unknown> | undefined;
  /** Called when a focused content input blurs. */
  onContentBlur?: () => void;
  /**
   * This section's stored props in the newest copy the editor has accepted
   * of its document, read when the author changes a content field. A write
   * answered but not yet rendered is in it, so an input made after that
   * answer is rebased against it, not against the older copy last shown.
   */
  acceptedContentProps?: () => Record<string, unknown> | undefined;
  /**
   * Asked before an Add or Remove on top-level list `listRoot`, with the
   * list the panel shows: the accepted value of that list when the one shown
   * is behind it (`shownListIsBehind`), else null. A list action on a list
   * that is behind is refused: nothing is sent, and the panel shows the
   * accepted list for the author to act on again.
   */
  listBehindAccepted?: (
    listRoot: string,
    shown: unknown,
  ) => { accepted: unknown } | null;
  /**
   * Asked after an answered Undo or Redo (`historyAnswered`), for each
   * top-level key `contentKey` it wrote, with the value the panel shows:
   * the accepted value when the one shown is behind it
   * (`shownValueIsBehind`), else null. Display only; nothing is sent.
   */
  valueBehindAccepted?: (
    contentKey: string,
    shown: unknown,
  ) => { accepted: unknown } | null;
  /**
   * The last value an inline canvas edit wrote. Applied to this section's
   * fields before the save and refetch bring it back as stored props.
   */
  inlineTextCommit?: InspectorInlineTextCommit | null;
  onJumpToCode?: (filePath: string, line?: number, column?: number) => void;
  /**
   * Which source of truth this render edits.
   *
   * Content fields write to the Page/Template Document; every other module
   * writes Tailwind classes into the Theme Source through the AST transformer.
   * Rule §2 keeps those apart, and one scrolling panel made them look like the
   * same kind of edit. The render is split rather than the component, so the
   * selection state both views depend on stays in one place.
   */
  view?: "styles" | "content";
  disabled?: boolean;
  /**
   * The section's Document takes no writes from here: it is hidden (content
   * binding contract §6). Controls that would write it are shown disabled
   * through the same `disabled` they already take; source patches are not
   * affected.
   */
  documentWritesRefused?: boolean;
  /**
   * Whether the selection was taken at the source generation the workspace
   * holds now, with nothing unsaved over it: the condition for reading the
   * selected element's binding out of the current file. Without it a control
   * that derives its write target from the source stays unavailable.
   */
  selectionSourceCurrent?: boolean;
  /**
   * D2 (Astro editing parity): set when the section is an Astro section the
   * shell confirmed with Core. The same controls, narrowed by what Core
   * proved for the call site:
   *
   * - only the declared fields named in `fields` are drawn (the section's
   *   proven lists and images; its text fields have labelled inputs of their
   *   own, and the rest are controlled by code);
   * - `positionFields[list]` is the row field an image in that list's rows
   *   provably reads its `objectPosition` from: it gets the Object position
   *   control instead of a text input;
   * - a list action (add, remove, move) leaves only while
   *   `listActionAllowed()`: the page's acknowledged basis proves a write for
   *   the section now. A row field's input is held and released by the shell
   *   as any Astro input is.
   *
   * The component's `.astro` source is never read as TSX here: no element
   * metadata, no source defaults, no style patching.
   */
  astroParity?: Readonly<{
    fields: ReadonlySet<string>;
    positionFields: Readonly<Record<string, string>>;
    listActionAllowed: () => boolean;
  }> | null;
};

/**
 * Shown where a Theme types its image as a plain string. Such a field keeps
 * only a URL, so it cannot say which library asset was chosen, and a library
 * URL saved there renders for the author and for no visitor.
 */
/**
 * Why a selection offers no content, in the author's terms.
 *
 * None of these is a rule the Theme broke: the code previews and builds as
 * written. They say which edit the editor cannot yet place, and where it can
 * be made instead.
 */
const CONTENT_BLOCKED_MESSAGES: Record<
  ContentUnavailableReason | SelectedRowRefusal,
  string
> = {
  "row-lost":
    "This entry was moved or removed after it was selected, so an edit here would have no entry to go to. Select it again on the canvas.",
  "row-id-missing":
    "This entry has no id yet, so the editor cannot confirm which entry a canvas edit belongs to. Edit the list below instead; once the list has been saved, its entries can be edited one by one from the canvas.",
  "row-id-duplicate":
    "Another entry in this list has the same id, so the editor cannot tell which one an edit belongs to. Nothing is written until the ids are distinct.",
  "value-not-from-row":
    "This text comes from a value the list sets in code, not from this entry's own field, so editing it here could not change what the page shows. Edit it in Code; the entry's own fields are offered when the entry is selected.",
  "row-not-passed":
    "This list's entries are rendered by a component the editor cannot yet link to each entry (for example one that takes its props as a whole object, or is wrapped in memo()). The page previews and builds as written; edit this text in Code for now.",
  "nested-list":
    "This is a list inside one of the list's entries, which the editor cannot edit visually yet. The page previews and builds as written; edit it in Code for now.",
  "marker-conflicts-source":
    "This element's data-storefront-field names one field, but it shows another, so the editor will not guess which one an edit belongs to. The page previews and builds as written; edit this text in Code, or remove the attribute so the editor follows what the element shows.",
  "marker-unproven":
    "This element's data-storefront-field names a field, but the editor cannot trace what the element shows back to it (for example, the value passes through a local first). The page previews and builds as written; edit this text in Code for now.",
};

const CONTENT_BINDING_STATE_MESSAGES: Record<
  Exclude<ContentBindingState, "cms-field">,
  string
> = {
  "code-default":
    "This is the component's code default. Design edits it in the component source, not as page content.",
  "not-cms":
    "This value is set in Theme code, not stored as CMS content. Design will not save it as page content.",
  untraced:
    "This value's source has not been traced. Design cannot safely associate it with a CMS field, so content editing is disabled.",
  derived:
    "This value can resolve to CMS data or Theme code depending on a spread or code transformation. Design cannot safely map the rendered value to one editable field, so direct visual editing is disabled.",
};

const STRING_IMAGE_FIELD_HINT =
  "This field stores the image as a URL, so it cannot use the Asset library. " +
  "To choose from Assets, declare it in the component's contentFields as " +
  'image: { type: "image" }, saved as { src, alt }.';

const THEME_PALETTE_COLORS = [
  {
    label: "Stone 50",
    value: "#fafaf9",
    preview: "bg-[#fafaf9] border-stone-200",
  },
  {
    label: "Stone 100",
    value: "#f5f5f4",
    preview: "bg-[#f5f5f4] border-stone-300",
  },
  {
    label: "Cream",
    value: "#d8d0c3",
    preview: "bg-[#d8d0c3] border-stone-400",
  },
  {
    label: "Warm Tan",
    value: "#b7ad9d",
    preview: "bg-[#b7ad9d] border-stone-500",
  },
  {
    label: "Stone 800",
    value: "#292524",
    preview: "bg-[#292524] border-stone-700",
  },
  {
    label: "Stone 900",
    value: "#1c1917",
    preview: "bg-[#1c1917] border-stone-800",
  },
  { label: "White", value: "#ffffff", preview: "bg-white border-stone-200" },
  { label: "Black", value: "#000000", preview: "bg-black border-stone-800" },
];

const SPACING_LENGTH_STEPS = {
  px: 4,
  "%": 1,
  rem: 0.25,
  em: 0.25,
  vw: 1,
  vh: 1,
} satisfies Record<NumericInspectorLengthUnit, number>;


const DIRECT_CONTENT_FIELD_KEYS = [
  "eyebrow",
  "label",
  "heading",
  "description",
  "body",
  "actionLabel",
  "actionHref",
  "imageSrc",
  "imageAlt",
  "image",
] as const;

/** Said when an Astro list action is pressed before the page proves a write. */
const ASTRO_LIST_ACTION_HELD_MESSAGE =
  "The preview is still syncing this page. Try again once it has reloaded.";

const IMAGE_POSITION_OPTIONS = [
  "center",
  "top",
  "bottom",
  "left",
  "right",
] as const;
/** The options' computed `object-position`, as the browser reports it. */
const COMPUTED_IMAGE_POSITIONS: Readonly<Record<string, string>> = {
  "50% 50%": "center",
  "50% 0%": "top",
  "50% 100%": "bottom",
  "0% 50%": "left",
  "100% 50%": "right",
};

/**
 * What the canvas shows when nothing is stored and the source names no
 * fallback: one of the options when it is one, else the value as computed.
 */
function displayedImagePosition(computed: string | undefined): string {
  if (!computed) return "center";
  return COMPUTED_IMAGE_POSITIONS[computed.trim()] ?? computed.trim();
}

type InspectorObjectPositionTarget =
  | Extract<ObjectPositionTarget, { kind: "document" }>
  | Readonly<{
      kind: "unavailable";
      reason: ObjectPositionUnavailableReason | "hidden" | "source-stale";
    }>;

/** Why Position is unavailable, worded as what Morph cannot do, not an error. */
const OBJECT_POSITION_UNAVAILABLE_MESSAGES: Readonly<
  Record<
    Extract<InspectorObjectPositionTarget, { kind: "unavailable" }>["reason"],
    string
  >
> = {
  hidden: "This section is hidden. Show it to change the image position.",
  "source-stale":
    "The source changed since this image was selected. Select it again to change its position.",
  "row-unconfirmed": "Select the image again to change its position.",
  "no-inline-position":
    "Position isn't editable here for this image yet. You can change it in Code.",
  "field-not-declared":
    "This image's position is set in code, not by an editable field. You can change it in Code.",
  "position-not-a-field-read":
    "Morph can't confirm which field sets this image's position. You can change it in Code.",
  "binding-unproven":
    "Morph can't confirm which field sets this image's position. You can change it in Code.",
  "source-unreadable":
    "Morph can't read where this image's position comes from. You can change it in Code.",
};

const BORDER_RADIUS_CORNER_CONFIG = {
  topLeft: {
    cssProperty: "border-top-left-radius",
    property: "border-radius-top-left",
    utility: "rounded-tl",
    optimisticKey: "borderRadiusTopLeft",
  },
  topRight: {
    cssProperty: "border-top-right-radius",
    property: "border-radius-top-right",
    utility: "rounded-tr",
    optimisticKey: "borderRadiusTopRight",
  },
  bottomRight: {
    cssProperty: "border-bottom-right-radius",
    property: "border-radius-bottom-right",
    utility: "rounded-br",
    optimisticKey: "borderRadiusBottomRight",
  },
  bottomLeft: {
    cssProperty: "border-bottom-left-radius",
    property: "border-radius-bottom-left",
    utility: "rounded-bl",
    optimisticKey: "borderRadiusBottomLeft",
  },
} as const satisfies Record<
  Exclude<BorderRadiusCorner, "all">,
  {
    cssProperty: string;
    property: PatchTailwindOptions["property"];
    utility: string;
    optimisticKey: string;
  }
>;

function parsePx(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function computedFontFamilyKind(
  value?: string | null,
): "serif" | "sans" | "mono" | null {
  if (!value) return null;
  const normalized = value.toLowerCase();
  if (
    normalized.includes("monospace") ||
    normalized.includes("menlo") ||
    normalized.includes("monaco") ||
    normalized.includes("consolas")
  ) {
    return "mono";
  }
  if (
    normalized.includes("serif") ||
    normalized.includes("georgia") ||
    normalized.includes("times")
  ) {
    return "serif";
  }
  return "sans";
}

function computedFontWeightKind(
  value?: string | null,
): "normal" | "medium" | "bold" | null {
  if (!value) return null;
  const numeric = Number.parseInt(value, 10);
  if (Number.isFinite(numeric)) {
    if (numeric >= 650) return "bold";
    if (numeric >= 500) return "medium";
    return "normal";
  }
  if (value === "bold") return "bold";
  return value === "normal" ? "normal" : null;
}

function computedLineHeightRatio(
  lineHeight?: string | null,
  fontSize?: string | null,
): number | null {
  const line = parsePx(lineHeight);
  const font = parsePx(fontSize);
  if (line === null || font === null || font <= 0) return null;
  return Math.round((line / font) * 100) / 100;
}

function repeatedItemRootPath(
  fieldPath: string | null | undefined,
): string | null {
  if (!fieldPath) return null;
  const segments = fieldPath.split(".");
  const itemIndex = segments.findIndex((segment) => /^\d+$/.test(segment));
  return itemIndex >= 0 ? segments.slice(0, itemIndex + 1).join(".") : null;
}

function repeatedItemStructuralVariants(
  itemPath: string | null,
  props: Record<string, unknown>,
): string[] {
  if (!itemPath) return [];
  const segments = itemPath.split(".");
  const indexSegment = segments.at(-1);
  if (!indexSegment || !/^\d+$/.test(indexSegment)) return [];
  const index = Number(indexSegment);
  const collection = getFieldPathValue(props, segments.slice(0, -1).join("."));
  if (!Array.isArray(collection) || index >= collection.length) return [];

  const variants = [index % 2 === 0 ? "odd" : "even"];
  if (index === 0) variants.push("first");
  if (index === collection.length - 1) variants.push("last");
  return variants;
}

function computedColorToInspectorPaint(value?: string | null): string | null {
  if (!value) return null;
  const raw = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase();
  const match = raw.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i,
  );
  if (match) {
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (!Number.isFinite(alpha) || alpha < 0.999) return null;
    return `#${[match[1], match[2], match[3]]
      .map((part) => Number(part).toString(16).padStart(2, "0"))
      .join("")}`;
  }
  if (
    /^(?:hsl|hsla|oklch|oklab|lab|lch|color)\(.+\)$/i.test(raw) &&
    !/\/\s*0(?:\.0+)?\s*\)$/i.test(raw)
  ) {
    return raw.replace(/\s+/g, " ");
  }
  return null;
}

function variantsEqual(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Resolve the utility that owns a property at the active responsive tier. */
export function resolveInspectorTailwindToken(
  className: string | undefined,
  properties: readonly TailwindPropertyFamily[],
  targetVariants: readonly string[],
): TailwindToken | null {
  const tokens = tokenizeTailwindClasses(className);
  for (const variants of [targetVariants, []] as const) {
    if (
      variants.length === 0 &&
      targetVariants.length === 0 &&
      variants !== targetVariants
    ) {
      continue;
    }
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
      const candidate = tokens[index];
      if (
        properties.includes(candidate.propertyFamily) &&
        variantsEqual(candidate.variants, variants)
      ) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Clearing a paint at a responsive tier must mask a value inherited from a
 * lower tier. Removing an absent `lg:*`/`md:*` token would leave the inherited
 * base paint visible and make the clear action appear to do nothing.
 */
export function resolveResponsivePaintClearUtility(
  className: string | undefined,
  properties: readonly TailwindPropertyFamily[],
  targetVariants: readonly string[],
  resetUtility: string,
): string {
  if (targetVariants.length === 0) return "";
  return resolveInspectorTailwindToken(className, properties, [])
    ? resetUtility
    : "";
}

/**
 * Resolve the class string shown by the inspector without losing the
 * distinction between a selected source node with no classes and a node that
 * was not resolved. A resolved node is authoritative, including an empty
 * className; only unresolved nodes may fall back to section/document props.
 */
export type InternalLinkPage = { path: string; label: string };

/**
 * Pages of this store, offered as destinations for an action link.
 *
 * Read from the same source route registry the Pages panel uses, the way the
 * Theme's recorded framework reads it (`themeRoutesFor`; absent is TanStack
 * Start), so the list cannot drift from the routes the Theme actually builds
 * and an Astro Theme is offered its Astro pages, never Start routes. Dynamic
 * and splat routes are left out: `/products/$id` and `/blog/[slug]` need
 * params this panel has no way to supply, so linking to the literal path would
 * only produce a dead link. An Astro endpoint is not a page to link to either.
 */
export function resolveInternalLinkPages(
  themeFiles: readonly { path: string; content: string }[] | undefined,
  framework?: string | null,
): InternalLinkPage[] {
  if (!themeFiles?.length) return [];
  const read = themeRoutesFor(
    framework,
    themeFiles.map((file) => ({ path: file.path, content: file.content })),
  );
  if (!read.ok) return [];
  const { routes } = read.registry;
  const seen = new Set<string>();
  return routes
    .filter(
      (route) =>
        route.kind === "route" &&
        !isThemeEndpointRoute(route) &&
        !route.dynamic &&
        !route.isSplat &&
        !route.isPathless &&
        typeof route.path === "string" &&
        route.path.startsWith("/"),
    )
    .filter((route) => {
      if (seen.has(route.path)) return false;
      seen.add(route.path);
      return true;
    })
    .map((route) => ({
      path: route.path,
      label: route.path === "/" ? "Home" : route.path,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Resolve the destination binding used by the legacy, flattened action props.
 *
 * Older components expose `actionHref` directly, while newer components often
 * keep the destination under an `action` object. Try the direct field first so
 * both source shapes share the same binding diagnostics.
 */
function resolveLegacyActionLinkBinding(
  sourceCode: string | null | undefined,
): ThemeLinkBinding {
  const direct = resolveThemeLinkBinding(sourceCode, "actionHref");
  if (direct !== "unknown") return direct;
  return resolveThemeLinkBinding(sourceCode, "action");
}

function canRepairLegacyActionLinkBinding(
  sourceCode: string | null | undefined,
): boolean {
  if (typeof sourceCode !== "string") return false;
  return patchThemeLinkBinding(sourceCode, "actionHref").editable;
}

export function resolveStyleInspectorClassName(
  targetMeta: ComponentElementMeta | undefined,
  sectionClassName: string,
  activeClassName?: string | null,
  propsClassName?: unknown,
  propsCustomClass?: unknown,
): string {
  if (targetMeta) return targetMeta.className;
  if (activeClassName !== null && activeClassName !== undefined) {
    return activeClassName;
  }
  if (sectionClassName) return sectionClassName;
  if (typeof propsClassName === "string") return propsClassName;
  if (typeof propsCustomClass === "string") return propsCustomClass;
  return "";
}

export const EditorStyleInspector = memo(function EditorStyleInspector({
  resourceKey = "",
  section,
  contentStore = "document",
  sourceDefaultRefusal,
  themeFiles,
  framework = null,
  routeSourcePath = null,
  onPromoteText,
  onCreatePageCopy,
  onResetContentFields,
  selection,
  editableNodes,
  activeComputedStyleRevision = 0,
  activeViewport = "mobile",
  onUpdateThemeFileStyle,
  onPreviewSelectionStyle,
  onPreviewSelectionField,
  onRepairThemeLinkBinding,
  onSwitchThemeLinkElement,
  onPropsChange: emitPropsChange,
  listWriteStatuses,
  listReset,
  onListResetApplied,
  historyAnswered,
  onDiscardListConflict,
  contentBasis,
  heldContentProps,
  onContentBlur,
  acceptedContentProps,
  listBehindAccepted,
  valueBehindAccepted,
  inlineTextCommit = null,
  onJumpToCode,
  sharedLayoutPaths,
  sectionTemplatePaths,
  rowIdTemplateId,
  view = "styles",
  disabled: disabledProp = false,
  documentWritesRefused = false,
  selectionSourceCurrent = false,
  astroParity = null,
}: EditorStyleInspectorProps) {
  const isAstroParity = astroParity !== null;
  const astroParityRef = useRef(astroParity);
  astroParityRef.current = astroParity;
  const activeNodeId = selection?.nodeId;
  const activeElementKey = selection?.elementKey;
  const activeClassName = selection?.className;
  const activeSelectionIsSection = selection?.isSection;
  const activeComputedStyle = selection?.computed;
  const activeSectionComputedStyle = selection?.sectionComputed;

  const [paddingExpanded, setPaddingExpanded] = useState(false);
  const [marginExpanded, setMarginExpanded] = useState(false);
  const [sectionsExpanded, setSectionsExpanded] = useState({
    design: true,
    content: true,
    flow: true,
    sizing: true,
    position: true,
    appearance: true,
    media: true,
    layout: true,
    typography: true,
    fills: true,
    borders: true,
    effects: true,
    interaction: true,
    tailwind: false,
  });

  const toggleSection = (key: keyof typeof sectionsExpanded) => {
    setSectionsExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const {
    contentResourceKey,
    setLocalProps,
    localPropsRef,
    props,
    externalEpochs,
    noteLocalInput,
    adoptAcceptedValue,
  } = useInspectorContentProps({
    resourceKey,
    sectionId: section.id,
    sectionProps: section.props,
    heldProps: heldContentProps,
    acceptedProps: acceptedContentProps,
  });
  const acceptedContentPropsRef = useRef(acceptedContentProps);
  acceptedContentPropsRef.current = acceptedContentProps;
  const listBehindAcceptedRef = useRef(listBehindAccepted);
  listBehindAcceptedRef.current = listBehindAccepted;
  const valueBehindAcceptedRef = useRef(valueBehindAccepted);
  valueBehindAcceptedRef.current = valueBehindAccepted;
  /**
   * The author changed the field at `fieldPath`, made on the newest accepted
   * copy, which may hold a write answered but not yet shown here: the next
   * server copy is rebased against it for that field's top-level key. Every
   * path that sets a field to a value calls this first, or a value put back to
   * what it was before that write would be replaced by the write's value when
   * its copy renders.
   *
   * Local-props writes that do not call it, and why: the instance-style
   * `itemId` mint (a fresh id can never equal the older baseline), the field
   * reset removal and the list-reset effect (they remove a key rather than set
   * a value, and `rebaseContentProps` never keeps a removed key, so a
   * baseline move cannot help them).
   */
  const noteInputOn = useCallback(
    (fieldPath: string) =>
      noteLocalInput(
        fieldPath.split(".")[0]!,
        acceptedContentPropsRef.current?.(),
      ),
    [noteLocalInput],
  );
  // A list reset is for the panel showing that list when the discard made it:
  // that panel's own copy still holds the discarded rows. A panel mounted
  // after it, or showing another section then, reads the latest props itself
  // when it shows the section, so the reset is spent there without being
  // applied. Applying it later would put the list as it was at the discard
  // back over input made since (Task 41 31-A). Each reset is acknowledged
  // once, whichever way it was spent.
  const appliedListResetEpochRef = useRef<number | null>(null);
  const listResetAtMountRef = useRef<number | null>(listReset?.epoch ?? null);
  useEffect(() => {
    if (!listReset || appliedListResetEpochRef.current === listReset.epoch)
      return;
    appliedListResetEpochRef.current = listReset.epoch;
    if (
      listReset.sectionId === section.id &&
      listReset.ownedHere !== false &&
      listReset.epoch !== listResetAtMountRef.current
    ) {
      const next = setFieldPathValue(
        localPropsRef.current,
        listReset.fieldPath,
        listReset.value,
      );
      localPropsRef.current = next;
      setLocalProps(next);
    }
    onListResetApplied?.(listReset.epoch);
  }, [listReset, localPropsRef, onListResetApplied, section.id, setLocalProps]);

  // An answered Undo / Redo is for the panel showing the section when it was
  // answered, as a list reset is: a panel mounted after it, or showing
  // another section then, reads the section itself when it shows it. Only a
  // key it wrote is replaced (a list, or a scalar such as a heading's text),
  // and only when the panel's value is behind the accepted copy with no
  // unanswered input of the author's to it: the editor's document context
  // may never move (its refetch can return the copy it already held), so the
  // panel is not otherwise told.
  //
  // Never while the author is in a content input (`contentFocusRef`): the
  // keys are held, the input keeps the value it shows and its focus, and
  // they are asked about again once no content input has focus
  // (`adoptHeldHistoryKeys`), when an input made meanwhile is unanswered and
  // keeps its key from counting as behind.
  const appliedHistoryAnsweredEpochRef = useRef<number | null>(
    historyAnswered?.epoch ?? null,
  );
  /** Keys an answered step wrote while the author was in a content input. */
  const heldHistoryKeysRef = useRef<Set<string>>(new Set());
  const adoptBehindKeys = useCallback(
    (keys: Iterable<string>) => {
      for (const key of keys) {
        const shown = localPropsRef.current[key];
        const behind = valueBehindAcceptedRef.current?.(key, shown);
        if (!behind) continue;
        adoptAcceptedValue(key, behind.accepted);
      }
    },
    [adoptAcceptedValue, localPropsRef],
  );
  // Held keys belong to the section shown when they were held.
  useEffect(() => {
    heldHistoryKeysRef.current = new Set();
  }, [contentResourceKey]);
  useEffect(() => {
    if (
      !historyAnswered ||
      appliedHistoryAnsweredEpochRef.current === historyAnswered.epoch
    )
      return;
    appliedHistoryAnsweredEpochRef.current = historyAnswered.epoch;
    if (
      historyAnswered.sectionId !== section.id ||
      historyAnswered.ownedHere === false
    )
      return;
    if (contentFocusRef.current) {
      for (const key of historyAnswered.keys) {
        heldHistoryKeysRef.current.add(key);
      }
      return;
    }
    adoptBehindKeys(historyAnswered.keys);
  }, [adoptBehindKeys, historyAnswered, section.id]);

  /**
   * The content input the author is in, with what it showed and the copy it
   * was showing when they entered it.
   *
   * Inputs hold their own value, so while the author is in one nothing
   * replaces it — not their text, not an IME composition. A newer stored value
   * for a field is shown once no content input has focus. Until then the
   * author may still be typing on the older copy, so what they type counts as
   * made on it: the earliest copy shown since an update was held back.
   */
  const contentFocusRef = useRef<{
    element: HTMLElement;
    value: string;
    basis: number | undefined;
    /**
     * Entered while the shell named no copy (`contentBasis` gave none), or
     * while an update entered that way was still held back: what is typed
     * here was made on no copy anyone can name.
     */
    basisUnknown: boolean;
    /**
     * A built-in text input staged an edit in this focus
     * (`stageTextFieldValue`). From then on a return to `value` is staged
     * too: A -> B -> A ends at A, never at B.
     */
    stagedThisFocus: boolean;
  } | null>(null);
  /** The copy shown when the first update still held back was read. */
  const heldBackBasisRef = useRef<number | undefined>(undefined);
  /** That first held-back update was read in an input entered on no copy. */
  const heldBackUnknownRef = useRef(false);
  const [shownEpochs, setShownEpochs] = useState<
    Readonly<Record<string, number>>
  >({});
  const shownEpochsRef = useRef(shownEpochs);
  shownEpochsRef.current = shownEpochs;
  const externalEpochsRef = useRef(externalEpochs);
  externalEpochsRef.current = externalEpochs;
  const syncShownEpochs = useCallback(() => {
    const pending = Object.entries(externalEpochsRef.current).filter(
      ([key, epoch]) => shownEpochsRef.current[key] !== epoch,
    );
    if (pending.length === 0) {
      heldBackBasisRef.current = undefined;
      heldBackUnknownRef.current = false;
      return;
    }
    if (contentFocusRef.current) {
      heldBackBasisRef.current ??= contentFocusRef.current.basis;
      if (contentFocusRef.current.basisUnknown) {
        heldBackUnknownRef.current = true;
      }
      return;
    }
    heldBackBasisRef.current = undefined;
    heldBackUnknownRef.current = false;
    setShownEpochs((current) => {
      const next = { ...current };
      for (const [key, epoch] of pending) next[key] = epoch;
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    syncShownEpochs();
  }, [externalEpochs, syncShownEpochs]);
  const isContentInput = (target: EventTarget | null): target is HTMLElement =>
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const handleContentFocus = (event: React.FocusEvent<HTMLElement>) => {
    if (!isContentInput(event.target)) return;
    const now = contentBasis?.();
    contentFocusRef.current = {
      element: event.target,
      value: (event.target as HTMLInputElement | HTMLTextAreaElement).value,
      basis: earlierBasis(now, heldBackBasisRef.current),
      // Only a shell that names copies can name none.
      basisUnknown:
        heldBackUnknownRef.current ||
        (contentBasis !== undefined && now === undefined),
      stagedThisFocus: false,
    };
  };
  /**
   * The copy a press is made on, taken at the press (pointer down comes
   * before the input it leaves blurs and forgets its copy): the focused
   * input's, else the latest accepted snapshot generation now.
   */
  const pressBasisRef = useRef<{
    basisDraftGeneration?: number;
    basisUnknown?: boolean;
  } | null>(null);
  const pressBasisNow = () => {
    const focus = contentFocusRef.current;
    if (focus) {
      return focus.basisUnknown
        ? { basisUnknown: true }
        : { basisDraftGeneration: focus.basis };
    }
    if (heldBackUnknownRef.current) return { basisUnknown: true };
    const basis = earlierBasis(contentBasis?.(), heldBackBasisRef.current);
    return basis === undefined && contentBasis !== undefined
      ? { basisUnknown: true }
      : { basisDraftGeneration: basis };
  };
  const capturePressBasis = () => {
    pressBasisRef.current = pressBasisNow();
  };
  const handleContentBlur = (event: React.FocusEvent<HTMLElement>) => {
    if (contentFocusRef.current?.element !== event.target) return;
    contentFocusRef.current = null;
    onContentBlur?.();
    // After focus settles: moving into another input keeps updates held.
    setTimeout(() => {
      adoptHeldHistoryKeys();
      syncShownEpochs();
    }, 0);
  };
  /**
   * The keys an answered Undo / Redo wrote while the author was in a content
   * input, asked about again once none has focus: the input's own blur has
   * staged what was typed there, so a key the author changed is not behind.
   */
  const adoptHeldHistoryKeys = () => {
    if (contentFocusRef.current || heldHistoryKeysRef.current.size === 0)
      return;
    const keys = [...heldHistoryKeysRef.current];
    heldHistoryKeysRef.current = new Set();
    adoptBehindKeys(keys);
  };
  /** Every content change, with the copy the focused input was made on. */
  /**
   * Fields of this section the page's code sets at the call site, after the
   * section's content spread (`readSlotPropsSetInCode`):
   * `<Hero {...content("hero")} title={other.title} />` shows `other.title`,
   * whatever `hero.title` holds. A stored edit to such a field would change
   * nothing on the page, so the panel offers no control for it and says the
   * code sets it, and no write to it leaves here. `"any"` when a later spread
   * may set any of them.
   */
  // Read by the rule the shell also uses (`slotPropsSetInCode`), so both say
  // the same about which lists have a discard of their own.
  const propsSetInCode = useMemo(
    () =>
      // An Astro call site is judged by Core (the B1 claims the shell
      // narrowed `astroParity.fields` by), never read as a TSX route here.
      contentStore !== "document" || !themeFiles || isAstroParity
        ? null
        : slotPropsSetInCode(themeFiles, routeSourcePath, section.id),
    [contentStore, isAstroParity, routeSourcePath, section.id, themeFiles],
  );
  const isSetInCode = useCallback(
    (fieldKey: string) =>
      propsSetInCode === "any" || (propsSetInCode?.has(fieldKey) ?? false),
    [propsSetInCode],
  );
  const onPropsChange = useCallback(
    (next: Record<string, unknown>, options?: InspectorPropsChangeOptions) => {
      // Every write names the field it is for; one the code sets is not sent.
      const root = options?.inputFieldPath?.split(".")[0];
      if (propsSetInCode === "any" || (root && isSetInCode(root))) return;
      // Typed in an input entered on no copy: said so, never given the
      // copy the shell holds now.
      if (contentFocusRef.current?.basisUnknown) {
        emitPropsChange(next, { ...options, basisUnknown: true });
        return;
      }
      const basis = earlierBasis(
        options?.basisDraftGeneration,
        contentFocusRef.current?.basis,
      );
      emitPropsChange(
        next,
        basis === undefined
          ? options
          : { ...options, basisDraftGeneration: basis },
      );
    },
    [emitPropsChange, isSetInCode, propsSetInCode],
  );
  // The selected row, confirmed by its `id` against the rows as they are now:
  // its index may have moved since the click, and a write to the index as
  // selected would land on whichever row took its place.
  const selectedRow = useMemo(
    () => rebaseSelectedRowPath(selection?.fieldPath, selection?.itemId, props),
    [props, selection?.fieldPath, selection?.itemId],
  );
  const selectedRowRefused = selectedRow.refused;
  const activeFieldKey = selectedRowRefused ? null : selection?.fieldKey;
  const activeFieldPath = selectedRow.fieldPath ?? undefined;
  /**
   * Why nothing here may be written, when something stops it: the selected
   * row is gone, or the preview could not confirm where the element's content
   * comes from. Either way the edit would have no confirmed destination, so
   * there is none to offer — not a guess, and not a top-level field of the
   * same name.
   */
  const contentBlockedReason:
    ContentUnavailableReason | SelectedRowRefusal | null =
    selectedRowRefused ?? selection?.contentUnavailable ?? null;
  const contentBindingState = selection?.bindingState ?? null;
  const contentBindingBlocksWrite =
    contentBindingState !== null &&
    contentBindingState !== "cms-field" &&
    contentBindingState !== "code-default";
  /**
   * The list a row selected without an id belongs to.
   *
   * The row cannot be confirmed, so the selection's path is not written to —
   * but the author is not left with nothing to do. The whole list is offered
   * unscoped, where every write addresses the rows as the panel draws them
   * now rather than an index remembered from the click. Rows nothing stores
   * yet are the component's own defaults; saving the list once stores them,
   * and the editor reads stored rows with ids (`normalizeDocumentRowIds`), so
   * the canvas can address each one after that.
   */
  const unconfirmedRowListKey =
    selectedRowRefused === "row-id-missing"
      ? (selection?.fieldPath?.split(".")[0] ?? null)
      : null;
  /** Whether nothing may be written: blocked, with no list offered instead. */
  const contentWritesBlocked = Boolean(
    (contentBlockedReason && !unconfirmedRowListKey) ||
      contentBindingBlocksWrite,
  );
  const contentBlockedRef = useRef(contentWritesBlocked);
  contentBlockedRef.current = contentWritesBlocked;
  // A commit seen when this panel mounted is already in the props it read.
  const appliedInlineCommitRef = useRef(inlineTextCommit?.id ?? 0);
  const [inlineCommitEpoch, setInlineCommitEpoch] = useState(0);
  useEffect(() => {
    if (!inlineTextCommit) return;
    if (inlineTextCommit.id === appliedInlineCommitRef.current) return;
    appliedInlineCommitRef.current = inlineTextCommit.id;
    if (inlineTextCommit.sectionId !== section.id) return;
    const next = setFieldPathValue(
      localPropsRef.current,
      inlineTextCommit.fieldPath,
      inlineTextCommit.value,
    );
    noteInputOn(inlineTextCommit.fieldPath);
    localPropsRef.current = next;
    setLocalProps(next);
    setInlineCommitEpoch((epoch) => epoch + 1);
  }, [inlineTextCommit, localPropsRef, noteInputOn, section.id, setLocalProps]);
  const optimisticStyleRef = useRef<{
    key: string;
    revision: number;
    values: Record<string, string | number>;
  }>({ key: "", revision: 0, values: {} });

  useEffect(() => {
    if (
      optimisticStyleRef.current.revision > 0 &&
      activeComputedStyleRevision >= optimisticStyleRef.current.revision
    ) {
      optimisticStyleRef.current = { key: "", revision: 0, values: {} };
    }
  }, [activeComputedStyleRevision]);

  /**
   * The component the section is made of, whatever element was clicked.
   *
   * `componentPath` follows the selection, which for an element rendered by a
   * shared component is that component's file. A question about how this
   * section binds one of its own fields has to be asked of the section's
   * component: the shared one has never heard of the field.
   *
   * Looked up once per section and file list, not on every render: without a
   * Theme manifest the lookup parses every route.
   */
  const sectionComponentPath = useMemo(
    () =>
      isAstroParity
        ? // Core named the component (`componentRef`, `<path>#default`).
          (section.componentRef?.split("#")[0] ?? null)
        : getComponentFilePath(
            section.type,
            themeFiles,
            section.componentRef ?? undefined,
          ),
    [isAstroParity, section.componentRef, section.type, themeFiles],
  );
  const componentPath =
    (selection?.sourceFilePath &&
    themeFiles?.some((file) => file.path === selection.sourceFilePath)
      ? selection.sourceFilePath
      : null) ?? sectionComponentPath;
  // With no component file every style control writes the Document, so a
  // section whose Document is refused has nothing here to edit.
  const disabled = disabledProp || (documentWritesRefused && !componentPath);
  const documentWritesRefusedRef = useRef(documentWritesRefused);
  documentWritesRefusedRef.current = documentWritesRefused;
  // Told apart from CMS-only, so the author is pointed at the missing file
  // instead of told there never was one.
  const missingComponentPath = useMemo(
    () =>
      missingSectionComponentPath(
        section.componentRef,
        themeFiles ? new Set(themeFiles.map((file) => file.path)) : undefined,
      ),
    [section.componentRef, themeFiles],
  );
  const activeSourceLocation = selection?.sourceLocation ?? null;
  const propString = (key: string): string | undefined =>
    typeof props[key] === "string" ? props[key] : undefined;
  const propNumber = (key: string): number | undefined =>
    typeof props[key] === "number" ? props[key] : undefined;
  const propTextAlign = (): "left" | "center" | "right" | undefined => {
    const value = propString("textAlign");
    return value === "left" || value === "center" || value === "right"
      ? value
      : undefined;
  };
  const selectedField = activeFieldKey ?? activeElementKey;
  const isSelectedNode = activeSelectionIsSection === false;
  // Selecting a section from the sidebar intentionally clears the transient
  // canvas descriptor. Treat that null/undefined descriptor as the section
  // context, otherwise the module resolver omits Content and the panel is
  // rendered empty even though the Document section has editable fields.
  const isSectionSelection = !isSelectedNode;
  const selectedKind = selection?.kind ?? "custom";
  // Restricted to this section: a selected parent can span several components,
  // and two instances of one component expose the same field names. Editing
  // through an unfiltered list would write to whichever instance came first.
  //
  // Paths inside the selected row follow it by `id`, as the selection's own
  // does; one whose row is gone is dropped rather than written elsewhere.
  const descendantFields = useMemo(
    () =>
      (selection?.descendantFields ?? []).flatMap((binding) => {
        if (binding.sectionId !== null && binding.sectionId !== section.id) {
          return [];
        }
        if (
          isSetInCode((binding.fieldPath ?? binding.fieldKey).split(".")[0]!)
        ) {
          return [];
        }
        const rebased = rebaseSelectedRowPath(
          binding.fieldPath,
          binding.itemId ?? selection?.itemId,
          props,
        );
        if (rebased.refused) return [];
        return rebased.fieldPath === binding.fieldPath
          ? [binding]
          : [{ ...binding, fieldPath: rebased.fieldPath ?? binding.fieldPath }];
      }),
    [
      isSetInCode,
      props,
      section.id,
      selection?.descendantFields,
      selection?.itemId,
    ],
  );
  // Memoized because a `useMemo` downstream lists this among its dependencies,
  // and a Set rebuilt on every render is a new value every time — which made
  // that memo re-parse the component's source on each render, defeating it.
  const descendantFieldKeys = useMemo(
    () => new Set(descendantFields.map((binding) => binding.fieldKey)),
    [descendantFields],
  );
  /**
   * Why a field is controlled by code, or null. Only a component with no
   * Document section is asked: its values are its source defaults, and a
   * default the page overrides is not what the canvas shows.
   */
  const codeControlledReason = (
    fieldKey: string,
  ): SourceDefaultRefusal | null =>
    contentStore === "source"
      ? (sourceDefaultRefusal?.(fieldKey) ?? null)
      : null;
  const showField = (...keys: string[]) =>
    // D2: on an Astro section a control keyed by a field's name is drawn
    // only for a field the shell named (Core's proof), like any other.
    (!astroParity || keys.some((key) => astroParity.fields.has(key))) &&
    !keys.some((key) => codeControlledReason(key) !== null) &&
    (!isSelectedNode ||
      keys.includes(selectedField ?? "") ||
      keys.some((key) => descendantFieldKeys.has(key)) ||
      (activeFieldPath
        ? keys.includes(activeFieldPath.split(".").pop() ?? "")
        : false));
  const fieldValue = (key: string): unknown =>
    activeFieldPath && activeFieldPath.endsWith("." + key)
      ? getFieldPathValue(props, activeFieldPath)
      : props[key];
  const nestedFieldPath = (key: string): string | null => {
    if (!isSelectedNode) return null;
    const descendantPath = descendantFields.find(
      (binding) => binding.fieldKey === key,
    )?.fieldPath;
    if (descendantPath) return descendantPath;
    const nestedDescendantPath = descendantFields.find((binding) =>
      binding.fieldPath?.includes("."),
    )?.fieldPath;
    if (nestedDescendantPath) {
      const prefix = nestedDescendantPath.slice(
        0,
        nestedDescendantPath.lastIndexOf("."),
      );
      const siblingPath = `${prefix}.${key}`;
      if (getFieldPathValue(props, siblingPath) !== undefined) {
        return siblingPath;
      }
    }
    if (!activeFieldPath || !activeFieldPath.includes(".")) return null;
    const prefix = activeFieldPath.slice(0, activeFieldPath.lastIndexOf("."));
    return prefix + "." + key;
  };
  /**
   * The stored value of a field: the section's props, never the canvas.
   *
   * What the canvas shows is what the Theme rendered from the value, and its
   * `content()` may change a value on the way. Offering rendered text here
   * would save it back transformed, compounding on every edit.
   */
  const selectedFieldValue = (key: string): unknown => {
    const path = nestedFieldPath(key);
    return path ? getFieldPathValue(props, path) : props[key];
  };
  // Inputs hold their own value. An inline canvas edit changes a stored value
  // underneath them, and so does a newer read of a value the author has not
  // changed here, so they are remounted to show it — per field, by the
  // top-level key the value is stored under, and never while the author is
  // in a content input (see `shownEpochs`).
  const contentFieldInputKey = (fieldKey: string, path?: string) => {
    const root = (path ?? nestedFieldPath(fieldKey) ?? fieldKey).split(".")[0]!;
    return `${contentResourceKey}:${fieldKey}:${inlineCommitEpoch}:${shownEpochs[root] ?? 0}`;
  };
  const optimisticValue = (key: string): number | string | undefined =>
    optimisticStyleRef.current.values[key];
  const optimisticString = (key: string): string | undefined => {
    const value = optimisticStyleRef.current.values[key];
    return typeof value === "string" ? value : undefined;
  };
  const optimisticNumber = (key: string): number | undefined => {
    const value = optimisticStyleRef.current.values[key];
    return typeof value === "number" ? value : undefined;
  };

  // An `.astro` component is not TSX: nothing below reads it as such.
  const componentFile = isAstroParity
    ? undefined
    : themeFiles?.find((f) => f.path === componentPath);
  const sectionComponentSource = isAstroParity
    ? undefined
    : themeFiles?.find((file) => file.path === sectionComponentPath)?.content;
  const legacyActionLinkBinding = useMemo(
    () => resolveLegacyActionLinkBinding(sectionComponentSource),
    [sectionComponentSource],
  );
  /**
   * Whether the destination reaches anything at all.
   *
   * A component that hands the field to another component has bound it; which
   * element results is that component's decision, not something to warn about
   * or offer to rewrite here.
   */
  const actionLinkIsBound = useMemo(
    () => isThemeLinkFieldBound(sectionComponentSource, "actionHref"),
    [sectionComponentSource],
  );
  const canRepairLegacyActionLink = useMemo(
    () => canRepairLegacyActionLinkBinding(sectionComponentSource),
    [sectionComponentSource],
  );
  const parsedMeta = useMemo(
    () =>
      componentFile?.content
        ? parseComponentSource(componentFile.content, componentFile.path)
        : null,
    [componentFile?.content, componentFile?.path],
  );
  // Shared with the AST patch and the live preview so the Inspector never
  // enables a control the patch cannot apply, and never disables one it could.
  const targetElement = resolveElementTargetKey(
    {
      nodeId: activeNodeId,
      elementKey: activeElementKey,
      sourceLocation: activeSourceLocation,
    },
    parsedMeta,
  );
  const jumpToSelectedSource = useCallback(() => {
    if (!componentPath) return;
    const location = parseThemeSourceLocation(activeSourceLocation);
    const filePath = location?.filePath ?? componentPath;
    const file = themeFiles?.find((candidate) => candidate.path === filePath);
    const fallback = file?.content
      ? (findSourceLocation(file.content, targetElement) ??
        findSourceLocation(file.content, "heading"))
      : null;
    onJumpToCode?.(
      filePath,
      location?.line ?? fallback?.line,
      location?.column ?? fallback?.column,
    );
  }, [
    activeSourceLocation,
    componentPath,
    onJumpToCode,
    targetElement,
    themeFiles,
  ]);
  const internalLinkPages = useMemo(
    () => resolveInternalLinkPages(themeFiles, framework),
    [themeFiles, framework],
  );

  const { capability: themeContentCapability, sourcePath: contentSourcePath } =
    // Shared with the canvas, which writes a list nothing stores yet from the
    // same declaration. Without the section's own component last, the panel
    // fell back to guessing fields from default props and a declared link on a
    // shared button component never appeared.
    useMemo(
      () =>
        resolveSectionContentDeclaration(themeFiles, {
          componentRef: section.componentRef,
          componentPath,
          sectionComponentPath,
        }),
      [componentPath, sectionComponentPath, section.componentRef, themeFiles],
    );
  /**
   * The source the content's defaults are read from: the component whose
   * declaration answered above, not necessarily the clicked one.
   *
   * They differ when a row is rendered by a component of its own. The click
   * lands in the row's component, which is right for styling it, but the rows
   * a section shows before anything is stored are the list's own defaults —
   * read from the row's component, the list had "No entries yet" beside a
   * canvas showing two.
   */
  const contentMeta = useMemo(() => {
    if (isAstroParity) return null;
    if (contentSourcePath === componentPath) return parsedMeta;
    const file = themeFiles?.find((f) => f.path === contentSourcePath);
    return file?.content ? parseComponentSource(file.content, file.path) : null;
  }, [componentPath, contentSourcePath, isAstroParity, parsedMeta, themeFiles]);
  const declaredOrDefaultContentFields = useMemo<
    Record<string, ThemeContentFieldDefinition>
  >(() => {
    const declared = themeContentCapability?.fields ?? {};
    if (astroParity) {
      // Only what Core proved and the shell named; never a guessed field.
      return Object.fromEntries(
        Object.entries(declared).filter(([fieldKey]) =>
          astroParity.fields.has(fieldKey),
        ),
      ) as Record<string, ThemeContentFieldDefinition>;
    }
    if (Object.keys(declared).length > 0) return declared;

    // Older/code-authored components may predate co-located `contentFields`
    // while still exposing literal default props. Those defaults are a safe,
    // concrete editing contract: the source patcher can update exactly the
    // same literals, so the Inspector does not have to render an empty panel.
    return Object.fromEntries(
      Object.keys(contentMeta?.defaultProps ?? {}).map((fieldKey) => [
        fieldKey,
        {
          type: "text" as const,
          label: fieldKey
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/[-_]+/g, " ")
            .replace(/^\w/, (character) => character.toUpperCase()),
        },
      ]),
    ) as Record<string, ThemeContentFieldDefinition>;
  }, [astroParity, contentMeta?.defaultProps, themeContentCapability?.fields]);
  const contentFieldsSetInCode = Object.entries(
    declaredOrDefaultContentFields,
  ).filter(([fieldKey]) => isSetInCode(fieldKey));
  const resolvedContentFields = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(declaredOrDefaultContentFields).filter(
          ([fieldKey]) => !isSetInCode(fieldKey),
        ),
      ) as Record<string, ThemeContentFieldDefinition>,
    [declaredOrDefaultContentFields, isSetInCode],
  );
  /**
   * Whether a field can be saved where this section's content is stored.
   *
   * A section-backed component can hold anything the Document can hold. A
   * component the editor found on the canvas with no section behind it is
   * written by rewriting its default props in the source, and that patch
   * replaces one literal with one string — a list or a link has no literal to
   * become. Rendering those controls anyway is how a header offered a
   * navigation editor that dropped every entry.
   */
  const isWritableContentField = (
    definition: ThemeContentFieldDefinition,
  ): boolean =>
    contentStore === "document" ||
    definition.type === "text" ||
    definition.type === "textarea" ||
    definition.type === "url" ||
    definition.type === "select";
  const unwritableContentFields =
    contentStore === "source"
      ? Object.entries(resolvedContentFields).filter(
          ([, definition]) => !isWritableContentField(definition),
        )
      : [];
  const declaredContentFields = Object.entries(resolvedContentFields);
  /**
   * Where each content control belongs in the panel.
   *
   * A component that declares `contentFields` has stated the order it wants, so
   * that wins; otherwise the preview's document order decides. With neither,
   * the map is empty and the panel keeps the order the JSX below is written in.
   */
  const contentFieldOrder = useMemo(
    () =>
      resolveContentFieldOrder({
        declaredKeys: Object.keys(resolvedContentFields),
        documentOrder: buildContentFieldOrder(editableNodes, section.id),
      }),
    [resolvedContentFields, editableNodes, section.id],
  );
  /**
   * A control can stand for several field keys (an action is a label plus an
   * href). It sorts by whichever of them the order actually knows about.
   */
  const contentOrderKey = (...keys: string[]) =>
    keys.find((key) => contentFieldOrder.has(key)) ?? keys[0] ?? "";
  /**
   * The array row a selected node belongs to, and what that row declares.
   *
   * An element inside a row carries a single field marker, so selecting a
   * navigation link offered its label and nothing else — while the row the
   * component declares also holds the destination that same anchor renders.
   * The marker says which element was clicked; the declaration says what the
   * row contains, and the declaration is what the panel has to show.
   */
  const selectedArrayRow = useMemo(() => {
    if (!isSelectedNode || !activeFieldPath) return null;
    // `items.2.label` names a field inside a row; `items.2` names the row
    // itself, which is what the platform annotates when the author writes no
    // markers of their own. Both are a selection of one entry, and refusing the
    // shorter one made an unmarked list offer every row at once.
    const [fieldKey, rawIndex] = activeFieldPath.split(".");
    if (!fieldKey || rawIndex === undefined) return null;
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0) return null;
    const definition = resolvedContentFields[fieldKey];
    if (!definition || definition.type !== "array") return null;
    const rowFields = arrayRowFields(definition);
    if (!rowFields) return null;
    return { fieldKey, index, rowKeys: new Set(Object.keys(rowFields)) };
  }, [activeFieldPath, isSelectedNode, resolvedContentFields]);
  /**
   * True when the selected row already renders the marked field, so the
   * hand-written control for that key must stand down rather than render a
   * second, differently-bound copy of it.
   */
  /**
   * Declared fields the selection reaches through the elements beneath it.
   *
   * Selecting a container — the `<nav>` around a menu — marks no field of its
   * own, so nothing declared passed the filter and the panel fell back to the
   * one hand-written control a descendant's marker happened to match: a single
   * "Label" standing for a list of three. The path a descendant carries names
   * the field it belongs to, so the list itself is what to offer.
   */
  const descendantRootFieldKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const binding of descendantFields) {
      const root = binding.fieldPath?.split(".")[0] ?? binding.fieldKey;
      if (root) keys.add(root);
    }
    return keys;
  }, [descendantFields]);
  /**
   * Row keys already rendered by a list this panel is showing.
   *
   * Those rows carry their own controls, so the hand-written control for the
   * same key has to stand down rather than render a second, differently-bound
   * copy beside them.
   */
  const rowKeysCoveredByArrays = useMemo(() => {
    const keys = new Set<string>(selectedArrayRow?.rowKeys ?? []);
    for (const fieldKey of descendantRootFieldKeys) {
      const definition = resolvedContentFields[fieldKey];
      if (!definition || definition.type !== "array") continue;
      for (const rowKey of Object.keys(arrayRowFields(definition) ?? {})) {
        keys.add(rowKey);
      }
    }
    return keys;
  }, [descendantRootFieldKeys, resolvedContentFields, selectedArrayRow]);
  const isDeclaredContentField = (fieldKey: string) =>
    Boolean(resolvedContentFields[fieldKey]);
  /**
   * A declared action link supersedes stale scalar destinations retained in
   * older Documents. Keep those values intact, but expose only fields the
   * current component declares. Its label uses the standard text control.
   */
  const hasLegacyActionHrefField =
    isDeclaredContentField("actionHref") ||
    (!isDeclaredContentField("action") &&
      (Object.prototype.hasOwnProperty.call(props, "actionHref") ||
        descendantFieldKeys.has("actionHref")));
  /**
   * The declared link fields that belong to whatever the author has selected.
   *
   * Selecting a button's label should still show where the button goes, and
   * the two are related by structure rather than by name: they meet on one JSX
   * element, one as its content and one as the destination it was handed. This
   * asks the source that question, so a component naming its pair `ctaLabel`
   * and `ctaLink` is answered as well as one naming it `actionLabel` and
   * `action`.
   */
  const selectedElementLinkFieldKeys = useMemo(() => {
    const linkKeys = Object.entries(resolvedContentFields)
      .filter(([, definition]) => definition.type === "link")
      .map(([fieldKey]) => fieldKey);
    if (linkKeys.length === 0) return new Set<string>();
    // The selection is not always the field itself. Clicking the wrapper
    // around a button selects a container that binds nothing and reports the
    // button's label as a descendant, so asking only about `selectedField`
    // gave up exactly where the panel is showing that label and owes the
    // author its destination.
    const renderedKeys = new Set<string>(descendantFieldKeys);
    if (selectedField) renderedKeys.add(selectedField);
    const found = new Set<string>();
    for (const renderedKey of renderedKeys) {
      for (const linkKey of resolveLinkFieldKeysForRenderedField(
        sectionComponentSource,
        renderedKey,
        linkKeys,
      )) {
        found.add(linkKey);
      }
    }
    return found;
  }, [
    descendantFieldKeys,
    resolvedContentFields,
    sectionComponentSource,
    selectedField,
  ]);
  /**
   * The declared fields this panel is drawing right now.
   *
   * Named once because two lists need the same answer: the declared list draws
   * these, and the descendant list must not draw them a second time. While the
   * rule lived inline in one of them, selecting a container gave the author two
   * identical boxes for one field and nothing to say which counted.
   */
  const declaredFieldKeysRendered = new Set(
    declaredContentFields
      .filter(
        ([fieldKey, definition]) =>
          !SPECIALIZED_CONTENT_FIELD_KEYS.has(fieldKey) &&
          isWritableContentField(definition) &&
          codeControlledReason(fieldKey) === null &&
          (!isSelectedNode ||
            selectedField === fieldKey ||
            selectedArrayRow?.fieldKey === fieldKey ||
            unconfirmedRowListKey === fieldKey ||
            // The selected element's own key counts as well. Selecting a
            // button reports the element as `action` while the field under the
            // cursor is its label, so the destination field — the whole reason
            // the button is a link — was filtered out of the panel exactly
            // when it was being edited.
            activeElementKey === fieldKey ||
            (definition.type === "link" &&
              selectedElementLinkFieldKeys.has(fieldKey)) ||
            descendantRootFieldKeys.has(fieldKey)),
      )
      .map(([fieldKey]) => fieldKey),
  );
  const declaredContentFieldLabel = (fieldKey: string, fallback: string) =>
    resolvedContentFields[fieldKey]?.label ?? fallback;
  /**
   * The label of a held list's own discard control, by the rule the shell
   * names it by (`listOwnDiscardLabel`), or null where there is none and the
   * shell offers "Discard mine…" instead (Task 41 R2-2).
   */
  const ownListDiscardLabel = (fieldKey: string) =>
    listOwnDiscardLabel({
      contentStore,
      fields: declaredOrDefaultContentFields,
      propsSetInCode,
      fieldPath: fieldKey,
      sectionHidden: documentWritesRefused,
    });
  /** A list's Not saved notice, with its own discard for a writer conflict. */
  const renderListWriteNotice = (fieldKey: string): React.ReactNode => {
    const status = listWriteStatuses?.[fieldKey];
    if (!status?.notSaved) return null;
    const discardLabel = status.conflict ? ownListDiscardLabel(fieldKey) : null;
    return (
      <div
        role="status"
        data-list-not-saved={fieldKey}
        className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-xs text-destructive"
      >
        <p className="font-medium">Not saved</p>
        <p className="mt-0.5 text-muted-foreground">
          {status.kind === "outcome-unknown"
            ? "The result is not confirmed. Use Check and save before deciding what to keep."
            : discardLabel !== null
              ? // "Load latest, keep mine" stops at a list both writers
                // changed, so the way out named is the one beside it.
                `Someone else changed this list too, so your version was not saved over theirs. Use Discard unsaved changes to ${discardLabel} below to load the latest list; Load latest, keep mine stops here again.`
              : status.conflict
                ? "Someone else changed this list too, so your version was not saved over theirs. Use Discard mine… in the toolbar to discard your unsaved changes to this section."
                : status.kind === "blocked-before-send"
                  ? "This change was blocked before it was sent. Reselect the list before trying again."
                  : "The server did not save this list. Use the recovery controls above to continue."}
        </p>
        {discardLabel !== null ? (
          <button
            type="button"
            disabled={status.busy}
            className="mt-1 underline underline-offset-2"
            onClick={() => onDiscardListConflict?.(section.id, fieldKey)}
          >
            Discard unsaved changes to {discardLabel}
          </button>
        ) : null}
      </div>
    );
  };
  /**
   * The fields this selection reaches that are controlled by code, each with
   * its reason: drawn in place of the control they would otherwise have, so
   * the author sees why the field is not editable here instead of a box that
   * saves a default the page never shows.
   */
  const codeControlledFields = (() => {
    if (contentStore !== "source" || !sourceDefaultRefusal) return [];
    const candidates = new Set<string>(Object.keys(resolvedContentFields));
    if (selectedField) candidates.add(selectedField);
    for (const binding of descendantFields) candidates.add(binding.fieldKey);
    return [...candidates].flatMap((fieldKey) => {
      const reason = codeControlledReason(fieldKey);
      if (!reason) return [];
      const reached =
        !isSelectedNode ||
        selectedField === fieldKey ||
        activeElementKey === fieldKey ||
        descendantFieldKeys.has(fieldKey) ||
        descendantRootFieldKeys.has(fieldKey);
      const definition = resolvedContentFields[fieldKey];
      // Lists and links are already listed as edited in code, for their type.
      if (!reached || (definition && !isWritableContentField(definition))) {
        return [];
      }
      return [
        {
          fieldKey,
          label: definition?.label ?? fieldKey.replace(/[-_]/g, " "),
          reason,
        },
      ];
    });
  })();
  const declaredContentFieldMaxLength = (fieldKey: string) => {
    const definition = resolvedContentFields[fieldKey];
    return definition &&
      (definition.type === "text" ||
        definition.type === "textarea" ||
        definition.type === "url")
      ? definition.maxLength
      : undefined;
  };
  const contentFieldDisplayValue = (fieldKey: string): unknown => {
    const value = selectedFieldValue(fieldKey);
    if (value !== undefined) return value;
    if (!isDeclaredContentField(fieldKey)) return undefined;
    // What the component itself renders when the Document holds nothing for
    // it. Falling back to the empty string for every type showed a list field
    // as "no entries" beside a page rendering the component's own — and the
    // first edit then saved that emptiness. A default stated as `null` is
    // shown as `null`, not as the empty string.
    const declared = declaredContentDefault(contentMeta, fieldKey);
    return declared !== undefined ? declared : "";
  };
  /**
   * The default the component renders when this page stores nothing, when the
   * source states one. Only then does removing the stored value mean anything
   * an author can predict, so only then is it offered.
   */
  const [resetEpoch, setResetEpoch] = useState(0);
  // A default stated as `null` offers no reset, as before: removing the
  // stored value would leave the field to whatever the component does with
  // `null`, which the panel cannot state.
  const codeDefaultFor = (fieldKey: string): unknown =>
    declaredContentDefault(contentMeta, fieldKey) ?? undefined;
  const resetHandlerFor = (fieldKey: string): (() => void) | undefined => {
    if (
      !onResetContentFields ||
      disabled ||
      contentStore !== "document" ||
      !Object.prototype.hasOwnProperty.call(props, fieldKey) ||
      codeDefaultFor(fieldKey) === undefined ||
      nestedFieldPath(fieldKey)?.includes(".")
    ) {
      return undefined;
    }
    return () => {
      // The copy it was pressed on: taken at pointer down, or now for a
      // press from the keyboard. Never left for the shell to fill in later.
      const press = pressBasisRef.current ?? pressBasisNow();
      pressBasisRef.current = null;
      void onResetContentFields(section.id, [fieldKey], press).then(
        (result) => {
          if (!result.success) return;
          const { [fieldKey]: _removed, ...rest } = localPropsRef.current;
          localPropsRef.current = rest;
          setLocalProps(rest);
          // The inputs hold their own value; they are remounted to show the
          // default rather than the value that was just removed.
          setResetEpoch((epoch) => epoch + 1);
        },
        (error: unknown) => {
          // No answer came back: the removal may or may not have been
          // stored. The value stays on screen, the editor holds the write as
          // unconfirmed until it is checked, and the author is told.
          toast.error(
            `Could not confirm that the code default was used: ${
              error instanceof Error && error.message
                ? error.message
                : "no answer from the server"
            }. Your content is kept; use Check and save.`,
          );
        },
      );
    };
  };
  const hasDirectContentField = DIRECT_CONTENT_FIELD_KEYS.some(
    (fieldKey) =>
      Object.prototype.hasOwnProperty.call(props, fieldKey) ||
      descendantFieldKeys.has(fieldKey) ||
      isDeclaredContentField(fieldKey),
  );
  const hasSelectedContentField = Boolean(
    isSelectedNode &&
    activeFieldPath &&
    selectedField &&
    !SPECIALIZED_CONTENT_FIELD_KEYS.has(selectedField),
  );
  const hasSelectedSpecializedContentField = Boolean(
    isSelectedNode &&
    selectedField &&
    DIRECT_CONTENT_FIELD_KEYS.some((fieldKey) => fieldKey === selectedField),
  );
  const hasEditableContent =
    declaredContentFields.length > 0 ||
    descendantFields.length > 0 ||
    hasDirectContentField ||
    hasSelectedContentField ||
    hasSelectedSpecializedContentField;
  /**
   * Fixed text the selected element renders, and whether it could become a
   * field. Asked only where the answer is shown: an element bound to no field
   * of its own, in a section the page stores.
   *
   * Decided by the element, not by `hasEditableContent`: that answers for the
   * whole section, so fixed text in a section that declares any field at all
   * counted as editable, and the author was shown an empty field list.
   */
  const selectedElementHasField =
    Boolean(activeFieldKey) ||
    descendantFields.length > 0 ||
    hasSelectedContentField ||
    hasSelectedSpecializedContentField;
  const textPromotionTargetKey =
    activeNodeId ?? sourceLocationKey(activeSourceLocation);
  const textPromotion = useMemo(() => {
    if (
      view !== "content" ||
      selectedElementHasField ||
      !isSelectedNode ||
      contentStore !== "document" ||
      !themeFiles ||
      !componentPath ||
      !sectionComponentPath ||
      !textPromotionTargetKey
    ) {
      return null;
    }
    const analysis = analyzeTextPromotion({
      files: themeFiles,
      componentSourcePath: componentPath,
      sectionSourcePath: sectionComponentPath,
      targetKey: textPromotionTargetKey,
      slotId: section.id,
      routeSourcePath,
    });
    // Nothing to say about an element with no text of its own.
    return analysis.status === "code-only" && analysis.text === undefined
      ? null
      : analysis;
  }, [
    view,
    selectedElementHasField,
    isSelectedNode,
    contentStore,
    themeFiles,
    componentPath,
    sectionComponentPath,
    textPromotionTargetKey,
    section.id,
    routeSourcePath,
  ]);
  const targetElementMeta =
    resolveElementMeta(parsedMeta, targetElement) ??
    (activeSelectionIsSection === false
      ? undefined
      : parsedMeta?.elements[DEFAULT_ELEMENT_TARGET_KEY]);
  const sectionElementMeta =
    parsedMeta?.elements["section"] ?? parsedMeta?.elements["root"];
  const activeRepeatedItemPath = repeatedItemRootPath(activeFieldPath);
  const activeStructuralVariants = repeatedItemStructuralVariants(
    activeRepeatedItemPath,
    props,
  );
  const activeStructuralVariantKey = activeStructuralVariants.join(":");
  const activeRepeatedItem = activeRepeatedItemPath
    ? getFieldPathValue(props, activeRepeatedItemPath)
    : null;
  const hasActiveRepeatedBody = Boolean(
    isSelectedNode &&
    activeFieldPath?.endsWith(".body") &&
    activeRepeatedItemPath,
  );
  const activeRepeatedItemId =
    activeRepeatedItem &&
    typeof activeRepeatedItem === "object" &&
    typeof (activeRepeatedItem as Record<string, unknown>).id === "string"
      ? ((activeRepeatedItem as Record<string, unknown>).id as string)
      : undefined;
  const instanceStyleTarget = isRepeatedFieldPath(activeFieldPath)
    ? {
        sectionId: section.id,
        fieldPath: activeFieldPath,
        itemId: activeRepeatedItemId,
      }
    : null;
  const sourceElementName = activeNodeId ?? targetElement;
  const instanceStyleClassName =
    instanceStyleTarget && componentFile
      ? readThemeInstanceStyleClasses(
          componentFile.content,
          instanceStyleTarget,
          sourceElementName,
        )
      : null;
  const editableBaseClassName = componentFile
    ? readThemeElementBaseClasses(componentFile.content, sourceElementName)
    : null;
  const instanceExpressionEditable = Boolean(
    instanceStyleTarget &&
    componentFile &&
    canPatchThemeInstanceStyleClasses(
      componentFile.content,
      sourceElementName,
      instanceStyleTarget,
    ),
  );

  const isDynamicClassName = Boolean(
    targetElementMeta?.classNameOffsets?.isExpression,
  );
  const isDomOnlyNestedTarget =
    activeSelectionIsSection === false && !targetElementMeta;
  const hasSyntaxError = parsedMeta ? !parsedMeta.parseOk : false;
  // Locked up front rather than refused on write: the canvas previews a style
  // before it is committed, so a control that looks usable here would show a
  // change the shell then declines to save.
  const isSectionTemplateSource = Boolean(
    componentPath && sectionTemplatePaths?.has(componentPath),
  );
  const sourceStyleLocked =
    hasSyntaxError ||
    (isDynamicClassName && !instanceExpressionEditable) ||
    isDomOnlyNestedTarget ||
    isSectionTemplateSource;
  const visibleModules = new Set(
    resolveInspectorModules({
      kind: selectedKind,
      isSection: isSectionSelection,
      tagName: selection?.tagName ?? undefined,
      role: selection?.role ?? undefined,
      inputType: selection?.inputType ?? undefined,
      computedStyle: activeComputedStyle ?? undefined,
      parentComputedStyle: selection?.parentComputed ?? undefined,
      contentFieldBinding: activeFieldPath,
      sourceEditability: {
        className: Boolean(
          componentPath &&
          targetElementMeta?.classNameOffsets &&
          (!isDynamicClassName || instanceExpressionEditable),
        ),
        style: !componentFile,
        dynamic: sourceStyleLocked,
      },
      override: selection?.inspectorOverride,
    }),
  );
  if (descendantFields.length > 0) {
    visibleModules.add("content");
    if (
      descendantFieldKeys.has("imageSrc") ||
      descendantFieldKeys.has("imageAlt") ||
      descendantFieldKeys.has("image")
    ) {
      visibleModules.add("media");
    }
  }

  // Code as SSOT: derive style values from the source code AST
  const targetClassName =
    instanceStyleClassName ??
    editableBaseClassName ??
    targetElementMeta?.className ??
    "";
  /**
   * Where the Position control writes: the declared Document field the
   * selected image's inline position provably reads, or nowhere.
   *
   * An inline `objectPosition` overrides every class, so a class edit beside
   * one has no effect, and writing both — as this control used to — let its
   * own source save move the selection's source generation under the Document
   * write it had just queued. Only the field is written now, at the selected
   * field's baseline. Whatever cannot be proven from the current source (an
   * undeclared prop, a computed value, an image with no inline position, a
   * selection older than the source) leaves the control unavailable with the
   * reason; Code, preview, build and Fit are untouched by it.
   */
  const objectPositionTarget = useMemo((): InspectorObjectPositionTarget => {
    if (documentWritesRefused) return { kind: "unavailable", reason: "hidden" };
    if (!selectionSourceCurrent) {
      return { kind: "unavailable", reason: "source-stale" };
    }
    if (contentWritesBlocked) {
      return { kind: "unavailable", reason: "row-unconfirmed" };
    }
    const location = parseThemeSourceLocation(activeSourceLocation);
    const declaredFields = themeContentCapability?.fields;
    if (!declaredFields) {
      return { kind: "unavailable", reason: "field-not-declared" };
    }
    // The file that declares the fields is the one whose binding is read: a
    // row drawn by another component is not followed into it.
    if (!location || location.filePath !== contentSourcePath) {
      return { kind: "unavailable", reason: "source-unreadable" };
    }
    const source = themeFiles?.find(
      (file) => file.path === location.filePath,
    )?.content;
    if (!source) return { kind: "unavailable", reason: "source-unreadable" };
    const target = resolveObjectPositionTarget({
      source,
      line: location.line,
      column: location.column,
      declaredFields,
      selectedFieldPath: activeFieldPath ?? null,
    });
    if (target.kind !== "document") return target;
    // A row nothing stores yet is the component's own default: writing one
    // field of it would store a list holding only that row.
    const rowPath = target.fieldPath.split(".").slice(0, -1).join(".");
    if (rowPath) {
      const row = getFieldPathValue(props, rowPath);
      if (!row || typeof row !== "object") {
        return { kind: "unavailable", reason: "row-unconfirmed" };
      }
    }
    return target;
  }, [
    activeFieldPath,
    activeSourceLocation,
    contentSourcePath,
    contentWritesBlocked,
    documentWritesRefused,
    props,
    selectionSourceCurrent,
    themeContentCapability?.fields,
    themeFiles,
  ]);
  const objectPositionStored =
    objectPositionTarget.kind === "document"
      ? getFieldPathValue(props, objectPositionTarget.fieldPath)
      : undefined;
  // Shown as stored, never normalized: `30% center` is not `center`, and
  // offering it as one would overwrite it the first time anything is chosen.
  const objectPositionValue =
    typeof objectPositionStored === "string" && objectPositionStored !== ""
      ? objectPositionStored
      : objectPositionTarget.kind === "document" &&
          objectPositionTarget.fallback !== null
        ? objectPositionTarget.fallback
        : displayedImagePosition(activeComputedStyle?.objectPosition);
  const objectPositionChoices: readonly string[] =
    objectPositionTarget.kind === "document" &&
    objectPositionTarget.definition.type === "select"
      ? IMAGE_POSITION_OPTIONS.filter((option) =>
          (
            objectPositionTarget.definition as { options: { value: string }[] }
          ).options.some((declared) => declared.value === option),
        )
      : IMAGE_POSITION_OPTIONS;
  const objectPositionOptions = objectPositionChoices.includes(
    objectPositionValue,
  )
    ? objectPositionChoices
    : [objectPositionValue, ...objectPositionChoices];
  const handleObjectPositionChange = (value: string) => {
    if (objectPositionTarget.kind !== "document") return;
    if (value === objectPositionValue) return;
    if (!objectPositionChoices.includes(value)) return;
    const definition = objectPositionTarget.definition;
    if (
      definition.type === "text" &&
      typeof definition.maxLength === "number" &&
      value.length > definition.maxLength
    ) {
      return;
    }
    if (contentBlockedRef.current || documentWritesRefusedRef.current) return;
    const next = toStorableContentProps(
      setFieldPathValue(
        localPropsRef.current,
        objectPositionTarget.fieldPath,
        value,
      ),
    );
    const selectionFieldPath = selection?.fieldPath;
    if (!selectionFieldPath) return;
    noteInputOn(objectPositionTarget.fieldPath);
    localPropsRef.current = next;
    setLocalProps(next);
    onPropsChange(next, {
      inputFieldPath: objectPositionTarget.fieldPath,
      // The selection as the canvas reported it: that is what its baseline
      // was captured under. The row is checked again by id when it is staged.
      provenFieldBaseline: {
        selectionFieldPath,
        itemId: selection?.itemId ?? null,
      },
    });
  };
  const sectionClassName = sectionElementMeta?.className || "";
  const hasResolvedContainerSource = isSelectedNode
    ? Boolean(targetElementMeta)
    : Boolean(sectionElementMeta);
  const hasResolvedTextSource = Boolean(targetElementMeta);

  const fontSizeDetailed = parseTailwindFontSizeDetailed(targetClassName);
  const isComplexFontSize = fontSizeDetailed.type === "complex";
  const complexFontSizeRaw =
    fontSizeDetailed.type === "complex" ? fontSizeDetailed.raw : null;

  const computedFontSizeNum = parsePx(activeComputedStyle?.fontSize);
  const effectiveFontSize =
    optimisticNumber("fontSize") ??
    computedFontSizeNum ??
    (fontSizeDetailed.type === "exact"
      ? fontSizeDetailed.value
      : (propNumber("fontSize") ?? 48));

  const effectiveFontFamily =
    optimisticString("fontFamily") ??
    computedFontFamilyKind(activeComputedStyle?.fontFamily) ??
    parseTailwindFontFamily(targetClassName) ??
    propString("fontFamily") ??
    "serif";

  const effectiveFontWeight =
    optimisticString("fontWeight") ??
    computedFontWeightKind(activeComputedStyle?.fontWeight) ??
    parseTailwindFontWeight(targetClassName) ??
    propString("fontWeight") ??
    "normal";

  const computedAlign = activeComputedStyle?.textAlign;
  const effectiveTextAlign =
    optimisticString("textAlign") ??
    (computedAlign === "left" ||
    computedAlign === "center" ||
    computedAlign === "right" ||
    computedAlign === "justify" ||
    computedAlign === "start" ||
    computedAlign === "end"
      ? computedAlign
      : (parseTailwindTextAlign(targetClassName) ?? propTextAlign() ?? "left"));

  const effectiveLineHeight =
    optimisticNumber("lineHeight") ??
    computedLineHeightRatio(
      activeComputedStyle?.lineHeight,
      activeComputedStyle?.fontSize,
    ) ??
    parseTailwindLineHeight(targetClassName) ??
    propNumber("lineHeight") ??
    1.1;

  const containerClassName = isSelectedNode
    ? targetClassName
    : sectionClassName;
  const targetVariants =
    activeViewport === "desktop"
      ? ["lg"]
      : activeViewport === "tablet"
        ? ["md"]
        : [];
  const effectiveFontSizeLength = resolveInspectorLength({
    className: targetClassName,
    sources: [{ property: "font-size", prefix: "text" }],
    targetVariants,
    computedValue: activeComputedStyle?.fontSize,
    optimisticValue: optimisticValue("fontSize"),
    fallbackValue: effectiveFontSize,
  });
  const containerComputedStyle = isSelectedNode
    ? activeComputedStyle
    : activeSectionComputedStyle;
  const sourcePadding = parseTailwindPadding(containerClassName);
  const computedPaddingTop = parsePx(containerComputedStyle?.paddingTop);
  const computedPaddingBottom = parsePx(containerComputedStyle?.paddingBottom);
  const computedPaddingLeft = parsePx(containerComputedStyle?.paddingLeft);
  const computedPaddingRight = parsePx(containerComputedStyle?.paddingRight);
  const sourcePaddingAll = sourcePadding.all ?? propNumber("padding") ?? 48;

  const effectivePaddingTop =
    optimisticNumber("paddingTop") ??
    computedPaddingTop ??
    sourcePadding.top ??
    sourcePadding.y ??
    sourcePaddingAll;
  const effectivePaddingBottom =
    optimisticNumber("paddingBottom") ??
    computedPaddingBottom ??
    sourcePadding.bottom ??
    sourcePadding.y ??
    sourcePaddingAll;
  const effectivePaddingLeft =
    optimisticNumber("paddingLeft") ??
    computedPaddingLeft ??
    sourcePadding.left ??
    sourcePadding.x ??
    propNumber("paddingLeft") ??
    24;
  const effectivePaddingRight =
    optimisticNumber("paddingRight") ??
    computedPaddingRight ??
    sourcePadding.right ??
    sourcePadding.x ??
    propNumber("paddingRight") ??
    24;
  const effectivePaddingAll =
    optimisticNumber("paddingAll") ??
    (effectivePaddingTop === effectivePaddingBottom &&
    effectivePaddingTop === effectivePaddingLeft &&
    effectivePaddingTop === effectivePaddingRight
      ? effectivePaddingTop
      : sourcePaddingAll);
  const effectivePaddingLengths = {
    all: resolveInspectorLength({
      className: containerClassName,
      sources: [{ property: "padding", prefix: "p" }],
      targetVariants,
      computedValue: containerComputedStyle?.paddingTop,
      optimisticValue: optimisticValue("paddingAll"),
      fallbackValue: effectivePaddingAll,
    }),
    top: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "padding-top", prefix: "pt" },
        { property: "padding-y", prefix: "py" },
        { property: "padding", prefix: "p" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.paddingTop,
      optimisticValue: optimisticValue("paddingTop"),
      fallbackValue: effectivePaddingTop,
    }),
    bottom: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "padding-bottom", prefix: "pb" },
        { property: "padding-y", prefix: "py" },
        { property: "padding", prefix: "p" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.paddingBottom,
      optimisticValue: optimisticValue("paddingBottom"),
      fallbackValue: effectivePaddingBottom,
    }),
    left: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "padding-left", prefix: "pl" },
        { property: "padding-x", prefix: "px" },
        { property: "padding", prefix: "p" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.paddingLeft,
      optimisticValue: optimisticValue("paddingLeft"),
      fallbackValue: effectivePaddingLeft,
    }),
    right: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "padding-right", prefix: "pr" },
        { property: "padding-x", prefix: "px" },
        { property: "padding", prefix: "p" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.paddingRight,
      optimisticValue: optimisticValue("paddingRight"),
      fallbackValue: effectivePaddingRight,
    }),
  };

  const effectiveMarginLengths = {
    all: resolveInspectorLength({
      className: containerClassName,
      sources: [{ property: "margin", prefix: "m" }],
      targetVariants,
      computedValue: containerComputedStyle?.marginTop,
      optimisticValue: optimisticValue("marginAll"),
      fallbackValue: 0,
      allowAuto: true,
    }),
    top: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "margin-top", prefix: "mt" },
        { property: "margin-y", prefix: "my" },
        { property: "margin", prefix: "m" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.marginTop,
      optimisticValue: optimisticValue("marginTop"),
      fallbackValue: 0,
      allowAuto: true,
    }),
    bottom: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "margin-bottom", prefix: "mb" },
        { property: "margin-y", prefix: "my" },
        { property: "margin", prefix: "m" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.marginBottom,
      optimisticValue: optimisticValue("marginBottom"),
      fallbackValue: 0,
      allowAuto: true,
    }),
    left: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "margin-left", prefix: "ml" },
        { property: "margin-x", prefix: "mx" },
        { property: "margin", prefix: "m" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.marginLeft,
      optimisticValue: optimisticValue("marginLeft"),
      fallbackValue: 0,
      allowAuto: true,
    }),
    right: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "margin-right", prefix: "mr" },
        { property: "margin-x", prefix: "mx" },
        { property: "margin", prefix: "m" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.marginRight,
      optimisticValue: optimisticValue("marginRight"),
      fallbackValue: 0,
      allowAuto: true,
    }),
  };

  const computedBackgroundImage = containerComputedStyle?.backgroundImage;
  const sourceTextGradient = parseTailwindTextGradient(targetClassName);
  const containerTextGradient = parseTailwindTextGradient(containerClassName);
  const backgroundToken = resolveInspectorTailwindToken(
    containerClassName,
    ["background", "background-color"],
    targetVariants,
  );
  const textColorToken = resolveInspectorTailwindToken(
    targetClassName,
    ["text-color"],
    targetVariants,
  );
  const sourceBackgroundPaint = !containerTextGradient
    ? (parseTailwindBackgroundPaint(backgroundToken?.raw) ??
      parseTailwindBackgroundColor(backgroundToken?.raw))
    : null;
  const sourceTextPaint =
    sourceTextGradient ?? parseTailwindTextColor(textColorToken?.raw);
  const effectiveBackgroundPaint =
    optimisticString("backgroundPaint") ??
    sourceBackgroundPaint ??
    (backgroundToken
      ? ((!containerTextGradient &&
        computedBackgroundImage &&
        computedBackgroundImage !== "none"
          ? computedBackgroundImage
          : undefined) ??
        computedColorToInspectorPaint(
          containerComputedStyle?.backgroundColor,
        ) ??
        "")
      : null) ??
    (hasResolvedContainerSource
      ? ""
      : ((!containerTextGradient &&
        computedBackgroundImage &&
        computedBackgroundImage !== "none"
          ? computedBackgroundImage
          : undefined) ??
        computedColorToInspectorPaint(
          containerComputedStyle?.backgroundColor,
        ) ??
        propString("backgroundColor") ??
        "#fafaf9"));
  const effectiveTextPaint =
    optimisticString("textPaint") ??
    sourceTextPaint ??
    (textColorToken
      ? (computedColorToInspectorPaint(activeComputedStyle?.color) ?? "")
      : null) ??
    (hasResolvedTextSource
      ? ""
      : (computedColorToInspectorPaint(activeComputedStyle?.color) ??
        propString("textColor") ??
        "#1c1917"));
  const sourceBorderRadii = parseTailwindBorderRadii(containerClassName);
  const computedBorderRadius = parsePx(containerComputedStyle?.borderRadius);
  const sourceCornerValues = [
    sourceBorderRadii.topLeft,
    sourceBorderRadii.topRight,
    sourceBorderRadii.bottomRight,
    sourceBorderRadii.bottomLeft,
  ];
  const commonSourceCornerRadius =
    sourceCornerValues.every(
      (value) => value !== null && value === sourceCornerValues[0],
    ) && sourceCornerValues[0] !== null
      ? sourceCornerValues[0]
      : null;
  const effectiveBorderRadius =
    optimisticNumber("borderRadius") ??
    sourceBorderRadii.all ??
    commonSourceCornerRadius ??
    (hasResolvedContainerSource
      ? 0
      : (computedBorderRadius ?? propNumber("borderRadius") ?? 0));
  const resolveCornerRadius = (
    optimisticKey: string,
    sourceValue: number | null,
    computedKey: string,
  ) =>
    optimisticNumber(optimisticKey) ??
    sourceValue ??
    (hasResolvedContainerSource
      ? 0
      : (parsePx(containerComputedStyle?.[computedKey]) ??
        computedBorderRadius ??
        effectiveBorderRadius));
  const effectiveBorderRadii = {
    all: effectiveBorderRadius,
    topLeft: resolveCornerRadius(
      "borderRadiusTopLeft",
      sourceBorderRadii.topLeft,
      "borderTopLeftRadius",
    ),
    topRight: resolveCornerRadius(
      "borderRadiusTopRight",
      sourceBorderRadii.topRight,
      "borderTopRightRadius",
    ),
    bottomRight: resolveCornerRadius(
      "borderRadiusBottomRight",
      sourceBorderRadii.bottomRight,
      "borderBottomRightRadius",
    ),
    bottomLeft: resolveCornerRadius(
      "borderRadiusBottomLeft",
      sourceBorderRadii.bottomLeft,
      "borderBottomLeftRadius",
    ),
  };
  const effectiveBorderRadiusLengths = {
    all: resolveInspectorLength({
      className: containerClassName,
      sources: [{ property: "border-radius", prefix: "rounded" }],
      targetVariants,
      computedValue: containerComputedStyle?.borderRadius,
      optimisticValue: optimisticValue("borderRadius"),
      fallbackValue: effectiveBorderRadii.all,
    }),
    topLeft: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-radius-top-left", prefix: "rounded-tl" },
        { property: "border-radius", prefix: "rounded" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderTopLeftRadius,
      optimisticValue: optimisticValue("borderRadiusTopLeft"),
      fallbackValue: effectiveBorderRadii.topLeft,
    }),
    topRight: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-radius-top-right", prefix: "rounded-tr" },
        { property: "border-radius", prefix: "rounded" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderTopRightRadius,
      optimisticValue: optimisticValue("borderRadiusTopRight"),
      fallbackValue: effectiveBorderRadii.topRight,
    }),
    bottomRight: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-radius-bottom-right", prefix: "rounded-br" },
        { property: "border-radius", prefix: "rounded" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderBottomRightRadius,
      optimisticValue: optimisticValue("borderRadiusBottomRight"),
      fallbackValue: effectiveBorderRadii.bottomRight,
    }),
    bottomLeft: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-radius-bottom-left", prefix: "rounded-bl" },
        { property: "border-radius", prefix: "rounded" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderBottomLeftRadius,
      optimisticValue: optimisticValue("borderRadiusBottomLeft"),
      fallbackValue: effectiveBorderRadii.bottomLeft,
    }),
  };
  const effectiveBorderWidth =
    optimisticNumber("borderWidth") ??
    parseTailwindBorderWidth(containerClassName) ??
    (hasResolvedContainerSource
      ? 0
      : (parsePx(containerComputedStyle?.borderTopWidth) ?? 0));
  const effectiveBorderWidthLengths = {
    all: resolveInspectorLength({
      className: containerClassName,
      sources: [{ property: "border-width", prefix: "border" }],
      targetVariants,
      computedValue: containerComputedStyle?.borderTopWidth,
      optimisticValue: optimisticValue("borderWidth"),
      fallbackValue: effectiveBorderWidth,
    }),
    top: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-width-top", prefix: "border-t" },
        { property: "border-width", prefix: "border" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderTopWidth,
      optimisticValue: optimisticValue("borderWidthTop"),
      fallbackValue:
        parsePx(containerComputedStyle?.borderTopWidth) ?? effectiveBorderWidth,
    }),
    bottom: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-width-bottom", prefix: "border-b" },
        { property: "border-width", prefix: "border" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderBottomWidth,
      optimisticValue: optimisticValue("borderWidthBottom"),
      fallbackValue:
        parsePx(containerComputedStyle?.borderBottomWidth) ??
        effectiveBorderWidth,
    }),
    left: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-width-left", prefix: "border-l" },
        { property: "border-width", prefix: "border" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderLeftWidth,
      optimisticValue: optimisticValue("borderWidthLeft"),
      fallbackValue:
        parsePx(containerComputedStyle?.borderLeftWidth) ??
        effectiveBorderWidth,
    }),
    right: resolveInspectorLength({
      className: containerClassName,
      sources: [
        { property: "border-width-right", prefix: "border-r" },
        { property: "border-width", prefix: "border" },
      ],
      targetVariants,
      computedValue: containerComputedStyle?.borderRightWidth,
      optimisticValue: optimisticValue("borderWidthRight"),
      fallbackValue:
        parsePx(containerComputedStyle?.borderRightWidth) ??
        effectiveBorderWidth,
    }),
  } satisfies Record<BorderWidthSide, InspectorLengthValue>;
  const effectiveBorderStyle =
    optimisticValue("borderStyle") ??
    parseTailwindBorderStyle(containerClassName) ??
    (hasResolvedContainerSource
      ? "solid"
      : (containerComputedStyle?.borderTopStyle ?? "solid"));
  const effectiveBorderColor =
    optimisticValue("borderColor") ??
    parseTailwindBorderColor(
      resolveInspectorTailwindToken(
        containerClassName,
        ["border-color"],
        targetVariants,
      )?.raw,
    ) ??
    (resolveInspectorTailwindToken(
      containerClassName,
      ["border-color"],
      targetVariants,
    )
      ? (computedColorToInspectorPaint(
          containerComputedStyle?.borderTopColor,
        ) ?? "")
      : null) ??
    (hasResolvedContainerSource
      ? ""
      : (computedColorToInspectorPaint(
          containerComputedStyle?.borderTopColor,
        ) ?? ""));
  const inspectorIdentity =
    section.id +
    ":" +
    (activeFieldPath ?? "") +
    ":" +
    targetElement +
    ":" +
    activeViewport;
  const inspectorIdentityRef = useRef(inspectorIdentity);
  useEffect(() => {
    if (inspectorIdentityRef.current === inspectorIdentity) return;
    inspectorIdentityRef.current = inspectorIdentity;
    optimisticStyleRef.current = {
      key: inspectorIdentity,
      revision: 0,
      values: {},
    };
  }, [inspectorIdentity]);

  const effectiveRawClassName =
    instanceStyleClassName ??
    resolveStyleInspectorClassName(
      targetElementMeta,
      sectionClassName,
      activeClassName,
      props.className,
      props.customClass,
    );
  const tailwindClassCount = tokenizeTailwindClasses(
    effectiveRawClassName,
  ).length;

  const patchTailwindClasses = useCallback(
    (current: string, options: Omit<PatchTailwindOptions, "targetVariants">) =>
      patchTailwindClassesBase(current, {
        ...options,
        targetVariants,
        activeVariants: activeStructuralVariants,
      }),
    [activeViewport, activeStructuralVariantKey],
  );

  const containerTargetElement = isSelectedNode
    ? targetElement
    : parsedMeta?.elements["section"]
      ? "section"
      : parsedMeta?.elements["root"]
        ? "root"
        : targetElement;
  const previewStyle = useCallback(
    (styles: Record<string, string>) =>
      onPreviewSelectionStyle?.(styles, targetElement),
    [onPreviewSelectionStyle, targetElement],
  );
  const previewContainerStyle = useCallback(
    (styles: Record<string, string>) =>
      onPreviewSelectionStyle?.(styles, containerTargetElement),
    [containerTargetElement, onPreviewSelectionStyle],
  );

  const resolveCommittedInstanceStyleTarget = useCallback(():
    ThemeInstanceStyleTarget | undefined => {
    if (!activeFieldPath || !activeRepeatedItemPath) return undefined;
    const currentItem = getFieldPathValue(
      localPropsRef.current,
      activeRepeatedItemPath,
    );
    const existingId =
      currentItem &&
      typeof currentItem === "object" &&
      typeof (currentItem as Record<string, unknown>).id === "string"
        ? ((currentItem as Record<string, unknown>).id as string)
        : null;
    const itemId = existingId || createMorphItemId();
    if (!existingId) {
      const next = setFieldPathValue(
        localPropsRef.current,
        activeRepeatedItemPath + ".id",
        itemId,
      );
      localPropsRef.current = next;
      setLocalProps(next);
      onPropsChange(next, {
        inputFieldPath: activeRepeatedItemPath + ".id",
        selectionFieldPath: activeFieldPath,
      });
    }
    return { sectionId: section.id, fieldPath: activeFieldPath, itemId };
  }, [activeFieldPath, activeRepeatedItemPath, onPropsChange, section.id]);

  const patchStyle = useCallback(
    (
      updater: (prevClasses: string) => string,
      optimistic?: Record<string, string | number>,
    ) => {
      if (!componentPath || sourceStyleLocked) return;
      const revision = onUpdateThemeFileStyle?.(
        componentPath,
        targetElement,
        updater,
        resolveCommittedInstanceStyleTarget(),
      );
      if (optimistic) {
        optimisticStyleRef.current = {
          key: section.id + ":" + targetElement + ":" + activeViewport,
          revision:
            typeof revision === "number"
              ? revision
              : activeComputedStyleRevision + 1,
          values: { ...optimisticStyleRef.current.values, ...optimistic },
        };
      }
    },
    [
      activeComputedStyleRevision,
      activeViewport,
      componentPath,
      onUpdateThemeFileStyle,
      resolveCommittedInstanceStyleTarget,
      section.id,
      sourceStyleLocked,
      targetElement,
    ],
  );

  const patchContainerStyle = useCallback(
    (
      updater: (prevClasses: string) => string,
      optimistic?: Record<string, string | number>,
    ) => {
      if (!componentPath || sourceStyleLocked) return;
      const revision = onUpdateThemeFileStyle?.(
        componentPath,
        containerTargetElement,
        updater,
        resolveCommittedInstanceStyleTarget(),
      );
      if (optimistic) {
        optimisticStyleRef.current = {
          key: section.id + ":" + containerTargetElement + ":" + activeViewport,
          revision:
            typeof revision === "number"
              ? revision
              : activeComputedStyleRevision + 1,
          values: { ...optimisticStyleRef.current.values, ...optimistic },
        };
      }
    },
    [
      componentPath,
      activeComputedStyleRevision,
      activeViewport,
      containerTargetElement,
      onUpdateThemeFileStyle,
      resolveCommittedInstanceStyleTarget,
      sourceStyleLocked,
      section.id,
    ],
  );

  const commitContainerProperty = useCallback(
    (
      property: PatchTailwindOptions["property"],
      utility: string,
      optimisticKey: string,
      optimisticValue: string | number,
    ) => {
      patchContainerStyle(
        (previous) =>
          patchTailwindClasses(previous, { property, value: utility }),
        { [optimisticKey]: optimisticValue },
      );
    },
    [patchContainerStyle, patchTailwindClasses],
  );

  const handleFieldChange = useCallback(
    (field: string, value: unknown, options?: InspectorPropsChangeOptions) => {
      if (contentBlockedRef.current || documentWritesRefusedRef.current) return;
      const currentProps = localPropsRef.current;
      const descendantPath = selection?.descendantFields?.find(
        (binding) =>
          binding.fieldKey === field &&
          (binding.sectionId === null || binding.sectionId === section.id),
      )?.fieldPath;
      const targetPath = activeFieldPath?.endsWith("." + field)
        ? activeFieldPath
        : descendantPath;
      const next = toStorableContentProps(
        targetPath
          ? setFieldPathValue(currentProps, targetPath, value)
          : { ...currentProps, [field]: value },
      );
      noteInputOn(targetPath ?? field);
      localPropsRef.current = next;
      setLocalProps(next);
      onPropsChange(next, { ...options, inputFieldPath: targetPath ?? field });
    },
    [
      activeFieldPath,
      noteInputOn,
      onPropsChange,
      section.id,
      selection?.descendantFields,
    ],
  );
  /**
   * The props a list write starts from: the stored props, plus — for a list
   * the Document has no value for yet — the rows the panel draws for it.
   *
   * Those rows are the component's declared defaults; nothing holds them, so
   * a write built from the stored props alone would send a list without them.
   * They are given their ids as shown, before the write touches them: an id is
   * derived partly from the row's content, so deriving it afterwards would
   * name a different row than the one acted on. Done once — from here on the
   * list is the author's copy, and later input, a retry or the send never
   * derives an id again. The panel passes the rows it drew, which already
   * carry these ids (see `identifyUnstoredListRows` where the list is
   * rendered), so this keeps them as they are; it derives only for a seed
   * drawn without.
   */
  const seedUnstoredList = useCallback(
    (
      current: Record<string, unknown>,
      seed: { key: string; value: unknown } | undefined,
    ): Record<string, unknown> =>
      seed && current[seed.key] === undefined
        ? {
            ...current,
            [seed.key]: rowIdTemplateId
              ? identifyUnstoredListRows(seed.key, seed.value, {
                  templateId: rowIdTemplateId,
                  sectionId: section.id,
                })
              : seed.value,
          }
        : current,
    [rowIdTemplateId, section.id],
  );

  /**
   * Applies a row mutation to the whole repeated field at once.
   *
   * Rows are written as one value rather than path by path: adding or removing
   * shifts every index after it, so a per-path write would address the wrong
   * rows the moment the list changed length.
   */
  const mutateArrayRows = useCallback(
    (
      mutate: (
        props: Record<string, unknown>,
      ) => ReturnType<typeof addArrayRowAtFieldPath<Record<string, unknown>>>,
      /**
       * The list as the panel is showing it. Adding to or removing from a
       * list the Document does not store yet starts from these rows, so the
       * declared defaults are kept and the index pressed is the row drawn.
       */
      seed: { key: string; value: unknown } | undefined,
      /**
       * The top-level list being written, e.g. `items`. Required so that a
       * caller cannot skip moving the list's rebase baseline.
       */
      listKey: string,
    ) => {
      if (documentWritesRefusedRef.current) return;
      // D2: an Astro list action leaves only while the page's acknowledged
      // basis proves a write for the section now (the shell's own proof).
      if (astroParityRef.current && !astroParityRef.current.listActionAllowed()) {
        toast.warning(ASTRO_LIST_ACTION_HELD_MESSAGE, {
          id: "astro-list-action-held",
        });
        return;
      }
      // Built from the rows the panel shows, and sent whole on the current
      // basis: shown behind the accepted copy (opened from an older copy
      // while a write was answered but not yet rendered), it would bring
      // back what that write changed. Refused instead, and not rebuilt on
      // the accepted list: the row pressed was one the author saw.
      const behind = listBehindAcceptedRef.current?.(
        listKey,
        localPropsRef.current[listKey],
      );
      if (behind) {
        adoptAcceptedValue(listKey, behind.accepted);
        toast.warning(LIST_BEHIND_MESSAGE, { id: "list-behind-accepted" });
        return;
      }
      const result = mutate(seedUnstoredList(localPropsRef.current, seed));
      if (!result.editable) {
        const message =
          result.reason === "max-rows"
            ? "This list is already at its maximum number of entries."
            : result.reason === "min-rows"
              ? "This list requires at least one more entry than that."
              : "That entry could not be changed.";
        toast.warning(message);
        return;
      }
      const next = toStorableContentProps(result.value);
      noteInputOn(listKey);
      localPropsRef.current = next;
      setLocalProps(next);
      // A row selected without an id: the row itself is refused and its list
      // is offered instead. A write to that list names the list as its input
      // and the selection's own path as the key of its source proof — the
      // generation captured when that row was selected. The path is only
      // ever that key, never where anything is written. Any other list in
      // this state names nothing, and is refused as before.
      const selectionPath = selection?.fieldPath ?? null;
      const options =
        unconfirmedRowListKey !== null
          ? listKey === unconfirmedRowListKey &&
            selection?.sectionId === section.id &&
            selectionPath !== null &&
            selectionPath.split(".")[0] === unconfirmedRowListKey
            ? {
                inputFieldPath: unconfirmedRowListKey,
                selectionFieldPath: selectionPath,
              }
            : {}
          : {
              inputFieldPath: activeFieldPath?.split(".")[0],
              selectionFieldPath: activeFieldPath ?? undefined,
            };
      onPropsChange(next, {
        ...options,
        // D2 row 26: an Astro list action names its list as the input. A
        // reorder keeps the list's length, so without it the change would
        // be staged leaf by leaf (every field of both moved rows) instead
        // of as the one structural change it is, and be refused; the same
        // staging as Start's canvas reorder (`inputPath: listPath`).
        ...(astroParityRef.current ? { inputFieldPath: listKey } : {}),
        listActionPath: listKey,
      });
    },
    [
      activeFieldPath,
      adoptAcceptedValue,
      noteInputOn,
      onPropsChange,
      section.id,
      seedUnstoredList,
      selection?.fieldPath,
      selection?.sectionId,
      unconfirmedRowListKey,
    ],
  );

  const handleNestedFieldChange = useCallback(
    (
      path: string,
      value: unknown,
      /**
       * The whole field as the panel is showing it, for a field the Document
       * has no value for yet.
       *
       * Every content write sends the entire props object, so writing one row
       * of a list that is not stored would send a list containing only that
       * row — the other rows are on screen because the component declares them
       * as defaults, not because anything holds them. Editing the first menu
       * entry would then delete the rest.
       */
      seed?: { key: string; value: unknown },
      options?: InspectorPropsChangeOptions,
    ) => {
      if (contentBlockedRef.current || documentWritesRefusedRef.current) return;
      const current = localPropsRef.current;
      // Nothing changed: the defaults stay the component's, unstored.
      if (
        seed &&
        current[seed.key] === undefined &&
        sameContent(getFieldPathValue({ [seed.key]: seed.value }, path), value)
      )
        return;
      const base = seedUnstoredList(current, seed);
      const next = toStorableContentProps(setFieldPathValue(base, path, value));
      noteInputOn(path);
      localPropsRef.current = next;
      setLocalProps(next);
      onPropsChange(next, { ...options, inputFieldPath: path });
    },
    [noteInputOn, onPropsChange, seedUnstoredList],
  );

  /**
   * A built-in text input's value, staged as it is typed and once more, as
   * a final commit, when the input is left. Equal to what the panel shows:
   * nothing to stage. Equal to the text the input showed when the author
   * entered it, before this focus staged anything: nothing was typed, and a
   * newer stored value read meanwhile is not something to write back over.
   * Once this focus has staged an edit, every value is staged, a return to
   * the entry text included (A -> B -> A ends at A).
   */
  const stageTextFieldValue = useCallback(
    (
      displayedValue: unknown,
      nextValue: string,
      stage: (value: string) => void,
    ) => {
      if (nextValue === String(displayedValue ?? "")) return;
      const focus = contentFocusRef.current;
      if (focus && !focus.stagedThisFocus && focus.value === nextValue) return;
      if (focus) focus.stagedThisFocus = true;
      stage(nextValue);
    },
    [],
  );
  const handleTextFieldBlur = useCallback(
    (field: string, displayedValue: unknown, nextValue: string) =>
      stageTextFieldValue(displayedValue, nextValue, (value) =>
        handleFieldChange(field, value),
      ),
    [handleFieldChange, stageTextFieldValue],
  );
  /**
   * Typing in a built-in text input: shown on the canvas as typed, and, for a
   * Document-backed field, staged as declared content fields are (the
   * shell's per-section debounce batches the keystrokes). The canvas shows
   * the input from the preview call, so the staging posts no section props
   * of its own (`skipPreviewSync`). Blur stays the final commit. A field
   * whose value is the component's source default (`contentStore` `source`)
   * is not staged as typed: that write rewrites a shared default, so half a
   * word must never reach it; it is committed on blur only.
   */
  const handleTextFieldInput = (
    field: string,
    fieldPath: string | null,
    displayedValue: unknown,
    nextValue: string,
    stage: (value: string, options: InspectorPropsChangeOptions) => void = (
      value,
      options,
    ) => handleFieldChange(field, value, options),
  ) => {
    onPreviewSelectionField?.(section.id, field, fieldPath, nextValue);
    if (contentStore !== "document") return;
    stageTextFieldValue(displayedValue, nextValue, (value) =>
      stage(value, { skipPreviewSync: true }),
    );
  };

  const actionLabelInput = (
    <Input
      key={contentFieldInputKey("actionLabel")}
      defaultValue={String(selectedFieldValue("actionLabel") ?? "")}
      onInput={(e) =>
        handleTextFieldInput(
          "actionLabel",
          nestedFieldPath("actionLabel"),
          selectedFieldValue("actionLabel"),
          e.currentTarget.value,
        )
      }
      onBlur={(e) =>
        handleTextFieldBlur(
          "actionLabel",
          selectedFieldValue("actionLabel"),
          e.currentTarget.value,
        )
      }
      disabled={disabled}
      placeholder="Button text"
      className="h-7 text-xs"
    />
  );

  return (
    <div
      className="min-w-0 space-y-3 p-3 text-xs"
      onFocus={handleContentFocus}
      onBlur={handleContentBlur}
      // Before the input a press leaves blurs: the copy it was made on.
      onPointerDownCapture={capturePressBasis}
    >
      {/* Component Header & Code Bridge. An Astro section has its own
          header and jump to Code above this panel. */}
      {isAstroParity ? null : (
      <div className="space-y-2 rounded-xl border bg-muted/40 p-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Paintbrush className="size-3.5" />
            </span>
            <div>
              <h4 className="font-semibold text-foreground text-xs leading-none capitalize">
                {(isSelectedNode ? selectedKind : section.type).replace(
                  /-/g,
                  " ",
                )}
              </h4>
              <p className="text-[10px] text-muted-foreground mt-0.5 font-mono">
                {section.id.slice(0, 16)}...
              </p>
            </div>
          </div>
          {componentPath && sharedLayoutPaths?.has(componentPath) ? (
            <span
              className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium text-foreground"
              title={
                sectionTemplatePaths?.has(componentPath)
                  ? SECTION_TEMPLATE_HINT
                  : SHARED_LAYOUT_HINT
              }
            >
              {sectionTemplatePaths?.has(componentPath)
                ? SECTION_TEMPLATE_LABEL
                : GLOBAL_LAYOUT_LABEL}
            </span>
          ) : null}
        </div>

        {/* Jump to Source Code Bridge */}
        <div className="pt-2 border-t flex items-center gap-2">
          {componentPath ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 w-full gap-1.5 text-xs font-medium justify-start"
              onClick={jumpToSelectedSource}
              title={`Open ${componentPath} in Monaco Code Editor`}
            >
              <Code2 className="size-3.5 text-primary shrink-0" />
              <span className="truncate">Edit in Code ({targetElement})</span>
              <span className="ml-auto font-mono text-[10px] text-muted-foreground truncate max-w-28">
                {componentPath.split("/").pop()}
              </span>
            </Button>
          ) : missingComponentPath ? (
            <div
              className="w-full flex items-center justify-between gap-2 rounded-md border border-dashed border-destructive/40 px-2 py-1 text-[11px] text-destructive"
              title={`${missingComponentPath} is not in this Theme, so the section cannot render.`}
            >
              <span className="min-w-0 truncate">
                Missing{" "}
                <span className="font-mono">
                  {missingComponentPath.split("/").pop()}
                </span>
              </span>
              <span className="shrink-0 font-mono text-[10px] bg-destructive/10 px-1.5 py-0.5 rounded">
                Cannot render
              </span>
            </div>
          ) : (
            <div className="w-full flex items-center justify-between rounded-md border border-dashed px-2 py-1 text-[11px] text-muted-foreground">
              <span>Section has no source file</span>
              <span className="font-mono text-[10px] bg-muted px-1.5 py-0.5 rounded">
                CMS-only
              </span>
            </div>
          )}
        </div>
      </div>
      )}

      {/* Syntax Error Alert */}
      {hasSyntaxError && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive flex items-start gap-2.5 shadow-xs">
          <AlertTriangle className="size-4 shrink-0 mt-0.5 text-destructive" />
          <div className="space-y-1">
            <div className="font-semibold text-xs leading-none">
              TSX Syntax Errors in Source
            </div>
            <p className="text-[11px] opacity-90 leading-relaxed">
              {componentPath?.split("/").pop()} contains syntax errors. Visual
              style patching is paused until syntax is resolved in Code mode.
            </p>
          </div>
        </div>
      )}

      {/* Section library template banner */}
      {!hasSyntaxError && isSectionTemplateSource && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5 shadow-xs">
          <Code2 className="size-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div className="space-y-1">
            <div className="font-semibold text-xs leading-none">
              {SECTION_TEMPLATE_LABEL}
            </div>
            <p className="text-[11px] opacity-90 leading-relaxed">
              {componentPath?.split("/").pop()} is section library source, so
              styling it here would change what every later Add section copies.
              Right-click the section in the tree and choose{" "}
              <strong>Create page copy</strong> to style it on this page only.
            </p>
          </div>
        </div>
      )}

      {/* Dynamic ClassName (Code-controlled) Banner */}
      {!hasSyntaxError &&
        !isSectionTemplateSource &&
        isDynamicClassName &&
        !instanceExpressionEditable && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5 shadow-xs">
            <Code2 className="size-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <div className="space-y-1">
              <div className="font-semibold text-xs leading-none">
                Code-Controlled ClassName ({targetElement})
              </div>
              <p className="text-[11px] opacity-90 leading-relaxed">
                This element uses a dynamic expression (e.g.{" "}
                <code>cn(...)</code>
                ). Direct style patching is disabled to protect component logic.
              </p>
              {componentPath ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="mt-1 h-6 gap-1.5 border-amber-500/40 bg-background/60 text-[11px] text-amber-900 hover:bg-background dark:text-amber-100"
                  onClick={jumpToSelectedSource}
                  disabled={disabled}
                >
                  <Code2 className="size-3" />
                  Open source in Code
                </Button>
              ) : null}
            </div>
          </div>
        )}

      {/* Advanced source classes */}
      {view === "styles" && visibleModules.has("source-style") && (
        <InspectorGroup
          title={`Tailwind CSS Classes · ${tailwindClassCount}`}
          icon={<Code2 className="size-3.5" />}
          expanded={sectionsExpanded.tailwind}
          onToggle={() => toggleSection("tailwind")}
        >
          <div className="space-y-2">
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              {isDomOnlyNestedTarget
                ? "Tailwind utility classes read from the selected rendered component. This DOM-only target has no editable source."
                : targetElementMeta
                  ? "Direct Tailwind utility classes applied to the selected source component."
                  : "Direct Tailwind utility classes applied to this section container."}
            </p>
            <TailwindClassTokenInput
              value={effectiveRawClassName}
              onValueChange={(nextClasses) => {
                if (sourceStyleLocked) return;
                if (componentPath) {
                  patchStyle(() => nextClasses);
                } else {
                  handleFieldChange("className", nextClasses);
                }
              }}
              disabled={disabled || sourceStyleLocked}
              placeholder="e.g. py-24 bg-stone-900"
            />
          </div>
        </InspectorGroup>
      )}

      {view === "content" && unwritableContentFields.length > 0 ? (
        <div className="rounded-xl border border-dashed p-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {unwritableContentFields
              .map(([fieldKey, definition]) => definition.label ?? fieldKey)
              .join(", ")}{" "}
            {unwritableContentFields.length === 1 ? "is" : "are"} edited in
            code. This component is not part of a page's stored content, so only
            its plain text fields can be saved here.
          </p>
        </div>
      ) : null}

      {view === "content" &&
      !contentWritesBlocked &&
      codeControlledFields.length > 0 ? (
        <div className="space-y-2">
          {codeControlledFields.map(({ fieldKey, label, reason }) => (
            <div
              key={fieldKey}
              data-slot="inspector-code-controlled-field"
              data-field-key={fieldKey}
              data-reason={reason}
              className="rounded-xl border border-dashed p-3"
            >
              <p className="text-xs font-medium capitalize">{label}</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                Controlled by code. {describeSourceDefaultRefusal(reason)}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      {view === "content" && contentBlockedReason ? (
        <div
          data-slot="inspector-content-unavailable"
          className="rounded-xl border border-dashed p-3"
        >
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {CONTENT_BLOCKED_MESSAGES[contentBlockedReason]}
          </p>
        </div>
      ) : null}

      {view === "content" &&
      contentBindingState !== null &&
      contentBindingState !== "cms-field" &&
      contentBindingState !== "code-default" ? (
        <div
          data-testid="inspector-content-binding-state"
          data-binding-state={contentBindingState}
          className="rounded-xl border border-dashed p-3"
          role="status"
        >
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {CONTENT_BINDING_STATE_MESSAGES[contentBindingState]}
          </p>
        </div>
      ) : null}

      {view === "content" && !contentWritesBlocked && textPromotion ? (
        <EditorCodeTextNotice
          key={`${componentPath}:${textPromotionTargetKey}`}
          analysis={textPromotion}
          sectionId={section.id}
          componentSourcePath={componentPath ?? undefined}
          targetKey={textPromotionTargetKey ?? undefined}
          onPromote={disabled ? undefined : onPromoteText}
          onCreatePageCopy={onCreatePageCopy}
        />
      ) : null}

      {view === "content" && contentFieldsSetInCode.length > 0 ? (
        <div
          data-slot="inspector-code-set-fields"
          className="rounded-xl border border-dashed p-3"
        >
          <p className="text-xs font-medium">Set in code on this page</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
            {contentFieldsSetInCode.map(([fieldKey, definition]) => (
              <li key={fieldKey}>
                {definition.label ?? fieldKey.replace(/[-_]/g, " ")}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {propsSetInCode === "any"
              ? "This page's code spreads other values after this section's content, and those can replace any of its fields, so the page may not show what is stored. "
              : "This page's code passes its own value for these fields after this section's content, so the page shows the code's value, not the stored one. "}
            Edit them in Code; the other fields here are stored as usual.
          </p>
        </div>
      ) : null}

      {view === "content"
        ? // A list both writers changed keeps its own discard even when this
          // selection draws no card for it (writing is blocked here, or the
          // selected element does not reach the list): the shell named that
          // control as the way out, so it is here whenever the section is
          // (Task 41 R2-2).
          Object.entries(listWriteStatuses ?? {})
            .filter(
              ([fieldKey, status]) =>
                status.conflict &&
                ownListDiscardLabel(fieldKey) !== null &&
                !(
                  !contentWritesBlocked &&
                  hasEditableContent &&
                  (visibleModules.has("content") ||
                    visibleModules.has("media")) &&
                  // A collapsed group draws no card (R3-3).
                  sectionsExpanded.content &&
                  declaredFieldKeysRendered.has(fieldKey)
                ),
            )
            .map(([fieldKey]) => (
              <div key={`held-list:${fieldKey}`}>
                {renderListWriteNotice(fieldKey)}
              </div>
            ))
        : null}

      {view === "content" &&
      !contentWritesBlocked &&
      !hasEditableContent &&
      contentFieldsSetInCode.length === 0 &&
      !textPromotion ? (
        <div className="rounded-xl border border-dashed p-4 text-center">
          <p className="text-xs text-muted-foreground">
            This element has no editable content.
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Text, images and links declared by the component appear here. Use
            Styles to change how this element looks.
          </p>
        </div>
      ) : null}

      {/* 1. Content & Text Fields */}
      {view === "content" &&
        !contentWritesBlocked &&
        hasEditableContent &&
        (visibleModules.has("content") || visibleModules.has("media")) && (
          <InspectorGroup
            title="Content & Fields"
            icon={<Sliders className="size-3.5" />}
            expanded={sectionsExpanded.content}
            onToggle={() => toggleSection("content")}
          >
            <div
              key={`${contentResourceKey}:${resetEpoch}:${inlineCommitEpoch}`}
              className="w-full min-w-0 space-y-3"
            >
              {orderContentBlocks(
                [
                  ...declaredContentFields
                    .filter(([fieldKey]) =>
                      declaredFieldKeysRendered.has(fieldKey),
                    )
                    .map(([fieldKey, definition]) => ({
                      key: fieldKey,
                      node: ((): React.ReactNode => {
                        const value = contentFieldDisplayValue(fieldKey);
                        const label =
                          definition.label ?? fieldKey.replace(/[-_]/g, " ");
                        const previewAndCommitTextValue = (
                          nextValue: string,
                        ) => {
                          onPreviewSelectionField?.(
                            section.id,
                            fieldKey,
                            nestedFieldPath(fieldKey),
                            nextValue,
                          );
                          handleFieldChange(fieldKey, nextValue, {
                            skipPreviewSync: true,
                          });
                        };

                        if (
                          definition.type === "image" ||
                          definition.type === "video"
                        ) {
                          return (
                            <EditorMediaField
                              key={fieldKey}
                              label={label}
                              description={definition.description}
                              mediaType={definition.type}
                              value={value}
                              allowExternal={definition.allowExternal !== false}
                              allowAsset={definition.allowAsset !== false}
                              disabled={disabled}
                              isFocused={activeFieldKey === fieldKey}
                              onChange={(next) =>
                                handleFieldChange(fieldKey, next)
                              }
                            />
                          );
                        }

                        if (definition.type === "array") {
                          // A selected row's marker points inside the list, so
                          // resolving the list the same way would address
                          // `navItems.1.navItems` and read nothing. The list is
                          // the container of the selection, not a sibling of it.
                          const listValue =
                            selectedArrayRow?.fieldKey === fieldKey
                              ? (props[fieldKey] ?? value)
                              : value;
                          const declaredRows: Record<string, unknown>[] =
                            Array.isArray(listValue)
                              ? (listValue as Record<string, unknown>[])
                              : [];
                          // A list nothing stores yet is drawn with the ids
                          // its first edit will store. Its rows are the
                          // component's defaults, which carry none, and a card
                          // keyed by position would be replaced — with the
                          // input the author is typing in — the moment that
                          // edit gave the row its id. Derived from the
                          // defaults as declared, the same input the first
                          // edit seeds from (it is handed these very rows), so
                          // the key holds through it; nothing is written by
                          // drawing them. A stored list keeps the ids it has.
                          const rows: Record<string, unknown>[] =
                            rowIdTemplateId && props[fieldKey] === undefined
                              ? (identifyUnstoredListRows(
                                  fieldKey,
                                  declaredRows,
                                  {
                                    templateId: rowIdTemplateId,
                                    sectionId: section.id,
                                  },
                                ) as Record<string, unknown>[])
                              : declaredRows;
                          const resolvedRowFields = arrayRowFields(definition);
                          // A list whose row shape never resolved is shown as such
                          // rather than as an empty list: the difference is whether the
                          // Theme is misdeclared or simply has no entries yet.
                          if (!resolvedRowFields) {
                            return (
                              <p
                                key={fieldKey}
                                className={cn(
                                  inspectorFieldHintClassName,
                                  "leading-relaxed",
                                )}
                              >
                                {label} cannot be edited: its row component
                                could not be resolved.
                              </p>
                            );
                          }
                          const rowFields = Object.entries(resolvedRowFields);
                          const minRows = definition.minRows ?? 0;
                          const maxRows =
                            definition.maxRows ?? MAX_ARRAY_CONTENT_FIELD_ROWS;
                          // Selecting one entry on the canvas asks about that
                          // entry. Listing every sibling beside it would make
                          // the panel answer a question nobody asked, and the
                          // controls for two rows read identically.
                          const scopedRowIndex =
                            selectedArrayRow?.fieldKey === fieldKey
                              ? selectedArrayRow.index
                              : null;
                          const visibleRows = rows
                            .map((row, index) => ({ row, index }))
                            .filter(
                              ({ index }) =>
                                scopedRowIndex === null ||
                                index === scopedRowIndex,
                            );
                          // The list as shown, which for a field the Document
                          // has no value for is the component's own declared
                          // entries. Editing one row must carry the others.
                          const rowSeed = { key: fieldKey, value: rows };
                          return (
                            <div key={fieldKey} className="space-y-2">
                              <div className="flex items-center justify-between">
                                <span
                                  className={cn(
                                    inspectorFieldLabelClassName,
                                    "text-muted-foreground capitalize",
                                  )}
                                >
                                  {label}
                                </span>
                                <span className={inspectorFieldHintClassName}>
                                  {scopedRowIndex === null
                                    ? rows.length
                                    : `${scopedRowIndex + 1} / ${rows.length}`}
                                </span>
                              </div>
                              {rows.length === 0 ? (
                                <p
                                  className={cn(
                                    inspectorFieldHintClassName,
                                    "leading-relaxed",
                                  )}
                                >
                                  No entries yet.
                                </p>
                              ) : null}
                              {renderListWriteNotice(fieldKey)}
                              {visibleRows.map(({ row, index }) => (
                                <div
                                  key={
                                    typeof row?.id === "string"
                                      ? row.id
                                      : `${fieldKey}-${index}`
                                  }
                                  className={cn(
                                    inspectorContentCardClassName,
                                    "bg-muted/30",
                                  )}
                                >
                                  <div className="flex items-center justify-between">
                                    <p
                                      className={cn(
                                        inspectorFieldHintClassName,
                                        "font-mono",
                                      )}
                                    >
                                      {index + 1}
                                    </p>
                                    {isAstroParity ? (
                                      // D2 row 26: an Astro page has no
                                      // canvas reorder, so the order is
                                      // changed here. The same whole-list
                                      // write as Add and Remove.
                                      <span className="ml-auto mr-2 flex items-center gap-2">
                                        {(
                                          [
                                            ["Move up", index - 1],
                                            ["Move down", index + 1],
                                          ] as const
                                        ).map(([name, target]) => (
                                          <button
                                            key={name}
                                            type="button"
                                            disabled={
                                              disabled ||
                                              target < 0 ||
                                              target >= rows.length
                                            }
                                            onClick={() =>
                                              mutateArrayRows(
                                                (current) => {
                                                  const swapped =
                                                    swapArrayItemsAtFieldPaths(
                                                      current,
                                                      `${fieldKey}.${index}`,
                                                      `${fieldKey}.${target}`,
                                                    );
                                                  return swapped.editable
                                                    ? {
                                                        editable: true,
                                                        value: swapped.value,
                                                        itemId: "",
                                                      }
                                                    : {
                                                        editable: false,
                                                        value: swapped.value,
                                                        reason:
                                                          "index-out-of-range",
                                                      };
                                                },
                                                rowSeed,
                                                fieldKey,
                                              )
                                            }
                                            className="text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-40"
                                          >
                                            {name}
                                          </button>
                                        ))}
                                      </span>
                                    ) : null}
                                    <button
                                      type="button"
                                      disabled={
                                        disabled || rows.length <= minRows
                                      }
                                      onClick={() =>
                                        mutateArrayRows(
                                          (current) =>
                                            removeArrayRowAtFieldPath(
                                              current,
                                              `${fieldKey}.${index}`,
                                              definition,
                                            ),
                                          rowSeed,
                                          fieldKey,
                                        )
                                      }
                                      className="text-[11px] text-muted-foreground hover:text-destructive disabled:opacity-40"
                                    >
                                      Remove
                                    </button>
                                  </div>
                                  {rowFields.map(([rowKey, rowDefinition]) => {
                                    const rowLabel =
                                      rowDefinition.label ??
                                      rowKey.replace(/[-_]/g, " ");
                                    // Brings its own header and several controls, so it
                                    // replaces the single-control row rather than
                                    // sitting inside it.
                                    if (rowDefinition.type === "link") {
                                      return (
                                        <InspectorLinkField
                                          key={rowKey}
                                          label={rowLabel}
                                          description={
                                            rowDefinition.description
                                          }
                                          value={normalizeThemeLinkValue(
                                            row?.[rowKey],
                                          )}
                                          pages={internalLinkPages}
                                          binding={resolveThemeLinkBinding(
                                            componentFile?.content,
                                            rowKey,
                                          )}
                                          onSwitchBinding={
                                            componentPath &&
                                            onSwitchThemeLinkElement
                                              ? (target) =>
                                                  void onSwitchThemeLinkElement(
                                                    componentPath,
                                                    rowKey,
                                                    target,
                                                  )
                                              : undefined
                                          }
                                          disabled={disabled}
                                          onChange={(next) =>
                                            handleNestedFieldChange(
                                              `${fieldKey}.${index}.${rowKey}`,
                                              next,
                                              rowSeed,
                                            )
                                          }
                                        />
                                      );
                                    }
                                    if (
                                      rowDefinition.type === "image" ||
                                      rowDefinition.type === "video"
                                    ) {
                                      const usesGroupedImage =
                                        rowDefinition.type === "image" &&
                                        rowKey === "image";
                                      const groupedImage = usesGroupedImage
                                        ? normalizeThemeImageValue(
                                            row?.[rowKey],
                                          )
                                        : null;
                                      const rowMediaValue = usesGroupedImage
                                        ? groupedImage?.src
                                        : row?.[rowKey];
                                      const rowImagePath = `${fieldKey}.${index}.${rowKey}`;
                                      return (
                                        <EditorMediaField
                                          key={rowKey}
                                          label={rowLabel}
                                          description={
                                            rowDefinition.description
                                          }
                                          mediaType={rowDefinition.type}
                                          value={rowMediaValue}
                                          altText={
                                            usesGroupedImage
                                              ? groupedImage?.alt
                                              : undefined
                                          }
                                          onAltPreview={
                                            usesGroupedImage
                                              ? (next) =>
                                                  onPreviewSelectionField?.(
                                                    section.id,
                                                    rowKey,
                                                    `${rowImagePath}.alt`,
                                                    next,
                                                  )
                                              : undefined
                                          }
                                          onAltChange={
                                            usesGroupedImage
                                              ? (next) =>
                                                  handleNestedFieldChange(
                                                    rowImagePath,
                                                    {
                                                      src:
                                                        groupedImage?.src ?? "",
                                                      alt: next,
                                                    },
                                                    rowSeed,
                                                  )
                                              : undefined
                                          }
                                          allowExternal={
                                            rowDefinition.allowExternal !==
                                            false
                                          }
                                          allowAsset={
                                            rowDefinition.allowAsset !== false
                                          }
                                          disabled={disabled}
                                          onChange={(next) =>
                                            handleNestedFieldChange(
                                              rowImagePath,
                                              usesGroupedImage
                                                ? withThemeImageSource(
                                                    row?.[rowKey],
                                                    next,
                                                  )
                                                : next,
                                              rowSeed,
                                            )
                                          }
                                        />
                                      );
                                    }
                                    if (
                                      astroParity?.positionFields[fieldKey] ===
                                      rowKey
                                    ) {
                                      // D2 row 27: the row field an image in
                                      // this list provably reads its
                                      // `objectPosition` from (Core's proof
                                      // on the component). Shown as stored,
                                      // never normalized.
                                      const storedPosition = row?.[rowKey];
                                      const position =
                                        typeof storedPosition === "string" &&
                                        storedPosition !== ""
                                          ? storedPosition
                                          : "center";
                                      const isChoice = (
                                        IMAGE_POSITION_OPTIONS as readonly string[]
                                      ).includes(position);
                                      return (
                                        <InspectorSelectControl
                                          key={rowKey}
                                          label={rowLabel}
                                          ariaLabel="Object position"
                                          value={position}
                                          options={
                                            isChoice
                                              ? IMAGE_POSITION_OPTIONS
                                              : [
                                                  position,
                                                  ...IMAGE_POSITION_OPTIONS,
                                                ]
                                          }
                                          formatOption={(value) =>
                                            (
                                              IMAGE_POSITION_OPTIONS as readonly string[]
                                            ).includes(value)
                                              ? value.charAt(0).toUpperCase() +
                                                value.slice(1)
                                              : `Custom (${value})`
                                          }
                                          onValueChange={(value) => {
                                            if (value === position) return;
                                            handleNestedFieldChange(
                                              `${fieldKey}.${index}.${rowKey}`,
                                              value,
                                              rowSeed,
                                            );
                                          }}
                                          disabled={disabled}
                                        />
                                      );
                                    }
                                    return (
                                      <InspectorField
                                        key={rowKey}
                                        label={rowLabel}
                                      >
                                        {rowDefinition.type === "textarea" ? (
                                          <Textarea
                                            key={contentFieldInputKey(
                                              rowKey,
                                              fieldKey,
                                            )}
                                            defaultValue={String(
                                              row?.[rowKey] ?? "",
                                            )}
                                            maxLength={rowDefinition.maxLength}
                                            onInput={(event) =>
                                              handleNestedFieldChange(
                                                `${fieldKey}.${index}.${rowKey}`,
                                                event.currentTarget.value,
                                                rowSeed,
                                              )
                                            }
                                            disabled={disabled}
                                            className="min-h-16 text-xs"
                                          />
                                        ) : (
                                          <Input
                                            key={contentFieldInputKey(
                                              rowKey,
                                              fieldKey,
                                            )}
                                            type={
                                              rowDefinition.type === "url"
                                                ? "url"
                                                : rowDefinition.type ===
                                                    "number"
                                                  ? "number"
                                                  : "text"
                                            }
                                            defaultValue={String(
                                              row?.[rowKey] ?? "",
                                            )}
                                            maxLength={
                                              rowDefinition.type === "text" ||
                                              rowDefinition.type === "url"
                                                ? rowDefinition.maxLength
                                                : undefined
                                            }
                                            onInput={(event) =>
                                              handleNestedFieldChange(
                                                `${fieldKey}.${index}.${rowKey}`,
                                                rowDefinition.type === "number"
                                                  ? Number(
                                                      event.currentTarget.value,
                                                    )
                                                  : event.currentTarget.value,
                                                rowSeed,
                                              )
                                            }
                                            disabled={disabled}
                                            className={cn(
                                              "h-7 text-xs",
                                              rowDefinition.type === "url" &&
                                                "font-mono",
                                            )}
                                          />
                                        )}
                                      </InspectorField>
                                    );
                                  })}
                                </div>
                              ))}
                              {scopedRowIndex === null ? (
                                <button
                                  type="button"
                                  disabled={disabled || rows.length >= maxRows}
                                  onClick={() =>
                                    mutateArrayRows(
                                      (current) =>
                                        addArrayRowAtFieldPath(
                                          current,
                                          fieldKey,
                                          definition,
                                          {
                                            createId: createMorphItemId,
                                          },
                                        ),
                                      rowSeed,
                                      fieldKey,
                                    )
                                  }
                                  className="w-full rounded-lg border border-dashed py-1.5 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-40"
                                >
                                  Add entry
                                </button>
                              ) : null}
                              {definition.description ? (
                                <p
                                  className={cn(
                                    inspectorFieldHintClassName,
                                    "leading-relaxed",
                                  )}
                                >
                                  {definition.description}
                                </p>
                              ) : null}
                            </div>
                          );
                        }

                        if (definition.type === "boolean") {
                          return (
                            <InspectorSelectControl
                              key={fieldKey}
                              label={label}
                              ariaLabel={label}
                              value={value === true ? "true" : "false"}
                              onValueChange={(nextValue) => {
                                onPreviewSelectionField?.(
                                  section.id,
                                  fieldKey,
                                  nestedFieldPath(fieldKey),
                                  nextValue,
                                );
                                handleFieldChange(
                                  fieldKey,
                                  nextValue === "true",
                                );
                              }}
                              options={["true", "false"]}
                              formatOption={(option) =>
                                option === "true" ? "True" : "False"
                              }
                              disabled={disabled}
                            />
                          );
                        }

                        if (definition.type === "link") {
                          return (
                            <InspectorLinkField
                              key={fieldKey}
                              label={label}
                              description={definition.description}
                              value={normalizeThemeLinkValue(value)}
                              pages={internalLinkPages}
                              binding={resolveThemeLinkBinding(
                                componentFile?.content,
                                fieldKey,
                              )}
                              disabled={disabled}
                              isFocused={activeFieldKey === fieldKey}
                              onChange={(next) =>
                                handleFieldChange(fieldKey, next)
                              }
                              onSwitchBinding={
                                componentPath && onSwitchThemeLinkElement
                                  ? (target) =>
                                      void onSwitchThemeLinkElement(
                                        componentPath,
                                        fieldKey,
                                        target,
                                      )
                                  : undefined
                              }
                            />
                          );
                        }

                        if (definition.type === "select") {
                          return (
                            <InspectorSelectControl
                              key={fieldKey}
                              label={label}
                              ariaLabel={label}
                              value={String(
                                value ?? definition.options[0]?.value,
                              )}
                              onValueChange={(nextValue) => {
                                onPreviewSelectionField?.(
                                  section.id,
                                  fieldKey,
                                  nestedFieldPath(fieldKey),
                                  nextValue,
                                );
                                handleFieldChange(fieldKey, nextValue);
                              }}
                              options={definition.options.map(
                                (option) => option.value,
                              )}
                              formatOption={(value) =>
                                definition.options.find(
                                  (option) => option.value === value,
                                )?.label ?? value
                              }
                              disabled={disabled}
                            />
                          );
                        }

                        return (
                          <InspectorField
                            key={fieldKey}
                            label={label}
                            isFocused={activeFieldKey === fieldKey}
                            onReset={resetHandlerFor(fieldKey)}
                          >
                            {definition.type === "textarea" ? (
                              <Textarea
                                rows={3}
                                defaultValue={String(value ?? "")}
                                maxLength={definition.maxLength}
                                onInput={(event) => {
                                  previewAndCommitTextValue(
                                    event.currentTarget.value,
                                  );
                                }}
                                disabled={disabled}
                                className="min-h-20 resize-none text-xs"
                              />
                            ) : definition.type === "number" ? (
                              <Input
                                key={contentFieldInputKey(fieldKey)}
                                type="number"
                                defaultValue={
                                  typeof value === "number" ? value : ""
                                }
                                min={definition.min}
                                max={definition.max}
                                step={definition.step}
                                onInput={(event) => {
                                  onPreviewSelectionField?.(
                                    section.id,
                                    fieldKey,
                                    nestedFieldPath(fieldKey),
                                    event.currentTarget.value,
                                  );
                                }}
                                onBlur={(event) => {
                                  // Left as it was entered: nothing was
                                  // typed, so there is no change to write.
                                  // The number still in the input may be
                                  // older than the stored one.
                                  if (
                                    contentFocusRef.current?.value ===
                                    event.currentTarget.value
                                  ) {
                                    return;
                                  }
                                  const rawValue =
                                    event.currentTarget.value.trim();
                                  if (!rawValue) return;
                                  const parsed = Number(rawValue);
                                  if (Number.isFinite(parsed)) {
                                    handleFieldChange(fieldKey, parsed);
                                  }
                                }}
                                disabled={disabled}
                                className="h-7 text-xs"
                              />
                            ) : (
                              <Input
                                type={
                                  definition.type === "url" ? "url" : "text"
                                }
                                defaultValue={String(value ?? "")}
                                maxLength={definition.maxLength}
                                onInput={(event) => {
                                  previewAndCommitTextValue(
                                    event.currentTarget.value,
                                  );
                                }}
                                disabled={disabled}
                                className={cn(
                                  "h-7 text-xs",
                                  definition.type === "url" && "font-mono",
                                )}
                              />
                            )}
                            {definition.description ? (
                              <p
                                className={cn(
                                  inspectorFieldHintClassName,
                                  "leading-relaxed",
                                )}
                              >
                                {definition.description}
                              </p>
                            ) : null}
                          </InspectorField>
                        );
                      })(),
                    })),
                  {
                    key: contentOrderKey("eyebrow"),
                    node: showField("eyebrow") &&
                      ("eyebrow" in props ||
                        descendantFieldKeys.has("eyebrow") ||
                        isDeclaredContentField("eyebrow")) && (
                        <InspectorField
                          label={declaredContentFieldLabel(
                            "eyebrow",
                            "Eyebrow / Subtitle",
                          )}
                          isFocused={activeFieldKey === "eyebrow"}
                          onReset={resetHandlerFor("eyebrow")}
                        >
                          <Input
                            key={contentFieldInputKey("eyebrow")}
                            defaultValue={String(
                              contentFieldDisplayValue("eyebrow") ?? "",
                            )}
                            maxLength={declaredContentFieldMaxLength("eyebrow")}
                            onInput={(e) =>
                              handleTextFieldInput(
                                "eyebrow",
                                nestedFieldPath("eyebrow"),
                                contentFieldDisplayValue("eyebrow"),
                                e.currentTarget.value,
                              )
                            }
                            onBlur={(e) =>
                              handleTextFieldBlur(
                                "eyebrow",
                                contentFieldDisplayValue("eyebrow"),
                                e.currentTarget.value,
                              )
                            }
                            disabled={disabled}
                            placeholder="Eyebrow text..."
                            className="h-7 text-xs"
                          />
                        </InspectorField>
                      ),
                  },
                  {
                    key: contentOrderKey("label"),
                    node: showField("label") &&
                      !rowKeysCoveredByArrays.has("label") &&
                      ("label" in props ||
                        descendantFieldKeys.has("label") ||
                        isDeclaredContentField("label") ||
                        (isSelectedNode && selectedField === "label")) && (
                        <InspectorField
                          label={declaredContentFieldLabel("label", "Label")}
                          isFocused={activeFieldKey === "label"}
                          onReset={resetHandlerFor("label")}
                        >
                          <Input
                            key={contentFieldInputKey("label")}
                            defaultValue={String(
                              contentFieldDisplayValue("label") ?? "",
                            )}
                            maxLength={declaredContentFieldMaxLength("label")}
                            onInput={(e) =>
                              handleTextFieldInput(
                                "label",
                                nestedFieldPath("label"),
                                contentFieldDisplayValue("label"),
                                e.currentTarget.value,
                              )
                            }
                            onBlur={(e) =>
                              handleTextFieldBlur(
                                "label",
                                contentFieldDisplayValue("label"),
                                e.currentTarget.value,
                              )
                            }
                            disabled={disabled}
                            placeholder="Section label..."
                            className="h-7 text-xs"
                          />
                        </InspectorField>
                      ),
                  },
                  {
                    key: contentOrderKey("heading"),
                    node: showField("heading") &&
                      ("heading" in props ||
                        descendantFieldKeys.has("heading") ||
                        isDeclaredContentField("heading")) && (
                        <InspectorField
                          label={declaredContentFieldLabel(
                            "heading",
                            "Heading",
                          )}
                          isFocused={activeFieldKey === "heading"}
                          onReset={resetHandlerFor("heading")}
                        >
                          <Textarea
                            key={contentFieldInputKey("heading")}
                            rows={2}
                            defaultValue={String(
                              contentFieldDisplayValue("heading") ?? "",
                            )}
                            maxLength={declaredContentFieldMaxLength("heading")}
                            onInput={(e) =>
                              handleTextFieldInput(
                                "heading",
                                nestedFieldPath("heading"),
                                contentFieldDisplayValue("heading"),
                                e.currentTarget.value,
                              )
                            }
                            onBlur={(e) =>
                              handleTextFieldBlur(
                                "heading",
                                contentFieldDisplayValue("heading"),
                                e.currentTarget.value,
                              )
                            }
                            disabled={disabled}
                            placeholder="Main headline..."
                            className="min-h-16 text-xs resize-none"
                          />
                        </InspectorField>
                      ),
                  },
                  {
                    key: contentOrderKey("description", "body"),
                    node: showField("description", "body") &&
                      ("description" in props ||
                        descendantFieldKeys.has("description") ||
                        isDeclaredContentField("description")) && (
                        <InspectorField
                          label={declaredContentFieldLabel(
                            "description",
                            "Description",
                          )}
                          isFocused={activeFieldKey === "description"}
                          onReset={resetHandlerFor("description")}
                        >
                          <Textarea
                            key={contentFieldInputKey("description")}
                            rows={3}
                            defaultValue={String(
                              contentFieldDisplayValue("description") ?? "",
                            )}
                            maxLength={declaredContentFieldMaxLength(
                              "description",
                            )}
                            onInput={(e) =>
                              handleTextFieldInput(
                                "description",
                                nestedFieldPath("description"),
                                contentFieldDisplayValue("description"),
                                e.currentTarget.value,
                              )
                            }
                            onBlur={(e) =>
                              handleTextFieldBlur(
                                "description",
                                contentFieldDisplayValue("description"),
                                e.currentTarget.value,
                              )
                            }
                            disabled={disabled}
                            placeholder="Body description..."
                            className="min-h-20 text-xs resize-none"
                          />
                        </InspectorField>
                      ),
                  },
                  {
                    key: contentOrderKey("body", "description"),
                    node: showField("body", "description") &&
                      ("body" in props ||
                        hasActiveRepeatedBody ||
                        descendantFieldKeys.has("body") ||
                        isDeclaredContentField("body")) && (
                        <InspectorField
                          label={declaredContentFieldLabel("body", "Body text")}
                          isFocused={activeFieldKey === "body"}
                          onReset={resetHandlerFor("body")}
                        >
                          <Textarea
                            key={contentFieldInputKey("body")}
                            rows={3}
                            defaultValue={String(
                              hasActiveRepeatedBody
                                ? (contentFieldDisplayValue("body") ?? "")
                                : (contentFieldDisplayValue("body") ?? ""),
                            )}
                            maxLength={declaredContentFieldMaxLength("body")}
                            onInput={(e) =>
                              handleTextFieldInput(
                                "body",
                                nestedFieldPath("body"),
                                contentFieldDisplayValue("body"),
                                e.currentTarget.value,
                              )
                            }
                            onBlur={(e) =>
                              handleTextFieldBlur(
                                "body",
                                contentFieldDisplayValue("body"),
                                e.currentTarget.value,
                              )
                            }
                            disabled={disabled}
                            placeholder="Section body text..."
                            className="min-h-20 text-xs resize-none"
                          />
                        </InspectorField>
                      ),
                  },
                  {
                    key: contentOrderKey("actionLabel", "actionHref"),
                    node:
                      showField("actionLabel", "actionHref") &&
                      ("actionLabel" in props ||
                        descendantFieldKeys.has("actionLabel")) &&
                      (hasLegacyActionHrefField ? (
                        <InspectorLinkField
                          key={`${contentFieldInputKey("actionLabel")}:${contentFieldInputKey("actionHref")}`}
                          label="Action Button"
                          value={{
                            href: String(
                              selectedFieldValue("actionHref") ?? "",
                            ),
                            target: normalizeThemeLinkTarget(
                              selectedFieldValue("actionTarget"),
                            ),
                          }}
                          pages={internalLinkPages}
                          binding={legacyActionLinkBinding}
                          disabled={disabled}
                          isFocused={
                            activeFieldKey === "actionLabel" ||
                            activeFieldKey === "actionHref" ||
                            activeElementKey === "action"
                          }
                          showAdvancedOptions={false}
                          showTarget={
                            hasLegacyActionHrefField &&
                            legacyActionLinkBinding !== "unknown"
                          }
                          onChange={(next) => {
                            if (
                              next.href !==
                              String(selectedFieldValue("actionHref") ?? "")
                            ) {
                              handleTextFieldBlur(
                                "actionHref",
                                selectedFieldValue("actionHref"),
                                next.href,
                              );
                            }
                            if (
                              next.target !==
                              normalizeThemeLinkTarget(
                                selectedFieldValue("actionTarget"),
                              )
                            ) {
                              handleFieldChange("actionTarget", next.target);
                            }
                          }}
                          onSwitchBinding={
                            sectionComponentPath && onSwitchThemeLinkElement
                              ? (target) => {
                                  void onSwitchThemeLinkElement(
                                    sectionComponentPath,
                                    "actionHref",
                                    target,
                                  );
                                }
                              : undefined
                          }
                          labelControl={
                            <div
                              className={inspectorFieldControlGroupClassName}
                            >
                              <label
                                className={cn(
                                  inspectorFieldLabelClassName,
                                  "text-muted-foreground",
                                )}
                              >
                                Label
                              </label>
                              {actionLabelInput}
                            </div>
                          }
                          destinationOverride={
                            legacyActionLinkBinding === "unknown" &&
                            !actionLinkIsBound ? (
                              <div className="rounded-md border border-dashed border-amber-500/40 bg-amber-500/5 p-2 text-[10px] leading-relaxed text-muted-foreground">
                                <p className="font-medium text-foreground">
                                  Link destination is not connected to the
                                  editable field.
                                </p>
                                <p className="mt-1">
                                  This component has a hardcoded or unsupported
                                  link. Bind it to{" "}
                                  <code className="rounded bg-muted px-1 font-mono text-[10px]">
                                    to={"{"}actionHref{"}"}
                                  </code>{" "}
                                  (or{" "}
                                  <code className="rounded bg-muted px-1 font-mono text-[10px]">
                                    href={"{"}actionHref{"}"}
                                  </code>{" "}
                                  ) to enable the correct control here.
                                </p>
                                <div className="mt-1.5 flex flex-wrap gap-1">
                                  {sectionComponentPath &&
                                  canRepairLegacyActionLink &&
                                  onRepairThemeLinkBinding ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="xs"
                                      className="h-6 px-1.5 text-[10px]"
                                      onClick={() =>
                                        void onRepairThemeLinkBinding(
                                          sectionComponentPath,
                                          "actionHref",
                                        )
                                      }
                                    >
                                      <Link className="mr-1 size-3" />
                                      Connect actionHref
                                    </Button>
                                  ) : null}
                                  {sectionComponentPath && onJumpToCode ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="xs"
                                      className="h-6 px-1.5 text-[10px]"
                                      onClick={() =>
                                        onJumpToCode(sectionComponentPath)
                                      }
                                    >
                                      <Code2 className="mr-1 size-3" />
                                      Edit in Code
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            ) : undefined
                          }
                        />
                      ) : (
                        <InspectorField
                          label={declaredContentFieldLabel(
                            "actionLabel",
                            "Action Button",
                          )}
                          isFocused={activeFieldKey === "actionLabel"}
                          onReset={resetHandlerFor("actionLabel")}
                        >
                          {actionLabelInput}
                        </InspectorField>
                      )),
                  },
                  {
                    key: contentOrderKey("image", "imageSrc", "imageAlt"),
                    node: (() => {
                      const usesGroupedImage =
                        isDeclaredContentField("image") ||
                        Object.prototype.hasOwnProperty.call(props, "image") ||
                        descendantFieldKeys.has("image") ||
                        selectedField === "image";
                      const imageFieldKey = usesGroupedImage
                        ? "image"
                        : "imageSrc";
                      const legacyImageValue =
                        props.imageSrc !== undefined
                          ? {
                              src: props.imageSrc,
                              alt: String(props.imageAlt ?? ""),
                            }
                          : undefined;
                      const rawImageValue = usesGroupedImage
                        ? props.image !== undefined
                          ? contentFieldDisplayValue("image")
                          : (legacyImageValue ??
                            contentFieldDisplayValue("image"))
                        : contentFieldDisplayValue("imageSrc");
                      const imageValue = usesGroupedImage
                        ? normalizeThemeImageValue(rawImageValue)
                        : null;
                      const imageSourceValue = usesGroupedImage
                        ? imageValue?.src
                        : rawImageValue;
                      const imageAltValue = usesGroupedImage
                        ? imageValue?.alt
                        : contentFieldDisplayValue("imageAlt");
                      const imageDefinition =
                        resolvedContentFields[imageFieldKey];
                      const imageStorage = imageFieldStorage({
                        usesGroupedImage,
                        definitionType: imageDefinition?.type,
                      });
                      const hasImageValue =
                        rawImageValue !== undefined ||
                        isDeclaredContentField(imageFieldKey) ||
                        selectedField === imageFieldKey;
                      if (
                        !hasImageValue ||
                        !showField("image", "imageSrc", "imageAlt")
                      ) {
                        return null;
                      }
                      const imagePath = nestedFieldPath(imageFieldKey);
                      const altPath = usesGroupedImage
                        ? imagePath
                          ? `${imagePath}.alt`
                          : "image.alt"
                        : nestedFieldPath("imageAlt");
                      const commitImage = (next: unknown) => {
                        if (imagePath) {
                          handleNestedFieldChange(imagePath, next);
                        } else {
                          handleFieldChange(imageFieldKey, next);
                        }
                      };
                      const commitImageAlt = (next: string) => {
                        if (usesGroupedImage) {
                          const grouped =
                            normalizeThemeImageValue(rawImageValue);
                          commitImage({ src: grouped.src, alt: next });
                        } else if (altPath) {
                          handleNestedFieldChange(altPath, next);
                        } else {
                          handleFieldChange("imageAlt", next);
                        }
                      };
                      return (
                        <EditorMediaField
                          key={contentFieldInputKey(imageFieldKey)}
                          label={declaredContentFieldLabel(
                            imageFieldKey,
                            "Media Image",
                          )}
                          mediaType="image"
                          value={imageSourceValue}
                          altText={String(imageAltValue ?? "")}
                          onAltPreview={(next) =>
                            onPreviewSelectionField?.(
                              section.id,
                              usesGroupedImage ? "image" : "imageAlt",
                              altPath,
                              next,
                            )
                          }
                          onAltChange={commitImageAlt}
                          isFocused={
                            activeFieldKey === imageFieldKey ||
                            activeElementKey === "image"
                          }
                          allowExternal={
                            imageDefinition?.type !== "image" ||
                            imageDefinition.allowExternal !== false
                          }
                          allowAsset={
                            canStoreLibraryAsset(imageStorage) &&
                            (imageDefinition?.type !== "image" ||
                              imageDefinition.allowAsset !== false)
                          }
                          description={
                            canStoreLibraryAsset(imageStorage)
                              ? undefined
                              : STRING_IMAGE_FIELD_HINT
                          }
                          disabled={disabled}
                          onChange={(next) => {
                            const value = imageFieldValue(
                              imageStorage,
                              rawImageValue,
                              next,
                            );
                            if (value !== undefined) commitImage(value);
                          }}
                        />
                      );
                    })(),
                  },
                ],
                contentFieldOrder,
              ).map(({ key, node }) =>
                node ? <Fragment key={key}>{node}</Fragment> : null,
              )}
              {isSelectedNode &&
                descendantFields.length === 0 &&
                activeFieldPath &&
                selectedField &&
                !isDeclaredContentField(selectedField) &&
                !SPECIALIZED_CONTENT_FIELD_KEYS.has(selectedField) &&
                codeControlledReason(selectedField) === null &&
                (typeof fieldValue(selectedField) === "object" &&
                fieldValue(selectedField) !== null ? (
                  Object.entries(
                    fieldValue(selectedField) as Record<string, unknown>,
                  )
                    .filter(
                      ([, value]) =>
                        value === null ||
                        ["string", "number", "boolean"].includes(typeof value),
                    )
                    .map(([key, value]) => (
                      <InspectorField
                        key={key}
                        label={key.replace(/[-_]/g, " ")}
                      >
                        <Input
                          defaultValue={String(value ?? "")}
                          onInput={(e) =>
                            handleTextFieldInput(
                              key,
                              activeFieldPath + "." + key,
                              value,
                              e.currentTarget.value,
                              (next, options) =>
                                handleNestedFieldChange(
                                  activeFieldPath + "." + key,
                                  next,
                                  undefined,
                                  options,
                                ),
                            )
                          }
                          onBlur={(e) =>
                            handleNestedFieldChange(
                              activeFieldPath + "." + key,
                              e.currentTarget.value,
                            )
                          }
                          disabled={disabled}
                          className="h-7 text-xs"
                        />
                      </InspectorField>
                    ))
                ) : (
                  <InspectorField label={selectedField.replace(/[-_]/g, " ")}>
                    <Textarea
                      rows={3}
                      defaultValue={String(fieldValue(selectedField) ?? "")}
                      onInput={(e) =>
                        handleTextFieldInput(
                          selectedField,
                          activeFieldPath,
                          fieldValue(selectedField),
                          e.currentTarget.value,
                        )
                      }
                      onBlur={(e) =>
                        handleFieldChange(selectedField, e.currentTarget.value)
                      }
                      disabled={disabled}
                      className="min-h-16 resize-none text-xs"
                    />
                  </InspectorField>
                ))}
              {isSelectedNode &&
                descendantFields
                  .filter(
                    (binding) =>
                      !SPECIALIZED_CONTENT_FIELD_KEYS.has(binding.fieldKey) &&
                      codeControlledReason(binding.fieldKey) === null &&
                      // Not one the declared list has already drawn. Selecting
                      // a container reports its fields as descendants while
                      // the declaration renders the same names, so an author
                      // was handed two identical boxes for one field and no
                      // way to tell which one counted.
                      !declaredFieldKeysRendered.has(binding.fieldKey),
                  )
                  .map((binding) => {
                    const value = binding.fieldPath
                      ? getFieldPathValue(props, binding.fieldPath)
                      : props[binding.fieldKey];
                    if (
                      value !== null &&
                      !["string", "number", "boolean"].includes(typeof value)
                    ) {
                      return null;
                    }
                    return (
                      <InspectorField
                        key={`${binding.fieldKey}:${binding.fieldPath ?? ""}`}
                        label={binding.fieldKey.replace(/[-_]/g, " ")}
                      >
                        <Textarea
                          key={contentFieldInputKey(
                            binding.fieldKey,
                            binding.fieldPath ?? binding.fieldKey,
                          )}
                          rows={2}
                          defaultValue={String(value ?? "")}
                          onInput={(event) =>
                            handleTextFieldInput(
                              binding.fieldKey,
                              binding.fieldPath,
                              value,
                              event.currentTarget.value,
                              (next, options) =>
                                binding.fieldPath
                                  ? handleNestedFieldChange(
                                      binding.fieldPath,
                                      next,
                                      undefined,
                                      options,
                                    )
                                  : handleFieldChange(
                                      binding.fieldKey,
                                      next,
                                      options,
                                    ),
                            )
                          }
                          onBlur={(event) =>
                            binding.fieldPath
                              ? handleNestedFieldChange(
                                  binding.fieldPath,
                                  event.currentTarget.value,
                                )
                              : handleFieldChange(
                                  binding.fieldKey,
                                  event.currentTarget.value,
                                )
                          }
                          disabled={disabled}
                          className="min-h-16 resize-none text-xs"
                        />
                      </InspectorField>
                    );
                  })}
            </div>
          </InspectorGroup>
        )}

      {view === "styles" &&
      (hasInspectorDesignModule(visibleModules) ||
        visibleModules.has("media")) ? (
        <div
          data-inspector-module="Styles"
          className="relative rounded-xl bg-background shadow-xs overflow-hidden"
        >
          <InspectorBreakpointIndicator viewport={activeViewport} />
          {visibleModules.has("media") && (
            <InspectorGroup
              title="Media"
              icon={<ImageIcon className="size-3.5" />}
              expanded={sectionsExpanded.media}
              onToggle={() => toggleSection("media")}
            >
              <div className="grid grid-cols-2 gap-2">
                <InspectorSelectControl
                  label="Position"
                  ariaLabel="Object position"
                  value={objectPositionValue}
                  options={objectPositionOptions}
                  formatOption={(value) =>
                    objectPositionChoices.includes(value)
                      ? value.charAt(0).toUpperCase() + value.slice(1)
                      : `Custom (${value})`
                  }
                  onValueChange={handleObjectPositionChange}
                  // Writes only the Document field the image provably reads.
                  disabled={
                    disabled || objectPositionTarget.kind !== "document"
                  }
                />
                <InspectorSelectControl
                  label="Fit"
                  ariaLabel="Object fit"
                  value={
                    targetClassName.includes("object-contain")
                      ? "contain"
                      : targetClassName.includes("object-fill")
                        ? "fill"
                        : targetClassName.includes("object-none")
                          ? "none"
                          : targetClassName.includes("object-scale-down")
                            ? "scale-down"
                            : "cover"
                  }
                  options={["cover", "contain", "fill", "none", "scale-down"]}
                  formatOption={(value) =>
                    value === "scale-down"
                      ? "Scale down"
                      : value.charAt(0).toUpperCase() + value.slice(1)
                  }
                  onValueChange={(value) => {
                    previewStyle({ "object-fit": value });
                    patchStyle((prev) =>
                      patchTailwindClasses(prev, {
                        property: "object-fit",
                        value: "object-" + value,
                      }),
                    );
                  }}
                  disabled={disabled || sourceStyleLocked}
                />
                <InspectorSelectControl
                  label="Ratio"
                  ariaLabel="Aspect ratio"
                  value={
                    targetClassName.match(/aspect-\[([^\]]+)\]/)?.[1] ?? "auto"
                  }
                  options={["auto", "1/1", "4/3", "4/5", "16/9"]}
                  formatOption={(value) =>
                    value === "auto"
                      ? "Auto"
                      : value === "1/1"
                        ? "Square"
                        : value.replace("/", ":")
                  }
                  onValueChange={(value) => {
                    previewStyle({
                      "aspect-ratio":
                        value === "auto" ? "auto" : value.replace("/", " / "),
                    });
                    patchStyle((prev) =>
                      patchTailwindClasses(prev, {
                        property: "aspect-ratio",
                        value:
                          value === "auto"
                            ? "aspect-auto"
                            : "aspect-[" + value + "]",
                      }),
                    );
                  }}
                  disabled={disabled || sourceStyleLocked}
                />
              </div>
              {objectPositionTarget.kind === "unavailable" ? (
                <p
                  data-inspector-note="object-position"
                  className="mt-2 text-[11px] leading-relaxed text-muted-foreground"
                >
                  {
                    OBJECT_POSITION_UNAVAILABLE_MESSAGES[
                      objectPositionTarget.reason
                    ]
                  }
                </p>
              ) : null}
            </InspectorGroup>
          )}
          <InspectorModuleStaticSections>
            {visibleModules.has("layout") || visibleModules.has("spacing") ? (
              <LayoutInspectorModule
                expanded={sectionsExpanded.flow}
                onToggle={() => toggleSection("flow")}
                computed={containerComputedStyle}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              >
                {visibleModules.has("spacing") ? (
                  <div className="space-y-3">
                    <div className="space-y-3">
                      {/* Padding */}
                      <InspectorDisclosureField
                        id="padding-side-controls"
                        expanded={paddingExpanded}
                        onExpandedChange={setPaddingExpanded}
                        expandLabel="Expand individual padding sides"
                        collapseLabel="Collapse individual padding sides"
                        icon={
                          <RxPadding className="size-4" aria-hidden="true" />
                        }
                        field={
                          <InspectorLengthControl
                            label="Padding"
                            ariaLabel="Section padding"
                            value={effectivePaddingLengths.all}
                            computedValue={containerComputedStyle?.paddingTop}
                            min={0}
                            max={10_000}
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "padding-top": cssValue,
                                "padding-bottom": cssValue,
                                "padding-left": cssValue,
                                "padding-right": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("padding", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchBroadFamily(
                                    prev,
                                    "padding",
                                    inspectorLengthUtility("p", cssValue),
                                    {
                                      targetVariants,
                                      activeVariants: activeStructuralVariants,
                                    },
                                  ),
                                {
                                  paddingAll: cssValue,
                                  paddingTop: cssValue,
                                  paddingBottom: cssValue,
                                  paddingLeft: cssValue,
                                  paddingRight: cssValue,
                                },
                              );
                            }}
                            className="flex-1"
                          />
                        }
                      >
                        <div className="grid grid-cols-2 gap-2">
                          <InspectorLengthControl
                            label="T"
                            ariaLabel="Top padding"
                            value={effectivePaddingLengths.top}
                            computedValue={containerComputedStyle?.paddingTop}
                            min={0}
                            max={10_000}
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({ "padding-top": cssValue })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("paddingTop", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "padding-top",
                                    value: inspectorLengthUtility(
                                      "pt",
                                      cssValue,
                                    ),
                                  }),
                                { paddingTop: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="B"
                            ariaLabel="Bottom padding"
                            value={effectivePaddingLengths.bottom}
                            computedValue={
                              containerComputedStyle?.paddingBottom
                            }
                            min={0}
                            max={10_000}
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "padding-bottom": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange(
                                  "paddingBottom",
                                  numericValue,
                                );
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "padding-bottom",
                                    value: inspectorLengthUtility(
                                      "pb",
                                      cssValue,
                                    ),
                                  }),
                                { paddingBottom: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="L"
                            ariaLabel="Left padding"
                            value={effectivePaddingLengths.left}
                            computedValue={containerComputedStyle?.paddingLeft}
                            min={0}
                            max={10_000}
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "padding-left": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("paddingLeft", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "padding-left",
                                    value: inspectorLengthUtility(
                                      "pl",
                                      cssValue,
                                    ),
                                  }),
                                { paddingLeft: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="R"
                            ariaLabel="Right padding"
                            value={effectivePaddingLengths.right}
                            computedValue={containerComputedStyle?.paddingRight}
                            min={0}
                            max={10_000}
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "padding-right": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("paddingRight", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "padding-right",
                                    value: inspectorLengthUtility(
                                      "pr",
                                      cssValue,
                                    ),
                                  }),
                                { paddingRight: cssValue },
                              );
                            }}
                          />
                        </div>
                      </InspectorDisclosureField>

                      {/* Margin */}
                      <InspectorDisclosureField
                        id="margin-side-controls"
                        expanded={marginExpanded}
                        onExpandedChange={setMarginExpanded}
                        expandLabel="Expand individual margin sides"
                        collapseLabel="Collapse individual margin sides"
                        icon={
                          <RxPadding className="size-4" aria-hidden="true" />
                        }
                        field={
                          <InspectorLengthControl
                            label="Margin"
                            ariaLabel="Section margin"
                            value={effectiveMarginLengths.all}
                            computedValue={containerComputedStyle?.marginTop}
                            min={-10_000}
                            max={10_000}
                            allowAuto
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "margin-top": cssValue,
                                "margin-bottom": cssValue,
                                "margin-left": cssValue,
                                "margin-right": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("margin", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchBroadFamily(
                                    prev,
                                    "margin",
                                    inspectorLengthUtility("m", cssValue),
                                    {
                                      targetVariants,
                                      activeVariants: activeStructuralVariants,
                                    },
                                  ),
                                {
                                  marginAll: cssValue,
                                  marginTop: cssValue,
                                  marginBottom: cssValue,
                                  marginLeft: cssValue,
                                  marginRight: cssValue,
                                },
                              );
                            }}
                            className="flex-1"
                          />
                        }
                      >
                        <div className="grid grid-cols-2 gap-2">
                          <InspectorLengthControl
                            label="T"
                            ariaLabel="Top margin"
                            value={effectiveMarginLengths.top}
                            computedValue={containerComputedStyle?.marginTop}
                            min={-10_000}
                            max={10_000}
                            allowAuto
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({ "margin-top": cssValue })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("marginTop", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "margin-top",
                                    value: inspectorLengthUtility(
                                      "mt",
                                      cssValue,
                                    ),
                                  }),
                                { marginTop: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="B"
                            ariaLabel="Bottom margin"
                            value={effectiveMarginLengths.bottom}
                            computedValue={containerComputedStyle?.marginBottom}
                            min={-10_000}
                            max={10_000}
                            allowAuto
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "margin-bottom": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("marginBottom", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "margin-bottom",
                                    value: inspectorLengthUtility(
                                      "mb",
                                      cssValue,
                                    ),
                                  }),
                                { marginBottom: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="L"
                            ariaLabel="Left margin"
                            value={effectiveMarginLengths.left}
                            computedValue={containerComputedStyle?.marginLeft}
                            min={-10_000}
                            max={10_000}
                            allowAuto
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({ "margin-left": cssValue })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("marginLeft", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "margin-left",
                                    value: inspectorLengthUtility(
                                      "ml",
                                      cssValue,
                                    ),
                                  }),
                                { marginLeft: cssValue },
                              );
                            }}
                          />
                          <InspectorLengthControl
                            label="R"
                            ariaLabel="Right margin"
                            value={effectiveMarginLengths.right}
                            computedValue={containerComputedStyle?.marginRight}
                            min={-10_000}
                            max={10_000}
                            allowAuto
                            steps={SPACING_LENGTH_STEPS}
                            disabled={disabled || sourceStyleLocked}
                            onPreview={(cssValue) =>
                              previewContainerStyle({
                                "margin-right": cssValue,
                              })
                            }
                            onCommit={(cssValue, numericValue) => {
                              if (sourceStyleLocked) return;
                              if (!componentPath && numericValue !== null) {
                                handleFieldChange("marginRight", numericValue);
                              }
                              patchContainerStyle(
                                (prev) =>
                                  patchTailwindClasses(prev, {
                                    property: "margin-right",
                                    value: inspectorLengthUtility(
                                      "mr",
                                      cssValue,
                                    ),
                                  }),
                                { marginRight: cssValue },
                              );
                            }}
                          />
                        </div>
                      </InspectorDisclosureField>

                      {/* Alignment */}
                      <InspectorControlRow
                        label="Alignment"
                        flushTrailing
                        control={
                          <div className="flex items-center p-0.5">
                            <Button
                              type="button"
                              aria-label="Align left"
                              variant={
                                effectiveTextAlign === "left"
                                  ? "secondary"
                                  : "ghost"
                              }
                              size="icon"
                              className="size-6 shadow-none"
                              disabled={disabled || sourceStyleLocked}
                              onClick={() => {
                                if (sourceStyleLocked) return;
                                previewStyle({ "text-align": "left" });
                                if (!componentPath)
                                  handleFieldChange("textAlign", "left");
                                patchStyle(
                                  (prev) =>
                                    patchTailwindClasses(prev, {
                                      property: "text-align",
                                      value: "text-left",
                                    }),
                                  { textAlign: "left" },
                                );
                              }}
                            >
                              <AlignLeft className="size-3" />
                            </Button>
                            <Button
                              type="button"
                              aria-label="Align center"
                              variant={
                                effectiveTextAlign === "center"
                                  ? "secondary"
                                  : "ghost"
                              }
                              size="icon"
                              className="size-6 shadow-none"
                              disabled={disabled || sourceStyleLocked}
                              onClick={() => {
                                if (sourceStyleLocked) return;
                                previewStyle({ "text-align": "center" });
                                if (!componentPath)
                                  handleFieldChange("textAlign", "center");
                                patchStyle(
                                  (prev) =>
                                    patchTailwindClasses(prev, {
                                      property: "text-align",
                                      value: "text-center",
                                    }),
                                  { textAlign: "center" },
                                );
                              }}
                            >
                              <AlignCenter className="size-3" />
                            </Button>
                            <Button
                              type="button"
                              aria-label="Align right"
                              variant={
                                effectiveTextAlign === "right"
                                  ? "secondary"
                                  : "ghost"
                              }
                              size="icon"
                              className="size-6 shadow-none"
                              disabled={disabled || sourceStyleLocked}
                              onClick={() => {
                                if (sourceStyleLocked) return;
                                previewStyle({ "text-align": "right" });
                                if (!componentPath)
                                  handleFieldChange("textAlign", "right");
                                patchStyle(
                                  (prev) =>
                                    patchTailwindClasses(prev, {
                                      property: "text-align",
                                      value: "text-right",
                                    }),
                                  { textAlign: "right" },
                                );
                              }}
                            >
                              <AlignRight className="size-3" />
                            </Button>
                          </div>
                        }
                      />
                    </div>
                  </div>
                ) : null}
              </LayoutInspectorModule>
            ) : null}

            {renderInspectorDesignModule("sizing", visibleModules, () => (
              <SizingInspectorModule
                expanded={sectionsExpanded.sizing}
                onToggle={() => toggleSection("sizing")}
                computed={containerComputedStyle}
                sourceClassName={containerClassName}
                targetVariants={targetVariants}
                optimisticWidth={optimisticValue("width")}
                optimisticHeight={optimisticValue("height")}
                optimisticMinWidth={optimisticValue("minWidth")}
                optimisticMinHeight={optimisticValue("minHeight")}
                optimisticMaxWidth={optimisticValue("maxWidth")}
                optimisticMaxHeight={optimisticValue("maxHeight")}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              />
            ))}

            {renderInspectorDesignModule("position", visibleModules, () => (
              <PositionInspectorModule
                expanded={sectionsExpanded.position}
                onToggle={() => toggleSection("position")}
                computed={containerComputedStyle}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              />
            ))}

            {renderInspectorDesignModule("appearance", visibleModules, () => (
              <AppearanceInspectorModule
                expanded={sectionsExpanded.appearance}
                onToggle={() => toggleSection("appearance")}
                computed={containerComputedStyle}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              />
            ))}

            {/* 2b. Effects */}
            {renderInspectorDesignModule("effects", visibleModules, () => (
              <EffectsInspectorModule
                expanded={sectionsExpanded.effects}
                onToggle={() => toggleSection("effects")}
                computed={containerComputedStyle}
                className={activeClassName}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              />
            ))}

            {/* 2c. Interaction */}
            {renderInspectorDesignModule("interaction", visibleModules, () => (
              <InteractionInspectorModule
                expanded={sectionsExpanded.interaction}
                onToggle={() => toggleSection("interaction")}
                computed={containerComputedStyle}
                className={activeClassName}
                disabled={disabled || sourceStyleLocked || !componentFile}
                onPreview={previewContainerStyle}
                onCommit={commitContainerProperty}
              />
            ))}

            {/* 3. Typography */}
            {renderInspectorDesignModule("typography", visibleModules, () => (
              <InspectorGroup
                title="Typography"
                icon={<Type className="size-3.5" />}
                expanded={sectionsExpanded.typography}
                onToggle={() => toggleSection("typography")}
              >
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <InspectorSelectControl
                      label="Font"
                      ariaLabel="Font family"
                      value={effectiveFontFamily}
                      options={["serif", "sans", "mono"]}
                      formatOption={(value) =>
                        value === "serif"
                          ? "Serif (Editorial)"
                          : value === "sans"
                            ? "Sans-serif (Modern)"
                            : "Monospace"
                      }
                      onValueChange={(val) => {
                        if (sourceStyleLocked) return;
                        previewStyle({
                          "font-family":
                            val === "sans"
                              ? "ui-sans-serif, system-ui, sans-serif"
                              : val === "mono"
                                ? "ui-monospace, monospace"
                                : "ui-serif, Georgia, serif",
                        });
                        if (!componentPath)
                          handleFieldChange("fontFamily", val);
                        patchStyle(
                          (prev) =>
                            patchTailwindClasses(prev, {
                              property: "font-family",
                              value: `font-${val}`,
                            }),
                          { fontFamily: val },
                        );
                      }}
                      disabled={disabled || sourceStyleLocked}
                    />
                    <InspectorSelectControl
                      label="Weight"
                      ariaLabel="Font weight"
                      value={effectiveFontWeight}
                      options={["300", "normal", "medium", "bold"]}
                      formatOption={(value) =>
                        value === "300"
                          ? "Light (300)"
                          : value === "normal"
                            ? "Regular (400)"
                            : value === "medium"
                              ? "Medium (500)"
                              : "Bold (700)"
                      }
                      onValueChange={(val) => {
                        if (sourceStyleLocked) return;
                        previewStyle({
                          "font-weight":
                            val === "300"
                              ? "300"
                              : val === "normal"
                                ? "400"
                                : val === "medium"
                                  ? "500"
                                  : "700",
                        });
                        if (!componentPath)
                          handleFieldChange("fontWeight", val);
                        const weightClass =
                          val === "300"
                            ? "font-light"
                            : val === "normal"
                              ? "font-normal"
                              : val === "medium"
                                ? "font-medium"
                                : "font-bold";
                        patchStyle(
                          (prev) =>
                            patchTailwindClasses(prev, {
                              property: "font-weight",
                              value: weightClass,
                            }),
                          { fontWeight: val },
                        );
                      }}
                      disabled={disabled || sourceStyleLocked}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {isComplexFontSize ? (
                      <InspectorControlRow
                        label="Size"
                        control={
                          <span
                            className="rounded border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground truncate max-w-[80px]"
                            title={`Controlled in code: ${complexFontSizeRaw}`}
                          >
                            Custom
                          </span>
                        }
                      />
                    ) : (
                      <InspectorLengthControl
                        label="Size"
                        ariaLabel="Heading font size"
                        value={effectiveFontSizeLength}
                        computedValue={activeComputedStyle?.fontSize}
                        allowedUnits={
                          componentPath ? ["px", "rem", "em"] : ["px"]
                        }
                        min={effectiveFontSizeLength.unit === "px" ? 1 : 0.05}
                        max={effectiveFontSizeLength.unit === "px" ? 240 : 15}
                        step={effectiveFontSizeLength.unit === "px" ? 1 : 0.05}
                        disabled={disabled || sourceStyleLocked}
                        onPreview={(cssValue) =>
                          previewStyle({ "font-size": cssValue })
                        }
                        onCommit={(cssValue, numericValue) => {
                          if (sourceStyleLocked || numericValue === null)
                            return;
                          if (!componentPath)
                            handleFieldChange("fontSize", numericValue);
                          patchStyle(
                            (prev) =>
                              patchTailwindClasses(prev, {
                                property: "font-size",
                                value: inspectorLengthUtility("text", cssValue),
                              }),
                            { fontSize: cssValue },
                          );
                        }}
                      />
                    )}
                    <InspectorControlRow
                      label="Line H"
                      control={
                        <ScrubbableNumberInput
                          value={effectiveLineHeight}
                          min={0.8}
                          max={2.5}
                          step={0.05}
                          suffix="×"
                          disabled={disabled || sourceStyleLocked}
                          ariaLabel="Line height multiplier"
                          onValuePreview={(val) =>
                            previewStyle({ "line-height": String(val) })
                          }
                          onValueChange={(val) => {
                            if (sourceStyleLocked) return;
                            if (!componentPath)
                              handleFieldChange("lineHeight", val);
                            patchStyle(
                              (prev) =>
                                patchTailwindClasses(prev, {
                                  property: "line-height",
                                  value: `leading-[${val}]`,
                                }),
                              { lineHeight: val },
                            );
                          }}
                          className="h-7 min-w-0 flex-1 justify-end"
                          inputClassName="h-7 min-w-0 px-0 text-right font-mono text-xs"
                        />
                      }
                    />
                  </div>
                </div>
              </InspectorGroup>
            ))}

            {/* 4. Fills & Background */}
            {renderInspectorDesignModule("fill", visibleModules, () => (
              <InspectorGroup
                title="Fills & Background"
                icon={<Palette className="size-3.5" />}
                expanded={sectionsExpanded.fills}
                onToggle={() => toggleSection("fills")}
              >
                <div className="space-y-3">
                  {visibleModules.has("typography") && (
                    <InspectorColorField
                      label="Text"
                      value={effectiveTextPaint}
                      disabled={disabled || sourceStyleLocked}
                      allowGradient
                      onPreview={(value) =>
                        previewStyle(
                          textPaintPreviewStyles(value, effectiveTextPaint),
                        )
                      }
                      onCommit={(value) => {
                        if (!componentPath && !isGradientPaint(value)) {
                          handleFieldChange("textColor", value);
                        }
                        patchStyle(
                          (prev) =>
                            patchTailwindTextPaint(prev, value, targetVariants),
                          { textPaint: value },
                        );
                      }}
                      onClear={() => {
                        previewStyle({
                          color: "",
                          "background-image": "",
                          "background-clip": "",
                          "-webkit-background-clip": "",
                        });
                        if (!componentPath)
                          handleFieldChange("textColor", undefined);
                        patchStyle(
                          (prev) =>
                            patchTailwindTextPaint(prev, "", targetVariants),
                          { textPaint: "" },
                        );
                      }}
                      palette={THEME_PALETTE_COLORS}
                    />
                  )}

                  <InspectorColorField
                    label="Background"
                    value={effectiveBackgroundPaint}
                    disabled={disabled || sourceStyleLocked}
                    allowGradient
                    onPreview={(value) => {
                      previewContainerStyle(paintPreviewStyles(value));
                    }}
                    onCommit={(value) => {
                      if (!componentPath && !isGradientPaint(value)) {
                        handleFieldChange("backgroundColor", value);
                      }
                      patchContainerStyle(
                        (prev) =>
                          patchTailwindClasses(prev, {
                            property: "background",
                            value: toBackgroundPaintUtility(value),
                          }),
                        { backgroundPaint: value },
                      );
                    }}
                    onClear={() => {
                      previewContainerStyle({
                        "background-color": "transparent",
                        "background-image": "none",
                      });
                      if (!componentPath) {
                        handleFieldChange("backgroundColor", undefined);
                      }
                      patchContainerStyle(
                        (prev) =>
                          patchTailwindClasses(prev, {
                            property: "background",
                            value: resolveResponsivePaintClearUtility(
                              prev,
                              ["background", "background-color"],
                              targetVariants,
                              "bg-transparent",
                            ),
                          }),
                        { backgroundPaint: "" },
                      );
                    }}
                    palette={THEME_PALETTE_COLORS}
                  />
                </div>
              </InspectorGroup>
            ))}

            {/* 5. Borders & Corners */}
            {renderInspectorDesignModule("border", visibleModules, () => (
              <BorderRadiusInspectorModule
                expanded={sectionsExpanded.borders}
                onToggle={() => toggleSection("borders")}
                disabled={disabled || sourceStyleLocked}
                borderWidth={effectiveBorderWidthLengths}
                borderStyle={String(effectiveBorderStyle)}
                borderColor={String(effectiveBorderColor)}
                radius={effectiveBorderRadiusLengths}
                palette={THEME_PALETTE_COLORS}
                onBorderWidthPreview={(side, cssValue) => {
                  if (side === "all") {
                    previewContainerStyle({
                      "border-top-width": cssValue,
                      "border-bottom-width": cssValue,
                      "border-left-width": cssValue,
                      "border-right-width": cssValue,
                    });
                    return;
                  }
                  previewContainerStyle({
                    [`border-${side}-width`]: cssValue,
                  });
                }}
                onBorderWidthCommit={(side, cssValue, numericValue) => {
                  if (side === "all") {
                    if (!componentPath && numericValue !== null) {
                      handleFieldChange("borderWidth", numericValue);
                    }
                    patchContainerStyle(
                      (prev) =>
                        patchBroadFamily(
                          prev,
                          "border-width",
                          inspectorLengthUtility("border", cssValue),
                          {
                            targetVariants,
                            activeVariants: activeStructuralVariants,
                          },
                        ),
                      {
                        borderWidth: cssValue,
                        borderWidthTop: cssValue,
                        borderWidthBottom: cssValue,
                        borderWidthLeft: cssValue,
                        borderWidthRight: cssValue,
                      },
                    );
                    return;
                  }

                  const sideConfig = {
                    top: {
                      property: "border-width-top",
                      prefix: "border-t",
                      optimisticKey: "borderWidthTop",
                    },
                    bottom: {
                      property: "border-width-bottom",
                      prefix: "border-b",
                      optimisticKey: "borderWidthBottom",
                    },
                    left: {
                      property: "border-width-left",
                      prefix: "border-l",
                      optimisticKey: "borderWidthLeft",
                    },
                    right: {
                      property: "border-width-right",
                      prefix: "border-r",
                      optimisticKey: "borderWidthRight",
                    },
                  } as const;
                  const config = sideConfig[side];
                  patchContainerStyle(
                    (prev) =>
                      patchTailwindClasses(prev, {
                        property: config.property,
                        value: inspectorLengthUtility(config.prefix, cssValue),
                      }),
                    { [config.optimisticKey]: cssValue },
                  );
                }}
                onBorderStyleChange={(value) => {
                  previewContainerStyle({ "border-style": value });
                  commitContainerProperty(
                    "border-style",
                    `border-${value}`,
                    "borderStyle",
                    value,
                  );
                }}
                onBorderColorPreview={(value) =>
                  previewContainerStyle({ "border-color": value })
                }
                onBorderColorCommit={(value) =>
                  commitContainerProperty(
                    "border-color",
                    toBorderColorUtility(value),
                    "borderColor",
                    value,
                  )
                }
                onBorderColorClear={() => {
                  previewContainerStyle({ "border-color": "transparent" });
                  commitContainerProperty(
                    "border-color",
                    resolveResponsivePaintClearUtility(
                      containerClassName,
                      ["border-color"],
                      targetVariants,
                      "border-transparent",
                    ),
                    "borderColor",
                    "",
                  );
                }}
                onRadiusPreview={(corner, cssValue) => {
                  if (corner === "all") {
                    previewContainerStyle({ "border-radius": cssValue });
                    return;
                  }
                  previewContainerStyle({
                    [BORDER_RADIUS_CORNER_CONFIG[corner].cssProperty]: cssValue,
                  });
                }}
                onRadiusCommit={(corner, cssValue, numericValue) => {
                  if (
                    !componentPath &&
                    corner === "all" &&
                    numericValue !== null
                  ) {
                    handleFieldChange("borderRadius", numericValue);
                  }
                  if (corner === "all") {
                    patchContainerStyle(
                      (previous) =>
                        patchBroadFamily(
                          previous,
                          "border-radius",
                          inspectorLengthUtility("rounded", cssValue),
                          {
                            targetVariants,
                            activeVariants: activeStructuralVariants,
                          },
                        ),
                      {
                        borderRadius: cssValue,
                        borderRadiusTopLeft: cssValue,
                        borderRadiusTopRight: cssValue,
                        borderRadiusBottomRight: cssValue,
                        borderRadiusBottomLeft: cssValue,
                      },
                    );
                    return;
                  }
                  const config = BORDER_RADIUS_CORNER_CONFIG[corner];
                  commitContainerProperty(
                    config.property,
                    inspectorLengthUtility(config.utility, cssValue),
                    config.optimisticKey,
                    cssValue,
                  );
                }}
              />
            ))}
          </InspectorModuleStaticSections>
        </div>
      ) : null}
    </div>
  );
});

/**
 * One typography token for every field label in the Content & Fields module.
 *
 * Rule 19.3: a module's field names must share a token. Hand-writing a size per
 * control is what produced neighbouring labels at different sizes, so the size
 * lives here and `InspectorField` renders from the same value.
 */
const inspectorFieldLabelClassName = "text-[11px] font-medium block";

/** The label-to-control gap shared by simple and compound content fields. */
const inspectorFieldControlGroupClassName = "space-y-1";

/** Secondary copy under a field: descriptions, hints and explanations. */
const inspectorFieldHintClassName = "text-[11px] text-muted-foreground";

/**
 * One inset for compound content fields.
 *
 * Direct fields use `InspectorField`'s 1.5 inset. Action, link and media
 * fields use this same inset so their controls do not become narrower just
 * because they are grouped in a card.
 */
const inspectorContentCardClassName =
  "w-full min-w-0 space-y-2 rounded-lg border p-1.5 transition-all";

/**
 * The component file whose code defaults the content fields edit, when they
 * edit defaults rather than this page's content: a component with no
 * Document section behind it, under the page stand-in or elsewhere. Every
 * field then says so, so a default is never mistaken for this page's own
 * CMS value. Provided by the panel that decides where the edit is written.
 */
export const InspectorCodeDefaultContext = createContext<string | null>(null);

/** One surface for a simple text/number/boolean content field. */
const inspectorContentFieldClassName =
  "w-full min-w-0 space-y-1 rounded-lg border p-1.5 shadow-xs transition-all duration-150";

/**
 * A boolean field, rendered with the shared Checkbox rather than a bare input.
 *
 * Rule 19: field controls take their visuals from the shared primitives, so
 * focus ring, disabled state and dark-mode treatment match every other control
 * instead of being re-invented per module.
 */
function InspectorToggleField({
  label,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <label
        htmlFor={id}
        className={cn(inspectorFieldHintClassName, "cursor-pointer")}
      >
        {label}
      </label>
    </div>
  );
}

/**
 * Chooses whether a link points inside the store or out of it.
 *
 * The choice is the element, not the value: `<Link>` resolves against this
 * Theme's routes and cannot leave the store, while `<a>` addresses anything.
 * Selecting a side therefore rewrites the component source, which is why this
 * is a pair of buttons rather than a field the author types into.
 */
function LinkDestinationKindSwitch({
  binding,
  disabled,
  onSwitch,
}: {
  binding: ThemeLinkBinding;
  disabled?: boolean;
  onSwitch: (target: "router" | "anchor") => void;
}) {
  const options = [
    {
      id: "router" as const,
      label: "In store",
      title: "Render with the router's <Link> and choose a page",
    },
    {
      id: "anchor" as const,
      label: "External",
      title: "Render with a plain <a> and enter any address",
    },
  ];
  return (
    <InspectorSegmentedSwitch
      value={binding === "router" ? "router" : "anchor"}
      options={options}
      disabled={disabled}
      ariaLabel="Link destination kind"
      onChange={onSwitch}
    />
  );
}

/**
 * Editor for one `type: "link"` content field.
 *
 * The source element decides which destination control is valid: a plain
 * `<a href>` gets a free-form path/URL input, while TanStack `<Link to>` gets a
 * picker backed by this Theme's static route registry. When source analysis is
 * unavailable, retain the legacy value-driven toggle for compatibility.
 */
function InspectorLinkField({
  label,
  description,
  value,
  pages,
  binding = "unknown",
  disabled,
  isFocused,
  onChange,
  onSwitchBinding,
  labelControl,
  destinationOverride,
  showTarget = true,
  showAdvancedOptions = true,
}: {
  label: string;
  description?: string;
  value: ThemeLinkValue;
  pages: readonly InternalLinkPage[];
  /** How the component sends this destination to the page. */
  binding?: ThemeLinkBinding;
  disabled?: boolean;
  isFocused?: boolean;
  onChange: (next: ThemeLinkValue) => void;
  labelControl?: React.ReactNode;
  /** An unavailable destination replaces controls while preserving binding guards. */
  destinationOverride?: React.ReactNode;
  showTarget?: boolean;
  /** Scalar legacy fields cannot persist structured link metadata. */
  showAdvancedOptions?: boolean;
  /** Rewrites the element between `<Link>` and `<a>`. */
  onSwitchBinding?: (target: "router" | "anchor") => void;
}) {
  const isExternal = isExternalThemeLink(value.href);
  const inferredMode: "internal" | "external" = isExternal
    ? "external"
    : "internal";
  // `unknown` is possible while a source file is missing or has syntax the
  // lightweight AST scanner cannot parse. Keep the previous control in that
  // case instead of silently changing a user's editor workflow.
  const [fallbackMode, setFallbackMode] = useState<"internal" | "external">(
    inferredMode,
  );
  const mode =
    binding === "router"
      ? "internal"
      : binding === "anchor"
        ? "external"
        : fallbackMode;
  const showDestination = destinationOverride === undefined;
  const showModeToggle = binding === "unknown";
  const patch = (changes: Partial<ThemeLinkValue>) =>
    onChange({ ...value, ...changes });

  return (
    <div
      className={cn(
        inspectorContentCardClassName,
        isFocused
          ? "border-primary/40 bg-primary/5 ring-1 ring-primary/30"
          : "bg-muted/20",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Link className="size-3 text-muted-foreground" />
          <span>{label}</span>
        </span>
        {showDestination && showModeToggle ? (
          <InspectorSegmentedSwitch
            value={mode}
            options={[
              { id: "internal", label: "This store" },
              { id: "external", label: "External URL" },
            ]}
            disabled={disabled}
            ariaLabel="Link destination mode"
            onChange={(next) =>
              setFallbackMode(next as "internal" | "external")
            }
          />
        ) : showDestination && onSwitchBinding ? (
          <LinkDestinationKindSwitch
            binding={binding}
            disabled={disabled}
            onSwitch={onSwitchBinding}
          />
        ) : null}
      </div>

      {labelControl}

      {showDestination && !onSwitchBinding && binding === "router" ? (
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          This link is rendered by the router, so it can only point at a page of
          this store.
        </p>
      ) : null}

      {!showDestination ? (
        destinationOverride
      ) : mode === "internal" ? (
        <Select
          value={
            pages.some((page) => page.path === value.href) ? value.href : ""
          }
          onValueChange={(next) => patch({ href: next })}
          disabled={disabled || pages.length === 0}
        >
          <InspectorSelectTrigger className="h-7 w-full">
            <SelectValue
              placeholder={
                pages.length === 0 ? "No pages yet" : "Choose a page"
              }
            />
          </InspectorSelectTrigger>
          <InspectorSelectContent>
            {pages.map((page) => (
              <InspectorSelectItem key={page.path} value={page.path}>
                {page.label}
              </InspectorSelectItem>
            ))}
          </InspectorSelectContent>
        </Select>
      ) : (
        <Input
          defaultValue={value.href}
          onBlur={(event) => patch({ href: event.currentTarget.value })}
          disabled={disabled}
          placeholder="/about or https://example.com"
          className="h-7 text-xs font-mono"
          aria-label={`${label} path or URL`}
        />
      )}

      {showDestination && (showTarget || showAdvancedOptions) ? (
        <div
          className={showAdvancedOptions ? "grid grid-cols-2 gap-2" : undefined}
        >
          {showTarget ? (
            <div className={inspectorFieldControlGroupClassName}>
              <label
                className={cn(
                  inspectorFieldLabelClassName,
                  "text-muted-foreground",
                )}
              >
                Open in
              </label>
              <Select
                value={normalizeThemeLinkTarget(value.target)}
                onValueChange={(next) =>
                  patch({ target: next === "_blank" ? "_blank" : "_self" })
                }
                disabled={disabled}
              >
                <InspectorSelectTrigger className="h-7 w-full">
                  <SelectValue placeholder="Same tab" />
                </InspectorSelectTrigger>
                <InspectorSelectContent>
                  <InspectorSelectItem value="_self">
                    Same tab
                  </InspectorSelectItem>
                  <InspectorSelectItem value="_blank">
                    New tab
                  </InspectorSelectItem>
                </InspectorSelectContent>
              </Select>
            </div>
          ) : null}
          {showAdvancedOptions ? (
            <div className={inspectorFieldControlGroupClassName}>
              <label
                className={cn(
                  inspectorFieldLabelClassName,
                  "text-muted-foreground",
                )}
              >
                Tooltip
              </label>
              <Input
                defaultValue={value.title ?? ""}
                onBlur={(event) => patch({ title: event.currentTarget.value })}
                disabled={disabled}
                placeholder="title"
                className="h-7 text-xs"
                aria-label={`${label} tooltip`}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {showDestination && showAdvancedOptions ? (
        <>
          <div className={inspectorFieldControlGroupClassName}>
            <label
              className={cn(
                inspectorFieldLabelClassName,
                "text-muted-foreground",
              )}
            >
              Accessible name
            </label>
            <Input
              defaultValue={value.ariaLabel ?? ""}
              onBlur={(event) =>
                patch({ ariaLabel: event.currentTarget.value })
              }
              disabled={disabled}
              placeholder="Describes the link when its text does not"
              className="h-7 text-xs"
              aria-label={`${label} accessible name`}
            />
          </div>

          {/* rel="noopener noreferrer" is added automatically for a new tab, so
          nofollow is the only part of rel an author decides. */}
          <InspectorToggleField
            label="Tell search engines not to follow (nofollow)"
            checked={value.nofollow === true}
            disabled={disabled}
            onCheckedChange={(next) => patch({ nofollow: next })}
          />

          {/* Browsers ignore download across origins, so it is only offered for a
          destination inside this store. */}
          {!isExternal ? (
            <InspectorToggleField
              label="Download instead of opening"
              checked={value.download === true}
              disabled={disabled}
              onCheckedChange={(next) => patch({ download: next })}
            />
          ) : null}
        </>
      ) : null}

      {description ? (
        <p className={cn(inspectorFieldHintClassName, "leading-relaxed")}>
          {description}
        </p>
      ) : null}
    </div>
  );
}

export function InspectorField({
  label,
  isFocused = false,
  onReset,
  children,
}: {
  label: string;
  isFocused?: boolean;
  /** Offered when this page stores a value the component has a default for. */
  onReset?: () => void;
  children: React.ReactNode;
}) {
  const codeDefaultFile = useContext(InspectorCodeDefaultContext);
  const labelText = (
    <label
      className={cn(
        inspectorFieldLabelClassName,
        "transition-colors",
        isFocused ? "text-primary font-medium" : "text-muted-foreground",
      )}
    >
      {label}
    </label>
  );
  // A code default edits the component for every place that renders it
  // without a value of its own; it is not this page's content.
  const labelElement = codeDefaultFile ? (
    <div className="flex flex-wrap items-center justify-between gap-1">
      {labelText}
      <span
        data-slot="inspector-code-default-badge"
        title={`Saved into ${codeDefaultFile}. Every place that renders this component without a value of its own shows it. It is not this page's content.`}
        className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 text-[10px] font-medium text-amber-700 dark:text-amber-300"
      >
        Component code default
      </span>
    </div>
  ) : (
    labelText
  );
  return (
    <div
      data-slot="inspector-content-field"
      data-content-store={codeDefaultFile ? "source-default" : "document"}
      className={cn(
        inspectorContentFieldClassName,
        isFocused
          ? "border-primary/40 bg-primary/5 ring-1 ring-primary/30"
          : "bg-muted/20",
      )}
    >
      {onReset ? (
        <div className="flex items-center justify-between gap-2">
          {labelElement}
          <button
            type="button"
            onClick={onReset}
            className="shrink-0 text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            title={`Remove this page's ${label} and show the component's default`}
          >
            Use code default
          </button>
        </div>
      ) : (
        labelElement
      )}
      <div className="w-full min-w-0">{children}</div>
    </div>
  );
}
