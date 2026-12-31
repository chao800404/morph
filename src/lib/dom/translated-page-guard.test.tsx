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
  // Still guarded: React takes the translated page down too.
  guardTranslatedPage();
  await act(async () => root.unmount());
  Object.assign(Node.prototype, { insertBefore, removeChild });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const press = () =>
  act(async () => {
    host.querySelector("button")!.click();
  });

it("takes a place beside a text that was translated away", () => {
  const parent = document.createElement("p");
  const text = parent.appendChild(document.createTextNode("Site"));
  const font = document.createElement("font");
  parent.replaceChild(font, text);
  const icon = document.createElement("i");
  // What React does next, and what the browser says to it.
  expect(() => parent.insertBefore(icon, text)).toThrow();
  expect(() => parent.removeChild(text)).toThrow();

  guardTranslatedPage();
  parent.insertBefore(icon, text);
  parent.removeChild(text);
  expect([...parent.childNodes]).toEqual([font, icon]);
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
