import { describe, expect, it } from "vitest";

import { keepSamePreviewStructure } from "./page-structure";
import type { PreviewEditableNode } from "./preview-protocol";

const node = (line: number, label = "Div") =>
  ({
    id: `/:loc:src/a.tsx:${line}:1`,
    parentId: null,
    sectionId: "/",
    label,
    kind: "container",
    tagName: "div",
    target: { sectionId: "/", sourceLocation: `src/a.tsx:${line}:1` },
  }) as PreviewEditableNode;
const structure = (...nodes: PreviewEditableNode[]) => ({
  key: "frame-1",
  routePath: "/",
  nodes,
});

describe("a structure report that repeats", () => {
  it("keeps the one held, so nothing renders for it", () => {
    const held = structure(node(1), node(2));
    expect(keepSamePreviewStructure(held, structure(node(1), node(2)))).toBe(
      held,
    );
  });

  it("takes anything that differs", () => {
    const held = structure(node(1), node(2));
    for (const next of [
      structure(node(1)),
      structure(node(2), node(1)),
      structure(node(1), node(2, "Div ×2")),
      { ...structure(node(1), node(2)), key: "frame-2" },
      { ...structure(node(1), node(2)), routePath: "/about" },
    ]) {
      expect(keepSamePreviewStructure(held, next)).toBe(next);
    }
    expect(keepSamePreviewStructure(null, held)).toBe(held);
  });
});
