import {
  DESKTOP_LAYOUT,
  ImageGlyph,
  MOBILE_LAYOUT,
  type PreviewLayout,
} from "./theme-preview-layout";

/**
 * Stands where a site's picture goes while the site is prepared: a dashed
 * draft of a page that a line of light turns into the finished layout, and
 * back. It is the page `theme-preview-placeholder` draws, in the same greys, so
 * nothing changes but the light when the site is ready.
 *
 * The movement is `.site-draft-*` in `styles.css`: transforms only, so the
 * browser never repaints the drawing while it waits.
 */

function Drawing({ layout, done }: { layout: PreviewLayout; done?: boolean }) {
  return (
    <svg
      viewBox={layout.viewBox}
      preserveAspectRatio="xMidYMid slice"
      className="site-draft-layer"
      aria-hidden="true"
    >
      {layout.boxes.map((box) => (
        <g key={`${box.x}-${box.y}`}>
          <rect
            x={box.x}
            y={box.y}
            width={box.width}
            height={box.height}
            rx={box.rx}
            {...(done
              ? { fill: "currentColor", opacity: box.opacity }
              : {
                  fill: "none",
                  stroke: "currentColor",
                  strokeOpacity: 0.36,
                  strokeDasharray: "3 4",
                  vectorEffect: "non-scaling-stroke",
                })}
          />
          {done ? <ImageGlyph of={box} /> : null}
        </g>
      ))}
    </svg>
  );
}

function Draft({
  layout,
  className,
}: {
  layout: PreviewLayout;
  className?: string;
}) {
  return (
    <div
      role="img"
      aria-label="Preparing your site"
      className={`site-draft text-foreground/70 ${className ?? ""}`}
    >
      <Drawing layout={layout} />
      <div className="site-draft-layer site-draft-window">
        <div className="site-draft-layer site-draft-done">
          <Drawing layout={layout} done />
        </div>
      </div>
      <div className="site-draft-layer site-draft-light" />
    </div>
  );
}

export function ThemePreviewDraftDesktop({
  className,
}: {
  className?: string;
}) {
  return <Draft layout={DESKTOP_LAYOUT} className={className} />;
}

export function ThemePreviewDraftMobile({ className }: { className?: string }) {
  return <Draft layout={MOBILE_LAYOUT} className={className} />;
}
