import {
  INLINE_EDIT_OUTSET_PX,
  isSelectionOverlayTextFallbackCandidate,
  outsetOverlayBounds,
  selectionOverlayGeometry,
  type SelectionOverlayBounds,
} from "./selection-overlay-geometry";
import {
  isEmptyTextElement,
  PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE,
} from "./preview-empty-text-layout";
import type { SelectionKind } from "./selection-taxonomy";

/**
 * The blue ring the editor draws around what is selected, and the dashed one
 * that follows the pointer.
 *
 * Owned here rather than by whichever preview happens to be rendering,
 * because the two previews must not disagree about what is highlighted or
 * where its edge is. Everything it needs arrives as state on each call: it
 * holds the elements it created and nothing else, so it has no opinion about
 * how selection is tracked.
 */

export type PreviewOverlayItem = Readonly<{
  element: HTMLElement;
  label: string;
  tagName: string;
  /**
   * Supplied rather than derived, so deciding what kind of thing is selected
   * stays with selection and this stays about drawing.
   */
  kind: SelectionKind;
}>;

export type PreviewOverlayState = Readonly<{
  /** Off means neither ring is drawn, whatever else is true. */
  enabled: boolean;
  selected: PreviewOverlayItem | null;
  hovered: PreviewOverlayItem | null;
  /**
   * The selection is mid-settle, so its ring is held where it is rather than
   * chased across a layout that is still moving.
   */
  selectedFrozen: boolean;
  /** Inline editing needs a little more room around the text it edits. */
  inlineEditing: boolean;
  /** Whether the selected text can be typed over, which offers its button. */
  textEditable?: boolean;
}>;

/** What the bar over the selection can do besides naming it. */
export type PreviewSelectionAction = "text" | "comment" | "code";

const ACTIONS: readonly Readonly<{
  action: PreviewSelectionAction;
  title: string;
  /** Lucide's pencil, message-square and code, drawn without the Theme's styles. */
  paths: readonly string[];
}>[] = [
  {
    action: "text",
    title: "Edit text (double-click)",
    paths: [
      "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
      "m15 5 4 4",
    ],
  },
  {
    action: "comment",
    title: "Comment",
    paths: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  },
  {
    action: "code",
    title: "Open in Code",
    paths: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  },
];

/** The bar's own height and the gap under it. */
const ACTION_BAR_ROOM_PX = 38;
/** About as wide as a bar gets, for before it has been drawn. */
const ACTION_BAR_WIDTH_PX = 240;
/** What a label keeps from the edge of what can be seen. */
const LABEL_MARGIN_PX = 4;

const actionButton = ({ action, title, paths }: (typeof ACTIONS)[number]) => {
  const button = document.createElement("span");
  button.dataset.storefrontEditorAction = action;
  button.title = title;
  Object.assign(button.style, {
    display: "inline-grid",
    placeItems: "center",
    alignSelf: "center",
    flex: "0 0 auto",
    width: "26px",
    height: "26px",
    borderRadius: "5px",
    color: "inherit",
    cursor: "pointer",
    pointerEvents: "auto",
  });
  button.addEventListener("pointerenter", () => {
    button.style.background = "hsl(0 0% 100% / 0.12)";
  });
  button.addEventListener("pointerleave", () => {
    button.style.background = "transparent";
  });
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  Object.assign(icon.style, {
    display: "block",
    width: "14px",
    height: "14px",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "2",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    pointerEvents: "none",
  });
  for (const shape of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", shape);
    icon.appendChild(path);
  }
  button.appendChild(icon);
  return button;
};

export type PreviewSelectionOverlays = Readonly<{
  /** Exposed so the reorder gesture can be attached by whoever owns it. */
  dragHandle: HTMLElement;
  setDragHandle(visible: boolean, title?: string): void;
  position(state: PreviewOverlayState): void;
  /** The action whose button `node` is, or is inside. */
  actionAt(node: EventTarget | null): PreviewSelectionAction | null;
  /**
   * Whether `node` is one of these overlays or inside one, by identity —
   * never by a marker a Theme could put on its own elements.
   */
  owns(node: Node | null): boolean;
  dispose(): void;
}>;

/** How long after a change of the canvas the page's visible part is read again. */
const CANVAS_STEP_MS = 150;
/** Told at every hundredth more or less of the page that can be seen. */
const PAGE_SHARES = Array.from({ length: 101 }, (_, index) => index / 100);

/**
 * Whether a DOM mutation is only the editor's own overlays changing.
 *
 * The overlays are appended to `<body>`. A Theme that owns the whole document
 * — a TanStack Start preview — is observed from `<body>`, so without this
 * every overlay update read as a change of the page's structure: the editor
 * answered it, the overlays updated again, and the reports never stopped.
 *
 * Only what the overlays own is left out. A mutation inside an overlay, or
 * one that only adds or removes overlay elements, is the editor's; any
 * mutation that touches a Theme node, alone or together with an overlay, is
 * the Theme's and is still reported.
 */
export function isPreviewEditorUiMutation(
  mutation: Pick<
    MutationRecord,
    "type" | "target" | "addedNodes" | "removedNodes"
  >,
  owns: (node: Node | null) => boolean,
): boolean {
  if (owns(mutation.target)) return true;
  if (mutation.type !== "childList") return false;
  const changed = [
    ...Array.from(mutation.addedNodes),
    ...Array.from(mutation.removedNodes),
  ];
  return changed.length > 0 && changed.every((node) => owns(node));
}

/** How wide a box is without its padding and border. */
function contentWidth(element: HTMLElement, width: number): number {
  const style = window.getComputedStyle(element);
  return [
    style.paddingLeft,
    style.paddingRight,
    style.borderLeftWidth,
    style.borderRightWidth,
  ].reduce((left, side) => left - (Number.parseFloat(side) || 0), width);
}

export function createPreviewSelectionOverlays({
  actions = false,
}: {
  /** Whether the bar offers its actions; whoever asks for them answers. */
  actions?: boolean;
} = {}): PreviewSelectionOverlays {
  // 1. Persistent Selected Overlay (Solid 2px border, Glow ring, Bold badge)
  const selectedOverlay = document.createElement("div");
  selectedOverlay.setAttribute("aria-hidden", "true");
  Object.assign(selectedOverlay.style, {
    position: "fixed",
    zIndex: "2147483646",
    display: "none",
    pointerEvents: "none",
    border: "2px solid hsl(217 91% 60%)",
    boxShadow: "0 0 0 3px hsl(217 91% 60% / 0.18)",
    boxSizing: "border-box",
    borderRadius: "3px",
  });

  const selectedLabel = document.createElement("span");
  Object.assign(selectedLabel.style, {
    position: "absolute",
    left: "-2px",
    bottom: "100%",
    display: "inline-flex",
    alignItems: "baseline",
    gap: "5px",
    padding: "3px 7px",
    borderRadius: "4px 4px 0 0",
    background: "hsl(217 91% 60%)",
    color: "white",
    font: "600 11px/1.2 ui-sans-serif, system-ui, sans-serif",
    letterSpacing: "0.01em",
    whiteSpace: "nowrap",
  });
  const selectedLabelName = document.createElement("span");
  const selectedLabelTag = document.createElement("span");
  const selectedDragHandle = document.createElement("span");
  selectedDragHandle.dataset.storefrontEditorDragHandle = "true";
  selectedDragHandle.draggable = true;
  selectedDragHandle.title = "Drag to reorder";
  Object.assign(selectedDragHandle.style, {
    display: "none",
    gridTemplateColumns: "repeat(2, 2px)",
    gridAutoRows: "2px",
    gap: "2px",
    alignSelf: "center",
    flex: "0 0 auto",
    width: "14px",
    height: "14px",
    margin: "-2px 0 -2px -3px",
    padding: "2px 3px",
    border: "0",
    borderRadius: "3px",
    background: "transparent",
    color: "inherit",
    pointerEvents: "auto",
  });
  for (let index = 0; index < 6; index += 1) {
    const dot = document.createElement("span");
    Object.assign(dot.style, {
      width: "2px",
      height: "2px",
      borderRadius: "999px",
      background: "currentColor",
      opacity: "0.78",
      pointerEvents: "none",
    });
    selectedDragHandle.appendChild(dot);
  }
  Object.assign(selectedLabelTag.style, {
    fontFamily:
      "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: "0.86em",
    fontWeight: "500",
    opacity: "0.72",
  });
  selectedLabel.appendChild(selectedDragHandle);
  selectedLabel.appendChild(selectedLabelName);
  selectedLabel.appendChild(selectedLabelTag);
  const actionButtons = actions ? ACTIONS.map(actionButton) : [];
  if (actions) {
    Object.assign(selectedLabel.style, {
      alignItems: "center",
      gap: "6px",
      margin: "0 0 6px",
      padding: "2px 3px 2px 10px",
      borderRadius: "8px",
      background: "hsl(240 4% 16%)",
      boxShadow: "0 6px 20px hsl(0 0% 0% / 0.35)",
      fontSize: "12px",
    });
    for (const button of actionButtons) selectedLabel.appendChild(button);
  }
  selectedOverlay.appendChild(selectedLabel);

  document.body.appendChild(selectedOverlay);

  // 2. Hover Overlay (1.5px dashed border, Light blue transparent mask, Subtle badge)
  const hoverOverlay = document.createElement("div");
  hoverOverlay.setAttribute("aria-hidden", "true");
  Object.assign(hoverOverlay.style, {
    position: "fixed",
    zIndex: "2147483645",
    display: "none",
    pointerEvents: "none",
    border: "1.5px dashed hsl(217 91% 60% / 0.85)",
    background: "hsl(217 91% 60% / 0.08)",
    boxSizing: "border-box",
    borderRadius: "3px",
  });

  const hoverLabel = document.createElement("span");
  Object.assign(hoverLabel.style, {
    position: "absolute",
    left: "-1.5px",
    bottom: "100%",
    display: "inline-flex",
    alignItems: "baseline",
    gap: "4px",
    padding: "2px 6px",
    borderRadius: "3px 3px 0 0",
    background: "hsl(217 91% 60% / 0.85)",
    color: "white",
    font: "500 10px/1.2 ui-sans-serif, system-ui, sans-serif",
    letterSpacing: "0.01em",
    whiteSpace: "nowrap",
  });
  const hoverLabelName = document.createElement("span");
  const hoverLabelTag = document.createElement("span");
  Object.assign(hoverLabelTag.style, {
    fontFamily:
      "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: "0.86em",
    fontWeight: "500",
    opacity: "0.68",
  });
  hoverLabel.appendChild(hoverLabelName);
  hoverLabel.appendChild(hoverLabelTag);
  hoverOverlay.appendChild(hoverLabel);
  document.body.appendChild(hoverOverlay);

  /** Puts the rings back in whichever body is currently the document's. */
  const reattachOverlays = () => {
    if (!selectedOverlay.isConnected)
      document.body.appendChild(selectedOverlay);
    if (!hoverOverlay.isConnected) document.body.appendChild(hoverOverlay);
  };

  const updateOverlayLabel = (
    nameElement: HTMLElement,
    tagElement: HTMLElement,
    item: PreviewOverlayItem,
  ) => {
    nameElement.textContent = item.label;
    // "Img <img>" would say one thing twice.
    const named = item.label.split(/[^\w-]/, 1)[0]!.toLowerCase();
    tagElement.textContent = `<${item.tagName}>`;
    tagElement.style.display =
      named === item.tagName.toLowerCase() ? "none" : "";
  };

  const owns = (node: Node | null) =>
    node !== null &&
    (node === selectedOverlay ||
      node === hoverOverlay ||
      selectedOverlay.contains(node) ||
      hoverOverlay.contains(node));

  /**
   * The part of the page that can be seen. The editor's canvas may be narrower
   * than the page it holds and cut its sides off, which nothing measured
   * inside the page tells; the browser does, clipping by every frame around.
   */
  let visible: { left: number; top: number; right: number } | null = null;
  let barRing: SelectionOverlayBounds | null = null;
  let hoverRing: SelectionOverlayBounds | null = null;
  let moving: ReturnType<typeof setTimeout> | undefined;
  const pageObserver =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          const seen = entries.at(-1)!.intersectionRect;
          // Nothing in sight: there is no better place than the last one.
          if (seen.width <= 0) return;
          if (
            visible?.left === seen.left &&
            visible.top === seen.top &&
            visible.right === seen.right
          ) {
            return;
          }
          visible = { left: seen.left, top: seen.top, right: seen.right };
          if (barRing) placeActionBar(barRing);
          if (hoverRing) placeHoverLabel(hoverRing);
          // The canvas may still be on its way to its new size, and the last
          // step of that is not told: asked until the answer is the same.
          clearTimeout(moving);
          moving = setTimeout(lookAgain, CANVAS_STEP_MS);
        }, { threshold: PAGE_SHARES });
  /** Asks again: an observer only speaks up by itself when a share changes. */
  const lookAgain = () => {
    pageObserver?.disconnect();
    pageObserver?.observe(document.documentElement);
  };
  // The canvas moved or was zoomed over the bar.
  const barObserver =
    pageObserver && actions
      ? new IntersectionObserver(lookAgain, {
          threshold: [0, 0.25, 0.5, 0.75, 1],
        })
      : null;
  barObserver?.observe(selectedLabel);

  /** Over the element; without room there, under a low one or inside. */
  const placeActionBar = (ring: SelectionOverlayBounds) => {
    barRing = ring;
    const top = visible?.top ?? 0;
    const above = ring.top - top >= ACTION_BAR_ROOM_PX;
    const below = !above && ring.top >= top && ring.height < 80;
    selectedLabel.style.bottom = above ? "100%" : "auto";
    selectedLabel.style.top = above
      ? "auto"
      : below
        ? "calc(100% + 6px)"
        : `${Math.max(4, top + 4 - ring.top)}px`;
    // From the element's left edge, or as far along as keeps it all in sight.
    const width = selectedLabel.offsetWidth || ACTION_BAR_WIDTH_PX;
    const first = (visible?.left ?? 0) + LABEL_MARGIN_PX;
    const last =
      (visible?.right ?? window.innerWidth) - width - LABEL_MARGIN_PX;
    const fits = ring.left >= (visible?.left ?? -Infinity) && ring.left <= last;
    const left = fits ? ring.left : Math.max(first, Math.min(ring.left, last));
    selectedLabel.style.left = `${left - ring.left - 2}px`;
  };

  const placeHoverLabel = (ring: SelectionOverlayBounds) => {
    hoverRing = ring;
    const hidden = visible ? visible.left + LABEL_MARGIN_PX - ring.left : 0;
    hoverLabel.style.left = `${Math.max(0, hidden) - 1.5}px`;
  };

  return {
    dragHandle: selectedDragHandle,
    actionAt(node) {
      const button = actionButtons.find(
        (entry) => node instanceof Node && entry.contains(node),
      );
      return (
        (button?.dataset.storefrontEditorAction as
          PreviewSelectionAction | undefined) ?? null
      );
    },
    owns,
    setDragHandle(visible, title) {
      selectedDragHandle.style.display = visible ? "inline-grid" : "none";
      if (title) selectedDragHandle.title = title;
    },
    position(state: PreviewOverlayState) {
      // A Theme that owns its document shell is mounted on the document, and
      // React replaces `<body>` on its first commit. These were appended to
      // the body that existed when the bridge loaded, so from then on every
      // ring is drawn correctly into a tree nobody can see — selection still
      // works, and looks like it stopped. Cheap to check, and the only moment
      // it matters is the one commit that moves them.
      reattachOverlays();
      if (!state.enabled) {
        hoverOverlay.style.display = "none";
        selectedOverlay.style.display = "none";
        return;
      }
      for (const button of actionButtons) {
        if (button.dataset.storefrontEditorAction === "text") {
          button.style.display = state.textEditable ? "inline-grid" : "none";
        }
      }

      // Measure every target before mutating either overlay. Keeping the reads
      // together avoids a selected-overlay write forcing the following hover
      // measurement to synchronously recalculate layout.
      const selectedElementForOverlay = state.selected?.element ?? null;
      const selectedRawBounds =
        selectedElementForOverlay &&
        !state.selectedFrozen &&
        document.body.contains(selectedElementForOverlay)
          ? selectedElementForOverlay.getBoundingClientRect()
          : null;
      const hoverElementForOverlay = state.hovered?.element ?? null;
      const hoverRawBounds =
        hoverElementForOverlay &&
        document.body.contains(hoverElementForOverlay) &&
        hoverElementForOverlay !== selectedElementForOverlay
          ? hoverElementForOverlay.getBoundingClientRect()
          : null;

      const resolveOverlayGeometry = (
        item: PreviewOverlayItem | null,
        element: HTMLElement | null,
        bounds: SelectionOverlayBounds | null,
      ) => {
        if (!item || !element || !bounds) return null;
        const candidate = {
          bounds,
          kind: item.kind,
          content: element.textContent ?? "",
          inlineHeight: element.style.height,
          inlineMaxHeight: element.style.maxHeight,
          isContentField: isEmptyTextElement(element),
        };
        let drawn = bounds;
        if (isSelectionOverlayTextFallbackCandidate(candidate)) {
          const computed = window.getComputedStyle(element);
          drawn = selectionOverlayGeometry({
            ...candidate,
            lineHeight: computed.lineHeight,
            fontSize: computed.fontSize,
            display: computed.display,
          });
        }
        // Emptied, a text that is as wide as its words is no wider than a line.
        // An empty box with a size of its own, like a cell, is what it is.
        return isEmptyTextElement(element) &&
          !element.getAttribute(PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE) &&
          drawn.width < drawn.height &&
          contentWidth(element, drawn.width) < 1
          ? {
              left: drawn.left,
              top: drawn.top,
              width: Math.max(drawn.width, drawn.height * 2),
              height: drawn.height,
            }
          : drawn;
      };
      const selectedBounds = resolveOverlayGeometry(
        state.selected,
        selectedElementForOverlay,
        selectedRawBounds,
      );
      const hoverBounds = resolveOverlayGeometry(
        state.hovered,
        hoverElementForOverlay,
        hoverRawBounds,
      );

      // Keep the last stable selected geometry while live authoring replaces
      // the selected DOM node. The settled pass below rebinds its identity and
      // measures the final element once.
      if (state.selected && state.selectedFrozen) {
        selectedOverlay.style.display = "block";
        updateOverlayLabel(selectedLabelName, selectedLabelTag, state.selected);
      } else if (state.selected && selectedBounds) {
        const ring = outsetOverlayBounds(
          selectedBounds,
          state.inlineEditing ? INLINE_EDIT_OUTSET_PX : undefined,
        );
        selectedOverlay.style.display = "block";
        selectedOverlay.style.left = `${ring.left}px`;
        selectedOverlay.style.top = `${ring.top}px`;
        selectedOverlay.style.width = `${ring.width}px`;
        selectedOverlay.style.height = `${ring.height}px`;
        updateOverlayLabel(selectedLabelName, selectedLabelTag, state.selected);
        if (actions) {
          placeActionBar(ring);
          lookAgain();
        }
      } else {
        selectedOverlay.style.display = "none";
      }

      // 2. Position Hover Overlay (dashed + mask, hidden if hovering over selected item)
      if (state.hovered && hoverBounds) {
        const ring = outsetOverlayBounds(hoverBounds);
        hoverOverlay.style.display = "block";
        hoverOverlay.style.left = `${ring.left}px`;
        hoverOverlay.style.top = `${ring.top}px`;
        hoverOverlay.style.width = `${ring.width}px`;
        hoverOverlay.style.height = `${ring.height}px`;
        placeHoverLabel(ring);
        updateOverlayLabel(hoverLabelName, hoverLabelTag, state.hovered);
      } else {
        hoverOverlay.style.display = "none";
      }
    },
    dispose() {
      clearTimeout(moving);
      pageObserver?.disconnect();
      barObserver?.disconnect();
      selectedOverlay.remove();
      hoverOverlay.remove();
    },
  };
}
