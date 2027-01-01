import { expect, it } from "vitest";

import {
  componentComputedTexts,
  isElementFilledFromState,
} from "./text-origin";

const PATH = "src/game/board.tsx";
const SOURCE = `import { useMemo, useState } from "react";
import { copy } from "../copy";
export function Board({ size, rows }) {
  const [cells, setCells] = useState([]);
  const [seconds] = useState(0);
  const count = useMemo(() => cells.filter(Boolean).length, [cells]);
  return (
    <main>
      <b>{format(seconds)}</b>
      <i>{count}</i>
      <u>{size}</u>
      <s>{total(setCells)}</s>
      <em>{unknown.seconds}</em>
      <div>
        {rows.map((row, at) => {
          const state = cells[at] ?? "empty";
          return (
            <button onClick={() => setCells([])}>
              {state === "cat" ? <span>x</span> : null}
            </button>
          );
        })}
      </div>
      <p>{size > 3 ? <span>big</span> : null}</p>
      <nav><h2>Title</h2>{seconds ? <a>More</a> : null}</nav>
      <ul>{["a", "b"].map((name) => <li className={cells[name]}>{name}</li>)}</ul>
      <ol>{cells.map((cell) => <li key={cell}>{cell}</li>)}</ol>
      <strong>{seconds}</strong>
    </main>
  );
}
`;
const keyOf = (snippet: string) => {
  const before = SOURCE.slice(0, SOURCE.indexOf(snippet));
  const lines = before.split("\n");
  return `${lines.length}:${lines.at(-1)!.length + 1}`;
};
const read = (path: string) => (path === PATH ? SOURCE : undefined);

it.each([
  ["<b>", "0:05", true],
  ["<i>", "3", true],
  ["<strong>", "3", true],
  ["<u>", "5", false],
  ["<s>", "5", false],
  ["<em>", "5", false],
])("says of %s whether the page sets it as it runs", (tag, shown, runtime) => {
  const [text] = componentComputedTexts({
    path: PATH,
    key: keyOf(tag),
    read,
    renderPath: [],
    shown,
  });
  expect(text).toMatchObject({ origin: null });
  expect(text!.runtime === true).toBe(runtime);
});

it.each([
  ["<button", true],
  ["<ol>", true],
  ["<p>", false],
  ["<nav>", false],
  ["<ul>", false],
  ["<div>", false],
])("says of %s whether state alone fills it", (tag, filled) => {
  expect(isElementFilledFromState({ path: PATH, key: keyOf(tag), read })).toBe(
    filled,
  );
});

it.each([
  ['import { useState as useIt } from "react";', "useIt(0)", "n", true],
  ['import * as R from "react";', "R.useState(0)", "n", true],
  ['import { useState } from "./store";', "useState(0)", "n", false],
  ["function useState() { return [1]; }", "useState(0)", "n", false],
  ['import { useState } from "react";', "useState(0)", "card.title", false],
  ['import { useState } from "react";', "useState(0)", "card.score", true],
  ['import { useState } from "react";', "useState(0)", "({ ...card }).score", true],
  ['import { useState } from "react";', "useState(0)", "spread.score", true],
  [
    'import { useState } from "react";',
    "useState(0)",
    "(fmt as ((n: number) => string) | undefined)",
    false,
  ],
])("with `%s` and %s says of %s whether it is state", (head, hook, drawn, runtime) => {
  const source = `${head}
export function Card({ id, fmt }) {
  const [n] = ${hook};
  const card = { title: titleOf(id), score: n }, spread = { ...card };
  return <b>{${drawn}}</b>;
}`;
  const [text] = componentComputedTexts({
    path: PATH,
    key: "5:10",
    read: (path) => (path === PATH ? source : undefined),
    renderPath: [],
    shown: "3",
  });
  expect(text!.runtime === true).toBe(runtime);
});
