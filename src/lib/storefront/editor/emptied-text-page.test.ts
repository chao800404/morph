// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { elementContents } from "./component-uses";
import { createPreviewSelectionOverlays } from "./preview-selection-overlays";
import { planServedPagePatch } from "./served-page-patch";

describe("an emptied text on the page", () => {
  it("is among the contents; an empty decoration is not", () => {
    document.body.innerHTML = `<a data-morph-loc="src/a.tsx:1:1" href="/"><span
      data-morph-loc="src/a.tsx:2:1"></span><strong
      data-morph-loc="src/a.tsx:3:1"></strong><small
      data-morph-loc="src/a.tsx:4:1">80</small></a>`;
    expect(
      elementContents(document.querySelector("a")!).map(({ tag, empty }) => [
        tag,
        empty,
      ]),
    ).toEqual([
      ["a", undefined],
      ["strong", true],
      ["small", undefined],
    ]);
  });

  it("has a ring as high as a line of its text", () => {
    document.body.innerHTML = `<strong style="font-size:20px;line-height:30px"></strong>`;
    const overlays = createPreviewSelectionOverlays();
    const element = document.querySelector("strong")!;
    element.getBoundingClientRect = () => new DOMRect(10, 10, 0, 0);
    overlays.position({
      enabled: true,
      selected: { element, label: "Strong", tagName: "strong", kind: "custom" },
      hovered: null,
      selectedFrozen: false,
      inlineEditing: false,
    });
    const ring = element.nextElementSibling as HTMLElement;
    expect(ring.style.height).toBe("33px");
    expect(ring.style.width).toBe("63px");
    overlays.dispose();
  });

  it("is patched in place once the served page is empty too", () => {
    const page = (text: string) =>
      new DOMParser().parseFromString(
        `<body><h1>${text}</h1><p>Play</p></body>`,
        "text/html",
      );
    const live = page("Levels");
    const heading = live.querySelector("h1")!;
    (heading.firstChild as Text).data = "";
    const patch = planServedPagePatch(page("Levels"), page(""), live);
    expect(patch).not.toBeNull();
    patch!();
    expect(live.querySelector("h1")).toBe(heading);
    expect(heading.textContent).toBe("");
  });
});
