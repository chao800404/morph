import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
} from "@/lib/storefront/collections/collection-write-errors";
import type { StorefrontCollectionItemSummaryDTO } from "@/lib/storefront/dto/storefront-collection.dto";
import {
  purgeCollectionItem,
  restoreCollectionItem,
} from "@/server/storefront/storefront-collections.serverFn";
import { contentCollectionQueries } from "@queries/content-collection.queries";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

type TrashedItem = Pick<
  StorefrontCollectionItemSummaryDTO,
  "id" | "slug" | "version" | "live"
>;

type Answer = {
  success: boolean;
  message: string;
  error?: string;
  errors?: Record<string, string[]>;
};

/**
 * What the trash of a collection does with one deleted item: restore it, or
 * delete it for good.
 *
 * A restore is sent as it is. Only when the server answers that the item's
 * slug was taken while it was in the trash does the admin get asked for
 * another one; nothing is renamed for them, and the new slug is judged by
 * the server like any slug. A permanent delete is confirmed first.
 *
 * Both name the draft version the row was listed with, so an item that
 * moved elsewhere is refused and listed again.
 */
export function useCollectionTrash(label: string): {
  restore: (item: TrashedItem) => void;
  purge: (item: TrashedItem) => void;
  busy: boolean;
  dialogs: ReactNode;
} {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{
    item: TrashedItem;
    slug: string;
    errors: string[];
  } | null>(null);
  const [purging, setPurging] = useState<TrashedItem | null>(null);

  const reload = () =>
    client.invalidateQueries({ queryKey: contentCollectionQueries.all() });

  const restore = async (item: TrashedItem, slug?: string) => {
    setBusy(true);
    const result = (await restoreCollectionItem({
      data: {
        id: item.id,
        expectedDraftVersion: item.version,
        ...(slug === undefined ? {} : { slug }),
      },
    })) as Answer;
    setBusy(false);
    if (result.success) {
      setRenaming(null);
      toast.success(result.message, { position: "top-center" });
      await reload();
      return;
    }
    if (
      result.error === COLLECTION_ITEM_RESTORE_SLUG_TAKEN ||
      (slug !== undefined && result.errors?.slug)
    ) {
      // Nothing was restored. The admin chooses the slug; none is made up.
      setRenaming({
        item,
        slug: slug ?? item.slug,
        errors: result.errors?.slug ?? [result.message],
      });
      return;
    }
    setRenaming(null);
    toast.error(result.message, { position: "top-center" });
    if (result.error === COLLECTION_ITEM_CONFLICT) await reload();
  };

  const purge = async (item: TrashedItem) => {
    setBusy(true);
    const result = (await purgeCollectionItem({
      data: { id: item.id, expectedDraftVersion: item.version },
    })) as Answer;
    setBusy(false);
    setPurging(null);
    if (result.success) {
      toast.success(result.message, { position: "top-center" });
    } else {
      toast.error(result.message, { position: "top-center" });
    }
    if (result.success || result.error === COLLECTION_ITEM_CONFLICT) {
      await reload();
    }
  };

  const stillLive = purging?.live && !purging.live.removed;

  return {
    restore: (item) => void restore(item),
    purge: (item) => setPurging(item),
    busy,
    dialogs: (
      <>
        <AlertDialog
          open={renaming !== null}
          onOpenChange={(open) => {
            if (!open && !busy) setRenaming(null);
          }}
        >
          <AlertDialogContent data-testid="collection-restore-slug-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle>
                還原{label}「{renaming?.item.slug}」需要新的網址代稱
              </AlertDialogTitle>
              <AlertDialogDescription>
                這個項目在垃圾桶期間，原本的網址代稱已被其他項目使用。請輸入新的網址代稱後再還原；系統不會自動改名。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-1">
              <label
                htmlFor="collection-restore-slug"
                className="block text-[11px] font-medium text-muted-foreground"
              >
                新的網址代稱（Slug）
              </label>
              <Input
                id="collection-restore-slug"
                value={renaming?.slug ?? ""}
                autoComplete="off"
                disabled={busy}
                aria-invalid={renaming?.errors.length ? true : undefined}
                onChange={(event) => {
                  const slug = event.currentTarget.value;
                  setRenaming((current) =>
                    current ? { ...current, slug, errors: [] } : current,
                  );
                }}
              />
              {renaming?.errors.length ? (
                <p
                  role="alert"
                  className="mt-1 text-xs text-destructive"
                  data-testid="collection-restore-slug-error"
                >
                  {renaming.errors.join(" ")}
                </p>
              ) : null}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
              <Button
                variant="form"
                disabled={
                  busy ||
                  !renaming?.slug.trim() ||
                  renaming.slug === renaming.item.slug
                }
                data-testid="collection-restore-slug-confirm"
                onClick={() => {
                  if (renaming) void restore(renaming.item, renaming.slug);
                }}
              >
                以新的網址代稱還原
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog
          open={purging !== null}
          onOpenChange={(open) => {
            if (!open && !busy) setPurging(null);
          }}
        >
          <AlertDialogContent data-testid="collection-purge-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle>
                永久刪除{label}「{purging?.slug}」？
              </AlertDialogTitle>
              <AlertDialogDescription>
                永久刪除後無法還原，後台不會再保留這個項目。
                {stillLive ? "它目前仍在線上，發布整站後才會從線上移除。" : ""}
                已發布過的舊版本網站仍保有當時的內容，回復舊版本時不受影響。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={busy}
                data-testid="collection-purge-confirm"
                onClick={() => {
                  if (purging) void purge(purging);
                }}
              >
                永久刪除
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ),
  };
}
