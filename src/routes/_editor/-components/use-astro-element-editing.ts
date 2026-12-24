import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  astroElementsAsComponentMeta,
  editAstroElement,
  findAstroElement,
  mergeInlineStyle,
  tailwindStylesReach,
  type AstroElement,
  type AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";

import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import type { EditorAstroElement } from "./editor-astro-element-fields";
import type { PreviewSelectionReport } from "./use-preview-selection";

type SourceFile = Readonly<{ path: string; content: string }>;

/** One change of one file, written where every other source edit is. */
export type AstroSourceCommit = Readonly<{
  path: string;
  before: string;
  after: string;
  label: string;
  /** The canvas already shows it, so the frame need not draw the page again. */
  shown: boolean;
}>;

type Selected = Readonly<{
  filePath: string;
  key: string;
  descriptor: EditorSelectionDescriptor;
  styleRevision: number;
}>;

const descriptorOf = (
  message: PreviewSelectionReport,
): EditorSelectionDescriptor => ({
  sectionId: message.sectionId,
  kind: message.kind,
  componentType: "custom",
  tagName: message.tagName,
  role: message.role,
  inputType: message.inputType,
  nodeId: null,
  sourceFilePath: message.sourceFilePath,
  sourceLocation: message.sourceLocation ?? null,
  sourceVersion: message.sourceVersion ?? null,
  elementKey: null,
  fieldKey: null,
  fieldPath: null,
  descendantFields: [],
  className: message.className,
  isSection: false,
  computed: message.computedStyle,
  parentComputed: message.parentComputedStyle,
  sectionComputed: message.sectionComputedStyle,
  inspectorOverride: null,
});

/**
 * Editing an element of an Astro Theme's own `.astro` source from the canvas.
 *
 * The parser runs only on the server, so a file's elements are asked for when
 * one of them is selected, for the exact source the editor holds; the answer
 * is kept under that source's hash. An edit is made on the source and the
 * elements together, and its carried-over elements are kept under the new
 * hash, so the next edit does not wait for a parse.
 */
export function useAstroElementEditing(input: {
  storefrontId: string;
  themeId: string;
  files: readonly SourceFile[];
  /** The newest source of a file, ahead of a render. */
  readSource: (path: string) => string | undefined;
  commit: (change: AstroSourceCommit) => number | void;
  postStyle: (
    styles: Record<string, string>,
    targetElement: string,
    sourceLocation: string,
  ) => void;
  onOpenInCode: (path: string, line: number, column: number) => void;
  /** The element left the page's source: the frame's selection goes too. */
  onDeselected: () => void;
}) {
  const { storefrontId, themeId, files } = input;
  const inputRef = useRef(input);
  inputRef.current = input;
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Selected | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const pendingStylesRef = useRef<Record<string, string>>({});
  /** `path:hash` of a source this hook changed, to the hash it became. */
  const successorsRef = useRef(new Map<string, string>());

  const queryFor = useCallback(
    (path: string, source: string) =>
      storefrontThemeQueries.astroElements(storefrontId, themeId, path, source),
    [storefrontId, themeId],
  );
  const heldElements = useCallback(
    (path: string, hash: string): readonly AstroElement[] | null => {
      const held = queryClient.getQueryData(
        storefrontThemeQueries.astroElementsKey(
          storefrontId,
          themeId,
          path,
          hash,
        ),
      );
      return held?.elements ?? null;
    },
    [queryClient, storefrontId, themeId],
  );

  const source = selected
    ? files.find((file) => file.path === selected.filePath)?.content
    : undefined;
  const elementsQuery = useQuery({
    ...queryFor(selected?.filePath ?? "", source ?? ""),
    enabled: selected !== null && source !== undefined,
  });
  const elements = elementsQuery.data?.elements ?? null;
  const element = selected
    ? (findAstroElement(elements ?? [], selected.key) ?? null)
    : null;

  /**
   * Where an element the frame shows is in the source the editor holds. The
   * frame may still show the source from before an edit made here; an element
   * keeps its place in the order through those, so it is followed.
   */
  const followed = useCallback(
    (path: string, location: string, version: string): string | null => {
      const current = inputRef.current.readSource(path);
      if (current === undefined) return null;
      const currentHash = astroPreviewSourceHash(current);
      const key = location.slice(path.length + 1);
      if (version === currentHash) return key;
      const index = heldElements(path, version)?.findIndex(
        (candidate) => candidate.key === key,
      );
      if (index === undefined || index < 0) return null;
      let hash = version;
      for (let step = 0; step < 200; step += 1) {
        const next = successorsRef.current.get(`${path}:${hash}`);
        if (next === undefined) return null;
        hash = next;
        if (hash === currentHash) {
          return heldElements(path, hash)?.[index]?.key ?? null;
        }
      }
      return null;
    },
    [heldElements],
  );

  /** Takes a click on the canvas; false when it names nothing held here. */
  const select = useCallback(
    (message: PreviewSelectionReport): boolean => {
      const path = message.sourceFilePath;
      const location = message.sourceLocation;
      if (
        !path?.endsWith(".astro") ||
        !location?.startsWith(`${path}:`) ||
        !message.sourceVersion
      ) {
        return false;
      }
      const key = followed(path, location, message.sourceVersion);
      if (!key) return false;
      // The location is the frame's word: the clicked element begins there.
      const [line, column] = key.split(":").map(Number);
      const beginning = inputRef.current
        .readSource(path)
        ?.split("\n")
        [line! - 1]?.slice(column! - 1)
        .toLowerCase();
      if (!beginning?.startsWith(`<${message.tagName.toLowerCase()}`)) {
        return false;
      }
      pendingStylesRef.current = {};
      setSelected({
        filePath: path,
        key,
        descriptor: {
          ...descriptorOf(message),
          sourceLocation: `${path}:${key}`,
        },
        styleRevision: message.styleRevision,
      });
      return true;
    },
    [followed],
  );

  /** The frame's report of the selected element again: its styles now. */
  const refresh = useCallback((message: PreviewSelectionReport) => {
    setSelected((current) =>
      current &&
      message.sourceLocation === current.descriptor.sourceLocation &&
      message.computedStyle
        ? {
            ...current,
            descriptor: {
              ...current.descriptor,
              computed: message.computedStyle,
              parentComputed: message.parentComputedStyle,
              sectionComputed: message.sectionComputedStyle,
            },
            styleRevision: message.styleRevision,
          }
        : current,
    );
  }, []);

  const clear = useCallback(() => {
    pendingStylesRef.current = {};
    setSelected(null);
  }, []);

  const apply = useCallback(
    (edit: AstroElementEdit, shown = false): number | void => {
      const target = selectedRef.current;
      if (!target) return;
      const before = inputRef.current.readSource(target.filePath);
      if (before === undefined) return;
      const hash = astroPreviewSourceHash(before);
      const held = heldElements(target.filePath, hash);
      if (!held) {
        toast.info("Reading this file. Try again in a moment.");
        return;
      }
      const result = editAstroElement(before, held, target.key, edit);
      if (!result.ok) {
        toast.warning(
          result.reason === "dynamic"
            ? "This value is controlled in code. Edit it in Code."
            : result.reason === "not-found"
              ? "This element is no longer in the file. Select it again."
              : "This change cannot be made safely here. Edit it in Code.",
        );
        return;
      }
      if (result.source === before) return;
      if (result.elements) {
        const nextHash = astroPreviewSourceHash(result.source);
        queryClient.setQueryData(
          storefrontThemeQueries.astroElementsKey(
            storefrontId,
            themeId,
            target.filePath,
            nextHash,
          ),
          { elements: [...result.elements], unavailable: null },
        );
        successorsRef.current.set(`${target.filePath}:${hash}`, nextHash);
      }
      if (result.key === null) {
        clear();
        inputRef.current.onDeselected();
      } else if (result.key !== target.key) {
        const key = result.key;
        setSelected({
          ...target,
          key,
          descriptor: {
            ...target.descriptor,
            sourceLocation: `${target.filePath}:${key}`,
          },
        });
      }
      const tag = `<${target.descriptor.tagName ?? "element"}>`;
      return inputRef.current.commit({
        path: target.filePath,
        before,
        after: result.source,
        label:
          edit.type === "remove"
            ? `Delete ${tag}`
            : edit.type === "move"
              ? `Move ${tag}`
              : edit.type === "text"
                ? `Text · ${tag}`
                : edit.name === "class" || edit.name === "style"
                  ? `Style · ${tag}`
                  : `${edit.name} · ${tag}`,
        shown,
      });
    },
    [clear, heldElements, queryClient, storefrontId, themeId],
  );

  const tailwind = useMemo(
    () => selected !== null && tailwindStylesReach(files, selected.filePath),
    [files, selected?.filePath, selected !== null],
  );
  const styleTarget =
    tailwind && element?.attributes.class.state !== "dynamic"
      ? ("class" as const)
      : ("inline" as const);

  const previewStyle = useCallback(
    (styles: Record<string, string>, targetElement: string) => {
      const location = selectedRef.current?.descriptor.sourceLocation;
      if (!location) return;
      pendingStylesRef.current = { ...pendingStylesRef.current, ...styles };
      inputRef.current.postStyle(styles, targetElement, location);
    },
    [],
  );

  const updateStyle = useCallback(
    (
      _filePath: string,
      _targetElement: string,
      updater: (previousClasses: string) => string,
    ): number | void => {
      const styles = pendingStylesRef.current;
      pendingStylesRef.current = {};
      const target = selectedRef.current;
      const before = target && inputRef.current.readSource(target.filePath);
      if (!target || before === undefined || before === null) return;
      const current = findAstroElement(
        heldElements(target.filePath, astroPreviewSourceHash(before)) ?? [],
        target.key,
      );
      const complete =
        Object.keys(styles).length > 0 &&
        Object.values(styles).every((value) => value !== "");
      if (styleTarget === "class") {
        const attribute = current?.attributes.class;
        const classes = updater(
          attribute?.state === "literal" ? attribute.value : "",
        ).trim();
        return apply(
          {
            type: "attribute",
            name: "class",
            value: classes === "" ? null : classes,
          },
          complete,
        );
      }
      if (Object.keys(styles).length === 0) {
        toast.info(
          "This page does not use Tailwind, so this style has to be written in Code.",
        );
        return;
      }
      const attribute = current?.attributes.style;
      const merged = mergeInlineStyle(
        attribute?.state === "literal" ? attribute.value : "",
        styles,
      );
      if (merged === null) {
        toast.warning(
          "This element's style could not be read. Edit it in Code.",
        );
        return;
      }
      return apply(
        {
          type: "attribute",
          name: "style",
          value: merged === "" ? null : merged,
        },
        complete,
      );
    },
    [apply, heldElements, styleTarget],
  );

  const meta = useMemo(
    () =>
      elements ? astroElementsAsComponentMeta(elements, styleTarget) : null,
    [elements, styleTarget],
  );
  const openInCode = useCallback(() => {
    const target = selectedRef.current;
    if (!target) return;
    const [line, column] = target.key.split(":").map(Number);
    inputRef.current.onOpenInCode(target.filePath, line!, column!);
  }, []);

  const unavailable =
    elementsQuery.data?.unavailable ??
    (elementsQuery.isError
      ? "This file could not be read for Design. Edit it in Code."
      : elements && !element
        ? "This element is no longer in the file. Select it again."
        : null);
  const inspector = useMemo<EditorAstroElement | null>(
    () =>
      selected
        ? {
            resetKey: `${selected.filePath}:${selected.key}`,
            filePath: selected.filePath,
            selection: selected.descriptor,
            computedStyleRevision: selected.styleRevision,
            element,
            unavailable,
            meta,
            styleTarget,
            onEdit: (edit) => void apply(edit),
            onPreviewStyle: previewStyle,
            onUpdateStyle: updateStyle,
            onOpenInCode: openInCode,
          }
        : null,
    [
      apply,
      element,
      meta,
      openInCode,
      previewStyle,
      selected,
      styleTarget,
      unavailable,
      updateStyle,
    ],
  );

  return { inspector, select, refresh, clear };
}
