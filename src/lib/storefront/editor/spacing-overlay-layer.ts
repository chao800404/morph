import {
  buildSpacingOverlayStrips,
  cssPixelValue,
  formatSpacingOverlayValue,
  SPACING_OVERLAY_TARGET_SELECTOR,
  type PreviewSpacingOverlayMode,
  type SpacingOverlayKind,
  type SpacingOverlaySide,
  type SpacingOverlayStrip,
} from "./spacing-overlay";

type SpacingOverlayVisual = {
  root: HTMLElement;
  strips: Map<string, HTMLElement>;
};
type SpacingOverlayMeasurement = {
  element: HTMLElement;
  strips: SpacingOverlayStrip[];
  showLabels: boolean;
};

/** How many elements are drawn around at once when all of them are asked for. */
const MAX_TARGETS = 160;

const spacingSides: readonly SpacingOverlaySide[] = [
  "top",
  "right",
  "bottom",
  "left",
];
const spacingKinds: readonly SpacingOverlayKind[] = ["margin", "padding"];

/**
 * Draws margins and paddings over the page. Used by both previews: the one
 * Morph renders and the one the site's own framework renders.
 */
export function createSpacingOverlays() {
  let mode: PreviewSpacingOverlayMode = "off";
  let selectedElement: HTMLElement | null = null;
  let hoveredElement: HTMLElement | null = null;
  const spacingOverlayVisuals = new Map<HTMLElement, SpacingOverlayVisual>();
  const spacingOverlayLayer = document.createElement("div");
  spacingOverlayLayer.setAttribute("aria-hidden", "true");
  spacingOverlayLayer.dataset.storefrontEditorSpacingOverlay = "true";
  Object.assign(spacingOverlayLayer.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483643",
    overflow: "hidden",
    pointerEvents: "none",
  });
  document.body.appendChild(spacingOverlayLayer);

  const createSpacingOverlayVisual = (): SpacingOverlayVisual => {
    const root = document.createElement("div");
    Object.assign(root.style, {
      position: "absolute",
      inset: "0",
      pointerEvents: "none",
    });
    const strips = new Map<string, HTMLElement>();
    spacingKinds.forEach((kind) => {
      spacingSides.forEach((side) => {
        const strip = document.createElement("div");
        strip.dataset.spacingKind = kind;
        strip.dataset.spacingSide = side;
        Object.assign(strip.style, {
          position: "absolute",
          display: "none",
          boxSizing: "border-box",
          pointerEvents: "none",
        });
        const label = document.createElement("span");
        label.dataset.spacingLabel = "true";
        Object.assign(label.style, {
          position: "absolute",
          left: "50%",
          top: "50%",
          zIndex: "1",
          display: "none",
          transform: "translate(-50%, -50%)",
          padding: "2px 4px",
          borderRadius: "3px",
          background: "oklch(42% 0.2 302 / 0.94)",
          color: "oklch(98% 0.01 302)",
          boxShadow: "0 1px 3px oklch(18% 0.03 302 / 0.28)",
          font: "600 9px/1 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          letterSpacing: "0.01em",
          whiteSpace: "nowrap",
          pointerEvents: "none",
        });
        strip.appendChild(label);
        root.appendChild(strip);
        strips.set(`${kind}-${side}`, strip);
      });
    });
    spacingOverlayLayer.appendChild(root);
    return { root, strips };
  };

  const isOnScreen = (element: HTMLElement) => {
    const bounds = element.getBoundingClientRect();
    return (
      bounds.bottom > 0 &&
      bounds.right > 0 &&
      bounds.top < window.innerHeight &&
      bounds.left < window.innerWidth
    );
  };

  const targets = (): HTMLElement[] => {
    if (mode === "off") return [];
    if (mode === "selected") return selectedElement ? [selectedElement] : [];

    // Only what is on screen counts towards the limit: a long page would
    // otherwise use it up above the part the author is looking at.
    const found: HTMLElement[] = selectedElement ? [selectedElement] : [];
    for (const element of document.querySelectorAll<HTMLElement>(
      SPACING_OVERLAY_TARGET_SELECTOR,
    )) {
      if (found.length >= MAX_TARGETS) break;
      if (element !== selectedElement && isOnScreen(element)) {
        found.push(element);
      }
    }
    return found;
  };

  const measure = (): SpacingOverlayMeasurement[] =>
    targets().flatMap((element) => {
      if (!document.body.contains(element)) return [];
      const bounds = element.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return [];
      const computed = window.getComputedStyle(element);
      if (computed.display === "none" || computed.visibility === "hidden") {
        return [];
      }
      const strips = buildSpacingOverlayStrips(
        {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        },
        {
          margin: {
            top: cssPixelValue(computed.marginTop),
            right: cssPixelValue(computed.marginRight),
            bottom: cssPixelValue(computed.marginBottom),
            left: cssPixelValue(computed.marginLeft),
          },
          padding: {
            top: cssPixelValue(computed.paddingTop),
            right: cssPixelValue(computed.paddingRight),
            bottom: cssPixelValue(computed.paddingBottom),
            left: cssPixelValue(computed.paddingLeft),
          },
          border: {
            top: cssPixelValue(computed.borderTopWidth),
            right: cssPixelValue(computed.borderRightWidth),
            bottom: cssPixelValue(computed.borderBottomWidth),
            left: cssPixelValue(computed.borderLeftWidth),
          },
        },
      );
      if (strips.length === 0) return [];
      return [
        {
          element,
          strips,
          showLabels: element === selectedElement || element === hoveredElement,
        },
      ];
    });

  const render = (measurements: SpacingOverlayMeasurement[]) => {
    const activeElements = new Set(
      measurements.map((measurement) => measurement.element),
    );
    spacingOverlayVisuals.forEach((visual, element) => {
      if (activeElements.has(element)) return;
      visual.root.remove();
      spacingOverlayVisuals.delete(element);
    });

    measurements.forEach(({ element, strips, showLabels }) => {
      const visual =
        spacingOverlayVisuals.get(element) ?? createSpacingOverlayVisual();
      spacingOverlayVisuals.set(element, visual);
      visual.strips.forEach((strip) => {
        strip.style.display = "none";
      });
      strips.forEach((measurement) => {
        const strip = visual.strips.get(
          `${measurement.kind}-${measurement.side}`,
        );
        if (!strip) return;
        const isMargin = measurement.kind === "margin";
        Object.assign(strip.style, {
          display: "block",
          left: `${measurement.rect.left}px`,
          top: `${measurement.rect.top}px`,
          width: `${measurement.rect.width}px`,
          height: `${measurement.rect.height}px`,
          background: isMargin
            ? "repeating-linear-gradient(135deg, oklch(62% 0.22 302 / 0.46) 0 1px, oklch(62% 0.22 302 / 0.1) 1px 6px)"
            : "repeating-linear-gradient(135deg, oklch(76% 0.15 302 / 0.4) 0 1px, oklch(76% 0.15 302 / 0.1) 1px 6px)",
          outline: measurement.negative
            ? "1px dashed oklch(68% 0.24 25 / 0.82)"
            : `1px solid ${
                isMargin
                  ? "oklch(62% 0.22 302 / 0.38)"
                  : "oklch(76% 0.15 302 / 0.34)"
              }`,
        });
        const label = strip.querySelector<HTMLElement>("[data-spacing-label]");
        if (!label) return;
        label.style.display = showLabels ? "block" : "none";
        label.textContent = `${isMargin ? "M" : "P"} ${measurement.side.charAt(0).toUpperCase()} ${formatSpacingOverlayValue(measurement.value)}`;
      });
    });
  };

  return {
    /** Whether a node is part of what is drawn here, not of the page. */
    owns: (node: Node | null) => spacingOverlayLayer.contains(node),
    /** Whether it marks elements that are not selected too. */
    marksAll: () => mode !== "off" && mode !== "selected",
    setMode(next: PreviewSpacingOverlayMode) {
      mode = next;
    },
    position(items: {
      selected: HTMLElement | null;
      hovered: HTMLElement | null;
    }) {
      if (mode === "off" && spacingOverlayVisuals.size === 0) return;
      // A framework that replaced the whole body took the layer with it.
      if (!spacingOverlayLayer.isConnected) {
        document.body.appendChild(spacingOverlayLayer);
      }
      selectedElement = items.selected;
      hoveredElement = items.hovered;
      render(measure());
    },
    dispose() {
      spacingOverlayVisuals.clear();
      spacingOverlayLayer.remove();
    },
  };
}
