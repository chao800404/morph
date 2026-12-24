export type InspectorBreakpointLabel =
  "Base" | "md" | "lg" | "Tablet" | "Phone";

export function inspectorBreakpointLabel(
  viewport: "desktop" | "tablet" | "mobile",
  /** Rules are for every width, and a narrower one's go over them. */
  cssRules = false,
): InspectorBreakpointLabel {
  if (cssRules) {
    return viewport === "desktop"
      ? "Base"
      : viewport === "tablet"
        ? "Tablet"
        : "Phone";
  }
  return viewport === "desktop" ? "lg" : viewport === "tablet" ? "md" : "Base";
}

export function InspectorBreakpointIndicator({
  viewport,
  cssRules,
}: {
  viewport: "desktop" | "tablet" | "mobile";
  cssRules?: boolean;
}) {
  const label = inspectorBreakpointLabel(viewport, cssRules);

  return (
    <span
      data-slot="inspector-breakpoint-indicator"
      aria-label={`Editing ${label} breakpoint styles`}
      title={`Editing ${label} breakpoint styles`}
      className="absolute top-2 right-3 z-10 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
    >
      {label}
    </span>
  );
}
