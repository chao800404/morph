import { useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";

import {
  astroLineStarts,
  astroPositionAt,
} from "@/lib/storefront/source-language/astro-source-language";
import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
import {
  dataItemList,
  editItemList,
  elementItemList,
  mappedItemList,
  type SourceItemEdit,
  type SourceItemList,
} from "@/lib/storefront/ast/source-item-list";
import type {
  ComputedText,
  MappedRows,
  PlacedLiteral,
} from "@/lib/storefront/ast/text-origin";
import type { EditorContentEntry } from "./editor-astro-element-fields";

/** The list the selection is one item of, in the Content panel. */
export type EditorSourceItems = Readonly<{
  list: SourceItemList;
  /** False while an edit is being read again. */
  ready: boolean;
  onEdit: (edit: SourceItemEdit) => void;
}>;

type SourceFile = Readonly<{ path: string; content: string }>;

/** An element's use of a component, where a text of the selection is given. */
const isMarkup = ({ kind }: PlacedLiteral) =>
  kind === "attribute" || kind === "prop" || kind === "jsx";

const placesOf = ({ origin, candidates = [] }: ComputedText) =>
  origin ? [origin] : candidates;

/**
 * Where the texts shown are written: the selected element's own, or else
 * those of what is inside it. Of a text several rows say, all of them: the
 * list is known then, and not which row is the selected one.
 */
export function itemOrigins(
  element: AstroElement | null,
  path: string | null | undefined,
  computed: readonly ComputedText[],
  contents: readonly EditorContentEntry[],
): readonly PlacedLiteral[] {
  const own = computed.flatMap(placesOf);
  if (own.length > 0 || !element || element.texts.some(({ value }) => value)) {
    return own;
  }
  return contents.flatMap((entry) =>
    !entry.selected &&
    entry.filePath === path &&
    entry.element.start > element.start &&
    entry.element.end < element.end
      ? entry.computed.flatMap(placesOf)
      : [],
  );
}

/** The `.astro` file, other than `path`, in which a component is given them. */
export const itemUsePath = (
  origins: readonly PlacedLiteral[],
  path: string | null | undefined,
): string | null =>
  origins.find(
    (origin) =>
      isMarkup(origin) &&
      origin.path !== path &&
      origin.path.endsWith(".astro"),
  )?.path ?? null;

function findList(
  input: Readonly<{
    path: string;
    key: string;
    origins: readonly PlacedLiteral[];
    mapped: MappedRows | null;
    sourceOf: (path: string) => string | undefined;
    elementsOf: (path: string) => readonly AstroElement[] | null;
  }>,
): SourceItemList | null {
  const { path, key, origins, mapped, sourceOf, elementsOf } = input;
  const drawn = mapped ? sourceOf(mapped.path) : undefined;
  const drawnRows =
    drawn === undefined ? null : mappedItemList(drawn, mapped!, origins);
  if (drawnRows) return drawnRows;
  const from = origins.find((origin) => !isMarkup(origin))?.path;
  const data = from === undefined ? undefined : sourceOf(from);
  const rows =
    data === undefined
      ? null
      : dataItemList(
          from!,
          data,
          origins.flatMap((origin) =>
            origin.path === from && !isMarkup(origin) ? [origin.start] : [],
          ),
        );
  if (rows && rows.items.length > 0) return rows;
  const source = sourceOf(path);
  const elements = elementsOf(path);
  const own =
    source !== undefined && elements
      ? elementItemList(path, source, elements, key)
      : null;
  if (own) return own;
  for (const origin of origins) {
    if (!isMarkup(origin) || origin.path === path) continue;
    const used = sourceOf(origin.path);
    const around = elementsOf(origin.path)
      ?.filter(({ start, end }) => start <= origin.start && end >= origin.end)
      .at(-1);
    const uses =
      used !== undefined && around
        ? elementItemList(
            origin.path,
            used,
            elementsOf(origin.path)!,
            around.key,
          )
        : null;
    if (uses) return uses;
  }
  return null;
}

export function useSourceItems(input: {
  path: string | null | undefined;
  key: string | null | undefined;
  origins: readonly PlacedLiteral[];
  /** The list the source draws the element for, if it says so. */
  mapped?: MappedRows | null;
  files: readonly SourceFile[];
  /** Null while a file's elements are read. */
  elementsOf: (path: string) => readonly AstroElement[] | null;
  readSource: (path: string) => string | undefined;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
  /** The selected element stands at another place of its file; null: gone. */
  onMoved?: (path: string, key: string | null) => void;
}): EditorSourceItems | null {
  const inputRef = useRef(input);
  inputRef.current = input;
  const { path, key, origins, mapped = null, files, elementsOf } = input;
  const list = useMemo(() => {
    if (!path || !key) return null;
    return findList({
      path,
      key,
      origins,
      mapped,
      sourceOf: (from) => files.find((file) => file.path === from)?.content,
      elementsOf,
    });
  }, [elementsOf, files, key, mapped, origins, path]);

  // The same list, still, while the file an edit changed is read again.
  const isRead = Boolean(path && elementsOf(path));
  const lastRef = useRef<Readonly<{ of: string; list: SourceItemList }> | null>(
    null,
  );
  const of = path ?? "";
  if (list) lastRef.current = { of, list };
  else if (isRead || lastRef.current?.of !== of) lastRef.current = null;
  const shown = list ?? lastRef.current?.list ?? null;

  const filesRef = useRef(files);
  filesRef.current = files;
  const onEdit = useCallback(
    (edit: SourceItemEdit) => {
      const held = inputRef.current;
      if (!list || !held.path || !held.key) return;
      const before = filesRef.current.find(
        (file) => file.path === list.path,
      )?.content;
      if (before === undefined || held.readSource(list.path) !== before) {
        toast.info("This list is being saved. Try again in a moment.");
        return;
      }
      const result = editItemList(
        before,
        list,
        edit,
        held.elementsOf(list.path) ?? [],
      );
      if (!result) {
        toast.warning(
          "This change cannot be made safely here. Edit it in Code.",
        );
        return;
      }
      if (result.source === before) return;
      lastRef.current = { of: held.path, list: changedList(list, edit) };
      const offset =
        list.path === held.path ? offsetOf(before, held.key) : undefined;
      held.commit({
        path: list.path,
        before,
        after: result.source,
        label: `${{ move: "Move", duplicate: "Duplicate", remove: "Remove" }[edit.type]} · ${list.items[edit.index]!.label.slice(0, 40)}`,
        shown: false,
      });
      if (offset === undefined) return;
      const at = result.at(offset);
      const place =
        at === null
          ? null
          : astroPositionAt(astroLineStarts(result.source), at);
      const next = place && `${place.line}:${place.column + 1}`;
      if (next !== held.key) held.onMoved?.(held.path, next);
    },
    [list],
  );
  return useMemo(
    () => (shown ? { list: shown, ready: list !== null, onEdit } : null),
    [list, onEdit, shown],
  );
}

/** The list as it is read again after the edit, but for its places. */
function changedList(list: SourceItemList, edit: SourceItemEdit) {
  const order = list.items.map((_, index) => index);
  const [moved] = order.splice(edit.index, edit.type === "duplicate" ? 0 : 1);
  if (edit.type === "move") order.splice(edit.to, 0, moved!);
  if (edit.type === "duplicate") order.splice(edit.index, 0, edit.index);
  const current = list.current === null ? -1 : order.indexOf(list.current);
  return {
    ...list,
    items: order.map((index) => list.items[index]!),
    current: current < 0 ? null : current,
  };
}

/** Where `line:column` is in a source. */
function offsetOf(source: string, key: string): number {
  const [line, column] = key.split(":").map(Number);
  return astroLineStarts(source)[line! - 1]! + column! - 1;
}
