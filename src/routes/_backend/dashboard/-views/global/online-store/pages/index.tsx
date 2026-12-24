import { StatusBadge } from "@/components/ui/status-badge";
import type { CollectionDeclaration } from "@/lib/storefront/collections/collection-declaration";
import type { StorefrontCollectionItemSummaryDTO } from "@/lib/storefront/dto/storefront-collection.dto";
import type {
  StorefrontPageListRowDTO,
  StorefrontThemePageRowDTO,
} from "@/lib/storefront/dto/storefront-page.dto";
import { templateTypeForRoutePath } from "@/lib/storefront/theme-template-routes";
import type { DashboardSearch } from "@/lib/validations/dashboard-search";
import {
  CollectionCreateButton,
  DataTableCard,
  editActionIcon,
  type DataTableColumn,
  type RowAction,
  useCollectionDetailPreload,
  useCollectionEditAction,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import {
  CONTENT_COLLECTIONS_SLUG,
  contentCollectionQueries,
} from "@queries/content-collection.queries";
import {
  normalizeStorefrontPageListParams,
  storefrontPageQueries,
} from "@queries/storefront-page.queries";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { List, PanelsTopLeft, Plus, SquarePen } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import {
  CollectionItemSiteBadge,
  collectionItemUrl,
} from "../content-collections/collection-shared";
import { ThemePageContent } from "./theme-page-content";

/** A page under a dynamic page of the Theme. */
type ChildRow =
  | {
      kind: "item";
      id: string;
      collection: string;
      title: string;
      url: string;
      item: StorefrontCollectionItemSummaryDTO;
    }
  | {
      kind: "entry";
      id: string;
      title: string;
      url: string;
      parent: StorefrontThemePageRowDTO;
    }
  /** What stands for the rows that are not there: loading, none, or more. */
  | { kind: "note"; id: string; title: string; collection?: string };
type Row = StorefrontPageListRowDTO | ChildRow;

/** Items shown under a page; the collection's own list has the rest. */
const SUB_PAGE_LIMIT = 50;

/** What an item is called: its first text field that says something. */
function itemTitle(
  item: StorefrontCollectionItemSummaryDTO,
  declaration: CollectionDeclaration | null,
): string {
  for (const [key, field] of Object.entries(declaration?.fields ?? {})) {
    const value = item.data[key];
    if (field.type === "text" && typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return item.slug;
}

function urlOf(row: Row): string {
  switch (row.kind) {
    case "theme":
      return row.path;
    case "cms":
      return `/${row.handle}`;
    case "note":
      return "";
    default:
      return row.url;
  }
}

export default function StorefrontPages() {
  const search = useSearch({ strict: false }) as DashboardSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  const query = useQuery(
    storefrontPageQueries.list(normalizeStorefrontPageListParams(search)),
  );
  const preloadDetail = useCollectionDetailPreload("pages");
  const editActions = useCollectionEditAction("pages");
  const result = query.data;
  const rows: Row[] = result?.success ? result.data.pages : [];

  // The open dynamic pages, and the items of the collections they show.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const openCollections = rows.flatMap((row) =>
    row.kind === "theme" &&
    row.children?.source === "collection" &&
    open.has(row.id)
      ? [row.children.collection]
      : [],
  );
  const items = useQueries({
    queries: openCollections.map((collection) =>
      contentCollectionQueries.list({
        collection,
        trashed: false,
        sortBy: "updatedAt",
        sortOrder: "desc",
        page: 1,
        limit: SUB_PAGE_LIMIT,
      }),
    ),
  });

  const childrenOf = (row: Row): Row[] => {
    if (row.kind !== "theme" || !row.children) return [];
    const { children } = row;
    if (children.source === "file") {
      return children.pages.map((page) => ({
        kind: "entry",
        id: `${row.id}:${page.path}`,
        title: page.title,
        url: page.path,
        parent: row,
      }));
    }
    const { collection } = children;
    const note = (title: string, all = false): Row => ({
      kind: "note",
      id: `${row.id}:note`,
      title,
      ...(all ? { collection } : {}),
    });
    const listed = items[openCollections.indexOf(collection)]?.data;
    if (!listed) return [note("Loading…")];
    if (!listed.success) return [note(listed.message)];
    const { items: found, pagination } = listed.data;
    if (found.length === 0) return [note("No pages yet")];
    const { declaration } = listed.data.collection;
    return [
      ...found.map((item): Row => ({
        kind: "item",
        id: item.id,
        collection,
        title: itemTitle(item, declaration),
        url: collectionItemUrl(declaration, item.slug) ?? item.slug,
        item,
      })),
      ...(pagination.total > found.length
        ? [note(`View all ${pagination.total}`, true)]
        : []),
    ];
  };

  const columns = useMemo<DataTableColumn<Row>[]>(
    () => [
      {
        key: "title",
        header: "Title",
        className: "font-medium",
        cell: (row) =>
          row.kind === "note" ? (
            <span className="text-muted-foreground">{row.title}</span>
          ) : (
            row.title
          ),
      },
      { key: "url", header: "URL", cell: urlOf },
      {
        key: "source",
        header: "Source",
        cell: (row) => {
          if (row.kind === "note") return null;
          if (row.kind === "cms") return "CMS";
          return row.kind === "item" ? "Content" : "Theme";
        },
      },
      {
        key: "status",
        header: "Status",
        cell: (row) => {
          if (row.kind === "note") return null;
          if (row.kind === "item") {
            return <CollectionItemSiteBadge state={row.item.siteState} />;
          }
          const { status } = row.kind === "entry" ? row.parent : row;
          return (
            <StatusBadge
              variant="plain"
              color={
                status === "published"
                  ? "green"
                  : status === "archived"
                    ? "grey"
                    : "amber"
              }
            >
              {status[0].toUpperCase() + status.slice(1)}
            </StatusBadge>
          );
        },
      },
      {
        key: "updatedAt",
        header: "Updated",
        cell: (row) =>
          row.kind === "note"
            ? null
            : new Date(
                row.kind === "item"
                  ? row.item.updatedAt
                  : row.kind === "entry"
                    ? row.parent.updatedAt
                    : row.updatedAt,
              ).toLocaleDateString(),
      },
    ],
    [],
  );

  /** Opens (or, with none, closes) the content form of a Theme page. */
  const openContent = (path: string | undefined) =>
    void navigate({
      to: "/dashboard/$slug",
      params: { slug: "pages" },
      search: { ...search, themePage: path },
    });
  // A page is edited in full where its source is: the visual editor, on it.
  const openInEditor = useCallback(
    (
      page: Pick<StorefrontThemePageRowDTO, "storefrontId" | "themeId">,
      path: string,
    ) =>
      void navigate({
        to: "/store/$storefrontId/themes/$themeId/editor",
        params: { storefrontId: page.storefrontId, themeId: page.themeId },
        search: {
          template: templateTypeForRoutePath(path) ?? "index",
          viewport: "desktop",
          routePath: path,
        },
      }),
    [navigate],
  );
  const openCollection = (collection: string) =>
    void navigate({
      to: "/dashboard/$slug",
      params: { slug: CONTENT_COLLECTIONS_SLUG },
      search: { collection },
    });
  const toggle = (row: Row) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(row.id)) next.add(row.id);
      return next;
    });
  const hasChildren = (row: Row) =>
    row.kind === "theme" && row.children !== undefined;
  const invalidate = useCallback(
    () =>
      void client.invalidateQueries({ queryKey: storefrontPageQueries.all() }),
    [client],
  );

  const openRow = (row: Row) => {
    switch (row.kind) {
      case "theme":
        return hasChildren(row) ? toggle(row) : openContent(row.path);
      case "entry":
        return openInEditor(row.parent, row.url);
      case "item":
        return void navigate({
          to: "/dashboard/$slug/$id/edit",
          params: { slug: CONTENT_COLLECTIONS_SLUG, id: row.id },
          search: { collection: row.collection },
        });
      case "note":
        return row.collection ? openCollection(row.collection) : undefined;
      default:
        return void navigate({
          to: "/dashboard/$slug/$id",
          params: { slug: "pages", id: row.id },
        });
    }
  };
  const rowActions = (row: Row): RowAction[] => {
    if (row.kind === "cms") return editActions(row.id);
    if (row.kind === "note") return [];
    if (row.kind === "item") {
      return [
        { label: "Edit", icon: editActionIcon, onSelect: () => openRow(row) },
      ];
    }
    if (row.kind === "theme" && row.children?.source === "collection") {
      const { collection } = row.children;
      return [
        {
          label: "New page",
          icon: <Plus className="size-4" />,
          onSelect: () =>
            void navigate({
              to: "/dashboard/$slug/create",
              params: { slug: CONTENT_COLLECTIONS_SLUG },
              search: { collection },
            }),
        },
        {
          label: "View all",
          icon: <List className="size-4" />,
          onSelect: () => openCollection(collection),
        },
      ];
    }
    const editContent = (page: StorefrontThemePageRowDTO) => ({
      label: "Edit content",
      icon: <SquarePen className="size-4" />,
      onSelect: () => openContent(page.path),
    });
    if (row.kind === "theme" && row.dynamic) {
      // Content every page of the pattern shares, where it has a Document.
      return templateTypeForRoutePath(row.path) ? [editContent(row)] : [];
    }
    const editor = {
      label: "Open in editor",
      icon: <PanelsTopLeft className="size-4" />,
      onSelect: () =>
        row.kind === "entry"
          ? openInEditor(row.parent, row.url)
          : openInEditor(row, row.path),
    };
    if (row.kind === "entry") return [editor];
    return [editContent(row), editor];
  };

  const { themePage } = search;
  const openPage = rows.find(
    (row) => row.kind === "theme" && row.path === themePage,
  );
  return (
    <>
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
        subRows={{
          hasSubRows: hasChildren,
          isOpen: (row) => open.has(row.id),
          onToggle: toggle,
          getSubRows: childrenOf,
        }}
        // A dynamic page is a pattern: no one address the editor could open.
        isRowClickable={(row) =>
          row.kind === "note"
            ? row.collection !== undefined
            : row.kind !== "theme" || !row.dynamic || hasChildren(row)
        }
        onRowClick={openRow}
        onRowPreload={(row) => {
          if (row.kind === "cms") preloadDetail(row.id);
        }}
        rowActions={rowActions}
        pagination={result?.success ? result.data.pagination : undefined}
      />
      {themePage ? (
        <ThemePageContent
          key={themePage}
          path={themePage}
          title={openPage?.title ?? themePage}
          onClose={() => openContent(undefined)}
          onOpenInEditor={(page) => openInEditor(page, themePage)}
        />
      ) : null}
    </>
  );
}
