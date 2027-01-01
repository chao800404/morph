// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { themePreviewBridgeEntrySource } from "../compiler/theme-preview-bridge-entry";
import { onDisabledControlPress } from "./preview-dom";

const press = vi.fn<(event: PointerEvent) => void>();
let stop: () => void;

const send = (
  type: "pointerdown" | "pointerup" | "pointercancel",
  id: string,
  init: MouseEventInit = {},
) =>
  document
    .getElementById(id)!
    .dispatchEvent(new MouseEvent(type, { bubbles: true, ...init }));

beforeEach(() => {
  press.mockClear();
  document.body.innerHTML = `
    <button id="locked" disabled><svg id="icon"></svg></button>
    <button id="open"><span id="inside">Go</span></button>
    <fieldset disabled><input id="field" /><p id="note">Note</p></fieldset>`;
  stop = onDisabledControlPress(window, press);
});
afterEach(() => stop());

it.each(["locked", "icon", "field"])("tells of a press on %s", (id) => {
  let target: EventTarget | null = null;
  press.mockImplementationOnce((event) => {
    target = event.target;
  });
  send("pointerdown", id);
  expect(press).not.toHaveBeenCalled();
  send("pointerup", id);
  expect(press).toHaveBeenCalledOnce();
  expect(target).toBe(document.getElementById(id));
});

it.each(["open", "inside", "note"])("leaves %s to its own click", (id) => {
  send("pointerdown", id);
  send("pointerup", id);
  expect(press).not.toHaveBeenCalled();
});

it("takes no drag, other button, cancelled or half press for one", () => {
  send("pointerdown", "locked");
  send("pointerup", "locked", { clientX: 40 });
  send("pointerdown", "locked", { button: 2 });
  send("pointerup", "locked", { button: 2 });
  send("pointerdown", "locked");
  send("pointercancel", "locked");
  send("pointerup", "locked");
  send("pointerdown", "open");
  send("pointerup", "locked");
  expect(press).not.toHaveBeenCalled();
});

it("is what the Live Preview selects with, next to the click", () => {
  const bridge = themePreviewBridgeEntrySource();
  expect(bridge).toContain(
    'window.addEventListener("click", takeClick, { capture: true });',
  );
  expect(bridge).toContain("onDisabledControlPress(window, takeClick);");
});

it("shows a disabled control as something to click, only while selecting", () => {
  const css = /editorStyle\.textContent = `([\s\S]*?)`;/.exec(
    themePreviewBridgeEntrySource(),
  )![1]!;
  const style = document.createElement("style");
  // jsdom goes by order alone and leaves `!important` out.
  style.textContent = `button:disabled { cursor: not-allowed; } ${css}`;
  document.head.appendChild(style);
  const cursor = (id: string) =>
    getComputedStyle(document.getElementById(id)!).cursor;
  expect(cursor("locked")).toBe("not-allowed");
  document.documentElement.toggleAttribute(
    "data-storefront-editor-selection-enabled",
    true,
  );
  expect(cursor("locked")).toBe("pointer");
  expect(cursor("icon")).toBe("pointer");
  document.documentElement.removeAttribute(
    "data-storefront-editor-selection-enabled",
  );
  style.remove();
});
