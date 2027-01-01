// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPreviewSelectionOverlays,
  isPreviewEditorUiMutation,
} from "./preview-selection-overlays";

/** The rings: fixed, aria-hidden, and above everything the Theme can reach. */
const ringsInDocument = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>("div[aria-hidden='true']"),
  ).filter((element) => element.style.position === "fixed");

describe("the selection rings and the body they live in", () => {
  // One document per file, so each test starts from a body of its own.
  beforeEach(() => {
    document.documentElement.replaceChild(
      document.createElement("body"),
      document.body,
    );
  });

  it("puts them in the document it was created in", () => {
    createPreviewSelectionOverlays();
    expect(ringsInDocument()).toHaveLength(2);
  });

  /**
   * A Theme that owns its document shell is mounted on the document, so React
   * replaces `<body>` on its first commit. The rings were appended to the body
   * that existed when the bridge loaded: every one of them went on being drawn
   * correctly, into a tree nobody could see. Selection still worked, and looked
   * to the author exactly like it had stopped.
   */
  it("follows the body when React replaces it", () => {
    const overlays = createPreviewSelectionOverlays();
    expect(ringsInDocument()).toHaveLength(2);

    document.documentElement.replaceChild(
      document.createElement("body"),
      document.body,
    );
    expect(ringsInDocument()).toHaveLength(0);

    // Positioning is the one moment it matters, and the only one that runs on
    // every commit that could have moved them.
    overlays.position({
      enabled: true,
      selected: null,
      hovered: null,
      selectedFrozen: false,
      inlineEditing: false,
    });
    expect(ringsInDocument()).toHaveLength(2);
  });

  it("does not add a second pair when the body is untouched", () => {
    const overlays = createPreviewSelectionOverlays();
    for (let index = 0; index < 3; index += 1) {
      overlays.position({
        enabled: true,
        selected: null,
        hovered: null,
        selectedFrozen: false,
        inlineEditing: false,
      });
    }
    expect(ringsInDocument()).toHaveLength(2);
  });
});

/**
 * What the structure observer may leave out when the Theme owns <body>: only
 * the overlays' own changes, recognised by identity, never by a marker.
 */
describe("telling the overlays' own changes from the Theme's", () => {
  beforeEach(() => {
    document.documentElement.replaceChild(
      document.createElement("body"),
      document.body,
    );
  });

  /** Runs `change` under an observer like the bridge's and returns the records. */
  async function recordsOf(change: () => void) {
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    change();
    await Promise.resolve();
    records.push(...observer.takeRecords());
    observer.disconnect();
    return records;
  }

  it("leaves out a change inside an overlay, such as its label", async () => {
    const overlays = createPreviewSelectionOverlays();
    const label = ringsInDocument()[0]!.querySelector("span")!;
    const records = await recordsOf(() => {
      label.textContent = "Heading";
      ringsInDocument()[0]!.style.top = "12px";
    });
    expect(records.length).toBeGreaterThan(0);
    expect(
      records.every((record) =>
        isPreviewEditorUiMutation(record, overlays.owns),
      ),
    ).toBe(true);
  });

  it("leaves out an overlay being put back into a replaced body", async () => {
    const overlays = createPreviewSelectionOverlays();
    const [first] = ringsInDocument();
    const records = await recordsOf(() => {
      first!.remove();
      document.body.appendChild(first!);
    });
    expect(records.length).toBeGreaterThan(0);
    expect(
      records.every((record) =>
        isPreviewEditorUiMutation(record, overlays.owns),
      ),
    ).toBe(true);
  });

  it("keeps a Theme node added to or removed from the body", async () => {
    const overlays = createPreviewSelectionOverlays();
    const section = document.createElement("section");
    const added = await recordsOf(() => document.body.appendChild(section));
    const removed = await recordsOf(() => section.remove());
    for (const record of [...added, ...removed]) {
      expect(isPreviewEditorUiMutation(record, overlays.owns)).toBe(false);
    }
  });

  it("keeps a change of a Theme element's attributes or text", async () => {
    const overlays = createPreviewSelectionOverlays();
    const heading = document.createElement("h1");
    heading.textContent = "Before";
    document.body.appendChild(heading);
    const records = await recordsOf(() => {
      heading.setAttribute("data-storefront-field", "heading");
      heading.className = "text-xl";
      heading.firstChild!.textContent = "After";
    });
    expect(records.length).toBe(3);
    for (const record of records) {
      expect(isPreviewEditorUiMutation(record, overlays.owns)).toBe(false);
    }
  });

  it("keeps a change that adds a Theme node together with an overlay", async () => {
    const overlays = createPreviewSelectionOverlays();
    const [first] = ringsInDocument();
    first!.remove();
    const both = document.createDocumentFragment();
    both.append(first!, document.createElement("main"));
    const records = await recordsOf(() => document.body.appendChild(both));
    expect(records).toHaveLength(1);
    expect(isPreviewEditorUiMutation(records[0]!, overlays.owns)).toBe(false);
  });

  it("does not trust a marker: a Theme element dressed as editor UI is still the Theme's", async () => {
    const overlays = createPreviewSelectionOverlays();
    const disguised = document.createElement("div");
    disguised.setAttribute("aria-hidden", "true");
    disguised.setAttribute("data-morph-editor-ui", "");
    disguised.style.position = "fixed";
    const records = await recordsOf(() => document.body.appendChild(disguised));
    expect(records).toHaveLength(1);
    expect(isPreviewEditorUiMutation(records[0]!, overlays.owns)).toBe(false);
  });
});

describe("the bar over the selection", () => {
  beforeEach(() => document.body.replaceChildren());

  const at = (top: number, left = 10) => {
    const element = document.createElement("h1");
    document.body.appendChild(element);
    element.getBoundingClientRect = () =>
      ({
        top,
        left,
        width: 100,
        height: 60,
        right: left + 100,
        bottom: top + 60,
      }) as DOMRect;
    return {
      enabled: true,
      selected: {
        element,
        label: "Heading",
        tagName: "h1",
        kind: "heading" as never,
      },
      hovered: null,
      selectedFrozen: false,
      inlineEditing: false,
    };
  };
  const button = (action: string) =>
    document.querySelector<HTMLElement>(
      `[data-storefront-editor-action="${action}"]`,
    );

  it("has no buttons unless they are asked for", () => {
    createPreviewSelectionOverlays();
    expect(button("comment")).toBeNull();
  });

  it("says which button was pressed, the icon in it included", () => {
    const overlays = createPreviewSelectionOverlays({ actions: true });
    expect(overlays.actionAt(button("comment")!.querySelector("path"))).toBe(
      "comment",
    );
    expect(overlays.actionAt(button("code"))).toBe("code");
    expect(overlays.actionAt(button("code")!.parentElement)).toBeNull();
    expect(overlays.owns(button("code"))).toBe(true);
  });

  it("offers typing only on a text that can be typed over", () => {
    const overlays = createPreviewSelectionOverlays({ actions: true });
    overlays.position(at(200));
    expect(button("text")!.style.display).toBe("none");
    overlays.position({ ...at(200), textEditable: true });
    expect(button("text")!.style.display).toBe("inline-grid");
  });

  it.each([
    ["an empty cell that has a size of its own", 60, "0px", "63px"],
    ["an emptied text with nothing but its padding left", 16, "8px", "123px"],
    ["an emptied text with no width", 0, "0px", "123px"],
  ])("goes around %s", (_, width, padding, drawn) => {
    const overlays = createPreviewSelectionOverlays();
    const state = at(200);
    const cell = document.createElement("button");
    cell.style.paddingLeft = padding;
    cell.style.paddingRight = padding;
    document.body.appendChild(cell);
    cell.getBoundingClientRect = () =>
      ({ top: 200, left: 10, width, height: 60 }) as DOMRect;
    overlays.position({
      ...state,
      selected: { ...state.selected, element: cell, tagName: "button" },
    });
    expect(ringsInDocument()[0]!.style.width).toBe(drawn);
  });

  it("names an element once when its name is its tag", () => {
    const overlays = createPreviewSelectionOverlays({ actions: true });
    const tag = (label: string, tagName: string) => {
      const state = at(200);
      overlays.position({
        ...state,
        selected: { ...state.selected, label, tagName },
      });
      const shown = Array.from(document.querySelectorAll("span")).find(
        ({ textContent }) => textContent === `<${tagName}>`,
      )!;
      return shown.style.display;
    };
    expect(tag("Img", "img")).toBe("none");
    expect(tag("Main#main-content", "main")).toBe("none");
    expect(tag("Heading", "h1")).toBe("");
  });

  it("stays in sight at the top and the right of the page", () => {
    const overlays = createPreviewSelectionOverlays({ actions: true });
    const bar = button("code")!.parentElement!;
    overlays.position(at(200));
    expect([bar.style.bottom, bar.style.left]).toEqual(["100%", "-2px"]);
    overlays.position(at(4));
    expect(bar.style.top).toBe("calc(100% + 6px)");
    overlays.position(at(-120, window.innerWidth - 100));
    expect([bar.style.bottom, bar.style.top]).toEqual(["auto", "125.5px"]);
    // 240 wide and 4 from the edge, for an element that starts 100 from it.
    expect(bar.style.left).toBe("-144.5px");
  });

  describe("on a canvas that cuts the page's sides off", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("stays in the part that can be seen, and follows it", () => {
      const seen: Array<(rect: Partial<DOMRect>) => void> = [];
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(callback: (entries: unknown[]) => void) {
            seen.push((intersectionRect) => callback([{ intersectionRect }]));
          }
          observe(element: Element) {
            if (element === document.documentElement) looks += 1;
          }
          disconnect() {}
        },
      );
      let looks = 0;
      const overlays = createPreviewSelectionOverlays({ actions: true });
      const bar = button("code")!.parentElement!;
      const page = seen[0]!;
      // The ring of an element at the page's left edge starts at -1.5.
      overlays.position(at(0, 0));
      page({ left: 105, top: 0, right: 900, width: 795 });
      expect(bar.style.left).toBe("108.5px");
      // Moved to where nothing is cut: back on the element.
      page({ left: -1.5, top: 0, right: 900, width: 901 });
      expect(bar.style.left).toBe("-2px");
      // Cut at the top: under that edge, not under the page's.
      page({ left: 105, top: 50, right: 900, width: 795 });
      expect(bar.style.top).toBe("55.5px");
      // Read while the canvas was still growing: asked again until it is done.
      vi.useFakeTimers();
      const asked = looks;
      page({ left: 105, top: 50, right: 800, width: 695 });
      vi.advanceTimersByTime(200);
      expect(looks).toBe(asked + 1);
      page({ left: 105, top: 50, right: 800, width: 695 });
      vi.advanceTimersByTime(1_000);
      expect(looks).toBe(asked + 1);
      vi.useRealTimers();
      // Out of sight altogether: it stays where it was.
      page({ left: 0, top: 0, right: 0, width: 0 });
      expect(bar.style.left).toBe("108.5px");
    });
  });
});
