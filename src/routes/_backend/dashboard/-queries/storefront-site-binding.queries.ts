import { listSiteBindings } from "@/server/storefront/storefront-site-bindings.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const storefrontSiteBindingQueries = {
  all: () => ["storefront-site-bindings"] as const,
  list: () =>
    queryOptions({
      queryKey: [...storefrontSiteBindingQueries.all(), "list"],
      queryFn: () => listSiteBindings(),
    }),
};
