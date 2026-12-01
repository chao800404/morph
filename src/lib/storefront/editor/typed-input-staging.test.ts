import { describe, expect, it } from "vitest";
import {
  revertedFieldMayLeaveQueue,
  typedDraftMatchesInput,
} from "./typed-input-staging";

describe("typedDraftMatchesInput", () => {
  const rowDraft = {
    sectionId: "list",
    fieldKey: "title",
    fieldPath: "items.0.title",
  };

  it("matches the same section and the same full path", () => {
    expect(typedDraftMatchesInput(rowDraft, "list", "items.0.title")).toBe(
      true,
    );
    expect(
      typedDraftMatchesInput(
        { sectionId: "hero", fieldKey: "heading", fieldPath: null },
        "hero",
        "heading",
      ),
    ).toBe(true);
  });

  it("does not match another row's field of the same name", () => {
    expect(typedDraftMatchesInput(rowDraft, "list", "items.1.title")).toBe(
      false,
    );
  });

  it("does not match a nested field that only shares a top-level field's name", () => {
    expect(
      typedDraftMatchesInput(
        { sectionId: "list", fieldKey: "title", fieldPath: null },
        "list",
        "items.1.title",
      ),
    ).toBe(false);
  });

  it("does not match another section, or an input that names no path", () => {
    expect(typedDraftMatchesInput(rowDraft, "other", "items.0.title")).toBe(
      false,
    );
    expect(typedDraftMatchesInput(rowDraft, "list", undefined)).toBe(false);
    expect(typedDraftMatchesInput(null, "list", "items.0.title")).toBe(false);
  });
});

describe("revertedFieldMayLeaveQueue", () => {
  const nothingOut = {
    sendingKeys: [] as string[],
    unconfirmedKeys: [] as string[],
  };

  it("lets a top-level field leave when none of the section's writes is out", () => {
    expect(
      revertedFieldMayLeaveQueue({
        path: "heading",
        sectionId: "hero",
        ...nothingOut,
      }),
    ).toBe(true);
  });

  it("is not held back by another section's write that is sending or unanswered", () => {
    expect(
      revertedFieldMayLeaveQueue({
        path: "heading",
        sectionId: "second",
        sendingKeys: ["template-1:hero"],
        unconfirmedKeys: ["template-1:other"],
      }),
    ).toBe(true);
  });

  it("keeps the field queued while a write of the same section is sending or unanswered, under any key", () => {
    for (const out of [
      { sendingKeys: ["template-1:hero"], unconfirmedKeys: [] },
      { sendingKeys: [], unconfirmedKeys: ["template-1:hero"] },
      {
        sendingKeys: ["route-template:/about:hero"],
        unconfirmedKeys: [],
      },
    ]) {
      expect(
        revertedFieldMayLeaveQueue({
          path: "heading",
          sectionId: "hero",
          ...out,
        }),
      ).toBe(false);
    }
  });

  it("never lets a list-row path leave: rows are matched by index, not identity", () => {
    expect(
      revertedFieldMayLeaveQueue({
        path: "items.0.title",
        sectionId: "list",
        ...nothingOut,
      }),
    ).toBe(false);
    expect(
      revertedFieldMayLeaveQueue({
        path: "links.12.label",
        sectionId: "list",
        ...nothingOut,
      }),
    ).toBe(false);
  });
});
