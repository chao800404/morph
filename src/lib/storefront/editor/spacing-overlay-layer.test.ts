// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createSpacingOverlays } from "./spacing-overlay-layer";

function box(element: HTMLElement, top: number) {
  element.getBoundingClientRect = () =>
    ({
      left: 0,
      top,
      width: 100,
      height: 40,
      right: 100,
      bottom: top + 40,
    }) as DOMRect;
  return element;
}

const shown = () =>
  [...document.querySelectorAll<HTMLElement>("[data-spacing-kind]")].filter(
    (strip) => strip.style.display === "block",
  );

describe("spacing drawn over the page", () => {
  let overlays: ReturnType<typeof createSpacingOverlays> | null = null;
  afterEach(() => {
    overlays?.dispose();
    document.body.innerHTML = "";
  });

  it("marks the selected element, and nothing once it is off", () => {
    document.body.innerHTML = `<p data-morph-loc="src/a.tsx:1:1" style="padding-top: 8px; margin-left: 4px"></p>`;
    const selected = box(document.querySelector("p")!, 10);
    overlays = createSpacingOverlays();
    overlays.position({ selected, hovered: null });
    expect(shown()).toHaveLength(0);

    overlays.setMode("selected");
    overlays.position({ selected, hovered: null });
    expect(shown().map((strip) => strip.textContent)).toEqual([
      "M L 4",
      "P T 8",
    ]);

    overlays.setMode("off");
    overlays.position({ selected, hovered: null });
    expect(shown()).toHaveLength(0);
  });

  it("marks every element written in the site's source that is on screen", () => {
    document.body.innerHTML =
      `<p data-morph-loc="src/a.tsx:1:1" style="padding-top: 8px"></p>`.repeat(
        3,
      );
    const [above, one, two] = document.querySelectorAll("p");
    box(above, -500);
    box(one, 10);
    box(two, 60);
    overlays = createSpacingOverlays();
    overlays.setMode("all");
    overlays.position({ selected: null, hovered: null });
    expect(shown().map((strip) => strip.style.top)).toEqual(["10px", "60px"]);
  });

  it("comes back after the page replaced its whole body", () => {
    overlays = createSpacingOverlays();
    overlays.setMode("selected");
    document.body.innerHTML = `<p style="padding-top: 8px"></p>`;
    overlays.position({
      selected: box(document.querySelector("p")!, 0),
      hovered: null,
    });
    expect(shown()).toHaveLength(1);
  });
});
