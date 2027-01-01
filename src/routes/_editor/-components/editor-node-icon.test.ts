import { expect, it } from "vitest";

import type { SelectionKind } from "@/lib/storefront/editor/selection-taxonomy";

import { editableNodeIcon } from "./editor-node-icon";

const nameOf = (
  kind: SelectionKind,
  tagName: string,
  label = tagName.charAt(0).toUpperCase() + tagName.slice(1),
  hasChildren?: boolean,
) => editableNodeIcon({ kind, tagName, label }, hasChildren).name;

it("tells music, film, a map and an embedded page apart", () => {
  expect(nameOf("audio", "audio", "Game Music")).toBe("audio");
  expect(nameOf("video", "video")).toBe("video");
  expect(nameOf("map", "map")).toBe("map");
  expect(nameOf("iframe", "iframe")).toBe("embed");
});

it("draws what only holds other things as a box, and only a component as one", () => {
  expect(nameOf("custom", "div")).toBe("box");
  expect(nameOf("custom", "div", "Div ×3")).toBe("box");
  expect(nameOf("custom", "main", "Main#main-content")).toBe("box");
  // `role="group"` does not make a box one that folds.
  expect(nameOf("details", "div")).toBe("box");
  expect(nameOf("custom", "section")).toBe("section");
  expect(nameOf("custom", "div", "Game Home Page")).toBe("component");
  expect(nameOf("custom", "section", "Hero Banner")).toBe("component");
});

it("gives each text, list and picture tag its own icon", () => {
  expect(nameOf("custom", "strong")).toBe("bold");
  expect(nameOf("custom", "small")).toBe("small");
  expect(nameOf("paragraph", "p")).toBe("paragraph");
  expect(nameOf("heading", "h2")).toBe("h2");
  expect(nameOf("navigation", "nav")).toBe("navigation");
  expect(nameOf("list", "ol")).toBe("ordered-list");
  expect(nameOf("svg", "svg")).toBe("vector");
  expect(nameOf("image", "img")).toBe("image");
});

it("reads a span as text until it holds something", () => {
  expect(nameOf("custom", "span", "Span", false)).toBe("text");
  expect(nameOf("custom", "span", "Span", true)).toBe("box");
});
