import { describe, expect, it } from "vitest";
import {
  pageAddShieldLiftTiming,
  pageAddSyncAnswerCounts,
  parseStoredPageAddPreview,
  storedPageAddPreview,
  type PageAddPreview,
} from "./page-add-preview";

const OP = "00000000-0000-4000-8000-0000000000a1";
const OTHER_OP = "00000000-0000-4000-8000-0000000000b2";

const preview = (over: Partial<PageAddPreview> = {}): PageAddPreview => ({
  id: 2,
  opId: OP,
  routePath: "/journal",
  sourceGeneration: 7,
  status: "preparing",
  requestFloor: 0,
  startedAt: 1_000,
  routeAnswered: null,
  structureReported: null,
  ...over,
});

describe("whether a preview sync answer counts for the added page owed now", () => {
  const asked = { opId: OP, attempt: 2 };
  const answer = { opId: OP, attempt: 2, sourceGeneration: 7 };

  it("counts the answer to the request this attempt sent, at its generation", () => {
    expect(pageAddSyncAnswerCounts(preview(), asked, answer)).toBe(true);
  });

  it("counts an answer at a later generation than the page was added at", () => {
    expect(
      pageAddSyncAnswerCounts(preview(), asked, { ...answer, sourceGeneration: 8 }),
    ).toBe(true);
  });

  it("does not count once nothing is owed", () => {
    expect(pageAddSyncAnswerCounts(null, asked, answer)).toBe(false);
  });

  it("does not count an answer asked for by an earlier add", () => {
    expect(
      pageAddSyncAnswerCounts(
        preview({ opId: OTHER_OP }),
        asked,
        answer,
      ),
    ).toBe(false);
  });

  it("does not count an answer asked for by an earlier attempt of the same add", () => {
    expect(pageAddSyncAnswerCounts(preview({ id: 3 }), asked, answer)).toBe(false);
  });

  it("does not count an answer whose body names another add", () => {
    expect(
      pageAddSyncAnswerCounts(preview(), asked, { ...answer, opId: OTHER_OP }),
    ).toBe(false);
  });

  it("does not count an answer whose body names another attempt", () => {
    expect(
      pageAddSyncAnswerCounts(preview(), asked, { ...answer, attempt: 1 }),
    ).toBe(false);
  });

  it("does not count an answer for an older generation than the page was added at", () => {
    expect(
      pageAddSyncAnswerCounts(preview(), asked, { ...answer, sourceGeneration: 6 }),
    ).toBe(false);
  });

  it("does not count an answer that states no generation, or for a page added at none", () => {
    expect(
      pageAddSyncAnswerCounts(preview(), asked, {
        ...answer,
        sourceGeneration: undefined,
      }),
    ).toBe(false);
    expect(
      pageAddSyncAnswerCounts(preview({ sourceGeneration: null }), asked, answer),
    ).toBe(false);
  });
});

describe("an added page's owed preview, kept across a reload", () => {
  it("round-trips the add it belongs to, its page and its generation", () => {
    const stored = storedPageAddPreview(preview(), 5_000);
    expect(stored).not.toBeNull();
    expect(parseStoredPageAddPreview(stored, 5_500, 60_000)).toEqual({
      opId: OP,
      routePath: "/journal",
      sourceGeneration: 7,
    });
  });

  it("keeps nothing for a page added at no known generation", () => {
    expect(storedPageAddPreview(preview({ sourceGeneration: null }), 5_000)).toBeNull();
  });

  it("restores nothing from a record older than an attempt may run", () => {
    const stored = storedPageAddPreview(preview(), 5_000);
    expect(parseStoredPageAddPreview(stored, 65_001, 60_000)).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["not JSON", "{"],
    ["another shape", JSON.stringify({ routePath: "/journal" })],
    [
      "a path that is not a route",
      JSON.stringify({
        opId: OP,
        routePath: "journal",
        sourceGeneration: 7,
        at: 5_000,
      }),
    ],
    [
      "a generation that is not one",
      JSON.stringify({
        opId: OP,
        routePath: "/journal",
        sourceGeneration: "7",
        at: 5_000,
      }),
    ],
  ])("restores nothing from %s", (_label, raw) => {
    expect(parseStoredPageAddPreview(raw, 5_500, 60_000)).toBeNull();
  });
});

const liftPreview: PageAddPreview = {
  id: 7,
  opId: OP,
  routePath: "/about",
  sourceGeneration: 12,
  status: "preparing",
  requestFloor: 3,
  startedAt: 1_000,
  routeAnswered: { key: "k", round: 2, requestId: 5 },
  structureReported: { key: "k", round: 2, requestId: 5 },
};

describe("the shield-lift trace point", () => {
  it("names the attempt, its generation and the request that proved it, with the absolute time", () => {
    expect(pageAddShieldLiftTiming(liftPreview, 4_250)).toEqual({
      op: "add",
      phase: "shield-lifted",
      opId: OP,
      attempt: 7,
      routePath: "/about",
      sourceGeneration: 12,
      requestId: 5,
      at: 4_250,
      startedToLiftedMs: 3_250,
    });
  });

  it("carries only what the attempt holds, never a secret", () => {
    expect(Object.keys(pageAddShieldLiftTiming(liftPreview, 2_000)).sort()).toEqual([
      "at",
      "attempt",
      "op",
      "opId",
      "phase",
      "requestId",
      "routePath",
      "sourceGeneration",
      "startedToLiftedMs",
    ]);
  });
});
