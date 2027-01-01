import { Button } from "@/components/ui/button";
import { useThemeExternalAssets } from "@/hooks/use-theme-external-assets";
import { ImageDown, LoaderCircle } from "lucide-react";
import { useEffect } from "react";

/**
 * An imported site may need images or fonts from other hosts before any of its
 * pages can be made. They are named here and saved with one press, instead of
 * the first preview failing without them.
 */
export function SiteExternalAssets({
  storefrontId,
  themeId,
  onBusyChange,
}: {
  storefrontId: string;
  themeId: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const {
    inspection,
    approvedOrigins,
    actionError,
    acquireMutation,
    busy,
    hasNew,
  } = useThemeExternalAssets({ storefrontId, themeId, enabled: true });
  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);
  if (!inspection?.hasDemand || !hasNew || approvedOrigins.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="Images and fonts from other sites"
      className="flex flex-col gap-3 border-t border-border/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 items-start gap-2 text-sm">
        <ImageDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-foreground">
            Your site needs images or fonts from:
          </p>
          <ul className="break-all text-foreground">
            {approvedOrigins.map((origin) => (
              <li key={origin}>{new URL(origin).hostname}</li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            Save a copy in Morph so its pages can load. Your code stays the
            same.
          </p>
          {actionError ? (
            <p role="alert" className="text-xs text-destructive">
              {actionError}
            </p>
          ) : null}
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        className="shrink-0 gap-1.5"
        disabled={busy}
        onClick={() => acquireMutation.mutate("confirm_missing")}
      >
        {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
        {busy ? "Saving…" : "Allow and save"}
      </Button>
    </section>
  );
}
