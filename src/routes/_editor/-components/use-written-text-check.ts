import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";

import type { WrittenText } from "@/lib/storefront/editor/component-uses";
import type { AstroSourceCommit } from "./use-astro-element-editing";

/** How long the page has to draw a source it has taken. */
export const WRITTEN_TEXT_CHECK_MS = 4_000;
/** More texts than this, written within that time, were not typed. */
const MAX_WRITTEN = 20;
const MAX_LENGTH = 10_000;

type Written = WrittenText &
  Readonly<{
    path: string;
    page: string | null;
    /** The file before the first letter of it, and as it was last written. */
    before: string;
    after: string;
    /** Where the text stands in it. */
    start: number | undefined;
    label: string;
    /** The page runs on it, and is asked soon. */
    isTaken: boolean;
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
  /** The route the frame shows. */
  page: string | null;
  readSource: (path: string) => string | undefined;
  /** Asks the frame; it answers with its next selection report. */
  ask: (written: WrittenText) => void;
  commit: (edit: AstroSourceCommit) => unknown;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  const writtenRef = useRef<readonly Written[]>([]);
  const lastIdRef = useRef(0);
  // Each file as the edits seen here left it. One that says something else
  // was undone, or changed elsewhere, and its texts are not the page's to show.
  const sourcesRef = useRef(new Map<string, string>());
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = timersRef.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  /** The texts other places were said to change with. */
  const toldRef = useRef(new Set<string>());

  const isCurrent = ({ path }: Written) =>
    inputRef.current.readSource(path) === sourcesRef.current.get(path);

  /** The button that takes a write back. */
  const undoing = ({ path, before, after, label }: Written) => {
    const canUndo = () => inputRef.current.readSource(path) === after;
    // A later edit of the file would be undone with it.
    if (!canUndo()) return {};
    return {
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
    };
  };

  /** Every edit of a source; those of a text are asked about. */
  const note = useCallback((edit: AstroSourceCommit) => {
    const { path, before, after, label, text, replaced, start } = edit;
    const held = sourcesRef.current.get(path);
    if (held !== undefined && held !== before) {
      writtenRef.current = writtenRef.current.filter(
        (entry) => entry.path !== path,
      );
    }
    sourcesRef.current.set(path, after);
    if (text === undefined || replaced === undefined) return;
    if (Math.max(text.length, replaced.length) > MAX_LENGTH) return;
    // The same text, typed further.
    const typed = writtenRef.current.find(
      (entry) =>
        entry.path === path &&
        entry.start === start &&
        entry.after === before &&
        entry.text === replaced,
    );
    lastIdRef.current += 1;
    writtenRef.current = [
      ...writtenRef.current.filter((entry) => entry !== typed),
      {
        id: lastIdRef.current,
        path,
        page: inputRef.current.page,
        before: typed?.before ?? before,
        after,
        start,
        label,
        text,
        replaced: typed?.replaced ?? replaced,
        isTaken: false,
      },
    ].slice(-MAX_WRITTEN);
  }, []);

  /** The frame runs on the newest source. */
  const confirmed = useCallback(() => {
    const taken = new Set(
      writtenRef.current.flatMap(({ id, isTaken }) => (isTaken ? [] : [id])),
    );
    if (taken.size === 0) return;
    writtenRef.current = writtenRef.current.map((entry) => ({
      ...entry,
      isTaken: true,
    }));
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      writtenRef.current = writtenRef.current.filter(
        (entry) =>
          !taken.has(entry.id) ||
          (entry.page === inputRef.current.page && isCurrent(entry)),
      );
      for (const { id, text, replaced } of writtenRef.current) {
        if (taken.has(id)) inputRef.current.ask({ id, text, replaced });
      }
    }, WRITTEN_TEXT_CHECK_MS);
    timersRef.current.add(timer);
  }, []);

  /** Which write the frame says its code does not draw. */
  const answered = useCallback((id: number) => {
    const written = writtenRef.current.find((entry) => entry.id === id);
    writtenRef.current = writtenRef.current.filter(
      (entry) => entry !== written,
    );
    if (!written || !isCurrent(written)) return;
    toast.warning("The page still shows the old text", {
      description:
        "The site's code may set it after it is read. Undo the change, or edit it in Code.",
      duration: 15_000,
      ...undoing(written),
    });
  }, []);

  /** Which write changed other places of the page with it, said once. */
  const shared = useCallback((id: number, places: number) => {
    const written = writtenRef.current.find((entry) => entry.id === id);
    if (!written || !isCurrent(written)) return;
    const place = `${written.path}@${written.start}`;
    if (toldRef.current.has(place)) return;
    toldRef.current.add(place);
    toast.info(
      places === 1
        ? "1 other place on this page changed too"
        : `${places} other places on this page changed too`,
      {
        description: "They use the same text from the site's code.",
        duration: 10_000,
        ...undoing(written),
      },
    );
  }, []);

  return { note, confirmed, answered, shared };
}
