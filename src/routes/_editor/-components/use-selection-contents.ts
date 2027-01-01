import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  editAstroElement,
  findAstroElement,
  type AstroElement,
  type AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import { readComponentElements } from "@/lib/storefront/ast/component-element-source";
import {
  astroComputedTexts,
  componentComputedTexts,
  type ComponentUses,
  type ComputedText,
  type ModuleCache,
  textPlaceId,
} from "@/lib/storefront/ast/text-origin";
import {
  contentId,
  type ElementContent,
} from "@/lib/storefront/editor/component-uses";
import { iconUseAt, replaceIcon } from "@/lib/storefront/ast/icon-source";
import type { EditorContentEntry } from "./editor-astro-element-fields";
import type { SourceIcon } from "./editor-source-icon-field";
import { commitComputedText } from "./use-computed-text-editing";

type SourceFile = Readonly<{ path: string; content: string }>;

type Commit = (edit: {
  path: string;
  before: string;
  after: string;
  label: string;
  shown: boolean;
}) => unknown;

/** What the server read of a page's `.astro` files. */
export type AstroContents = Readonly<{
  /** Where the frame's place is in the current source; null while unknown. */
  keyOf: (content: ElementContent) => string | null;
  elementsOf: (path: string) => readonly AstroElement[] | null;
  uses: ComponentUses | undefined;
  onEdit: (
    path: string,
    key: string,
    shown: AstroElement,
    edit: AstroElementEdit,
  ) => void;
}>;

const MAX_EDITS = 50;

const placeOf = (at: string) => {
  const match = /^(.+):(\d+:\d+)$/.exec(at);
  return match ? { path: match[1]!, key: match[2]! } : null;
};

/** Whether what an edit would replace is what its field showed. */
export function isSameElement(
  shown: AstroElement,
  now: AstroElement | null | undefined,
  edit: AstroElementEdit,
): boolean {
  if (!now || now.tag !== shown.tag) return false;
  if (edit.type === "text") {
    return now.texts[edit.index]?.value === shown.texts[edit.index]?.value;
  }
  if (edit.type === "content") return now.rich?.value === shown.rich?.value;
  if (edit.type !== "attribute") return true;
  const [one, other] = [shown.attributes[edit.name], now.attributes[edit.name]];
  return (
    one.state === other.state &&
    (one.state !== "literal" ||
      other.state !== "literal" ||
      one.value === other.value)
  );
}

/**
 * Every text, link and picture inside the selection, or around it in its
 * component, as fields. The preview says which there are and what each shows;
 * the source, read here, says what can be changed and where it is written.
 */
export function useSelectionContents(input: {
  contents: readonly ElementContent[] | undefined;
  /** The language the page says it is in. */
  language?: string;
  files: readonly SourceFile[];
  readSource: (path: string) => string | undefined;
  commit: Commit;
  onOpenInCode: (path: string, line: number, column: number) => void;
  astro?: AstroContents;
  /** What is read of `files`, where the caller reads them too. */
  modules?: ModuleCache;
}): readonly EditorContentEntry[] {
  const inputRef = useRef(input);
  inputRef.current = input;
  const { contents, files, astro, language } = input;
  // Until the canvas shows an edit it says the text from before; `source` is
  // the file as it was then, which an Undo brings back.
  const [edits, setEdits] = useState<
    readonly Readonly<{
      id: string;
      before: string;
      after: string;
      path: string;
      source: string;
    }>[]
  >([]);

  const onEditComputed = useCallback(
    (id: string, shown: string, text: ComputedText, value: string) => {
      const written = commitComputedText(text, value, inputRef.current);
      if (!written) return;
      setEdits((current) =>
        [
          ...current.filter((edit) => edit.id !== id),
          {
            id,
            before: shown,
            after: shown.replace(text.origin!.value, () => value),
            path: text.origin!.path,
            source: written.before,
          },
        ].slice(-MAX_EDITS),
      );
    },
    [],
  );

  const onEditComponent = useCallback(
    (
      path: string,
      key: string,
      shown: AstroElement,
      edit: AstroElementEdit,
    ) => {
      const before = inputRef.current.readSource(path);
      const held = before === undefined ? null : readComponentElements(before);
      const now = held && findAstroElement(held, key);
      const result =
        held && isSameElement(shown, now, edit)
          ? editAstroElement(before!, held, key, edit)
          : null;
      if (!result?.ok) {
        toast.warning("This content has changed. Select it again.");
        return;
      }
      if (result.source === before) return;
      inputRef.current.commit({
        path,
        before: before!,
        after: result.source,
        label: `${edit.type === "attribute" ? edit.name : "Text"} · <${shown.tag}>`,
        shown: false,
      });
    },
    [],
  );

  const iconOf = useCallback(
    (
      path: string,
      key: string,
      element: AstroElement,
      { icon: markup = "", graphic }: ElementContent,
      source: string | undefined,
    ): SourceIcon => {
      const use =
        graphic || path.endsWith(".astro") || source === undefined
          ? null
          : iconUseAt(source, element.start);
      const [line, column] = key.split(":").map(Number);
      return {
        name:
          element.tag === "svg"
            ? path.slice(path.lastIndexOf("/") + 1)
            : (use?.name ?? element.tag),
        markup,
        isGraphic: graphic === true,
        change: use && {
          file: path,
          module: use.module,
          to: (name) => {
            const { readSource, commit } = inputRef.current;
            const before = readSource(path);
            const now =
              before === undefined
                ? null
                : findAstroElement(readComponentElements(before) ?? [], key);
            const after =
              now?.tag === element.tag
                ? replaceIcon(before!, now.start, name)
                : null;
            if (after === null) {
              toast.warning("This content has changed. Select it again.");
              return;
            }
            if (after === before) return;
            commit({
              path,
              before: before!,
              after,
              label: `Icon · ${name}`,
              shown: false,
            });
          },
        },
        onOpenInCode: () =>
          inputRef.current.onOpenInCode(path, line!, column!),
      };
    },
    [],
  );

  const lastRef = useRef<{
    of: string;
    entries: readonly EditorContentEntry[];
  } | null>(null);
  // What is read of the sources holds until one of them changes.
  const ownModules = useMemo<ModuleCache>(() => new Map(), [files]);
  const modules = input.modules ?? ownModules;
  return useMemo(() => {
    if (!contents?.length) return [];
    const sources = new Map(files.map((file) => [file.path, file.content]));
    const read = (path: string) => sources.get(path);
    const paths = files.map(({ path }) => path);
    const components = new Map<string, readonly AstroElement[] | null>();
    const seen = new Map<string, number>();
    const offered = new Set<string>();
    // Every place that shows an element's own text, or one literal.
    const shownAt = new Map<string, string[]>();
    const showsAt = (what: string, id: string) => {
      const places = shownAt.get(what);
      if (!places) shownAt.set(what, [id]);
      else if (!places.includes(id)) places.push(id);
    };
    const placesOf = (at: Parameters<typeof textPlaceId>[0]) =>
      shownAt.get(textPlaceId(at));
    const entries: EditorContentEntry[] = [];
    const of = contents.find(({ selected }) => selected)?.at ?? contents[0]!.at;
    for (const content of contents) {
      const nth = seen.get(content.at) ?? 0;
      seen.set(content.at, nth + 1);
      const id = contentId(content.at, nth);
      const place = placeOf(content.at);
      if (!place) continue;
      const { path } = place;
      const isAstro = path.endsWith(".astro");
      let key: string | null = place.key;
      let elements: readonly AstroElement[] | null;
      if (isAstro) {
        key = astro?.keyOf(content) ?? null;
        elements = astro?.elementsOf(path) ?? null;
        // The file is read again after an edit: what was shown stays.
        if (key === null || elements === null) {
          if (lastRef.current?.of === of) return lastRef.current.entries;
          continue;
        }
      } else {
        if (!components.has(path)) {
          const source = read(path);
          components.set(
            path,
            source === undefined ? null : readComponentElements(source),
          );
        }
        elements = components.get(path) ?? null;
      }
      const element = findAstroElement(elements ?? [], key);
      if (
        !element ||
        // A plain tag is what the page shows; a component draws another.
        (/^[a-z][\w-]*$/.test(element.tag) && element.tag !== content.tag)
      ) {
        continue;
      }
      const edited = edits.find((edit) => edit.id === id);
      const expected =
        edited &&
        (content.text === edited.before || content.text === edited.after)
          ? inputRef.current.readSource(edited.path) === edited.source
            ? edited.before
            : edited.after
          : content.text;
      const textsSaying = (shown: string) =>
        isAstro
          ? astroComputedTexts({
              path,
              expressions: element.expressions ?? [],
              read,
              uses: astro?.uses,
              shown,
              modules,
              paths,
              language: content.language ?? language,
            })
          : componentComputedTexts({
              path,
              key,
              read,
              renderPath: content.path,
              shown,
              modules,
              paths,
              language: content.language ?? language,
            });
      let shown = expected;
      let texts = textsSaying(shown);
      // Undone together with an edit of another text, the source is neither as
      // it was before this one nor after it: then the page knows.
      if (shown !== content.text && !texts.some(({ origin }) => origin)) {
        const now = textsSaying(content.text);
        if (now.some(({ origin }) => origin)) {
          [shown, texts] = [content.text, now];
        }
      }
      const computed = texts.filter(({ origin }) => {
        // One literal shown in several places is one field.
        if (!origin) return true;
        const literal = textPlaceId(origin);
        showsAt(literal, id);
        if (offered.has(literal) && !content.selected) return false;
        offered.add(literal);
        return true;
      });
      const own = `${path}:${key}`;
      showsAt(own, id);
      const repeats = offered.has(own) && !content.selected;
      offered.add(own);
      const elementKey = key;
      entries.push({
        id,
        selected: content.selected === true,
        group: content.group,
        ...(content.empty ? { empty: true as const } : {}),
        ...(content.hidden ? { hidden: true as const } : {}),
        ...(content.icon === undefined || repeats
          ? {}
          : { icon: iconOf(path, key, element, content, read(path)) }),
        filePath: path,
        places: shownAt.get(own)!,
        placesOf,
        element: repeats
          ? {
              ...element,
              texts: [],
              rich: undefined,
              attributes: NOTHING_OF(element),
            }
          : element,
        computed,
        onEdit: (edit) =>
          isAstro
            ? inputRef.current.astro?.onEdit(path, elementKey, element, edit)
            : onEditComponent(path, elementKey, element, edit),
        onEditComputed: (text, value) => onEditComputed(id, shown, text, value),
        onOpenComputed: (text) =>
          text.origin
            ? inputRef.current.onOpenInCode(
                text.origin.path,
                text.origin.line,
                1,
              )
            : inputRef.current.onOpenInCode(path, text.line, text.column),
      });
    }
    lastRef.current = { of, entries };
    return entries;
  }, [
    astro,
    contents,
    edits,
    files,
    iconOf,
    language,
    modules,
    onEditComponent,
    onEditComputed,
  ]);
}

/** A row's literals are its list's: they are offered with the first row. */
const NOTHING_OF = (element: AstroElement): AstroElement["attributes"] =>
  Object.fromEntries(
    Object.keys(element.attributes).map((name) => [name, { state: "absent" }]),
  ) as unknown as AstroElement["attributes"];
