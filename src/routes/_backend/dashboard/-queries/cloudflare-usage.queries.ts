import type { UsagePeriod } from "@/lib/cloudflare-usage/cloudflare-usage";
import { getCloudflareUsage } from "@/server/settings/cloudflare-usage.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const cloudflareUsageQueries = {
  all: () => ["cloudflare-usage"] as const,
  period: (period: UsagePeriod) =>
    queryOptions({
      queryKey: [...cloudflareUsageQueries.all(), period],
      queryFn: () => getCloudflareUsage({ data: { period } }),
    }),
};
