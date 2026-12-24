/**
 * Where each style of an element of an `.astro` file is written.
 *
 * The page names the rules its browser matched; each is looked for in the
 * Theme's own files, so the Style panel can say which one decides, open it in
 * Code, and take a declaration out of it.
 */
import {
  compareSpecificity,
  outranksContender,
  selectorSpecificity,
  styleContenders,
  withoutAstroScope,
  type AppliedStyleRule,
  type StyleContender,
} from "../editor/style-cascade";
import {
  replaceInAstroSource,
  type AstroElement,
} from "./astro-element-source";
import {
  isOwnAppliedRule,
  sameMedia,
  styleBlocks,
  unwrappedSelector,
  type AstroStyleTarget,
} from "./astro-element-style";
import {
  cssPropertyCovers,
  normalizedCss,
  readCssRules,
  setCssDeclaration,
  type CssRuleSource,
} from "./css-rule-source";

export type AppliedStyleDeclaration = Readonly<{
  property: string;
  value: string;
  important: boolean;
  /** The selector that says it instead, or null where this one counts. */
  overriddenBy: string | null;
  /** Whether the panel offers to take it out. */
  removable: boolean;
}>;

export type AppliedStyleSource = Readonly<{
  rule: AppliedStyleRule;
  selector: string;
  /** For the selected element alone. */
  own: boolean;
  /** The Theme file it is in, or null for one that is not the site's. */
  path: string | null;
  /** Counted from 1; null when it is not found in the file. */
  line: number | null;
  column: number | null;
  declarations: readonly AppliedStyleDeclaration[];
}>;

type SourceFile = Readonly<{ path: string; content: string }>;

/** The CSS of a file, and where in the file each piece begins. */
type Sheet = Readonly<{
  start: number;
  end: number;
  /** The view's element, for a `<style>` of the selected element's file. */
  block: AstroElement | null;
}>;

function sheetsOf(
  file: SourceFile,
  view: readonly AstroElement[] | null,
): Sheet[] {
  if (/\.css$/i.test(file.path)) {
    return [{ start: 0, end: file.content.length, block: null }];
  }
  if (view) {
    return styleBlocks(file.content, view).map((block) => ({
      start: block.start,
      end: block.end,
      block: block.element,
    }));
  }
  return [
    ...file.content.matchAll(/(<style\b[^>]*>)([\s\S]*?)<\/style\s*>/gi),
  ].map((match) => {
    const start = match.index + match[1]!.length;
    return { start, end: start + match[2]!.length, block: null };
  });
}

type Located = Readonly<{
  file: SourceFile;
  sheet: Sheet;
  index: number;
  rule: CssRuleSource;
}>;

const fileOf = (
  rule: AppliedStyleRule,
  files: readonly SourceFile[],
): SourceFile | null => {
  const address = rule.source?.replace(/[?#].*$/, "");
  if (!address) return null;
  return (
    files
      .filter((file) => address.endsWith(`/${file.path}`))
      .sort((one, other) => other.path.length - one.path.length)[0] ?? null
  );
};

/** The rule's place in the Theme; null unless there is exactly one. */
function locate(
  rule: AppliedStyleRule,
  target: AstroStyleTarget,
): Located | null {
  const file = fileOf(rule, target.files);
  if (!file) return null;
  const content = file.path === target.path ? target.source : file.content;
  const named = new Set(
    rule.selectors.map((entry) => normalizedCss(withoutAstroScope(entry))),
  );
  const found = sheetsOf(
    { path: file.path, content },
    file.path === target.path ? target.elements : null,
  ).flatMap((sheet) =>
    (readCssRules(content.slice(sheet.start, sheet.end)) ?? []).flatMap(
      (entry, index) =>
        sameMedia(entry.media, rule.media) &&
        entry.selector
          .split(/,(?![^(]*\))/)
          .some((one) =>
            named.has(normalizedCss(unwrappedSelector(one).selector)),
          ) &&
        rule.declarations.some((declaration) =>
          entry.declarations.some((written) => says(written, declaration)),
        )
          ? [{ file: { path: file.path, content }, sheet, index, rule: entry }]
          : [],
    ),
  );
  return found.length === 1 ? found[0]! : null;
}

/** Whether what is written is what the browser says, as one or in parts. */
const says = (written: { property: string }, said: { property: string }) =>
  cssPropertyCovers(written.property, said.property) ||
  cssPropertyCovers(said.property, written.property);

/** Whether a class of the element's says it; a utility, if no file does. */
const isUtility = (selector: string, classes: readonly string[]) => {
  const name = /^\.((?:\\.|[\w-])+)(?::[\w-]+)?$/.exec(selector)?.[1];
  return name !== undefined && classes.includes(name.replace(/\\(.)/g, "$1"));
};

/** The rules that style the element now, the strongest first. */
export function appliedStyleSources(
  target: AstroStyleTarget,
  /** Leaves out what no file of the site says, as Tailwind's own rules. */
  writtenOnly = false,
): AppliedStyleSource[] {
  const { report } = target;
  if (!report) return [];
  const element = target.elements.find((entry) => entry.key === target.key);
  const classes =
    element?.attributes.class.state === "literal"
      ? element.attributes.class.value.split(/\s+/).filter(Boolean)
      : [];
  const places = new Map(
    report.rules
      .filter((rule) => rule.active)
      .map((rule) => [rule, locate(rule, target)]),
  );
  return report.rules
    .flatMap((rule, index) => {
      if (!rule.active) return [];
      const selector = rule.selectors
        .filter((entry) => !/:(?:hover|active|focus)/.test(entry))
        .map((entry) => ({ entry, weight: selectorSpecificity(entry) }))
        .filter((entry) => entry.weight !== null)
        .sort((one, other) =>
          compareSpecificity(other.weight!, one.weight!),
        )[0];
      return selector ? [{ rule, index, ...selector }] : [];
    })
    .sort((one, other) => {
      const place = (layer: number | null) => layer ?? Number.MAX_SAFE_INTEGER;
      return (
        place(other.rule.layer) - place(one.rule.layer) ||
        compareSpecificity(other.weight!, one.weight!) ||
        other.index - one.index
      );
    })
    .flatMap(({ rule, entry }) => {
      const located = places.get(rule) ?? null;
      if (writtenOnly && !located) return [];
      const own = isOwnAppliedRule(target, rule);
      const from = located ? located.sheet.start + located.rule.start : null;
      const before = located?.file.content.slice(0, from!).split("\n");
      return [
        {
          rule,
          selector: withoutAstroScope(entry),
          own,
          path: fileOf(rule, target.files)?.path ?? null,
          line: before?.length ?? null,
          column: before ? before.at(-1)!.length + 1 : null,
          declarations: rule.declarations.map((declaration) => {
            const contenders = styleContenders(report, declaration.property);
            const mine = contenders.find((other) => other.rule === rule);
            const by = mine
              ? contenders.find(
                  (other) =>
                    outranksContender(other, mine) &&
                    cssPropertyCovers(other.property, declaration.property),
                )
              : undefined;
            const covers = (other: StyleContender) =>
              mine !== undefined &&
              other.rule !== rule &&
              outranksContender(mine, other) &&
              (isOwnAppliedRule(target, other.rule) ||
                (!places.get(other.rule) &&
                  isUtility(other.selector, classes)));
            return {
              ...declaration,
              overriddenBy: by
                ? [withoutAstroScope(by.selector), by.rule.media]
                    .filter(Boolean)
                    .join(" ")
                : null,
              removable:
                located !== null && (own || (!by && contenders.some(covers))),
            };
          }),
        },
      ];
    });
}

/**
 * What the deciding rule says of `property`: its value as written, or "" where
 * a shorthand says it. Undefined where no rule does.
 */
export function decidingStyleValue(
  styles: readonly AppliedStyleSource[],
  property: string,
): string | undefined {
  // The strongest is first here, and last in a page's own order.
  const rules = styles.map((style) => style.rule).reverse();
  const deciding = styleContenders({ width: 0, rules }, property)[0];
  return deciding && (deciding.property === property ? deciding.value : "");
}

export type AppliedStyleRemoval = Readonly<{
  path: string;
  before: string;
  after: string;
  /** The selected element's file, when it is the one that changed. */
  elements: readonly AstroElement[] | null;
  key: string;
}>;

/** Takes one declaration of a rule out of the file it is in. */
export function removeAppliedDeclaration(
  target: AstroStyleTarget,
  rule: AppliedStyleRule,
  property: string,
): AppliedStyleRemoval | null {
  const located = locate(rule, target);
  if (!located) return null;
  const { file, sheet, index } = located;
  let css = file.content.slice(sheet.start, sheet.end);
  const count = readCssRules(css)!.length;
  for (const name of new Set(
    located.rule.declarations
      .filter((entry) => says(entry, { property }))
      .map((entry) => entry.property),
  )) {
    // Taken out with what it held.
    if (readCssRules(css)?.length !== count) break;
    const next: string | null = setCssDeclaration(css, index, name, null);
    if (next === null) return null;
    css = next;
  }
  if (file.path !== target.path || !sheet.block) {
    return {
      path: file.path,
      before: file.content,
      after:
        file.content.slice(0, sheet.start) +
        css +
        file.content.slice(sheet.end),
      elements: null,
      key: target.key,
    };
  }
  const at = target.elements.findIndex((entry) => entry.key === target.key);
  const written = replaceInAstroSource(
    target.source,
    target.elements,
    sheet.block,
    { start: sheet.start, end: sheet.end, text: css },
  );
  return {
    path: file.path,
    before: file.content,
    after: written.source,
    elements: written.elements,
    key: written.elements[at]!.key,
  };
}
