import { useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";

import {
  appliedStyleSources,
  removeAppliedDeclaration,
  type AppliedStyleSource,
} from "@/lib/storefront/ast/applied-style-source";
import { tailwindStylesReach } from "@/lib/storefront/ast/astro-element-source";
import type { StyleTier } from "@/lib/storefront/ast/astro-element-style";
import {
  editSheetElementStyle,
  siteStyleSheet,
  type SheetStyleResult,
  type SheetStyleTarget,
} from "@/lib/storefront/ast/sheet-element-style";
import type { AppliedStyleRule } from "@/lib/storefront/editor/preview-style-rules";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";

type SourceFile = Readonly<{ path: string; content: string }>;

export type ComponentCssRules = Readonly<{
  appliedStyles: readonly AppliedStyleSource[];
  onRemoveStyle: (rule: AppliedStyleRule, property: string) => void;
}>;

/**
 * Design's styling of a component on a site without Tailwind: its styles are
 * rules in the site's stylesheet, where a class would mean nothing.
 */
export function useComponentCssRules(input: {
  /** False for a framework whose elements are edited another way. */
  enabled: boolean;
  files: readonly SourceFile[];
  selection: EditorSelectionDescriptor | null;
  viewport: StyleTier;
  /** The editor's own text of a file, where it holds one. */
  readSource: (path: string) => string | undefined;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
  resetStyle: () => void;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  const { enabled, files, selection } = input;

  /** The stylesheet a component's rules go to; null where classes style it. */
  const sheetFor = useCallback(
    (path: string): string | null =>
      !enabled || !/\.[jt]sx$/.test(path) || tailwindStylesReach(files, path)
        ? null
        : siteStyleSheet(files, path),
    [enabled, files],
  );

  const targetOf = useCallback(
    (path: string, classes: readonly string[]): SheetStyleTarget | null => {
      const sheet = sheetFor(path);
      if (!sheet) return null;
      const { files, readSource, selection } = inputRef.current;
      return {
        sheet,
        path,
        classes,
        files: files.map((file) => ({
          path: file.path,
          content: readSource(file.path) ?? file.content,
        })),
        report: selection?.sourceLocation?.startsWith(`${path}:`)
          ? (selection.styleRules ?? null)
          : null,
      };
    },
    [sheetFor],
  );

  /** What a style change makes of the stylesheet, for the classes it has. */
  const edit = useCallback(
    (
      path: string,
      classes: readonly string[],
      changes: Readonly<Record<string, string>>,
    ): SheetStyleResult => {
      const target = targetOf(path, classes);
      return target
        ? editSheetElementStyle({
            ...target,
            tag: inputRef.current.selection?.tagName?.toLowerCase() ?? "div",
            tier: inputRef.current.viewport,
            changes,
          })
        : { ok: false, reason: "unreadable" };
    },
    [targetOf],
  );

  const selected = useMemo(() => {
    const path = selection?.sourceLocation?.replace(/:\d+:\d+$/, "");
    if (!path || !selection?.styleRules) return null;
    return {
      path,
      classes: selection.className.split(/\s+/).filter(Boolean),
    };
  }, [selection]);

  const onRemoveStyle = useCallback(
    (rule: AppliedStyleRule, property: string) => {
      const target = selected && targetOf(selected.path, selected.classes);
      const removal =
        target && removeAppliedDeclaration(target, rule, property);
      if (!removal) {
        toast.warning("This rule has changed. Edit it in Code.");
        return;
      }
      inputRef.current.resetStyle();
      inputRef.current.commit({
        path: removal.path,
        before: removal.before,
        after: removal.after,
        label: `Remove ${property}`,
        shown: false,
      });
    },
    [selected, targetOf],
  );

  const selectedRules = useMemo<ComponentCssRules | null>(() => {
    // `files` is what the target is read from.
    void files;
    const target = selected && targetOf(selected.path, selected.classes);
    return target
      ? { appliedStyles: appliedStyleSources(target), onRemoveStyle }
      : null;
  }, [files, onRemoveStyle, selected, targetOf]);

  return { sheetFor, edit, selected: selectedRules };
}
