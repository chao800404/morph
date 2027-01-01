import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";

import type { AstroSourceCommit } from "./use-astro-element-editing";

/** How long the page has to draw a source it has taken. */
export const WRITTEN_TEXT_CHECK_MS = 4_000;
/** More texts than this, written within that time, were not typed. */
const MAX_WRITTEN = 20;
const MAX_LENGTH = 10_000;

type Written = Readonly<{
  path: string;
  /** The file before the first letter of it, and as it was last written. */
  before: string;
  after: string;
  label: string;
  text: string;
  replaced: string;
}>;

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
  ask: (text: string, replaced: string) => void;
  commit: (edit: AstroSourceCommit) => unknown;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  const waitingRef = useRef<Written[]>([]);
  const askedRef = useRef<Written[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  /** Every edit of a source; those of a text are asked about. */
  const note = useCallback((edit: AstroSourceCommit) => {
    clearTimeout(timerRef.current);
    const { path, before, after, label, text, replaced } = edit;
    if (text === undefined || replaced === undefined) return;
    if (Math.max(text.length, replaced.length) > MAX_LENGTH) return;
    const waiting = waitingRef.current;
    const last = waiting.at(-1);
    // The same text, typed further.
    const isSame =
      last?.path === path && last.after === before && last.text === replaced;
    waitingRef.current = [
      ...(isSame ? waiting.slice(0, -1) : waiting),
      {
        path,
        before: isSame ? last.before : before,
        after,
        label,
        text,
        replaced: isSame ? last.replaced : replaced,
      },
    ].slice(-MAX_WRITTEN);
  }, []);

  /** The frame runs on the newest source. */
  const confirmed = useCallback(() => {
    clearTimeout(timerRef.current);
    if (waitingRef.current.length === 0) return;
    timerRef.current = setTimeout(() => {
      // One undone or written over since is not the page's to show.
      askedRef.current = waitingRef.current.filter(
        ({ path, after, before, text }) => {
          const source = inputRef.current.readSource(path);
          return (
            source === after ||
            (source !== undefined &&
              source !== before &&
              text !== "" &&
              source.includes(text))
          );
        },
      );
      waitingRef.current = [];
      for (const { text, replaced } of askedRef.current) {
        inputRef.current.ask(text, replaced);
      }
    }, WRITTEN_TEXT_CHECK_MS);
  }, []);

  /** What the frame says its code does not draw. */
  const answered = useCallback((undrawn: string) => {
    const written = askedRef.current.find(({ text }) => text === undrawn);
    if (!written) return;
    askedRef.current = askedRef.current.filter((entry) => entry !== written);
    const { path, before, after, label } = written;
    const canUndo = () => inputRef.current.readSource(path) === after;
    toast.warning("The page still shows the old text", {
      description:
        "The site's code may set it after it is read. Undo the change, or edit it in Code.",
      duration: 15_000,
      // A later edit of the file would be undone with it.
      ...(canUndo()
        ? {
            action: {
              label: "Undo",
              onClick: () => {
                if (!canUndo()) {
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
          }
        : {}),
    });
  }, []);

  return { note, confirmed, answered };
}
