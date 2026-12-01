import { describe, expect, it } from "vitest";
import {
  createActivityRateLimiter,
  createFocusedFieldTracker,
  frameReorderProposalText,
  isFrameReorderProposalStale,
  type FrameReorderProposal,
} from "./frame-write-intent";

const proposal: FrameReorderProposal = {
  kind: "sibling",
  draggedNodeId: "17:7",
  targetNodeId: "18:7",
  filePath: "src/routes/guard.tsx",
  baseSource: "source v1",
  pageKey: "template-1|/guard",
  draggedLabel: "p",
  targetLabel: "small",
};
const now = {
  pageKey: "template-1|/guard",
  mode: "design" as const,
  source: "source v1",
};

describe("a reorder proposed by the preview", () => {
  it("stays current while the page, the mode and the file are as proposed", () => {
    expect(isFrameReorderProposalStale(proposal, now)).toBe(false);
  });

  it("is stale after navigation, a switch to Code, or any change to the file", () => {
    expect(
      isFrameReorderProposalStale(proposal, { ...now, pageKey: "other|/" }),
    ).toBe(true);
    expect(
      isFrameReorderProposalStale(proposal, { ...now, mode: "code" }),
    ).toBe(true);
    expect(
      isFrameReorderProposalStale(proposal, { ...now, source: "source v2" }),
    ).toBe(true);
    expect(
      isFrameReorderProposalStale(proposal, { ...now, source: undefined }),
    ).toBe(true);
  });

  it("names both elements it would swap", () => {
    expect(frameReorderProposalText(proposal)).toBe("Swap “p” and “small”");
  });
});

describe("the preview's activity reports", () => {
  it("count at most once per interval", () => {
    const allow = createActivityRateLimiter(60_000);
    expect(allow(1_000)).toBe(true);
    expect(allow(1_500)).toBe(false);
    expect(allow(60_999)).toBe(false);
    expect(allow(61_000)).toBe(true);
  });
});

describe("the focused editor field's unsaved text", () => {
  const field = { id: "field" };
  const other = { id: "other" };

  it("is text typed into a field that commits on blur", () => {
    const tracker = createFocusedFieldTracker<object>();
    tracker.focused(field, "Stored");
    expect(tracker.isDirty(field, "Stored")).toBe(false);
    expect(tracker.isDirty(field, "Typed")).toBe(true);
  });

  it("is not text put back as it was", () => {
    const tracker = createFocusedFieldTracker<object>();
    tracker.focused(field, "Stored");
    expect(tracker.isDirty(field, "Stored x")).toBe(true);
    expect(tracker.isDirty(field, "Stored")).toBe(false);
  });

  it("is not text already staged from the field, saved or not, while it keeps focus", () => {
    const tracker = createFocusedFieldTracker<object>();
    tracker.focused(field, "Stored");
    tracker.staged(field, "Typed");
    expect(tracker.isDirty(field, "Typed")).toBe(false);
    // Typed on after that stage, in a field that stages on blur only.
    expect(tracker.isDirty(field, "Typed more")).toBe(true);
  });

  it("forgets a field once it blurs, and ignores a stage from another field", () => {
    const tracker = createFocusedFieldTracker<object>();
    tracker.focused(field, "Stored");
    tracker.staged(other, "Elsewhere");
    expect(tracker.isDirty(field, "Typed")).toBe(true);
    tracker.left(field);
    expect(tracker.isDirty(field, "Typed")).toBe(false);
  });
});
