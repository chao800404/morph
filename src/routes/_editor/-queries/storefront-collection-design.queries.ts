import { queryOptions } from "@tanstack/react-query";
import {
  readCollectionEntryForDesign,
  readCollectionPublishState,
} from "@/server/storefront/storefront-collections.serverFn";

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
  /**
   * Whether the next site publish would change the collection items
   * visitors get, and which items it would serve. The server's reading:
   * items are published, unpublished and deleted in the admin, where this
   * editor sees none of it. Never fresh, so coming back to the editor
   * (mount or window focus) asks again.
   */
  publishState: (storefrontId: string, themeId: string) =>
    queryOptions({
      queryKey: [
        ...storefrontCollectionDesignQueries.all(),
        "publish-state",
        storefrontId,
        themeId,
      ],
      queryFn: () => readCollectionPublishState({ data: { themeId } }),
      staleTime: 0,
      refetchOnWindowFocus: true,
      refetchOnMount: "always",
    }),
};
