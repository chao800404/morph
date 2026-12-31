import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guardTranslatedPage } from "./translated-page-guard";

const { insertBefore, removeChild } = Node.prototype;
let root: Root;
let host: HTMLElement;

/** What Google Translate does to every text on the page. */
function translate() {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  const texts: Node[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode);
  for (const text of texts) {
    const font = document.createElement("font");
    font.textContent = `[${text.textContent}]`;
    text.parentNode!.replaceChild(font, text);
  }
}

function Step() {
  const [done, setDone] = useState(false);
  return (
    <button onClick={() => setDone(!done)}>
      {done ? <b /> : <i />}
      Site
      {done ? null : "to do"}
    </button>
  );
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<Step />));
  translate();
});
afterEach(async () => {
  Object.assign(Node.prototype, { insertBefore, removeChild });
  // The unguarded case leaves React unable to take its own page down.
  try {
    await act(async () => root.unmount());
  } catch {}
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const press = () =>
  act(async () => {
    host.querySelector("button")!.click();
  });

it("is the failure translation causes without the guard", async () => {
  await expect(press()).rejects.toThrow();
});

it("goes on working once guarded", async () => {
  guardTranslatedPage();
  await press();
  expect(host.querySelector("b")).not.toBeNull();
  expect(host.querySelector("i")).toBeNull();
  await press();
  expect(host.querySelector("i")).not.toBeNull();
});

it("still throws for a misplaced element", () => {
  guardTranslatedPage();
  const stranger = document.createElement("p");
  expect(() => host.removeChild(stranger)).toThrow();
  expect(() =>
    host.insertBefore(document.createElement("p"), stranger),
  ).toThrow();
});
