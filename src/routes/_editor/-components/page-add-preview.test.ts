import { describe, expect, it } from "vitest";
import {
  pageAddPreviewShown,
  pageAddShieldLiftTiming,
  pageAddSyncAnswerCounts,
  parseStoredPageAddPreview,
  storedPageAddPreview,
  withPageAddPreviewArmed,
  withPageAddRouteAnswer,
  withPageAddStructureReport,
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
  armed: false,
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
  armed: true,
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

describe("an added page's proofs count only once the frame is known to have its tree", () => {
  const frame = { key: "frame-1", round: 1 };
  const request = (id: number, round = 1) => ({
    key: "frame-1",
    round,
    id,
    routePath: "/journal",
  });
  /** Both proofs for request `id`, as the frame on screen gives them. */
  const proven = (owed: PageAddPreview, id: number, at = frame) => {
    const sent = request(id, at.round);
    return withPageAddRouteAnswer(
      withPageAddStructureReport(owed, sent, at, "/journal"),
      sent,
      at,
      { routeRequestId: id, routePath: "/journal", superseded: false },
    );
  };

  it("does not take a route answer or a structure report before it is armed", () => {
    // A kept frame whose old tree still has a route at this URL answers a
    // request sent after the attempt began.
    const owed = preview({ requestFloor: 4 });
    const after = proven(owed, 5);
    expect(after).toBe(owed);
    expect(pageAddPreviewShown(after, frame)).toBe(false);
  });

  it("is armed by the frame applying the tree written at the page's generation, or a later one", () => {
    for (const sourceGeneration of [7, 8]) {
      const armed = withPageAddPreviewArmed(
        preview(),
        { kind: "tree-applied", sourceGeneration },
        9,
      );
      expect(armed.armed).toBe(true);
      expect(armed.requestFloor).toBe(9);
    }
  });

  it("is not armed by a tree written at an older generation", () => {
    const owed = preview();
    expect(
      withPageAddPreviewArmed(owed, { kind: "tree-applied", sourceGeneration: 6 }, 9),
    ).toBe(owed);
  });

  it("is armed by a document of a start that served the page's generation or a later one, and by no older start", () => {
    const owed = preview();
    expect(
      withPageAddPreviewArmed(
        owed,
        { kind: "start", sourceGeneration: 7, answeredAt: 500 },
        3,
      ).armed,
    ).toBe(true);
    expect(
      withPageAddPreviewArmed(
        owed,
        { kind: "start", sourceGeneration: 6, answeredAt: 5_000 },
        3,
      ),
    ).toBe(owed);
    // A start that states no generation proves none.
    expect(
      withPageAddPreviewArmed(
        owed,
        { kind: "start", sourceGeneration: null, answeredAt: 5_000 },
        3,
      ),
    ).toBe(owed);
  });

  it("arms a page added at no stated generation only by a start answered after the attempt began", () => {
    const owed = preview({ sourceGeneration: null });
    expect(
      withPageAddPreviewArmed(
        owed,
        { kind: "start", sourceGeneration: null, answeredAt: 1_000 },
        3,
      ),
    ).toBe(owed);
    expect(
      withPageAddPreviewArmed(
        owed,
        { kind: "start", sourceGeneration: null, answeredAt: 1_001 },
        3,
      ).armed,
    ).toBe(true);
    expect(
      withPageAddPreviewArmed(owed, { kind: "tree-applied", sourceGeneration: 9 }, 3),
    ).toBe(owed);
  });

  it("never counts a request sent before it was armed, and lifts on one sent after", () => {
    // Request 5 went to the frame before its tree was applied.
    const armed = withPageAddPreviewArmed(
      preview({ requestFloor: 4 }),
      { kind: "tree-applied", sourceGeneration: 7 },
      5,
    );
    const stale = proven(armed, 5);
    expect(stale).toBe(armed);
    const shown = proven(armed, 6);
    expect(pageAddPreviewShown(shown, frame)).toBe(true);
  });

  it("keeps an earlier floor that is higher, and what it already holds once armed", () => {
    const armed = withPageAddPreviewArmed(
      preview({ requestFloor: 12 }),
      { kind: "tree-applied", sourceGeneration: 7 },
      9,
    );
    expect(armed.requestFloor).toBe(12);
    const marked = withPageAddStructureReport(armed, request(13), frame, "/journal");
    expect(marked.structureReported).not.toBeNull();
    expect(
      withPageAddPreviewArmed(
        marked,
        { kind: "start", sourceGeneration: 8, answeredAt: 9_000 },
        20,
      ),
    ).toBe(marked);
  });
});
