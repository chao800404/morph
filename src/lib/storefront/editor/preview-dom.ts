import { astroLayers } from "./astro-layers";
export { clearAstroLayerChoice, resolveAstroLayer, restoreAstroCopy } from "./astro-layers";
import {
  isContentBindingState,
  selectionKindFromElement,
  type ContentBindingState,
  type ContentUnavailableReason,
  type EditableDescendantField,
} from "./selection-taxonomy";
import type {
  PreviewEditableNode,
  PreviewSelectionRestoreTarget,
  PreviewServedContent,
  PreviewStyleSnapshot,
  SectionPresentationToken,
} from "./preview-protocol";

/**
 * How the editor finds content in a rendered preview.
 *
 * Pure DOM reading, deliberately: it asks a document what is on it and never
 * asks how that document was produced. That is what lets the same code answer
 * for the compatibility renderer, which annotates as it evaluates, and for a
 * real React preview, where the annotations were written in at compile time.
 * Two implementations would mean the editor could find a different element in
 * each, which is worse than finding none.
 */

export function selectionStyleSnapshot(
  computed: CSSStyleDeclaration,
): PreviewStyleSnapshot {
  return {
    fontSize: computed.fontSize,
    lineHeight: computed.lineHeight,
    fontFamily: computed.fontFamily,
    fontWeight: computed.fontWeight,
    textAlign: computed.textAlign,
    paddingTop: computed.paddingTop,
    paddingBottom: computed.paddingBottom,
    paddingLeft: computed.paddingLeft,
    paddingRight: computed.paddingRight,
    marginTop: computed.marginTop,
    marginBottom: computed.marginBottom,
    marginLeft: computed.marginLeft,
    marginRight: computed.marginRight,
    color: computed.color,
    backgroundColor: computed.backgroundColor,
    backgroundImage: computed.backgroundImage,
    borderRadius: computed.borderRadius,
    borderTopLeftRadius: computed.borderTopLeftRadius,
    borderTopRightRadius: computed.borderTopRightRadius,
    borderBottomRightRadius: computed.borderBottomRightRadius,
    borderBottomLeftRadius: computed.borderBottomLeftRadius,
    borderTopWidth: computed.borderTopWidth,
    borderTopStyle: computed.borderTopStyle,
    borderTopColor: computed.borderTopColor,
    display: computed.display,
    flexDirection: computed.flexDirection,
    gap: computed.gap,
    width: computed.width,
    height: computed.height,
    minWidth: computed.minWidth,
    maxWidth: computed.maxWidth,
    minHeight: computed.minHeight,
    maxHeight: computed.maxHeight,
    boxSizing: computed.boxSizing,
    position: computed.position,
    top: computed.top,
    left: computed.left,
    zIndex: computed.zIndex,
    opacity: computed.opacity,
    overflow: computed.overflow,
    transform: computed.transform,
    alignItems: computed.alignItems,
    justifyContent: computed.justifyContent,
  };
}

/**
 * A restore target whose row path is re-read through the row's `id`.
 *
 * The path names the row by index, and after a reorder that index belongs to
 * another row: restoring by it would move the selection, silently, onto a row
 * the author did not pick. The id stays with the row, so the path is taken
 * from wherever that row is now. A row that is gone leaves the target alone;
 * the identities below decide, as they did before ids were carried.
 */
function followRestoredRow(
  section: HTMLElement,
  target: PreviewSelectionRestoreTarget,
): PreviewSelectionRestoreTarget {
  const match =
    target.itemId && target.fieldPath
      ? /^([^.]+)\.(\d+)(\..+)?$/.exec(target.fieldPath)
      : null;
  if (!match) return target;
  const [, key = "", , rest = ""] = match;
  for (const row of section.querySelectorAll<HTMLElement>(
    `[data-storefront-item-id="${CSS.escape(target.itemId!)}"][data-storefront-field-path]`,
  )) {
    // The row itself (`items.2`), not a field inside it.
    const rowPath = row.dataset.storefrontFieldPath ?? "";
    const index = rowPath.startsWith(`${key}.`)
      ? rowPath.slice(key.length + 1)
      : "";
    if (!/^\d+$/.test(index)) continue;
    return { ...target, fieldPath: `${rowPath}${rest}` };
  }
  return target;
}

/** Finds a selection target within a rendered page without broadening to its root. */
export function findPreviewSelectionRestoreElement(
  root: HTMLElement,
  target: PreviewSelectionRestoreTarget,
  retainedElement?: HTMLElement | null,
): HTMLElement | null {
  if (target.isSection) return null;
  target = followRestoredRow(root, target);
  const sourceLocationSelector = target.sourceLocation
    ? `[data-morph-loc="${CSS.escape(target.sourceLocation)}"]`
    : null;
  const selectorWithSourceLocation = (selector: string) =>
    sourceLocationSelector ? `${selector}${sourceLocationSelector}` : null;
  const identitySelectors = [
    // An id the author wrote is the only identity that survives an edit above
    // the element. It leads, and everything below it remains because the id
    // can be changed or deleted between the selection and the restore, and
    // because an `id` put on a component is a prop it may never pass on.
    target.htmlId
      ? selectorWithSourceLocation(`#${CSS.escape(target.htmlId)}`)
      : null,
    target.htmlId ? `#${CSS.escape(target.htmlId)}` : null,
    // A source location can be stale while the preview is being replaced. Use
    // it to disambiguate an authored identity first, but never let it override
    // a field/node identity and select an adjacent wrapper instead.
    target.nodeId && target.fieldPath
      ? selectorWithSourceLocation(
          `[data-morph-node="${CSS.escape(target.nodeId)}"][data-storefront-field-path="${CSS.escape(target.fieldPath)}"]`,
        )
      : null,
    target.fieldPath
      ? selectorWithSourceLocation(
          `[data-storefront-field-path="${CSS.escape(target.fieldPath)}"]`,
        )
      : null,
    target.nodeId
      ? selectorWithSourceLocation(
          `[data-morph-node="${CSS.escape(target.nodeId)}"]`,
        )
      : null,
    target.elementKey
      ? selectorWithSourceLocation(
          `[data-morph-element="${CSS.escape(target.elementKey)}"]`,
        )
      : null,
    target.fieldKey
      ? selectorWithSourceLocation(
          `[data-storefront-field="${CSS.escape(target.fieldKey)}"]`,
        )
      : null,
    target.nodeId && target.fieldPath
      ? `[data-morph-node="${CSS.escape(target.nodeId)}"][data-storefront-field-path="${CSS.escape(target.fieldPath)}"]`
      : null,
    target.fieldPath
      ? `[data-storefront-field-path="${CSS.escape(target.fieldPath)}"]`
      : null,
    target.nodeId ? `[data-morph-node="${CSS.escape(target.nodeId)}"]` : null,
    target.elementKey
      ? `[data-morph-element="${CSS.escape(target.elementKey)}"]`
      : null,
    target.fieldKey
      ? `[data-storefront-field="${CSS.escape(target.fieldKey)}"]`
      : null,
  ].filter((selector): selector is string => selector !== null);
  for (const selector of identitySelectors) {
    // A row a component renders has its path twice: on the element the
    // component returns, and on the preview's own wrapper around it, which
    // takes no space and would leave the selection with nothing to outline.
    // A field the editor refused is never restored onto at all.
    let wrapper: HTMLElement | null = null;
    for (const match of root.querySelectorAll<HTMLElement>(selector)) {
      if (
        match.hasAttribute("data-storefront-field") &&
        !previewFieldBinding(match)?.fieldKey
      ) {
        continue;
      }
      if (!match.matches(PREVIEW_ROW_WRAPPER_SELECTOR)) return match;
      wrapper ??= match;
    }
    if (wrapper) return wrapper;
  }

  // A source location is the explicit identity sent by a tree row. Prefer it
  // whenever the freshly rendered document still has that location; otherwise
  // every plain element in the same section would resolve to the previously
  // selected sibling simply because it remains connected to the DOM.
  if (sourceLocationSelector) {
    // Of several, the one nearest to what was selected: the same item of a
    // list stays the selected one.
    for (
      let around = retainedElement?.isConnected ? retainedElement : null;
      around && around !== root && root.contains(around);
      around = around.parentElement
    ) {
      if (around.matches(sourceLocationSelector)) return around;
      const near = around.querySelector<HTMLElement>(sourceLocationSelector);
      if (near) return near;
    }
    const match = root.querySelector<HTMLElement>(sourceLocationSelector);
    if (match) return match;
  }

  // Formatting or adding lines in Code mode can make that location stale,
  // while React commonly keeps the same DOM node alive through Fast Refresh.
  // Preserve the concrete identity only after the requested location failed;
  // stable field/node identities above still win whenever the component
  // exposes one.
  if (
    retainedElement?.isConnected &&
    retainedElement !== root &&
    root.contains(retainedElement)
  ) {
    return retainedElement;
  }

  return null;
}

export function resolvePreviewSelectionRestoreElement(
  section: HTMLElement,
  target: PreviewSelectionRestoreTarget,
  retainedElement?: HTMLElement | null,
): HTMLElement {
  if (target.isSection) return section;
  return (
    findPreviewSelectionRestoreElement(section, target, retainedElement) ??
    section
  );
}

export const PREVIEW_EDITABLE_NODE_SELECTOR = [
  "[data-morph-node]",
  "[data-storefront-field-path]",
  "[data-storefront-field]",
  // Compile-time source positions make any authored element selectable, so a
  // component works in the editor without hand-written identity markers.
  "[data-morph-loc]",
].join(",");

/**
 * A layout-neutral row boundary injected only for preview bookkeeping.
 *
 * It remains in the DOM so array reordering retains `items.N`, but it is not
 * authored JSX and therefore must never become a second, fake row in the
 * editor tree. Authored `display: contents` elements deliberately do not match.
 */
export const PREVIEW_ROW_WRAPPER_SELECTOR = "[data-morph-preview-row-wrapper]";

/**
 * Written by the compiler beside a hand-written `data-storefront-field` it
 * refused (`FIELD_REFUSED_ATTRIBUTE` in `inject-preview-bindings.ts`), with
 * `conflict` or `unproven`. Spelled out here because this module is copied
 * into the preview bridge, which cannot import the compiler; a test holds the
 * two equal.
 */
export const PREVIEW_FIELD_REFUSED_ATTRIBUTE = "data-morph-field-refused";

/**
 * Written by the compiler on a Document section's wrapper while the page that
 * section came from lists it as hidden (`SECTION_HIDDEN_ATTRIBUTE` in
 * `inject-preview-bindings.ts`; a test holds the two equal). What renders
 * inside is the component's defaults, not the section's content, so nothing
 * there is offered: a hidden section is not selectable (content binding
 * contract §6), exactly as when the author's own guard leaves it unrendered.
 */
export const PREVIEW_SECTION_HIDDEN_ATTRIBUTE = "data-morph-section-hidden";

/** Whether an element is, or is inside, a section the author hid. */
export function isInHiddenPreviewSection(element: Element): boolean {
  return (
    element.closest(
      `[data-storefront-section-id][${PREVIEW_SECTION_HIDDEN_ATTRIBUTE}]`,
    ) !== null
  );
}

/**
 * Elements that act as a selectable section root.
 *
 * `data-storefront-section-id` is injected when a component resolves to a
 * Document section. `data-morph-section` is authored in the component's own
 * source, so a component added purely in code is selectable without being
 * registered in the manifest or given a Document section first.
 */
export const PREVIEW_SECTION_ROOT_SELECTOR =
  // Over-selects on purpose: every candidate is still filtered by
  // `isPreviewSectionRoot`, which decides whether it really starts a section.
  "[data-storefront-section-id],[data-morph-section],[data-morph-component]";

/** Section identity, preferring the Document binding when both are present. */
/**
 * L1.5a (docs/astro-theme-plan.md 3.6.2.2): an Astro Live Preview has no
 * Document sections, so an element is selected by its source location alone.
 * Set by that preview's client only; every other preview is unchanged.
 */
type PreviewSourceSelection = Readonly<{ nonce: string }>;

function previewSourceSelection(): PreviewSourceSelection | null {
  const value = (globalThis as { __morphPreviewSourceSelection?: unknown })
    .__morphPreviewSourceSelection;
  if (!value || typeof value !== "object") return null;
  const nonce = (value as { nonce?: unknown }).nonce;
  return typeof nonce === "string" && /^[0-9a-f]{16}$/.test(nonce)
    ? { nonce }
    : null;
}

/** Selection identity of a source-located element: its file, not an instance. */
export const PREVIEW_SOURCE_SECTION_PREFIX = "source:";

function sourceSelectionSectionId(location: string | undefined): string | null {
  if (!location || !previewSourceSelection()) return null;
  const file = location.replace(/:\d+:\d+$/, "");
  return file !== location && file.startsWith("src/")
    ? `${PREVIEW_SOURCE_SECTION_PREFIX}${file}`
    : null;
}

/**
 * Boundary marker v2 (M2 PR-I): `morph:s2 <nonce>:<rule>:<route sha256>:
 * <start>:<end>`, the plugin's `ASTRO_PREVIEW_BOUNDARY_MARKER` (tested
 * equal; this module cannot import it). The v1 `morph:s ` format is no longer
 * read: an element inside only v1 markers is `outside`.
 */
export const PREVIEW_BOUNDARY_MARKER =
  /^(\/?)morph:s2 ([0-9a-f]{16}):(\d{1,3}):([0-9a-f]{64}):(\d{1,6}):(\d{1,6})$/;

export type PreviewBoundaryReport = Readonly<{
  /**
   * `<nonce>:<rule>:<route sha256>:<start>:<end>`, or null outside every
   * boundary. An identity hint for Core to verify, never one to trust.
   */
  marker: string | null;
  /** Whether the range is one the canvas may select. Never a binding. */
  selectable: boolean;
  /** Why not: outside, unpaired, crossing, duplicate, empty, split-inside. */
  reason: string | null;
}>;

/**
 * The boundary candidate an element sits in, judged on the DOM as it is.
 *
 * Markers with another nonce are ignored, not trusted and not counted. A range
 * is selectable only when its opening and closing comments share a parent,
 * nest cleanly, occur once in the document and enclose an element; anything
 * else is reported as not selectable, never repaired.
 */
export function previewSourceBoundaryOf(
  element: Element,
): PreviewBoundaryReport | null {
  const mode = previewSourceSelection();
  if (!mode) return null;
  const read = boundaryMarkerReader(mode.nonce);
  // A level passed on the way up that holds a marker without its partner had
  // a range split by the browser (a block inside `<p>`, a row moved into a
  // tbody): the enclosing candidate then holds content of a range it cannot
  // see, so it is reported but never selectable.
  let splitInside = false;
  for (let node: Node | null = element; node?.parentNode; node = node.parentNode) {
    const closedBefore = new Set<string>();
    for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling) {
      const marker = read(sibling);
      if (!marker) continue;
      if (marker.close) {
        closedBefore.add(marker.id);
        continue;
      }
      if (closedBefore.delete(marker.id)) continue;
      const judged = judgeBoundary(sibling, marker.id, read);
      return splitInside && judged.selectable
        ? { ...judged, selectable: false, reason: "split-inside" }
        : judged;
    }
    if (!levelIsBalanced(node.parentNode, read)) splitInside = true;
  }
  return { marker: null, selectable: false, reason: "outside" };
}

type BoundaryMarkerReader = (
  node: Node,
) => { close: boolean; id: string } | null;

/** Reads a `morph:s2` comment of `nonce`; any other node is not a marker. */
function boundaryMarkerReader(nonce: string): BoundaryMarkerReader {
  return (node: Node) => {
    if (node.nodeType !== 8) return null;
    const match = PREVIEW_BOUNDARY_MARKER.exec((node as Comment).data);
    if (!match || match[2] !== nonce) return null;
    return {
      close: match[1] === "/",
      id: `${match[2]}:${match[3]}:${match[4]}:${match[5]}:${match[6]}`,
    };
  };
}

function levelIsBalanced(
  parent: Node,
  read: BoundaryMarkerReader,
): boolean {
  const open: string[] = [];
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    const marker = read(child);
    if (!marker) continue;
    if (!marker.close) open.push(marker.id);
    else if (open.pop() !== marker.id) return false;
  }
  return open.length === 0;
}

function judgeBoundary(
  open: Node,
  id: string,
  read: BoundaryMarkerReader,
): PreviewBoundaryReport {
  const refuse = (reason: string) => ({ marker: id, selectable: false, reason });
  const stack: string[] = [];
  let elements = 0;
  let closed = false;
  for (let sibling = open.nextSibling; sibling; sibling = sibling.nextSibling) {
    const marker = read(sibling);
    if (!marker) {
      if (sibling.nodeType === 1) elements++;
      continue;
    }
    if (marker.id === id) {
      if (!marker.close) return refuse("duplicate");
      if (stack.length > 0) return refuse("crossing");
      closed = true;
      break;
    }
    if (!marker.close) stack.push(marker.id);
    else if (stack.pop() !== marker.id) return refuse("crossing");
  }
  if (!closed) return refuse("unpaired");
  let opens = 0;
  // The document holding the range: the frame's own, in the bridge.
  const owner = open.ownerDocument ?? document;
  const walker = owner.createTreeWalker(owner, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const marker = read(node);
    if (marker && !marker.close && marker.id === id) opens++;
  }
  if (opens !== 1) return refuse("duplicate");
  if (elements === 0) return refuse("empty");
  return { marker: id, selectable: true, reason: null };
}

/** Why a basis token is not acknowledged; said in the frame's trace only. */
export type AstroBasisAckCause =
  | "no-basis"
  | "not-document-navigation"
  | "no-served-content"
  | "other-snapshot"
  | "wrong-nonce"
  | "no-boundary"
  | "duplicate-boundary"
  | "unpaired-boundary"
  | "split-boundary"
  | "crossing-boundary"
  | "empty-boundary"
  /** `expect: "hidden"`: no `morph:h2` of the identity on the page. */
  | "no-hidden-marker"
  /** `expect: "hidden"`: more than one `morph:h2` of the identity. */
  | "duplicate-hidden-marker"
  /** `expect: "hidden"`: a `morph:s2` of the identity is on the page. */
  | "boundary-while-hidden"
  /** Shown (`expect: "shown"` or none): a `morph:h2` of the identity. */
  | "hidden-marker-while-shown";

export type AstroBasisAckVerdict =
  | Readonly<{ applied: true }>
  | Readonly<{ applied: false; cause: AstroBasisAckCause }>;

/**
 * Whether the document holds the boundary `identity` exactly once (option B),
 * by the rule a click is selected by (`judgeBoundary`): one opening and one
 * closing `morph:s2` comment of that id with this preview's `nonce`, under
 * the same parent, the opening first, nested cleanly with every other
 * boundary (none crossing it) and enclosing an element. Markers of another
 * nonce are not counted; an identity of another nonce is refused. The
 * identity was confirmed against Core's binding view when it was selected;
 * this only says it is still on the page, once, as a click would see it.
 */
export function astroBasisBoundaryVerdict(
  identity: string,
  nonce: string | null,
  root: Document,
): AstroBasisAckVerdict {
  if (!nonce || identity.split(":")[0] !== nonce) {
    return { applied: false, cause: "wrong-nonce" };
  }
  const read = boundaryMarkerReader(nonce);
  const opens: Node[] = [];
  const closes: Node[] = [];
  const walker = root.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const marker = read(node);
    if (marker?.id === identity) (marker.close ? closes : opens).push(node);
  }
  if (opens.length === 0 && closes.length === 0) {
    return { applied: false, cause: "no-boundary" };
  }
  if (opens.length > 1 || closes.length > 1) {
    return { applied: false, cause: "duplicate-boundary" };
  }
  if (opens.length !== 1 || closes.length !== 1) {
    return { applied: false, cause: "unpaired-boundary" };
  }
  if (opens[0]!.parentNode !== closes[0]!.parentNode) {
    return { applied: false, cause: "split-boundary" };
  }
  // The selection rule itself, from the opening comment: order, crossing,
  // the document-wide count and emptiness.
  const judged = judgeBoundary(opens[0]!, identity, read);
  if (judged.selectable) return { applied: true };
  switch (judged.reason) {
    case "crossing":
      return { applied: false, cause: "crossing-boundary" };
    case "empty":
      return { applied: false, cause: "empty-boundary" };
    case "duplicate":
      return { applied: false, cause: "duplicate-boundary" };
    default:
      return { applied: false, cause: "unpaired-boundary" };
  }
}

/**
 * The frame's answer to a basis token (option B). Only a page that navigates
 * as documents takes this branch at all, so a Start frame never does; the
 * page must name the snapshot the token names (its own `morph-content`
 * stamp, read from its navigation entry) and hold the boundary once. The
 * page runs author code: this narrows what the editor accepts, and the
 * editor checks the same pair against Core again.
 */
export function astroBasisAckVerdict(args: {
  token: SectionPresentationToken;
  documentNavigation: boolean;
  nonce: string | null;
  /** The frame's document, read as a click reads it. */
  root: Document;
  servedContent: PreviewServedContent | null;
}): AstroBasisAckVerdict {
  const basis = args.token.basis;
  if (!basis) return { applied: false, cause: "no-basis" };
  if (!args.documentNavigation) {
    return { applied: false, cause: "not-document-navigation" };
  }
  if (!args.servedContent) {
    return { applied: false, cause: "no-served-content" };
  }
  if (
    args.servedContent.ticket !== basis.servedContent.ticket ||
    args.servedContent.instance !== basis.servedContent.instance
  ) {
    return { applied: false, cause: "other-snapshot" };
  }
  if (!args.nonce || basis.identity.split(":")[0] !== args.nonce) {
    return { applied: false, cause: "wrong-nonce" };
  }
  const hiddenMarkers = astroHiddenMarkerCount(
    basis.identity,
    args.nonce,
    args.root,
  );
  if (basis.expect === "hidden") {
    // D3 Hide: the guard rendered the marker in place of the mount, once,
    // and nothing of the mount's boundary is on the page.
    if (hiddenMarkers === 0) {
      return { applied: false, cause: "no-hidden-marker" };
    }
    if (hiddenMarkers > 1) {
      return { applied: false, cause: "duplicate-hidden-marker" };
    }
    if (astroBoundaryMarkerCount(basis.identity, args.nonce, args.root) > 0) {
      return { applied: false, cause: "boundary-while-hidden" };
    }
    return { applied: true };
  }
  if (hiddenMarkers > 0) {
    return { applied: false, cause: "hidden-marker-while-shown" };
  }
  return astroBasisBoundaryVerdict(basis.identity, args.nonce, args.root);
}

/**
 * The hidden-section marker the Astro preview's Hide guard renders in place
 * of a mount (`astro-preview-locate.ts`): `morph:h2 <nonce>:<rule>:<route
 * sha256>:<start>:<end>`, the same identity as the mount's boundary.
 */
export const PREVIEW_HIDDEN_MARKER =
  /^morph:h2 ([0-9a-f]{16}):(\d{1,3}):([0-9a-f]{64}):(\d{1,6}):(\d{1,6})$/;

/** How many `morph:h2` comments of `identity` (this `nonce`) the page has. */
function astroHiddenMarkerCount(
  identity: string,
  nonce: string,
  root: Document,
): number {
  let count = 0;
  const walker = root.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const match = PREVIEW_HIDDEN_MARKER.exec((node as Comment).data);
    if (
      match &&
      match[1] === nonce &&
      `${match[1]}:${match[2]}:${match[3]}:${match[4]}:${match[5]}` === identity
    ) {
      count++;
    }
  }
  return count;
}

/** How many `morph:s2` comments, opening or closing, of `identity` there are. */
function astroBoundaryMarkerCount(
  identity: string,
  nonce: string,
  root: Document,
): number {
  const read = boundaryMarkerReader(nonce);
  let count = 0;
  const walker = root.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (read(node)?.id === identity) count++;
  }
  return count;
}

/** This preview's boundary nonce, or null outside a source-selection preview. */
export function previewBoundaryNonce(): string | null {
  return previewSourceSelection()?.nonce ?? null;
}

const SOURCE_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The identity part of a selection report (M2 PR-I, P1/P3/P6).
 *
 * `astroIdentityV2` is whether the editor announced `astro-identity-v2` for
 * this document. It selects the format only, never trust:
 *
 * - announced: the v2 boundary id and, when the element carries a
 *   well-formed `data-morph-loc-s`, its file's sha256 as `sourceDigest`;
 * - not announced (an editor older than v2): the boundary with `marker: null`
 *   and no `sourceDigest`, which is what that editor's limits accept. Its
 *   L1.5a fields (`sourceLocation`, `sourceVersion`) are sent apart from this
 *   and are the same either way.
 *
 * Outside the source-selection preview (every Start page) this is
 * `{ previewBoundary: null }`, as before.
 */
export function previewSourceIdentityReport(
  element: HTMLElement,
  astroIdentityV2: boolean,
): { previewBoundary: PreviewBoundaryReport | null; sourceDigest?: string } {
  const boundary = previewSourceBoundaryOf(element);
  if (!boundary) return { previewBoundary: null };
  if (!astroIdentityV2) {
    return { previewBoundary: { ...boundary, marker: null } };
  }
  const digest = element.dataset.morphLocS;
  return digest && SOURCE_DIGEST.test(digest)
    ? { previewBoundary: boundary, sourceDigest: digest }
    : { previewBoundary: boundary };
}

export function previewSectionIdOf(element: HTMLElement): string | undefined {
  return (
    element.dataset.storefrontSectionId ??
    element.dataset.morphSection ??
    element.dataset.morphRoutePath ??
    // Falls back to the component's own source file, so a component with no
    // authored markers still has a stable section identity.
    element.dataset.morphSourceFile ??
    undefined
  );
}

/**
 * Whether an element acts as a section root.
 *
 * A Document-bound section always is. An authored `data-morph-section` only
 * counts outside a Document section: treating a nested one as its own root
 * would cut its children out of the enclosing section and leave them
 * unselectable.
 */
export function isPreviewSectionRoot(element: HTMLElement): boolean {
  if (element.dataset.storefrontSectionId) return true;
  if (element.dataset.morphSection) {
    return !element.parentElement?.closest("[data-storefront-section-id]");
  }
  if (element.dataset.morphRoutePath) return true;
  // The preview renderer marks the root element of every component it renders,
  // which is exactly where one component's markup ends and another's begins.
  // Deriving this from source-file changes instead would also match a route's
  // own markup, and that outer element would then absorb every component
  // nested inside it.
  if (!element.dataset.morphComponent) return false;
  return !element.parentElement?.closest("[data-storefront-section-id]");
}

export function closestPreviewSectionRoot(
  element: HTMLElement,
): HTMLElement | null {
  let current: HTMLElement | null = element;
  while (current) {
    if (isPreviewSectionRoot(current)) return current;
    current = current.parentElement;
  }
  return null;
}

export function previewSectionSelector(sectionId: string): string {
  const escaped = CSS.escape(sectionId);
  return [
    `[data-storefront-section-id="${escaped}"]`,
    `[data-morph-section="${escaped}"]`,
    `[data-morph-route-path="${escaped}"]`,
    // A component with no authored markers is identified by its source file.
    `[data-morph-source-file="${escaped}"]`,
  ].join(",");
}

/**
 * Why a frame must not apply an `update-selection-field` post, or null when
 * it may: the one rule the Theme bridge and Morph's own preview route share.
 *
 * The post names the section the editor's Inspector is typing into. It is
 * applied only to that section, only while it is the one this page has
 * selected, only while the element selected for it is still on the page and
 * is the element its id finds there (a render that replaced it, or a page
 * the frame moved to by itself, leaves a stale one), and never to a section
 * this page holds hidden. Defence in depth: the page runs Theme JavaScript,
 * so the editor's own checks before it posts are the barrier that counts.
 */
export function selectionFieldRefusal(
  message: Readonly<{ sectionId: string }>,
  selected: Readonly<{
    sectionId: string | null;
    section: Element | null;
  }> | null,
  root: Pick<Document, "querySelector">,
  isHidden: (sectionId: string) => boolean,
): string | null {
  if (!selected) return "nothing is selected";
  if (message.sectionId !== selected.sectionId) {
    return "it names another section than the one selected";
  }
  const section = selected.section;
  if (
    !section ||
    !section.isConnected ||
    root.querySelector(previewSectionSelector(message.sectionId)) !== section
  ) {
    return "the selected section is not on this page";
  }
  if (isHidden(message.sectionId) || isInHiddenPreviewSection(section)) {
    return "the section is hidden";
  }
  return null;
}

/**
 * Logs a refused selection-field post to the page's own console, and says
 * nothing to the editor. Bounded: the reason is one of a few fixed strings,
 * the id is cut short, and a page logs at most `limit` of them.
 */
export function createSelectionFieldRefusalLog(limit = 20) {
  let logged = 0;
  return (reason: string, sectionId: unknown) => {
    if (logged >= limit) return;
    logged += 1;
    console.debug(
      `[morph] update-selection-field not applied: ${reason} (section ${String(sectionId).slice(0, 100)})`,
    );
  };
}

/**
 * The content field an element is bound to, or `null` when it names none the
 * editor can prove.
 *
 * Every reading of an element's field goes through here — the tree, a click
 * and the descendants a selection offers — so the three cannot disagree.
 *
 * Three refusals:
 *
 * - Anything inside a section the author hid
 *   (`PREVIEW_SECTION_HIDDEN_ATTRIBUTE`): it shows the component's defaults,
 *   and an edit there would write into a section the author is not seeing.
 * - A hand-written marker the compiler refused (`FIELD_REFUSED_ATTRIBUTE`):
 *   it names a field the element does not provably render. The marker is kept
 *   as the author wrote it, so it is still in the DOM; it is a hint, never
 *   where an edit goes (rule 02 §8.5).
 * - Inside a row a component renders, a field must address that row. The
 *   component names its own props, and a prop is the row's only when the
 *   list's call site proved it and the compiler said so with a path under the
 *   row's. Anything else there — a prop the list set from elsewhere, a list
 *   the component keeps of its own — names a field of the component, not of
 *   the section, and reading it as the section's would write to a field the
 *   section never declared.
 */
export function previewFieldBinding(
  element: HTMLElement,
): { fieldKey: string | null; fieldPath: string | null } | null {
  const fieldKey = element.dataset.storefrontField || null;
  const fieldPath = element.dataset.storefrontFieldPath || null;
  if (!fieldKey && !fieldPath) return null;
  if (element.hasAttribute(PREVIEW_FIELD_REFUSED_ATTRIBUTE)) return null;
  if (isInHiddenPreviewSection(element)) return null;
  const row = enclosingComponentRow(element);
  if (row) {
    const rowPath = row.dataset.storefrontFieldPath;
    if (
      !rowPath ||
      !fieldPath ||
      (fieldPath !== rowPath && !fieldPath.startsWith(`${rowPath}.`))
    ) {
      return null;
    }
  }
  return { fieldKey, fieldPath };
}

/**
 * The preview's wrapper around a row a component renders, when `element` is
 * inside one in the same section.
 */
function enclosingComponentRow(element: HTMLElement): HTMLElement | null {
  const row = element.parentElement?.closest<HTMLElement>(
    PREVIEW_ROW_WRAPPER_SELECTOR,
  );
  return row &&
    closestPreviewSectionRoot(row) === closestPreviewSectionRoot(element)
    ? row
    : null;
}

/**
 * Whether an element's content is one the editor must not name.
 *
 * A field marker it refused, and inside a component's row any element with no
 * proven field: the names a selection otherwise falls back to (the element's
 * `data-morph-element`, its tag) are guesses at a top-level field, and a row
 * has none.
 */
function isRefusedContent(element: HTMLElement): boolean {
  if (previewFieldBinding(element)?.fieldKey) return false;
  return (
    element.hasAttribute("data-storefront-field") ||
    enclosingComponentRow(element) !== null
  );
}

/**
 * Why an element offers no content, or `null` when it offers some or names
 * none to begin with.
 *
 * Read from what the compiler wrote: a refused hand-written marker says
 * whether it conflicts with what the element renders or could not be proven.
 * Inside a component's row, an empty field is a prop the list did not set
 * from the row; a field with no path is a component that was not handed its
 * row; a path that is not the row's is a list of the component's own.
 */
export function previewContentUnavailableReason(
  element: HTMLElement,
): ContentUnavailableReason | null {
  if (!element.hasAttribute("data-storefront-field")) return null;
  if (previewFieldBinding(element)?.fieldKey) return null;
  const refused = element.getAttribute(PREVIEW_FIELD_REFUSED_ATTRIBUTE);
  if (refused === "conflict") return "marker-conflicts-source";
  if (refused !== null) return "marker-unproven";
  if (!enclosingComponentRow(element)) return null;
  if (element.dataset.storefrontField === "") return "value-not-from-row";
  return element.dataset.storefrontFieldPath ? "nested-list" : "row-not-passed";
}

/**
 * The `id` of the repeated-field row an element belongs to, in its own
 * section: what lets the editor confirm the row before it writes, since the
 * index in its path moves whenever the rows do.
 */
function previewRowItemId(element: HTMLElement): string | null {
  const row = element.closest<HTMLElement>("[data-storefront-item-id]");
  if (
    !row ||
    closestPreviewSectionRoot(row) !== closestPreviewSectionRoot(element)
  ) {
    return null;
  }
  const id = row.dataset.storefrontItemId ?? "";
  if (!id || id.length > 200) return null;
  // An id is an identity only while one row holds it. Two rows sharing one
  // cannot be told apart, so the element is reported as having none, and the
  // editor refuses to write rather than pick one.
  //
  // Counted within one list of one section: two lists may legitimately reuse
  // an id (`normalizeDocumentRowIds` scopes ids per array too), and only a
  // collision inside the same list leaves a row ambiguous.
  const listKey = (row.dataset.storefrontFieldPath ?? "").split(".")[0] ?? "";
  const section = closestPreviewSectionRoot(row) ?? row.ownerDocument;
  const rowPaths = new Set<string>();
  for (const candidate of section.querySelectorAll<HTMLElement>(
    `[data-storefront-item-id="${CSS.escape(id)}"][data-storefront-field-path]`,
  )) {
    const path = candidate.dataset.storefrontFieldPath ?? "";
    if (/^[^.]+\.\d+$/.test(path) && path.startsWith(`${listKey}.`)) {
      rowPaths.add(path);
    }
  }
  return rowPaths.size > 1 ? null : id;
}

/** Whether something inside `element` is a field the editor can prove. */
function hasBoundDescendantField(element: HTMLElement): boolean {
  for (const candidate of element.querySelectorAll<HTMLElement>(
    "[data-storefront-field]",
  )) {
    if (previewFieldBinding(candidate)?.fieldKey) return true;
  }
  return false;
}

function previewEditableNodeLabel(
  element: HTMLElement,
  fieldPath = element.dataset.storefrontFieldPath ?? "",
): string {
  // `Div#hero-content`, or `Div` when the element was never named: the tag says
  // what it is and the id says which one. Written this way round rather than
  // the id alone so one form covers both, and so a named element still reads
  // as the same kind of thing as its unnamed neighbours.
  //
  // The name is deliberately independent of editor markers and field bindings.
  // Those are implementation identities, not names an author sees in their own
  // HTML — and reading "Heading" on an element nobody named would leave no way
  // to tell which elements have actually been given a name.
  const authoredId = element.id.trim();
  const idSuffix =
    authoredId && authoredId.length <= 200 ? `#${authoredId}` : "";
  const rawLabel = element.tagName.toLowerCase();
  const label = rawLabel
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (character) => character.toUpperCase());
  const pathSegments = fieldPath.split(".");
  const lastSegment = pathSegments.at(-1);
  const resolvedLabel = label || element.tagName.toLowerCase();
  return `${
    /^\d+$/.test(lastSegment ?? "")
      ? `${resolvedLabel} ${Number(lastSegment) + 1}`
      : resolvedLabel
  }${idSuffix}`.slice(0, 200);
}

/** A file's name as a person reads it: `level-select-page` and `PageHeader`. */
function sourceFileLabel(path: string): string | null {
  const parts = path.replace(/\.[^./]+$/, "").split("/");
  const last = parts.at(-1);
  const name = last === "index" ? parts.at(-2) : last;
  const words = (name ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length > 0 ? words.join(" ").slice(0, 200) : null;
}

/**
 * What a row of a page without sections reads. The outermost element a
 * component's file draws stands for that component; within it, and in the
 * page's own files, an element is its tag as everywhere else.
 */
function pageElementLabel(element: HTMLElement, copies: number): string {
  const file = element.dataset.morphSourceFile;
  const around = element.parentElement?.closest<HTMLElement>(
    "[data-morph-source-file]",
  )?.dataset.morphSourceFile;
  const label =
    (isThemeComponentSourcePath(file) && file && file !== around
      ? sourceFileLabel(file)
      : null) ?? previewEditableNodeLabel(element, "");
  return copies > 1 ? `${label} ×${copies}`.slice(0, 200) : label;
}

/** What lists a page without sections needs to know of it. */
export type PreviewPageStructure = Readonly<{
  layers?:boolean;
  onLayer?:(id:string,element:HTMLElement)=>void;
  onUnrepresentable?:()=>void;
  routePath: string | null;
  /** The copy of a repeated element the selection is in is the one listed. */
  selected?: Element | null;
  /**
   * The places in the source that drew an element, the same for each item of
   * one list. Without it, what every copy holds is listed under one row.
   */
  drawnBy?: (element: Element) => string;
  /** Filled with the copies whose contents are not listed. */
  unlisted?: Set<Element>;
}>;

/**
 * The copies of a list's item that are left out: one is listed with what is
 * in it, as each may hold something else.
 */
function unlistedCopies(
  candidates: readonly HTMLElement[],
  counts: ReadonlyMap<string, number>,
  { selected, drawnBy, unlisted = new Set() }: PreviewPageStructure,
): { unlisted: Set<Element>; listed: ReadonlySet<Element> } {
  unlisted.clear();
  const listed = new Set<Element>();
  if (!drawnBy) return { unlisted, listed };
  const keys = new Map<Element, string>();
  const copies = new Map<string, HTMLElement[]>();
  for (const candidate of candidates) {
    const at = candidate.dataset.morphLoc ?? "";
    if ((counts.get(at) ?? 0) < 2) continue;
    const drawn = drawnBy(candidate);
    if (!drawn) continue;
    const key = `${at}\n${drawn}`;
    keys.set(candidate, key);
    const held = copies.get(key);
    if (held) held.push(candidate);
    else copies.set(key, [candidate]);
  }
  // One line of code is one row, also where it draws two lists.
  const lists = new Map<string, HTMLElement[]>();
  for (const held of copies.values()) {
    if (held.length < 2) continue;
    const at = held[0]!.dataset.morphLoc!;
    lists.set(at, [...(lists.get(at) ?? []), ...held]);
  }
  const chosen = new Map<string, HTMLElement>();
  for (const candidate of candidates) {
    const around =
      candidate.parentElement?.closest<HTMLElement>("[data-morph-loc]");
    const key = keys.get(candidate);
    if (around && unlisted.has(around)) {
      unlisted.add(candidate);
      continue;
    }
    if (!key || copies.get(key)!.length < 2) continue;
    const at = candidate.dataset.morphLoc!;
    let choice = chosen.get(at);
    if (!choice) {
      choice =
        (selected && lists.get(at)!.find((copy) => copy.contains(selected))) ||
        candidate;
      chosen.set(at, choice);
      listed.add(choice);
    }
    // A component inside itself is not another item of the list.
    if (choice !== candidate && !choice.contains(candidate)) {
      unlisted.add(candidate);
    }
  }
  return { unlisted, listed };
}

const sourceAround = (element: Element): string =>
  element.parentElement?.closest<HTMLElement>("[data-morph-loc]")?.dataset
    .morphLoc ?? "";

/**
 * One piece of code may be drawn inside elements of different code: the same
 * lines in a link and in a button. It has one row, in the element the
 * selection is in, or else the nearest to it; without one, in the first.
 */
function chosenHolders(
  candidates: readonly HTMLElement[],
  counts: ReadonlyMap<string, number>,
  unlisted: ReadonlySet<Element>,
  selected: Element | null | undefined,
): ReadonlyMap<string, HTMLElement> {
  const held = new Map<string, HTMLElement[]>();
  for (const candidate of candidates) {
    const at = candidate.dataset.morphLoc ?? "";
    if ((counts.get(at) ?? 0) < 2 || unlisted.has(candidate)) continue;
    const copies = held.get(at);
    if (copies) copies.push(candidate);
    else held.set(at, [candidate]);
  }
  const chosen = new Map<string, HTMLElement>();
  for (const [at, copies] of held) {
    if (new Set(copies.map(sourceAround)).size < 2) continue;
    let choice: HTMLElement | undefined;
    for (
      let around = selected;
      around && !choice;
      around = around.parentElement
    ) {
      choice = copies.find((copy) => around!.contains(copy));
    }
    choice ??= copies[0]!;
    // Of a component inside itself, the outer one.
    chosen.set(at, copies.find((copy) => copy.contains(choice!))!);
  }
  return chosen;
}

export function collectPreviewEditableNodes(
  root: {
    querySelectorAll<T extends Element = Element>(
      selectors: string,
    ): NodeListOf<T>;
  },
  /**
   * The route the editor asked for, once this document shows it: the id a
   * click outside every section is reported under (`resolvePageStandIn`), and
   * so the one a page without sections lists its elements under.
   */
  page?: PreviewPageStructure,
): PreviewEditableNode[] {
  const nodes: PreviewEditableNode[] = [];
  const sourceMode = previewSourceSelection();
  if (
    sourceMode &&
    "body" in root &&
    root.body instanceof HTMLElement
  )
    return astroLayers(root.body, page?.selected, sourceMode.nonce,page?.layers);
  const nodeIds = new Set<string>();
  const shortIds=new Map<string,string>();
  // An HTML id is only an identity while it is the document's. The same
  // component rendered twice writes the same id twice without anyone asking
  // for it, and a selection restored by a duplicate would land on whichever
  // twin the browser happened to return. Counted over the whole document
  // rather than per section, which is the scope the uniqueness rule has.
  const htmlIdCounts = new Map<string, number>();
  for (const element of root.querySelectorAll<HTMLElement>("[id]")) {
    const id = element.id.trim();
    if (id) htmlIdCounts.set(id, (htmlIdCounts.get(id) ?? 0) + 1);
  }
  const sections = root.querySelectorAll<HTMLElement>(
    PREVIEW_SECTION_ROOT_SELECTOR,
  );

  let hasSection = false;
  for (const section of sections) {
    if (!isPreviewSectionRoot(section)) continue;
    hasSection = true;
    // Listed nowhere a click could not reach either.
    if (isInHiddenPreviewSection(section)) continue;
    // Components nest by nature, so a nested component root stays its own
    // section and simply owns fewer elements. Only Document sections are
    // flattened, because a Document section inside another would double-count
    // the same content.
    if (
      section.dataset.storefrontSectionId &&
      section.parentElement?.closest("[data-storefront-section-id]")
    ) {
      continue;
    }
    const sectionId = previewSectionIdOf(section);
    if (!sectionId || sectionId.length > 100) continue;
    const candidates = Array.from(
      section.querySelectorAll<HTMLElement>(PREVIEW_EDITABLE_NODE_SELECTOR),
    ).filter(
      (candidate) =>
        closestPreviewSectionRoot(candidate) === section &&
        !candidate.matches(PREVIEW_ROW_WRAPPER_SELECTOR),
    );
    if (!collect(sectionId, section, candidates)) return nodes;
  }

  // An imported site draws its pages from its own components and has no
  // section to list. What it drew is on the canvas and can be selected there
  // under the page's route; the tree lists the same elements under it.
  const routePath = page?.routePath;
  if (
    !hasSection &&
    routePath?.startsWith("/") &&
    routePath.length <= 100 &&
    !previewSourceSelection()
  ) {
    collect(
      routePath,
      null,
      Array.from(
        root.querySelectorAll<HTMLElement>("[data-morph-loc]"),
      ).filter(isPageSourceElement),
    );
  }

  return nodes;

  /** Adds what one section, or the page itself, offers; false once full. */
  function collect(
    sectionId: string,
    section: HTMLElement | null,
    candidates: readonly HTMLElement[],
  ): boolean {
    const morphNodeCounts = new Map<string, number>();
    const fieldKeyCounts = new Map<string, number>();
    const sourceLocationCounts = new Map<string, number>();
    for (const candidate of candidates) {
      const morphNode = candidate.dataset.morphNode;
      const fieldKey = previewFieldBinding(candidate)?.fieldKey;
      const sourceLocation = candidate.dataset.morphLoc;
      if (sourceLocation) {
        sourceLocationCounts.set(
          sourceLocation,
          (sourceLocationCounts.get(sourceLocation) ?? 0) + 1,
        );
      }
      if (morphNode) {
        morphNodeCounts.set(
          morphNode,
          (morphNodeCounts.get(morphNode) ?? 0) + 1,
        );
      }
      if (fieldKey) {
        fieldKeyCounts.set(fieldKey, (fieldKeyCounts.get(fieldKey) ?? 0) + 1);
      }
    }

    const { unlisted, listed } = section
      ? { unlisted: new Set<Element>(), listed: new Set<Element>() }
      : unlistedCopies(candidates, sourceLocationCounts, page!);
    const chosen = section
      ? new Map<string, HTMLElement>()
      : chosenHolders(
          candidates,
          sourceLocationCounts,
          unlisted,
          page!.selected,
        );
    const elementNodeIds = new Map<HTMLElement, string>();
    /** What is listed elsewhere, by the one that is listed for it. */
    const listedAs = new Map<Element, HTMLElement>();
    for (const candidate of candidates) {
      if (!page?.layers && nodes.length >= 500) return false;
      if (unlisted.has(candidate)) continue;
      let left = listedAs.size > 0 ? candidate.parentElement : null;
      while (left && !listedAs.has(left)) left = left.parentElement;
      if (
        left &&
        listedAs
          .get(left)!
          .querySelector(
            `[data-morph-loc="${CSS.escape(candidate.dataset.morphLoc ?? "")}"]`,
          )
      ) {
        // Inside that one it is listed too.
        unlisted.add(candidate);
        continue;
      }
      const choice = chosen.get(candidate.dataset.morphLoc ?? "");
      if (
        choice &&
        choice !== candidate &&
        sourceAround(choice) !== sourceAround(candidate)
      ) {
        unlisted.add(candidate);
        // Before the row there is; after it, what it holds is inside that one.
        if (
          candidate.compareDocumentPosition(choice) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ) {
          listedAs.set(candidate, choice);
          continue;
        }
      }
      // Outside every section an element is only where its source puts it, as
      // a click on it reports (`pageElement`): no field and no marker.
      const nodeId = section ? candidate.dataset.morphNode : undefined;
      const binding = section ? previewFieldBinding(candidate) : null;
      const fieldPath = binding?.fieldPath ?? undefined;
      const fieldKey = binding?.fieldKey ?? undefined;
      const elementKey = section ? candidate.dataset.morphElement : undefined;
      const itemId = section
        ? candidate.closest<HTMLElement>("[data-storefront-item-id]")?.dataset
            .storefrontItemId
        : undefined;
      const htmlId = candidate.id.trim();
      if (
        (nodeId?.length ?? 0) > 200 ||
        (fieldPath?.length ?? 0) > 500 ||
        (fieldKey?.length ?? 0) > 200 ||
        (elementKey?.length ?? 0) > 200 ||
        htmlId.length > 200
      ) {
        page?.onUnrepresentable?.();
        continue;
      }
      const sourceLocation = candidate.dataset.morphLoc;
      const hasUniqueNodeId =
        Boolean(nodeId) && morphNodeCounts.get(nodeId ?? "") === 1;
      const hasUniqueFieldKey =
        Boolean(fieldKey) && fieldKeyCounts.get(fieldKey ?? "") === 1;
      const hasUniqueSourceLocation =
        Boolean(sourceLocation) &&
        sourceLocationCounts.get(sourceLocation ?? "") === 1;
      if (
        !fieldPath &&
        !hasUniqueNodeId &&
        !hasUniqueFieldKey &&
        !hasUniqueSourceLocation &&
        section
      ) {
        continue;
      }

      // One line of the page's code that draws many elements is one row: a
      // change to it changes them all.
      const total = section
        ? 1
        : (sourceLocationCounts.get(sourceLocation ?? "") ?? 1);
      // Inside the one item listed, only those in that item are counted.
      let item = total > 1 ? candidate.parentElement : null;
      while (item && !listed.has(item)) item = item.parentElement;
      const copies = item
        ? item.querySelectorAll(
            `[data-morph-loc="${CSS.escape(sourceLocation ?? "")}"]`,
          ).length
        : total;
      const hasUniqueHtmlId =
        total === 1 && Boolean(htmlId) && htmlIdCounts.get(htmlId) === 1;
      // An id the author wrote, ahead of everything the platform derived: it
      // is the one identity that survives an edit above the element, which a
      // source position does not. A row inside a repeated field keeps its
      // row-scoped identity regardless, because an id repeated once per row is
      // not unique and never reaches here.
      const identity = hasUniqueHtmlId
        ? `id:${htmlId}`
        : itemId
          ? `item:${itemId}:${nodeId ? `node:${nodeId}` : `field:${fieldKey ?? fieldPath}`}`
          : fieldPath
            ? `path:${fieldPath}${nodeId ? `:node:${nodeId}` : ""}`
            : nodeId
              ? `node:${nodeId}`
              : fieldKey
                ? `field:${fieldKey}`
                : `loc:${sourceLocation}`;
      let id = `${sectionId}:${identity}`;
      if (id.length > 500) {
        if(!page?.layers)continue;
        // The long address stays in the frame. Only compact the UI grouping
        // key, never the target or the selection/restore evidence.
        if(!shortIds.has(id))shortIds.set(id,"long."+shortIds.size);
        id=shortIds.get(id)!;
      }
      if (nodeIds.has(id)) {
        // What only a later copy holds is still inside that one row.
        if (!section) elementNodeIds.set(candidate, id);
        continue;
      }

      let parentElement = candidate.parentElement;
      let parentId: string | null = null;
      while (parentElement && parentElement !== section) {
        const matchedParentId = elementNodeIds.get(parentElement);
        if (matchedParentId) {
          parentId = matchedParentId;
          break;
        }
        parentElement = parentElement.parentElement;
      }

      // Counted where the repeating starts, not again on all it holds.
      const copiesAround = item
        ? 1
        : (sourceLocationCounts.get(
            candidate.parentElement?.closest<HTMLElement>("[data-morph-loc]")
              ?.dataset.morphLoc ?? "",
          ) ?? 1);

      const target: PreviewSelectionRestoreTarget = {
        sectionId,
        sourceLocation: sourceLocation || undefined,
        // Only when it is the document's own. A duplicate would restore onto
        // whichever twin the browser returned first.
        htmlId: hasUniqueHtmlId ? htmlId : undefined,
        nodeId: nodeId || undefined,
        fieldPath: fieldPath || undefined,
        ...(itemId ? { itemId } : {}),
        elementKey: elementKey || undefined,
        fieldKey: fieldKey || undefined,
        isSection: false,
      };
      const kind = selectionKindFromElement({
        component: candidate.dataset.storefrontComponent,
        morphElement: elementKey,
        tagName: candidate.tagName,
        role: candidate.getAttribute("role"),
        inputType: candidate.getAttribute("type"),
      });
      nodes.push({
        id,
        parentId,
        sectionId,
        label: section
          ? previewEditableNodeLabel(candidate)
          : pageElementLabel(candidate, copies > copiesAround ? copies : 1),
        kind,
        tagName: candidate.tagName.toLowerCase().slice(0, 32),
        htmlId: htmlId || undefined,
        // Reported, not used as the label: only an element with one can carry a
        // style bound to a single instance, and that is worth being able to see.
        stableId: nodeId || elementKey || undefined,
        target,
      });
      page?.onLayer?.(id,candidate);
      nodeIds.add(id);
      elementNodeIds.set(candidate, id);
    }
    return true;
  }
}

export function collectEditableDescendantFields(
  element: HTMLElement,
): EditableDescendantField[] {
  const result: EditableDescendantField[] = [];
  const identities = new Set<string>();
  const candidates = element.querySelectorAll<HTMLElement>(
    "[data-storefront-field]",
  );

  for (const candidate of candidates) {
    const binding = previewFieldBinding(candidate);
    if (!binding?.fieldKey || hasBoundDescendantField(candidate)) continue;
    const fieldKey = binding.fieldKey;
    const fieldPath = binding.fieldPath ?? fieldKey;
    const sectionId = previewSectionIdOf(
      closestPreviewSectionRoot(candidate) ?? candidate,
    );
    const identity = `${sectionId ?? ""}\u0000${fieldKey}\u0000${fieldPath}`;
    if (identities.has(identity)) continue;
    identities.add(identity);
    const itemId = previewRowItemId(candidate);
    result.push({
      fieldKey,
      fieldPath,
      sectionId: sectionId ?? null,
      ...(itemId ? { itemId } : {}),
    });
  }

  return result;
}

/**
 * Field annotations are the most precise identity available for a content
 * control. Keep this small helper public so selection behavior can be tested
 * without mounting the whole preview route.
 */
export function closestPreviewFieldElement(
  element: HTMLElement,
): HTMLElement | null {
  const field = element.closest<HTMLElement>("[data-storefront-field]");
  // A field the editor cannot prove is not passed over for an outer one
  // either: the click is on that element, which is then selected as an
  // element, with no content of its own to edit.
  return field && previewFieldBinding(field)?.fieldKey ? field : null;
}

export type SelectableInfo = {
  element: HTMLElement;
  section: HTMLElement | null;
  /** `file:line:column`, when the element carries a compiled position. */
  sourceLocation?: string | null;
  sectionId: string | null;
  type: string;
  label: string;
  elementKey: string | null;
  fieldKey: string | null;
  field: string | null;
  fieldPath: string | null;
  descendantFields: EditableDescendantField[];
  tagName: string;
  role: string | null;
  inputType: string | null;
  /** The repeated-field row the element is in, by its persistent `id`. */
  itemId: string | null;
  /** Why the element offers no content to edit, when that can be said. */
  contentUnavailable: ContentUnavailableReason | null;
  /** Provenance for the selected element, when the compiler supplied it. */
  bindingState?: ContentBindingState | null;
};

type ResolvedElement = Omit<
  SelectableInfo,
  "itemId" | "contentUnavailable" | "bindingState"
>;

export const getComponentDisplayName = (type: string): string => {
  switch (type.toLowerCase()) {
    case "hero":
      return "Hero Section";
    case "editorial-intro":
      return "Editorial Intro";
    case "category-showcase":
      return "Category Showcase";
    case "image-with-text":
      return "Image With Text";
    case "principles":
      return "Principles Section";
    case "newsletter":
      return "Newsletter Section";
    case "heading":
      return "Heading";
    case "eyebrow":
      return "Eyebrow";
    case "description":
    case "body":
      return "Body Text";
    case "button":
      return "Button";
    case "image":
      return "Image";
    case "input":
      return "Input Field";
    case "collection-item":
      return "Collection Item";
    case "principle-item":
      return "Principle Card";
    case "title":
      return "Title";
    case "caption":
      return "Caption";
    case "label":
    case "badge":
      return "Label";
    default:
      return type.charAt(0).toUpperCase() + type.slice(1);
  }
};

export const selectionKindOf = (item: SelectableInfo) =>
  selectionKindFromElement({
    component: item.type,
    morphElement: item.elementKey,
    tagName: item.tagName,
    role: item.role,
    inputType: item.inputType,
    isSection: item.element === item.section,
  });

export const selectionMetadata = (item: SelectableInfo) => {
  const sourceElement = item.element.closest<HTMLElement>(
    "[data-morph-source-file]",
  );
  const kind = selectionKindOf(item);
  return {
    kind,
    // An element's own position names its file. What a package's component
    // drew has no other mark, and the nearest one above is of another file.
    sourceFilePath:
      /^(src\/.+):\d+:\d+$/.exec(item.element.dataset.morphLoc ?? "")?.[1] ??
      sourceElement?.dataset.morphSourceFile ??
      item.section?.dataset.morphSourceFile ??
      (item.sectionId?.startsWith(PREVIEW_SOURCE_SECTION_PREFIX)
        ? item.sectionId.slice(PREVIEW_SOURCE_SECTION_PREFIX.length)
        : null),
    tagName: item.tagName,
    role: item.role,
    inputType: item.inputType,
    fieldPath: item.fieldPath,
  };
};

/**
 * A Document section is represented by a transparent wrapper. It deliberately
 * has no source-location marker of its own, so resolving it must stop here
 * rather than walking to the route's marked `<main>` ancestor. The latter is
 * the page root and made every tree section click appear to select the page.
 */
function sectionRootSelectable(section: HTMLElement): ResolvedElement {
  const sectionId = previewSectionIdOf(section) ?? null;
  const sectionType =
    section.dataset.storefrontSectionType ??
    section.dataset.morphSection ??
    (section.dataset.morphRoutePath ? "page" : undefined) ??
    "section";
  return {
    element: section,
    section,
    sourceLocation: section.dataset.morphLoc ?? null,
    sectionId,
    type: sectionType,
    label: getComponentDisplayName(sectionType),
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: collectEditableDescendantFields(section),
    tagName: section.tagName.toLowerCase(),
    role: section.getAttribute("role"),
    inputType: null,
  };
}

export const resolveSelectable = (
  target: EventTarget | null,
): SelectableInfo | null => {
  const item = resolveSelectableElement(target);
  if (!item) return null;
  const bindingState = previewContentBindingState(item.element);
  return {
    ...item,
    itemId: previewRowItemId(item.element),
    contentUnavailable: previewContentUnavailableReason(item.element),
    ...(bindingState ? { bindingState } : {}),
  };
};

/**
 * What the editor should receive for this selection.
 *
 * A bridge whose editor has not announced `code-default-selection` reports a
 * proven component default as the section it sits in: the same report a click
 * on that section produces (field, path and descendant fields all from the
 * section), not a field report with a few keys emptied.
 */
export function selectionForEditor(
  item: SelectableInfo,
  editorSupportsCodeDefault: boolean,
): SelectableInfo {
  if (editorSupportsCodeDefault || item.bindingState !== "code-default") {
    return item;
  }
  if (item.section) {
    const section = resolveSelectable(item.section);
    if (section) {
      // The section's descendants include the element just clicked; an editor
      // without the capability must not receive it as an editable field. Drop
      // a field only when every element carrying it is a code default.
      const states = new Map<string, Set<string>>();
      for (const element of [
        item.section,
        ...item.section.querySelectorAll<HTMLElement>(
          "[data-storefront-field]",
        ),
      ]) {
        const key = previewFieldBinding(element)?.fieldKey;
        if (!key) continue;
        const set = states.get(key) ?? new Set<string>();
        set.add(previewContentBindingState(element) ?? "");
        states.set(key, set);
      }
      const codeDefaultOnly = new Set(
        [...states]
          .filter(([, set]) => [...set].every((state) => state === "code-default"))
          .map(([key]) => key),
      );
      return {
        ...section,
        descendantFields: section.descendantFields.filter(
          (field) => !codeDefaultOnly.has(field.fieldKey),
        ),
      };
    }
  }
  return {
    ...item,
    element: item.section ?? item.element,
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: [],
    bindingState: undefined,
  };
}

/**
 * Whether markup from this file is a Theme component's own. Route and layout
 * files are the page's structure, and `src/morph/` is the platform's copy of
 * its own modules: neither is a component instance a field belongs to.
 */
function isThemeComponentSourcePath(path: string | undefined): boolean {
  return (
    typeof path === "string" &&
    path.startsWith("src/") &&
    !path.startsWith("src/morph/") &&
    !path.startsWith("src/routes/") &&
    !path.startsWith("src/layouts/")
  );
}

function isPageSourceLocation(location: string | null | undefined): boolean {
  return /^src\/(?!morph\/).+\.[jt]sx:\d+:\d+$/.test(location ?? "");
}

/** Whether `pageElement` takes this element, and an author sees it. */
function isPageSourceElement(element: HTMLElement): boolean {
  return (
    !/^(?:html|head|body|script|style|link|meta|title|template)$/i.test(
      element.tagName,
    ) &&
    isPageSourceLocation(element.dataset.morphLoc) &&
    // A drawing is one element (`clickedElement`), not each of its shapes.
    !element.parentElement?.closest("svg") &&
    !element.closest("head")
  );
}

/**
 * An element outside every section as the page's own: where it stands in the
 * Theme's source, and no field. The document's own elements are not one, nor
 * is markup of no Theme file.
 */
function pageElement(item: SelectableInfo): SelectableInfo | null {
  if (/^(?:html|head|body)$/i.test(item.element.tagName)) return null;
  if (!isPageSourceLocation(item.sourceLocation)) return null;
  return {
    ...item,
    elementKey: null,
    fieldKey: null,
    field: null,
    fieldPath: null,
    descendantFields: [],
    bindingState: undefined,
  };
}

/**
 * A field a Theme component renders outside every section, or an element of
 * the Theme's own source there, named for the page the editor asked for.
 *
 * A page whose root route owns the document (a full Start preview, the
 * current Starter) has no root element of its own for an unsectioned click
 * to fall back to, so such a click selected nothing and the editor could not
 * say why the field cannot be edited. This answers it with the page as the
 * section — the route path, which is never a slot id — so the editor can show
 * the field's state. It is a status, not a place to store anything: the
 * editor writes no Document under a route path.
 *
 * Narrow on purpose. Only once the editor's route was applied in this
 * document (`routePath`, never read from the page), only for an element of
 * this document outside the editor's overlays and outside every section — a
 * hidden one included. A field is named only where the element carries a
 * marker of its own inside a Theme component's markup; any other element is
 * what its source says it is, for its styles and its place in Code.
 */
export function resolvePageStandIn(
  clicked: EventTarget | null,
  page: Readonly<{
    routePath: string | null;
    owns?: (node: Node | null) => boolean;
  }>,
): SelectableInfo | null {
  const routePath = page.routePath;
  if (typeof routePath !== "string" || !routePath.startsWith("/")) return null;
  const target = clickedElement(clicked);
  if (
    !target ||
    !target.isConnected ||
    target.ownerDocument !== document
  ) {
    return null;
  }
  if (
    page.owns?.(target) ||
    target.closest("[data-storefront-editor-drag-handle]")
  ) {
    return null;
  }
  const item = resolveSelectable(target);
  if (!item || item.sectionId !== null || item.section !== null) return null;
  const component = item.element.closest<HTMLElement>(
    "[data-morph-source-file]",
  );
  const isField =
    item.descendantFields.length === 0 &&
    previewFieldBinding(item.element) &&
    item.fieldKey &&
    item.fieldPath &&
    isThemeComponentSourcePath(component?.dataset.morphSourceFile);
  // A row is an entry of a list a section stores; no section is around it.
  const isRow = /\.\d+(?:\.|$)/.test(item.fieldPath ?? "");
  const named = isField
    ? ((isRow && pageElement(item)) || item)
    : pageElement(item);
  return named && { ...named, sectionId: routePath };
}

function previewContentBindingState(
  element: HTMLElement,
): ContentBindingState | null {
  const stateElement = element.closest<HTMLElement>(
    "[data-morph-binding-state]",
  );
  if (!stateElement) return null;
  if (
    closestPreviewSectionRoot(stateElement) !==
    closestPreviewSectionRoot(element)
  ) {
    return null;
  }
  const state = stateElement.dataset.morphBindingState;
  return isContentBindingState(state) ? state : null;
}

/**
 * The element a click is on. Inside a drawing it is the drawing: its shapes
 * are not elements an author styles one by one.
 */
function clickedElement(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) return target;
  let element = target instanceof Element ? target : null;
  while (element?.parentElement && !(element.parentElement instanceof HTMLElement)) {
    element = element.parentElement;
  }
  // An `<svg>` answers everything asked of an element here as HTML does.
  return element?.localName === "svg"
    ? (element as unknown as HTMLElement)
    : null;
}

const resolveSelectableElement = (
  clicked: EventTarget | null,
): ResolvedElement | null => {
  const target = clickedElement(clicked);
  if (!target) return null;
  // A section the author hid offers nothing, not even itself: its elements
  // are the component's defaults. Shown again, it is selectable again.
  if (isInHiddenPreviewSection(target)) return null;

  // 0. A content field is more precise than an ancestor AST marker. Some
  // rendered fields (notably action labels) intentionally have no source
  // location of their own, so resolving the ancestor first would make the
  // inspector show the container instead of the actual field.
  const fieldEl = closestPreviewFieldElement(target);
  if (fieldEl) {
    const sectionEl = closestPreviewSectionRoot(fieldEl);
    const descendantFields = collectEditableDescendantFields(fieldEl);
    const binding = previewFieldBinding(fieldEl);
    const fieldKey =
      descendantFields.length > 0 ? null : (binding?.fieldKey ?? null);
    const fieldPath = binding?.fieldPath ?? fieldKey;
    const elementKey = fieldEl.dataset.morphElement ?? null;
    const selectableType =
      fieldEl.dataset.storefrontComponent ??
      elementKey ??
      fieldEl.tagName.toLowerCase();

    return {
      element: fieldEl,
      section: sectionEl,
      sourceLocation: fieldEl.dataset.morphLoc ?? null,
      sectionId: sectionEl ? (previewSectionIdOf(sectionEl) ?? null) : null,
      type: selectableType,
      label: getComponentDisplayName(selectableType),
      elementKey,
      fieldKey,
      field: fieldKey,
      fieldPath,
      descendantFields,
      tagName: fieldEl.tagName.toLowerCase(),
      role: fieldEl.getAttribute("role"),
      inputType: fieldEl instanceof HTMLInputElement ? fieldEl.type : null,
    };
  }

  // A sidebar section click passes the transparent Document wrapper itself.
  // It has no AST marker, while the route's marked ancestor does; stop at the
  // explicit section root before the generic marker lookup can steal it.
  if (
    (target.dataset.storefrontSectionId ||
      target.dataset.morphSection ||
      target.dataset.morphRoutePath) &&
    isPreviewSectionRoot(target)
  ) {
    return sectionRootSelectable(target);
  }

  // 1. Prefer the nearest AST-backed Morph identity annotation.
  const morphEl = target.closest<HTMLElement>(
    // Compile-time source positions make an element identifiable even when
    // the author wrote no markers, so they select like any other element.
    "[data-morph-node], [data-morph-element], [data-morph-loc]",
  );
  if (morphEl) {
    const sectionEl = closestPreviewSectionRoot(morphEl);
    const nodeId = morphEl.dataset.morphNode ?? null;
    const elementKey = morphEl.dataset.morphElement ?? null;
    const descendantFields = collectEditableDescendantFields(morphEl);
    const binding = previewFieldBinding(morphEl);
    // A field marker the editor refused stays refused: the element-name
    // fallback below is for elements that carry none.
    const refused = isRefusedContent(morphEl);
    const fieldKey =
      descendantFields.length > 0 || refused
        ? null
        : (binding?.fieldKey ??
          (elementKey
            ? elementKey === "action"
              ? "actionLabel"
              : elementKey === "image"
                ? "imageSrc"
                : elementKey
            : null));
    const fieldPath = refused ? null : (binding?.fieldPath ?? fieldKey);
    const selectableType =
      elementKey ?? nodeId ?? morphEl.tagName.toLowerCase();

    return {
      element: morphEl,
      section: sectionEl,
      sourceLocation: morphEl.dataset.morphLoc ?? null,
      sectionId: sectionEl
        ? (previewSectionIdOf(sectionEl) ?? null)
        : sourceSelectionSectionId(morphEl.dataset.morphLoc),
      type: selectableType,
      label: getComponentDisplayName(selectableType),
      elementKey,
      fieldKey,
      field: fieldKey,
      fieldPath,
      descendantFields,
      tagName: morphEl.tagName.toLowerCase(),
      role: morphEl.getAttribute("role"),
      inputType: morphEl instanceof HTMLInputElement ? morphEl.type : null,
    };
  }

  // 2. Prioritize explicit component annotation
  const componentEl = target.closest<HTMLElement>(
    "[data-storefront-component]",
  );
  if (componentEl) {
    const sectionEl = closestPreviewSectionRoot(componentEl);
    const compType =
      componentEl.dataset.storefrontComponent ??
      componentEl.tagName.toLowerCase();
    const binding = previewFieldBinding(componentEl);
    const refused = isRefusedContent(componentEl);
    const fieldKey = binding?.fieldKey ?? null;
    const fieldPath = refused ? null : (binding?.fieldPath ?? fieldKey);
    const elementKey =
      componentEl.dataset.morphElement ??
      (compType === "heading" ||
      compType === "eyebrow" ||
      compType === "description" ||
      compType === "action" ||
      compType === "image"
        ? compType
        : null);
    const descendantFields = collectEditableDescendantFields(componentEl);

    return {
      element: componentEl,
      section: sectionEl,
      sectionId: sectionEl ? (previewSectionIdOf(sectionEl) ?? null) : null,
      type: compType,
      label: getComponentDisplayName(compType),
      elementKey,
      fieldKey,
      field: fieldKey ?? (refused ? null : elementKey),
      fieldPath,
      descendantFields,
      tagName: componentEl.tagName.toLowerCase(),
      role: componentEl.getAttribute("role"),
      inputType:
        componentEl instanceof HTMLInputElement ? componentEl.type : null,
    };
  }

  // 3. Standard interactive & typography sub-elements
  const elementEl = target.closest<HTMLElement>(
    "h1, h2, h3, h4, h5, h6, p, blockquote, code, pre, img, picture, svg, video, audio, canvas, iframe, embed, map, a, button, nav, details, summary, form, fieldset, input, textarea, select, option, ul, ol, li, table, thead, tbody, tfoot, tr, td, th, hr, article",
  );
  if (elementEl) {
    const sectionEl = closestPreviewSectionRoot(elementEl);
    const tag = elementEl.tagName.toLowerCase();
    const compType = tag.startsWith("h")
      ? "heading"
      : tag === "blockquote"
        ? "blockquote"
        : tag === "code" || tag === "pre"
          ? "code"
          : tag === "img"
            ? "image"
            : tag === "picture"
              ? "picture"
              : tag === "svg"
                ? "svg"
                : tag === "video"
                  ? "video"
                  : tag === "audio"
                    ? "audio"
                    : tag === "canvas"
                      ? "canvas"
                      : tag === "iframe"
                        ? "iframe"
                        : tag === "embed"
                          ? "embed"
                          : tag === "nav"
                            ? "navigation"
                            : tag === "form"
                              ? "form"
                              : tag === "fieldset"
                                ? "fieldset"
                                : tag === "textarea"
                                  ? "textarea"
                                  : tag === "select"
                                    ? "select"
                                    : tag === "option"
                                      ? "option"
                                      : tag === "input"
                                        ? elementEl instanceof
                                            HTMLInputElement &&
                                          elementEl.type === "checkbox"
                                          ? "checkbox"
                                          : elementEl instanceof
                                                HTMLInputElement &&
                                              elementEl.type === "radio"
                                            ? "radio"
                                            : "input"
                                        : tag === "ul" || tag === "ol"
                                          ? "list"
                                          : tag === "li"
                                            ? "list-item"
                                            : tag === "table"
                                              ? "table"
                                              : tag === "tr"
                                                ? "table-row"
                                                : tag === "td" || tag === "th"
                                                  ? "table-cell"
                                                  : tag === "hr"
                                                    ? "divider"
                                                    : tag === "a" ||
                                                        tag === "button"
                                                      ? "action"
                                                      : tag === "p"
                                                        ? "description"
                                                        : tag === "article"
                                                          ? "card"
                                                          : tag;

    const binding = previewFieldBinding(elementEl);
    const refused = isRefusedContent(elementEl);
    const fieldKey = refused
      ? null
      : (binding?.fieldKey ??
        (compType === "action"
          ? "actionLabel"
          : compType === "image"
            ? "imageSrc"
            : compType));
    const fieldPath = refused ? null : (binding?.fieldPath ?? fieldKey);
    const descendantFields = collectEditableDescendantFields(elementEl);

    return {
      element: elementEl,
      section: sectionEl,
      sectionId: sectionEl ? (previewSectionIdOf(sectionEl) ?? null) : null,
      type: compType,
      label: getComponentDisplayName(compType),
      elementKey: compType,
      fieldKey,
      field: fieldKey,
      fieldPath,
      descendantFields,
      tagName: tag,
      role: elementEl.getAttribute("role"),
      inputType: elementEl instanceof HTMLInputElement ? elementEl.type : null,
    };
  }

  // 4. Fallback to outer Section
  const section = target.closest<HTMLElement>("[data-storefront-section-id]");
  if (section) return sectionRootSelectable(section);

  return null;
};

const DISABLED_CONTROL_SELECTOR =
  "button:disabled, input:disabled, select:disabled, textarea:disabled";

/** Further than this between down and up is a drag, not a click. */
const PRESS_MOVE_LIMIT = 5;

/**
 * Tells of a press on a disabled control, or on anything inside one.
 *
 * Browsers send no click for those, only the pointer going down and up, so an
 * editor that waits for the click can highlight such an element but never
 * select it. The control itself stays disabled: the site hears nothing of it.
 */
export function onDisabledControlPress(
  target: Window | Document,
  press: (event: PointerEvent) => void,
): () => void {
  let down: { control: Element; x: number; y: number } | null = null;
  const controlAt = (event: PointerEvent) =>
    event.target instanceof Element && event.button === 0
      ? event.target.closest(DISABLED_CONTROL_SELECTOR)
      : null;
  const handleDown = (event: Event) => {
    const { clientX: x, clientY: y } = event as PointerEvent;
    const control = controlAt(event as PointerEvent);
    down = control ? { control, x, y } : null;
  };
  const handleUp = (event: Event) => {
    const pointer = event as PointerEvent;
    const from = down;
    down = null;
    if (!from || controlAt(pointer) !== from.control) return;
    const moved = Math.hypot(pointer.clientX - from.x, pointer.clientY - from.y);
    if (moved <= PRESS_MOVE_LIMIT) press(pointer);
  };
  const handleCancel = () => {
    down = null;
  };
  target.addEventListener("pointerdown", handleDown, true);
  target.addEventListener("pointerup", handleUp, true);
  target.addEventListener("pointercancel", handleCancel, true);
  return () => {
    target.removeEventListener("pointerdown", handleDown, true);
    target.removeEventListener("pointerup", handleUp, true);
    target.removeEventListener("pointercancel", handleCancel, true);
  };
}
