/**
 * Writes a style of one element of a component (`.tsx`) as the site's own CSS.
 *
 * For a TanStack Start site without Tailwind. The rule goes into the
 * stylesheet the site already has, for a class only this element has; which
 * rule that is, and how it comes to count, is as for an `.astro` file
 * (`astro-element-style.ts`). The class is added to the component by whoever
 * writes its `className`, and says nothing until then.
 */
import type { AppliedStyleReport } from "../editor/style-cascade";
import {
  cssName,
  isOwnRule,
  newClassName,
  ownClassesIn,
  placeDeclaration,
  type StyleTier,
} from "./astro-element-style";
import { importGraph, startRootRoutes } from "./astro-element-source";
import { readCssRules } from "./css-rule-source";

type SourceFile = Readonly<{ path: string; content: string }>;

export type SheetStyleTarget = Readonly<{
  /** The stylesheet a rule goes to when the element has none of its own. */
  sheet: string;
  /** The component's file. */
  path: string;
  files: readonly SourceFile[];
  /** What the element's `className` says. */
  classes: readonly string[];
  report: AppliedStyleReport | null;
}>;

export type SheetStyleResult =
  | Readonly<{
      ok: true;
      sheet: string;
      before: string;
      after: string;
      /** The class the element needs for the rule, when it is a new one. */
      addClass: string | null;
    }>
  | Readonly<{ ok: false; reason: "important" | "unreadable"; by?: string }>;

/** A stylesheet whose class names are those the markup says. */
const isPlainSheet = (path: string) =>
  path.endsWith(".css") && !path.endsWith(".module.css");

/**
 * The site's own stylesheet for the page: the last one its root route brings
 * in, or else the component's. Null where there is none.
 */
export function siteStyleSheet(
  files: readonly SourceFile[],
  path: string,
): string | null {
  const { byPath, importsOf, closure } = importGraph(files);
  const roots = startRootRoutes(byPath);
  return (
    roots.flatMap(importsOf).filter(isPlainSheet).at(-1) ??
    [...roots, path]
      .flatMap((from) => [...closure(from)])
      .filter(isPlainSheet)
      .at(-1) ??
    null
  );
}

/** The stylesheet to edit for the element, and its classes for it there. */
export function ownClassesInSheets({
  path,
  files,
  classes,
}: Pick<SheetStyleTarget, "path" | "files" | "classes">): readonly string[] {
  const source = files.find((file) => file.path === path)?.content ?? "";
  // A stylesheet is the whole site's, so another file's element counts too.
  return ownClassesIn({ source, path, files }, classes).aloneEverywhere;
}

/** Changes an element's styles in the site's stylesheet. */
export function editSheetElementStyle(
  edit: SheetStyleTarget &
    Readonly<{
      tag: string;
      tier: StyleTier;
      /** By CSS property; an empty value takes the property away. */
      changes: Readonly<Record<string, string>>;
    }>,
): SheetStyleResult {
  const own = ownClassesInSheets(edit);
  const holding = edit.files
    .filter(
      (file) =>
        isPlainSheet(file.path) &&
        readCssRules(file.content)?.some((rule) => isOwnRule(rule, own)),
    )
    .at(-1);
  const sheet = holding ?? edit.files.find((file) => file.path === edit.sheet);
  if (!sheet) return { ok: false, reason: "unreadable" };
  const changes = Object.entries(edit.changes);
  const unchanged = {
    ok: true,
    sheet: sheet.path,
    before: sheet.content,
    after: sheet.content,
    addClass: null,
  } as const;
  if (!holding && changes.every(([, value]) => value.trim() === "")) {
    return unchanged;
  }
  const addClass = holding
    ? null
    : newClassName(edit.path, edit.tag, edit.files);
  let css = sheet.content;
  for (const [property, value] of changes) {
    const placed = placeDeclaration(css, cssName(property), value, {
      classes: addClass ? [addClass] : own,
      scoped: false,
      path: sheet.path,
      tier: edit.tier,
      report: edit.report,
    });
    if (!placed.ok) return placed;
    css = placed.css;
  }
  return { ...unchanged, after: css, addClass };
}
