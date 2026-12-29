import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  DataTableCard,
  deleteActionIcon,
  type DataTableColumn,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import { useInfoStore } from "@/routes/_backend/dashboard/-views/features/global-info/use-info-store";
import type { SiteBindingDTO } from "@/server/storefront/storefront-site-bindings.serverFn";
import { storefrontSiteBindingQueries } from "@queries/storefront-site-binding.queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  adoptSiteResourceAction,
  adoptSiteResourceFormFields,
  removeSiteBindingAction,
} from "./site-resource-actions";

const TYPE_LABEL: Record<SiteBindingDTO["type"], string> = {
  d1: "D1 database",
  r2: "R2 bucket",
  kv: "KV namespace",
  analytics_engine: "Analytics Engine",
  ratelimit: "Rate limit",
};

/**
 * Settings > Site resources: the Cloudflare resources the site's own bindings
 * use. Publish creates them; the site's data in them is the site's own and is
 * not shown or edited here. Removing a mapping keeps the resource.
 */
export default function SiteResources() {
  const client = useQueryClient();
  const { data: result, isPending } = useQuery(storefrontSiteBindingQueries.list());
  const { setInfoData, setInfoOpen } = useInfoStore(
    useShallow((state) => ({
      setInfoData: state.setInfoData,
      setInfoOpen: state.setOpen,
    })),
  );
  const invalidate = useCallback(
    () => void client.invalidateQueries({ queryKey: storefrontSiteBindingQueries.all() }),
    [client],
  );
  const columns = useMemo<DataTableColumn<SiteBindingDTO>[]>(
    () => [
      { key: "bindingName", header: "Binding", className: "font-medium", cell: (row) => row.bindingName },
      { key: "type", header: "Type", cell: (row) => TYPE_LABEL[row.type] },
      {
        key: "resource",
        header: "Resource",
        cell: (row) =>
          row.type === "ratelimit" ? (
            `Namespace ${row.resourceId}`
          ) : (
            <span className="inline-flex flex-col">
              <span>{row.resourceName ?? row.resourceId}</span>
              {row.resourceName && row.resourceName !== row.resourceId ? (
                <span className="text-muted-foreground text-xs">{row.resourceId}</span>
              ) : null}
            </span>
          ),
      },
      {
        key: "origin",
        header: "Origin",
        cell: (row) => (
          <StatusBadge variant="plain" color={row.createdByMorph ? "blue" : "purple"}>
            {row.createdByMorph ? "Created by Morph" : "Adopted"}
          </StatusBadge>
        ),
      },
      { key: "createdAt", header: "Since", cell: (row) => new Date(row.createdAt).toLocaleDateString() },
    ],
    [],
  );
  const adopt = useCallback(() => {
    setInfoData({
      title: "Adopt an existing resource",
      description:
        "Bind a resource that already exists in this Cloudflare account instead of letting publish create one.",
      fields: adoptSiteResourceFormFields(),
      action: adoptSiteResourceAction,
      confirmLabel: "Adopt",
      onSuccess: invalidate,
    });
    setInfoOpen(true);
  }, [invalidate, setInfoData, setInfoOpen]);
  const remove = useCallback(
    (row: SiteBindingDTO) => {
      setInfoData({
        title: "Remove mapping",
        description: `Stop binding “${row.bindingName}” to this resource? The resource and its data are kept in Cloudflare; the next publish creates or asks for a new one.`,
        fields: [{ type: "hidden", name: "id", value: row.id }],
        action: removeSiteBindingAction,
        confirmLabel: "Remove",
        confirmVariant: "destructive",
        onSuccess: invalidate,
      });
      setInfoOpen(true);
    },
    [invalidate, setInfoData, setInfoOpen],
  );
  return (
    <DataTableCard
      label="Site resources"
      description="Databases, buckets and other Cloudflare resources your site's own code uses. Publish creates them in this account."
      headerActions={
        <Button size="sm" variant="outline" onClick={adopt}>
          <Plus className="size-4" />
          Adopt resource
        </Button>
      }
      columns={columns}
      rows={result?.success ? [...result.data.bindings] : []}
      getRowId={(row) => row.id}
      isPending={isPending}
      errorMessage={result && !result.success ? result.message : null}
      onRetry={invalidate}
      emptyTitle="No site resources yet"
      emptyDescription="When the site declares a database, bucket or similar binding, publish creates it here."
      rowActions={(row) => [
        {
          label: "Remove mapping",
          icon: deleteActionIcon,
          destructive: true,
          onSelect: () => remove(row),
        },
      ]}
    />
  );
}
