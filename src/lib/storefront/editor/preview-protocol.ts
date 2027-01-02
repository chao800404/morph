import {
  isContentBindingState,
  isContentUnavailableReason,
  isSelectionKind,
  type ContentBindingState,
  type ContentUnavailableReason,
  type EditableDescendantField,
  type SelectionKind,
} from "./selection-taxonomy";
import type { ElementContent } from "./component-uses";
import { isPlainIcon, type IconChoice } from "./page-icons";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import type { JsonValue } from "@/db/json";
import {
  isPreviewSpacingOverlayMode,
  type PreviewSpacingOverlayMode,
} from "./spacing-overlay";
import {
  installPreviewChannelBootstrap,
  installPreviewDocumentRestoreGuard,
} from "./preview-channel-bootstrap";

import {
  readAppliedStyleReport,
  type AppliedStyleReport,
} from "./preview-style-rules";

export type { PreviewSpacingOverlayMode } from "./spacing-overlay";

export type PreviewSectionProps =
  StorefrontPageDocument["sections"][number]["props"];

export type SectionPresentationToken = Readonly<{
  workspaceKey: string;
  templateId: string;
  routePath: string;
  sectionId: string;
  documentBasis:
    | Readonly<{ kind: "existing"; draftGeneration: number }>
    | Readonly<{ kind: "new-document"; createEpoch: string }>;
  overlayRevision: number;
  presentationRevision: number;
  operationId: string;
  /**
   * Astro only (option B, handoff/2026-11-24/astro-presentation-ack-options.md):
   * a basis token, sent after a confirmed reload with
   * `confirm-section-basis`, never with an overlay. It names the v2 boundary
   * the frame must hold exactly once, and the content snapshot
   * (`morph-content` stamp) the frame must have been rendered from;
   * `overlayRevision` is then 0 and `documentBasis` is Core's draft
   * generation in that snapshot. Absent on every Start token.
   */
  basis?: SectionPresentationBasis;
}>;

/** The content snapshot a page names as rendered from (`morph-content`). */
export type PreviewServedContent = Readonly<{
  ticket: number;
  instance: string;
}>;

export type SectionPresentationBasis = Readonly<{
  kind: "astro-boundary";
  /** `<nonce>:<rule>:<route sha256>:<start>:<end>`, the v2 boundary id. */
  identity: string;
  servedContent: PreviewServedContent;
  /**
   * D3 Hide: the section's visibility the page must show, for a basis the
   * editor issued from Core's stored section (category D2 design §2.6,
   * Codex review finding 9). `hidden`: exactly one `morph:h2 <identity>`
   * and no `morph:s2 <identity>`; `shown`: the boundary once and no h2.
   * Absent on a selection's basis, which is judged as `shown`.
   */
  expect?: "hidden" | "shown";
}>;

export function sameServedContent(
  left: PreviewServedContent | null | undefined,
  right: PreviewServedContent | null | undefined,
): boolean {
  if (!left || !right) return false;
  return left.ticket === right.ticket && left.instance === right.instance;
}

function sameSectionPresentationBasis(
  left: SectionPresentationBasis | undefined,
  right: SectionPresentationBasis | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === undefined && right === undefined;
  }
  return (
    left.kind === right.kind &&
    left.identity === right.identity &&
    left.expect === right.expect &&
    sameServedContent(left.servedContent, right.servedContent)
  );
}

export type SectionPresentationProof = Readonly<{
  token: SectionPresentationToken;
  previewKey: string;
  readyRound: number;
  previewDocumentId: string;
}>;

export function sameSectionPresentationToken(
  left: SectionPresentationToken,
  right: SectionPresentationToken,
) {
  return (
    left.workspaceKey === right.workspaceKey &&
    left.templateId === right.templateId &&
    left.routePath === right.routePath &&
    left.sectionId === right.sectionId &&
    left.documentBasis.kind === right.documentBasis.kind &&
    (left.documentBasis.kind === "existing"
      ? right.documentBasis.kind === "existing" &&
        left.documentBasis.draftGeneration ===
          right.documentBasis.draftGeneration
      : right.documentBasis.kind === "new-document" &&
        left.documentBasis.createEpoch === right.documentBasis.createEpoch) &&
    left.overlayRevision === right.overlayRevision &&
    left.presentationRevision === right.presentationRevision &&
    left.operationId === right.operationId &&
    sameSectionPresentationBasis(left.basis, right.basis)
  );
}

export type PreviewCatalogResponseBody = JsonValue;

const MAX_PREVIEW_CATALOG_RESPONSE_CHARS = 16 * 1024 * 1024;

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 20) return false;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return (
      value.length <= 1_000 &&
      value.every((item) => isJsonValue(item, depth + 1))
    );
  }
  if (!isRecord(value) || Object.keys(value).length > 1_000) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every((item) => isJsonValue(item, depth + 1));
}

function isBoundedCatalogResponseBody(
  value: unknown,
): value is PreviewCatalogResponseBody {
  if (!isJsonValue(value)) return false;
  try {
    return JSON.stringify(value).length <= MAX_PREVIEW_CATALOG_RESPONSE_CHARS;
  } catch {
    return false;
  }
}

export function parsePreviewSectionProps(
  value: unknown,
): PreviewSectionProps | null {
  if (!isRecord(value) || !isJsonValue(value)) return null;
  return value;
}

/**
 * Applies one live content edit to the previewed document.
 *
 * Reports whether the section was found rather than only returning a document.
 * A `map` that matches nothing is indistinguishable from one that matched and
 * changed nothing, so an edit addressed to a section the preview does not hold
 * was dropped in silence — the canvas kept the old content while the panel
 * showed the new, and nothing anywhere said so.
 */
export function applyPreviewSectionProps<
  TDocument extends {
    sections: readonly {
      id: string;
      enabled?: boolean;
      props?: Record<string, unknown> | null;
    }[];
  },
>(
  document: TDocument,
  update: {
    sectionId: string;
    props?: PreviewSectionProps;
    enabled?: boolean;
    resetKeys?: readonly string[];
  },
): { document: TDocument; matched: boolean } {
  let matched = false;
  const sections = document.sections.map((section) => {
    if (section.id !== update.sectionId) return section;
    matched = true;
    const props: Record<string, unknown> = {
      ...(section.props ?? {}),
      ...(update.props ?? {}),
    };
    for (const key of update.resetKeys ?? []) delete props[key];
    return {
      ...section,
      enabled:
        typeof update.enabled === "boolean" ? update.enabled : section.enabled,
      props,
    };
  });
  return matched
    ? { document: { ...document, sections }, matched }
    : { document, matched };
}

export type PreviewThemeFile = {
  path: string;
  content: string;
};

export type PreviewMessageChannel = Readonly<{
  targetOrigin: string;
  previewSession: string;
}>;

export type PreviewMessageEventSecurity = Readonly<{
  expectedOrigin: string;
  expectedSource: MessageEventSource | null;
  previewSession: string;
}>;

export type PreviewStyleSnapshot = Readonly<{
  fontSize: string;
  lineHeight: string;
  fontFamily: string;
  fontWeight: string;
  textAlign: string;
  paddingTop: string;
  paddingBottom: string;
  paddingLeft: string;
  paddingRight: string;
  marginTop: string;
  marginBottom: string;
  marginLeft: string;
  marginRight: string;
  color: string;
  backgroundColor: string;
  backgroundImage: string;
  borderRadius: string;
  borderTopLeftRadius: string;
  borderTopRightRadius: string;
  borderBottomRightRadius: string;
  borderBottomLeftRadius: string;
  borderTopWidth: string;
  borderTopStyle: string;
  borderTopColor: string;
  display: string;
  flexDirection: string;
  gap: string;
  width: string;
  height: string;
  minWidth: string;
  maxWidth: string;
  minHeight: string;
  maxHeight: string;
  boxSizing: string;
  position: string;
  top: string;
  left: string;
  zIndex: string;
  opacity: string;
  overflow: string;
  transform: string;
  alignItems: string;
  justifyContent: string;
}>;

export type PreviewSelectionRestoreTarget = Readonly<{
  sectionId: string;
  /** Compile-time source position, present when the build annotated it. */
  sourceLocation?: string;
  /**
   * An authored HTML id, and only when it is unique in the document.
   *
   * Preferred over a source position because it survives edits above the
   * element, which a position does not. Never the only identity carried: an
   * author is free to change or delete the id, and the same `id` written on a
   * component is a prop it may not pass on — so the position stays alongside
   * it as what the editor falls back to.
   */
  htmlId?: string;
  nodeId?: string;
  fieldPath?: string;
  /**
   * The `id` of the repeated-field row the element was in. `fieldPath` names
   * the row by index, which a reorder hands to another row; the id is what
   * the restore follows instead.
   */
  itemId?: string;
  elementKey?: string;
  fieldKey?: string;
  isSection?: boolean;
}>;

export type PreviewEditableNode = Readonly<{
  branch?:Readonly<{children:boolean;open:boolean;more?:number;next?:string;omitted?:number;trail?:readonly string[];revision?:string}>;
  astroLayer?: Readonly<{ count: number; index: number; selected: boolean; limited?: boolean }>;
  id: string;
  parentId: string | null;
  sectionId: string;
  label: string;
  kind: SelectionKind;
  tagName: string | null;
  /** Authored HTML id, when the element has one. Display metadata only. */
  htmlId?: string;
  /**
   * Identity that survives edits to the file, when the element has one.
   *
   * Only such an element can carry a style bound to one instance, so which
   * elements have one is worth showing — but not as the label. A
   * platform-written identity reads as `el-a3f9c2b4d1e0`, which names nothing;
   * putting it where "Heading" goes would make the tree unreadable.
   */
  stableId?: string;
  target: PreviewSelectionRestoreTarget;
}>;

export type EditorToPreviewMessage =
 | { type:"morph:storefront-preview-layers"; revision:string; id:string; action:"expand"|"collapse"|"more" }
  | {
      type: "morph:storefront-preview-sample-pin";
      previewDocument: string;
      frameNavigationEpoch: number;
      requestId: number;
      x: number;
      y: number;
    }
  | {
      type: "morph:storefront-preview-activate-viewport-frame";
      previewDocument: string;
      frameNavigationEpoch: number;
      requestId: number;
    }
  | {
      type: "morph:storefront-preview-scroll-to";
      intentId: number;
      rootGeneration: number;
      previewDocument: string;
      frameNavigationEpoch: number;
      y: number;
      reason: "outer" | "reveal" | "restore" | "comment";
    }
  | {
      /**
       * What this editor can read back, sent after every ready. The bridge
       * keeps it for that document only and reports `code-default` fields
       * after it; an older editor never sends it and gets the section.
       */
      type: "morph:storefront-preview-editor-capabilities";
      capabilities: EditorCapability[];
      /**
       * The ready this answers, as its envelope named it. The bridge accepts
       * the message only for its own document; an id missing, malformed or
       * naming an older document is ignored. Round identity, not authority.
       */
      previewDocument: string;
    }
  | {
      /**
       * Liveness probe for a preview that was ready once but may have lost its
       * sandbox port. The response is deliberately a separate message rather
       * than reusing `ready`, so readiness remains tied to document startup.
       */
      type: "morph:storefront-preview-ping";
      heartbeatId: number;
    }
  | {
      type: "morph:storefront-preview-request-size";
      /** Monotonically increasing request identity used to reject stale layout. */
      measurementRevision: number;
    }
  | { type: "morph:storefront-preview-request-structure" }
  | {
      /**
       * The preview's server now reads the author's saved content (a content
       * sync it confirmed, docs/astro-theme-plan.md 6.5): load the page's
       * content again. Carries no content; the page reads it where it always
       * does.
       */
      type: "morph:storefront-preview-refresh-content";
    }
  | {
      /**
       * Ends the text being typed into on the canvas: kept (`commit`), which
       * sends it as an ordinary inline commit, or put back as it was. Asked
       * by the editor before it leaves the page, after the author chose.
       */
      type: "morph:storefront-preview-finish-inline-text";
      commit: boolean;
      /**
       * Names this one request. The commit it produces carries it back, and
       * the editor checks it against what it asked for; the preview only
       * echoes it, and saying it does not make a commit anything special.
       */
      requestId: number;
    }
  | {
      /** The text asked for is written in one place: it can be typed over. */
      type: "morph:storefront-preview-begin-source-text";
      requestId: number;
    }
  | {
      /** What was typed was not written: the page shows the old text again. */
      type: "morph:storefront-preview-restore-source-text";
      requestId: number;
    }
  | {
      /**
       * A text of the source being typed in the Content panel: the page shows
       * `value` where it says `text`, until the source is written. Null when
       * it was not.
       */
      type: "morph:storefront-preview-draft-source-text";
      text: string;
      value: string | null;
      /** Which of the selection's contents say it (`contentId`), if known. */
      places?: readonly string[];
    }
  | {
      type: "morph:storefront-preview-request-selection-style";
      styleRevision?: number;
      /** A text just written: whether the page's own code draws it now. */
      written?: Readonly<{ id: number; text: string; replaced: string }>;
    }
  | {
      /** Which icons the package has that `file` has one from. */
      type: "morph:storefront-preview-request-icons";
      requestId: number;
      file: string;
      module: string;
      /** The icon that is there now. */
      name: string;
      query: string;
    }
  | {
      type: "morph:storefront-preview-set-selection-mode";
      layerRevision?:string;
      enabled: boolean;
      restoreTarget?: PreviewSelectionRestoreTarget;
      /** Monotonically increasing editor intent, used to reject stale replies. */
      selectionRevision?: number;
    }
  | {
      type: "morph:storefront-preview-set-spacing-overlay";
      mode: PreviewSpacingOverlayMode;
    }
  | { type: "morph:storefront-preview-set-viewport-height"; height: number }
  | {
      type: "morph:storefront-preview-set-route";
      templateId: string;
      /** null keeps the template renderer active when no source route is selected. */
      routePath: string | null;
      /**
       * Echoed by the page's `morph:storefront-preview-route-applied` once it
       * is on the route, so the editor can tell the answer to its latest
       * request from an older one. Absent from an editor that asks for none.
       */
      routeRequestId?: number;
      navigationIntent?: "author" | "frame-follow";
      followEpoch?: number;
    }
  | {
      type: "morph:storefront-preview-set-section";
      sectionId: string | null;
      /** Preserve the editor's current selection while the route context changes. */
      restoreTarget?: PreviewSelectionRestoreTarget;
      /** Monotonically increasing selection intent used to reject stale replies. */
      selectionRevision?: number;
    }
  | {
      type: "morph:storefront-preview-set-selection-field-path";
      sectionId: string;
      fieldPath: string;
    }
  | { type: "morph:storefront-preview-set-section-order"; sectionIds: string[] }
  | {
      type: "morph:storefront-preview-update-section-props";
      sectionId: string;
      props?: PreviewSectionProps;
      enabled?: boolean;
      presentationToken?: SectionPresentationToken;
      /**
       * Keys removed after \`props\` is merged, so the component's own default
       * renders again. Merging alone can only add or replace a value.
       */
      resetKeys?: string[];
    }
  | {
      /**
       * Astro only (option B): asks a page that navigates as documents
       * whether it shows `presentationToken.basis`. Applies nothing and
       * refreshes nothing; answered with the presentation ack. Sent only to
       * a frame whose ready named `astro-basis-ack-v1`.
       */
      type: "morph:storefront-preview-confirm-section-basis";
      presentationToken: SectionPresentationToken;
    }
  | {
      type: "morph:storefront-preview-update-theme-files";
      files: PreviewThemeFile[];
      styleRevision: number;
      sourceGeneration?: number;
      /**
       * Style-only updates compile CSS without replacing the rendered Theme
       * tree. The selected element already carries the final value inline.
       */
      renderDocument?: boolean;
    }
  | {
      /** The sandbox finished writing this source revision. */
      type: "morph:storefront-preview-theme-files-written";
      styleRevision: number;
      fixedPage?: { routePath: string; added: boolean };
    }
  | {
      /** Authenticated public catalog DTO returned for a preview loader. */
      type: "morph:storefront-preview-catalog-response";
      requestId: number;
      ok: boolean;
      status: number;
      body: JsonValue;
    }
  | {
      type: "morph:storefront-preview-update-selection-style";
      styles: Record<string, string>;
      targetElement: string;
      /**
       * `file:line:column` of the element being restyled.
       *
       * `targetElement` is the AST patch key, which for an unmarked element is
       * only `line:column` and matches no DOM attribute. The full position is
       * what lets the preview find the element for live feedback.
       */
      sourceLocation?: string | null;
    }
  | { type: "morph:storefront-preview-reset-selection-style-preview" }
  | {
      type: "morph:storefront-preview-update-selection-field";
      /**
       * The section the Inspector is typing into. Required: the frame applies
       * the post only to this section, and only while it is the one selected
       * there; a post naming none is refused, never applied to whatever the
       * frame has selected. Sent only to a frame that announced
       * `selection-field-section` on its ready.
       */
      sectionId: string;
      fieldKey: string;
      fieldPath: string | null;
      value: string;
    };

/** L1.5a (docs/astro-theme-plan.md 3.6.2.2). */
export type PreviewSelectionBoundary = Readonly<{
  /**
   * The v2 boundary id (`<nonce>:<rule>:<route sha256>:<start>:<end>`, at
   * most 99 characters), sent only to an editor that announced
   * `astro-identity-v2`; otherwise null. A hint Core verifies, never trusted.
   */
  marker: string | null;
  selectable: boolean;
  reason: string | null;
}>;

/** Bound of `previewBoundary.marker` (v1 was 40; a v2 id is at most 99). */
const MAX_PREVIEW_BOUNDARY_MARKER = 128;

function isNullablePreviewBoundary(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isRecord(value)) return false;
  return (
    isNullableBoundedString(value.marker, MAX_PREVIEW_BOUNDARY_MARKER) &&
    typeof value.selectable === "boolean" &&
    isNullableBoundedString(value.reason, 40)
  );
}

const isElementContents = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length <= 120 &&
  value.every(
    (entry) =>
      isRecord(entry) &&
      isBoundedString(entry.at, 400) &&
      (entry.version === undefined || isBoundedString(entry.version, 16)) &&
      isBoundedString(entry.tag, 100) &&
      isBoundedString(entry.text, 2000) &&
      Array.isArray(entry.path) &&
      entry.path.length <= 32 &&
      entry.path.every((step) => isBoundedString(step, 520)) &&
      (entry.group === null || isSafeRevision(entry.group)) &&
      (entry.empty === undefined || entry.empty === true) &&
      (entry.hidden === undefined || entry.hidden === true) &&
      (entry.language === undefined || isBoundedString(entry.language, 40)) &&
      (entry.icon === undefined ||
        (isBoundedString(entry.icon, 8_000) && isPlainIcon(entry.icon))) &&
      (entry.graphic === undefined || entry.graphic === true) &&
      (entry.selected === undefined || entry.selected === true),
  );

export type PreviewSelectionMessage = {
  type: "morph:storefront-preview-select-section";
  sectionId: string;
  componentType: string;
  kind: SelectionKind;
  nodeId?: string;
  sourceFilePath: string | null;
  /** `file:line:column`, present when the preview could annotate the element. */
  sourceLocation?: string | null;
  /**
   * L1.5a (docs/astro-theme-plan.md 3.6.2.2): the source version the
   * location belongs to, when the preview recorded one.
   */
  sourceVersion?: string | null;
  /** L1.5a: the boundary candidate the element sits in. Never a binding. */
  previewBoundary?: PreviewSelectionBoundary | null;
  /**
   * P6 (M2 PR-I): the sha256 (64 hex) of the file the element's
   * `sourceLocation` is in, as the preview transformed it
   * (`data-morph-loc-s`). Sent only under `astro-identity-v2`. Design
   * compares it with Core's snapshot; it is never write authority, and L1.5a
   * keeps using `sourceVersion`.
   */
  sourceDigest?: string | null;
  /**
   * L1.5a: `enclosing` when the click landed where nothing is located
   * (inside an island) and the element around it was selected instead.
   */
  locatedAt?: "enclosing" | null;
  /** What drew the element, inside out (`elementRenderPath`). A hint. */
  renderPath?: readonly string[];
  /** The element's own text as the page shows it (`elementOwnText`). */
  ownText?: string | null;
  /** The language the page says it is in there, its `lang`. */
  language?: string;
  /** The write asked about, when the page's code draws another text. */
  undrawnWrite?: number;
  /** The write asked about, when other places of the page changed with it. */
  sharedWrite?: Readonly<{ id: number; places: number }>;
  /** What is inside it, or around it in its component (`elementContents`). */
  contents?: readonly ElementContent[];
  elementKey: string | null;
  fieldKey: string | null;
  field: string | null;
  fieldPath: string | null;
  /** The repeated-field row the element is in, by its persistent `id`. */
  itemId?: string | null;
  /** Why the element offers no content to edit, when the preview can say. */
  contentUnavailable?: ContentUnavailableReason | null;
  /** Provenance for the selected value; descriptive only, never write authority. */
  bindingState?: ContentBindingState | null;
  /** Monotonically increasing editor intent, used to reject stale replies. */
  selectionRevision?: number;
  descendantFields: readonly EditableDescendantField[];
  tagName: string;
  role: string | null;
  inputType: string | null;
  styleRevision: number;
  className: string;
  isSection: boolean;
  inspectorOverride: string | null;
  computedStyle: PreviewStyleSnapshot | null;
  parentComputedStyle: PreviewStyleSnapshot | null;
  sectionComputedStyle: PreviewStyleSnapshot | null;
  /**
   * Where the element sits in the preview document, in its own CSS pixels.
   *
   * The editor cannot measure it: the preview is a cross-origin frame, and it
   * is rendered at full height inside a canvas that pans by transform rather
   * than scrolling, so there is no scroll position to read either. Reported so
   * a selection made in the tree can be brought into view.
   */
  documentRect?: { top: number; height: number } | null;
  /**
   * The page's CSS rules that match the element, for an element of an
   * `.astro` file. Absent from a bridge that does not report them.
   */
  styleRules?: AppliedStyleReport | null;
};

/**
 * What a preview page can say on ready that its bridge can do. Known tokens
 * only: anything else a page names is dropped.
 *
 * - `selection-field-section`: it reads the `sectionId` an
 *   `update-selection-field` post names, and applies the post only to that
 *   section while it is the one selected.
 * - `astro-identity-v2` (M2 PR-I): it can report the v2 boundary id and
 *   `sourceDigest`, and does so only once the editor names the same token.
 */
export const PREVIEW_CAPABILITIES = [
  "layer-window-v1",
  "viewport-frame",
  "selection-field-section",
  "code-default-selection",
  "astro-identity-v2",
  "section-presentation-ack-v1",
  // Option B: a page that navigates as documents answers
  // `confirm-section-basis` and names its `morph-content` stamp in ready.
  "astro-basis-ack-v1",
] as const;
export type PreviewCapability = (typeof PREVIEW_CAPABILITIES)[number];

/**
 * What this editor can read back from a preview page. An editor names these
 * after every ready; a bridge that does not hear `code-default-selection`
 * reports a proven component default as the section it sits in, never as an
 * editable field. One that does not hear `astro-identity-v2` sends
 * `previewBoundary.marker: null` and no `sourceDigest`, which an editor
 * older than v2 accepts. The token only selects that format: neither the
 * editor nor Core treats an identity as confirmed because of it.
 */
export const EDITOR_CAPABILITIES = [
  "layer-window-v1",
  "code-default-selection",
  "astro-identity-v2",
] as const;
export type EditorCapability = (typeof EDITOR_CAPABILITIES)[number];
const MAX_PREVIEW_CAPABILITIES = 16;

/**
 * The capabilities a ready names, known ones only, each once; an empty list
 * for anything absent, malformed or longer than the bound.
 */
function parsePreviewCapabilities(value: unknown): PreviewCapability[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_PREVIEW_CAPABILITIES ||
    !value.every((token) => isBoundedString(token, 64))
  ) {
    return [];
  }
  return PREVIEW_CAPABILITIES.filter((known) => value.includes(known));
}

/** A resource the preview page asked for and did not get. */
export type PreviewResourceFailure = Readonly<{ path: string; status: number }>;

/**
 * Points a loading preview page reports passing, each once, in whatever order
 * the page reaches them: module scripts run before `DOMContentLoaded`, so the
 * bridge can start before the document is parsed.
 */
export const PREVIEW_LOAD_MILESTONES = [
  "script",
  "dom",
  "bridge",
  "load",
  "ready",
] as const;
export type PreviewLoadMilestone = (typeof PREVIEW_LOAD_MILESTONES)[number];

// Telemetry only. The envelope names the document, the epoch its committed route.
export const PREVIEW_SCROLL_LIMIT = 1_000_000;
// Round once in CSS pixels, including the scaled editor mirror.
export function previewScrollPixel(value: number) {
  return Math.round(value);
}
export type PreviewScrollMetrics = {
  rootGeneration: number;
  /** The scroll-to this report settles: applied, or dropped because the
   * user took over inside the frame first. `y` is where the page is. */
  intentId?: number;
  canRestore?: boolean;
  type: "morph:storefront-preview-scroll-metrics";
  frameNavigationEpoch: number;
  root: "window" | "element" | "unavailable";
  origin: number;
  y: number;
  scrollHeight: number;
  innerHeight: number;
  innerWidth: number;
  cause: "scroll" | "resize" | "content" | "nav" | "ready";
};

export type PreviewToEditorMessage =
  | {
      type: "morph:storefront-preview-pin-sample";
      frameNavigationEpoch: number;
      requestId: number;
      documentY: number;
      scrollHeight: number;
      hit: boolean;
    }
  | {
      type: "morph:storefront-preview-viewport-frame-active";
      frameNavigationEpoch: number;
      requestId: number;
    }
  | PreviewScrollMetrics
  | {
      type: "morph:storefront-preview-ready";
      /**
       * When this document began loading: its navigation start on the wall
       * clock (`performance.timeOrigin`, epoch ms). Absent from a bridge
       * that names none; such a document is credited with no start the
       * editor launched from.
       */
      documentStartedAt?: number;
      /**
       * Which dev server instance served this page, as the page itself saw
       * it (`previewServedInstanceFromEntries`). Absent where the transport
       * names none.
       */
      servedInstance?: PreviewServedInstanceReport;
      /**
       * What this page's bridge can do (`PREVIEW_CAPABILITIES`), for this
       * page only. Absent means none: an older bridge names nothing, and the
       * editor sends it nothing that needs one.
       */
      capabilities?: PreviewCapability[];
      /**
       * The content snapshot this document's response named
       * (`morph-content`), from a page that navigates as documents. Narrowing
       * evidence for the basis ack only; absent everywhere else.
       */
      servedContent?: PreviewServedContent;
      /**
       * D3 Hide: the boundary nonce this page's `morph:s2`/`morph:h2`
       * markers carry, from a page that navigates as documents. The editor
       * builds a stored section's basis identity with it (from Core's
       * instance), and the page still counts only markers of its own nonce.
       * Narrowing only, as every frame claim is; absent everywhere else.
       */
      boundaryNonce?: string;
      /**
       * Said by a document that got its channel from the editor's verified
       * offer (preview-channel-bootstrap.ts), once, in its first ready. The
       * editor takes such a ready only for a nonce it offered.
       */
      bootstrapNonce?: string;
    }
  | {
      type: "morph:storefront-preview-section-presentation-ack";
      operationId: string;
      token: SectionPresentationToken;
      status: "applied" | "not-applied";
      reason?: "section-missing" | "superseded";
    }
  | {
      /**
       * Why a preview page may never announce itself.
       *
       * Sent by a classic script that runs before either module graph, because
       * a module that fails to load stops its whole graph — including the
       * bridge that would otherwise say so — and the editor is left waiting
       * out its timeout with nothing to show for it. Observation, except for
       * a graph broken by the proxy's interruption status, which the editor
       * answers with its bounded reconnect (preview-runtime-interruption.ts).
       */
      type: "morph:storefront-preview-diagnostic";
      kind: "script-failed" | "load-summary";
      /** Resources that answered with an error status, as Resource Timing saw them. */
      failures: readonly PreviewResourceFailure[];
      /** Page scripts whose module graph failed to load. */
      failedScripts: readonly string[];
      /** Time since the page's first script ran. */
      elapsedMs: number;
    }
  | {
      /**
       * That a loading page is still moving, from the same first script.
       *
       * Lets the editor tell a slow page from a stopped one. A claim from a
       * frame that runs Theme JavaScript, so it can only ever make the editor
       * wait — within its own overall limit — never make it act.
       */
      type: "morph:storefront-preview-diagnostic";
      kind: "progress";
      /** Milestones reached so far, each once, in the order reached. */
      reached: readonly PreviewLoadMilestone[];
      /** Resources that have finished loading, counted as they finished. */
      resources: number;
      elapsedMs: number;
    }
  | {
      type: "morph:storefront-preview-pong";
      heartbeatId: number;
      /**
       * The document began the reload a failed hot import asks for and is
       * still up: it answers, but confirms no revision until a new document
       * replaces it. Absent otherwise, including from an older bridge.
       */
      reloading?: true;
    }
  | {
      /**
       * An undo shortcut pressed while focus was inside the preview.
       *
       * The canvas is an iframe, so a key pressed there never reaches the
       * editor's own listener. Someone who has just clicked an element to
       * select it has focus in the iframe, which is exactly when they are most
       * likely to press undo — so without forwarding, the shortcut appears to
       * work only sometimes.
       */
      type: "morph:storefront-preview-history-shortcut";
      direction: "undo" | "redo";
    }
  | {
      /**
       * Trusted human interaction inside the preview iframe, throttled by the
       * bridge. Never sent for animations, programmatic scroll, HMR, polling,
       * or heartbeats.
       */
      type: "morph:storefront-preview-user-activity";
    }
  | {
      type: "morph:storefront-preview-size";
      height: number;
      /** Echoes the request whose route/source layout was measured. */
      measurementRevision: number;
    }
  | {
      type: "morph:storefront-preview-structure";
      layerView?: readonly PreviewEditableNode[];
      unavailable?:boolean;
      nodes: readonly PreviewEditableNode[];
      /**
       * The route pattern the page was rendering when it reported, as its
       * router matched it (`/aboutus`, `/products/$slug`).
       *
       * A preview starts on `/` and navigates to the route the editor asked
       * for, reporting along the way; without this the editor filed the home
       * page's nodes under whichever route was selected. Absent from a page
       * with no router to ask, which is then taken at its word as before.
       */
      routePath?: string;
      frameNavigationEpoch?: number;
    }
  | {
      /**
       * The page's answer to the set-route that carried `routeRequestId`,
       * sent once it is there.
       *
       * `routePath` is the route pattern its router shows after navigating:
       * where the page is, which is not always where it was sent. null says
       * one thing only: this page has no router, so it stays on the one page
       * it shows, whose content is kept by its own address. A page with a
       * router never answers null.
       *
       * A router with no route for the page asked for (a document built
       * before the page was added) still navigates and still answers: it
       * shows its not-found page under the root route, so `routePath` reads
       * `/`, with status `applied`. `routeMatched: false` is how that answer
       * is told from the page having gone Home: the router's own route tree
       * has no route for the path asked for. It is said only when the router
       * could be asked and said so; absent, nothing is known either way (an
       * older bridge, or a router that cannot be asked), and the answer is
       * read as before. It is a field and not a status, since a parser that
       * does not know a status drops the whole answer.
       */
      type: "morph:storefront-preview-route-applied";
      routeRequestId: number;
      routePath: string | null;
      status?: "applied" | "superseded";
      routeMatched?: false;
    }
  | {
      type: "morph:storefront-preview-theme-files-applied";
      styleRevision: number;
      fixedPageApplied?: true;
    }
  | {
      type: "morph:storefront-preview-theme-files-failed";
      styleRevision: number;
    }
  | {
      /** Read-only catalog request delegated to the authenticated editor. */
      type: "morph:storefront-preview-catalog-request";
      requestId: number;
      page: number;
      handle?: string;
    }
  | PreviewSelectionMessage
  | {
      /**
       * The gap left by a component whose file was deleted, clicked.
       *
       * Deleting is allowed and recoverable, but the way back lived in a panel
       * the author had to know to open. The gap is where they are already
       * looking, so it carries the route to its own undo.
       */
      type: "morph:storefront-preview-open-file-history";
      path: string;
    }
  | {
      type: "morph:storefront-preview-commit-inline-text";
      sectionId: string;
      fieldKey: string;
      fieldPath: string;
      value: string;
      /**
       * The text the edit started from. The editor saves the value only when
       * this is the stored value: rendered text that differs from it was
       * changed on the way to the page, and typing over it is not an edit of
       * the field.
       */
      originalValue: string;
      /**
       * The editor's `finish-inline-text` request this commit answers, when
       * it does. Echoed, not trusted: see `isRequestedInlineFinishCommit`.
       */
      finishRequestId?: number;
    }
  | {
      /**
       * Text on the canvas was opened for typing (`editing: true`), or the
       * edit ended, committed or not. While one is open the typed text lives
       * only in the preview, so the editor counts it as unsaved and asks the
       * author before leaving. Sent after any commit of the same edit.
       */
      type: "morph:storefront-preview-inline-text-editing";
      editing: boolean;
    }
  | {
      /**
       * A double click on text bound to a field that is not the stored value,
       * so it was not opened for typing. The editor says where to edit it.
       */
      type: "morph:storefront-preview-inline-text-refused";
      sectionId: string;
      fieldPath: string;
    }
  | {
      /**
       * The author wants to type over the selected element's text, which is
       * no field. The editor looks for where the source holds it. Null when
       * the element's text is in several pieces.
       */
      type: "morph:storefront-preview-request-source-text";
      requestId: number;
      text: string | null;
    }
  | {
      /** Null when the page cannot say which icons there are. */
      type: "morph:storefront-preview-icons";
      requestId: number;
      icons: readonly IconChoice[] | null;
    }
  | {
      /** What was typed over the text `requestId` asked for. */
      type: "morph:storefront-preview-commit-source-text";
      requestId: number;
      value: string;
    }
  | {
      /**
       * A button of the bar over the selection. The editor holds what is
       * selected; `x` and `y` are where in the frame a comment on it goes.
       */
      type: "morph:storefront-preview-selection-action";
      action: "comment" | "code";
      x: number;
      y: number;
    }
  | {
      type: "morph:storefront-preview-commit-sibling-reorder";
      sectionId: string;
      sourceFilePath: string;
      draggedNodeId: string;
      targetNodeId: string;
    }
  | {
      /**
       * Two sections exchanged by dragging one onto the other on the canvas.
       *
       * Sections are ordered by the route source, not by the element tree, so
       * this carries identities rather than a source position and is applied
       * through the same rewrite the sidebar's drag uses.
       */
      type: "morph:storefront-preview-commit-section-reorder";
      draggedSectionId: string;
      targetSectionId: string;
    }
  | {
      type: "morph:storefront-preview-commit-array-item-reorder";
      sectionId: string;
      draggedFieldPath: string;
      targetFieldPath: string;
    }
  | {
      /**
       * Where the pointer is during a reorder drag, so the canvas can follow it.
       *
       * A native drag suppresses wheel events, so the canvas cannot be scrolled
       * by hand while one is in flight and only the sections already on screen
       * could be dropped on. The preview reports the pointer in its own
       * coordinates and the editor decides, because only the editor knows where
       * its visible region currently sits.
       */
      type: "morph:storefront-preview-drag-autoscroll";
      phase: "move" | "end";
      clientX: number;
      clientY: number;
    }
  | { type: "morph:storefront-preview-reset-canvas" }
  | {
      type: "morph:storefront-preview-wheel";
      deltaY: number;
      deltaMode: number;
      ctrlKey: boolean;
      clientX: number;
      clientY: number;
    }
  | {
      type: "morph:storefront-preview-pointer";
      phase: "down" | "up" | "cancel" | "move";
      pointerId: number;
      screenX: number;
      screenY: number;
    };

/**
 * The `Server-Timing` metric a local preview server names itself in, on every
 * response it gives (document, modules, the HMR relay). Read by the page
 * through the Performance API, where a response's own headers are not
 * otherwise visible to script.
 */
export const PREVIEW_SERVED_INSTANCE_TIMING = "morph-instance";

/**
 * The `Server-Timing` metric an Astro Live Preview's Worker names the content
 * snapshot a page was rendered from in: `<ticket>.<instance>`, on the page
 * response only (`previewServedContentTiming`, theme-preview-start-runtime.ts,
 * which pins that snapshot for the whole request). Narrowing evidence for the
 * basis ack: the editor accepts an ack only when it equals what Core
 * confirmed; Core never reads it.
 */
export const PREVIEW_SERVED_CONTENT_TIMING = "morph-content";

/**
 * The `Server-Timing` metric the HTTP HMR relay names, on a page's response,
 * how far it was when the page was asked for: `<sequence>.<affecting>`, its
 * last payload and its count of written files a page may show
 * (`previewHttpHmrPluginSource`).
 */
export const PREVIEW_SERVED_WRITES_TIMING = "morph-writes";

/** The document's own stamp; null when its response named none. */
export function previewServedWritesFromEntries(
  entries: readonly Readonly<{
    kind: "navigation" | "script" | "other";
    writes: string | null;
  }>[],
): Readonly<{ sequence: number; affecting: number }> | null {
  const stamp = entries.find((entry) => entry.kind === "navigation")?.writes;
  const match = /^(\d{1,15})\.(\d{1,15})$/.exec(stamp ?? "");
  return match
    ? { sequence: Number(match[1]), affecting: Number(match[2]) }
    : null;
}

const SERVED_CONTENT_INSTANCE = /^[A-Za-z0-9-]{8,64}$/;

/** A served content from its stamp text or its JSON form; null if neither. */
export function parsePreviewServedContent(
  value: unknown,
): PreviewServedContent | null {
  let ticket: unknown;
  let instance: unknown;
  if (typeof value === "string") {
    const match = /^([1-9]\d{0,15})\.([A-Za-z0-9-]{8,64})$/.exec(value);
    if (!match) return null;
    ticket = Number(match[1]);
    instance = match[2];
  } else if (isRecord(value)) {
    ticket = value.ticket;
    instance = value.instance;
  } else {
    return null;
  }
  if (
    typeof ticket !== "number" ||
    !Number.isSafeInteger(ticket) ||
    ticket < 1 ||
    typeof instance !== "string" ||
    !SERVED_CONTENT_INSTANCE.test(instance)
  ) {
    return null;
  }
  return { ticket, instance };
}

/**
 * The content snapshot the document's own response named. Only the
 * navigation entry counts: the snapshot is the page's, and a module or other
 * resource names none.
 */
export function previewServedContentFromEntries(
  entries: readonly Readonly<{
    kind: "navigation" | "script" | "other";
    content: string | null;
  }>[],
): PreviewServedContent | null {
  const navigation = entries.find((entry) => entry.kind === "navigation");
  return navigation ? parsePreviewServedContent(navigation.content) : null;
}

/**
 * One dev server instance of a preview: the transport's session (one per
 * process that runs previews) and the start within it. `serial` orders
 * instances of one preview inside one session and means nothing across
 * sessions.
 */
export type PreviewServedInstance = Readonly<{
  session: string;
  serial: number;
}>;

/**
 * What a page can say about the instance that served it.
 *
 * `known` — every response that reached a server named the same instance.
 * `mixed` — two instances served parts of it: a restart landed mid-load.
 * `missing` — a server named itself on some responses and not on another.
 */
export type PreviewServedInstanceReport =
  | Readonly<{ kind: "known"; instance: PreviewServedInstance }>
  | Readonly<{ kind: "mixed" }>
  | Readonly<{ kind: "missing" }>;

const SERVED_INSTANCE_SESSION = /^[A-Za-z0-9-]{8,64}$/;

export function formatPreviewServedInstance(
  instance: PreviewServedInstance,
): string {
  return `${instance.session}.${instance.serial}`;
}

/** An instance from its header text, or from its JSON form; null if neither. */
export function parsePreviewServedInstance(
  value: unknown,
): PreviewServedInstance | null {
  let session: unknown;
  let serial: unknown;
  if (typeof value === "string") {
    const dot = value.lastIndexOf(".");
    if (dot <= 0) return null;
    session = value.slice(0, dot);
    serial = Number(value.slice(dot + 1));
  } else if (isRecord(value)) {
    session = value.session;
    serial = value.serial;
  } else {
    return null;
  }
  if (typeof session !== "string" || !SERVED_INSTANCE_SESSION.test(session)) {
    return null;
  }
  if (
    typeof serial !== "number" ||
    !Number.isSafeInteger(serial) ||
    serial < 1
  ) {
    return null;
  }
  return { session, serial };
}

function parsePreviewServedInstanceReport(
  value: unknown,
): PreviewServedInstanceReport | null {
  if (!isRecord(value)) return null;
  if (value.kind === "mixed" || value.kind === "missing") {
    return { kind: value.kind };
  }
  if (value.kind !== "known") return null;
  const instance = parsePreviewServedInstance(value.instance);
  return instance ? { kind: "known", instance } : null;
}

/** One response as the page's Performance API recorded it. */
export type PreviewServedTiming = Readonly<{
  kind: "navigation" | "script" | "other";
  sameOrigin: boolean;
  transferSize: number;
  /** The `morph-instance` description, or null where the response had none. */
  instance: string | null;
}>;

/**
 * Which instance served the page, from its own responses.
 *
 * Only responses that reached a server count: a response read from the
 * browser cache (`transferSize` 0) carries the headers of whichever server
 * first sent it — Vite's dependency chunks are immutable and cached for a
 * year — so it says nothing about the server answering now. A revalidated
 * response is the current server's answer and counts. Null when no response
 * named an instance at all: a transport that names none.
 */
export function previewServedInstanceFromEntries(
  entries: readonly PreviewServedTiming[],
): PreviewServedInstanceReport | null {
  const answered = entries.filter(
    (entry) =>
      entry.sameOrigin &&
      entry.transferSize > 0 &&
      (entry.kind === "navigation" || entry.kind === "script"),
  );
  if (!answered.some((entry) => entry.instance !== null)) return null;
  const named = answered.map((entry) =>
    entry.instance === null ? null : parsePreviewServedInstance(entry.instance),
  );
  if (named.some((instance) => instance === null)) return { kind: "missing" };
  const distinct = new Set(
    named.map((instance) => formatPreviewServedInstance(instance!)),
  );
  if (distinct.size > 1) return { kind: "mixed" };
  return { kind: "known", instance: named[0]! };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

const PREVIEW_SESSION_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPreviewSession(value: unknown): value is string {
  return isBoundedString(value, 100) && PREVIEW_SESSION_PATTERN.test(value);
}

function isExactHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, item]) => key.length <= 100 && isBoundedString(item, 20_000),
    )
  );
}

function isPreviewThemeFile(value: unknown): value is PreviewThemeFile {
  return (
    isRecord(value) &&
    isBoundedString(value.path, 500) &&
    isBoundedString(value.content, 2_000_000)
  );
}

function isNullableBoundedString(
  value: unknown,
  maxLength: number,
): value is string | null {
  return value === null || isBoundedString(value, maxLength);
}

function isNullableHtmlTagName(value: unknown): value is string | null {
  return (
    value === null ||
    (isBoundedString(value, 32) && /^[a-z][a-z0-9-]*$/.test(value))
  );
}

function parseEditableDescendantFields(
  value: unknown,
): EditableDescendantField[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) return null;
  const result: EditableDescendantField[] = [];
  const identities = new Set<string>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isBoundedString(item.fieldKey, 200) ||
      !isNullableBoundedString(item.fieldPath, 500) ||
      (item.sectionId !== undefined &&
        !isNullableBoundedString(item.sectionId, 100)) ||
      (item.itemId !== undefined && !isNullableBoundedString(item.itemId, 200))
    ) {
      return null;
    }
    // Optional on the wire: a preview that has not reloaded yet sends bindings
    // without it, and rejecting the whole message would break selection
    // entirely rather than degrade one attribution.
    const sectionId =
      typeof item.sectionId === "string" ? item.sectionId : null;
    // Two sections may legitimately expose the same field name, so the section
    // is part of what makes a binding distinct.
    const identity = `${sectionId ?? ""}\u0000${item.fieldKey}\u0000${item.fieldPath ?? ""}`;
    if (identities.has(identity)) continue;
    identities.add(identity);
    result.push({
      fieldKey: item.fieldKey,
      fieldPath: item.fieldPath,
      sectionId,
      ...(typeof item.itemId === "string" ? { itemId: item.itemId } : {}),
    });
  }
  return result;
}

function parsePreviewSelectionRestoreTarget(
  value: unknown,
): PreviewSelectionRestoreTarget | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !isBoundedString(value.sectionId, 100)) return null;
  // A compile-time source position is an identity in its own right: it is the
  // only one a component with no authored markers has. Leaving it out rejected
  // every such node, and because one bad node fails the whole message, a single
  // marker-free element made the entire structure unusable — the panel kept
  // showing whatever it had last accepted.
  const identityKeys = [
    "htmlId",
    "nodeId",
    "fieldPath",
    "elementKey",
    "fieldKey",
    "sourceLocation",
  ] as const;
  if (
    !identityKeys.some((key) => value[key] !== undefined) &&
    value.isSection !== true
  ) {
    return null;
  }
  if (
    (value.htmlId !== undefined && !isBoundedString(value.htmlId, 200)) ||
    (value.nodeId !== undefined && !isBoundedString(value.nodeId, 200)) ||
    (value.fieldPath !== undefined && !isBoundedString(value.fieldPath, 500)) ||
    (value.itemId !== undefined && !isBoundedString(value.itemId, 200)) ||
    (value.elementKey !== undefined &&
      !isBoundedString(value.elementKey, 200)) ||
    (value.fieldKey !== undefined && !isBoundedString(value.fieldKey, 200)) ||
    (value.sourceLocation !== undefined &&
      !isBoundedString(value.sourceLocation, 500)) ||
    (value.isSection !== undefined && typeof value.isSection !== "boolean")
  ) {
    return null;
  }
  return {
    sectionId: value.sectionId,
    // Carried through, not just accepted: dropping it here would leave a
    // marker-free element with nothing to restore its selection by.
    sourceLocation: value.sourceLocation,
    htmlId: value.htmlId,
    nodeId: value.nodeId,
    fieldPath: value.fieldPath,
    ...(value.itemId === undefined ? {} : { itemId: value.itemId }),
    elementKey: value.elementKey,
    fieldKey: value.fieldKey,
    isSection: value.isSection,
  };
}

function parsePreviewEditableNodes(
  value: unknown,
): PreviewEditableNode[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const result: PreviewEditableNode[] = [];
  const ids = new Set<string>();

  for (const item of value) {
    if (
      !isRecord(item) ||
      !isBoundedString(item.id, 500) ||
      !isNullableBoundedString(item.parentId, 500) ||
      !isBoundedString(item.sectionId, 100) ||
      !isBoundedString(item.label, 200) ||
      !isBoundedString(item.kind, 100) ||
      !isSelectionKind(item.kind) ||
      !isNullableHtmlTagName(item.tagName) ||
      (item.htmlId !== undefined &&
        (!isBoundedString(item.htmlId, 200) || item.htmlId.length === 0)) ||
      (item.stableId !== undefined && !isBoundedString(item.stableId, 200)) ||
      ids.has(item.id)
    ) {
      return null;
    }
    const branch=item.branch;
    if(branch!==undefined&&(!isRecord(branch)||typeof branch.children!=="boolean"||typeof branch.open!=="boolean"||
    (branch.revision!==undefined&&!isBoundedString(branch.revision,100))||
    (branch.next!==undefined&&!isBoundedString(branch.next,500))||
    (branch.more!==undefined&&!isSafeRevision(branch.more))||
    (branch.trail!==undefined&&(!Array.isArray(branch.trail)||branch.trail.length>1024||branch.trail.some(x=>!isBoundedString(x,200))))||
    (branch.omitted!==undefined&&!isSafeRevision(branch.omitted)))) return null;
    const layer = item.astroLayer;
    if (
      layer !== undefined &&
      (!isRecord(layer) ||
        item.sectionId !== "source:astro-tree" ||
        typeof layer.count !== "number" ||
        !Number.isSafeInteger(layer.count) ||
        layer.count < 1 ||
        typeof layer.index !== "number" ||
        !Number.isSafeInteger(layer.index) ||
        layer.index < 0 ||
        layer.index >= layer.count ||
        (layer.limited !== undefined && typeof layer.limited !== "boolean") || typeof layer.selected !== "boolean")
    )
      return null;
    const target = parsePreviewSelectionRestoreTarget(item.target);
    if (
      !target ||
      target.sectionId !== item.sectionId ||
      target.isSection === true ||
      item.parentId === item.id
    ) {
      return null;
    }
    ids.add(item.id);
    result.push({
      id: item.id,
      ...(branch ? {branch:{
        children:branch.children as boolean,open:branch.open as boolean,
        revision:branch.revision as string|undefined,more:branch.more as number|undefined,
        next:branch.next as string|undefined,omitted:branch.omitted as number|undefined,
        trail:branch.trail as string[]|undefined,
      }}:{}),
      ...(layer
        ? {
            astroLayer: {
              count: layer.count as number,
              index: layer.index as number,
              selected: layer.selected as boolean, ...(layer.limited === true ? { limited: true } : {}),
            },
          }
        : {}),
      parentId: item.parentId,
      sectionId: item.sectionId,
      label: item.label,
      kind: item.kind,
      tagName: item.tagName,
      htmlId: item.htmlId,
      stableId: item.stableId,
      target,
    });
  }

  const nodesById = new Map(result.map((node) => [node.id, node]));
  for (const node of result) {
    const visited = new Set([node.id]);
    let parentId = node.parentId;
    while (parentId !== null) {
      const parent = nodesById.get(parentId);
      if (
        !parent ||
        parent.sectionId !== node.sectionId ||
        visited.has(parentId)
      ) {
        return null;
      }
      visited.add(parentId);
      parentId = parent.parentId;
    }
  }

  return result;
}

const PREVIEW_STYLE_SNAPSHOT_KEYS = [
  "fontSize",
  "lineHeight",
  "fontFamily",
  "fontWeight",
  "textAlign",
  "paddingTop",
  "paddingBottom",
  "paddingLeft",
  "paddingRight",
  "marginTop",
  "marginBottom",
  "marginLeft",
  "marginRight",
  "color",
  "backgroundColor",
  "backgroundImage",
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
  "borderTopWidth",
  "borderTopStyle",
  "borderTopColor",
  "display",
  "flexDirection",
  "gap",
  "width",
  "height",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "boxSizing",
  "position",
  "top",
  "left",
  "zIndex",
  "opacity",
  "overflow",
  "transform",
  "alignItems",
  "justifyContent",
] as const satisfies readonly (keyof PreviewStyleSnapshot)[];

function parseSectionPresentationToken(
  value: unknown,
): SectionPresentationToken | null {
  if (!isRecord(value)) return null;
  const basis = value.documentBasis;
  let documentBasis: SectionPresentationToken["documentBasis"];
  if (
    isRecord(basis) &&
    basis.kind === "existing" &&
    Number.isSafeInteger(basis.draftGeneration) &&
    Number(basis.draftGeneration) > 0
  ) {
    documentBasis = {
      kind: "existing",
      draftGeneration: Number(basis.draftGeneration),
    };
  } else if (
    isRecord(basis) &&
    basis.kind === "new-document" &&
    isBoundedString(basis.createEpoch, 100) &&
    basis.createEpoch.length > 0
  ) {
    documentBasis = { kind: "new-document", createEpoch: basis.createEpoch };
  } else {
    return null;
  }
  if (
    !isBoundedString(value.workspaceKey, 200) ||
    value.workspaceKey.length === 0 ||
    !isBoundedString(value.templateId, 100) ||
    value.templateId.length === 0 ||
    !isBoundedString(value.routePath, 512) ||
    !value.routePath.startsWith("/") ||
    !isBoundedString(value.sectionId, 100) ||
    value.sectionId.length === 0 ||
    !isSafeRevision(value.overlayRevision) ||
    !isSafeRevision(value.presentationRevision) ||
    !isBoundedString(value.operationId, 200) ||
    value.operationId.length === 0
  ) {
    return null;
  }
  const token = {
    workspaceKey: value.workspaceKey,
    templateId: value.templateId,
    routePath: value.routePath,
    sectionId: value.sectionId,
    documentBasis,
    overlayRevision: Number(value.overlayRevision),
    presentationRevision: Number(value.presentationRevision),
    operationId: value.operationId,
  };
  // A Start token has no basis key at all, and parses exactly as before.
  if (value.basis === undefined) return token;
  const presentationBasis = parseSectionPresentationBasis(value.basis);
  // A basis token presents a saved snapshot, never an overlay.
  if (!presentationBasis || token.overlayRevision !== 0) return null;
  return { ...token, basis: presentationBasis };
}

const ASTRO_BOUNDARY_IDENTITY =
  /^[0-9a-f]{16}:\d{1,3}:[0-9a-f]{64}:\d{1,6}:\d{1,6}$/;

function parseSectionPresentationBasis(
  value: unknown,
): SectionPresentationBasis | null {
  if (!isRecord(value) || value.kind !== "astro-boundary") return null;
  if (
    typeof value.identity !== "string" ||
    !ASTRO_BOUNDARY_IDENTITY.test(value.identity)
  ) {
    return null;
  }
  const servedContent = isRecord(value.servedContent)
    ? parsePreviewServedContent(value.servedContent)
    : null;
  if (!servedContent) return null;
  if (value.expect === undefined) {
    return { kind: "astro-boundary", identity: value.identity, servedContent };
  }
  if (value.expect !== "hidden" && value.expect !== "shown") return null;
  return {
    kind: "astro-boundary",
    identity: value.identity,
    servedContent,
    expect: value.expect,
  };
}

function isStyleSnapshot(value: unknown): value is PreviewStyleSnapshot {
  return (
    isStringRecord(value) &&
    PREVIEW_STYLE_SNAPSHOT_KEYS.every((key) => typeof value[key] === "string")
  );
}

function scrollCoordinate(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= min && value <= PREVIEW_SCROLL_LIMIT;
}

export function parseEditorToPreviewMessage(
  value: unknown,
): EditorToPreviewMessage | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;

  switch (value.type) {
    case "morph:storefront-preview-sample-pin": {
      const { previewDocument, frameNavigationEpoch, requestId, x, y } = value;
      return isPreviewDocumentId(previewDocument) && isSafeRevision(frameNavigationEpoch) &&
        isSafeRevision(requestId) && scrollCoordinate(x) && scrollCoordinate(y)
        ? { type: value.type, previewDocument, frameNavigationEpoch, requestId, x, y }
        : null;
    }
    case "morph:storefront-preview-activate-viewport-frame":
    case "morph:storefront-preview-scroll-to": {
      const { previewDocument, frameNavigationEpoch, requestId, reason, y } = value;
      if (!isPreviewDocumentId(previewDocument) || !isSafeRevision(frameNavigationEpoch)) return null;
      if (value.type === "morph:storefront-preview-activate-viewport-frame") {
        return isSafeRevision(requestId)
          ? { type: value.type, previewDocument, frameNavigationEpoch, requestId }
          : null;
      }
      const { rootGeneration, intentId } = value;
      if (!isSafeRevision(rootGeneration) || !isSafeRevision(intentId)) return null;
      if (!scrollCoordinate(y) || (reason !== "outer" && reason !== "reveal" &&
          reason !== "restore" && reason !== "comment")) return null;
      return { type: value.type, previewDocument, frameNavigationEpoch, y, reason, rootGeneration, intentId };
    }
    case "morph:storefront-preview-editor-capabilities": {
      if (!isPreviewDocumentId(value.previewDocument)) return null;
      const capabilities = Array.isArray(value.capabilities)
        ? EDITOR_CAPABILITIES.filter((known) =>
            (value.capabilities as unknown[]).includes(known),
          )
        : [];
      return {
        type: value.type,
        capabilities,
        previewDocument: value.previewDocument,
      };
    }
    case "morph:storefront-preview-ping":
      return isSafeRevision(value.heartbeatId)
        ? { type: value.type, heartbeatId: value.heartbeatId }
        : null;
    case "morph:storefront-preview-request-size":
      return isSafeRevision(value.measurementRevision)
        ? {
            type: value.type,
            measurementRevision: value.measurementRevision,
          }
        : null;
    case "morph:storefront-preview-request-structure":
    case "morph:storefront-preview-refresh-content":
      return { type: value.type };
    case "morph:storefront-preview-finish-inline-text":
      return typeof value.commit === "boolean" &&
        isSafeRevision(value.requestId)
        ? { type: value.type, commit: value.commit, requestId: value.requestId }
        : null;
    case "morph:storefront-preview-begin-source-text":
    case "morph:storefront-preview-restore-source-text":
      return isSafeRevision(value.requestId)
        ? { type: value.type, requestId: value.requestId }
        : null;
    case "morph:storefront-preview-draft-source-text":
      return isBoundedString(value.text, 10_000) &&
        (value.value === null || isBoundedString(value.value, 10_000)) &&
        (value.places === undefined ||
          (Array.isArray(value.places) &&
            value.places.length <= 200 &&
            value.places.every((place) => isBoundedString(place, 1_000))))
        ? {
            type: value.type,
            text: value.text,
            value: value.value,
            ...(value.places ? { places: value.places as string[] } : {}),
          }
        : null;
    case "morph:storefront-preview-request-icons":
      return isSafeRevision(value.requestId) &&
        isBoundedString(value.file, 400) &&
        value.file.startsWith("src/") &&
        isBoundedString(value.module, 200) &&
        isBoundedString(value.name, 100) &&
        isBoundedString(value.query, 100)
        ? {
            type: value.type,
            requestId: value.requestId,
            file: value.file,
            module: value.module,
            name: value.name,
            query: value.query,
          }
        : null;
    case "morph:storefront-preview-request-selection-style":
      return (value.styleRevision === undefined ||
        isSafeRevision(value.styleRevision)) &&
        (value.written === undefined ||
          (isRecord(value.written) &&
            isSafeRevision(value.written.id) &&
            typeof value.written.text === "string" &&
            value.written.text.length <= 10_000 &&
            typeof value.written.replaced === "string" &&
            value.written.replaced.length <= 10_000))
        ? {
            type: value.type,
            styleRevision: value.styleRevision,
            ...(isRecord(value.written)
              ? {
                  written: {
                    id: value.written.id as number,
                    text: value.written.text as string,
                    replaced: value.written.replaced as string,
                  },
                }
              : {}),
          }
        : null;
    case "morph:storefront-preview-set-selection-mode":
      if(value.layerRevision!==undefined&&!isBoundedString(value.layerRevision,100))return null;
      if (
        typeof value.enabled !== "boolean" ||
        (value.selectionRevision !== undefined &&
          !isSafeRevision(value.selectionRevision))
      )
        return null;
      {
        const restoreTarget = parsePreviewSelectionRestoreTarget(
          value.restoreTarget,
        );
        if (restoreTarget === null) return null;
        return {
          type: value.type,
          enabled: value.enabled,
          ...(restoreTarget === undefined ? {} : { restoreTarget }),
          ...(value.layerRevision!==undefined?{layerRevision:value.layerRevision}:{}),
          ...(value.selectionRevision === undefined
            ? {}
            : { selectionRevision: value.selectionRevision }),
        };
      }
    case "morph:storefront-preview-set-spacing-overlay":
      return isPreviewSpacingOverlayMode(value.mode)
        ? { type: value.type, mode: value.mode }
        : null;
    case "morph:storefront-preview-set-viewport-height":
      return typeof value.height === "number" && Number.isFinite(value.height)
        ? { type: value.type, height: value.height }
        : null;
    case "morph:storefront-preview-set-route":
      return isBoundedString(value.templateId, 100) &&
        (value.routePath === null || isBoundedString(value.routePath, 500)) &&
        (value.routeRequestId === undefined ||
          isSafeRevision(value.routeRequestId)) &&
        (value.navigationIntent === undefined ||
          value.navigationIntent === "author" ||
          value.navigationIntent === "frame-follow") &&
        (value.followEpoch === undefined || isSafeRevision(value.followEpoch))
        ? {
            type: value.type,
            templateId: value.templateId,
            routePath: value.routePath,
            ...(value.routeRequestId === undefined
              ? {}
              : { routeRequestId: value.routeRequestId }),
            ...(value.navigationIntent === undefined
              ? {}
              : { navigationIntent: value.navigationIntent }),
            ...(value.followEpoch === undefined
              ? {}
              : { followEpoch: value.followEpoch }),
          }
        : null;
    case "morph:storefront-preview-layers":
      return isBoundedString(value.revision,100) && isBoundedString(value.id,500) && (value.action==="expand"||value.action==="collapse"||value.action==="more") ? {type:value.type,revision:value.revision,id:value.id,action:value.action}:null;
    case "morph:storefront-preview-set-section":
      if (value.sectionId !== null && !isBoundedString(value.sectionId, 100)) {
        return null;
      }
      {
        const restoreTarget = parsePreviewSelectionRestoreTarget(
          value.restoreTarget,
        );
        if (
          restoreTarget === null ||
          (value.selectionRevision !== undefined &&
            !isSafeRevision(value.selectionRevision))
        ) {
          return null;
        }
        return {
          type: value.type,
          sectionId: value.sectionId,
          ...(restoreTarget === undefined ? {} : { restoreTarget }),
          ...(value.selectionRevision === undefined
            ? {}
            : { selectionRevision: value.selectionRevision }),
        };
      }
    case "morph:storefront-preview-set-selection-field-path":
      return isBoundedString(value.sectionId, 100) &&
        isBoundedString(value.fieldPath, 500)
        ? {
            type: value.type,
            sectionId: value.sectionId,
            fieldPath: value.fieldPath,
          }
        : null;
    case "morph:storefront-preview-set-section-order":
      return Array.isArray(value.sectionIds) &&
        value.sectionIds.every((id) => isBoundedString(id, 100))
        ? { type: value.type, sectionIds: value.sectionIds }
        : null;
    case "morph:storefront-preview-update-section-props":
      if (
        !isBoundedString(value.sectionId, 100) ||
        (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
        (value.resetKeys !== undefined &&
          !(
            Array.isArray(value.resetKeys) &&
            value.resetKeys.length <= 100 &&
            value.resetKeys.every((key) => isBoundedString(key, 100))
          ))
      ) {
        return null;
      }
      {
        const props =
          value.props === undefined
            ? undefined
            : parsePreviewSectionProps(value.props);
        const presentationToken =
          value.presentationToken === undefined
            ? undefined
            : parseSectionPresentationToken(value.presentationToken);
        if (value.props !== undefined && props === null) return null;
        if (
          value.presentationToken !== undefined &&
          (!presentationToken ||
            presentationToken.sectionId !== value.sectionId ||
            // A basis token rides `confirm-section-basis` only.
            presentationToken.basis !== undefined)
        ) {
          return null;
        }
        return {
          type: value.type,
          sectionId: value.sectionId,
          props: props ?? undefined,
          enabled: value.enabled,
          ...(presentationToken ? { presentationToken } : {}),
          ...(value.resetKeys === undefined
            ? {}
            : { resetKeys: value.resetKeys as string[] }),
        };
      }
    case "morph:storefront-preview-confirm-section-basis": {
      const presentationToken = parseSectionPresentationToken(
        value.presentationToken,
      );
      return presentationToken?.basis
        ? { type: value.type, presentationToken }
        : null;
    }
    case "morph:storefront-preview-update-theme-files":
      return Array.isArray(value.files) &&
        value.files.length <= 500 &&
        value.files.every(isPreviewThemeFile) &&
        isSafeRevision(value.styleRevision) &&
        (value.sourceGeneration === undefined ||
          isSafeRevision(value.sourceGeneration))
        ? {
            type: value.type,
            files: value.files,
            styleRevision: value.styleRevision,
            sourceGeneration: value.sourceGeneration,
            ...(typeof value.renderDocument === "boolean"
              ? { renderDocument: value.renderDocument }
              : {}),
          }
        : null;
    case "morph:storefront-preview-theme-files-written": {
      if (!isSafeRevision(value.styleRevision)) return null;
      const fixedPage = value.fixedPage;
      if (fixedPage === undefined) {
        return { type: value.type, styleRevision: value.styleRevision };
      }
      return isRecord(fixedPage) &&
        isBoundedString(fixedPage.routePath, 240) &&
        /^\/[a-z0-9][a-z0-9-]*$/.test(fixedPage.routePath) &&
        typeof fixedPage.added === "boolean"
        ? {
            type: value.type,
            styleRevision: value.styleRevision,
            fixedPage: { routePath: fixedPage.routePath, added: fixedPage.added },
          }
        : null;
    }
    case "morph:storefront-preview-catalog-response":
      return isSafeRevision(value.requestId) &&
        typeof value.ok === "boolean" &&
        Number.isSafeInteger(value.status) &&
        Number(value.status) >= 100 &&
        Number(value.status) <= 599 &&
        isBoundedCatalogResponseBody(value.body)
        ? {
            type: value.type,
            requestId: value.requestId,
            ok: value.ok,
            status: Number(value.status),
            body: value.body,
          }
        : null;
    case "morph:storefront-preview-update-selection-style":
      return isStringRecord(value.styles) &&
        isBoundedString(value.targetElement, 100) &&
        (value.sourceLocation === undefined ||
          isNullableBoundedString(value.sourceLocation, 400))
        ? {
            type: value.type,
            styles: value.styles,
            targetElement: value.targetElement,
            sourceLocation: value.sourceLocation ?? null,
          }
        : null;
    case "morph:storefront-preview-reset-selection-style-preview":
      return { type: value.type };
    case "morph:storefront-preview-update-selection-field":
      return isBoundedString(value.sectionId, 100) &&
        value.sectionId.length > 0 &&
        isBoundedString(value.fieldKey, 100) &&
        isNullableBoundedString(value.fieldPath, 500) &&
        isBoundedString(value.value, 10_000)
        ? {
            type: value.type,
            sectionId: value.sectionId,
            fieldKey: value.fieldKey,
            fieldPath: value.fieldPath,
            value: value.value,
          }
        : null;
    default:
      return null;
  }
}

const MAX_DIAGNOSTIC_ENTRIES = 20;
const MAX_DIAGNOSTIC_PATH_LENGTH = 300;

function isDiagnosticPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_DIAGNOSTIC_PATH_LENGTH
  );
}

/**
 * Bounded like everything else from the frame: it runs Theme JavaScript, so
 * a diagnostic is a claim. It is logged, and at most it can reconnect the
 * frame that made it, within the editor's one automatic recovery — no more
 * than a frame that stalls already gets.
 */
function parsePreviewDiagnostic(
  value: Record<string, unknown>,
): PreviewToEditorMessage | null {
  if (value.kind === "progress") return parsePreviewLoadProgress(value);
  if (value.kind !== "script-failed" && value.kind !== "load-summary") {
    return null;
  }
  if (
    !Array.isArray(value.failures) ||
    value.failures.length > MAX_DIAGNOSTIC_ENTRIES ||
    !Array.isArray(value.failedScripts) ||
    value.failedScripts.length > MAX_DIAGNOSTIC_ENTRIES ||
    typeof value.elapsedMs !== "number" ||
    !Number.isFinite(value.elapsedMs) ||
    value.elapsedMs < 0
  ) {
    return null;
  }
  const failures: PreviewResourceFailure[] = [];
  for (const failure of value.failures) {
    if (
      !isRecord(failure) ||
      !isDiagnosticPath(failure.path) ||
      !Number.isInteger(failure.status) ||
      (failure.status as number) < 100 ||
      (failure.status as number) > 599
    ) {
      return null;
    }
    failures.push({ path: failure.path, status: failure.status as number });
  }
  if (!value.failedScripts.every(isDiagnosticPath)) return null;
  return {
    type: "morph:storefront-preview-diagnostic",
    kind: value.kind,
    failures,
    failedScripts: value.failedScripts as string[],
    elapsedMs: Math.round(value.elapsedMs),
  };
}

function isPreviewLoadMilestone(value: unknown): value is PreviewLoadMilestone {
  return (PREVIEW_LOAD_MILESTONES as readonly unknown[]).includes(value);
}

function parsePreviewLoadProgress(
  value: Record<string, unknown>,
): PreviewToEditorMessage | null {
  if (
    !Array.isArray(value.reached) ||
    value.reached.length > PREVIEW_LOAD_MILESTONES.length ||
    !value.reached.every(isPreviewLoadMilestone) ||
    new Set(value.reached).size !== value.reached.length ||
    !Number.isSafeInteger(value.resources) ||
    (value.resources as number) < 0 ||
    typeof value.elapsedMs !== "number" ||
    !Number.isFinite(value.elapsedMs) ||
    value.elapsedMs < 0
  ) {
    return null;
  }
  return {
    type: "morph:storefront-preview-diagnostic",
    kind: "progress",
    reached: value.reached as PreviewLoadMilestone[],
    resources: value.resources as number,
    elapsedMs: Math.round(value.elapsedMs),
  };
}

export function parsePreviewToEditorMessage(
  value: unknown,
): PreviewToEditorMessage | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;

  switch (value.type) {
    case "morph:storefront-preview-ready": {
      const report = parsePreviewServedInstanceReport(value.servedInstance);
      const capabilities = parsePreviewCapabilities(value.capabilities);
      const servedContent =
        value.servedContent === undefined
          ? null
          : parsePreviewServedContent(value.servedContent);
      if (
        value.bootstrapNonce !== undefined &&
        !(
          typeof value.bootstrapNonce === "string" &&
          /^[0-9a-f]{32}$/.test(value.bootstrapNonce)
        )
      ) {
        return null;
      }
      if (
        value.boundaryNonce !== undefined &&
        !(
          typeof value.boundaryNonce === "string" &&
          /^[0-9a-f]{16}$/.test(value.boundaryNonce)
        )
      ) {
        return null;
      }
      return {
        type: value.type,
        ...(report ? { servedInstance: report } : {}),
        ...(capabilities.length > 0 ? { capabilities } : {}),
        ...(servedContent ? { servedContent } : {}),
        ...(value.boundaryNonce !== undefined
          ? { boundaryNonce: value.boundaryNonce }
          : {}),
        ...(value.bootstrapNonce !== undefined
          ? { bootstrapNonce: value.bootstrapNonce }
          : {}),
        ...(typeof value.documentStartedAt === "number" &&
        Number.isFinite(value.documentStartedAt) &&
        value.documentStartedAt > 0
          ? { documentStartedAt: value.documentStartedAt }
          : {}),
      };
    }
    case "morph:storefront-preview-section-presentation-ack": {
      const token = parseSectionPresentationToken(value.token);
      if (
        !token ||
        !isBoundedString(value.operationId, 200) ||
        value.operationId.length === 0 ||
        value.operationId !== token.operationId
      ) {
        return null;
      }
      if (value.status === "applied" && value.reason === undefined) {
        return {
          type: value.type,
          operationId: value.operationId,
          token,
          status: value.status,
        };
      }
      if (
        value.status === "not-applied" &&
        (value.reason === "section-missing" || value.reason === "superseded")
      ) {
        return {
          type: value.type,
          operationId: value.operationId,
          token,
          status: value.status,
          reason: value.reason,
        };
      }
      return null;
    }
    case "morph:storefront-preview-reset-canvas":
      return { type: value.type };
    case "morph:storefront-preview-pong":
      if (!isSafeRevision(value.heartbeatId)) return null;
      // Only exactly `true` is a mark; anything else is dropped, and the
      // pong is still a pong.
      return value.reloading === true
        ? { type: value.type, heartbeatId: value.heartbeatId, reloading: true }
        : { type: value.type, heartbeatId: value.heartbeatId };
    case "morph:storefront-preview-history-shortcut":
      return value.direction === "undo" || value.direction === "redo"
        ? { type: value.type, direction: value.direction }
        : null;
    case "morph:storefront-preview-user-activity":
      return { type: value.type };
    case "morph:storefront-preview-pin-sample": {
      const { frameNavigationEpoch, requestId, documentY, scrollHeight, hit } = value;
      return isSafeRevision(frameNavigationEpoch) && isSafeRevision(requestId) &&
        scrollCoordinate(scrollHeight, 1) && scrollCoordinate(documentY) &&
        documentY <= scrollHeight && typeof hit === "boolean"
        ? { type: value.type, frameNavigationEpoch, requestId, documentY, scrollHeight, hit }
        : null;
    }
    case "morph:storefront-preview-viewport-frame-active": {
      const { frameNavigationEpoch, requestId } = value;
      return isSafeRevision(frameNavigationEpoch) && isSafeRevision(requestId)
        ? { type: value.type, frameNavigationEpoch, requestId }
        : null;
    }
    case "morph:storefront-preview-scroll-metrics": {
      const { frameNavigationEpoch, root, origin, y, scrollHeight, innerHeight, innerWidth, cause } = value;
      const { rootGeneration, intentId } = value;
      if (!isSafeRevision(rootGeneration) ||
          (intentId !== undefined && !isSafeRevision(intentId)) ||
          !isSafeRevision(frameNavigationEpoch) ||
          (root !== "window" && root !== "element" && root !== "unavailable") ||
          !scrollCoordinate(origin, -PREVIEW_SCROLL_LIMIT) ||
          !scrollCoordinate(innerHeight, 1) || !scrollCoordinate(innerWidth, 1) ||
          !scrollCoordinate(scrollHeight, innerHeight) ||
          !scrollCoordinate(y) || y > scrollHeight - innerHeight ||
          (cause !== "scroll" && cause !== "resize" && cause !== "content" &&
           cause !== "nav" && cause !== "ready")) return null;
      return { type: value.type, frameNavigationEpoch, root, origin, y, scrollHeight, innerHeight, innerWidth, cause, ...(value.canRestore === true ? {canRestore:true} : {}), rootGeneration, ...(intentId === undefined ? {} : { intentId }) };
    }
    case "morph:storefront-preview-size":
      return typeof value.height === "number" &&
        Number.isFinite(value.height) &&
        isSafeRevision(value.measurementRevision)
        ? {
            type: value.type,
            height: value.height,
            measurementRevision: value.measurementRevision,
          }
        : null;
    case "morph:storefront-preview-diagnostic":
      return parsePreviewDiagnostic(value);
    case "morph:storefront-preview-structure": {
      const layerView=value.layerView===undefined?undefined:parsePreviewEditableNodes(value.layerView);
      if(layerView===null)return null;
      const nodes = parsePreviewEditableNodes(value.nodes);
      if (!nodes) return null;
      if (
        value.frameNavigationEpoch !== undefined &&
        !isSafeRevision(value.frameNavigationEpoch)
      ) {
        return null;
      }
      if (
        value.routePath !== undefined &&
        (typeof value.routePath !== "string" ||
          !value.routePath.startsWith("/") ||
          value.routePath.length > 512)
      ) {
        return null;
      }
      return {
        type: value.type,
        nodes,
        ...(layerView?{layerView}:{}),
        ...(value.unavailable===true?{unavailable:true}:{}),
        ...(value.routePath === undefined
          ? {}
          : { routePath: value.routePath }),
        ...(value.frameNavigationEpoch === undefined
          ? {}
          : { frameNavigationEpoch: value.frameNavigationEpoch }),
      };
    }
    case "morph:storefront-preview-route-applied":
      return isSafeRevision(value.routeRequestId) &&
        (value.routePath === null ||
          (typeof value.routePath === "string" &&
            value.routePath.startsWith("/") &&
            value.routePath.length <= 512)) &&
        (value.status === undefined ||
          value.status === "applied" ||
          value.status === "superseded")
        ? {
            type: value.type,
            routeRequestId: value.routeRequestId,
            routePath: value.routePath,
            ...(value.status === undefined ? {} : { status: value.status }),
            // Only false says anything; any other value is not passed on.
            ...(value.routeMatched === false ? { routeMatched: false } : {}),
          }
        : null;
    case "morph:storefront-preview-theme-files-applied":
      return isSafeRevision(value.styleRevision)
        ? {
            type: value.type,
            styleRevision: value.styleRevision,
            ...(value.fixedPageApplied === true ? { fixedPageApplied: true } : {}),
          }
        : null;
    case "morph:storefront-preview-theme-files-failed":
      return isSafeRevision(value.styleRevision)
        ? { type: value.type, styleRevision: value.styleRevision }
        : null;
    case "morph:storefront-preview-catalog-request":
      return isSafeRevision(value.requestId) &&
        Number.isSafeInteger(value.page) &&
        Number(value.page) >= 1 &&
        Number(value.page) <= 10_000 &&
        (value.handle === undefined ||
          (isBoundedString(value.handle, 200) && value.handle.length > 0))
        ? {
            type: value.type,
            requestId: value.requestId,
            page: Number(value.page),
            ...(value.handle === undefined ? {} : { handle: value.handle }),
          }
        : null;
    case "morph:storefront-preview-select-section": {
      const descendantFields = parseEditableDescendantFields(
        value.descendantFields,
      );
      if (
        !isBoundedString(value.sectionId, 100) ||
        !isBoundedString(value.componentType, 200) ||
        !isBoundedString(value.kind, 100) ||
        !isSelectionKind(value.kind) ||
        (value.nodeId !== undefined && !isBoundedString(value.nodeId, 200)) ||
        !isNullableBoundedString(value.sourceFilePath, 1_000) ||
        (value.sourceLocation !== undefined &&
          !isNullableBoundedString(value.sourceLocation, 400)) ||
        (value.sourceVersion !== undefined &&
          !isNullableBoundedString(value.sourceVersion, 16)) ||
        !isNullablePreviewBoundary(value.previewBoundary) ||
        !(
          value.sourceDigest === undefined ||
          value.sourceDigest === null ||
          (typeof value.sourceDigest === "string" &&
            /^[0-9a-f]{64}$/.test(value.sourceDigest))
        ) ||
        !(
          value.locatedAt === undefined ||
          value.locatedAt === null ||
          value.locatedAt === "enclosing"
        ) ||
        !(
          value.renderPath === undefined ||
          (Array.isArray(value.renderPath) &&
            value.renderPath.length <= 32 &&
            value.renderPath.every(
              (entry) => typeof entry === "string" && entry.length <= 520,
            ))
        ) ||
        !(
          value.ownText === undefined ||
          isNullableBoundedString(value.ownText, 2000)
        ) ||
        !(
          value.language === undefined || isBoundedString(value.language, 40)
        ) ||
        !(
          value.undrawnWrite === undefined ||
          isSafeRevision(value.undrawnWrite)
        ) ||
        !(
          value.sharedWrite === undefined ||
          (isRecord(value.sharedWrite) &&
            isSafeRevision(value.sharedWrite.id) &&
            isSafeRevision(value.sharedWrite.places))
        ) ||
        !(value.contents === undefined || isElementContents(value.contents)) ||
        !isNullableBoundedString(value.elementKey, 200) ||
        !isNullableBoundedString(value.fieldKey, 200) ||
        !isNullableBoundedString(value.field, 200) ||
        !isNullableBoundedString(value.fieldPath, 500) ||
        (value.itemId !== undefined &&
          !isNullableBoundedString(value.itemId, 200)) ||
        (value.contentUnavailable !== undefined &&
          value.contentUnavailable !== null &&
          !isContentUnavailableReason(value.contentUnavailable)) ||
        (value.bindingState !== undefined &&
          value.bindingState !== null &&
          !isContentBindingState(value.bindingState)) ||
        (value.selectionRevision !== undefined &&
          !isSafeRevision(value.selectionRevision)) ||
        descendantFields === null ||
        !isBoundedString(value.tagName, 100) ||
        !isNullableBoundedString(value.role, 100) ||
        !isNullableBoundedString(value.inputType, 100) ||
        !isSafeRevision(value.styleRevision) ||
        !isBoundedString(value.className, 20_000) ||
        typeof value.isSection !== "boolean" ||
        !isNullableBoundedString(value.inspectorOverride, 1_000) ||
        !(
          value.computedStyle === null || isStyleSnapshot(value.computedStyle)
        ) ||
        !(
          value.parentComputedStyle === null ||
          isStyleSnapshot(value.parentComputedStyle)
        ) ||
        !(
          value.sectionComputedStyle === null ||
          isStyleSnapshot(value.sectionComputedStyle)
        ) ||
        !isNullableDocumentRect(value.documentRect)
      ) {
        return null;
      }
      return {
        type: value.type,
        sectionId: value.sectionId,
        componentType: value.componentType,
        kind: value.kind,
        nodeId: value.nodeId,
        sourceFilePath: value.sourceFilePath,
        sourceLocation: value.sourceLocation ?? null,
        sourceVersion: value.sourceVersion ?? null,
        locatedAt: value.locatedAt === "enclosing" ? "enclosing" : null,
        ...(Array.isArray(value.renderPath)
          ? { renderPath: value.renderPath as string[] }
          : {}),
        ...(typeof value.ownText === "string"
          ? { ownText: value.ownText }
          : {}),
        ...(typeof value.language === "string"
          ? { language: value.language }
          : {}),
        ...(typeof value.undrawnWrite === "number"
          ? { undrawnWrite: value.undrawnWrite }
          : {}),
        ...(isRecord(value.sharedWrite)
          ? {
              sharedWrite: {
                id: value.sharedWrite.id as number,
                places: value.sharedWrite.places as number,
              },
            }
          : {}),
        ...(value.contents === undefined
          ? {}
          : { contents: value.contents as readonly ElementContent[] }),
        previewBoundary: isRecord(value.previewBoundary)
          ? {
              marker: (value.previewBoundary.marker as string | null) ?? null,
              selectable: value.previewBoundary.selectable === true,
              reason: (value.previewBoundary.reason as string | null) ?? null,
            }
          : null,
        ...(typeof value.sourceDigest === "string"
          ? { sourceDigest: value.sourceDigest }
          : {}),
        elementKey: value.elementKey,
        fieldKey: value.fieldKey,
        field: value.field,
        fieldPath: value.fieldPath,
        itemId: value.itemId ?? null,
        contentUnavailable: value.contentUnavailable ?? null,
        ...(value.bindingState === undefined
          ? {}
          : { bindingState: value.bindingState }),
        ...(value.selectionRevision === undefined
          ? {}
          : { selectionRevision: value.selectionRevision }),
        descendantFields,
        tagName: value.tagName,
        role: value.role,
        inputType: value.inputType,
        styleRevision: value.styleRevision,
        className: value.className,
        isSection: value.isSection,
        inspectorOverride: value.inspectorOverride,
        computedStyle: value.computedStyle,
        parentComputedStyle: value.parentComputedStyle,
        sectionComputedStyle: value.sectionComputedStyle,
        documentRect: readDocumentRect(value.documentRect),
        // Only a help in writing a style: one that cannot be read is left out
        // rather than costing the author the selection.
        ...(value.styleRules === undefined
          ? {}
          : { styleRules: readAppliedStyleReport(value.styleRules) }),
      };
    }
    case "morph:storefront-preview-open-file-history":
      // Bounded like every other path on this channel: the preview is
      // untrusted input, and this one reaches a file lookup.
      return isBoundedString(value.path, 1_000) && value.path.length > 0
        ? { type: value.type, path: value.path }
        : null;
    case "morph:storefront-preview-commit-inline-text":
      return isBoundedString(value.sectionId, 100) &&
        value.sectionId.length > 0 &&
        isBoundedString(value.fieldKey, 200) &&
        value.fieldKey.length > 0 &&
        isBoundedString(value.fieldPath, 500) &&
        value.fieldPath.length > 0 &&
        isBoundedString(value.value, 10_000) &&
        isBoundedString(value.originalValue, 10_000) &&
        (value.finishRequestId === undefined ||
          isSafeRevision(value.finishRequestId))
        ? {
            type: value.type,
            sectionId: value.sectionId,
            fieldKey: value.fieldKey,
            fieldPath: value.fieldPath,
            value: value.value,
            originalValue: value.originalValue,
            ...(value.finishRequestId === undefined
              ? {}
              : { finishRequestId: value.finishRequestId }),
          }
        : null;
    case "morph:storefront-preview-inline-text-editing":
      return typeof value.editing === "boolean"
        ? { type: value.type, editing: value.editing }
        : null;
    case "morph:storefront-preview-inline-text-refused":
      return isBoundedString(value.sectionId, 100) &&
        value.sectionId.length > 0 &&
        isBoundedString(value.fieldPath, 500) &&
        value.fieldPath.length > 0
        ? {
            type: value.type,
            sectionId: value.sectionId,
            fieldPath: value.fieldPath,
          }
        : null;
    case "morph:storefront-preview-request-source-text":
      return isSafeRevision(value.requestId) &&
        (value.text === null || isBoundedString(value.text, 10_000))
        ? { type: value.type, requestId: value.requestId, text: value.text }
        : null;
    case "morph:storefront-preview-icons":
      return isSafeRevision(value.requestId) &&
        (value.icons === null ||
          (Array.isArray(value.icons) &&
            value.icons.length <= 48 &&
            value.icons.every(
              (icon) =>
                isRecord(icon) &&
                typeof icon.name === "string" &&
                /^[A-Z][A-Za-z0-9]{0,99}$/.test(icon.name) &&
                isBoundedString(icon.markup, 8_000) &&
                isPlainIcon(icon.markup),
            )))
        ? {
            type: value.type,
            requestId: value.requestId,
            icons:
              value.icons?.map(({ name, markup }: IconChoice) => ({
                name,
                markup,
              })) ?? null,
          }
        : null;
    case "morph:storefront-preview-commit-source-text":
      return isSafeRevision(value.requestId) &&
        isBoundedString(value.value, 10_000)
        ? { type: value.type, requestId: value.requestId, value: value.value }
        : null;
    case "morph:storefront-preview-selection-action":
      return (value.action === "comment" || value.action === "code") &&
        typeof value.x === "number" &&
        Number.isFinite(value.x) &&
        typeof value.y === "number" &&
        Number.isFinite(value.y)
        ? { type: value.type, action: value.action, x: value.x, y: value.y }
        : null;
    case "morph:storefront-preview-commit-sibling-reorder":
      return isBoundedString(value.sectionId, 100) &&
        isBoundedString(value.sourceFilePath, 1_000) &&
        isBoundedString(value.draggedNodeId, 200) &&
        isBoundedString(value.targetNodeId, 200) &&
        value.draggedNodeId !== value.targetNodeId
        ? {
            type: value.type,
            sectionId: value.sectionId,
            sourceFilePath: value.sourceFilePath,
            draggedNodeId: value.draggedNodeId,
            targetNodeId: value.targetNodeId,
          }
        : null;
    case "morph:storefront-preview-drag-autoscroll":
      return (value.phase === "move" || value.phase === "end") &&
        Number.isFinite(value.clientX) &&
        Number.isFinite(value.clientY)
        ? {
            type: value.type,
            phase: value.phase,
            clientX: value.clientX as number,
            clientY: value.clientY as number,
          }
        : null;
    case "morph:storefront-preview-commit-section-reorder":
      return isBoundedString(value.draggedSectionId, 100) &&
        isBoundedString(value.targetSectionId, 100) &&
        value.draggedSectionId !== value.targetSectionId
        ? {
            type: value.type,
            draggedSectionId: value.draggedSectionId,
            targetSectionId: value.targetSectionId,
          }
        : null;
    case "morph:storefront-preview-commit-array-item-reorder":
      return isBoundedString(value.sectionId, 100) &&
        isBoundedString(value.draggedFieldPath, 500) &&
        isBoundedString(value.targetFieldPath, 500) &&
        value.draggedFieldPath !== value.targetFieldPath
        ? {
            type: value.type,
            sectionId: value.sectionId,
            draggedFieldPath: value.draggedFieldPath,
            targetFieldPath: value.targetFieldPath,
          }
        : null;
    case "morph:storefront-preview-wheel":
      return typeof value.deltaY === "number" &&
        Number.isFinite(value.deltaY) &&
        typeof value.deltaMode === "number" &&
        typeof value.ctrlKey === "boolean" &&
        typeof value.clientX === "number" &&
        typeof value.clientY === "number"
        ? {
            type: value.type,
            deltaY: value.deltaY,
            deltaMode: value.deltaMode,
            ctrlKey: value.ctrlKey,
            clientX: value.clientX,
            clientY: value.clientY,
          }
        : null;
    case "morph:storefront-preview-pointer":
      return (value.phase === "down" ||
        value.phase === "up" ||
        value.phase === "cancel" ||
        value.phase === "move") &&
        typeof value.pointerId === "number" &&
        typeof value.screenX === "number" &&
        typeof value.screenY === "number"
        ? {
            type: value.type,
            phase: value.phase,
            pointerId: value.pointerId,
            screenX: value.screenX,
            screenY: value.screenY,
          }
        : null;
    default:
      return null;
  }
}

function hasExpectedPreviewSession(
  value: unknown,
  previewSession: string,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    isPreviewSession(value.previewSession) &&
    isPreviewSession(previewSession) &&
    value.previewSession === previewSession
  );
}

/** The capabilities an announcement grants for this document, if any. */
export function acceptedEditorCapabilities(
  message: EditorToPreviewMessage | null,
  documentIdentity: string,
): EditorCapability[] {
  if (message?.type !== "morph:storefront-preview-editor-capabilities") {
    return [];
  }
  return message.previewDocument === documentIdentity
    ? message.capabilities
    : [];
}

export function parseEditorToPreviewEvent(
  event: MessageEvent<unknown>,
  security: PreviewMessageEventSecurity,
): EditorToPreviewMessage | null {
  if (
    event.origin !== security.expectedOrigin ||
    event.source !== security.expectedSource ||
    !hasExpectedPreviewSession(event.data, security.previewSession)
  ) {
    return null;
  }
  return parseEditorToPreviewMessage(event.data);
}

/**
 * A rectangle the preview measured in its own document.
 *
 * Bounded like every other value crossing this boundary: the frame runs Theme
 * JavaScript, so a number arriving from it is a claim, not a fact. A page
 * taller than this is past anything the canvas can show.
 */
const MAX_PREVIEW_DOCUMENT_EXTENT = 1_000_000;

function isNullableDocumentRect(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isRecord(value)) return false;
  return (
    Number.isFinite(value.top) &&
    Number.isFinite(value.height) &&
    Math.abs(value.top as number) <= MAX_PREVIEW_DOCUMENT_EXTENT &&
    (value.height as number) >= 0 &&
    (value.height as number) <= MAX_PREVIEW_DOCUMENT_EXTENT
  );
}

function readDocumentRect(
  value: unknown,
): { top: number; height: number } | null {
  if (!isNullableDocumentRect(value) || !isRecord(value)) return null;
  return { top: value.top as number, height: value.height as number };
}

/**
 * A frame→editor message with the document it came from, as its envelope
 * names it (`postPreviewToEditorMessage`).
 *
 * `previewDocument` is null when the envelope names none — a page on a bridge
 * older than the id, or the diagnostic script, which runs outside the module
 * graph — and when what it names is not an id (`malformedDocument`). Null is
 * unverified: it never equals an id.
 */
export type PreviewToEditorEnvelope = Readonly<{
  message: PreviewToEditorMessage;
  previewDocument: string | null;
  malformedDocument: boolean;
}>;

/**
 * Parses a frame→editor event with the same origin, source, session and
 * schema checks as `parsePreviewToEditorEvent`, and reads the document id
 * from its envelope, once, here. Per-message parsers never see it, so none of
 * them can drop it: the message itself is unchanged.
 */
export function parsePreviewToEditorEnvelope(
  event: MessageEvent<unknown>,
  security: PreviewMessageEventSecurity,
): PreviewToEditorEnvelope | null {
  if (
    event.origin !== security.expectedOrigin ||
    event.source !== security.expectedSource ||
    !hasExpectedPreviewSession(event.data, security.previewSession)
  ) {
    return null;
  }
  const message = parsePreviewToEditorMessage(event.data);
  if (!message) return null;
  const named = "previewDocument" in event.data;
  const previewDocument = isPreviewDocumentId(event.data.previewDocument)
    ? event.data.previewDocument
    : null;
  if (!previewDocument && (message.type === "morph:storefront-preview-pin-sample" || message.type === "morph:storefront-preview-scroll-metrics" ||
      message.type === "morph:storefront-preview-viewport-frame-active")) return null;
  return {
    message,
    previewDocument,
    malformedDocument: named && previewDocument === null,
  };
}

export function parsePreviewToEditorEvent(
  event: MessageEvent<unknown>,
  security: PreviewMessageEventSecurity,
): PreviewToEditorMessage | null {
  return parsePreviewToEditorEnvelope(event, security)?.message ?? null;
}

export function readPreviewRuntimeChannel(
  href: string,
): PreviewMessageChannel | null {
  try {
    const url = new URL(href);
    const targetOrigin = url.searchParams.get("editorOrigin");
    const previewSession = url.searchParams.get("previewSession");
    if (
      !targetOrigin ||
      !isExactHttpOrigin(targetOrigin) ||
      !isPreviewSession(previewSession)
    ) {
      return null;
    }
    return { targetOrigin, previewSession };
  } catch {
    return null;
  }
}

/** The channel this document was loaded with, once one has been read. */
let documentChannel: PreviewMessageChannel | null = null;

/**
 * The editor channel this preview document was loaded with.
 *
 * The editor frames a preview with the channel in its query string. A
 * client-only preview never changes its URL (memory history), so reading
 * `location` on every message was the same as reading it once. A Theme that
 * runs Start in the preview uses browser history, and its first navigation
 * drops that query: the page then ignored the editor's heartbeat and was
 * reloaded as unresponsive. The first channel read is kept for the life of
 * the document instead. A new channel always comes with a new document, since
 * the editor reloads the frame for a new session.
 */
export function documentPreviewRuntimeChannel(): PreviewMessageChannel | null {
  if (documentChannel) return documentChannel;
  documentChannel = readPreviewRuntimeChannel(window.location.href);
  // A filter script can replaceState before the async preview client loads.
  // Use only this document's own navigation, never a resource or referrer.
  if (!documentChannel && !window.location.search) {
    try {
      const navigation = window.performance.getEntriesByType?.("navigation")?.[0];
      if (navigation?.entryType === "navigation") {
        const original = new URL(navigation.name);
        if (original.origin === window.location.origin &&
            original.pathname === window.location.pathname) {
          documentChannel = readPreviewRuntimeChannel(original.href);
        }
      }
    } catch {
      // Unsupported timing APIs still use the normal editor handshake.
    }
  }
  if (!channelBootstrapStarted) {
    channelBootstrapStarted = true;
    // A document with no channel in its URL waits for the editor's verified
    // offer (preview-channel-bootstrap.ts); one restored from the
    // back-forward cache is loaded again.
    installPreviewDocumentRestoreGuard(window);
    installPreviewChannelBootstrap({
      window,
      fetch: window.fetch.bind(window) as never,
    });
  }
  return documentChannel;
}

let channelBootstrapStarted = false;

export function parseEditorToPreviewWindowEvent(
  event: MessageEvent<unknown>,
): EditorToPreviewMessage | null {
  const channel = documentPreviewRuntimeChannel();
  if (!channel) return null;
  return parseEditorToPreviewEvent(event, {
    expectedOrigin: channel.targetOrigin,
    expectedSource: window.parent,
    previewSession: channel.previewSession,
  });
}

export function postEditorToPreviewMessage(
  target: Window | null | undefined,
  message: EditorToPreviewMessage,
  channel: PreviewMessageChannel,
) {
  if (
    !isExactHttpOrigin(channel.targetOrigin) ||
    !isPreviewSession(channel.previewSession)
  ) {
    return;
  }
  if (!target) return;
  // An iframe React has just created has not navigated yet: it is still
  // `about:blank`, which inherits the editor's own origin. Posting to it with
  // the preview's origin is refused, and the message is gone with nothing but
  // a console warning to say so — the worst way for editor state to go
  // missing, and five of them on every preview load.
  //
  // Readiness cannot be the test here. `request-size` is itself how the editor
  // recovers when the preview's one-shot `ready` was emitted before the parent
  // was listening, so a send gated on ready would remove the path that makes
  // the frame ready. The origin is the honest question: a frame serving the
  // preview is cross-origin, so reading its location throws, and that throw is
  // the proof this is the frame the channel was opened for. Anything readable
  // is still the blank one, and the send is skipped rather than dropped.
  try {
    if (target.location.origin !== channel.targetOrigin) return;
  } catch {
    // Cross-origin, which is what a loaded preview looks like from here.
  }
  target.postMessage(
    { ...message, previewSession: channel.previewSession },
    channel.targetOrigin,
  );
}

/** This document's id, once minted. */
let documentIdentity: string | null = null;

/**
 * The id of the preview document this module runs in: one per document,
 * minted on first use.
 *
 * Module-level, so it lives exactly as long as the module: the Theme bridge,
 * its content module and its height reporter import one copy of this module
 * per page, and the built-in route imports it directly, so an effect that
 * runs again (or a StrictMode remount) in the same document keeps it, and a
 * reloaded page has a new one. The editor uses it to tell a ready from a new
 * document apart from the same document announcing itself again, and to drop
 * a message a replaced document sent late (C5).
 *
 * Not a secret and not a capability: the channel's origin, source and
 * session checks are unchanged. `crypto.getRandomValues`, not `randomUUID`,
 * which needs a secure context a preview served over plain HTTP on a LAN
 * address is not.
 */
export function documentPreviewIdentity(): string {
  if (documentIdentity === null) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    documentIdentity = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  }
  return documentIdentity;
}

const PREVIEW_DOCUMENT_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Whether `value` is a document id as `documentPreviewIdentity` mints one. */
export function isPreviewDocumentId(value: unknown): value is string {
  return typeof value === "string" && PREVIEW_DOCUMENT_ID_PATTERN.test(value);
}

/**
 * Every frame→editor message goes through here, so every one carries this
 * document's id on its envelope, after the message's own fields: a message
 * cannot name another document.
 */
export function postPreviewToEditorMessage(
  message: PreviewToEditorMessage,
  channel = documentPreviewRuntimeChannel(),
) {
  if (
    !channel ||
    !isExactHttpOrigin(channel.targetOrigin) ||
    !isPreviewSession(channel.previewSession)
  ) {
    return;
  }
  window.parent.postMessage(
    {
      ...message,
      previewSession: channel.previewSession,
      previewDocument: documentPreviewIdentity(),
    },
    channel.targetOrigin,
  );
}
