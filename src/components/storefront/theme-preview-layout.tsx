/**
 * The page both `theme-preview-placeholder` and `theme-preview-draft` draw.
 * One list for the two, so the page does not change shape once a site that is
 * being prepared is ready.
 */

export type PreviewBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  rx: number;
  /** How strong the placeholder draws it. */
  opacity: number;
  /** The size of an image's glyph, which sits in its middle. */
  glyph?: number;
};

export type PreviewLayout = { viewBox: string; boxes: readonly PreviewBox[] };

const box = (
  [x, y, width, height, rx]: readonly [number, number, number, number, number],
  opacity: number,
  glyph?: number,
): PreviewBox => ({ x, y, width, height, rx, opacity, glyph });

export const DESKTOP_LAYOUT: PreviewLayout = {
  viewBox: "0 0 800 350",
  boxes: [
    // Hero: copy on the left, product image on the right.
    box([48, 60, 86, 7, 3.5], 0.3),
    box([48, 86, 268, 19, 6], 0.16),
    box([48, 115, 204, 19, 6], 0.16),
    box([48, 156, 104, 24, 12], 0.22),
    box([404, 46, 348, 150, 10], 0.07, 56),
    // Product row, the part of a storefront that says "shop".
    ...[48, 236, 424, 612].flatMap((x) => [
      box([x, 230, 140, 72, 8], 0.09, 30),
      box([x, 312, 92, 7, 3.5], 0.2),
      box([x, 326, 52, 7, 3.5], 0.12),
    ]),
  ],
};

export const MOBILE_LAYOUT: PreviewLayout = {
  viewBox: "0 0 320 400",
  boxes: [
    box([24, 26, 272, 132, 10], 0.07, 44),
    box([24, 178, 150, 13, 5], 0.16),
    box([24, 199, 104, 13, 5], 0.16),
    // Two-up grid: the shape a storefront takes on a phone.
    ...[240, 330].flatMap((y) =>
      [24, 172].flatMap((x) => [
        box([x, y, 124, 60, 8], 0.09, 26),
        box([x, y + 68, 80, 6, 3], 0.2),
      ]),
    ),
  ],
};

/**
 * The frame-and-mountain glyph every tool uses to mean "an image goes here".
 *
 * Traced from Lucide's `image` (ISC), which this project already depends on,
 * rather than imported: the icon component renders its own `<svg>` root with a
 * fixed size, and this needs to sit inside a parent `<svg>`'s coordinate space.
 * An invented shape was tried first and read as a blob — this is a convention
 * people already know, which is the whole job of a placeholder.
 */
export function ImageGlyph({ of }: { of: PreviewBox }) {
  if (!of.glyph) return null;
  const size = of.glyph;
  const x = of.x + (of.width - size) / 2;
  const y = of.y + (of.height - size) / 2;
  return (
    <svg x={x} y={y} width={size} height={size} viewBox="0 0 24 24">
      <g
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.35"
      >
        <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
        <circle cx="9" cy="9" r="2" />
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
      </g>
    </svg>
  );
}
