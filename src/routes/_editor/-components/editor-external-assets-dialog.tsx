import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  DownloadCloud,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  ExternalAssetOriginSummary,
  ExternalAssetPurpose,
} from "@/lib/storefront/external-assets/external-asset-static-plan";
import {
  acquireThemeExternalAssets,
  inspectThemeExternalAssets,
} from "@/server/storefront/storefront-theme-external-assets.serverFn";

export const externalAssetsQueryKey = (storefrontId: string, themeId: string) =>
  ["editor-theme-external-assets", storefrontId, themeId] as const;

export const EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX =
  "morph:confirm-external-assets:";

function formatApproxSize(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function purposeLabel(purpose: ExternalAssetPurpose): string {
  switch (purpose) {
    case "image-optimization":
      return "Image optimization";
    case "image-dimensions":
      return "Image dimensions";
    case "web-font":
      return "Web fonts";
    case "font-catalog":
      return "Font catalog";
  }
}

function OriginRow({ origin }: { origin: ExternalAssetOriginSummary }) {
  // A companion host's files are only known once they have been fetched.
  const isCached =
    origin.newCount === 0 && (!origin.companion || origin.cachedCount > 0);
  return (
    <TableRow>
      <TableCell className="align-top font-medium">
        <div className="break-all text-xs">{origin.hostname}</div>
        {origin.companion ? (
          <div className="mt-0.5 text-[11px] font-normal text-muted-foreground">
            Required font file host
          </div>
        ) : null}
      </TableCell>
      <TableCell className="align-top text-xs text-muted-foreground">
        {origin.purposes.map(purposeLabel).join(", ")}
      </TableCell>
      <TableCell className="align-top text-right text-xs tabular-nums">
        {origin.companion && origin.assetCount === 0
          ? "Auto"
          : `${origin.assetCount} (${origin.cachedCount} saved)`}
      </TableCell>
      <TableCell className="align-top text-right text-xs tabular-nums">
        {origin.newCount > 0
          ? `~${formatApproxSize(origin.estimatedAddedBytes)}`
          : origin.knownBytes > 0
            ? formatApproxSize(origin.knownBytes)
            : "—"}
      </TableCell>
      <TableCell className="align-top text-right">
        {isCached ? (
          <Badge variant="secondary" className="gap-1 text-[11px]">
            <CheckCircle2 className="size-3 text-emerald-500" />
            Saved
          </Badge>
        ) : (
          <Badge variant="outline" className="gap-1 text-[11px]">
            <DownloadCloud className="size-3 text-amber-500" />
            Needs confirmation
          </Badge>
        )}
      </TableCell>
    </TableRow>
  );
}

/**
 * Concentrated single-dialog confirmation for build-time external images and
 * fonts. Uses plain language so authors approve or refresh external sources
 * without needing to know storage or hashing internals.
 */
export function EditorExternalAssetsDialog({
  open,
  onOpenChange,
  storefrontId,
  themeId,
  onUpdated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  storefrontId: string;
  themeId: string;
  onUpdated?: () => void;
}) {
  const queryClient = useQueryClient();
  const [additionalOrigins, setAdditionalOrigins] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setAdditionalOrigins([]);
      setActionError(null);
    }
  }, [open]);

  const inspectQuery = useQuery({
    queryKey: externalAssetsQueryKey(storefrontId, themeId),
    queryFn: () =>
      inspectThemeExternalAssets({ data: { storefrontId, themeId } }),
    enabled: open,
    staleTime: 0,
    retry: false,
  });

  const inspection =
    inspectQuery.data?.success && inspectQuery.data.data
      ? inspectQuery.data.data
      : null;

  const approvedOrigins = useMemo(() => {
    const merged = new Set<string>(inspection?.requiredOrigins ?? []);
    for (const o of additionalOrigins) merged.add(o);
    return [...merged].sort();
  }, [inspection?.requiredOrigins, additionalOrigins]);

  const acquireMutation = useMutation({
    mutationFn: async (mode: "confirm_missing" | "refresh_all") => {
      if (!inspection) {
        throw new Error("Please wait for the asset check to finish.");
      }
      return acquireThemeExternalAssets({
        data: {
          storefrontId,
          themeId,
          expectedSourceGeneration: inspection.sourceGeneration,
          approvedOrigins,
          mode,
        },
      });
    },
    onSuccess: (res, mode) => {
      if (!res.success || !res.data) {
        setActionError(res.message || "Could not save external assets.");
        // What was refused may be out of date: show what there is to confirm now.
        void queryClient.invalidateQueries({
          queryKey: externalAssetsQueryKey(storefrontId, themeId),
        });
        return;
      }
      const data = res.data;
      if (data.status === "needs_additional_origins") {
        setAdditionalOrigins((prev) => [
          ...new Set([...prev, ...data.pendingOrigins]),
        ]);
        setActionError(
          `These fonts also load files from ${data.pendingOrigins.join(", ")}. Confirm again to include those files.`,
        );
        return;
      }
      setActionError(null);
      setAdditionalOrigins([]);
      // The version is saved: the lists behind the dialog refresh on their own.
      void queryClient.invalidateQueries({
        queryKey: externalAssetsQueryKey(storefrontId, themeId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["storefront-theme-files", storefrontId, themeId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["storefront-theme-revisions", storefrontId, themeId],
      });
      if (data.status === "updated") {
        const verb = mode === "refresh_all" ? "Refreshed" : "Saved";
        toast.success(
          `${verb} external assets into version #${data.revisionNumber}.`,
        );
      } else {
        toast.success("Cached external assets are already up to date.");
      }
      onUpdated?.();
      onOpenChange(false);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : "Could not save external assets. Try again.",
      );
    },
  });

  const busy = acquireMutation.isPending;
  const hasNew = (inspection?.newCount ?? 0) > 0 || additionalOrigins.length > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>External build assets</DialogTitle>
          <DialogDescription>
            Your site uses external images or fonts that must be saved for
            builds and previews. Ordinary web images stay linked directly. No
            source files or URLs are changed.
          </DialogDescription>
        </DialogHeader>

        {inspectQuery.isPending ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            Checking external sources used during builds…
          </div>
        ) : inspectQuery.isError || !inspectQuery.data?.success || !inspection ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>
              {inspectQuery.data && !inspectQuery.data.success
                ? inspectQuery.data.message
                : "Could not inspect external build assets."}
            </span>
          </div>
        ) : !inspection.hasDemand ? (
          <p className="py-4 text-sm text-muted-foreground">
            No external images or fonts need to be saved for this theme.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span>
                Saved:{" "}
                <strong className="text-foreground">
                  {inspection.cachedCount}
                </strong>{" "}
                ({formatApproxSize(inspection.totalCachedBytes)})
              </span>
              {inspection.newCount > 0 ? (
                <span>
                  Estimated to add:{" "}
                  <strong className="text-foreground">
                    ~{formatApproxSize(inspection.estimatedAddedBytes)}
                  </strong>
                </span>
              ) : null}
            </div>

            <ScrollArea
              className="rounded-md border"
              viewportClassName="max-h-64"
            >
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Source</TableHead>
                    <TableHead>Purpose</TableHead>
                    <TableHead className="text-right">Assets</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead className="text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {inspection.origins.map((origin) => (
                    <OriginRow key={origin.origin} origin={origin} />
                  ))}
                  {additionalOrigins
                    .filter(
                      (o) => !inspection.origins.some((x) => x.origin === o),
                    )
                    .map((origin) => (
                      <TableRow key={origin}>
                        <TableCell className="text-xs font-medium">
                          {new URL(origin).hostname}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          Web fonts
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          Required
                        </TableCell>
                        <TableCell className="text-right text-xs">—</TableCell>
                        <TableCell className="text-right">
                          <Badge variant="outline" className="text-[11px]">
                            Additional source
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
            </ScrollArea>

            {inspection.warnings.length > 0 ? (
              <div
                role="alert"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
              >
                <p className="flex items-center gap-1.5 font-medium text-foreground">
                  <AlertTriangle className="size-3.5 text-amber-500" />
                  {inspection.warnings.length} unsupported or unsafe URL(s)
                  skipped
                </p>
                <ul className="space-y-0.5 text-[11px] text-muted-foreground">
                  {inspection.warnings.slice(0, 4).map((w, idx) => (
                    <li key={`${idx}:${w.sourcePath}`} className="truncate">
                      {w.sourcePath}: {w.redactedUrl}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {actionError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>{actionError}</span>
              </div>
            ) : null}
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {inspection && inspection.cachedCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || approvedOrigins.length === 0}
                onClick={() => acquireMutation.mutate("refresh_all")}
              >
                {busy && acquireMutation.variables === "refresh_all" ? (
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 size-3.5" />
                )}
                Refresh cached assets
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {inspection?.hasDemand && hasNew ? (
              <Button
                type="button"
                size="sm"
                disabled={busy || approvedOrigins.length === 0}
                onClick={() => acquireMutation.mutate("confirm_missing")}
              >
                {busy && acquireMutation.variables === "confirm_missing" ? (
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <DownloadCloud className="mr-1.5 size-3.5" />
                )}
                {additionalOrigins.length > 0
                  ? "Confirm additional sources"
                  : "Confirm and save"}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
