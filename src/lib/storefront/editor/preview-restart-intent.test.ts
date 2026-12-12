import { describe, expect, it } from "vitest";

import { previewRestartIntentDecision } from "./preview-restart-intent";

describe("the restart a saved config is owed (Codex A-1 review P2)", () => {
  it("is confirmed by a start for the committed generation or newer, whenever it answers", () => {
    const intent = { generation: 7, staleThrough: 3 };
    for (const sourceGeneration of [7, 8]) {
      expect(
        previewRestartIntentDecision(intent, {
          answers: 3,
          succeeded: true,
          sourceGeneration,
        }),
      ).toBe("confirmed");
    }
  });

  it("is not confirmed by the start already out when the save landed (the initial start)", () => {
    const intent = { generation: 7, staleThrough: 1 };
    // The in-flight start read generation 6: another is asked for.
    expect(
      previewRestartIntentDecision(intent, {
        answers: 1,
        succeeded: true,
        sourceGeneration: 6,
      }),
    ).toBe("restart");
    // An older generation never confirms, even answered later.
    expect(
      previewRestartIntentDecision(intent, {
        answers: 2,
        succeeded: true,
        sourceGeneration: 6,
      }),
    ).toBe("restart");
  });

  it("without generations, counts only a start asked for after the save", () => {
    const intent = { generation: null, staleThrough: 1 };
    expect(
      previewRestartIntentDecision(intent, {
        answers: 1,
        succeeded: true,
        sourceGeneration: 9,
      }),
    ).toBe("restart");
    // A refusal (the new config refused) is that start's answer: settled.
    expect(
      previewRestartIntentDecision(intent, {
        answers: 2,
        succeeded: false,
        sourceGeneration: undefined,
      }),
    ).toBe("confirmed");
    expect(
      previewRestartIntentDecision(
        { generation: 7, staleThrough: 1 },
        { answers: 1, succeeded: false, sourceGeneration: undefined },
      ),
    ).toBe("restart");
  });
});
