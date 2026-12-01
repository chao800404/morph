import { describe, expect, it } from "vitest";
import {
  createActivityRateLimiter,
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
