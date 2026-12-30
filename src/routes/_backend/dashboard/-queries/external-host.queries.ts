import { listExternalHosts } from "@/server/settings/external-hosts.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const externalHostQueries = {
  all: () => ["external-hosts"] as const,
  list: () =>
    queryOptions({
      queryKey: [...externalHostQueries.all(), "list"],
      queryFn: () => listExternalHosts(),
      // A preview adds to the list while it is used, in another tab.
      staleTime: 0,
    }),
};
