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
                Restoring {label} "{renaming?.item.slug}" needs a new slug
              </AlertDialogTitle>
              <AlertDialogDescription>
                Another item took this item's slug while it was in the trash.
                Enter a new slug to restore it; it is never renamed for you.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-1">
              <label
                htmlFor="collection-restore-slug"
                className="block text-[11px] font-medium text-muted-foreground"
              >
                New slug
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
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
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
                Restore with the new slug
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
                Delete {label} "{purging?.slug}" permanently?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This cannot be undone, and the dashboard keeps no copy.{" "}
                {stillLive
                  ? "It is still live until the site is published. "
                  : ""}
                Earlier published versions of the site keep the content they
                had, so rolling back is not affected.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={busy}
                data-testid="collection-purge-confirm"
                onClick={() => {
                  if (purging) void purge(purging);
                }}
              >
                Delete permanently
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ),
  };
}
