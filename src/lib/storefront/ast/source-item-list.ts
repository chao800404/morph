/**
 * The list an element of the page is one item of: rows of data its source
 * goes through, or elements of the same kind written one after another.
 *
 * Only whole items change places, and what stands between them stays, so the
 * page gets no element of the editor's own for it. A list with anything but
 * space (and commas, between rows) between its items is left to Code.
 */
import { parseSource } from "../editor/text-promotion";
import {
  copyOfElement,
  editAstroElement,
  findAstroElement,
  type AstroElement,
} from "./astro-element-source";
import type { SourceList } from "./component-fields";
import type { MappedRows, PlacedLiteral } from "./text-origin";
import {
  editSourceList,
  isCopyableRow,
  isPlainSourceList,
  moveSpans,
  type SourceListEdit,
} from "./source-list-edit";

export type SourceItem = Readonly<{
  start: number;
  end: number;
  /** What it says first, to tell it from the others. */
  label: string;
  /** Whether a copy of it can stand beside it. */
  copyable: boolean;
}>;

export type SourceItemList = Readonly<{
  kind: "data" | "elements";
  path: string;
  start: number;
  end: number;
  items: readonly SourceItem[];
  /** The item the selection is in; null when it holds several. */
  current: number | null;
  /** The selection is all that is drawn for the current item. */
  whole?: boolean;
}>;

export type SourceItemEdit = Exclude<SourceListEdit, { type: "add" }>;

/** A longer one is a table of data, not a list to drag. */
const MAX_ITEMS = 100;

type Node = { type: string; start: number; end: number } & Record<string, any>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

/** The part of a file that is a program, everything in its own place. */
function programOf(path: string, source: string): Node | null {
  let text = source;
  if (path.endsWith(".astro")) {
    const fence = /^(\s*---)([\s\S]*?)^---/m.exec(source);
    if (!fence || fence.index !== 0) return null;
    text =
      " ".repeat(fence[1]!.length) +
      // A page may answer early, which a module may not.
      fence[2]!.replace(/\breturn\b/g, "void  ");
  }
  if (path.endsWith(".json")) {
    // An object's first brace would open a block.
    const whole = parseSource(`x=${source}`);
    return whole ? shifted(whole.program as unknown as Node, -2) : null;
  }
  return (parseSource(text)?.program as unknown as Node) ?? null;
}

function shifted(node: Node, by: number): Node {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (isNode(value)) {
      value.start += by;
      value.end += by;
      for (const [name, child] of Object.entries(value)) {
        if (name !== "loc" && !name.endsWith("Comments")) visit(child);
      }
    }
  };
  visit(node);
  return node;
}

const NAMED = /^(?:title|name|label|heading|question|text|alt)$/i;
const UNSAID = /^(?:id|key|slug|href|url|src|icon|image|className|class)$/i;

/** What a row of data says first. */
function rowLabel(source: string, row: Node): string {
  if (row.type === "StringLiteral") return row.value;
  if (row.type === "NumericLiteral") return String(row.value);
  const strings: { name: string; value: string }[] = [];
  const visit = (node: Node, name: string) => {
    if (node.type === "StringLiteral")
      strings.push({ name, value: node.value });
    else if (node.type === "ObjectExpression") {
      for (const property of node.properties as Node[]) {
        if (property.type !== "ObjectProperty") continue;
        visit(property.value, String(property.key.name ?? property.key.value));
      }
    } else if (node.type === "ArrayExpression") {
      for (const entry of node.elements as (Node | null)[]) {
        if (entry) visit(entry, name);
      }
    }
  };
  visit(row, "");
  const said = strings.filter(({ value }) => value.trim());
  return (
    (
      said.find(({ name }) => NAMED.test(name)) ??
      said.find(({ name }) => !UNSAID.test(name)) ??
      said[0]
    )?.value ?? source.slice(row.start, row.end).split("\n", 1)[0]!
  );
}

/** What an element says first. */
function elementLabel(source: string, { start, end, tag }: AstroElement) {
  const written = source.slice(start, end);
  const text = [...written.matchAll(/>([^<>{}]+)</g)]
    .map(([, said]) => said!.replace(/\s+/g, " ").trim())
    .find(Boolean);
  return (
    text ??
    /\s(?:title|name|label|heading|question|alt)="([^"]+)"/.exec(
      written,
    )?.[1] ??
    unnamed(tag)
  );
}

const unnamed = (tag: string) => `<${tag}>`;

/**
 * The list with a name for each element that says nothing itself: the first
 * text code draws in it, or else where it leads or what it shows.
 */
export function namedItems(
  source: string,
  list: SourceItemList,
  elements: readonly AstroElement[],
  textOf: (element: AstroElement) => string | null,
): SourceItemList {
  if (list.kind !== "elements") return list;
  return {
    ...list,
    items: list.items.map((item) => {
      const inside = elements.filter(
        ({ start, end }) => start >= item.start && end <= item.end,
      );
      const own = inside.find(({ start }) => start === item.start);
      if (!own || item.label !== unnamed(own.tag)) return item;
      for (const element of inside) {
        const text = textOf(element);
        if (text) return { ...item, label: text };
      }
      const address = /\s(?:href|to|src)="([^"]+)"/.exec(
        source.slice(item.start, item.end),
      )?.[1];
      return address ? { ...item, label: address } : item;
    }),
  };
}

/**
 * The innermost list of data that holds every one of `places`, where texts
 * the selection shows are written.
 */
export function dataItemList(
  path: string,
  source: string,
  places: readonly number[],
): SourceItemList | null {
  if (places.length === 0) return null;
  const program = programOf(path, source);
  if (!program) return null;
  const holds = ({ start, end }: Node) =>
    places.every((place) => place >= start && place < end);
  let found: Node | null = null;
  const visit = (node: Node, above: Node | null) => {
    if (!holds(node)) return;
    // A row that is itself a list is a name and its value, not a list of its
    // own: changing their places would say another thing.
    if (node.type === "ArrayExpression" && above?.type !== "ArrayExpression") {
      found = node;
    }
    for (const [name, value] of Object.entries(node)) {
      if (name === "loc" || name.endsWith("Comments")) continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) visit(child, node);
      }
    }
  };
  visit(program, null);
  const array = found as Node | null;
  const rows = array && (array.elements as (Node | null)[]);
  if (
    !array ||
    !rows ||
    rows.length > MAX_ITEMS ||
    rows.some((row) => !row || row.type === "SpreadElement")
  ) {
    return null;
  }
  const list: SourceList = {
    path,
    start: array.start,
    end: array.end,
    rows: rows.map((row) => [row!.start, row!.end] as const),
  };
  if (!isPlainSourceList(source, list)) return null;
  const at = rows.findIndex((row) => holds(row!));
  return {
    kind: "data",
    path,
    start: array.start,
    end: array.end,
    items: rows.map((row) => ({
      start: row!.start,
      end: row!.end,
      label: rowLabel(source, row!),
      copyable: isCopyableRow(source, [row!.start, row!.end]),
    })),
    current: at < 0 ? null : at,
  };
}

/**
 * The list whose rows the selection is drawn for. A row that is only a name
 * the code looks something up by, shown nowhere, has no copy: it would be the
 * very same item twice. `places` are those of the texts shown.
 */
export function mappedItemList(
  source: string,
  { path, start, row, whole }: MappedRows,
  places: readonly PlacedLiteral[],
): SourceItemList | null {
  const list = dataItemList(path, source, [start]);
  if (!list || list.start !== start || (row !== null && !list.items[row])) {
    return null;
  }
  const shown = places.filter(
    (place) =>
      place.path === path && place.start >= list.start && place.end <= list.end,
  );
  const isShown = shown.length > 0;
  // The key drawn says which row it is, and so does a text that only one of
  // them has. Where neither does, or they differ, it is not known: an edit
  // would be made to another item than the one the author sees.
  const said = new Set(
    shown.flatMap((place) => {
      const written = source.slice(place.start, place.end);
      const holding = list.items.flatMap(({ start, end }, index) =>
        source.slice(start, end).includes(written) ? [index] : [],
      );
      return place.seen && holding.length === 1 ? holding : [];
    }),
  );
  const [only] = said;
  const current =
    said.size > 1 || (row !== null && said.size === 1 && only !== row)
      ? null
      : (row ?? only ?? null);
  return {
    ...list,
    items: list.items.map((item) => ({
      ...item,
      copyable:
        item.copyable &&
        (isShown || /^\{/.test(source.slice(item.start, item.end))),
    })),
    current,
    whole: whole && current !== null,
  };
}

const classOf = ({ attributes }: AstroElement) =>
  attributes.class.state === "literal" ? attributes.class.value : "";

/**
 * The elements written one after another that the element is one of, or else
 * the nearest one around it: the same component, or the same tag and class.
 */
export function elementItemList(
  path: string,
  source: string,
  elements: readonly AstroElement[],
  key: string,
): SourceItemList | null {
  const own = findAstroElement(elements, key);
  if (!own) return null;
  const starts = new Map(elements.map((entry) => [entry.start, entry]));
  const around = elements
    .filter(({ start, end }) => start <= own.start && end >= own.end)
    .sort((one, other) => other.start - one.start);
  for (const element of around) {
    const isAlike = (other: AstroElement) =>
      other.tag === element.tag &&
      (/^[A-Z]|\./.test(element.tag) || classOf(other) === classOf(element));
    const items = [element];
    for (const side of ["before", "after"] as const) {
      for (
        let next = element[side] && starts.get(element[side][0]);
        next && isAlike(next);
        next = next[side] && starts.get(next[side][0])
      ) {
        if (side === "before") items.unshift(next);
        else items.push(next);
      }
    }
    if (items.length < 2 || items.length > MAX_ITEMS) continue;
    return {
      kind: "elements",
      path,
      start: items[0]!.start,
      end: items.at(-1)!.end,
      items: items.map((item) => ({
        start: item.start,
        end: item.end,
        label: elementLabel(source, item),
        copyable: copyOfElement(source, elements, item) !== null,
      })),
      current: items.indexOf(element),
    };
  }
  return null;
}

/**
 * `source` with the list changed, and where a place outside or inside the
 * items is then; null when that cannot be done safely. `elements` is the
 * view of `source`, for a list of elements.
 */
export function editItemList(
  source: string,
  list: SourceItemList,
  edit: SourceItemEdit,
  elements: readonly AstroElement[] = [],
): Readonly<{ source: string; at: (offset: number) => number | null }> | null {
  const spans = list.items.map(({ start, end }) => [start, end] as const);
  const span = spans[edit.index];
  if (!span) return null;
  let after: string | null = null;
  if (list.kind === "data") {
    const { path, start, end } = list;
    after = editSourceList(source, { path, start, end, rows: spans }, edit);
  } else if (edit.type === "move") {
    after =
      spans[edit.to] && edit.to !== edit.index
        ? moveSpans(source, spans, edit.index, edit.to)
        : null;
  } else {
    const element = elements.find(({ start }) => start === span[0]);
    const result =
      element &&
      editAstroElement(source, elements, element.key, { type: edit.type });
    after = result?.ok ? result.source : null;
  }
  if (after === null) return null;
  const delta = after.length - source.length;
  const at = (offset: number): number | null => {
    if (offset < spans[0]![0]) return offset;
    if (offset >= spans.at(-1)![1]) return offset + delta;
    const from = spans.findIndex(([, end]) => offset < end);
    if (edit.type === "remove") {
      return from === edit.index
        ? null
        : from < edit.index
          ? offset
          : offset + delta;
    }
    if (edit.type === "duplicate") {
      return from <= edit.index ? offset : offset + delta;
    }
    const order = spans.map((_, index) => index);
    order.splice(edit.to, 0, ...order.splice(edit.index, 1));
    let start = spans[0]![0];
    for (let index = 0; index < order.length; index += 1) {
      const moved = spans[order[index]!]!;
      if (order[index] === from) return start + offset - moved[0];
      start +=
        moved[1] - moved[0] + (spans[index + 1]?.[0] ?? 0) - spans[index]![1];
    }
    return null;
  };
  return { source: after, at };
}
