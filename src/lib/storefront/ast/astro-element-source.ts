/**
 * The plain elements of one `.astro` source, and how the editor changes one
 * of them in place.
 *
 * An Astro Theme's own markup is what most of its pages are made of, and only
 * the parser Worker can read it. `readAstroElements` turns the projection of a
 * confirmed parse into a small serialisable view: for every element its
 * position (`line:column`, as the preview's `data-morph-loc` has it), and the
 * exact ranges an edit may replace. The editor holds that view beside the
 * source it was read from, and `editAstroElement` replaces one range at a
 * time. Nothing else in the file is touched, and no text is searched for.
 *
 * After an attribute or a text edit the view is carried over by shifting its
 * offsets, so a slider can write many times a second without a parse between.
 * The tests hold that to be exactly what a new parse answers. Removing or
 * moving an element answers no view: the caller reads the new source again.
 *
 * What is not an author's literal is never offered: an attribute given by an
 * expression, or possibly by a spread, is `dynamic`, and text that an
 * expression or a component renders is not one of `texts`.
 */
import {
  readThemePathAliases,
  replaceAliasPattern,
  type ThemePathAliasConfig,
} from "../compiler/theme-path-aliases";
import {
  astroLineStarts,
  astroPositionAt,
  type AstroProjection,
} from "../source-language/astro-source-language";
import { isInlineRichTextValue } from "@/lib/storefront/theme-content-values";
import type { TextExpression } from "./text-origin";
import type {
  ComponentElementMeta,
  ParsedComponentMeta,
} from "./theme-ast-transformer";

export const ASTRO_ELEMENT_ATTRIBUTES = [
  "class",
  "style",
  "href",
  "src",
  "alt",
  // How a link opens and what it is called.
  "target",
  "rel",
  "title",
  "aria-label",
  "download",
  "datetime",
  // The event a click on it is counted as, by the Google tag.
  "data-ga-event",
] as const;

export type AstroElementAttributeName =
  (typeof ASTRO_ELEMENT_ATTRIBUTES)[number];

export type AstroElementAttribute =
  | Readonly<{ state: "absent" }>
  /** Given by an expression, a directive, a spread, or more than once. */
  | Readonly<{ state: "dynamic" }>
  | Readonly<{
      state: "literal";
      /** Where the attribute begins, at its name. */
      nameStart: number;
      /** The value with its quotes. */
      start: number;
      end: number;
      value: string;
    }>;

/** One run of the author's own text directly inside an element. */
export type AstroElementText = Readonly<{
  start: number;
  end: number;
  /** As a browser shows it: entities read, white space collapsed. */
  value: string;
}>;

export type AstroElement = Readonly<{
  /** `line:column` of its `<`, both from 1, columns in UTF-16 units. */
  key: string;
  tag: string;
  /** Of a component's source, where attributes have React's names. */
  jsx?: true;
  /** The plain element a component of a known kind draws. */
  renders?: string;
  start: number;
  /** The end of the tag's name, where a new attribute is written. */
  nameEnd: number;
  /** After the opening tag's `>`. */
  openingEnd: number;
  end: number;
  selfClosing: boolean;
  attributes: Readonly<
    Record<AstroElementAttributeName, AstroElementAttribute>
  >;
  texts: readonly AstroElementText[];
  /**
   * All it holds, as one formatted text: words, bold, links and line breaks
   * with nothing of the author's own on them. Only when it has any of these.
   */
  rich?: AstroElementText;
  /** Its texts that code says, and where from (`text-origin.ts`). */
  expressions?: readonly TextExpression[];
  /** Written once and rendered for every item of a list. */
  repeated: boolean;
  /** Rendered only when an expression of the source says so. */
  conditional: boolean;
  /** Whether taking it out leaves the rest of the source readable. */
  removable: boolean;
  /** The elements it can change places with. */
  before: readonly [number, number] | null;
  after: readonly [number, number] | null;
}>;

export type AstroElementEdit =
  | Readonly<{
      type: "attribute";
      name: AstroElementAttributeName;
      /** Null takes the attribute away. */
      value: string | null;
    }>
  | Readonly<{ type: "text"; index: number; value: string }>
  /** All of `rich`, in the form `isInlineRichTextValue` accepts. */
  | Readonly<{ type: "content"; value: string }>
  | Readonly<{ type: "remove" }>
  /** A copy of it, right after it. */
  | Readonly<{ type: "duplicate" }>
  | Readonly<{ type: "move"; direction: "up" | "down" }>;

export type AstroElementEditResult =
  | Readonly<{
      ok: true;
      source: string;
      /** The view of `source`, or null when it has to be read again. */
      elements: readonly AstroElement[] | null;
      /** The changed element's position in `source`; null when it is gone. */
      key: string | null;
    }>
  | Readonly<{
      ok: false;
      reason: "not-found" | "dynamic" | "not-editable";
    }>;

type Node = { type: string; start?: number; end?: number } & Record<
  string,
  unknown
>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

/** Their content is not template text. */
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

/** White space here is what the page shows. */
const PREFORMATTED_TAGS = new Set(["pre", "textarea"]);

const VOID_TAGS = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);

// ---------------------------------------------------------------- entities

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  middot: "\u00b7",
  bull: "\u2022",
  times: "\u00d7",
  rarr: "\u2192",
  larr: "\u2190",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsaquo: "\u2039",
  rsaquo: "\u203a",
  sbquo: "\u201a",
  bdquo: "\u201e",
  deg: "\u00b0",
  plusmn: "\u00b1",
  divide: "\u00f7",
  minus: "\u2212",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  infin: "\u221e",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  sup2: "\u00b2",
  sup3: "\u00b3",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  dagger: "\u2020",
  check: "\u2713",
  star: "\u2606",
  starf: "\u2605",
  hearts: "\u2665",
  iexcl: "\u00a1",
  iquest: "\u00bf",
};

/** Null when an entity is one this module cannot write back faithfully. */
export function readAstroEntities(text: string): string | null {
  let known = true;
  const value = text.replace(
    /&(?:#(\d+)|#[xX]([\da-fA-F]+)|([A-Za-z][A-Za-z\d]*));/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) {
        const character = NAMED_ENTITIES[name];
        if (character === undefined) known = false;
        return character ?? whole;
      }
      const code = decimal ? Number.parseInt(decimal, 10) : parseInt(hex!, 16);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code < 0xe000)) {
        known = false;
        return whole;
      }
      return String.fromCodePoint(code);
    },
  );
  return known ? value : null;
}

export const escapeAstroText = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // `{` opens an expression in Astro's template.
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/\u00a0/g, "&nbsp;");

export const escapeAstroAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * What stands between the quotes of a component's prop in an `.astro` file is
 * given to it as it is: `&amp;` is no `&` there, as it is on a plain tag.
 */
const givesAsWritten = (element: Pick<AstroElement, "jsx" | "tag">) =>
  !element.jsx && /^[A-Z]|\./.test(element.tag);

/** A text as such a prop, in braces where it holds both kinds of quotes. */
export const astroPropText = (value: string) =>
  !value.includes('"')
    ? `"${value}"`
    : !value.includes("'")
      ? `'${value}'`
      : `{${JSON.stringify(value)}}`;

/** HTML's white space, without the no-break space an author typed. */
const SPACE = /[ \t\r\n\f]+/g;
const leadingSpace = (text: string) => /^[ \t\r\n\f]*/.exec(text)![0].length;
const trailingSpace = (text: string) => /[ \t\r\n\f]*$/.exec(text)![0].length;

// ----------------------------------------------------------------- reading

function jsxName(node: unknown): string {
  if (!isNode(node)) return "";
  if (node.type === "JSXIdentifier") return node.name as string;
  if (node.type === "JSXNamespacedName") {
    return `${jsxName(node.namespace)}:${jsxName(node.name)}`;
  }
  if (node.type === "JSXMemberExpression") {
    return `${jsxName(node.object)}.${jsxName(node.property)}`;
  }
  return "";
}

const isPlainTag = (tag: string) => /^[a-z][^.]*$/.test(tag);

/** A list's own function: what it holds is drawn for each item. */
const LOOP_METHODS = new Set([
  "map",
  "flatMap",
  "from",
  "forEach",
  "reduce",
  "reduceRight",
]);

function isLoop(node: Node): boolean {
  if (/^(?:For(?:Of|In)?|(?:Do)?While)Statement$/.test(node.type)) return true;
  if (
    node.type !== "CallExpression" &&
    node.type !== "OptionalCallExpression"
  ) {
    return false;
  }
  const property = (node.callee as Node).property;
  return isNode(property) && LOOP_METHODS.has(property.name as string);
}

/** An attribute's name in the source of the element. */
const writtenName = (
  element: Pick<AstroElement, "jsx" | "tag">,
  name: AstroElementAttributeName,
): string => {
  if (!element.jsx) return name;
  if (name === "class") return "className";
  if (name === "datetime") return "dateTime";
  return name === "href" && element.tag === "Link" ? "to" : name;
};

const ABSENT: AstroElementAttribute = { state: "absent" };
const DYNAMIC: AstroElementAttribute = { state: "dynamic" };

/** What an element with no attribute has. */
export const NO_ASTRO_ATTRIBUTES: AstroElement["attributes"] = {
  class: ABSENT,
  style: ABSENT,
  href: ABSENT,
  src: ABSENT,
  alt: ABSENT,
  target: ABSENT,
  rel: ABSENT,
  title: ABSENT,
  "aria-label": ABSENT,
  download: ABSENT,
  datetime: ABSENT,
  "data-ga-event": ABSENT,
};

function readAttributes(
  source: string,
  opening: Node,
  element: Pick<AstroElement, "jsx" | "tag">,
): { attributes: AstroElement["attributes"]; contentReplaced: boolean } {
  const read: Record<AstroElementAttributeName, AstroElementAttribute> = {
    ...NO_ASTRO_ATTRIBUTES,
  };
  let spread = false;
  let contentReplaced = false;
  for (const attribute of opening.attributes as Node[]) {
    if (attribute.type === "JSXSpreadAttribute") {
      spread = true;
      continue;
    }
    const name = jsxName(attribute.name);
    if (name === "set:html" || name === "set:text" || name === "is:raw") {
      contentReplaced = true;
    }
    if (
      element.jsx &&
      (name === "dangerouslySetInnerHTML" || name === "children")
    ) {
      contentReplaced = true;
    }
    if (name === "class:list") {
      read.class = DYNAMIC;
      continue;
    }
    const known = ASTRO_ELEMENT_ATTRIBUTES.find(
      (candidate) => writtenName(element, candidate) === name,
    );
    if (!known) continue;
    const value = attribute.value;
    // `download` alone is on; there is nothing between quotes to replace.
    if (
      known === "download" &&
      value == null &&
      read[known].state === "absent"
    ) {
      const end = attribute.end!;
      read[known] = {
        state: "literal",
        nameStart: attribute.start!,
        start: end,
        end,
        value: "",
      };
      continue;
    }
    if (
      read[known].state !== "absent" ||
      !isNode(value) ||
      value.type !== "StringLiteral"
    ) {
      read[known] = DYNAMIC;
      continue;
    }
    const start = value.start!;
    const end = value.end!;
    const written = source.slice(start, end);
    const quoted = /^(["'])[\s\S]*\1$/.test(written);
    const raw = quoted ? written.slice(1, -1) : written;
    const text = givesAsWritten(element) ? raw : readAstroEntities(raw);
    read[known] =
      text === null
        ? DYNAMIC
        : {
            state: "literal",
            nameStart: attribute.start!,
            start,
            end,
            value: text,
          };
  }
  if (spread) {
    for (const name of ASTRO_ELEMENT_ATTRIBUTES) read[name] = DYNAMIC;
  }
  return { attributes: read, contentReplaced };
}

/** The author's text in `[start, end)`, without HTML comments around it. */
function readTexts(
  source: string,
  start: number,
  end: number,
  preformatted: boolean,
): AstroElementText[] {
  const texts: AstroElementText[] = [];
  const take = (from: number, to: number) => {
    const written = source.slice(from, to);
    if (written.trim() === "") return;
    const first = preformatted ? from : from + leadingSpace(written);
    const last = preformatted ? to : to - trailingSpace(written);
    const value = readAstroEntities(source.slice(first, last));
    if (value === null) return;
    texts.push({
      start: first,
      end: last,
      value: preformatted ? value : value.replace(SPACE, " "),
    });
  };
  let cursor = start;
  for (const comment of source
    .slice(start, end)
    .matchAll(/<!--[\s\S]*?(?:-->|$)/g)) {
    take(cursor, start + comment.index);
    cursor = start + comment.index + comment[0].length;
  }
  take(cursor, end);
  return texts;
}

const FORMATTED_TAGS = new Set([
  ...["p", "li", "blockquote", "figcaption", "dd", "dt", "td", "th"],
  ...["h1", "h2", "h3", "h4", "h5", "h6"],
]);

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Text as the page has it: JSX drops the lines' own indentation. */
function shownText(written: string, jsx: boolean): string {
  if (!jsx) return written.replace(SPACE, " ");
  const lines = written.split(/\r\n|\n|\r/);
  return lines
    .map((line, index) => {
      let kept = line.replace(/\t/g, " ");
      if (index > 0) kept = kept.replace(/^ +/, "");
      if (index < lines.length - 1) kept = kept.replace(/ +$/, "");
      return kept;
    })
    .filter(Boolean)
    .join(" ");
}

/** The children as one formatted text; null when anything else is in them. */
function formattedText(
  source: string,
  children: readonly Node[],
  jsx: boolean,
): string | null {
  let formatted = "";
  for (const child of children) {
    if (child.type === "JSXText") {
      const written = source.slice(child.start!, child.end!);
      const text = written.includes("<!--")
        ? null
        : readAstroEntities(shownText(written, jsx));
      if (text === null) return null;
      formatted += escapeHtml(text);
      continue;
    }
    if (child.type !== "JSXElement") return null;
    const opening = child.openingElement as Node;
    const tag = jsxName(opening.name);
    let given = "";
    for (const attribute of opening.attributes as Node[]) {
      if (attribute.type !== "JSXAttribute") return null;
      const name = jsxName(attribute.name);
      const value = attribute.value;
      if (
        tag !== "a" ||
        !/^(?:href|target|rel)$/.test(name) ||
        !isNode(value) ||
        value.type !== "StringLiteral"
      ) {
        return null;
      }
      const text = readAstroEntities(
        source.slice(value.start! + 1, value.end! - 1),
      );
      if (text === null) return null;
      given += ` ${name}="${escapeHtml(text).replace(/"/g, "&quot;")}"`;
    }
    if (tag === "br") {
      formatted += "<br>";
      continue;
    }
    const inner = formattedText(source, child.children as Node[], jsx);
    if (inner === null) return null;
    formatted += `<${tag}${given}>${inner}</${tag}>`;
  }
  // Another tag, or an address that is none, is not a formatted text's.
  return isInlineRichTextValue(formatted) ? formatted : null;
}

/** Every element of the template, in source order. */
export function readAstroElements(projection: AstroProjection): AstroElement[] {
  return readElements(projection.source, projection.template);
}

/**
 * Every element `root` holds, in source order; `jsx` is a component's source.
 * Components are elements too: the preview says where they stand.
 */
export function readElements(
  source: string,
  root: unknown,
  jsx = false,
): AstroElement[] {
  const starts = astroLineStarts(source);
  const elements: AstroElement[] = [];

  type Place = Readonly<{
    repeated: boolean;
    conditional: boolean;
    /** The JSX children it stands among; null as an expression's own value. */
    siblings: readonly Node[] | null;
  }>;

  const neighbour = (
    siblings: readonly Node[] | null,
    node: Node,
    step: -1 | 1,
  ): readonly [number, number] | null => {
    if (!siblings) return null;
    let index = siblings.indexOf(node) + step;
    for (; index >= 0 && index < siblings.length; index += step) {
      const sibling = siblings[index]!;
      if (sibling.type === "JSXText") {
        if (source.slice(sibling.start!, sibling.end!).trim() === "") continue;
        return null;
      }
      return sibling.type === "JSXElement"
        ? [sibling.start!, sibling.end!]
        : null;
    }
    return null;
  };

  const visitElement = (node: Node, place: Place) => {
    const opening = node.openingElement as Node;
    const tag = jsxName(opening.name);
    const children = node.children as Node[];
    const plain = isPlainTag(tag);
    const drawn = !/^$|(?:^|\.)Fragment$/.test(tag);
    if (drawn && typeof node.start === "number") {
      const kind = jsx ? ({ tag, jsx } as const) : { tag };
      const { attributes, contentReplaced } = readAttributes(
        source,
        opening,
        kind,
      );
      const position = astroPositionAt(starts, node.start);
      const openingEnd = opening.end!;
      const closing = node.closingElement as Node | null;
      const selfClosing = Boolean(opening.selfClosing);
      let texts: AstroElementText[] = [];
      if (!contentReplaced && !RAW_TEXT_TAGS.has(tag)) {
        texts = children.flatMap((child) =>
          child.type === "JSXText"
            ? readTexts(
                source,
                child.start!,
                child.end!,
                // JSX takes a line's end for a space everywhere.
                !jsx && PREFORMATTED_TAGS.has(tag),
              )
            : [],
        );
        if (
          plain &&
          closing &&
          !VOID_TAGS.has(tag) &&
          source.slice(openingEnd, closing.start!).trim() === ""
        ) {
          texts = [{ start: openingEnd, end: openingEnd, value: "" }];
        }
      }
      let rich: AstroElementText | undefined;
      if (
        FORMATTED_TAGS.has(tag) &&
        !contentReplaced &&
        closing &&
        children.some(({ type }) => type === "JSXElement")
      ) {
        const value = formattedText(source, children, jsx)?.trim();
        if (value) rich = { start: openingEnd, end: closing.start!, value };
      }
      elements.push({
        key: `${position.line}:${position.column + 1}`,
        ...kind,
        ...(jsx && tag === "Link" ? { renders: "a" } : {}),
        start: node.start,
        nameEnd: node.start + 1 + tag.length,
        openingEnd,
        end: node.end!,
        selfClosing,
        attributes,
        texts,
        ...(rich ? { rich } : {}),
        repeated: place.repeated,
        conditional: place.conditional,
        removable: place.siblings !== null,
        before: neighbour(place.siblings, node, -1),
        after: neighbour(place.siblings, node, 1),
      });
    }
    for (const attribute of opening.attributes as Node[]) {
      visit(attribute, { ...place, siblings: null });
    }
    for (const child of children)
      visit(child, { ...place, siblings: children });
  };

  const visit = (node: Node, place: Place) => {
    if (node.type === "JSXElement") return visitElement(node, place);
    if (node.type === "JSXFragment") {
      const children = node.children as Node[];
      for (const child of children) {
        visit(child, { ...place, siblings: children });
      }
      return;
    }
    const inner: Place = {
      repeated:
        place.repeated ||
        // In a component's source most functions are components.
        (jsx
          ? isLoop(node)
          : node.type === "ArrowFunctionExpression" ||
            node.type === "FunctionExpression"),
      conditional:
        place.conditional ||
        node.type === "ConditionalExpression" ||
        node.type === "LogicalExpression" ||
        node.type === "IfStatement",
      siblings: null,
    };
    for (const [name, value] of Object.entries(node)) {
      if (name === "loc" || name.endsWith("Comments")) continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) visit(child, inner);
      }
    }
  };

  visit(root as Node, {
    repeated: false,
    conditional: false,
    siblings: null,
  });
  return elements.sort((a, b) => a.start - b.start);
}

// ----------------------------------------------------------------- editing

export function findAstroElement(
  elements: readonly AstroElement[],
  key: string | null | undefined,
): AstroElement | undefined {
  return key ? elements.find((element) => element.key === key) : undefined;
}

type Replacement = Readonly<{ start: number; end: number; text: string }>;

const replaced = (source: string, { start, end, text }: Replacement) =>
  source.slice(0, start) + text + source.slice(end);

/** The view after `change`, with `next` standing for the changed element. */
function carriedOver(
  source: string,
  elements: readonly AstroElement[],
  change: Replacement,
  next: AstroElement,
): AstroElement[] {
  const delta = change.text.length - (change.end - change.start);
  const insertion = change.start === change.end;
  const at = (offset: number) =>
    insertion
      ? offset > change.start
        ? offset + delta
        : offset
      : offset >= change.end
        ? offset + delta
        : offset;
  const range = (value: readonly [number, number] | null) =>
    value ? ([at(value[0]), at(value[1])] as const) : null;
  const starts = astroLineStarts(source);
  return elements.map((original) => {
    const element = original.key === next.key ? next : original;
    // What the change itself wrote already stands where it belongs.
    const written = element === next;
    const start = at(element.start);
    const position = astroPositionAt(starts, start);
    const attributes = Object.fromEntries(
      ASTRO_ELEMENT_ATTRIBUTES.map((name) => {
        const attribute = element.attributes[name];
        if (
          attribute.state !== "literal" ||
          (written && attribute !== original.attributes[name])
        ) {
          return [name, attribute];
        }
        return [
          name,
          {
            ...attribute,
            nameStart: at(attribute.nameStart),
            start: at(attribute.start),
            end: at(attribute.end),
          },
        ];
      }),
    ) as Record<AstroElementAttributeName, AstroElementAttribute>;
    return {
      ...element,
      key: `${position.line}:${position.column + 1}`,
      start,
      nameEnd: at(element.nameEnd),
      openingEnd: at(element.openingEnd),
      end: at(element.end),
      attributes,
      texts: element.texts.map((text) =>
        written && !original.texts.includes(text)
          ? text
          : { ...text, start: at(text.start), end: at(text.end) },
      ),
      ...(element.expressions
        ? {
            expressions: element.expressions.map((expression) => ({
              ...expression,
              start: at(expression.start),
              end: at(expression.end),
              references:
                expression.references?.map((reference) =>
                  reference.from === "literal"
                    ? {
                        ...reference,
                        start: at(reference.start),
                        end: at(reference.end),
                      }
                    : reference,
                ) ?? null,
            })),
          }
        : {}),
      before: range(element.before),
      after: range(element.after),
    };
  });
}

/** Replaces text inside `within`, which stays the element it is. */
export function replaceInAstroSource(
  source: string,
  elements: readonly AstroElement[],
  within: AstroElement,
  change: Replacement,
): { source: string; elements: AstroElement[] } {
  const next = replaced(source, change);
  return {
    source: next,
    elements: carriedOver(next, elements, change, within),
  };
}

function editAttribute(
  source: string,
  elements: readonly AstroElement[],
  element: AstroElement,
  name: AstroElementAttributeName,
  value: string | null,
): AstroElementEditResult {
  const current = element.attributes[name];
  if (current.state === "dynamic") return { ok: false, reason: "dynamic" };
  let change: Replacement;
  let attribute: AstroElementAttribute;
  if (value === null) {
    if (current.state === "absent")
      return { ok: true, source, elements, key: element.key };
    const before = source.slice(element.nameEnd, current.nameStart);
    change = {
      start: current.nameStart - (/\s*$/.exec(before)?.[0].length ?? 0),
      end: current.end,
      text: "",
    };
    attribute = ABSENT;
  } else {
    if (current.state === "literal" && current.value === value) {
      return { ok: true, source, elements, key: element.key };
    }
    const written = givesAsWritten(element)
      ? astroPropText(value)
      : `"${escapeAstroAttribute(value)}"`;
    const says = writtenName(element, name);
    const nameStart =
      current.state === "literal" ? current.nameStart : element.nameEnd + 1;
    const start =
      current.state === "literal" ? current.start : nameStart + says.length + 1;
    change =
      current.state === "literal"
        ? { start: current.start, end: current.end, text: written }
        : {
            start: element.nameEnd,
            end: element.nameEnd,
            text: ` ${says}=${written}`,
          };
    attribute = written.startsWith("{")
      ? DYNAMIC
      : {
          state: "literal",
          nameStart,
          start,
          end: start + written.length,
          value,
        };
  }
  const next = replaced(source, change);
  return {
    ok: true,
    source: next,
    key: element.key,
    elements: carriedOver(next, elements, change, {
      ...element,
      attributes: { ...element.attributes, [name]: attribute },
    }),
  };
}

function editText(
  source: string,
  elements: readonly AstroElement[],
  element: AstroElement,
  index: number,
  value: string,
): AstroElementEditResult {
  const text = element.texts[index];
  if (!text) return { ok: false, reason: "not-editable" };
  const preformatted = !element.jsx && PREFORMATTED_TAGS.has(element.tag);
  const kept = preformatted
    ? value
    : value.replace(SPACE, " ").replace(/^ | $/g, "");
  if (kept === text.value)
    return { ok: true, source, elements, key: element.key };
  const change = { start: text.start, end: text.end, text: escapeAstroText(kept) };
  const next = replaced(source, change);
  // Emptied or first text: what surrounds it decides what the element holds.
  if (kept === "" || text.start === text.end) {
    return {
      ok: true,
      source: next,
      key: element.key,
      elements:
        text.start === text.end
          ? carriedOver(next, elements, change, {
              ...element,
              texts: [
                {
                  start: text.start,
                  end: text.start + change.text.length,
                  value: kept,
                },
              ],
            })
          : null,
    };
  }
  return {
    ok: true,
    source: next,
    key: element.key,
    elements: carriedOver(next, elements, change, {
      ...element,
      texts: element.texts.map((entry, at) =>
        at === index
          ? {
              start: text.start,
              end: text.start + change.text.length,
              value: kept,
            }
          : entry,
      ),
    }),
  };
}

/** Attributes that name an element, and those that say such a name. */
const NAMING = /^(?:id|key|transition:name|transition:persist)$/;
const REFERRING =
  /^(?:for|htmlFor|form|list|href|aria-(?:labelledby|describedby|controls|owns|details|activedescendant))$/;

/**
 * An element's source for a second one beside it, its ids new ones. Null when
 * it is not known that no id would be there twice: one that code says, or
 * that a spread may hold.
 */
export function copyOfElement(
  source: string,
  elements: readonly AstroElement[],
  element: AstroElement,
): string | null {
  if (!element.removable) return null;
  const inside = elements.filter(
    ({ start, end }) => start >= element.start && end <= element.end,
  );
  if (inside.some(({ tag }) => tag === "script")) return null;
  type Said = Readonly<{ name: string; start: number; value: string }>;
  const said: Said[] = [];
  for (const { nameEnd, openingEnd } of inside) {
    const opening = source.slice(nameEnd, openingEnd);
    if (/\{\s*\.\.\.|\s(?:id|transition:name|transition:persist)\s*=\s*[{`]|\{\s*id\s*\}/.test(opening)) {
      return null;
    }
    for (const match of opening.matchAll(
      /(\s)([\w:-]+)=(["'])([^"']*)\3/g,
    )) {
      said.push({
        name: match[2]!,
        start: nameEnd + match.index + match[1]!.length + match[2]!.length + 2,
        value: match[4]!,
      });
    }
  }
  const renamed = new Map<string, string>();
  for (const { name, value } of said) {
    if (!NAMING.test(name) || !value || renamed.has(value)) continue;
    let count = 2;
    while (source.includes(`${value}-${count}`)) count += 1;
    renamed.set(value, `${value}-${count}`);
  }
  let copy = source.slice(element.start, element.end);
  for (const { name, start, value } of said.reverse()) {
    const next = NAMING.test(name)
      ? renamed.get(value)
      : name === "href"
        ? value.startsWith("#") && renamed.has(value.slice(1))
          ? `#${renamed.get(value.slice(1))}`
          : undefined
        : REFERRING.test(name)
          ? value
              .split(" ")
              .map((id) => renamed.get(id) ?? id)
              .join(" ")
          : undefined;
    if (next === undefined) continue;
    const at = start - element.start;
    copy = copy.slice(0, at) + next + copy.slice(at + value.length);
  }
  return copy;
}

/**
 * Changes one element of `source`, which `elements` is the view of. The
 * caller holds the two together; a key the view does not have is refused.
 */
export function editAstroElement(
  source: string,
  elements: readonly AstroElement[],
  key: string,
  edit: AstroElementEdit,
): AstroElementEditResult {
  const element = findAstroElement(elements, key);
  if (!element || !source.startsWith(`<${element.tag}`, element.start)) {
    return { ok: false, reason: "not-found" };
  }
  if (edit.type === "attribute") {
    return editAttribute(source, elements, element, edit.name, edit.value);
  }
  if (edit.type === "text") {
    return editText(source, elements, element, edit.index, edit.value);
  }
  if (edit.type === "content") {
    const { rich } = element;
    if (!rich || !isInlineRichTextValue(edit.value)) {
      return { ok: false, reason: "not-editable" };
    }
    const written = edit.value
      .split(/(<[^>]*>)/)
      .map((piece) =>
        piece.startsWith("<")
          ? element.jsx && piece === "<br>"
            ? "<br />"
            : piece
          : escapeAstroText(readAstroEntities(piece) ?? piece),
      )
      .join("");
    return {
      ok: true,
      source: replaced(source, {
        start: rich.start,
        end: rich.end,
        text: written,
      }),
      elements: null,
      key: element.key,
    };
  }
  if (edit.type === "remove") {
    if (!element.removable) return { ok: false, reason: "not-editable" };
    // Its own line goes with it.
    const lineStart = source.lastIndexOf("\n", element.start - 1) + 1;
    const lineEnd = source.indexOf("\n", element.end);
    const alone =
      lineEnd >= 0 &&
      source.slice(lineStart, element.start).trim() === "" &&
      source.slice(element.end, lineEnd).trim() === "";
    return {
      ok: true,
      source: replaced(source, {
        start: alone ? lineStart : element.start,
        end: alone ? lineEnd + 1 : element.end,
        text: "",
      }),
      elements: null,
      key: null,
    };
  }
  if (edit.type === "duplicate") {
    const copy = copyOfElement(source, elements, element);
    if (copy === null) return { ok: false, reason: "not-editable" };
    const lineStart = source.lastIndexOf("\n", element.start - 1) + 1;
    const indent = source.slice(lineStart, element.start);
    return {
      ok: true,
      source: replaced(source, {
        start: element.end,
        end: element.end,
        text: (indent.trim() === "" ? `\n${indent}` : "") + copy,
      }),
      elements: null,
      key: element.key,
    };
  }
  const other = edit.direction === "up" ? element.before : element.after;
  if (!other) return { ok: false, reason: "not-editable" };
  const own = [element.start, element.end] as const;
  const [first, second] = own[0] < other[0] ? [own, other] : [other, own];
  const moved =
    source.slice(0, first[0]) +
    source.slice(second[0], second[1]) +
    source.slice(first[1], second[0]) +
    source.slice(first[0], first[1]) +
    source.slice(second[1]);
  const start =
    edit.direction === "up"
      ? other[0]
      : element.start + (other[1] - element.end);
  const position = astroPositionAt(astroLineStarts(moved), start);
  return {
    ok: true,
    source: moved,
    elements: null,
    key: `${position.line}:${position.column + 1}`,
  };
}

// ------------------------------------------------------------------ styles

/** The declarations of an inline `style`, by property, in their order. */
export function readInlineStyle(style: string): Map<string, string> | null {
  const declarations = new Map<string, string>();
  let depth = 0;
  let quote = "";
  let part = "";
  const take = (): boolean => {
    const written = part.trim();
    part = "";
    if (written === "") return true;
    const colon = written.indexOf(":");
    if (colon < 1) return false;
    const property = written.slice(0, colon).trim();
    declarations.set(
      property.startsWith("--") ? property : property.toLowerCase(),
      written.slice(colon + 1).trim(),
    );
    return true;
  };
  for (const char of style) {
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === ";" && depth === 0) {
      if (!take()) return null;
      continue;
    }
    part += char;
  }
  return quote === "" && depth === 0 && take() ? declarations : null;
}

/**
 * `style` with `changes` made: a value sets its property, an empty one takes
 * it away. Null when the author's own declarations cannot be read.
 */
export function mergeInlineStyle(
  style: string,
  changes: Readonly<Record<string, string>>,
): string | null {
  const declarations = readInlineStyle(style);
  if (!declarations) return null;
  for (const [property, value] of Object.entries(changes)) {
    const name = property.startsWith("--")
      ? property
      : property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    // A longhand written after its shorthand must stay after it.
    declarations.delete(name);
    if (value.trim() !== "") declarations.set(name, value.trim());
  }
  return [...declarations]
    .map(([property, value]) => `${property}: ${value}`)
    .join("; ");
}

/**
 * Whether Tailwind compiles the pages' own styles, so that a class the Style
 * panel writes is one the page has a rule for.
 *
 * A site may load Tailwind for one part only (an admin area with a stylesheet
 * of its own), and a class written elsewhere would then change nothing. So
 * this follows what the element's own file, and every file that renders it,
 * import: `files` is searched from the pages that reach `path`.
 */
export function tailwindStylesReach(
  files: readonly Readonly<{ path: string; content: string }>[],
  path: string,
): boolean {
  const { byPath, closure } = importGraph(files);
  const isTailwind = (file: string) =>
    /\.(css|pcss|scss|astro)$/.test(file) &&
    /@import\s+(?:url\(\s*)?["']tailwindcss|@tailwind\s+utilities/.test(
      byPath.get(file) ?? "",
    );
  // Every TanStack Start page is drawn inside the root route.
  if (!path.endsWith(".astro")) {
    return [path, ...startRootRoutes(byPath)].some((from) =>
      [...closure(from)].some(isTailwind),
    );
  }
  const pages = [...byPath.keys()].filter(
    (file) => /^src\/pages\/.*\.astro$/.test(file) && closure(file).has(path),
  );
  return (pages.length > 0 ? pages : [path]).every((page) =>
    [...closure(page)].some(isTailwind),
  );
}

export const startRootRoutes = (files: ReadonlyMap<string, string>) =>
  [...files.keys()].filter((file) =>
    /^src\/routes\/__root\.[jt]sx$/.test(file),
  );

/** What each file of a Theme imports, in the order it says so. */
export function importGraph(
  files: readonly Readonly<{ path: string; content: string }>[],
) {
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const aliases = themeImportAliases((path) => byPath.get(path));
  const imports = new Map<string, string[]>();
  const importsOf = (from: string): string[] => {
    const known = imports.get(from);
    if (known) return known;
    const found: string[] = [];
    const content = byPath.get(from) ?? "";
    for (const match of content.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|@import\s+(?:url\(\s*)?)(["'])([^"'\n]+)\1/g,
    )) {
      const target = resolveThemeImport(
        from,
        match[2]!,
        (path) => byPath.has(path),
        aliases,
      );
      if (target) found.push(target);
    }
    imports.set(from, found);
    return found;
  };
  const closure = (from: string): Set<string> => {
    const seen = new Set([from]);
    for (const next of seen)
      for (const target of importsOf(next)) seen.add(target);
    return seen;
  };
  return { byPath, importsOf, closure };
}

/** The names a Theme's `tsconfig.json` gives its own folders. */
export function themeImportAliases(
  read: (path: string) => string | undefined,
): ThemePathAliasConfig {
  const files = new Map<string, { path: string; content: string }>();
  const add = (path: string): boolean => {
    const content = files.has(path) ? undefined : read(path);
    if (content === undefined) return files.has(path);
    files.set(path, { path, content });
    for (const [, extended] of content.matchAll(
      /"extends"\s*:\s*"(\.[^"\n]+)"/g,
    )) {
      const parts = path.split("/").slice(0, -1);
      for (const part of extended!.split("/")) {
        if (part === "..") parts.pop();
        else if (part !== "." && part !== "") parts.push(part);
      }
      const base = parts.join("/");
      if (!add(base)) add(`${base}.json`);
    }
    return true;
  };
  add("tsconfig.json");
  add("jsconfig.json");
  return readThemePathAliases([...files.values()]);
}

/** The Theme's own file an import names, of those `has` knows. */
export function resolveThemeImport(
  from: string,
  specifier: string,
  has: (path: string) => boolean,
  aliases?: ThemePathAliasConfig,
): string | null {
  for (const alias of aliases?.aliases ?? []) {
    if (specifier.startsWith(".")) break;
    const named = replaceAliasPattern(specifier, alias);
    const path =
      named !== null && existing(`${aliases!.baseUrl}/${named}`, has);
    if (path) return path;
  }
  let base: string;
  if (specifier.startsWith(".")) {
    base = from.slice(0, from.lastIndexOf("/") + 1) + specifier;
  } else if (/^[@~#]\//.test(specifier)) {
    base = "src/" + specifier.slice(2);
  } else if (specifier.startsWith("/src/")) {
    base = specifier.slice(1);
  } else if (specifier.startsWith("src/")) {
    base = specifier;
  } else {
    return null;
  }
  return existing(base, has);
}

/** The file at a path as an import writes it, its extension left out. */
function existing(
  base: string,
  has: (path: string) => boolean,
): string | null {
  const parts: string[] = [];
  for (const part of base.replace(/[?#].*$/, "").split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  const path = parts.join("/");
  return (
    [
      "",
      ".astro",
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".css",
      "/index.astro",
      "/index.ts",
      "/index.tsx",
      "/index.js",
      "/index.jsx",
    ]
      .map((suffix) => path + suffix)
      .find(has) ?? null
  );
}

// --------------------------------------------------------------- Inspector

/**
 * The view as the Style panel reads a component's source, so an `.astro`
 * element is looked up, locked and described by the code that serves TSX.
 *
 * `target` is what a style is written as. For `rule`, the page has no Tailwind
 * to give a class its meaning, so the element's own are not read as utilities.
 * Either way a class set by code locks it.
 */
export function astroElementsAsComponentMeta(
  elements: readonly AstroElement[],
  target: "class" | "rule" = "class",
): ParsedComponentMeta {
  const locationMap: Record<string, ComponentElementMeta> = {};
  for (const element of elements) {
    const [line, column] = element.key.split(":").map(Number);
    const attribute = element.attributes.class;
    locationMap[element.key] = {
      elementName: element.key,
      tag: element.tag,
      className:
        target === "class" && attribute.state === "literal"
          ? attribute.value
          : "",
      isSelfClosing: element.selfClosing,
      location: { line: line!, column: column! },
      startOffset: element.start,
      endOffset: element.end,
      openingStartOffset: element.start,
      openingEndOffset: element.openingEnd,
      ...(attribute.state === "absent"
        ? {}
        : {
            classNameOffsets: {
              start:
                attribute.state === "literal" ? attribute.start : element.start,
              end:
                attribute.state === "literal"
                  ? attribute.end
                  : element.openingEnd,
              isExpression: attribute.state === "dynamic",
            },
          }),
    };
  }
  return {
    defaultProps: {},
    defaultPropValues: {},
    elements: {},
    nodeMap: {},
    locationMap,
    instanceClasses: {},
    parseOk: true,
    diagnostics: [],
  };
}
