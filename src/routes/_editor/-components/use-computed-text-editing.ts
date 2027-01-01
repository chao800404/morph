import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import {
  holdsTextLiteral,
  writeTextLiteral,
  type ComputedText,
} from "@/lib/storefront/ast/text-origin";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";

/** Writes a text in place; null, and said why, when it cannot be. */
export function commitComputedText(
  { origin }: ComputedText,
  value: string,
  input: Readonly<{
    readSource: (path: string) => string | undefined;
    commit: (edit: {
      path: string;
      before: string;
      after: string;
      label: string;
      shown: boolean;
      text?: string;
      replaced?: string;
      start?: number;
    }) => unknown;
  }>,
): Readonly<{ before: string; after: string }> | null {
  if (!origin) return null;
  const before = input.readSource(origin.path);
  // The place is where the source had it when it was last drawn.
  if (before === undefined || !holdsTextLiteral(before, origin)) {
    toast.warning("This text has changed. Select it again.");
    return null;
  }
  const after = writeTextLiteral(before, origin, value);
  if (after === before) return null;
  input.commit({
    path: origin.path,
    before,
    after,
    label: `Text · ${origin.path.slice(origin.path.lastIndexOf("/") + 1)}`,
    shown: false,
    text: value,
    replaced: origin.value,
    start: origin.start,
  });
  return { before, after };
}

/**
 * Editing a text where it was written, when the selected element's source
 * only names it: a constant, a list's row, a data file, or a component's use.
 */
export function useComputedTextEditing(input: {
  selection: EditorSelectionDescriptor | null;
  readSource: (path: string) => string | undefined;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
  onOpenInCode: (path: string, line: number, column: number) => void;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  // Until the canvas shows an edit, the text it reported is the one before;
  // and the one after, until it shows the edit undone.
  const [edited, setEdited] = useState<Readonly<{
    location: string | null;
    before: string;
    after: string;
    path: string;
    sources: readonly [before: string, after: string];
  }> | null>(null);
  const location = input.selection?.sourceLocation ?? null;
  const reported = input.selection?.ownText ?? null;
  const source =
    edited && edited.location === location
      ? input.readSource(edited.path)
      : undefined;
  const shown =
    edited && source === edited.sources[1] && reported === edited.before
      ? edited.after
      : edited && source === edited.sources[0] && reported === edited.after
        ? edited.before
        : reported;
  const shownRef = useRef({ shown, reported, location });
  shownRef.current = { shown, reported, location };

  const onEditComputed = useCallback((text: ComputedText, value: string) => {
    const { origin } = text;
    if (!origin) return;
    const held = shownRef.current;
    const written = commitComputedText(text, value, inputRef.current);
    if (!written) return;
    if (held.reported !== null && held.shown !== null) {
      setEdited({
        location: held.location,
        before: held.reported,
        after: held.shown.replace(origin.value, () => value),
        path: origin.path,
        sources: [written.before, written.after],
      });
    }
  }, []);

  const onOpenComputed = useCallback((text: ComputedText) => {
    const { origin } = text;
    if (origin) inputRef.current.onOpenInCode(origin.path, origin.line, 1);
    else if (inputRef.current.selection?.sourceLocation) {
      const path = inputRef.current.selection.sourceLocation.replace(
        /:\d+:\d+$/,
        "",
      );
      inputRef.current.onOpenInCode(path, text.line, text.column);
    }
  }, []);

  return { shown, onEditComputed, onOpenComputed };
}
