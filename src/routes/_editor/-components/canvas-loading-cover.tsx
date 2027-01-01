import { LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "@/lib/utils";

/** Longer than the fade: a hidden window ends no transition. */
const GONE_AFTER_MS = 600;

/**
 * Stands on the canvas while the page loads, in the same place and colour as
 * the editor's own skeleton before it. It is taken off a page that is already
 * there below it, so that between the two nothing empty is seen.
 */
export function CanvasLoadingCover({
  isLoading,
  label,
}: {
  isLoading: boolean;
  label: string | null;
}) {
  const [isShown, setIsShown] = useState(isLoading);
  if (isLoading && !isShown) setIsShown(true);
  useEffect(() => {
    if (isLoading || !isShown) return;
    const timer = setTimeout(() => setIsShown(false), GONE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isLoading, isShown]);
  if (!isLoading && !isShown) return null;
  return (
    <div
      data-canvas-loading-cover={isLoading ? "loading" : "leaving"}
      aria-hidden={isLoading ? undefined : true}
      onTransitionEnd={() => {
        if (!isLoading) setIsShown(false);
      }}
      className={cn(
        "pointer-events-none absolute inset-0 z-30 bg-background transition-opacity duration-300",
        !isLoading && "opacity-0",
      )}
    >
      <div className="size-full bg-muted/40 p-7 pb-24">
        <div
          role={isLoading ? "status" : undefined}
          className="flex size-full items-center justify-center gap-2 rounded-md bg-accent text-sm text-muted-foreground"
        >
          <LoaderCircle className="size-7 animate-spin text-muted-foreground" />
          {isLoading ? <span>{label}</span> : null}
        </div>
      </div>
    </div>
  );
}
