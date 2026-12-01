/**
 * What a preview frame may ask of the editor on its own (W1,
 * handoff/2026-12-01/w1-spec-frame-writes.md).
 *
 * Content edits started in the preview (inline text, array-item reorder,
 * selection) keep their existing boundary. What no frame message does by
 * itself any more: rewrite Theme source (a reorder that writes source is a
 * proposal the author applies in editor chrome), replay Undo/Redo, force
 * staged drafts out by navigating, or keep the staff session alive.
 */

/**
 * A reorder dropped in the preview that would rewrite Theme source. Nothing
 * is written for it until the author presses Apply, and Apply commits exactly
 * this move.
 */
export type FrameReorderProposal = Readonly<
  (
    | {
        kind: "sibling";
        draggedNodeId: string;
        targetNodeId: string;
      }
    | {
        kind: "section";
        draggedSectionId: string;
        targetSectionId: string;
      }
  ) & {
    /** The Theme file the move rewrites. */
    filePath: string;
    /** That file as it was when the move was proposed. */
    baseSource: string;
    /** The page the move was proposed on (template and route). */
    pageKey: string;
    draggedLabel: string;
    targetLabel: string;
  }
>;

/**
 * Whether a proposal no longer describes what Apply would do: the author
 * navigated, left Design, or the file it rewrites changed. Such a proposal
 * is cancelled, never applied to the new state.
 */
export function isFrameReorderProposalStale(
  proposal: FrameReorderProposal,
  now: Readonly<{
    pageKey: string;
    mode: "design" | "code";
    source: string | undefined;
  }>,
): boolean {
  return (
    now.mode !== "design" ||
    now.pageKey !== proposal.pageKey ||
    now.source !== proposal.baseSource
  );
}

export function frameReorderProposalText(
  proposal: FrameReorderProposal,
): string {
  return `Swap “${proposal.draggedLabel}” and “${proposal.targetLabel}”`;
}

export const FRAME_REORDER_EDIT_OPEN_NOTICE =
  "Finish editing the text first, then drag again.";

export const FRAME_REORDER_ONE_AT_A_TIME_NOTICE =
  "One move at a time: the preview was put back. Drag again, then Apply or Cancel.";

/**
 * Whether the focused editor text field holds text that is not in the save
 * paths yet (W1 change 3).
 *
 * Its stored value is what it held when it took focus; a field that stages
 * as the author types moves that value on at each stage (`staged`). Text that
 * differs is unsaved: typed into a field that commits only on blur. Text put
 * back as it was is not, and neither is a staged edit already saved while
 * the field kept focus (the write paths say whether that is still pending).
 */
export function createFocusedFieldTracker<F>() {
  let held: { field: F; value: string } | null = null;
  return {
    focused(field: F, value: string) {
      held = { field, value };
    },
    staged(field: F, value: string) {
      if (held?.field === field) held = { field, value };
    },
    left(field: F) {
      if (held?.field === field) held = null;
    },
    isDirty(field: F, value: string) {
      return held !== null && held.field === field && held.value !== value;
    },
  };
}

export const FRAME_HISTORY_SHORTCUT_NOTICE = {
  undo: "Undo with the editor's Undo button or Ctrl+Z outside the preview.",
  redo: "Redo with the editor's Redo button or Ctrl+Shift+Z outside the preview.",
} as const;

export const frameFollowPromptText = (routePath: string) =>
  `The preview moved to ${routePath}.`;

/**
 * How often a preview's own pointer and wheel reports may count as activity
 * for the idle sign-out.
 *
 * The editor document sees no pointer movement while the pointer is inside
 * the preview frame, only the pointer entering the frame element. Someone who
 * works only inside the preview would otherwise be signed out mid-session, so
 * the frame's reports still count, at most once per interval (W1 change 4,
 * accepted risk: a frame can keep an unattended session alive by sending one
 * report per minute).
 */
export const FRAME_ACTIVITY_INTERVAL_MS = 60_000;

/** True at most once per `intervalMs`; the first call is always true. */
export function createActivityRateLimiter(intervalMs: number) {
  let last = Number.NEGATIVE_INFINITY;
  return (now: number) => {
    if (now - last < intervalMs) return false;
    last = now;
    return true;
  };
}
