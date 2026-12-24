/**
 * Writes a style of one element of an `.astro` file as the site's own CSS.
 *
 * For a site whose pages Tailwind does not compile. A class only this element
 * has holds its styles: a rule of the author's for such a class is edited
 * where it stands, and otherwise the element gets a class of its own, with a
 * rule in the file's `<style>`. The element's `style` attribute is never
 * written, and a property it holds moves into the rule, so a style is said in
 * one place and the author's CSS can still go over it.
 *
 * A wide screen is what a rule is written for; `tablet` and `mobile` are
 * rules up to a width, the one the site itself uses where it has one. What
 * the page's browser matched (`AppliedStyleReport`) says whether the rule
 * would count: against a stronger rule of the site's it is written as that
 * rule's selector with the class added, never with `!important`, and a value
 * the site has for a narrower screen keeps counting there.
 */
import {
  addCssRule,
  cssPropertiesMeet,
  cssPropertyCovers,
  normalizedCss,
  readCssRules,
  setCssDeclaration,
  type CssRuleSource,
} from "./css-rule-source";
import {
  editAstroElement,
  findAstroElement,
  mergeInlineStyle,
  readInlineStyle,
  replaceInAstroSource,
  type AstroElement,
} from "./astro-element-source";
import {
  compareSpecificity,
  mediaWidthRange,
  outranks,
  selectorCompounds,
  selectorSpecificity,
  styleContenders,
  withoutAstroScope,
  type AppliedStyleReport,
  type AppliedStyleRule,
  type Specificity,
  type StyleContender,
} from "../editor/style-cascade";

export type StyleTier = "desktop" | "tablet" | "mobile";

type SourceFile = Readonly<{ path: string; content: string }>;

/** An element of a file, and what the page says of its styles. */
export type AstroStyleTarget = Readonly<{
  source: string;
  /** The view of `source`. */
  elements: readonly AstroElement[];
  key: string;
  path: string;
  /** The Theme's files, to find a class name nothing uses. */
  files: readonly SourceFile[];
  report: AppliedStyleReport | null;
}>;

export type AstroStyleEdit = AstroStyleTarget &
  Readonly<{
    tier: StyleTier;
    /** By CSS property; an empty value takes the property away. */
    changes: Readonly<Record<string, string>>;
  }>;

export type AstroStyleResult =
  | Readonly<{
      ok: true;
      source: string;
      elements: readonly AstroElement[];
      key: string;
    }>
  | Readonly<{
      ok: false;
      /**
       * `dynamic`: its classes are given by code. `important`: a rule of the
       * site's (`by`) says it with `!important`. `unreadable`: the file's
       * CSS cannot be read.
       */
      reason: "not-found" | "dynamic" | "important" | "unreadable";
      by?: string;
    }>;

export const cssName = (property: string) =>
  property.startsWith("--")
    ? property
    : property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const wordCount = (text: string, word: string) =>
  text.match(
    new RegExp(`(?<![\\w-])${word.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`, "g"),
  )?.length ?? 0;

/** Without its styles and scripts, which name a class but give it to nothing. */
const markupOf = (source: string) =>
  source.replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, "");

// ------------------------------------------------------------- the sheets

type StyleBlock = Readonly<{
  element: AstroElement;
  start: number;
  end: number;
  global: boolean;
}>;

/** The file's `<style>`s an edit may write in: plain CSS the page always has. */
export function styleBlocks(
  source: string,
  elements: readonly AstroElement[],
): StyleBlock[] {
  return elements.flatMap((element) => {
    if (
      element.tag !== "style" ||
      element.selfClosing ||
      element.conditional ||
      element.repeated ||
      elements.some(
        (other) =>
          ["noscript", "template", "svg"].includes(other.tag) &&
          other.start < element.start &&
          other.end > element.start,
      )
    ) {
      return [];
    }
    const opening = source.slice(element.start, element.openingEnd);
    const language = /\blang\s*=\s*["']?([\w-]+)/.exec(opening)?.[1];
    if (
      (language && language !== "css") ||
      /\b(?:is:inline|set:html|set:text)\b/.test(opening)
    ) {
      return [];
    }
    return [
      {
        element,
        start: element.openingEnd,
        end: source.lastIndexOf("</", element.end),
        global: /\bis:global\b/.test(opening),
      },
    ];
  });
}

// --------------------------------------------------------------- one rule

/** `:global(x)` is `x`, which Astro then leaves unscoped. */
export const unwrappedSelector = (selector: string) => {
  const inner = /^:global\(([^()]*(?:\([^()]*\)[^()]*)*)\)$/.exec(
    selector.trim(),
  );
  return inner
    ? { selector: inner[1]!.trim(), global: true }
    : { selector, global: false };
};

/** Whether the rule is for the one element that has one of `classes`. */
export const isOwnRule = (rule: CssRuleSource, classes: readonly string[]) => {
  const { selector } = unwrappedSelector(rule.selector);
  return (
    !rule.conditional &&
    !selector.includes(",") &&
    classes.some((name) => selector.endsWith(`.${name}`))
  );
};

const isPhone = (max: number) => max >= 400 && max < 900;
const isTablet = (max: number) => max >= 900 && max < 1280;

/** The width the site itself takes for a phone (or a tablet), or the usual. */
function siteBreakpoint(
  media: readonly (string | null)[],
  within: (max: number) => boolean,
  usual: number,
): number {
  const seen = new Map<number, number>();
  for (const condition of media) {
    const max = mediaWidthRange(condition)?.max;
    if (max !== undefined && within(max))
      seen.set(max, (seen.get(max) ?? 0) + 1);
  }
  return [...seen].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? usual;
}

type Placing = Readonly<{
  classes: readonly string[];
  /** A `<style>` Astro scopes to the file. */
  scoped: boolean;
  /** The path the page's report names the sheet by. */
  path: string;
  tier: StyleTier;
  report: AppliedStyleReport | null;
}>;

type Placed =
  | Readonly<{ ok: true; css: string }>
  | Readonly<{ ok: false; reason: "important" | "unreadable"; by?: string }>;

const UNREADABLE: Placed = { ok: false, reason: "unreadable" };

/** A browser may say `(max-width: 760px)` as `(width <= 760px)`. */
export function sameMedia(one: string | null, other: string | null): boolean {
  if (normalizedCss(one ?? "") === normalizedCss(other ?? "")) return true;
  const range = mediaWidthRange(one);
  const against = mediaWidthRange(other);
  return (
    range !== null &&
    against !== null &&
    range.min === against.min &&
    range.max === against.max
  );
}

/** Sets one property in the sheet's rules for the element. */
export function placeDeclaration(
  css: string,
  property: string,
  value: string,
  { classes, scoped, path, tier, report }: Placing,
): Placed {
  const rules = readCssRules(css);
  if (!rules) return UNREADABLE;
  const own = rules.flatMap((rule, index) => {
    const range = isOwnRule(rule, classes) ? mediaWidthRange(rule.media) : null;
    return range ? [{ rule, index, range }] : [];
  });
  const candidates = own
    .filter(({ range: { max } }) =>
      tier === "desktop"
        ? max === Number.POSITIVE_INFINITY
        : tier === "tablet"
          ? isTablet(max)
          : isPhone(max),
    )
    .reverse();
  if (value.trim() === "") {
    let next = css;
    for (const { rule, index } of candidates) {
      if (
        !rule.declarations.some((entry) =>
          cssPropertiesMeet(property, entry.property),
        )
      )
        continue;
      const without = setCssDeclaration(next, index, property, null);
      if (without === null) return UNREADABLE;
      next = without;
    }
    return { ok: true, css: next };
  }

  // Scoping adds to the weight of every part of a selector, unless the site
  // has it add nothing.
  const scopeWeight = report?.rules.some((rule) =>
    rule.selectors.some((selector) => selector.includes(":where(.astro-")),
  )
    ? 0
    : 1;
  const weightOf = (selector: string): Specificity => {
    const plain = unwrappedSelector(selector);
    const own = selectorSpecificity(plain.selector) ?? [0, 0, 0];
    return scoped && !plain.global
      ? [
          own[0],
          own[1] + scopeWeight * selectorCompounds(plain.selector),
          own[2],
        ]
      : own;
  };
  const inThisSheet = (contender: StyleContender) =>
    own.find(
      ({ rule }) =>
        normalizedCss(unwrappedSelector(rule.selector).selector) ===
          normalizedCss(withoutAstroScope(contender.selector)) &&
        sameMedia(rule.media, contender.rule.media) &&
        (contender.rule.source === null ||
          contender.rule.source.includes(path)),
    );

  const contenders = report ? styleContenders(report, property) : [];
  const deciding = contenders[0] ? inThisSheet(contenders[0]) : undefined;
  let target = deciding && candidates.includes(deciding) ? deciding : undefined;
  let selector = "";
  let from = 0;
  if (!target) {
    const rival = contenders.find((contender) => {
      const mine = inThisSheet(contender);
      return !mine || !candidates.includes(mine);
    });
    const rivalOwn = rival ? inThisSheet(rival) : undefined;
    if (rival?.important) {
      return {
        ok: false,
        reason: "important",
        by: withoutAstroScope(rival.selector),
      };
    }
    const wins = (weight: Specificity) =>
      !rival ||
      outranks(weight, rival) ||
      (rivalOwn !== undefined &&
        compareSpecificity(weight, rival.specificity) === 0);
    // A value for narrower screens that this one would go over.
    const reach = (weight: Specificity) =>
      Math.max(
        0,
        ...(report ? styleContenders(report, property, false) : []).flatMap(
          (narrow) => {
            const max = mediaWidthRange(narrow.rule.media)?.max;
            if (max === undefined || max >= report!.width) return [];
            const order = compareSpecificity(weight, narrow.specificity);
            return !narrow.important &&
              (narrow.rule.layer !== null ||
                order > 0 ||
                (order === 0 && !inThisSheet(narrow)))
              ? [Math.floor(max) + 1]
              : [];
          },
        ),
      );
    target = candidates.find(({ rule, range }) => {
      const weight = weightOf(rule.selector);
      return wins(weight) && range.min === reach(weight);
    });
    if (!target) {
      const name = classes[0]!;
      selector = `.${name}`;
      if (!wins(weightOf(selector)) && rival) {
        const raised = `${withoutAstroScope(rival.selector)}.${name}`;
        // A rule of another file, or an unscoped one, can name what is not
        // in this file.
        const elsewhere =
          scoped &&
          (!rival.selector.includes("astro-") ||
            !(rival.rule.source?.includes(path) ?? false));
        selector = rivalOwn
          ? rivalOwn.rule.selector
          : elsewhere
            ? `:global(${raised})`
            : raised;
      }
      from = reach(weightOf(selector));
    }
  }

  let next: string | null = css;
  if (target) {
    next = setCssDeclaration(css, target.index, property, value.trim());
  } else {
    const media = [
      ...rules.map((rule) => rule.media),
      ...(report?.rules.map((rule) => rule.media) ?? []),
    ];
    const max =
      tier === "desktop"
        ? Number.POSITIVE_INFINITY
        : tier === "tablet"
          ? siteBreakpoint(media, isTablet, 1023)
          : siteBreakpoint(media, isPhone, 767);
    const conditions = [
      ...(from > 0 ? [`(min-width: ${from}px)`] : []),
      ...(max === Number.POSITIVE_INFINITY ? [] : [`(max-width: ${max}px)`]),
    ];
    const narrower = own.find(({ range }) => range.max < max);
    next = addCssRule(
      css,
      {
        selector,
        media: conditions.length > 0 ? conditions.join(" and ") : null,
        declarations: [{ property, value: value.trim() }],
      },
      narrower?.index ?? null,
    );
  }
  if (next === null) return UNREADABLE;

  // Said once for these widths: a rule that no longer decides stops saying it.
  const kept = target;
  if (kept) {
    for (const { rule, index } of candidates) {
      if (
        index === kept.index ||
        !sameMedia(rule.media, kept.rule.media) ||
        !rule.declarations.some((entry) => entry.property === property)
      ) {
        continue;
      }
      const without: string | null = setCssDeclaration(
        next,
        index,
        property,
        null,
      );
      if (without !== null) next = without;
    }
  }
  return { ok: true, css: next };
}

// ------------------------------------------------------------- the element

const KIND: Readonly<Record<string, string>> = {
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  p: "text",
  span: "text",
  a: "link",
  img: "image",
  picture: "image",
  ul: "list",
  ol: "list",
  li: "item",
  div: "box",
};

/** A readable name no file has: `about-heading`, `about-heading-2`. */
export function newClassName(
  path: string,
  tag: string,
  files: readonly SourceFile[],
): string {
  const parts = path.replace(/\.(?:astro|[jt]sx)$/, "").split("/");
  const last = parts.at(-1)!;
  const file = last === "index" ? (parts.at(-2) ?? "") : last;
  const page =
    file === "pages" || file === "routes"
      ? "home"
      : file
          .replace(/([a-z\d])([A-Z])/g, "$1-$2")
          .toLowerCase()
          .replace(/[^a-z\d]+/g, "-")
          .replace(/^-+|-+$/g, "");
  const base = `${/^[a-z]/.test(page) ? page : `page${page && `-${page}`}`}-${KIND[tag] ?? tag}`;
  for (let step = 1; ; step += 1) {
    const name = step === 1 ? base : `${base}-${step}`;
    if (!files.some((file) => wordCount(file.content, name) > 0)) return name;
  }
}

/** Which of its classes only this element has: in its file, and in the site. */
export function ownClassesIn(
  { source, path, files }: Pick<AstroStyleTarget, "source" | "path" | "files">,
  given: readonly string[],
) {
  const markup = markupOf(source);
  const alone = given.filter((name) => wordCount(markup, name) === 1);
  return {
    alone,
    aloneEverywhere: alone.filter((name) =>
      files.every(
        (file) =>
          file.path === path ||
          /\.(?:css|scss|sass|less|json|md)$/.test(file.path) ||
          wordCount(markupOf(file.content), name) === 0,
      ),
    ),
  };
}

const classNames = (element: AstroElement) =>
  element.attributes.class.state === "literal"
    ? element.attributes.class.value.split(/\s+/).filter(Boolean)
    : [];

/** Whether a rule of the page is one an edit of the element goes to. */
export function isOwnAppliedRule(
  target: AstroStyleTarget,
  rule: AppliedStyleRule,
): boolean {
  const element = findAstroElement(target.elements, target.key);
  if (!element || !rule.source?.includes(target.path)) return false;
  const { alone } = ownClassesIn(target, classNames(element));
  return rule.selectors.some((selector) => {
    const plain = withoutAstroScope(selector);
    return alone.some((name) => plain.endsWith(`.${name}`));
  });
}

/** Whether a rule of the element's own decides one of the changes now. */
export const ownsDecidingStyle = (edit: AstroStyleEdit): boolean =>
  edit.report !== null &&
  Object.keys(edit.changes).some((property) => {
    const deciding = styleContenders(edit.report!, cssName(property))[0];
    return deciding !== undefined && isOwnAppliedRule(edit, deciding.rule);
  });

/** Changes an element's styles in the file's own CSS. */
export function editAstroElementStyle(edit: AstroStyleEdit): AstroStyleResult {
  let { source, elements, key } = edit;
  const element = findAstroElement(elements, key);
  if (!element || !source.startsWith(`<${element.tag}`, element.start)) {
    return { ok: false, reason: "not-found" };
  }
  const attribute = element.attributes.class;
  const given = classNames(element);
  const files = [
    ...edit.files.filter((file) => file.path !== edit.path),
    { path: edit.path, content: source },
  ];
  const { alone, aloneEverywhere } = ownClassesIn(edit, given);

  const changes = Object.entries(edit.changes).map(
    ([property, value]) => [cssName(property), value] as const,
  );
  // What the element's `style` says for every width, or for more than the one
  // property, goes to the rule with the change rather than being lost.
  const said =
    element.attributes.style.state === "literal"
      ? readInlineStyle(element.attributes.style.value)
      : null;
  const carried = [...(said ?? [])].filter(([name]) =>
    changes.some(
      ([property, value]) =>
        value.trim() !== "" &&
        cssPropertiesMeet(property, name) &&
        (edit.tier !== "desktop" || !cssPropertyCovers(property, name)),
    ),
  );
  const placements = [
    ...carried.map(([name, value]) => ({
      property: name,
      value: value.replace(/\s*!\s*important\s*$/i, ""),
      tier: "desktop" as const,
    })),
    ...changes.map(([property, value]) => ({
      property,
      value,
      tier: edit.tier,
    })),
  ];
  const blocks = styleBlocks(source, elements);
  const classesFor = (block: StyleBlock) =>
    block.global ? aloneEverywhere : alone;
  const holding = blocks
    .filter((block) =>
      readCssRules(source.slice(block.start, block.end))?.some((rule) =>
        isOwnRule(rule, classesFor(block)),
      ),
    )
    .at(-1);
  let block = holding ?? blocks.filter((entry) => !entry.global).at(-1) ?? null;
  let classes = holding ? classesFor(holding) : alone;

  // Nothing of its own says any of it: there is nothing to take away.
  const removing = changes.every(([, value]) => value.trim() === "");
  if (!holding && !removing) {
    // A class of the author's with no rule of its own could be one a script
    // or another file means something by; a new one is the element's alone.
    if (attribute.state === "dynamic") return { ok: false, reason: "dynamic" };
    const name = newClassName(edit.path, element.tag, files);
    const named = editAstroElement(source, elements, key, {
      type: "attribute",
      name: "class",
      value: [...given, name].join(" "),
    });
    if (!named.ok || !named.elements || named.key === null) {
      return { ok: false, reason: "not-found" };
    }
    ({ source, key } = named);
    elements = named.elements;
    classes = [name];
    if (block) {
      const at = block.element.start;
      const shift = at > element.start ? source.length - edit.source.length : 0;
      block =
        styleBlocks(source, elements).find(
          (entry) => entry.element.start === at + shift,
        ) ?? null;
    }
    if (!block) {
      const added = withStyleBlock(source, elements);
      ({ source, elements } = added);
      block = styleBlocks(source, elements).at(-1) ?? null;
      if (!block) return { ok: false, reason: "unreadable" };
    }
  }

  if (block && (holding || !removing)) {
    let css = source.slice(block.start, block.end);
    for (const { property, value, tier } of placements) {
      const placed = placeDeclaration(css, property, value, {
        classes,
        scoped: !block.global,
        path: edit.path,
        tier,
        report: edit.report,
      });
      if (!placed.ok) return placed;
      css = placed.css;
    }
    const written = replaceInAstroSource(source, elements, block.element, {
      start: block.start,
      end: block.end,
      text: css,
    });
    const index = elements.findIndex((entry) => entry.key === key);
    ({ source } = written);
    elements = written.elements;
    key = elements[index]!.key;
  }

  // The element's own `style` goes over every rule, so what it says of these
  // properties goes with the change.
  const inline = findAstroElement(elements, key)!.attributes.style;
  if (inline.state === "literal") {
    const taken = [...(said?.keys() ?? [])].filter((name) =>
      changes.some(([property]) => cssPropertiesMeet(property, name)),
    );
    if (taken.length > 0) {
      const left = mergeInlineStyle(
        inline.value,
        Object.fromEntries(taken.map((name) => [name, ""])),
      );
      const cleared = editAstroElement(source, elements, key, {
        type: "attribute",
        name: "style",
        value: left || null,
      });
      if (cleared.ok && cleared.elements && cleared.key !== null) {
        ({ source, key } = cleared);
        elements = cleared.elements;
      }
    }
  }
  return { ok: true, source, elements, key };
}

/** The file with an empty `<style>` after its markup, and the view of it. */
function withStyleBlock(
  source: string,
  elements: readonly AstroElement[],
): { source: string; elements: readonly AstroElement[] } {
  const kept = source.trimEnd();
  const start = kept.length + 2;
  const next = `${kept}\n\n<style>\n</style>\n`;
  const openingEnd = start + "<style>".length;
  const end = openingEnd + "\n</style>".length;
  const lines = next.slice(0, start).split("\n");
  // The markup it stands after, when nothing else is between them.
  const outer = elements.filter(
    (one) =>
      !elements.some((two) => two.start < one.start && two.end >= one.end),
  );
  const last = outer.at(-1);
  const previous =
    last && kept.slice(last.end).trim() === "" && last.removable ? last : null;
  const absent = { state: "absent" } as const;
  const added: AstroElement = {
    key: `${lines.length}:${lines.at(-1)!.length + 1}`,
    tag: "style",
    start,
    nameEnd: start + "<style".length,
    openingEnd,
    end,
    selfClosing: false,
    attributes: {
      class: absent,
      style: absent,
      href: absent,
      src: absent,
      alt: absent,
    },
    texts: [],
    repeated: false,
    conditional: false,
    removable: true,
    before: previous ? [previous.start, previous.end] : null,
    after: null,
  };
  return {
    source: next,
    elements: [
      ...elements.map((element) =>
        element === previous
          ? { ...element, after: [start, end] as const }
          : element,
      ),
      added,
    ],
  };
}
