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
  show: (text: string, value: string | null, places?: TextPlaces) => void;
  /**
   * Runs a write; when nothing was written the page goes back to `text`, and
   * `onRefused` has the field do the same.
   */
  write: (
    text: string,
    run: () => void,
    onRefused: () => void,
    places?: TextPlaces,
  ) => void;
  /**
   * Whether what the page says of a text is what is being typed, and not yet
   * what its source says.
   */
  isTyping: () => boolean;
}>;

/** Which of the selection's contents show one text of the source. */
export type TextPlaces = readonly string[];

/** The same for a text by the literal it is written as. */
export const SourceTextPlacesContext = createContext<
  (origin: Readonly<{ path: string; start: number }>) => TextPlaces | undefined
>(() => undefined);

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
    places?: TextPlaces;
  }) => void;
}): SourceTextDrafts {
  const inputRef = useRef(input);
  inputRef.current = input;
  return useMemo(() => {
    let isOpen = false;
    /** Set while it is not known whether the typed text was written. */
    let hasWritten: (() => boolean) | null = null;
    /** Which text was typed last: an earlier one's end is not that one's. */
    let latest = 0;
    const post: SourceTextDrafts["show"] = (text, value, places) =>
      inputRef.current.post({
        type: "morph:storefront-preview-draft-source-text",
        text,
        value,
        ...(places?.length ? { places } : {}),
      });
    const show: SourceTextDrafts["show"] = (text, value, places) => {
      latest += 1;
      isOpen = value !== null;
      hasWritten = null;
      post(text, value, places);
    };
    return {
      show,
      isTyping: () => {
        if (hasWritten?.()) isOpen = false;
        return isOpen;
      },
      write: (text, run, onRefused, places) => {
        const before = inputRef.current.readFiles();
        const isWritten = () => {
          const now = inputRef.current.readFiles();
          return (
            now.length !== before.length ||
            now.some((content, index) => content !== before[index])
          );
        };
        const written = latest;
        const close = () => {
          if (latest !== written) return;
          isOpen = false;
          hasWritten = null;
        };
        hasWritten = isWritten;
        run();
        // Kept as known: an Undo makes the files what they were before.
        if (isWritten()) return close();
        setTimeout(() => {
          if (isWritten()) return close();
          if (latest === written) show(text, null, places);
          // Another text is being typed by now, and only this one goes back.
          else post(text, null, places);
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
  places,
}: {
  value: string;
  onCommit: (value: string) => void;
  /** False for a value the page does not say as text. */
  shown?: boolean;
  places?: TextPlaces;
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
      page?.show(value, next, places);
      openRef.current = page && (() => page.show(value, null, places));
    },
    /** Back to what the source says. */
    cancel: () => {
      setDraft(value);
      openRef.current = null;
      page?.show(value, null, places);
    },
    commit: () => {
      const wasOpen = openRef.current !== null;
      openRef.current = null;
      if (draft === value) {
        if (wasOpen) page?.show(value, null, places);
        return;
      }
      setCommitted(draft);
      if (page) {
        page.write(
          value,
          () => onCommit(draft),
          () => setDraft((now) => (now === draft ? value : now)),
          places,
        );
      } else onCommit(draft);
    },
  };
}

type SelectedTexts = Readonly<{
  sourceLocation?: string | null;
  renderPath?: readonly string[];
  ownText?: unknown;
  contents?: unknown;
}>;

/**
 * A selection the page reported while a text of it is being typed. Something
 * else on the page changed, a clock for one: the typed words are in no file
 * yet, or stand in another place of it, so the texts stay as they were read.
 */
export function keepTextsWhileTyping<T extends SelectedTexts>(
  current: T | null,
  next: T,
  isTyping: boolean,
): T {
  if (
    !isTyping ||
    !current?.sourceLocation ||
    current.sourceLocation !== next.sourceLocation ||
    current.renderPath?.join("|") !== next.renderPath?.join("|")
  ) {
    return next;
  }
  return { ...next, ownText: current.ownText, contents: current.contents };
}
