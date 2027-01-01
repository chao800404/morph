import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { StorefrontCollectionItemSummaryDTO } from "@/lib/storefront/dto/storefront-collection.dto";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import { richTextWords } from "@/lib/storefront/theme-content-values";
import type { DashboardSearch } from "@/lib/validations/dashboard-search";
import { CardWrapper } from "@/routes/_backend/dashboard/-components/card-wrapper";
import {
  DataTableCard,
  editActionIcon,
  type DataTableColumn,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import { deleteRemovedContentCollection } from "@/server/storefront/storefront-collections.serverFn";
import {
  CONTENT_COLLECTIONS_SLUG,
  contentCollectionQueries,
  contentCollectionSidebarTitle,
  normalizeCollectionItemListParams,
} from "@queries/content-collection.queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  awaitsSitePublish,
  CollectionItemSiteBadge,
  CollectionStateNotice,
  liveVersionText,
  PublishSiteLink,
} from "./collection-shared";
import { useCollectionTrash } from "./collection-trash";

/**
 * Every content collection of the Theme, at one route:
 * `/dashboard/content-collections?collection=<name>`. `&trash=true` shows
 * that collection's trash: the items deleted from it, to restore or to
 * delete for good.
 *
 * `collection` is URL state the server judges against the Theme's
 * declaration. Without it, or with a name the Theme does not have, this page
 * lists the collections there are; it never fails the dashboard.
 */
export default function ContentCollections() {
  const search = useSearch({ strict: false }) as DashboardSearch;
  const params = normalizeCollectionItemListParams(search);
  return params ? (
    <CollectionItems
      key={`${params.collection}:${params.trashed ? "trash" : "list"}`}
    />
  ) : (
    <CollectionChooser />
  );
}

/** What a list cell shows of one field's value. */
function cellText(
  definition: ThemeContentFieldDefinition,
  value: unknown,
): string {
  if (value === undefined || value === null) return "—";
  switch (definition.type) {
    case "boolean":
      return value === true ? "Yes" : "No";
    case "select":
      return (
        definition.options.find((option) => option.value === value)?.label ??
        String(value)
      );
    case "number":
      return String(value);
    case "richtext": {
      const words = richTextWords(String(value));
      return words.length > 80 ? `${words.slice(0, 80)}…` : words || "—";
    }
    default: {
      const text = typeof value === "string" ? value : "";
      return text.length > 80 ? `${text.slice(0, 80)}…` : text || "—";
    }
  }
}

/** Fields short enough to read in a table: the first three of them. */
const LISTED_FIELD_TYPES = new Set([
  "text",
  "number",
  "boolean",
  "select",
  "date",
]);

function CollectionChooser({ unknown }: { unknown?: string }) {
  const query = useQuery(contentCollectionQueries.overview());
  const overview = query.data?.success ? query.data.data : null;
  return (
    <div className="flex flex-col gap-4" data-testid="collection-chooser">
      {unknown ? (
        <Alert variant="muted" data-testid="collection-unknown">
          <AlertTitle>Collection "{unknown}" was not found</AlertTitle>
          <AlertDescription>
            The Theme does not declare this collection, and no items are stored
            for it.
          </AlertDescription>
        </Alert>
      ) : null}
      {overview?.file === "invalid" && overview.fileError ? (
        <Alert variant="destructive" data-testid="collection-file-error">
          <AlertTitle>src/morph/collections.ts cannot be parsed</AlertTitle>
          <AlertDescription>
            {overview.fileError.message}
            {overview.fileError.line
              ? ` (line ${overview.fileError.line})`
              : ""}
          </AlertDescription>
        </Alert>
      ) : null}
      <CardWrapper
        label="Content collections"
        description={
          query.isPending
            ? "Loading…"
            : query.data && !query.data.success
              ? query.data.message
              : overview?.collections.length
                ? "Choose a collection to manage its items."
                : "This Theme declares no collections yet. Declare one in src/morph/collections.ts in Code and it appears here."
        }
      >
        {overview?.collections.length ? (
          <ul className="flex flex-col gap-1 p-2">
            {overview.collections.map((collection) => (
              <li key={collection.key}>
                <Button variant="ghost" size="sm" asChild>
                  <Link
                    to="/dashboard/$slug"
                    params={{ slug: CONTENT_COLLECTIONS_SLUG }}
                    search={{ collection: collection.key }}
                  >
                    {contentCollectionSidebarTitle(collection)}
                  </Link>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardWrapper>
    </div>
  );
}

function CollectionItems() {
  const search = useSearch({ strict: false }) as DashboardSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  // Rendered only with a collection named; see `ContentCollections`.
  const params = normalizeCollectionItemListParams(search)!;
  const query = useQuery(contentCollectionQueries.list(params));
  const result = query.data;
  const listed = result?.success ? result.data : null;
  const entry = listed?.collection ?? null;
  const declaration = entry?.declaration ?? null;
  const writable = entry?.state.kind === "ready";
  const trashed = params.trashed;
  const label = entry?.label ?? params.collection;
  const trash = useCollectionTrash(label);

  const columns = useMemo<
    DataTableColumn<StorefrontCollectionItemSummaryDTO>[]
  >(() => {
    const fields = Object.entries(declaration?.fields ?? {})
      .filter(([, definition]) => LISTED_FIELD_TYPES.has(definition.type))
      .slice(0, 3);
    return [
      {
        key: "slug",
        header: "Slug",
        className: "font-medium",
        cell: (row) => row.slug,
      },
      ...fields.map(
        ([
          key,
          definition,
        ]): DataTableColumn<StorefrontCollectionItemSummaryDTO> => ({
          key: `field:${key}`,
          header: definition.label ?? key,
          cell: (row) => cellText(definition, row.data[key]),
        }),
      ),
      {
        key: "siteState",
        header: "Status",
        cell: (row) => <CollectionItemSiteBadge state={row.siteState} />,
      },
      {
        key: "liveVersion",
        header: "Live version",
        cell: (row) => liveVersionText(row),
      },
      {
        key: "workspaceVersion",
        header: "Workspace version",
        cell: (row) => `v${row.version}`,
      },
      {
        key: "updatedAt",
        // A deleted item is not written again until it leaves the trash.
        header: trashed ? "Deleted" : "Updated",
        cell: (row) => new Date(row.updatedAt).toLocaleDateString(),
      },
    ];
  }, [declaration, trashed]);

  const invalidate = useCallback(
    () =>
      void client.invalidateQueries({
        queryKey: contentCollectionQueries.all(),
      }),
    [client],
  );
  const openItem = useCallback(
    (id: string) =>
      void navigate({
        to: "/dashboard/$slug/$id/edit",
        params: { slug: CONTENT_COLLECTIONS_SLUG, id },
        search: {
          collection: params.collection,
          ...(trashed ? { trash: true } : {}),
        },
      }),
    [navigate, params.collection, trashed],
  );

  if (
    result &&
    !result.success &&
    (result as { error?: string }).error === "COLLECTION_NOT_FOUND"
  ) {
    return <CollectionChooser unknown={params.collection} />;
  }

  const rows = listed?.items ?? [];
  const pending = rows.some((row) => awaitsSitePublish(row.siteState));

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="collection-items"
      data-collection-view={trashed ? "trash" : "list"}
    >
      {entry ? <CollectionStateNotice state={entry.state} /> : null}
      {pending ? (
        <Alert variant="muted" data-testid="collection-pending-publish">
          <AlertTitle>Some items are marked but not live yet</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>
              Publishing or unpublishing one item only marks it; it takes effect
              when the site is published.
            </span>
            <PublishSiteLink
              storefrontId={listed?.storefrontId ?? null}
              themeId={listed?.themeId ?? null}
            />
          </AlertDescription>
        </Alert>
      ) : null}
      <DataTableCard
        label={trashed ? `${label}: trash` : label}
        description={
          trashed
            ? "Deleted items. Restore them or delete them permanently; other items can use their slugs."
            : declaration?.path
              ? `Each item is shown at ${declaration.path}`
              : "A content collection the Theme declares."
        }
        headerActions={
          <div className="flex items-center gap-2">
            <Button variant="cardHeader" size="xs" className="gap-2" asChild>
              <Link
                to="/dashboard/$slug"
                params={{ slug: CONTENT_COLLECTIONS_SLUG }}
                search={
                  trashed
                    ? { collection: params.collection }
                    : { collection: params.collection, trash: true }
                }
                data-testid={
                  trashed ? "collection-trash-back" : "collection-trash-open"
                }
              >
                {trashed ? (
                  <ArrowLeft className="size-4" />
                ) : (
                  <Trash2 className="size-4" />
                )}
                {trashed ? "Back to list" : "Trash"}
              </Link>
            </Button>
            {entry?.state.kind === "removed" && !trashed ? (
              <DeleteRemovedCollection
                collection={params.collection}
                label={label}
              />
            ) : null}
            {writable && !trashed ? (
              <Button
                variant="form"
                size="xs"
                className="gap-2"
                data-testid="collection-item-create"
                onClick={() =>
                  void navigate({
                    to: "/dashboard/$slug/create",
                    params: { slug: CONTENT_COLLECTIONS_SLUG },
                    search: { collection: params.collection },
                  })
                }
              >
                <Plus className="size-4" />
                New item
              </Button>
            ) : null}
          </div>
        }
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        isPending={query.isPending}
        errorMessage={result && !result.success ? result.message : null}
        onRetry={invalidate}
        emptyTitle={trashed ? "The trash is empty" : "No items yet"}
        emptyDescription={
          trashed
            ? "Deleted items are kept here first."
            : writable
              ? "Add the first item to this collection."
              : "This collection has no items."
        }
        searchPlaceholder="Search by slug"
        sortOptions={[
          { value: "name", label: "Slug" },
          { value: "createdAt", label: "Created" },
          { value: "updatedAt", label: "Updated" },
        ]}
        onRowClick={(row) => openItem(row.id)}
        rowActions={(row) =>
          trashed
            ? [
                {
                  label: "View",
                  icon: editActionIcon,
                  onSelect: () => openItem(row.id),
                },
                ...(writable
                  ? [
                      {
                        label: "Restore",
                        icon: <RotateCcw className="size-4" />,
                        disabled: trash.busy,
                        onSelect: () => trash.restore(row),
                      },
                      {
                        label: "Delete permanently",
                        destructive: true,
                        disabled: trash.busy,
                        onSelect: () => trash.purge(row),
                      },
                    ]
                  : []),
              ]
            : [
                {
                  label: writable ? "Edit" : "View",
                  icon: editActionIcon,
                  onSelect: () => openItem(row.id),
                },
              ]
        }
        pagination={listed?.pagination}
      />
      {trash.dialogs}
    </div>
  );
}

/**
 * Deletes a collection the Theme no longer declares, with all its items.
 * Confirmed by typing the collection's name, and offered for nothing else.
 */
function DeleteRemovedCollection({
  collection,
  label,
}: {
  collection: string;
  label: string;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const result = await deleteRemovedContentCollection({
      data: { collection, confirmation: typed },
    });
    setBusy(false);
    if (!result.success) {
      toast.error(result.message, { position: "top-center" });
      return;
    }
    toast.success(result.message, { position: "top-center" });
    setOpen(false);
    await client.invalidateQueries({
      queryKey: contentCollectionQueries.all(),
    });
    void navigate({
      to: "/dashboard/$slug",
      params: { slug: CONTENT_COLLECTIONS_SLUG },
    });
  };
  return (
    <>
      <Button
        variant="cardHeader"
        size="xs"
        data-testid="collection-delete"
        onClick={() => setOpen(true)}
      >
        Delete collection
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete collection "{label}"?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes every item in it and cannot be undone. Type the
              collection name <code>{collection}</code> to confirm.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={typed}
            onChange={(event) => setTyped(event.currentTarget.value)}
            aria-label="Collection name"
            autoComplete="off"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy || typed !== collection}
              onClick={() => void submit()}
            >
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
