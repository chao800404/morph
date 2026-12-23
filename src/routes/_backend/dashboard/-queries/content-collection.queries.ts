import type { DashboardSearch } from "@/lib/validations/dashboard-search";
import {
  getCollectionItem,
  listCollectionItems,
  listContentCollections,
} from "@/server/storefront/storefront-collections.serverFn";
import { keepPreviousData, queryOptions } from "@tanstack/react-query";

/**
 * The one dashboard route every content collection of the Theme is shown at:
 * `/dashboard/content-collections?collection=<name>`. The collections are
 * data, so they cannot each be a route of the static registry.
 */
export const CONTENT_COLLECTIONS_SLUG = "content-collections";

export interface CollectionItemListParams {
  collection: string;
  /** The collection's trash instead of its list. */
  trashed: boolean;
  query?: string;
  sortBy: "slug" | "createdAt" | "updatedAt";
  sortOrder: "asc" | "desc";
  page: number;
  limit: number;
}

/** The list's parameters from the URL; null when no collection is named. */
export const normalizeCollectionItemListParams = (
  search: DashboardSearch = {},
): CollectionItemListParams | null => {
  if (!search.collection) return null;
  const sortBy = Array.isArray(search.sortBy)
    ? search.sortBy[0]
    : search.sortBy;
  const sortOrder = Array.isArray(search.sortOrder)
    ? search.sortOrder[0]
    : search.sortOrder;
  return {
    collection: search.collection,
    trashed: search.trash === true,
    query: search.q,
    // The dashboard's shared sort keys call a record's own name `name`.
    sortBy:
      sortBy === "name"
        ? "slug"
        : sortBy === "createdAt"
          ? "createdAt"
          : "updatedAt",
    sortOrder: sortOrder ?? "desc",
    page: Number(search.page) || 1,
    limit: Number(search.limit) || 20,
  };
};

/** What the sidebar calls a collection; one the Theme removed says so. */
export const contentCollectionSidebarTitle = (collection: {
  label: string;
  state: string;
}) =>
  collection.state === "removed"
    ? `${collection.label} (no longer in the Theme)`
    : collection.label;

export const contentCollectionQueries = {
  all: () => ["content-collections"] as const,
  overview: () =>
    queryOptions({
      queryKey: [...contentCollectionQueries.all(), "overview"],
      queryFn: () => listContentCollections(),
    }),
  list: (params: CollectionItemListParams) =>
    queryOptions({
      queryKey: [...contentCollectionQueries.all(), "list", params],
      queryFn: () => listCollectionItems({ data: params }),
      // Kept while paging and sorting one collection; never another
      // collection's rows under this one's name.
      placeholderData: (previous, previousQuery) =>
        (previousQuery?.queryKey[2] as CollectionItemListParams | undefined)
          ?.collection === params.collection
          ? keepPreviousData(previous)
          : undefined,
    }),
  detail: (id: string) =>
    queryOptions({
      queryKey: [...contentCollectionQueries.all(), "detail", id],
      queryFn: () => getCollectionItem({ data: { id } }),
    }),
};
