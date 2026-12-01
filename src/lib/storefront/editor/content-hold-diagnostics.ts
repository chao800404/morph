/**
 * One console line per boundary where an Inspector content edit is staged,
 * held, refused or sent (`[morph:content-hold]`), so a held edit can be traced
 * on a deployed editor from its console alone.
 *
 * The payload is built here and nowhere else, and it carries only source
 * generations, booleans, small counts and the enums below. It never carries
 * an id, key, path, value, URL, preview key, session, nonce or token: the
 * builder copies a fixed list of fields and coerces each to its own type, so
 * nothing a caller passes beyond that list reaches the console.
 */

export const CONTENT_HOLD_LOG_TAG = "[morph:content-hold]";

/** Where the line was written. */
export const CONTENT_HOLD_EVENTS = [
  /** An Inspector input reached staging (`handleSectionPropsChange`). */
  "stage",
  /** The commit's presentation gate held the section before preparing it. */
  "presentation-refused",
  /** Preparing the write left this field out (`selectCurrentContentFields`). */
  "select-refused",
  /** The write left with this field in it. */
  "send",
  /** The server answered `SELECTION_SOURCE_CONFLICT` for this field (T1). */
  "server-refused",
] as const;
export type ContentHoldEvent = (typeof CONTENT_HOLD_EVENTS)[number];

/** How the event ended, per event. */
export const CONTENT_HOLD_OUTCOMES = [
  // stage
  "debounce-armed",
  "presentation-held",
  "unchanged",
  "no-document",
  "list-reselect-refused",
  // presentation-refused
  "held",
  // select-refused
  "partial",
  "all",
  "other-refusal",
  // send
  "sent",
  // server-refused
  "first-send",
  "resend",
] as const;
export type ContentHoldOutcome = (typeof CONTENT_HOLD_OUTCOMES)[number];

/** What started the commit that prepared or sent the write. */
export const CONTENT_HOLD_COMMIT_TRIGGERS = [
  "none",
  "debounce",
  /** The author left the field (`handleSectionContentBlur`). */
  "blur",
  /** A commit kept from a blur, continued by a presentation acknowledgement. */
  "blur-after-ack",
  /** A presentation-held draft released by an acknowledged round. */
  "presentation-release",
  /** The shared flush ahead of publish or a structural step. */
  "flush",
  /** Leaving the editor sends what waits out its debounce. */
  "leave",
  "retry",
  "keep-mine",
  "resend",
  "history",
  "structural",
  "other",
] as const;
export type ContentHoldCommitTrigger =
  (typeof CONTENT_HOLD_COMMIT_TRIGGERS)[number];

/** The last selection action that captured a source baseline. */
export const CONTENT_HOLD_SELECTION_BRANCHES = [
  "none",
  /** The author clicked the element on the canvas. */
  "canvas",
  /** The canvas reported a selection the editor asked for, and it captured. */
  "canvas-echo",
  /** A section row whose preview has one root: that root's own target. */
  "layers-single-root",
  /** A section row with no single root: `{ sectionId, isSection: true }`. */
  "layers-wrapper-section",
  /** A field row below a section row. */
  "layers-field-row",
] as const;
export type ContentHoldSelectionBranch =
  (typeof CONTENT_HOLD_SELECTION_BRANCHES)[number];

/** Which capture `selectedFieldBaseline` found for the field. */
export const CONTENT_HOLD_CAPTURE_LOOKUPS = [
  "exact",
  "ancestor",
  "section",
  "none",
] as const;
export type ContentHoldCaptureLookup =
  (typeof CONTENT_HOLD_CAPTURE_LOOKUPS)[number];

/** Where a staged field's source generation came from. */
export const CONTENT_HOLD_SOURCE_FROM = [
  "selection",
  "proven",
  "history",
  "none",
] as const;
export type ContentHoldSourceFrom = (typeof CONTENT_HOLD_SOURCE_FROM)[number];

export type ContentHoldDiagnosticInput = {
  event: ContentHoldEvent;
  outcome: ContentHoldOutcome;
  trigger?: ContentHoldCommitTrigger;
  selectionBranch: ContentHoldSelectionBranch;
  captureKeyPresent?: boolean;
  captureLookup?: ContentHoldCaptureLookup;
  sourceFrom?: ContentHoldSourceFrom;
  editSourceGeneration?: number | null;
  selectionBaselineGeneration?: number | null;
  acceptedGeneration?: number | null;
  observedGeneration?: number | null;
  confirmedPreviewGeneration?: number | null;
  previewConfirmedCurrent?: boolean;
  hasLocalSourceChanges?: boolean;
  rejected?: boolean;
  t1?: boolean;
  presentationReady?: boolean;
  debounceArmed?: boolean;
  /** Fields in the section's pending entry when the line was written. */
  heldFieldCount?: number;
  /** Fields the prepared write carries. */
  sentFieldCount?: number;
};

export type ContentHoldDiagnostic = {
  event: ContentHoldEvent;
  outcome: ContentHoldOutcome;
  trigger: ContentHoldCommitTrigger;
  selectionBranch: ContentHoldSelectionBranch;
  captureKeyPresent: boolean;
  captureLookup: ContentHoldCaptureLookup;
  sourceFrom: ContentHoldSourceFrom;
  editSourceGeneration: number | null;
  selectionBaselineGeneration: number | null;
  acceptedGeneration: number | null;
  observedGeneration: number | null;
  confirmedPreviewGeneration: number | null;
  previewConfirmedCurrent: boolean;
  hasLocalSourceChanges: boolean;
  rejected: boolean;
  t1: boolean;
  presentationReady: boolean;
  debounceArmed: boolean;
  heldFieldCount: number | null;
  sentFieldCount: number | null;
};

function oneOf<T extends string>(
  allowed: readonly T[],
  value: unknown,
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

const generationOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

const countOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

/** The `[morph:content-hold]` payload: only the fields and types listed. */
export function contentHoldDiagnostic(
  input: ContentHoldDiagnosticInput,
): ContentHoldDiagnostic {
  return {
    event: oneOf(CONTENT_HOLD_EVENTS, input.event, "stage"),
    outcome: oneOf(CONTENT_HOLD_OUTCOMES, input.outcome, "unchanged"),
    trigger: oneOf(CONTENT_HOLD_COMMIT_TRIGGERS, input.trigger, "none"),
    selectionBranch: oneOf(
      CONTENT_HOLD_SELECTION_BRANCHES,
      input.selectionBranch,
      "none",
    ),
    captureKeyPresent: input.captureKeyPresent === true,
    captureLookup: oneOf(
      CONTENT_HOLD_CAPTURE_LOOKUPS,
      input.captureLookup,
      "none",
    ),
    sourceFrom: oneOf(CONTENT_HOLD_SOURCE_FROM, input.sourceFrom, "none"),
    editSourceGeneration: generationOrNull(input.editSourceGeneration),
    selectionBaselineGeneration: generationOrNull(
      input.selectionBaselineGeneration,
    ),
    acceptedGeneration: generationOrNull(input.acceptedGeneration),
    observedGeneration: generationOrNull(input.observedGeneration),
    confirmedPreviewGeneration: generationOrNull(
      input.confirmedPreviewGeneration,
    ),
    previewConfirmedCurrent: input.previewConfirmedCurrent === true,
    hasLocalSourceChanges: input.hasLocalSourceChanges === true,
    rejected: input.rejected === true,
    t1: input.t1 === true,
    presentationReady: input.presentationReady === true,
    debounceArmed: input.debounceArmed === true,
    heldFieldCount: countOrNull(input.heldFieldCount),
    sentFieldCount: countOrNull(input.sentFieldCount),
  };
}

/** Writes one line. Ungated: a deployed editor writes it too. */
export function logContentHold(input: ContentHoldDiagnosticInput): void {
  console.info(CONTENT_HOLD_LOG_TAG, contentHoldDiagnostic(input));
}
