import {
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  astroElementsAsComponentMeta,
  copyOfElement,
  editAstroElement,
  findAstroElement,
  importGraph,
  tailwindStylesReach,
  type AstroElement,
  type AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import {
  editAstroElementStyle,
  ownsDecidingStyle,
  type StyleTier,
} from "@/lib/storefront/ast/astro-element-style";
import {
  appliedStyleSources,
  removeAppliedDeclaration,
} from "@/lib/storefront/ast/applied-style-source";
import { readComponentElements } from "@/lib/storefront/ast/component-element-source";
import { astroComponentLevels } from "@/lib/storefront/ast/component-fields";
import {
  astroComputedTexts,
  type ModuleCache,
  readsComponentProps,
  type AstroComponentUse,
  type ComputedText,
} from "@/lib/storefront/ast/text-origin";
import type {
  AppliedStyleReport,
  AppliedStyleRule,
} from "@/lib/storefront/editor/preview-style-rules";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";

import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import type { EditorAstroElement } from "./editor-astro-element-fields";
import {
  originsOf,
  useComponentFieldEditing,
} from "./use-component-field-editing";
import { useComputedTextEditing } from "./use-computed-text-editing";
import type { PreviewSelectionReport } from "./use-preview-selection";
import {
  isSameElement,
  useSelectionContents,
  type AstroContents,
} from "./use-selection-contents";
import { itemOrigins, itemUsePath, useSourceItems } from "./use-source-items";

type SourceFile = Readonly<{ path: string; content: string }>;

/** One change of one file, written where every other source edit is. */
export type AstroSourceCommit = Readonly<{
  path: string;
  before: string;
  after: string;
  label: string;
  /** What the other files of the same edit are written with. */
  group?: object;
  /** The canvas already shows it, so the frame need not draw the page again. */
  shown: boolean;
  /** The text written, where the source was read for its place. */
  text?: string;
  /** The text that stood there, and where in `before`. */
  replaced?: string;
  start?: number;
}>;

type Selected = Readonly<{
  filePath: string;
  key: string;
  descriptor: EditorSelectionDescriptor;
  styleRevision: number;
  /** The page's rules for it, as the frame last drew it. */
  styleRules: AppliedStyleReport | null;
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
  ownText: message.ownText ?? null,
  contents: message.contents,
});

/** Files of one page read for what they give a component. */
const MAX_USERS = 40;

/** Where `line:column` is in a source. */
const offsetOf = (source: string, key: string): number => {
  const [line, column] = key.split(":").map(Number);
  let offset = 0;
  for (let passed = 1; passed < line!; passed += 1) {
    offset = source.indexOf("\n", offset) + 1;
    if (offset === 0) return -1;
  }
  return offset + column! - 1;
};

type ElementsRead = Readonly<{
  elements: readonly AstroElement[] | null;
}>;

const readElementsOf = (results: UseQueryResult<ElementsRead>[]) =>
  results.map(({ data }) => data?.elements ?? null);

type UsesRead = Readonly<{ path: string; uses: AstroComponentUse[] }>;

/** Every file's answer, or none: a missing one could hold the same text. */
function readUses(
  results: UseQueryResult<UsesRead>[],
): Map<string, AstroComponentUse[]> | "pending" | "failed" {
  if (results.some(({ isError }) => isError)) return "failed";
  const read = new Map<string, AstroComponentUse[]>();
  for (const { data } of results) {
    if (!data) return "pending";
    read.set(data.path, data.uses);
  }
  return read;
}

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
  /** The source of the page the canvas shows. */
  pagePath: string | null;
  /** The newest source of a file, ahead of a render. */
  readSource: (path: string) => string | undefined;
  /** The width the canvas shows, which a style is written for. */
  viewport: StyleTier;
  commit: (change: AstroSourceCommit) => number | void;
  postStyle: (
    styles: Record<string, string>,
    targetElement: string,
    sourceLocation: string,
  ) => void;
  /** The frame stops showing what `postStyle` sent. */
  resetStyle: () => void;
  onOpenInCode: (path: string, line: number, column: number) => void;
  /** The Theme's own pictures, which an import can name. */
  pictures: readonly string[];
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
        [line! - 1]?.slice(column! - 1);
      if (
        !beginning?.startsWith(`<${message.tagName.toLowerCase()}`) &&
        // A package's component: the frame shows what it drew.
        !/^<(?:[A-Z]|\w+\.)/.test(beginning ?? "")
      ) {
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
        styleRules: message.styleRules ?? null,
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
              ownText: message.ownText ?? null,
              contents: message.contents,
            },
            styleRevision: message.styleRevision,
            styleRules: message.styleRules ?? null,
          }
        : current,
    );
  }, []);

  const clear = useCallback(() => {
    pendingStylesRef.current = {};
    setSelected(null);
  }, []);

  /** The selected element's file as it is now, once it has been read. */
  const current = useCallback(() => {
    const target = selectedRef.current;
    const before = target && inputRef.current.readSource(target.filePath);
    if (!target || before === undefined || before === null) return null;
    const hash = astroPreviewSourceHash(before);
    const held = heldElements(target.filePath, hash);
    if (!held) {
      toast.info("Reading this file. Try again in a moment.");
      return null;
    }
    return { target, before, hash, held };
  }, [heldElements]);

  /** Writes what an edit made of the file, and goes on with its elements. */
  const write = useCallback(
    (
      { target, before, hash }: NonNullable<ReturnType<typeof current>>,
      result: Readonly<{
        source: string;
        elements: readonly AstroElement[] | null;
        key: string | null;
      }>,
      label: string,
      shown: boolean,
    ): number | void => {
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
      return inputRef.current.commit({
        path: target.filePath,
        before,
        after: result.source,
        label: `${label} <${target.descriptor.tagName ?? "element"}>`,
        shown,
      });
    },
    [clear, queryClient, storefrontId, themeId],
  );

  const apply = useCallback(
    (edit: AstroElementEdit, shown = false): number | void => {
      const file = current();
      if (!file) return;
      const result = editAstroElement(
        file.before,
        file.held,
        file.target.key,
        edit,
      );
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
      return write(
        file,
        result,
        edit.type === "remove"
          ? "Delete"
          : edit.type === "move"
            ? "Move"
            : edit.type === "duplicate"
            ? "Duplicate"
            : edit.type === "text" || edit.type === "content"
              ? "Text ·"
              : edit.name === "class" || edit.name === "style"
                ? "Style ·"
                : `${edit.name} ·`,
        shown,
      );
    },
    [current, write],
  );

  const tailwind = useMemo(
    () => selected !== null && tailwindStylesReach(files, selected.filePath),
    [files, selected?.filePath, selected !== null],
  );
  const styleTarget = tailwind ? ("class" as const) : ("rule" as const);

  // What the frame was shown is for the width it was changed at.
  const { viewport } = input;
  const shownAtRef = useRef(viewport);
  useEffect(() => {
    if (shownAtRef.current === viewport) return;
    shownAtRef.current = viewport;
    if (selectedRef.current) inputRef.current.resetStyle();
  }, [viewport]);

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
      const file = current();
      if (!file) return;
      const { target, before, held } = file;
      const complete =
        Object.keys(styles).length > 0 &&
        Object.values(styles).every((value) => value !== "");
      const edit = {
        source: before,
        elements: held,
        key: target.key,
        path: target.filePath,
        files: inputRef.current.files,
        tier: inputRef.current.viewport,
        changes: styles,
        report: target.styleRules,
      };
      // A style is said once: where a rule of the element's own already
      // decides it, a class beside it would change nothing.
      if (styleTarget === "class" && !ownsDecidingStyle(edit)) {
        const attribute = findAstroElement(held, target.key)?.attributes.class;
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
      const result = editAstroElementStyle(edit);
      if (!result.ok) {
        // Nothing was written, so the canvas goes back to what the page says.
        inputRef.current.resetStyle();
        toast.warning(
          result.reason === "dynamic"
            ? "This element's class is set in code. Style it in Code."
            : result.reason === "important"
              ? `${result.by ?? "A rule"} sets this with !important. Change it in Code.`
              : result.reason === "not-found"
                ? "This element is no longer in the file. Select it again."
                : "This file's CSS could not be read. Edit it in Code.",
        );
        return;
      }
      return write(file, result, "Style ·", complete);
    },
    [apply, current, styleTarget, write],
  );

  const appliedStyles = useMemo(
    () =>
      selected?.styleRules && source !== undefined && elements && element
        ? appliedStyleSources(
            {
              source,
              elements,
              key: selected.key,
              path: selected.filePath,
              files,
              report: selected.styleRules,
            },
            // Tailwind's own rules are the classes the panel already lists.
            styleTarget === "class",
          )
        : [],
    [element, elements, files, selected, source, styleTarget],
  );
  const removeStyle = useCallback(
    (rule: AppliedStyleRule, property: string) => {
      const file = current();
      if (!file) return;
      const removal = removeAppliedDeclaration(
        {
          source: file.before,
          elements: file.held,
          key: file.target.key,
          path: file.target.filePath,
          files: inputRef.current.files.map((entry) => ({
            path: entry.path,
            content: inputRef.current.readSource(entry.path) ?? entry.content,
          })),
          report: file.target.styleRules,
        },
        rule,
        property,
      );
      if (!removal) {
        toast.warning("This rule has changed. Edit it in Code.");
        return;
      }
      inputRef.current.resetStyle();
      const { path, before, after, view } = removal;
      if (view) {
        write(file, { source: after, ...view }, "Style ·", false);
        return;
      }
      inputRef.current.commit({
        path,
        before,
        after,
        label: `Remove ${property}`,
        shown: false,
      });
    },
    [current, write],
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
  const { shown, onEditComputed, onOpenComputed } = useComputedTextEditing({
    selection: selected?.descriptor ?? null,
    readSource: input.readSource,
    commit: input.commit,
    onOpenInCode: input.onOpenInCode,
  });
  const selectedPath = selected?.filePath;
  const language = selected?.descriptor.language;
  const selectedKey = selected?.key;
  // A text given as a prop is written where the page's files use the
  // component: those between the page and this one.
  const { pagePath } = input;
  const fromProps = element !== null && readsComponentProps(element);
  // What the components around it are given is written there too; and for a
  // component's own use, in the file it is selected in.
  const isUse = element !== null && /^[A-Z]|\./.test(element.tag);
  const reads = element !== null;
  const users = useMemo(() => {
    if (!reads || !pagePath || !selectedPath) return [];
    const graph = importGraph(files);
    const between = [...graph.closure(pagePath)]
      .filter(
        (path) =>
          path !== selectedPath &&
          path.endsWith(".astro") &&
          graph.closure(path).has(selectedPath),
      )
      .concat(isUse ? [selectedPath] : []);
    // With one of them left out, a place could look like the only one.
    if (between.length > MAX_USERS) return null;
    return between.map((path) => ({ path, source: graph.byPath.get(path)! }));
  }, [files, isUse, pagePath, reads, selectedPath]);
  const readUsed = useQueries({
    queries: (users ?? []).map(({ path, source: text }) =>
      storefrontThemeQueries.astroUses(storefrontId, themeId, path, text),
    ),
    combine: readUses,
  });
  const uses = users ? readUsed : ("failed" as const);
  const lastComputedRef = useRef<{
    element: string;
    computed: ComputedText[];
  } | null>(null);
  const elementId = selected ? `${selected.filePath}:${selected.key}` : "";
  // What is read of the sources holds until one of them changes.
  const modules = useMemo<ModuleCache>(() => new Map(), [files]);
  const computed = useMemo(() => {
    if (!selectedPath || !element?.expressions) return [];
    // An edit changed a file: what was read of it stays until it is read
    // again. A write checks its place in the source itself.
    if (
      fromProps &&
      uses === "pending" &&
      lastComputedRef.current?.element === elementId
    ) {
      return lastComputedRef.current.computed;
    }
    const contents = new Map(files.map((file) => [file.path, file.content]));
    const found = astroComputedTexts({
      path: selectedPath,
      expressions: element.expressions,
      read: (from) => contents.get(from),
      uses: uses instanceof Map ? uses : undefined,
      shown,
      paths: [...contents.keys()],
      modules,
      language,
    });
    if (uses !== "pending") {
      lastComputedRef.current = { element: elementId, computed: found };
    }
    return found;
  }, [
    element,
    elementId,
    files,
    fromProps,
    language,
    modules,
    selectedPath,
    shown,
    uses,
  ]);
  const lastLevelsRef = useRef<{
    element: string;
    levels: ReturnType<typeof astroComponentLevels>;
    contents: ReadonlyMap<string, string>;
  } | null>(null);
  const levels = useMemo(() => {
    if (!selectedPath || !selectedKey) return [];
    // The same while an edited file is read again.
    if (!element || uses === "pending") {
      return lastLevelsRef.current?.element === elementId
        ? lastLevelsRef.current.levels
        : [];
    }
    const contents = new Map(files.map((file) => [file.path, file.content]));
    const found =
      uses instanceof Map
        ? astroComponentLevels({
            path: selectedPath,
            start: offsetOf(contents.get(selectedPath) ?? "", selectedKey),
            read: (from) => contents.get(from),
            uses,
            origins: originsOf(computed),
          })
        : [];
    lastLevelsRef.current = { element: elementId, levels: found, contents };
    return found;
  }, [computed, element, elementId, files, selectedKey, selectedPath, uses]);
  const { readSource } = input;
  const components = useComponentFieldEditing({
    levels,
    computed,
    readLevels: async () => {
      if (!selectedPath || !selectedKey || !users) return null;
      // Read for the source as it is now, and again if it changed meanwhile.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const paths = [selectedPath, ...users.map(({ path }) => path)];
        const sources = paths.map((path) => readSource(path));
        if (sources.some((text) => text === undefined)) return null;
        const [own, ...read] = await Promise.all([
          queryClient.fetchQuery(queryFor(selectedPath, sources[0]!)),
          ...users.map(({ path }, index) =>
            queryClient.fetchQuery(
              storefrontThemeQueries.astroUses(
                storefrontId,
                themeId,
                path,
                sources[index + 1]!,
              ),
            ),
          ),
        ]);
        if (paths.some((path, index) => readSource(path) !== sources[index])) {
          continue;
        }
        const target = findAstroElement(own.elements ?? [], selectedKey);
        if (!target) return null;
        const used = new Map(read.map((file) => [file.path, file.uses]));
        return astroComponentLevels({
          path: selectedPath,
          start: offsetOf(sources[0]!, selectedKey),
          read: readSource,
          uses: used,
          origins: originsOf(
            astroComputedTexts({
              path: selectedPath,
              expressions: target.expressions ?? [],
              read: readSource,
              uses: used,
              shown,
              paths: files.map(({ path }) => path),
              modules: new Map(),
              language,
            }),
          ),
        });
      }
      return null;
    },
    drawn: (path) => lastLevelsRef.current?.contents.get(path),
    readSource,
    commit: input.commit,
    onEditComputed,
    onOpenInCode: input.onOpenInCode,
    pictures: input.pictures,
  });
  // The files what is inside the selection is written in, and those that say
  // what their components are given.
  const contents = selected?.descriptor.contents;
  const contentPaths = useMemo(
    () => [
      ...new Set(
        (contents ?? []).flatMap(({ at }) => {
          const path = at.replace(/:\d+:\d+$/, "");
          return path.endsWith(".astro") ? [path] : [];
        }),
      ),
    ],
    [contents],
  );
  const contentSources = useMemo(
    () =>
      contentPaths.flatMap((path) => {
        const text = files.find((file) => file.path === path)?.content;
        return text === undefined ? [] : [{ path, source: text }];
      }),
    [contentPaths, files],
  );
  const contentElements = useQueries({
    queries: contentSources.map(({ path, source: text }) =>
      queryFor(path, text),
    ),
    combine: readElementsOf,
  });
  const contentUsers = useMemo(() => {
    if (!pagePath || contentPaths.length === 0) return [];
    const graph = importGraph(files);
    const between = [...graph.closure(pagePath)].filter((path) => {
      if (!path.endsWith(".astro")) return false;
      const reached = graph.closure(path);
      return contentPaths.some((held) => held !== path && reached.has(held));
    });
    if (between.length > MAX_USERS) return null;
    return between.map((path) => ({ path, source: graph.byPath.get(path)! }));
  }, [contentPaths, files, pagePath]);
  const contentUses = useQueries({
    queries: (contentUsers ?? []).map(({ path, source: text }) =>
      storefrontThemeQueries.astroUses(storefrontId, themeId, path, text),
    ),
    combine: readUses,
  });
  const onEditContent = useCallback<AstroContents["onEdit"]>(
    (path, key, shownElement, edit) => {
      const before = inputRef.current.readSource(path);
      const hash = before === undefined ? "" : astroPreviewSourceHash(before);
      const held = heldElements(path, hash);
      if (before === undefined || !held) {
        toast.info("Reading this file. Try again in a moment.");
        return;
      }
      const result = isSameElement(
        shownElement,
        findAstroElement(held, key),
        edit,
      )
        ? editAstroElement(before, held, key, edit)
        : null;
      if (!result?.ok) {
        toast.warning("This content has changed. Select it again.");
        return;
      }
      if (result.source === before) return;
      if (result.elements) {
        const { elements: next } = result;
        const nextHash = astroPreviewSourceHash(result.source);
        queryClient.setQueryData(
          storefrontThemeQueries.astroElementsKey(
            storefrontId,
            themeId,
            path,
            nextHash,
          ),
          { elements: [...next], unavailable: null },
        );
        successorsRef.current.set(`${path}:${hash}`, nextHash);
        // The selection may stand below it in the same file.
        setSelected((current) => {
          if (current?.filePath !== path) return current;
          const index = held.findIndex((entry) => entry.key === current.key);
          const moved = next[index]?.key;
          return !moved || moved === current.key
            ? current
            : {
                ...current,
                key: moved,
                descriptor: {
                  ...current.descriptor,
                  sourceLocation: `${path}:${moved}`,
                },
              };
        });
      }
      inputRef.current.commit({
        path,
        before,
        after: result.source,
        label: `${edit.type === "attribute" ? edit.name : "Text"} · <${shownElement.tag}>`,
        shown: false,
      });
    },
    [heldElements, queryClient, storefrontId, themeId],
  );
  const astroContents = useMemo<AstroContents>(
    () => ({
      keyOf: ({ at, version }) =>
        version ? followed(at.replace(/:\d+:\d+$/, ""), at, version) : null,
      elementsOf: (path) =>
        contentElements[
          contentSources.findIndex((entry) => entry.path === path)
        ] ?? null,
      uses:
        contentUsers && contentUses instanceof Map ? contentUses : undefined,
      onEdit: onEditContent,
    }),
    [
      contentElements,
      contentSources,
      contentUsers,
      contentUses,
      followed,
      onEditContent,
    ],
  );
  const contentEntries = useSelectionContents({
    contents,
    language,
    files,
    readSource: input.readSource,
    commit: input.commit,
    onOpenInCode: input.onOpenInCode,
    astro: astroContents,
  });
  const origins = useMemo(
    () => itemOrigins(element, selectedPath, computed, contentEntries),
    [computed, contentEntries, element, selectedPath],
  );
  const usePath = itemUsePath(origins, selectedPath);
  const useSource = usePath
    ? files.find((file) => file.path === usePath)?.content
    : undefined;
  const useElements =
    useQuery({
      ...queryFor(usePath ?? "", useSource ?? ""),
      enabled: usePath !== null && useSource !== undefined,
    }).data?.elements ?? null;
  const itemElementsOf = useCallback(
    (path: string): readonly AstroElement[] | null => {
      if (path === selectedPath) return elements;
      if (path === usePath) return useElements;
      const text = path.endsWith(".astro")
        ? undefined
        : inputRef.current.readSource(path);
      return text === undefined ? null : readComponentElements(text);
    },
    [elements, selectedPath, useElements, usePath],
  );
  const items = useSourceItems({
    path: selectedPath,
    key: selectedKey,
    origins,
    uses: astroContents.uses,
    language,
    files,
    elementsOf: itemElementsOf,
    readSource: input.readSource,
    commit: input.commit,
    onMoved: (path, key) => {
      if (key === null) {
        clear();
        inputRef.current.onDeselected();
        return;
      }
      setSelected((held) =>
        held?.filePath === path
          ? {
              ...held,
              key,
              descriptor: {
                ...held.descriptor,
                sourceLocation: `${path}:${key}`,
              },
            }
          : held,
      );
    },
  });
  const canDuplicate = useMemo(
    () =>
      element !== null &&
      source !== undefined &&
      copyOfElement(source, elements ?? [], element) !== null,
    [element, elements, source],
  );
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
            appliedStyles,
            onRemoveStyle: removeStyle,
            onEdit: (edit) => void apply(edit),
            computed,
            onEditComputed,
            onOpenComputed,
            components,
            contents: contentEntries,
            items,
            canDuplicate,
            onPreviewStyle: previewStyle,
            onUpdateStyle: updateStyle,
            onOpenInCode: openInCode,
          }
        : null,
    [
      appliedStyles,
      apply,
      canDuplicate,
      components,
      computed,
      contentEntries,
      items,
      onEditComputed,
      onOpenComputed,
      element,
      meta,
      openInCode,
      previewStyle,
      removeStyle,
      selected,
      styleTarget,
      unavailable,
      updateStyle,
    ],
  );

  return { inspector, select, refresh, clear };
}
