import { describe, expect, it } from "vitest";
import {
  PAGE_ADD_LAUNCH_CLOCK_SLACK_MS,
  pageAddLaunchCredits,
  pageAddPreviewShown,
  pageAddShieldLiftTiming,
  pageAddStartPredatesPage,
  pageAddStartSyncDecision,
  pageAddSyncAnswerCounts,
  parseStoredPageAddPreview,
  storedPageAddPreview,
  withPageAddPreviewArmed,
  withPageAddRouteAnswer,
  withPageAddStructureReport,
  type PageAddPreview,
  type PageAddStartSync,
} from "./page-add-preview";

const OP = "00000000-0000-4000-8000-0000000000a1";
const OTHER_OP = "00000000-0000-4000-8000-0000000000b2";

const preview = (over: Partial<PageAddPreview> = {}): PageAddPreview => ({
  id: 2,
  opId: OP,
  routePath: "/journal",
  sourceGeneration: 7,
  status: "preparing",
  armed: null,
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
  armed: { key: "k", round: 2 },
  requestFloor: 3,
  startedAt: 1_000,
  routeAnswered: { key: "k", round: 2, requestId: 5 },
  structureReported: { key: "k", round: 2, requestId: 5 },
};

describe("the shield-lift trace point", () => {
  it("names the attempt, its generation and the request that proved it, with the absolute time, and not the page", () => {
    expect(pageAddShieldLiftTiming(liftPreview, 4_250)).not.toHaveProperty(
      "routePath",
    );
    expect(pageAddShieldLiftTiming(liftPreview, 4_250)).toEqual({
      op: "add",
      phase: "shield-lifted",
      opId: OP,
      attempt: 7,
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
      "sourceGeneration",
      "startedToLiftedMs",
    ]);
  });
});

describe("an added page's proofs count only once the frame is known to have its tree", () => {
  const frame = { key: "frame-1", round: 1 };
  const request = (id: number, at = frame) => ({
    key: at.key,
    round: at.round,
    id,
    routePath: "/journal",
  });
  /** Both proofs for request `id`, as the frame `at` gives them. */
  const proven = (owed: PageAddPreview, id: number, at = frame) => {
    const sent = request(id, at);
    return withPageAddRouteAnswer(
      withPageAddStructureReport(owed, sent, at, "/journal"),
      sent,
      at,
      { routeRequestId: id, routePath: "/journal", superseded: false },
    );
  };
  const treeApplied = (sourceGeneration: number) =>
    ({ kind: "tree-applied", sourceGeneration }) as const;
  const start = (sourceGeneration: number | null, answeredAt: number) =>
    ({ kind: "start", sourceGeneration, answeredAt }) as const;

  it("does not take a route answer or a structure report before it is armed", () => {
    // A kept frame whose old tree still has a route at this URL answers a
    // request sent after the attempt began.
    const owed = preview({ requestFloor: 4 });
    const after = proven(owed, 5);
    expect(after).toBe(owed);
    expect(pageAddPreviewShown(after, frame)).toBe(false);
  });

  it("is armed, for the frame document that gave the signal, by a tree written at the page's generation or a later one", () => {
    for (const sourceGeneration of [7, 8]) {
      const armed = withPageAddPreviewArmed(
        preview(),
        treeApplied(sourceGeneration),
        frame,
        9,
      );
      expect(armed.armed).toEqual({ key: "frame-1", round: 1 });
      expect(armed.requestFloor).toBe(9);
    }
  });

  it("is not armed by a tree written at an older generation, or with no frame on screen", () => {
    const owed = preview();
    expect(withPageAddPreviewArmed(owed, treeApplied(6), frame, 9)).toBe(owed);
    expect(
      withPageAddPreviewArmed(owed, treeApplied(7), { key: null, round: 0 }, 9),
    ).toBe(owed);
  });

  it("is armed by a document of a start that served the page's generation or a later one, and by no older start", () => {
    const owed = preview();
    expect(
      withPageAddPreviewArmed(owed, start(7, 500), frame, 3).armed,
    ).not.toBeNull();
    expect(withPageAddPreviewArmed(owed, start(6, 5_000), frame, 3)).toBe(owed);
    // A start that states no generation proves none.
    expect(withPageAddPreviewArmed(owed, start(null, 5_000), frame, 3)).toBe(owed);
  });

  it("arms a page added at no stated generation only by a start answered after the attempt began", () => {
    const owed = preview({ sourceGeneration: null });
    expect(withPageAddPreviewArmed(owed, start(null, 1_000), frame, 3)).toBe(owed);
    expect(
      withPageAddPreviewArmed(owed, start(null, 1_001), frame, 3).armed,
    ).not.toBeNull();
    expect(withPageAddPreviewArmed(owed, treeApplied(9), frame, 3)).toBe(owed);
  });

  it("never counts a request sent before it was armed, and lifts on one sent after", () => {
    // Request 5 went to the frame before its tree was applied.
    const armed = withPageAddPreviewArmed(
      preview({ requestFloor: 4 }),
      treeApplied(7),
      frame,
      5,
    );
    const stale = proven(armed, 5);
    expect(stale).toBe(armed);
    const shown = proven(armed, 6);
    expect(pageAddPreviewShown(shown, frame)).toBe(true);
  });

  it("keeps an earlier floor that is higher, and what it already holds once armed for this document", () => {
    const armed = withPageAddPreviewArmed(
      preview({ requestFloor: 12 }),
      treeApplied(7),
      frame,
      9,
    );
    expect(armed.requestFloor).toBe(12);
    const marked = withPageAddStructureReport(armed, request(13), frame, "/journal");
    expect(marked.structureReported).not.toBeNull();
    expect(withPageAddPreviewArmed(marked, start(8, 9_000), frame, 20)).toBe(marked);
  });

  it("takes nothing from a later document of the same frame until that document gives its own signal", () => {
    const armed = withPageAddPreviewArmed(preview(), treeApplied(7), frame, 5);
    const later = { key: "frame-1", round: 2 };
    // The frame loaded another document: nothing says what tree it has.
    expect(proven(armed, 6, later)).toBe(armed);
    expect(pageAddPreviewShown(proven(armed, 6, later), later)).toBe(false);
    // Evidence that does not qualify leaves it as it was.
    expect(withPageAddPreviewArmed(armed, start(6, 9_000), later, 6)).toBe(armed);

    const rearmed = withPageAddPreviewArmed(armed, start(7, 9_000), later, 6);
    expect(rearmed.armed).toEqual(later);
    expect(rearmed.requestFloor).toBe(6);
    expect(pageAddPreviewShown(proven(rearmed, 7, later), later)).toBe(true);
    // And what the first document still sends counts no more.
    expect(proven(rearmed, 8, frame)).toBe(rearmed);
  });

  it("takes nothing from another frame until that frame gives its own signal", () => {
    const armed = withPageAddPreviewArmed(preview(), treeApplied(7), frame, 5);
    const other = { key: "frame-2", round: 3 };
    // Another frame's document answers for the URL: it was never said to
    // have the page's tree.
    expect(proven(armed, 6, other)).toBe(armed);
    // A signal that does not qualify leaves it armed for the first frame.
    expect(withPageAddPreviewArmed(armed, start(6, 9_000), other, 6)).toBe(armed);

    const rearmed = withPageAddPreviewArmed(armed, start(7, 9_000), other, 6);
    expect(rearmed.armed).toEqual(other);
    expect(rearmed.requestFloor).toBe(6);
    expect(proven(rearmed, 6, other)).toBe(rearmed);
    expect(pageAddPreviewShown(proven(rearmed, 7, other), other)).toBe(true);
  });

  it("does not count a document older than the one it was armed in", () => {
    const later = { key: "frame-1", round: 2 };
    const armed = withPageAddPreviewArmed(preview(), treeApplied(7), later, 5);
    expect(proven(armed, 6, frame)).toBe(armed);
  });
});

describe("whether a frame document is credited with the start the editor launched from", () => {
  const launch = { key: "frame-1", at: 50_000 };

  it("credits a document that began loading at or after the launch", () => {
    expect(
      pageAddLaunchCredits(launch, { key: "frame-1", documentStartedAt: 50_000 }),
    ).toBe(true);
    expect(
      pageAddLaunchCredits(launch, { key: "frame-1", documentStartedAt: 50_340.2 }),
    ).toBe(true);
  });

  it("does not credit a document that was already loading when the editor launched", () => {
    expect(
      pageAddLaunchCredits(launch, { key: "frame-1", documentStartedAt: 49_200 }),
    ).toBe(false);
  });

  it("allows only the clocks' rounding below the launch", () => {
    expect(PAGE_ADD_LAUNCH_CLOCK_SLACK_MS).toBeLessThanOrEqual(2);
    expect(
      pageAddLaunchCredits(launch, {
        key: "frame-1",
        documentStartedAt: 50_000 - PAGE_ADD_LAUNCH_CLOCK_SLACK_MS,
      }),
    ).toBe(true);
    expect(
      pageAddLaunchCredits(launch, {
        key: "frame-1",
        documentStartedAt: 50_000 - PAGE_ADD_LAUNCH_CLOCK_SLACK_MS - 1,
      }),
    ).toBe(false);
  });

  it("credits nothing without a launch, for another frame, or for a ready that names no start", () => {
    expect(
      pageAddLaunchCredits(null, { key: "frame-1", documentStartedAt: 60_000 }),
    ).toBe(false);
    expect(
      pageAddLaunchCredits(launch, { key: "frame-2", documentStartedAt: 60_000 }),
    ).toBe(false);
    expect(
      pageAddLaunchCredits(launch, { key: "frame-1", documentStartedAt: null }),
    ).toBe(false);
    expect(
      pageAddLaunchCredits(
        { key: null, at: 50_000 },
        { key: null, documentStartedAt: 60_000 },
      ),
    ).toBe(false);
  });
});

describe("a page added while a preview start was out", () => {
  const waiting: PageAddStartSync = {
    opId: OP,
    attempt: 2,
    routePath: "/journal",
    sourcePath: "src/routes/journal.tsx",
    sourceGeneration: 7,
    startAnsweredAt: 0,
  };
  const answered = (sourceGeneration: unknown) => ({
    fetching: false,
    answeredAt: 5_000,
    succeeded: true,
    sourceGeneration,
  });

  it("calls a start that states an older generation, or none, one from before the page", () => {
    expect(pageAddStartPredatesPage(6, 7)).toBe(true);
    expect(pageAddStartPredatesPage(undefined, 7)).toBe(true);
    expect(pageAddStartPredatesPage(null, 7)).toBe(true);
    expect(pageAddStartPredatesPage(7, 7)).toBe(false);
    expect(pageAddStartPredatesPage(8, 7)).toBe(false);
  });

  it("syncs the page when the start answers from before it, the attempt still prepared and the author on the page", () => {
    expect(pageAddStartSyncDecision(preview(), waiting, answered(6), true)).toBe(
      "sync",
    );
    expect(
      pageAddStartSyncDecision(preview(), waiting, answered(undefined), true),
    ).toBe("sync");
  });

  it("needs nothing more of a start that read the source with the page in it", () => {
    expect(pageAddStartSyncDecision(preview(), waiting, answered(7), true)).toBe(
      "drop",
    );
    expect(pageAddStartSyncDecision(preview(), waiting, answered(9), true)).toBe(
      "drop",
    );
  });

  it("waits while the start is out, has only the answer held at the add, or failed", () => {
    expect(
      pageAddStartSyncDecision(
        preview(),
        waiting,
        { ...answered(6), fetching: true },
        true,
      ),
    ).toBe("wait");
    expect(
      pageAddStartSyncDecision(
        preview(),
        { ...waiting, startAnsweredAt: 5_000 },
        answered(6),
        true,
      ),
    ).toBe("wait");
    expect(
      pageAddStartSyncDecision(
        preview(),
        waiting,
        { ...answered(undefined), succeeded: false },
        true,
      ),
    ).toBe("wait");
  });

  it("waits for the author to be on the page, and sends nothing to one who is elsewhere", () => {
    expect(pageAddStartSyncDecision(preview(), waiting, answered(6), false)).toBe(
      "wait",
    );
  });

  it("drops what waited once the attempt is not the one owed, or its preview was called failed", () => {
    expect(pageAddStartSyncDecision(null, waiting, answered(6), true)).toBe("drop");
    expect(
      pageAddStartSyncDecision(preview({ id: 3 }), waiting, answered(6), true),
    ).toBe("drop");
    expect(
      pageAddStartSyncDecision(
        preview({ opId: OTHER_OP }),
        waiting,
        answered(6),
        true,
      ),
    ).toBe("drop");
    expect(
      pageAddStartSyncDecision(
        preview({ status: "failed" }),
        waiting,
        answered(6),
        true,
      ),
    ).toBe("drop");
  });
});
