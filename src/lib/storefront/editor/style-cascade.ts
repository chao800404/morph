/**
 * Which rule decides a property of the element selected on the canvas.
 *
 * The page reports the rules its browser matched (`appliedStyleRules`); the
 * order between them is worked out here, as the cascade has it, so the Style
 * panel can write a rule that takes effect and say which one does.
 */
import parseCss from "css-tree/parser";

import { cssPropertiesMeet } from "../ast/css-rule-source";
import type {
  AppliedStyleReport,
  AppliedStyleRule,
} from "./preview-style-rules";

export type { AppliedStyleReport, AppliedStyleRule };

export type Specificity = readonly [number, number, number];

export const compareSpecificity = (one: Specificity, other: Specificity) =>
  one[0] - other[0] || one[1] - other[1] || one[2] - other[2];

type SelectorNode = {
  type: string;
  name?: string;
  children?: Iterable<SelectorNode> | null;
};

/** Of one selector; null when it cannot be read. */
export function selectorSpecificity(selector: string): Specificity | null {
  const add = (total: [number, number, number], other: Specificity) => {
    for (const at of [0, 1, 2] as const) total[at] += other[at];
  };
  const highest = (nodes: Iterable<SelectorNode>): Specificity => {
    let most: Specificity = [0, 0, 0];
    for (const node of nodes) {
      if (node.type === "SelectorList") {
        const inner = highest(node.children ?? []);
        if (compareSpecificity(inner, most) > 0) most = inner;
      } else if (node.type === "Selector") {
        const own = of(node);
        if (compareSpecificity(own, most) > 0) most = own;
      } else if (node.type === "Nth") {
        const list = (node as { selector?: SelectorNode | null }).selector;
        if (list) {
          const inner = highest([list]);
          if (compareSpecificity(inner, most) > 0) most = inner;
        }
      }
    }
    return most;
  };
  const of = (node: SelectorNode): Specificity => {
    const total: [number, number, number] = [0, 0, 0];
    for (const part of node.children ?? []) {
      if (part.type === "IdSelector") total[0] += 1;
      else if (part.type === "ClassSelector") total[1] += 1;
      else if (part.type === "AttributeSelector") total[1] += 1;
      else if (part.type === "TypeSelector") {
        if (part.name !== "*") total[2] += 1;
      } else if (part.type === "PseudoElementSelector") total[2] += 1;
      else if (part.type === "PseudoClassSelector") {
        const name = part.name?.toLowerCase() ?? "";
        if (name === "where") continue;
        if (!["is", "not", "has"].includes(name)) total[1] += 1;
        if (part.children) add(total, highest(part.children));
      }
    }
    return total;
  };
  try {
    let failed = false;
    const node = parseCss(selector, {
      context: "selector",
      onParseError: () => {
        failed = true;
      },
    }) as unknown as SelectorNode;
    return failed ? null : of(node);
  } catch {
    return null;
  }
}

/** How many parts, set apart by combinators, one selector has. */
export function selectorCompounds(selector: string): number {
  try {
    const node = parseCss(selector, {
      context: "selector",
    }) as unknown as SelectorNode;
    return (
      1 +
      [...(node.children ?? [])].filter((part) => part.type === "Combinator")
        .length
    );
  } catch {
    return 1;
  }
}

/** A selector as the author wrote it, without what Astro's scoping added. */
export const withoutAstroScope = (selector: string) =>
  selector
    .replace(/\[data-astro-cid-[\w-]+\]/g, "")
    .replace(/:where\(\.astro-[\w-]+\)/g, "")
    .replace(/\.astro-[a-z0-9]{8}(?![\w-])/g, "");

/** Active only while the pointer or the keyboard is on the element. */
const INTERACTIVE = /:(?:hover|active|focus(?:-visible|-within)?)\b/;

export type StyleContender = Readonly<{
  rule: AppliedStyleRule;
  /** The rule's place in the report. */
  index: number;
  selector: string;
  specificity: Specificity;
  important: boolean;
  property: string;
  value: string;
}>;

const stronger = (one: StyleContender, other: StyleContender): number => {
  if (one.important !== other.important) return one.important ? 1 : -1;
  if (one.rule.layer !== other.rule.layer) {
    // A rule in no layer comes after every layer, and `!important` turns the
    // order around.
    const place = (value: number | null) => value ?? Number.MAX_SAFE_INTEGER;
    const order = place(one.rule.layer) - place(other.rule.layer);
    return one.important ? -order : order;
  }
  return (
    compareSpecificity(one.specificity, other.specificity) ||
    one.index - other.index
  );
};

/** Whether one rule of the page goes over another. */
export const outranksContender = (one: StyleContender, other: StyleContender) =>
  stronger(one, other) > 0;

/** Every rule that says something of `property`, the deciding one first. */
export function styleContenders(
  report: AppliedStyleReport,
  property: string,
  active = true,
): StyleContender[] {
  const found: StyleContender[] = [];
  report.rules.forEach((rule, index) => {
    if (rule.active !== active) return;
    const declared = rule.declarations.filter((entry) =>
      cssPropertiesMeet(entry.property, property),
    );
    const declaration =
      declared.filter((entry) => entry.important).at(-1) ?? declared.at(-1);
    if (!declaration) return;
    let best: Pick<StyleContender, "selector" | "specificity"> | null = null;
    for (const selector of rule.selectors) {
      if (INTERACTIVE.test(selector)) continue;
      const specificity = selectorSpecificity(selector);
      if (
        specificity &&
        (!best || compareSpecificity(specificity, best.specificity) > 0)
      ) {
        best = { selector, specificity };
      }
    }
    if (best) {
      found.push({
        rule,
        index,
        ...best,
        important: declaration.important,
        property: declaration.property,
        value: declaration.value,
      });
    }
  });
  return found.sort((one, other) => stronger(other, one));
}

/** Whether a rule in no layer with `specificity`, written last, decides. */
export const outranks = (specificity: Specificity, other: StyleContender) =>
  !other.important &&
  (other.rule.layer !== null ||
    compareSpecificity(specificity, other.specificity) > 0);

/** The widths a media condition holds for; null when it asks anything else. */
export function mediaWidthRange(
  media: string | null,
): Readonly<{ min: number; max: number }> | null {
  let min = 0;
  let max = Number.POSITIVE_INFINITY;
  if (media === null) return { min, max };
  const px = (value: string, unit: string) =>
    Number(value) * (unit === "px" ? 1 : 16);
  for (const part of media.toLowerCase().split(/\s+and\s+/)) {
    const text = part.replace(/\s+/g, "");
    if (text === "screen" || text === "all" || text === "onlyscreen") continue;
    const named = /^\((min|max)-width:([\d.]+)(px|r?em)\)$/.exec(text);
    const range = /^\(width([<>])(=?)([\d.]+)(px|r?em)\)$/.exec(text);
    if (named) {
      const width = px(named[2]!, named[3]!);
      if (named[1] === "min") min = Math.max(min, width);
      else max = Math.min(max, width);
    } else if (range) {
      const width = px(range[3]!, range[4]!);
      const step = range[2] ? 0 : 1;
      if (range[1] === ">") min = Math.max(min, width + step);
      else max = Math.min(max, width - step);
    } else return null;
  }
  return { min, max };
}
