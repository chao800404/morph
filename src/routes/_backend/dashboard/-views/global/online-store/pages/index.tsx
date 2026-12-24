import { StatusBadge } from "@/components/ui/status-badge";
import type { StorefrontPageListRowDTO } from "@/lib/storefront/dto/storefront-page.dto";
import { templateTypeForRoutePath } from "@/lib/storefront/theme-template-routes";
import type { DashboardSearch } from "@/lib/validations/dashboard-search";
import {
  CollectionCreateButton,
  DataTableCard,
  editActionIcon,
  type DataTableColumn,
  useCollectionDetailPreload,
  useCollectionEditAction,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import {
  normalizeStorefrontPageListParams,
  storefrontPageQueries,
} from "@queries/storefront-page.queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";

export default function StorefrontPages() {
  const search = useSearch({ strict: false }) as DashboardSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  const query = useQuery(
    storefrontPageQueries.list(normalizeStorefrontPageListParams(search)),
  );
  const preloadDetail = useCollectionDetailPreload("pages");
  const editActions = useCollectionEditAction("pages");
  const columns = useMemo<DataTableColumn<StorefrontPageListRowDTO>[]>(
    () => [
      {
        key: "title",
        header: "Title",
        className: "font-medium",
        cell: (row) => row.title,
      },
      {
        key: "url",
        header: "URL",
        cell: (row) => (row.kind === "theme" ? row.path : `/${row.handle}`),
      },
      {
        key: "source",
        header: "Source",
        cell: (row) => (row.kind === "theme" ? "Theme" : "CMS"),
      },
      {
        key: "status",
        header: "Status",
        cell: (row) => (
          <StatusBadge
            variant="plain"
            color={
              row.status === "published"
                ? "green"
                : row.status === "archived"
                  ? "grey"
                  : "amber"
            }
          >
            {row.status[0].toUpperCase() + row.status.slice(1)}
          </StatusBadge>
        ),
      },
      {
        key: "updatedAt",
        header: "Updated",
        cell: (row) => new Date(row.updatedAt).toLocaleDateString(),
      },
    ],
    [],
  );
  // A Theme page is edited where its source is: the visual editor, on it.
  const openInEditor = useCallback(
    (row: Extract<StorefrontPageListRowDTO, { kind: "theme" }>) =>
      void navigate({
        to: "/store/$storefrontId/themes/$themeId/editor",
        params: { storefrontId: row.storefrontId, themeId: row.themeId },
        search: {
          template: templateTypeForRoutePath(row.path) ?? "index",
          viewport: "desktop",
          routePath: row.path,
        },
      }),
    [navigate],
  );
  const result = query.data;
  const rows = result?.success ? result.data.pages : [];
  const invalidate = useCallback(
    () =>
      void client.invalidateQueries({ queryKey: storefrontPageQueries.all() }),
    [client],
  );

  return (
    <DataTableCard
      label="Pages"
      description="Every page of your online store: the Theme's own and the ones created here."
      headerActions={<CollectionCreateButton slug="pages" />}
      columns={columns}
      rows={rows}
      getRowId={(row) => row.id}
      isPending={query.isPending}
      errorMessage={result && !result.success ? result.message : null}
      onRetry={invalidate}
      emptyTitle="No pages yet"
      emptyDescription="Create the first versioned page for your online store."
      searchPlaceholder="Search pages"
      sortOptions={[
        { value: "name", label: "Title" },
        { value: "createdAt", label: "Created" },
        { value: "updatedAt", label: "Updated" },
      ]}
      // A dynamic page is a pattern: no one address the editor could open.
      isRowClickable={(row) => row.kind === "cms" || !row.dynamic}
      onRowClick={(row) => {
        if (row.kind === "theme") {
          openInEditor(row);
          return;
        }
        void navigate({
          to: "/dashboard/$slug/$id",
          params: { slug: "pages", id: row.id },
        });
      }}
      onRowPreload={(row) => {
        if (row.kind === "cms") preloadDetail(row.id);
      }}
      rowActions={(row) => {
        if (row.kind === "cms") return editActions(row.id);
        return row.dynamic
          ? []
          : [
              {
                label: "Open in editor",
                icon: editActionIcon,
                onSelect: () => openInEditor(row),
              },
            ];
      }}
      pagination={result?.success ? result.data.pagination : undefined}
    />
  );
}
