import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  getSiteSecretDeploymentStatusFn,
  redeploySiteForSecretsFn,
} from "@/server/storefront/storefront-site-secret-deployment.serverFn";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { toast } from "sonner";

/**
 * Under the vault's own query key (`storefrontSecretQueries.all()`), so a
 * set, replace or clear in Settings > 私密金鑰 asks again.
 */
export const siteSecretDeploymentStatusQuery = () =>
  queryOptions({
    queryKey: ["storefront-secrets", "deployment-status"] as const,
    queryFn: () => getSiteSecretDeploymentStatusFn(),
    staleTime: 0,
    retry: false,
  });

export const SITE_SECRET_STALE_MESSAGE =
  "Secrets changed. Redeploy the site to use the new values";
export const SITE_SECRET_REDEPLOY_LABEL = "Redeploy site to apply secrets";

type StatusResult = Awaited<ReturnType<typeof getSiteSecretDeploymentStatusFn>>;

/** The stale names and the live release, or null when there is nothing to say. */
export function staleSiteSecretNotice(
  result: StatusResult | undefined,
): {
  names: readonly string[];
  liveReleaseId: string | null;
  redeployAvailable: boolean;
} | null {
  if (!result?.success || !result.data) return null;
  const data = result.data as {
    liveReleaseId: string | null;
    staleSecretNames: string[];
    redeployAvailable: boolean;
  };
  if (data.staleSecretNames.length === 0) return null;
  return {
    names: data.staleSecretNames,
    liveReleaseId: data.liveReleaseId,
    redeployAvailable: data.redeployAvailable,
  };
}

/**
 * Said where an admin changes secrets (Settings > 私密金鑰) and where they
 * publish: the live site still runs older values of the secrets it
 * declares, with the action that applies the new ones. Nothing is rendered
 * while asking, on a refusal, or when the live site is current.
 */
export function SiteSecretRedeployNotice({
  enabled = true,
  compact = false,
  className,
}: {
  enabled?: boolean;
  /** The editor's publish confirmation: smaller text, no title. */
  compact?: boolean;
  className?: string;
}) {
  const client = useQueryClient();
  const query = useQuery({ ...siteSecretDeploymentStatusQuery(), enabled });
  const notice = staleSiteSecretNotice(query.data);
  const redeploy = useMutation({
    mutationFn: (expectedActiveReleaseId: string) =>
      redeploySiteForSecretsFn({ data: { expectedActiveReleaseId } }),
    onSuccess: (result) => {
      if (result.success) toast.success(result.message);
      else toast.error(result.message);
      void client.invalidateQueries({
        queryKey: siteSecretDeploymentStatusQuery().queryKey,
      });
    },
    onError: () => toast.error("The redeploy failed. Try again later"),
  });
  if (!notice) return null;

  const names = notice.names.join("、");
  const action =
    notice.redeployAvailable && notice.liveReleaseId ? (
      <Button
        type="button"
        variant="form"
        size="xs"
        className="gap-1.5"
        data-site-secret-redeploy
        disabled={redeploy.isPending}
        aria-busy={redeploy.isPending}
        onClick={() => redeploy.mutate(notice.liveReleaseId!)}
      >
        {redeploy.isPending ? (
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        ) : null}
        {SITE_SECRET_REDEPLOY_LABEL}
      </Button>
    ) : null;

  if (compact) {
    return (
      <div
        role="alert"
        data-site-secret-stale
        className={cn(
          "space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs",
          className,
        )}
      >
        <p className="flex gap-1.5 font-medium text-foreground">
          <AlertTriangle
            className="mt-0.5 size-3.5 shrink-0 text-amber-500"
            aria-hidden="true"
          />
          {SITE_SECRET_STALE_MESSAGE}
        </p>
        <p className="text-muted-foreground">
          {names}. Publishing redeploys the site too; with nothing to publish,
          redeploy it here.
        </p>
        {action}
      </div>
    );
  }
  return (
    <Alert data-site-secret-stale className={className}>
      <AlertTriangle className="text-amber-500" aria-hidden="true" />
      <AlertTitle>{SITE_SECRET_STALE_MESSAGE}</AlertTitle>
      <AlertDescription>
        <p>
          The live site still uses the old value of {names}. Redeploying
          deploys the live version again with the latest secrets; the site's
          content does not change.
        </p>
        {action}
      </AlertDescription>
    </Alert>
  );
}
