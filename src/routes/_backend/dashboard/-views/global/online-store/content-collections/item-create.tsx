import { RouteSurfaceMessage } from "@/components/dialog/route-surface-message";
import { RouteSurfacePending } from "@/components/dialog/route-surface-pending";
import type { DashboardSearch } from "@/lib/validations/dashboard-search";
import {
  contentCollectionQueries,
  normalizeCollectionItemListParams,
} from "@queries/content-collection.queries";
import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { CollectionItemForm } from "./item-form";

/** Creates one item of the collection the URL names. */
export default function CollectionItemCreate() {
  const search = useSearch({ strict: false }) as DashboardSearch;
  const params = normalizeCollectionItemListParams(search);
  // The list underneath holds the collection's declaration; the same query.
  const query = useQuery({
    ...contentCollectionQueries.list(
      params ?? {
        collection: "",
        trashed: false,
        sortBy: "updatedAt",
        sortOrder: "desc",
        page: 1,
        limit: 20,
      },
    ),
    enabled: params !== null,
  });
  if (!params)
    return <RouteSurfaceMessage>Choose a collection first</RouteSurfaceMessage>;
  if (query.isPending) return <RouteSurfacePending />;
  const listed = query.data?.success ? query.data.data : null;
  if (!listed)
    return (
      <RouteSurfaceMessage>
        {query.data?.message ?? "Collection not found"}
      </RouteSurfaceMessage>
    );
  return (
    <CollectionItemForm
      entry={listed.collection}
      item={null}
      storefrontId={listed.storefrontId}
      themeId={listed.themeId}
    />
  );
}
