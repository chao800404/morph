import { getStorefront } from "@/server/storefront/storefronts.serverFn";
import { listDeletedFrontEnds } from "@/server/storefront/front-end.serverFn";
import { getThemePackagesState } from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { queryOptions } from "@tanstack/react-query";

const PACKAGES_POLL_MS = 4_000;

export const storefrontQueries = {
  all: () => ["storefront"] as const,
  detail: (id?: string) =>
    queryOptions({
      queryKey: [...storefrontQueries.all(), "detail", id ?? "active"],
      queryFn: () => getStorefront({ data: id ? { id } : {} }),
    }),
  deletedFrontEnds: (storefrontId: string) =>
    queryOptions({
      queryKey: [...storefrontQueries.all(), "deleted", storefrontId],
      queryFn: () => listDeletedFrontEnds({ data: { storefrontId } }),
    }),
  /** Asked again only while the site's packages are being installed. */
  packages: (storefrontId: string, themeId: string) => {
    const queryKey = [
      ...storefrontQueries.all(),
      "packages",
      storefrontId,
      themeId,
    ] as const;
    return queryOptions({
      queryKey,
      queryFn: ({ client }) => {
        const known =
          client.getQueryData<
            Awaited<ReturnType<typeof getThemePackagesState>>
          >(queryKey);
        const installKey =
          known?.success && known.data.state === "installing"
            ? (known.data.installKey ?? undefined)
            : undefined;
        return getThemePackagesState({
          data: { storefrontId, themeId, installKey },
        });
      },
      retry: false,
      refetchInterval: ({ state }) =>
        state.data?.success && state.data.data.state === "installing"
          ? PACKAGES_POLL_MS
          : false,
    });
  },
};
