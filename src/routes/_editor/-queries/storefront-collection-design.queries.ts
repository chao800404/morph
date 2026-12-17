import { queryOptions } from "@tanstack/react-query";
import { readCollectionEntryForDesign } from "@/server/storefront/storefront-collections.serverFn";

export const storefrontCollectionDesignQueries = {
  all: () => ["storefront-collection-design"] as const,
  /**
   * What Design shows for the collection entry and JSON files behind one
   * Astro page (collections v1 PR 3), read at the saved source generation the
   * workspace holds: a new generation is a new key. A hint only; the write
   * reads the page's source again.
   */
  entry: (
    storefrontId: string,
    themeId: string,
    routePath: string,
    sourceGeneration: number,
  ) =>
    queryOptions({
      queryKey: [
        ...storefrontCollectionDesignQueries.all(),
        storefrontId,
        themeId,
        routePath,
        sourceGeneration,
      ],
      queryFn: () =>
        readCollectionEntryForDesign({
          data: {
            themeId,
            routePath,
            expectedSourceGeneration: sourceGeneration,
          },
        }),
    }),
};
