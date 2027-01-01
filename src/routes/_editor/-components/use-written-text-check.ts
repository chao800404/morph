import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";

import type { AstroSourceCommit } from "./use-astro-element-editing";

/** How long the page has to draw a source it has taken. */
export const WRITTEN_TEXT_CHECK_MS = 4_000;

/**
 * Asks the page, once it runs on a source a text was written to, whether its
 * code draws that text.
 *
 * Where a text came from is read from the source, and the code of a site can
 * change its data in ways no reading of it can list. What the page then draws
 * says whether the place was the right one. Nothing is undone by itself: a
 * page may also hold data it read before.
 */
export function useWrittenTextCheck(input: {
  readSource: (path: string) => string | undefined;
  /** Asks the frame; it answers with its next selection report. */
  ask: (text: string) => void;
  commit: (edit: AstroSourceCommit) => unknown;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  const writtenRef = useRef<AstroSourceCommit | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  /** Every edit of a source; only one of a text is asked about. */
  const note = useCallback((edit: AstroSourceCommit) => {
    clearTimeout(timerRef.current);
    writtenRef.current = edit.text?.trim() ? edit : null;
  }, []);

  /** The frame runs on the newest source. */
  const confirmed = useCallback(() => {
    clearTimeout(timerRef.current);
    const written = writtenRef.current;
    if (!written) return;
    timerRef.current = setTimeout(() => {
      if (writtenRef.current === written) inputRef.current.ask(written.text!);
    }, WRITTEN_TEXT_CHECK_MS);
  }, []);

  /** What the frame says its code does not draw. */
  const answered = useCallback((unsaid: string) => {
    const written = writtenRef.current;
    if (!written || written.text !== unsaid) return;
    writtenRef.current = null;
    const { path, before, after, label } = written;
    if (inputRef.current.readSource(path) !== after) return;
    toast.warning("The page still shows the old text", {
      description:
        "The site's code may set it after it is read. Undo the change, or edit it in Code.",
      duration: 15_000,
      action: {
        label: "Undo",
        onClick: () => {
          if (inputRef.current.readSource(path) !== after) {
            toast.info("This file has changed since. Undo it in Code.");
            return;
          }
          inputRef.current.commit({
            path,
            before: after,
            after: before,
            label: `Undo ${label}`,
            shown: false,
          });
        },
      },
    });
  }, []);

  return { note, confirmed, answered };
}
