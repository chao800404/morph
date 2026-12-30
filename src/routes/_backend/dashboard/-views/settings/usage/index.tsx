import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  CLOUDFLARE_BILLING_TOKEN_NAME,
  type UsagePeriod,
  type UsageProduct,
} from "@/lib/cloudflare-usage/cloudflare-usage";
import {
  DataTableCard,
  type DataTableColumn,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import { getCloudflareUsage } from "@/server/settings/cloudflare-usage.serverFn";
import { cloudflareUsageQueries } from "@queries/cloudflare-usage.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { DailyCostChart } from "./daily-cost-chart";
import { formatCost, formatDay, formatQuantity } from "./usage-format";

/** Settings > Usage & costs: what the whole Cloudflare account used. */
export default function CloudflareUsageView() {
  const client = useQueryClient();
  const [period, setPeriod] = useState<UsagePeriod>("current");
  const query = useQuery(cloudflareUsageQueries.period(period));
  const refresh = useMutation({
    mutationFn: (asked: UsagePeriod) =>
      getCloudflareUsage({ data: { period: asked, refresh: true } }),
    onSuccess: (result, asked) => {
      if (result.success) {
        client.setQueryData(
          cloudflareUsageQueries.period(asked).queryKey,
          result,
        );
      } else {
        toast.error(result.message);
      }
    },
    onError: () => toast.error("Could not refresh the usage. Try again later."),
  });

  const result = query.data;
  const usage = result?.success ? result.data.usage : null;
  const currency = usage?.currency ?? "USD";
  const errorMessage = query.isError
    ? "Could not read the usage. Try again later."
    : result && !result.success
      ? result.message
      : null;
  const columns = useMemo<DataTableColumn<UsageProduct>[]>(
    () => [
      {
        key: "product",
        header: "Product",
        className: "font-medium",
        cell: (row) => row.name,
      },
      {
        key: "usage",
        header: "Usage",
        className: "tabular-nums",
        cell: (row) => `${formatQuantity(row.quantity)} ${row.unit}`,
      },
      {
        key: "cost",
        header: "Cost",
        className: "tabular-nums",
        cell: (row) => formatCost(row.cost, currency),
      },
    ],
    [currency],
  );

  if (result?.success && !usage) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Usage &amp; costs</CardTitle>
          <CardDescription>
            Connect Cloudflare billing to see what this account uses.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-6">
          <ol className="list-decimal space-y-2 pl-5 text-sm">
            <li>
              In Cloudflare, create an API token with only the{" "}
              <strong>Billing Read</strong> permission for this account.
            </li>
            <li>
              In{" "}
              <Link
                to="/dashboard/settings/$slug"
                params={{ slug: "secrets" }}
                className="underline underline-offset-4"
              >
                Saved secrets
              </Link>
              , add it as <code>{CLOUDFLARE_BILLING_TOKEN_NAME}</code>, used by
              Morph.
            </li>
          </ol>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Usage &amp; costs</CardTitle>
          <CardDescription className="col-span-2">
            Usage charges of the whole Cloudflare account, every site and
            project in it. Fixed plan fees are not included, and Cloudflare
            updates the figures once a day.
          </CardDescription>
          <CardAction className="row-span-1 flex items-center gap-2">
            <Tabs
              value={period}
              onValueChange={(value) => setPeriod(value as UsagePeriod)}
            >
              <TabsList aria-label="Billing period">
                <TabsTrigger value="current">Current</TabsTrigger>
                <TabsTrigger value="previous">Previous</TabsTrigger>
              </TabsList>
            </Tabs>
            <Button
              size="icon"
              variant="outline"
              aria-label="Refresh usage"
              title="Refresh usage"
              disabled={refresh.isPending || query.isPending}
              onClick={() => refresh.mutate(period)}
            >
              <RefreshCw
                className={refresh.isPending ? "size-4 animate-spin" : "size-4"}
              />
            </Button>
          </CardAction>
        </CardHeader>
        {usage ? (
          <CardContent className="space-y-6 pt-6">
            <div>
              <div className="text-3xl font-semibold">
                {formatCost(usage.cost, currency)}
              </div>
              <p className="text-muted-foreground text-sm">
                {usage.periodStart
                  ? `Billing period from ${formatDay(usage.periodStart)}. `
                  : null}
                Checked {new Date(usage.fetchedAt).toLocaleString()}
              </p>
            </div>
            <DailyCostChart days={usage.days} currency={currency} />
          </CardContent>
        ) : null}
      </Card>
      <DataTableCard
        label="Products"
        columns={columns}
        rows={usage?.products ?? []}
        getRowId={(row) => `${row.name}:${row.unit}`}
        isPending={query.isPending}
        errorMessage={errorMessage}
        onRetry={() => void query.refetch()}
        emptyTitle="No usage yet"
        emptyDescription="Cloudflare has reported no usage for this billing period."
      />
    </div>
  );
}
