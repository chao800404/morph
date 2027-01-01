/**
 * Adding, moving and removing the rows of a list written in a Theme's source.
 *
 * Only whole rows change places; every other character stays. A list with
 * anything but commas and space between its rows (a comment) says something
 * about their order that this cannot carry along, and is left to Code.
 */
import { parseExpression } from "@babel/parser";

import type { SourceList } from "./component-fields";

export type SourceListEdit =
  | Readonly<{ type: "add" }>
  | Readonly<{ type: "remove"; index: number }>
  /** A copy of the row, right after it. */
  | Readonly<{ type: "duplicate"; index: number }>
  | Readonly<{ type: "move"; index: number; to: number }>;

type Node = { type: string; start: number; end: number } & Record<string, any>;

/** The list at its place in `source`, if that is what stands there. */
function listAt(source: string, list: SourceList): Node[] | null {
  try {
    const node = parseExpression(source.slice(list.start, list.end), {
      plugins: ["typescript", "jsx"],
    }) as unknown as Node;
    if (node.type !== "ArrayExpression") return null;
    const rows = node.elements as (Node | null)[];
    return rows.length === list.rows.length &&
      rows.every(
        (row, index) =>
          row &&
          row.start + list.start === list.rows[index]![0] &&
          row.end + list.start === list.rows[index]![1],
      )
      ? (rows as Node[])
      : null;
  } catch {
    return null;
  }
}

/** Whether only commas and space stand around the rows. */
export function isPlainSourceList(source: string, list: SourceList): boolean {
  if (list.rows.length === 0 || !listAt(source, list)) return false;
  const gaps = [...list.rows, [list.end - 1, list.end] as const].map(
    ([start], index) =>
      source.slice(
        index === 0 ? list.start + 1 : list.rows[index - 1]![1],
        start,
      ),
  );
  return gaps.every((gap) => /^[\s,]*$/.test(gap));
}

/**
 * Whether a copy of the row can stand beside it. A row that is itself a list
 * may be a name and its value, and a second of the same name is an error.
 */
export const isCopyableRow = (source: string, [start, end]: readonly [number, number]) =>
  !/^\[/.test(source.slice(start, end));

/** A copy of a row, with a name of its own where rows are told apart by one. */
function copyOf(source: string, row: Node, list: SourceList, rows: Node[]) {
  const text = source.slice(list.start + row.start, list.start + row.end);
  if (row.type !== "ObjectExpression") return text;
  const names = (of: Node) =>
    ((of.properties ?? []) as Node[]).filter(
      ({ type, key, value }) =>
        type === "ObjectProperty" &&
        /^(?:id|key|slug)$/.test(key.name ?? key.value ?? "") &&
        /^(?:String|Numeric)Literal$/.test(value.type),
    );
  const nameOf = ({ key }: Node): string => key.name ?? key.value;
  let copy = text;
  // The last first: a longer name moves what comes after it.
  for (const property of names(row).reverse()) {
    const held = property.value as Node;
    const taken = new Set(
      rows.flatMap((other) =>
        names(other)
          .filter((entry) => nameOf(entry) === nameOf(property))
          .map(({ value }) => value.value),
      ),
    );
    let next: string | number;
    if (held.type === "NumericLiteral") {
      next = Math.max(...[...taken].map((value) => Number(value) || 0)) + 1;
    } else {
      let count = 2;
      while (taken.has(`${held.value}-${count}`)) count += 1;
      next = `${held.value}-${count}`;
    }
    const quote = text[held.start - row.start]!;
    const written =
      typeof next === "number"
        ? String(next)
        : `${quote}${JSON.stringify(next)
            .slice(1, -1)
            .replaceAll(
              quote === '"' ? "\u0000" : quote,
              `\\${quote}`,
            )}${quote}`;
    copy =
      copy.slice(0, held.start - row.start) +
      written +
      copy.slice(held.end - row.start);
  }
  return copy;
}

/** `source` with one span at another's place; what is between them stays. */
export function moveSpans(
  source: string,
  spans: readonly (readonly [number, number])[],
  index: number,
  to: number,
): string {
  const order = spans.map((_, at) => at);
  order.splice(to, 0, ...order.splice(index, 1));
  return (
    source.slice(0, spans[0]![0]) +
    order
      .map(
        (from, at) =>
          source.slice(...spans[from]!) +
          source.slice(spans[at]![1], spans[at + 1]?.[0] ?? spans[at]![1]),
      )
      .join("") +
    source.slice(spans.at(-1)![1])
  );
}

/** `source` with the list changed; null when that cannot be done safely. */
export function editSourceList(
  source: string,
  list: SourceList,
  edit: SourceListEdit,
): string | null {
  const nodes = listAt(source, list);
  if (!nodes || !isPlainSourceList(source, list)) return null;
  const { rows } = list;
  let after: string;
  let count = rows.length;
  if (edit.type === "add") {
    const last = rows.at(-1)!;
    const before = source.slice(
      rows.length > 1 ? rows.at(-2)![1] : list.start + 1,
      last[0],
    );
    const space = before.replace(/,/g, "") || " ";
    after =
      source.slice(0, last[1]) +
      `,${space}${copyOf(source, nodes.at(-1)!, list, nodes)}` +
      source.slice(last[1]);
    count += 1;
  } else if (edit.type === "remove") {
    // The last row left is what a new one is made from.
    if (!rows[edit.index] || rows.length === 1) return null;
    const [start, end] = rows[edit.index]!;
    const next = rows[edit.index + 1];
    after = next
      ? source.slice(0, start) + source.slice(next[0])
      : source.slice(0, rows[edit.index - 1]![1]) + source.slice(end);
    count -= 1;
  } else if (edit.type === "duplicate") {
    const row = rows[edit.index];
    if (!row || !isCopyableRow(source, row)) return null;
    const before = source.slice(
      edit.index > 0 ? rows[edit.index - 1]![1] : list.start + 1,
      row[0],
    );
    const space = before.replace(/,/g, "") || " ";
    after =
      source.slice(0, row[1]) +
      `,${space}${copyOf(source, nodes[edit.index]!, list, nodes)}` +
      source.slice(row[1]);
    count += 1;
  } else {
    const { index, to } = edit;
    if (!rows[index] || !rows[to] || index === to) return null;
    after = moveSpans(source, rows, index, to);
  }
  try {
    const written = parseExpression(
      after.slice(list.start, list.end + after.length - source.length),
      { plugins: ["typescript", "jsx"] },
    ) as unknown as Node;
    return written.type === "ArrayExpression" &&
      written.elements.length === count
      ? after
      : null;
  } catch {
    return null;
  }
}
