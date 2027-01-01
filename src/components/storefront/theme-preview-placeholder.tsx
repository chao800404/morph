import {
  DESKTOP_LAYOUT,
  ImageGlyph,
  MOBILE_LAYOUT,
  type PreviewLayout,
} from "./theme-preview-layout";

/**
 * Stands in for a release that has no captured picture.
 *
 * Drawn rather than photographed on purpose. The photograph it replaces showed
 * a styled ceramics shop that was never the user's, captioned with copy that
 * was never theirs — at a glance it read as "this is your storefront", and it
 * was wrong every time. A flat wireframe cannot be mistaken for a capture, so
 * it says "nothing here yet" without having to be labelled.
 *
 * `currentColor` throughout, so it inherits the surrounding text colour and
 * needs no separate treatment in light and dark.
 */

const shell = "text-foreground/70";

function Placeholder({
  layout,
  className,
}: {
  layout: PreviewLayout;
  className?: string;
}) {
  return (
    <svg
      viewBox={layout.viewBox}
      preserveAspectRatio="xMidYMid slice"
      role="img"
      aria-label="No preview captured yet"
      className={`${shell} ${className ?? ""}`}
      fill="currentColor"
    >
      {layout.boxes.map((box) => (
        <g key={`${box.x}-${box.y}`}>
          <rect
            x={box.x}
            y={box.y}
            width={box.width}
            height={box.height}
            rx={box.rx}
            opacity={box.opacity}
          />
          <ImageGlyph of={box} />
        </g>
      ))}
    </svg>
  );
}

export function ThemePreviewPlaceholderDesktop({
  className,
}: {
  className?: string;
}) {
  return <Placeholder layout={DESKTOP_LAYOUT} className={className} />;
}

export function ThemePreviewPlaceholderMobile({
  className,
}: {
  className?: string;
}) {
  return <Placeholder layout={MOBILE_LAYOUT} className={className} />;
}
