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
      return value === true ? "是" : "否";
    case "select":
      return (
        definition.options.find((option) => option.value === value)?.label ??
        String(value)
      );
    case "number":
      return String(value);
    default: {
      const text = typeof value === "string" ? value : "";
      return text.length > 80 ? `${text.slice(0, 80)}…` : text || "—";
    }
  }
}

/** Fields short enough to read in a table: the first three of them. */
const LISTED_FIELD_TYPES = new Set(["text", "number", "boolean", "select"]);

function CollectionChooser({ unknown }: { unknown?: string }) {
  const query = useQuery(contentCollectionQueries.overview());
  const overview = query.data?.success ? query.data.data : null;
  return (
    <div className="flex flex-col gap-4" data-testid="collection-chooser">
      {unknown ? (
        <Alert variant="muted" data-testid="collection-unknown">
          <AlertTitle>找不到集合「{unknown}」</AlertTitle>
          <AlertDescription>
            Theme 沒有宣告這個集合，資料庫裡也沒有它的項目。
          </AlertDescription>
        </Alert>
      ) : null}
      {overview?.file === "invalid" && overview.fileError ? (
        <Alert variant="destructive" data-testid="collection-file-error">
          <AlertTitle>src/morph/collections.ts 無法解析</AlertTitle>
          <AlertDescription>
            {overview.fileError.message}
            {overview.fileError.line
              ? ` (line ${overview.fileError.line})`
              : ""}
          </AlertDescription>
        </Alert>
      ) : null}
      <CardWrapper
        label="內容集合"
        description={
          query.isPending
            ? "載入中…"
            : query.data && !query.data.success
              ? query.data.message
              : overview?.collections.length
                ? "選擇一個集合來管理它的項目。"
                : "這個 Theme 還沒有宣告任何集合。在 Code 的 src/morph/collections.ts 宣告後，就會出現在這裡。"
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
        header: "狀態",
        cell: (row) => <CollectionItemSiteBadge state={row.siteState} />,
      },
      {
        key: "liveVersion",
        header: "線上版本",
        cell: (row) => liveVersionText(row),
      },
      {
        key: "workspaceVersion",
        header: "工作區版本",
        cell: (row) => `v${row.version}`,
      },
      {
        key: "updatedAt",
        // A deleted item is not written again until it leaves the trash.
        header: trashed ? "刪除時間" : "更新時間",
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
          <AlertTitle>有項目已標記，尚未上線</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>
              單一項目的發布與下架只是標記；發布整站後才會在線上生效。
            </span>
            <PublishSiteLink
              storefrontId={listed?.storefrontId ?? null}
              themeId={listed?.themeId ?? null}
            />
          </AlertDescription>
        </Alert>
      ) : null}
      <DataTableCard
        label={trashed ? `${label}的垃圾桶` : label}
        description={
          trashed
            ? "已刪除的項目。可以還原，或永久刪除；它們的網址代稱已釋出，可由其他項目使用。"
            : declaration?.path
              ? `每個項目顯示在 ${declaration.path}`
              : "Theme 宣告的內容集合。"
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
                {trashed ? "返回列表" : "垃圾桶"}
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
                新增項目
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
        emptyTitle={trashed ? "垃圾桶是空的" : "還沒有項目"}
        emptyDescription={
          trashed
            ? "刪除的項目會先放在這裡。"
            : writable
              ? "新增這個集合的第一個項目。"
              : "這個集合目前沒有項目。"
        }
        searchPlaceholder="以 slug 搜尋"
        sortOptions={[
          { value: "name", label: "Slug" },
          { value: "createdAt", label: "建立時間" },
          { value: "updatedAt", label: "更新時間" },
        ]}
        onRowClick={(row) => openItem(row.id)}
        rowActions={(row) =>
          trashed
            ? [
                {
                  label: "檢視",
                  icon: editActionIcon,
                  onSelect: () => openItem(row.id),
                },
                ...(writable
                  ? [
                      {
                        label: "還原",
                        icon: <RotateCcw className="size-4" />,
                        disabled: trash.busy,
                        onSelect: () => trash.restore(row),
                      },
                      {
                        label: "永久刪除",
                        destructive: true,
                        disabled: trash.busy,
                        onSelect: () => trash.purge(row),
                      },
                    ]
                  : []),
              ]
            : [
                {
                  label: writable ? "編輯" : "檢視",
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
        刪除集合
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>刪除集合「{label}」？</AlertDialogTitle>
            <AlertDialogDescription>
              這會刪除它的所有項目，無法復原。輸入集合名稱{" "}
              <code>{collection}</code> 以確認。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={typed}
            onChange={(event) => setTyped(event.currentTarget.value)}
            aria-label="集合名稱"
            autoComplete="off"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy || typed !== collection}
              onClick={() => void submit()}
            >
              刪除
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
