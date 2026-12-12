/**
 * Whether a Live Preview start answer settles the restart a saved config is
 * owed (Codex A-1 review P2). The editor shell records the intent at its
 * shared save boundary and judges every start answer with this.
 *
 * - An answer for the committed generation or a newer one confirms it.
 * - A successful answer naming an older generation does not, whenever it
 *   came: that start read the source before the save.
 * - An answer naming no generation (a refusal, an older server) confirms it
 *   only if its start was asked for after the save landed; the start that
 *   was already out then (`staleThrough`) read the older source.
 *
 * Anything else asks for another start.
 */
export type PreviewRestartIntent = Readonly<{
  /** The generation the save committed, when its answer named one. */
  generation: number | null;
  /** Answers up to this count were asked for before the save landed. */
  staleThrough: number;
}>;

export function previewRestartIntentDecision(
  intent: PreviewRestartIntent,
  answer: Readonly<{
    /** The answer's position (react-query's `dataUpdateCount`). */
    answers: number;
    succeeded: boolean;
    sourceGeneration: unknown;
  }>,
): "confirmed" | "restart" {
  const generation =
    answer.succeeded &&
    typeof answer.sourceGeneration === "number" &&
    Number.isSafeInteger(answer.sourceGeneration)
      ? answer.sourceGeneration
      : null;
  if (intent.generation !== null && generation !== null) {
    return generation >= intent.generation ? "confirmed" : "restart";
  }
  return answer.answers > intent.staleThrough ? "confirmed" : "restart";
}
