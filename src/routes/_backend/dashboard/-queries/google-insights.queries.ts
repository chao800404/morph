import { getGoogleInsights } from "@/server/settings/google-insights.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const googleInsightsQueries = {
  all: () => ["google-insights"] as const,
  current: () =>
    queryOptions({
      queryKey: [...googleInsightsQueries.all(), "current"],
      queryFn: () => getGoogleInsights({ data: {} }),
      // Kept an hour on the server; no reason to ask on every visit.
      staleTime: 5 * 60 * 1000,
    }),
};
