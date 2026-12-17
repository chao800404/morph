import { queryOptions } from "@tanstack/react-query";
import { listStorefrontSecretsFn } from "@/server/storefront/storefront-secrets.serverFn";

export const storefrontSecretQueries = {
  all: () => ["storefront-secrets"] as const,
  list: () =>
    queryOptions({
      queryKey: [...storefrontSecretQueries.all(), "list", "publish"] as const,
      queryFn: () => listStorefrontSecretsFn({ data: { environment: "publish" } }),
    }),
};
