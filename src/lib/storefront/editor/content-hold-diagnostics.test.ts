import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTENT_HOLD_CAPTURE_LOOKUPS,
  CONTENT_HOLD_COMMIT_TRIGGERS,
  CONTENT_HOLD_EVENTS,
  CONTENT_HOLD_LOG_TAG,
  CONTENT_HOLD_OUTCOMES,
  CONTENT_HOLD_SELECTION_BRANCHES,
  CONTENT_HOLD_SOURCE_FROM,
  contentHoldDiagnostic,
  logContentHold,
  type ContentHoldDiagnosticInput,
} from "./content-hold-diagnostics";

const ALLOWED_KEYS = [
  "event",
  "outcome",
  "trigger",
  "selectionBranch",
  "captureKeyPresent",
  "captureLookup",
  "sourceFrom",
  "editSourceGeneration",
  "selectionBaselineGeneration",
  "acceptedGeneration",
  "observedGeneration",
  "confirmedPreviewGeneration",
  "previewConfirmedCurrent",
  "hasLocalSourceChanges",
  "rejected",
  "t1",
  "presentationReady",
  "debounceArmed",
  "heldFieldCount",
  "sentFieldCount",
].sort();

const ENUM_VALUES = new Set<string>([
  ...CONTENT_HOLD_EVENTS,
  ...CONTENT_HOLD_OUTCOMES,
  ...CONTENT_HOLD_COMMIT_TRIGGERS,
  ...CONTENT_HOLD_SELECTION_BRANCHES,
  ...CONTENT_HOLD_CAPTURE_LOOKUPS,
  ...CONTENT_HOLD_SOURCE_FROM,
]);

/** Every value is a boolean, a safe integer, null, or one of the enums. */
function expectOnlyAllowedValues(payload: Record<string, unknown>) {
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === "string") {
      expect(ENUM_VALUES.has(value), `${key} = ${value}`).toBe(true);
    } else if (typeof value === "number") {
      expect(Number.isSafeInteger(value), key).toBe(true);
    } else {
      expect(
        value === null || typeof value === "boolean",
        `${key} is ${typeof value}`,
      ).toBe(true);
    }
  }
}

const full: ContentHoldDiagnosticInput = {
  event: "stage",
  outcome: "debounce-armed",
  trigger: "debounce",
  selectionBranch: "layers-single-root",
  captureKeyPresent: true,
  captureLookup: "ancestor",
  sourceFrom: "selection",
  editSourceGeneration: 4,
  selectionBaselineGeneration: 4,
  acceptedGeneration: 4,
  observedGeneration: 5,
  confirmedPreviewGeneration: 5,
  previewConfirmedCurrent: true,
  hasLocalSourceChanges: false,
  rejected: false,
  t1: false,
  presentationReady: true,
  debounceArmed: true,
  heldFieldCount: 2,
  sentFieldCount: 1,
};

describe("contentHoldDiagnostic", () => {
  it("has exactly the allowed keys, and only generations, booleans and enums", () => {
    const payload = contentHoldDiagnostic(full);
    expect(Object.keys(payload).sort()).toEqual(ALLOWED_KEYS);
    expectOnlyAllowedValues(payload);
    expect(payload).toMatchObject(full);
  });

  it("fills every allowed key when the input names almost none", () => {
    const payload = contentHoldDiagnostic({
      event: "select-refused",
      outcome: "all",
      selectionBranch: "none",
    });
    expect(Object.keys(payload).sort()).toEqual(ALLOWED_KEYS);
    expectOnlyAllowedValues(payload);
    expect(payload).toMatchObject({
      trigger: "none",
      captureLookup: "none",
      sourceFrom: "none",
      editSourceGeneration: null,
      rejected: false,
      heldFieldCount: null,
    });
  });

  it("drops anything a caller passes beyond the list, and coerces each value to its type", () => {
    const leaky = {
      ...full,
      // Values that must never reach the console.
      sectionId: "starter-hero",
      path: "heading",
      value: "— CMS B",
      previewKey: "https://preview.example/?previewSession=secret",
      token: "secret-token",
      // Wrongly typed values for allowed keys.
      selectionBranch: "https://preview.example/?previewSession=secret",
      trigger: "starter-hero",
      editSourceGeneration: "4",
      acceptedGeneration: 1.5,
      heldFieldCount: -1,
      rejected: "true",
    } as unknown as ContentHoldDiagnosticInput;
    const payload = contentHoldDiagnostic(leaky);
    expect(Object.keys(payload).sort()).toEqual(ALLOWED_KEYS);
    expectOnlyAllowedValues(payload);
    expect(payload).toMatchObject({
      selectionBranch: "none",
      trigger: "none",
      editSourceGeneration: null,
      acceptedGeneration: null,
      heldFieldCount: null,
      rejected: false,
    });
    const text = JSON.stringify(payload);
    for (const secret of [
      "starter-hero",
      "heading",
      "CMS B",
      "preview.example",
      "secret",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("logContentHold", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes one ungated console.info line with the tag and the payload", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logContentHold(full);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      CONTENT_HOLD_LOG_TAG,
      contentHoldDiagnostic(full),
    );
  });
});
