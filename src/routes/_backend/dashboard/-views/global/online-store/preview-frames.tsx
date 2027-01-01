import { ShoppingBag } from "lucide-react";
import type { ReactNode } from "react";

const PreviewHeader = ({ compact = false }: { compact?: boolean }) => (
  <div className="flex h-10 items-center justify-between border-b border-border/70 bg-background/95 px-3 text-foreground">
    <div className="flex items-center gap-2.5">
      <span className="font-serif text-[11px] font-semibold tracking-tight">
        morph
      </span>
      {!compact ? (
        <div className="flex items-center gap-2 text-[6px] text-muted-foreground">
          <span>Shop</span>
          <span>Journal</span>
          <span>About</span>
        </div>
      ) : null}
    </div>
    <div className="flex items-center gap-1.5 text-muted-foreground">
      <span className="size-2 rounded-full border" />
      <ShoppingBag className="size-2.5" />
    </div>
  </div>
);

/**
 * The stand-in is a wireframe rather than a photograph. The photograph it
 * replaces showed a ceramics shop that was never the user's, and at a glance it
 * read as their storefront. A flat drawing cannot be mistaken for a capture.
 */
export const CapturePlaceholder = ({ children }: { children: ReactNode }) => (
  <div className="absolute inset-0 flex items-center justify-center bg-muted/40">
    {children}
  </div>
);

/** The site's page and its phone version, also while they are being loaded. */
export const PreviewFrames = ({
  header,
  desktop,
  mobile,
}: {
  /** A stand-in for the site's own header, which a captured picture has. */
  header: boolean;
  desktop: ReactNode;
  mobile: ReactNode;
}) => (
  <div className="relative mx-auto flex min-h-0 w-full max-w-4xl origin-bottom transform-gpu items-end justify-center overflow-hidden px-4 pt-8 transition-transform duration-300 ease-[cubic-bezier(0.25,1,0.5,1)] will-change-transform [backface-visibility:hidden] group-hover:scale-[1.015] group-focus-visible:scale-[1.015] motion-reduce:transition-none motion-reduce:group-hover:scale-100 motion-reduce:group-focus-visible:scale-100 sm:px-10 sm:pt-10">
    <div className="w-full overflow-hidden rounded-t-xl border border-border/80 bg-background shadow-[0_18px_50px_-24px_rgba(0,0,0,0.35)]">
      {header ? <PreviewHeader /> : null}
      <div className="relative flex aspect-[16/7] min-h-44 items-end overflow-hidden bg-muted sm:min-h-52">
        {desktop}
      </div>
    </div>

    <div className="absolute bottom-0 right-5 hidden w-[24%] min-w-36 overflow-hidden rounded-t-xl border border-border bg-background shadow-[0_18px_45px_-20px_rgba(0,0,0,0.45)] sm:block">
      {header ? <PreviewHeader compact /> : null}
      <div className="relative flex aspect-[4/5] items-end overflow-hidden bg-muted">
        {mobile}
      </div>
    </div>
  </div>
);
