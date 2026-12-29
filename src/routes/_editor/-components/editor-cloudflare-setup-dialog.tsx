import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CloudCog, LoaderCircle } from "lucide-react";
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
import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import {
  applyThemeCloudflareSetup,
  inspectThemeCloudflareSetup,
} from "@/server/storefront/storefront-theme-cloudflare-setup.serverFn";

/** Set by an import of a project that may have no Cloudflare setup. */
export const CLOUDFLARE_SETUP_IMPORT_FLAG_PREFIX =
  "morph:confirm-cloudflare-setup:";

/** What a preview or a build says of a project no Cloudflare config is in. */
export const lacksCloudflareSetup = (message: string | null | undefined) =>
  /NATIVE_WRANGLER_CONFIG|NoAdapterInstalled|could not verify the Cloudflare Vite plugin/.test(
    message ?? "",
  );

const cloudflareSetupQueryKey = (storefrontId: string, themeId: string) =>
  ["editor-theme-cloudflare-setup", storefrontId, themeId] as const;

function Listed({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium text-foreground">{title}</h3>
      <ul className="space-y-0.5 text-xs text-muted-foreground">
        {items.map((item) => (
          <li key={item} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Asks before a project made for another host is set up for Cloudflare: every
 * file and package that would change is listed, and nothing is written until
 * the author says so. The result is one version, which Release history takes
 * back like any other.
 */
export function EditorCloudflareSetupDialog({
  open,
  onOpenChange,
  storefrontId,
  themeId,
  quietWhenNone = false,
  onApplied = () => window.location.reload(),
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  storefrontId: string;
  themeId: string;
  /** Opened by an import: a project that needs nothing is not asked about. */
  quietWhenNone?: boolean;
  onApplied?: () => void;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setActionError(null);
  }, [open]);

  const inspectQuery = useQuery({
    queryKey: cloudflareSetupQueryKey(storefrontId, themeId),
    queryFn: () =>
      inspectThemeCloudflareSetup({ data: { storefrontId, themeId } }),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const inspection = inspectQuery.data?.success ? inspectQuery.data.data : null;
  const nothingToAsk = quietWhenNone && inspection?.kind === "none";
  useEffect(() => {
    if (open && nothingToAsk) onOpenChange(false);
  }, [open, nothingToAsk, onOpenChange]);

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (inspection?.kind !== "ready") throw new Error("Nothing to set up.");
      return sendEditorWrite({ storefrontId, themeId }, "theme", () =>
        applyThemeCloudflareSetup({
          data: {
            storefrontId,
            themeId,
            expectedSourceGeneration: inspection.sourceGeneration,
            planDigest: inspection.planDigest,
          },
        }),
      );
    },
    onSuccess: (result) => {
      if (!result.success) {
        setActionError(result.message);
        // What was refused may be out of date: list what there is now.
        if (result.error === "SOURCE_GENERATION_CONFLICT") {
          void inspectQuery.refetch();
        }
        return;
      }
      onApplied();
    },
    onError: (error) =>
      setActionError(
        error instanceof Error && error.message
          ? error.message
          : "Could not set up Cloudflare. Nothing was changed.",
      ),
  });
  const busy = applyMutation.isPending;

  // An import asks nothing until it is known that there is something to ask.
  const visible =
    open && !(quietWhenNone && (!inspectQuery.data || nothingToAsk));

  return (
    <Dialog
      open={visible}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Set up Cloudflare</DialogTitle>
          <DialogDescription>
            This project has no Cloudflare setup, so it cannot be previewed or
            published yet. Morph can add one to its own copy. Your original
            project is not touched, and you can go back to the version before
            this at any time.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-3">
          {inspectQuery.isPending || inspectQuery.isFetching ? (
            <div
              role="status"
              className="flex items-center gap-2 py-8 text-sm text-muted-foreground"
            >
              <LoaderCircle className="size-4 animate-spin" />
              Checking the project…
            </div>
          ) : inspection?.kind === "ready" ? (
            <ScrollArea viewportClassName="max-h-80">
              <div className="space-y-3 pr-3">
                <Listed title="Files added" items={inspection.added} />
                <Listed title="Files changed" items={inspection.changed} />
                <Listed
                  title="Packages"
                  items={inspection.packages.map(({ name, version, from }) =>
                    from
                      ? `${name} ${from} → ${version}`
                      : `${name} ${version}`,
                  )}
                />
                <Listed title="No longer used" items={inspection.removes} />
                <Listed title="Good to know" items={inspection.notices} />
              </div>
            </ScrollArea>
          ) : inspection?.kind === "none" ? (
            <p className="py-4 text-sm text-muted-foreground">
              This project already has a Cloudflare setup, or needs none.
            </p>
          ) : (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-foreground">
                  Morph cannot set this project up.
                </p>
                <p className="break-words text-muted-foreground">
                  {inspection?.kind === "refused"
                    ? inspection.message
                    : inspectQuery.data && !inspectQuery.data.success
                      ? inspectQuery.data.message
                      : "Could not check the project. Try again."}
                </p>
              </div>
            </div>
          )}
          {actionError ? (
            <p
              role="alert"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
            >
              {actionError}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {inspection?.kind === "ready" ? "Cancel" : "Close"}
          </Button>
          {inspection?.kind === "ready" ? (
            <Button
              type="button"
              size="sm"
              disabled={busy || inspectQuery.isFetching}
              onClick={() => {
                setActionError(null);
                applyMutation.mutate();
              }}
            >
              {busy ? (
                <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <CloudCog className="mr-1.5 size-3.5" />
              )}
              {busy ? "Setting up…" : "Set up Cloudflare"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
