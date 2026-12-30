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
  pictureSpecifier,
} from "@/lib/storefront/ast/source-picture";
import {
  holdsTextLiteral,
  writeTextLiteral,
  type ComputedText,
  type PlacedLiteral,
} from "@/lib/storefront/ast/text-origin";
import { sanitizeThemeLinkHref } from "@/lib/storefront/theme-link";
import { isSafeThemeMediaUrl } from "@/lib/storefront/theme-media";

export type ComponentFieldEdit =
  | Readonly<{ type: "value"; value: string }>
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
  pictureOf: (picture: SourcePicture) => string | null;
  onEdit: (level: number, id: string, edit: ComponentFieldEdit) => void;
  onOpen: (field: ComponentField) => void;
}>;

/** Where the texts of the selected element were found. */
export const originsOf = (computed: readonly ComputedText[]) =>
  computed.flatMap(({ origin }) => (origin ? [origin] : []));

/**
 * Whether the field the newest source has is the one that was shown. An edit
 * above it moves it in the file, so its place in the file is not compared.
 */
const isSame = (shown: ComponentField, now: ComponentField): boolean => {
  if (shown.kind !== now.kind || shown.path !== now.path) return false;
  if ("text" in shown && "text" in now) {
    return (
      shown.text.origin?.path === now.text.origin?.path &&
      shown.text.origin?.value === now.text.origin?.value
    );
  }
  if (shown.kind === "picture" && now.kind === "picture") {
    return shown.picture.specifier === now.picture.specifier;
  }
  return (
    shown.kind === "list" &&
    now.kind === "list" &&
    shown.list?.path === now.list?.path &&
    shown.rows.length === now.rows.length
  );
};

export function useComponentFieldEditing(input: {
  levels: readonly ComponentLevel[];
  computed: readonly ComputedText[];
  /** The levels of the newest source; null when they cannot be read. */
  readLevels: () => Promise<readonly ComponentLevel[] | null>;
  readSource: (path: string) => string | undefined;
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
        if (!field || !isSame(seen, field)) {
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
            pictureOf: ({ path, specifier }) =>
              importedPicture({
                from: path,
                specifier,
                paths: pictures,
                read: inputRef.current.readSource,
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
    if (value.trim() === "") {
      toast.info("Remove this value in Code.");
      return;
    }
    if (field.kind === "link" && !sanitizeThemeLinkHref(value)) {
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
    });
    return;
  }
  const path =
    field.kind === "list"
      ? field.list?.path
      : field.kind === "picture"
        ? field.picture.path
        : undefined;
  const before = path === undefined ? undefined : held.readSource(path);
  if (path === undefined || before === undefined) return;
  let after: string | null = null;
  if (edit.type === "picture") {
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
    label: `${{ picture: "Image", add: "Add", remove: "Remove", move: "Move" }[edit.type]} · ${field.label}`,
    shown: false,
  });
}
