import { it, expect } from "vitest";
import { layerWindow } from "./layer-window";
import {
  parseEditorToPreviewMessage,
  parsePreviewToEditorMessage,
  type PreviewEditableNode,
} from "./preview-protocol";
for (const astro of [true, false]) {
  const sectionId = astro ? "source:astro-tree" : "hero";
  function rows(deep = false): PreviewEditableNode[] {
    return Array.from({ length: 700 }, (_, i) => ({
      id: String(i),
      parentId: deep && i ? String(i - 1) : null,
      sectionId,
      label: "Item",
      kind: "custom",
      tagName: "p",
      target: { sectionId, nodeId: String(i) },
      ...(astro ? { astroLayer: { count: 1, index: 0, selected: false } } : {}),
    }));
  }
  it(sectionId + " pages 700 siblings without losing #650", () => {
    const window = layerWindow(rows(), new Map(), "649");
    expect(window).toHaveLength(500);
    expect(window.some((n) => n.id === "649")).toBe(true);
    expect(window.at(-1)?.branch?.more).toBe(200);
    expect(layerWindow(rows(), new Map(), undefined, "500").at(-1)?.id).toBe(
      "699",
    );
  });
  it(sectionId + " loads two levels then expands and follows selection", () => {
    const list = rows(true);
    expect(layerWindow(list, new Map()).length).toBe(2);
    expect(layerWindow(list, new Map([["1", true]])).length).toBe(3);
    const page = layerWindow(list, new Map(), "649");
    expect(page.some((n) => n.id === "649")).toBe(true);
    expect(page[0]?.branch?.omitted).toBeGreaterThan(0);
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: page,
      }),
    ).toBeTruthy();
  });
}
it("negotiates layer requests and keeps old structure messages readable", () => {
  const request = {
    type: "morph:storefront-preview-layers",
    revision: "v1",
    id: "row",
    action: "expand",
  };
  expect(parseEditorToPreviewMessage(request)).toEqual(request);
  expect(
    parseEditorToPreviewMessage({ ...request, action: "write" }),
  ).toBeNull();
  expect(
    parsePreviewToEditorMessage({
      type: "morph:storefront-preview-structure",
      nodes: [],
    }),
  ).toBeTruthy();
});
it("only carries a bounded structure revision on a fresh Start click", () => {
  const click = {
    type: "morph:storefront-preview-set-selection-mode",
    enabled: true,
    restoreTarget: { sectionId: "hero", nodeId: "title" },
    layerRevision: "rev1",
  };
  expect(parseEditorToPreviewMessage(click)).toMatchObject(click);
  expect(
    parseEditorToPreviewMessage({ ...click, layerRevision: "x".repeat(101) }),
  ).toBeNull();
});
it("preserves a page's full selected path even when more than 500 ancestors need a separate response", () => {
  const rows: PreviewEditableNode[] = Array.from({ length: 700 }, (_, i) => ({
    id: String(i),
    parentId: i ? String(i - 1) : null,
    sectionId: "hero",
    label: "Item",
    kind: "custom",
    tagName: "p",
    target: { sectionId: "hero", nodeId: String(i) },
  }));
  const page = layerWindow(rows, new Map(), "649");
  expect(page.length).toBeLessThanOrEqual(500);
  expect(page[0]?.branch?.trail?.length).toBe(150);
});
it("can reach every sibling beyond a second window while retaining selection", () => {
  const list: PreviewEditableNode[] = Array.from({ length: 1300 }, (_, i) => ({
    id: String(i),
    parentId: null,
    sectionId: "hero",
    label: "Item",
    kind: "custom",
    tagName: "p",
    target: { sectionId: "hero", nodeId: String(i) },
  }));
  const seen = new Set<string>();
  let focus: string | undefined;
  for (let i = 0; i < 3; i++) {
    const page = layerWindow(list, new Map(), "649", focus);
    expect(page.some((n) => n.id === "649")).toBe(true);
    for (const n of page) seen.add(n.id);
    focus = page.at(-1)?.branch?.next;
  }
  expect(seen.size).toBe(list.length);
});
