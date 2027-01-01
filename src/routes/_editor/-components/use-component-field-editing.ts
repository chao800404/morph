import { useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";

import {
  findComponentField,
  type ComponentField,
  type ComponentLevel,
  type SourcePicture,
} from "@/lib/storefront/ast/component-fields";
import {
  editSourceList,
  type SourceListEdit,
} from "@/lib/storefront/ast/source-list-edit";
import {
  importedPicture,
  isPictureShared,
  pictureSpecifier,
} from "@/lib/storefront/ast/source-picture";
import {
  holdsTextLiteral,
  writeTextLiteral,
  type ComputedText,
  type PlacedLiteral,
} from "@/lib/storefront/ast/text-origin";
import {
  isDateTimeValue,
  isDateValue,
} from "@/lib/storefront/theme-content-values";
import { sanitizeThemeLinkHref } from "@/lib/storefront/theme-link";
import { isSafeThemeMediaUrl } from "@/lib/storefront/theme-media";

export type ComponentFieldEdit =
  | Readonly<{ type: "value"; value: string }>
  | Readonly<{ type: "literal"; value: number | boolean }>
  /** Another picture of the Theme's own files, by its path. */
  | Readonly<{ type: "picture"; path: string }>
  | SourceListEdit;

/** The components around the selected element, and editing what they are given. */
export type EditorComponentFieldsValue = Readonly<{
  levels: readonly ComponentLevel[];
  /** Where the clicked text was found, to show its field. */
  origins: readonly PlacedLiteral[];
  /** The pictures a field can be pointed at, and the one it names now. */
  pictures: readonly string[];
  pictureOf: (
    picture: SourcePicture,
  ) => Readonly<{ path: string | null; shared: boolean }>;
  onEdit: (level: number, id: string, edit: ComponentFieldEdit) => void;
  onOpen: (field: ComponentField) => void;
}>;

/** Where the texts of the selected element were found. */
export const originsOf = (computed: readonly ComputedText[]) =>
  computed.flatMap(({ origin }) => (origin ? [origin] : []));

/**
 * Where a place of `before` is in `after`, when what changed between them is
 * elsewhere; null when it is within what changed.
 */
function movedTo(
  before: string,
  after: string,
  start: number,
  end: number,
): number | null {
  if (before === after) return start;
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  if (end <= head) return start;
  let tail = 0;
  while (
    tail < shorter - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return start >= before.length - tail
    ? start + after.length - before.length
    : null;
}

const placeOf = (
  field: ComponentField,
): Readonly<{ path: string; start: number; end: number }> | null =>
  "text" in field
    ? field.text.origin
    : field.kind === "picture"
      ? field.picture
      : "literal" in field
        ? field.literal
        : field.kind === "list"
          ? field.list
          : null;

/**
 * Whether the field the newest source has is the one that was shown: the same
 * characters in the same place, moved only by an edit elsewhere in the file.
 */
function isSame(
  shown: ComponentField,
  now: ComponentField,
  drawn: ReadFile,
  read: ReadFile,
): boolean {
  const [one, other] = [placeOf(shown), placeOf(now)];
  if (shown.kind !== now.kind || !one || !other || one.path !== other.path) {
    return false;
  }
  const [before, after] = [drawn(one.path), read(one.path)];
  return (
    before !== undefined &&
    after !== undefined &&
    movedTo(before, after, one.start, one.end) === other.start &&
    before.slice(one.start, one.end) === after.slice(other.start, other.end)
  );
}

type ReadFile = (path: string) => string | undefined;

export function useComponentFieldEditing(input: {
  levels: readonly ComponentLevel[];
  computed: readonly ComputedText[];
  /** The levels of the newest source; null when they cannot be read. */
  readLevels: () => Promise<readonly ComponentLevel[] | null>;
  /** The source `levels` were read from. */
  drawn: ReadFile;
  readSource: ReadFile;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
  onEditComputed: (text: ComputedText, value: string) => void;
  onOpenInCode: (path: string, line: number, column: number) => void;
  pictures: readonly string[];
}): EditorComponentFieldsValue | null {
  const inputRef = useRef(input);
  inputRef.current = input;
  const { levels, computed, pictures } = input;
  // One at a time: each is made on the source the one before it left.
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  const onEdit = useCallback(
    (level: number, id: string, edit: ComponentFieldEdit) => {
      // The element as it is now: another may be selected before this runs.
      const held = inputRef.current;
      const seen = findComponentField(held.levels[level]?.fields ?? [], id);
      const name = held.levels[level]?.name;
      if (!seen) return;
      const run = async () => {
        const now = await held.readLevels();
        if (!now) {
          toast.warning("This file could not be read. Edit it in Code.");
          return;
        }
        const field =
          now[level]?.name === name
            ? findComponentField(now[level]!.fields, id)
            : null;
        if (!field || !isSame(seen, field, held.drawn, held.readSource)) {
          toast.warning("This value has changed. Select it again.");
          return;
        }
        write(held, field, edit);
      };
      queueRef.current = queueRef.current.then(run).catch(() => {
        toast.warning("This file could not be read. Edit it in Code.");
      });
    },
    [],
  );
  const onOpen = useCallback(
    (field: ComponentField) =>
      inputRef.current.onOpenInCode(field.path, field.line, 1),
    [],
  );

  return useMemo(
    () =>
      levels.length > 0
        ? {
            levels,
            origins: originsOf(computed),
            pictures,
            pictureOf: ({ path, start, specifier }) => ({
              path: importedPicture({
                from: path,
                specifier,
                paths: pictures,
                read: inputRef.current.drawn,
              }),
              shared: isPictureShared(
                inputRef.current.drawn(path) ?? "",
                start,
              ),
            }),
            onEdit,
            onOpen,
          }
        : null,
    [computed, levels, onEdit, onOpen, pictures],
  );
}

type Held = Parameters<typeof useComponentFieldEditing>[0];

/** Writes one field, as the newest source has it. */
function write(held: Held, field: ComponentField, edit: ComponentFieldEdit) {
  if (edit.type === "value") {
    if (!("text" in field) || !field.text.origin) return;
    const { origin } = field.text;
    const value = field.kind === "text" ? edit.value : edit.value.trim();
    const isCleared = field.kind === "text" && value.trim() === "";
    if (value.trim() === "" && !isCleared) {
      toast.info("This value cannot be empty, so it was not changed.");
      return;
    }
    if (
      (field.kind === "date" && !isDateValue(value)) ||
      (field.kind === "datetime" && !isDateTimeValue(value)) ||
      (field.kind === "select" && !field.options.includes(value))
    ) {
      toast.warning("This value cannot be used here.");
      return;
    }
    // Whatever the prop is called, the component may link to it.
    if (!isCleared && field.kind !== "image" && !sanitizeThemeLinkHref(value)) {
      toast.warning("This address cannot be used as a link.");
      return;
    }
    if (field.kind === "image" && !isSafeThemeMediaUrl(value)) {
      toast.warning("This address cannot be used as an image.");
      return;
    }
    if (
      originsOf(held.computed).some(
        ({ path, value: text }) =>
          path === origin.path && text === origin.value,
      )
    ) {
      // The clicked text: the canvas still shows the one before for a moment.
      held.onEditComputed(field.text, value);
      return;
    }
    const before = held.readSource(origin.path);
    if (before === undefined || !holdsTextLiteral(before, origin)) {
      toast.warning("This value has changed. Select it again.");
      return;
    }
    const after = writeTextLiteral(before, origin, value);
    if (after === before) return;
    held.commit({
      path: origin.path,
      before,
      after,
      label: `${field.label} · ${origin.path.slice(origin.path.lastIndexOf("/") + 1)}`,
      shown: false,
      ...(field.kind === "text"
        ? { text: value, replaced: origin.value, start: origin.start }
        : {}),
    });
    return;
  }
  const path =
    field.kind === "list"
      ? field.list?.path
      : field.kind === "picture"
        ? field.picture.path
        : "literal" in field
          ? field.literal.path
          : undefined;
  const before = path === undefined ? undefined : held.readSource(path);
  if (path === undefined || before === undefined) return;
  let after: string | null = null;
  if (edit.type === "literal") {
    if (!("literal" in field) || typeof edit.value !== field.kind) return;
    const { start, end, value } = field.literal;
    after =
      before.slice(start, end) === value
        ? before.slice(0, start) + String(edit.value) + before.slice(end)
        : null;
  } else if (edit.type === "picture") {
    if (field.kind !== "picture") return;
    const { start, end, specifier } = field.picture;
    const quote = before[start]!;
    const next = pictureSpecifier({
      from: path,
      specifier,
      to: edit.path,
      paths: held.pictures,
      read: held.readSource,
    });
    after =
      next !== null &&
      !/["'\\\n]/.test(next) &&
      before.slice(start + 1, end - 1) === specifier
        ? before.slice(0, start) + quote + next + quote + before.slice(end)
        : null;
  } else if (field.kind === "list" && field.list) {
    after = editSourceList(before, field.list, edit);
  }
  if (after === null) {
    toast.warning("This change cannot be made safely here. Edit it in Code.");
    return;
  }
  if (after === before) return;
  held.commit({
    path,
    before,
    after,
    label: `${{ literal: "Edit", picture: "Image", add: "Add", duplicate: "Duplicate", remove: "Remove", move: "Move" }[edit.type]} · ${field.label}`,
    shown: false,
  });
}
