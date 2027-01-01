import { useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";

import {
  copyOfElement,
  editAstroElement,
  findAstroElement,
  type AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import { readComponentElements } from "@/lib/storefront/ast/component-element-source";
import { isPageStandInId } from "@/lib/storefront/editor/page-stand-in";
import { componentLevels } from "@/lib/storefront/ast/component-fields";
import {
  componentComputedTexts,
  isElementFilledFromState,
  type ModuleCache,
  mappedRows,
} from "@/lib/storefront/ast/text-origin";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import type { EditorElementFieldsValue } from "./editor-astro-element-fields";
import {
  originsOf,
  useComponentFieldEditing,
} from "./use-component-field-editing";
import { useComputedTextEditing } from "./use-computed-text-editing";
import { useSelectionContents } from "./use-selection-contents";
import { itemOrigins, useSourceItems } from "./use-source-items";

type SourceFile = Readonly<{ path: string; content: string }>;

/**
 * Editing an element of a Start page's own source, outside every section, in
 * the Content tab: its text, link and picture are the author's literals.
 *
 * The element is the canvas selection itself, so its styles are edited as any
 * other selection's are. One that is a field is left to that field.
 */
export function useComponentElementEditing(input: {
  files: readonly SourceFile[];
  selection: EditorSelectionDescriptor | null;
  /** The newest source of a file, ahead of a render. */
  readSource: (path: string) => string | undefined;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
  onOpenInCode: (path: string, line: number, column: number) => void;
  /** The Theme's own pictures, which an import can name. */
  pictures: readonly string[];
  /** The element is gone, or somewhere else in the file. */
  onDeselected: () => void;
}): EditorElementFieldsValue | null {
  const inputRef = useRef(input);
  inputRef.current = input;
  const { files, selection } = input;

  const place = useMemo(() => {
    if (
      !selection ||
      !isPageStandInId(selection.sectionId) ||
      selection.isSection ||
      selection.fieldKey ||
      selection.fieldPath
    ) {
      return null;
    }
    const match = /^(.+\.[jt]sx):(\d+:\d+)$/.exec(
      selection.sourceLocation ?? "",
    );
    return match ? { path: match[1]!, key: match[2]! } : null;
  }, [selection]);
  const path = place?.path;
  const key = place?.key;

  const source = files.find((file) => file.path === path)?.content;
  const elements = useMemo(
    () => (source === undefined ? null : readComponentElements(source)),
    [source],
  );

  const { shown, onEditComputed, onOpenComputed } = useComputedTextEditing({
    selection,
    readSource: input.readSource,
    commit: input.commit,
    onOpenInCode: input.onOpenInCode,
  });
  const renderPath = selection?.renderPath;
  const language = selection?.language;
  const sources = useMemo(
    () => new Map(files.map((file) => [file.path, file.content])),
    [files],
  );
  // What is read of the sources holds until one of them changes.
  const modules = useMemo<ModuleCache>(() => new Map(), [files]);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const computed = useMemo(() => {
    if (!path || !key || source === undefined) return [];
    return componentComputedTexts({
      path,
      key,
      read: (from) => sources.get(from),
      renderPath: renderPath ?? [],
      shown,
      modules,
      paths,
      language,
    });
  }, [key, language, modules, path, paths, renderPath, shown, source, sources]);
  const levels = useMemo(
    () =>
      path
        ? componentLevels({
            read: (from) => sources.get(from),
            renderPath: renderPath ?? [],
            origins: originsOf(computed),
            modules,
          })
        : [],
    [computed, modules, path, renderPath, sources],
  );
  const { readSource } = input;
  const components = useComponentFieldEditing({
    levels,
    computed,
    readLevels: async () =>
      path && key
        ? componentLevels({
            read: readSource,
            renderPath: renderPath ?? [],
            origins: originsOf(
              componentComputedTexts({
                path,
                key,
                read: readSource,
                renderPath: renderPath ?? [],
                shown,
                paths,
                language,
              }),
            ),
          })
        : null,
    drawn: (from) => sources.get(from),
    readSource,
    commit: input.commit,
    onEditComputed,
    onOpenInCode: input.onOpenInCode,
    pictures: input.pictures,
  });

  const onEdit = useCallback(
    (edit: AstroElementEdit) => {
      if (!path || !key) return;
      const before = inputRef.current.readSource(path);
      const held = before === undefined ? null : readComponentElements(before);
      const result = held && editAstroElement(before!, held, key, edit);
      if (!result?.ok) {
        toast.warning(
          result?.reason === "dynamic"
            ? "This value is controlled in code. Edit it in Code."
            : result?.reason === "not-found"
              ? "This element is no longer in the file. Select it again."
              : "This change cannot be made safely here. Edit it in Code.",
        );
        return;
      }
      if (result.source === before) return;
      const tag = findAstroElement(held!, key)!.tag;
      inputRef.current.commit({
        path,
        before: before!,
        after: result.source,
        label: `${
          edit.type === "remove"
            ? "Delete"
            : edit.type === "duplicate"
              ? "Duplicate"
              : edit.type === "move"
                ? "Move"
                : edit.type === "text" || edit.type === "content"
                  ? "Text ·"
                  : `${edit.name} ·`
        } <${tag}>`,
        shown: false,
      });
      if (result.key !== key) inputRef.current.onDeselected();
    },
    [key, path],
  );

  const onOpenInCode = useCallback(() => {
    if (!path || !key) return;
    const [line, column] = key.split(":").map(Number);
    inputRef.current.onOpenInCode(path, line!, column!);
  }, [key, path]);

  const contents = useSelectionContents({
    contents: place ? selection?.contents : undefined,
    language,
    files,
    modules,
    readSource,
    commit: input.commit,
    onOpenInCode: input.onOpenInCode,
  });

  const element = useMemo(
    () => findAstroElement(elements ?? [], key) ?? null,
    [elements, key],
  );
  const origins = useMemo(
    () => itemOrigins(element, path, computed, contents),
    [computed, contents, element, path],
  );
  const elementsOf = useCallback(
    (from: string) => {
      if (from === path) return elements;
      const text = sources.get(from);
      return text === undefined ? null : readComponentElements(text);
    },
    [elements, path, sources],
  );
  // The frame draws the page from the new source and says where the selected
  // element stands in it.
  const mapped = useMemo(
    () =>
      path && key && element?.repeated !== false
        ? mappedRows({
            path,
            key,
            read: (from) => sources.get(from),
            renderPath: renderPath ?? [],
            modules,
          })
        : null,
    [element, key, modules, path, renderPath, sources],
  );
  const items = useSourceItems({
    path,
    key,
    origins,
    mapped,
    renderPath,
    language,
    files,
    elementsOf,
    readSource,
    commit: input.commit,
  });
  const canDuplicate = useMemo(
    () =>
      element !== null &&
      source !== undefined &&
      copyOfElement(source, elements ?? [], element) !== null,
    [element, elements, source],
  );

  const runtime = useMemo(() => {
    if (!path || !key || !element) return null;
    const isFilled = isElementFilledFromState({
      path,
      key,
      read: (from) => sources.get(from),
      modules,
    });
    if (!isFilled && !computed.some(({ runtime: isState }) => isState)) {
      return null;
    }
    // Of one of many that code draws, all of them are what is around it.
    const around = element.repeated
      ? (elements ?? [])
          .filter(
            ({ start, end, repeated }) =>
              !repeated && start < element.start && end > element.end,
          )
          .sort((one, other) => other.start - one.start)
          .map((outer) => `${path}:${outer.key}`)
      : [];
    return { isFilled, around };
  }, [computed, element, elements, key, modules, path, sources]);

  return useMemo(() => {
    if (!path || !key || !selection) return null;
    return {
      resetKey: `${path}:${key}`,
      filePath: path,
      selection,
      element,
      unavailable: element
        ? null
        : elements
          ? "This element is no longer in the file. Select it again."
          : "This file could not be read for Design. Edit it in Code.",
      onEdit,
      computed,
      onEditComputed,
      onOpenComputed,
      components,
      contents,
      items,
      runtime,
      canDuplicate,
      onOpenInCode,
    };
  }, [
    canDuplicate,
    components,
    computed,
    contents,
    element,
    elements,
    items,
    key,
    onEdit,
    onEditComputed,
    onOpenComputed,
    onOpenInCode,
    path,
    runtime,
    selection,
  ]);
}
