/**
 * Rules for an Inspector input staged as it is typed (PR-1a), kept apart
 * from the shell so they can be read and tested on their own.
 */

/** The field a typed draft was last previewed in, as the preview call named it. */
export type TypedFieldDraftTarget = Readonly<{
  sectionId: string;
  fieldKey: string;
  /** The field's full path, or null for a top-level field named by its key. */
  fieldPath: string | null;
}>;

/**
 * Whether a staged input is the one the typed draft belongs to: the same
 * section and the same full prop path. A leaf name alone is not enough
 * (`items.1.title` is not `items.0.title`), and an input that names no path
 * matches nothing.
 */
export function typedDraftMatchesInput(
  draft: TypedFieldDraftTarget | null,
  sectionId: string,
  inputFieldPath: string | undefined,
): boolean {
  if (!draft || !inputFieldPath) return false;
  if (draft.sectionId !== sectionId) return false;
  return inputFieldPath === (draft.fieldPath ?? draft.fieldKey);
}

/** A path into a list row (`items.0.title`): one of its segments is an index. */
function pathHasListIndex(path: string): boolean {
  return path.split(".").some((segment) => /^\d+$/.test(segment));
}

/**
 * Whether a typed field brought back to the accepted value may leave the
 * pending entry instead of being sent (A -> B -> A within one debounce).
 *
 * Only a top-level prop: a list row's value is compared with the accepted
 * one at the same index, which after a reorder may be another row, so a
 * row path keeps the ordinary queue and its row-identity check. And only
 * while no earlier write of the same section can still land a different
 * value: none of its writes, under any key (a route placeholder's or the
 * document's), is sending or unanswered. Another section's writes do not
 * matter.
 */
export function revertedFieldMayLeaveQueue(args: {
  path: string;
  sectionId: string;
  /** Keys (`templateId:sectionId`) of content writes sending now. */
  sendingKeys: Iterable<string>;
  /** Keys of content writes sent and not answered. */
  unconfirmedKeys: Iterable<string>;
}): boolean {
  if (pathHasListIndex(args.path)) return false;
  const ofSection = (key: string) => key.endsWith(`:${args.sectionId}`);
  for (const key of args.sendingKeys) if (ofSection(key)) return false;
  for (const key of args.unconfirmedKeys) if (ofSection(key)) return false;
  return true;
}
