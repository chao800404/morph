import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/** Long enough for a file to be read before it is written. */
const WRITE_WAIT_MS = 3_000;

export type SourceTextDrafts = Readonly<{
  /** The page shows `value` where it says `text`; null is its own text. */
  show: (text: string, value: string | null) => void;
  /**
   * Runs a write; when nothing was written the page goes back to `text`, and
   * `onRefused` has the field do the same.
   */
  write: (text: string, run: () => void, onRefused: () => void) => void;
}>;

/** Where a text typed in the Content panel is shown before it is written. */
export const SourceTextDraftsContext = createContext<SourceTextDrafts | null>(
  null,
);

export function useSourceTextDrafts(input: {
  /** The Theme's edited files, as they are at the time. */
  readFiles: () => readonly string[];
  post: (message: {
    type: "morph:storefront-preview-draft-source-text";
    text: string;
    value: string | null;
  }) => void;
}): SourceTextDrafts {
  const inputRef = useRef(input);
  inputRef.current = input;
  return useMemo(() => {
    const show: SourceTextDrafts["show"] = (text, value) =>
      inputRef.current.post({
        type: "morph:storefront-preview-draft-source-text",
        text,
        value,
      });
    return {
      show,
      write: (text, run, onRefused) => {
        const before = inputRef.current.readFiles();
        const isWritten = () => {
          const now = inputRef.current.readFiles();
          return (
            now.length !== before.length ||
            now.some((content, index) => content !== before[index])
          );
        };
        run();
        if (isWritten()) return;
        setTimeout(() => {
          if (isWritten()) return;
          show(text, null);
          onRefused();
        }, WRITE_WAIT_MS);
      },
    };
  }, []);
}

/**
 * A text field of the source: shown on the page as it is typed, and written
 * when the author leaves it, as one change in the file and one Undo.
 */
export function useSourceTextField({
  value,
  onCommit,
  shown = true,
}: {
  value: string;
  onCommit: (value: string) => void;
  /** False for a value the page does not say as text. */
  shown?: boolean;
}) {
  const drafts = useContext(SourceTextDraftsContext);
  const page = shown ? drafts : null;
  const [draft, setDraft] = useState(value);
  const [source, setSource] = useState(value);
  const [committed, setCommitted] = useState<string | null>(null);
  if (source !== value) {
    setSource(value);
    // Undo, or an edit made in Code. What was typed since is kept.
    if (draft === source || draft === committed) setDraft(value);
  }
  // Left without a blur: another selection, or the panel closed.
  const openRef = useRef<(() => void) | null>(null);
  useEffect(() => () => openRef.current?.(), []);

  return {
    draft,
    change: (next: string) => {
      setDraft(next);
      page?.show(value, next);
      openRef.current = page && (() => page.show(value, null));
    },
    /** Back to what the source says. */
    cancel: () => {
      setDraft(value);
      openRef.current = null;
      page?.show(value, null);
    },
    commit: () => {
      openRef.current = null;
      if (draft === value) return;
      setCommitted(draft);
      if (page) {
        page.write(
          value,
          () => onCommit(draft),
          () => setDraft((now) => (now === draft ? value : now)),
        );
      } else onCommit(draft);
    },
  };
}
