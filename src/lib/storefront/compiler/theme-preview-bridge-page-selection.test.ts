import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  findPreviewSelectionRestoreElement,
  resolvePageStandIn,
} from "../editor/preview-dom";
import { themePreviewBridgeEntrySource } from "./theme-preview-bridge-entry";

/**
 * Selecting a row of the tree on a page without sections. Every row there has
 * the page's route as its section, so the section says nothing about which
 * element was asked for.
 */
const BRIDGE = themePreviewBridgeEntrySource();
const at = (line: number) => `src/home.tsx:${line}:1`;

function bridge() {
  const start = BRIDGE.indexOf("function restoreSelectedTarget(");
  const source = BRIDGE.slice(start, BRIDGE.indexOf("\n}\n", start) + 3);
  return new Function(
    "findPreviewSelectionRestoreElement",
    "resolvePageStandIn",
    `let lastRestoreTarget = null, selectedSectionId = null, selectedItem = null;
     const appliedRoutePath = "/", overlays = null;
     const selectionStylePreview = { clear() {} };
     const previewSectionSelector = () => "[data-no-section]";
     const isEditorNode = () => false;
     const clearSelectionAttributes = () => {}, syncDragHandle = () => {}, drawOverlays = () => {};
     ${source}
     return {
       click(element) { selectedItem = resolvePageStandIn(element, { routePath: "/" }); },
       select(line) {
         lastRestoreTarget = { sectionId: "/", sourceLocation: line };
         restoreSelectedTarget(lastRestoreTarget);
         return selectedItem?.element ?? null;
       },
     };`,
  )(findPreviewSelectionRestoreElement, resolvePageStandIn) as {
    click(element: Element): void;
    select(location: string): HTMLElement | null;
  };
}

beforeAll(() => {
  if (typeof CSS === "undefined") {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: { escape: (value: string) => value },
    });
  }
});

afterEach(() => document.body.replaceChildren());

describe("selecting a tree row on a page without sections", () => {
  it("moves the canvas selection to the element that was asked for", () => {
    document.body.innerHTML = `<div data-morph-loc="${at(1)}"><span data-morph-loc="${at(2)}">a</span><span data-morph-loc="${at(3)}">b</span></div>`;
    const [first, second] = document.querySelectorAll("span");
    const page = bridge();
    page.click(first!);
    expect(page.select(at(3))).toBe(second);
    expect(page.select(at(2))).toBe(first);
  });

  it("keeps the copy already selected when its own row is asked for", () => {
    document.body.innerHTML = `<div data-morph-loc="${at(1)}"><b data-morph-loc="${at(2)}">1</b><b data-morph-loc="${at(2)}">2</b></div>`;
    const second = document.querySelectorAll("b")[1]!;
    const page = bridge();
    page.click(second);
    expect(page.select(at(2))).toBe(second);
  });

  it("keeps the element when an edit above it moved its place", () => {
    document.body.innerHTML = `<div data-morph-loc="${at(1)}"><i data-morph-loc="${at(2)}">a</i><i data-morph-loc="${at(3)}">b</i></div>`;
    const [first, second] = document.querySelectorAll("i");
    const page = bridge();
    page.click(second!);
    first!.setAttribute("data-morph-loc", at(3));
    second!.setAttribute("data-morph-loc", at(4));
    expect(page.select(at(3))).toBe(second);
  });
});
