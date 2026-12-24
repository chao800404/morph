/**
 * Reads and changes the rules of one stylesheet's source, in place.
 *
 * The Style panel writes a site's own CSS where the site has no Tailwind. An
 * edit replaces, adds or takes out one declaration; every other character of
 * the author's CSS stays. Text css-tree cannot read without an error answers
 * null, and nothing is written into it.
 */
import parseCss from "css-tree/parser";

export type CssDeclarationSource = Readonly<{
  property: string;
  value: string;
  important: boolean;
  start: number;
  /** After its `;` when it has one. */
  end: number;
  valueStart: number;
  valueEnd: number;
}>;

export type CssRuleSource = Readonly<{
  /** As the author wrote it, white space collapsed. */
  selector: string;
  /** The conditions of every `@media` around it, or null. */
  media: string | null;
  /** Inside `@supports`, `@layer`, `@container` or another rule. */
  conditional: boolean;
  start: number;
  end: number;
  /** Inside its braces. */
  bodyStart: number;
  bodyEnd: number;
  declarations: readonly CssDeclarationSource[];
}>;

type Loc = { start: { offset: number }; end: { offset: number } };
type Node = {
  type: string;
  loc?: Loc | null;
  name?: string;
  property?: string;
  important?: boolean | string;
  value?: Node;
  prelude?: Node | null;
  block?: Node | null;
  children?: Iterable<Node>;
};

const collapse = (text: string) => text.trim().replace(/\s+/g, " ");

/** A media condition or a selector, in one spelling. */
export const normalizedCss = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s*([>~+,:()])\s*/g, "$1")
    .trim();

export function readCssRules(css: string): CssRuleSource[] | null {
  let failed = false;
  let root: Node;
  try {
    root = parseCss(css, {
      positions: true,
      parseValue: false,
      parseCustomProperty: false,
      parseRulePrelude: false,
      parseAtrulePrelude: false,
      onParseError: () => {
        failed = true;
      },
    }) as unknown as Node;
  } catch {
    return null;
  }
  if (failed) return null;
  const rules: CssRuleSource[] = [];
  const visit = (node: Node, media: string | null, conditional: boolean) => {
    for (const child of node.children ?? []) {
      if (child.type === "Atrule" && child.block?.loc) {
        const name = child.name?.toLowerCase();
        if (/keyframes$/.test(name ?? "") || name === "font-face") continue;
        const prelude = child.prelude?.loc
          ? collapse(
              css.slice(
                child.prelude.loc.start.offset,
                child.prelude.loc.end.offset,
              ),
            )
          : "";
        visit(
          child.block,
          name === "media"
            ? media
              ? `${media} and ${prelude}`
              : prelude
            : media,
          conditional || name !== "media",
        );
        continue;
      }
      if (
        child.type !== "Rule" ||
        !child.loc ||
        !child.prelude?.loc ||
        !child.block?.loc
      ) {
        continue;
      }
      const declarations: CssDeclarationSource[] = [];
      for (const entry of child.block.children ?? []) {
        if (entry.type !== "Declaration" || !entry.loc || !entry.value?.loc) {
          continue;
        }
        const start = entry.loc.start.offset;
        const ends = css.slice(0, entry.loc.end.offset).trimEnd().length;
        const written = /^\s*;/.exec(css.slice(ends));
        let valueStart = entry.value.loc.start.offset;
        let valueEnd = entry.value.loc.end.offset;
        while (valueStart < valueEnd && /\s/.test(css[valueStart]!))
          valueStart += 1;
        while (valueEnd > valueStart && /\s/.test(css[valueEnd - 1]!))
          valueEnd -= 1;
        declarations.push({
          property: entry.property!.startsWith("--")
            ? entry.property!
            : entry.property!.toLowerCase(),
          value: css.slice(valueStart, valueEnd),
          important: Boolean(entry.important),
          start,
          end: ends + (written?.[0].length ?? 0),
          valueStart,
          valueEnd,
        });
      }
      rules.push({
        selector: collapse(
          css.slice(
            child.prelude.loc.start.offset,
            child.prelude.loc.end.offset,
          ),
        ),
        media,
        conditional,
        start: child.loc.start.offset,
        end: child.loc.end.offset,
        bodyStart: child.block.loc.start.offset + 1,
        bodyEnd: child.block.loc.end.offset - 1,
        declarations,
      });
      visit(child.block, media, true);
    }
  };
  visit(root, null, false);
  return rules;
}

// -------------------------------------------------------------- properties

const SIDES = ["top", "right", "bottom", "left"];
const sides = (prefix: string, suffix = "") =>
  SIDES.map((side) => `${prefix}-${side}${suffix}`);
const BORDER_PARTS = ["width", "style", "color"];

/** What a shorthand sets, for those the Style panel writes or meets. */
const LONGHANDS: Readonly<Record<string, readonly string[]>> = {
  margin: [
    ...sides("margin"),
    "margin-inline",
    "margin-block",
    "margin-inline-start",
    "margin-inline-end",
    "margin-block-start",
    "margin-block-end",
  ],
  "margin-inline": ["margin-left", "margin-right"],
  "margin-block": ["margin-top", "margin-bottom"],
  padding: [
    ...sides("padding"),
    "padding-inline",
    "padding-block",
    "padding-inline-start",
    "padding-inline-end",
    "padding-block-start",
    "padding-block-end",
  ],
  "padding-inline": ["padding-left", "padding-right"],
  "padding-block": ["padding-top", "padding-bottom"],
  inset: [...SIDES, "inset-inline", "inset-block"],
  "inset-inline": ["left", "right"],
  "inset-block": ["top", "bottom"],
  border: [
    ...sides("border"),
    ...BORDER_PARTS.map((part) => `border-${part}`),
    ...BORDER_PARTS.flatMap((part) => sides("border", `-${part}`)),
    "border-image",
  ],
  ...Object.fromEntries(
    BORDER_PARTS.map((part) => [`border-${part}`, sides("border", `-${part}`)]),
  ),
  ...Object.fromEntries(
    SIDES.map((side) => [
      `border-${side}`,
      BORDER_PARTS.map((part) => `border-${side}-${part}`),
    ]),
  ),
  "border-radius": [
    "border-top-left-radius",
    "border-top-right-radius",
    "border-bottom-right-radius",
    "border-bottom-left-radius",
  ],
  background: [
    "background-color",
    "background-image",
    "background-position",
    "background-size",
    "background-repeat",
    "background-attachment",
    "background-origin",
    "background-clip",
  ],
  font: [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-stretch",
    "font-variant",
    "line-height",
  ],
  "text-decoration": [
    "text-decoration-line",
    "text-decoration-style",
    "text-decoration-color",
    "text-decoration-thickness",
  ],
  flex: ["flex-grow", "flex-shrink", "flex-basis"],
  "flex-flow": ["flex-direction", "flex-wrap"],
  gap: ["row-gap", "column-gap"],
  "place-items": ["align-items", "justify-items"],
  "place-content": ["align-content", "justify-content"],
  "place-self": ["align-self", "justify-self"],
  overflow: ["overflow-x", "overflow-y"],
  outline: ["outline-width", "outline-style", "outline-color"],
  "grid-area": ["grid-row", "grid-column"],
  "grid-template": [
    "grid-template-columns",
    "grid-template-rows",
    "grid-template-areas",
  ],
};

/** Whether setting `property` sets `other` too, or is it. */
export const cssPropertyCovers = (property: string, other: string): boolean =>
  property === other ||
  property === "all" ||
  (LONGHANDS[property]?.includes(other) ?? false);

/** Whether a declaration of one can decide part of the other. */
export const cssPropertiesMeet = (one: string, other: string): boolean =>
  cssPropertyCovers(one, other) ||
  cssPropertyCovers(other, one) ||
  (LONGHANDS[one]?.some((name) => LONGHANDS[other]?.includes(name)) ?? false);

// ----------------------------------------------------------------- editing

const cut = (css: string, start: number, end: number, text = "") =>
  css.slice(0, start) + text + css.slice(end);

/** Takes `start..end` out, and the line with it when nothing else is on it. */
function withoutRange(css: string, start: number, end: number): string {
  const lineStart = css.lastIndexOf("\n", start - 1) + 1;
  const newline = css.indexOf("\n", end);
  const before = css.slice(lineStart, start);
  if (before.trim() === "" && newline >= 0) {
    if (css.slice(end, newline).trim() === "") {
      return cut(css, lineStart, newline + 1);
    }
  }
  // On a line with others: the white space before it goes with it.
  return cut(css, start - (/[ \t]*$/.exec(before)?.[0].length ?? 0), end);
}

/** Where a rule stands, to find it again after an edit before it. */
const sameRule = (one: CssRuleSource, other: CssRuleSource) =>
  one.selector === other.selector &&
  one.media === other.media &&
  one.conditional === other.conditional;

/**
 * `css` with `property` of the rule at `index` set to `value`, or taken out
 * for null. What the rule says of the property once is what it says after:
 * a declaration it replaces, or that would undo it, goes.
 */
export function setCssDeclaration(
  css: string,
  index: number,
  property: string,
  value: string | null,
): string | null {
  const rule = readCssRules(css)?.[index];
  if (!rule) return null;
  const { declarations } = rule;
  const own = declarations.filter((entry) => entry.property === property);
  const within = declarations.filter(
    (entry) =>
      entry.property !== property &&
      cssPropertyCovers(property, entry.property),
  );
  const last = own.at(-1);
  if (value !== null && last && within.length === 0) {
    const undone = declarations
      .slice(declarations.indexOf(last) + 1)
      .some((entry) => cssPropertyCovers(entry.property, property));
    if (!undone) return cut(css, last.valueStart, last.valueEnd, value);
  }
  let next = css;
  for (const entry of [...own, ...within].sort((a, b) => b.start - a.start)) {
    next = withoutRange(next, entry.start, entry.end);
  }
  const rules = readCssRules(next);
  const left = rules?.[index];
  if (!left || !sameRule(left, rule)) return null;
  if (value === null) {
    return next.slice(left.bodyStart, left.bodyEnd).trim() === ""
      ? withoutRange(next, ...aloneInMedia(next, left))
      : next;
  }
  return insertDeclaration(next, left, `${property}: ${value};`);
}

/** A rule with every `@media` it stands alone in. */
function aloneInMedia(css: string, rule: CssRuleSource): [number, number] {
  let { start, end } = rule;
  while (rule.media !== null && !rule.conditional) {
    const open = /@media\b[^{};@]*\{\s*$/.exec(css.slice(0, start));
    const close = /^\s*\}/.exec(css.slice(end));
    if (!open || !close) break;
    start = open.index;
    end += close[0].length;
  }
  return [start, end];
}

function insertDeclaration(
  css: string,
  rule: CssRuleSource,
  text: string,
): string {
  const body = css.slice(rule.bodyStart, rule.bodyEnd);
  const last = rule.declarations.at(-1);
  // Past nested rules, which stand after the declarations.
  const at = last ? last.end : rule.bodyStart;
  const closed = !last || css[last.end - 1] === ";" ? "" : ";";
  if (!body.includes("\n")) {
    const spaced = last ? `${closed} ${text}` : ` ${text}`;
    const after = css.slice(at, rule.bodyEnd);
    return cut(css, at, at, spaced + (after === "" ? " " : ""));
  }
  const lineOf = (offset: number) =>
    /^[ \t]*/.exec(css.slice(css.lastIndexOf("\n", offset - 1) + 1))![0];
  const indent = last ? lineOf(last.start) : `${lineOf(rule.start)}  `;
  return cut(css, at, at, `${closed}\n${indent}${text}`);
}

export type NewCssRule = Readonly<{
  selector: string;
  media: string | null;
  declarations: readonly Readonly<{ property: string; value: string }>[];
}>;

/**
 * `css` with a new rule, before the rule at `before` (or the `@media` that
 * holds it), or at the end.
 */
export function addCssRule(
  css: string,
  rule: NewCssRule,
  before: number | null,
): string | null {
  const rules = readCssRules(css);
  if (!rules) return null;
  const anchor = before === null ? undefined : rules[before];
  const indentOf = (offset: number) => {
    const line = css.slice(css.lastIndexOf("\n", offset - 1) + 1, offset);
    return line.trim() === "" ? line : "";
  };
  const sample = rules.find((entry) => !entry.media && !entry.conditional);
  const indent = sample
    ? indentOf(sample.start)
    : (/\n([ \t]+)\S/.exec(css)?.[1] ?? "");
  const lines = rule.declarations.map(
    ({ property, value }) => `${property}: ${value};`,
  );
  const block = (pad: string) =>
    `${pad}${rule.selector} {\n${lines
      .map((line) => `${pad}  ${line}\n`)
      .join("")}${pad}}\n`;
  const text = rule.media
    ? `${indent}@media ${rule.media} {\n${block(`${indent}  `)}${indent}}\n`
    : block(indent);
  if (anchor) {
    let start = anchor.start;
    if (anchor.media || anchor.conditional) {
      // The at-rule around it, at the top of the sheet.
      const outer = topLevelStart(css, anchor.start);
      if (outer === null) return null;
      start = outer;
    }
    const lineStart = css.lastIndexOf("\n", start - 1) + 1;
    const own = css.slice(lineStart, start).trim() === "";
    return own
      ? cut(css, lineStart, lineStart, text)
      : cut(css, start, start, `\n${text}`);
  }
  // At the end, before the line the closing tag stands on.
  const kept = css.replace(/\s+$/, "");
  const tail = css.slice(kept.length);
  const lastLine = /\n([ \t]*)$/.exec(tail)?.[1] ?? "";
  return `${kept}\n${text}${lastLine}`;
}

/** Where the top-level statement holding `offset` begins. */
function topLevelStart(css: string, offset: number): number | null {
  try {
    const root = parseCss(css, {
      positions: true,
      parseValue: false,
      parseRulePrelude: false,
      parseAtrulePrelude: false,
    }) as unknown as Node;
    for (const node of root.children ?? []) {
      if (
        node.loc &&
        node.loc.start.offset <= offset &&
        node.loc.end.offset > offset
      ) {
        return node.loc.start.offset;
      }
    }
  } catch {
    // Unreadable: no place in it is named.
  }
  return null;
}
