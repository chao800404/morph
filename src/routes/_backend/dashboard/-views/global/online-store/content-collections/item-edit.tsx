import { RouteSurfaceMessage } from "@/components/dialog/route-surface-message";
import { RouteSurfacePending } from "@/components/dialog/route-surface-pending";
import { contentCollectionQueries } from "@queries/content-collection.queries";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { CollectionItemForm } from "./item-form";

/**
 * Edits one item, loaded by the id in the URL. Its collection comes with
 * it, so the form does not depend on `?collection=`.
 */
export default function CollectionItemEdit() {
  const { id } = useParams({ strict: false }) as { id: string };
  const query = useQuery(contentCollectionQueries.detail(id));
  if (query.isPending) return <RouteSurfacePending />;
  const found = query.data?.success ? query.data.data : null;
  if (!found)
    return (
      <RouteSurfaceMessage>
        {query.data?.message ?? "This item was not found"}
      </RouteSurfaceMessage>
    );
  return (
    // One form per item: another id is another form. The same item loaded
    // again (a refetch, or after a conflict) is handed to the mounted form,
    // which keeps what was typed and decides what the newer draft means.
    <CollectionItemForm
      key={found.item.id}
      entry={found.collection}
      item={found.item}
      storefrontId={found.storefrontId}
      themeId={found.themeId}
    />
  );
}
