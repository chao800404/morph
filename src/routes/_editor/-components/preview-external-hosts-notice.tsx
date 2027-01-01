import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { changeExternalHost } from "@/server/settings/external-hosts.serverFn";
import { externalHostQueries } from "@queries/external-host.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, LoaderCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

const ASK_EVERY_MS = 4_000;
/** The previews keep the allowed hosts for 5 s (external-host-egress.ts). */
const IN_FORCE_MS = 5_500;

/**
 * The hosts the site tried to reach from its preview and was refused. A page
 * that needs one while it is rendered never loads, so the canvas says so
 * instead of loading on. Allowing them stays the admin's decision.
 */
export function PreviewExternalHostsNotice({
  loading,
  belowAlert = false,
  onReload,
}: {
  /** The preview is on its way: a refusal may come at any moment. */
  loading: boolean;
  /** The failed-preview alert has the usual place. */
  belowAlert?: boolean;
  onReload: () => void;
}) {
  const client = useQueryClient();
  const [closedFor, setClosedFor] = useState<readonly string[]>([]);
  const { data, refetch } = useQuery({
    ...externalHostQueries.list(),
    retry: false,
    refetchInterval: loading ? ASK_EVERY_MS : false,
  });
  // The last ones are recorded as the page finishes.
  useEffect(() => {
    if (!loading) void refetch();
  }, [loading, refetch]);

  const asked = data?.success
    ? data.data.hosts.filter(
        (host) => host.status === "asked" && !closedFor.includes(host.origin),
      )
    : [];
  const allow = useMutation({
    mutationFn: async (hosts: typeof asked) => {
      for (const host of hosts) {
        const result = await changeExternalHost({
          data: {
            host: host.origin,
            action: "allow",
            expectedVersion: host.version,
          },
        });
        if (!result.success) throw new Error(result.message);
      }
      await new Promise((resolve) => setTimeout(resolve, IN_FORCE_MS));
    },
    onSuccess: () => onReload(),
    onError: (error) => toast.error(error.message),
    onSettled: () =>
      client.invalidateQueries({ queryKey: externalHostQueries.all() }),
  });
  if (asked.length === 0) return null;

  return (
    <div
      role="alert"
      data-slot="preview-external-hosts"
      className={cn(
        "absolute left-1/2 z-50 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm",
        belowAlert ? "top-48" : "top-16",
      )}
    >
      <Globe className="mt-0.5 size-4 shrink-0 text-amber-500" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-medium text-foreground">
          Your site needs your permission to connect to:
        </p>
        <ul className="break-all text-foreground">
          {asked.map((host) => (
            <li key={host.origin}>{host.origin.replace("https://", "")}</li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Until then, parts of the page may not load. Allow only hosts you
          trust: your site&apos;s code can also send data to them. You can
          change this in Settings &gt; External hosts.
        </p>
        <Button
          type="button"
          size="sm"
          className="gap-1.5"
          disabled={allow.isPending}
          onClick={() => allow.mutate(asked)}
        >
          {allow.isPending ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : null}
          {allow.isPending ? "Reloading preview…" : "Allow and reload"}
        </Button>
      </div>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-6 shrink-0"
        aria-label="Not now"
        title="Not now"
        disabled={allow.isPending}
        onClick={() =>
          setClosedFor([...closedFor, ...asked.map((host) => host.origin)])
        }
      >
        <X className="size-4" />
      </Button>
    </div>
  );
}
