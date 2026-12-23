import { createSurface } from "@/components/dialog/create-surface";
import { RouteFullscreenSurface } from "@/components/dialog/route-fullscreen-surface";
import { useCloseOnEscape } from "@/components/dialog/route-modal-close";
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
import {
  changedCollectionFields,
  sameCollectionFieldValue,
} from "@/lib/storefront/collections/collection-item-changes";
import {
  COLLECTION_DECLARATION_CHANGED,
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
} from "@/lib/storefront/collections/collection-write-errors";
import type {
  CollectionItemData,
  StorefrontCollectionItemDTO,
} from "@/lib/storefront/dto/storefront-collection.dto";
import type { CollectionAdminEntry } from "@/lib/storefront/service/storefront-collection.service";
import { ContentFieldControl } from "@/routes/_editor/-components/content-fields/content-field-control";
import {
  createCollectionItem,
  deleteCollectionItem,
  saveCollectionItem,
  unpublishCollectionItem,
} from "@/server/storefront/storefront-collections.serverFn";
import {
  CONTENT_COLLECTIONS_SLUG,
  contentCollectionQueries,
} from "@queries/content-collection.queries";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useInvalidFields } from "@/routes/_editor/-components/content-fields/use-invalid-fields";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  awaitsSitePublish,
  CollectionItemSiteBadge,
  CollectionStateNotice,
  collectionItemUrl,
  liveVersionText,
  PublishSiteLink,
} from "./collection-shared";

type Answer = {
  success: boolean;
  message: string;
  error?: string;
  errors?: Record<string, string[]>;
};

const sameValue = sameCollectionFieldValue;

/**
 * The values a save sends: only the fields the author changed
 * (`changedCollectionFields`, the rule Design's entry panel shares).
 */
export function changedCollectionItemData(
  entry: Pick<CollectionAdminEntry, "declaration">,
  loaded: CollectionItemData,
  values: Record<string, unknown>,
): CollectionItemData {
  return changedCollectionFields(
    entry.declaration?.fields ?? {},
    loaded,
    values,
  );
}

type FormState = { slug: string; values: Record<string, unknown> };
type FormBase = Pick<StorefrontCollectionItemDTO, "slug" | "data">;

/**
 * What the author typed, moved onto a newer draft of the item.
 *
 * `base` is the draft the form was loaded from and `latest` the one another
 * writer saved since. Only what the author changed against `base` is kept:
 * those fields, and the slug when it was retyped. Everything else is taken
 * from `latest`, so a save of the result sends the author's changes and
 * leaves the other writer's fields as they are.
 */
export function rebaseCollectionItemForm(
  entry: Pick<CollectionAdminEntry, "declaration">,
  base: FormBase,
  latest: FormBase,
  form: FormState,
): FormState {
  const values: Record<string, unknown> = { ...latest.data };
  for (const key of Object.keys(
    changedCollectionItemData(entry, base.data, form.values),
  )) {
    values[key] = form.values[key];
  }
  return {
    slug: form.slug !== base.slug ? form.slug : latest.slug,
    values,
  };
}

/**
 * The fields (by key, `slug` for the slug) that the author and the other
 * writer both changed since `base`, to different values. Keeping the
 * author's changes overwrites these, so the form names them first.
 */
export function overlappingCollectionItemChanges(
  entry: Pick<CollectionAdminEntry, "declaration">,
  base: FormBase,
  latest: FormBase,
  form: FormState,
): string[] {
  const mine = changedCollectionItemData(entry, base.data, form.values);
  const keys = Object.keys(mine).filter(
    (key) =>
      !sameValue(base.data[key], latest.data[key]) &&
      !sameValue(mine[key], latest.data[key]),
  );
  return form.slug !== base.slug &&
    latest.slug !== base.slug &&
    latest.slug !== form.slug
    ? ["slug", ...keys]
    : keys;
}

/**
 * The form one collection item is created and edited with, drawn from the
 * collection's declaration: its slug, then one control per declared field.
 *
 * Saving writes a draft revision; "發布" also marks that revision as the
 * published one. Neither changes the live site: an item goes live with the
 * next publish of the whole site, and the form says where an item stands.
 *
 * The form is one view of one draft version, its base: the item as it was
 * when the form took it. A save sends only what differs from the base, and
 * names the base's version, so the server refuses it when the draft moved.
 * `item` can be loaded again under an open form (a refetch on focus, or
 * after a conflict). It then replaces the base only when that cannot lose
 * anything:
 *
 * - nothing was typed: the form follows the latest draft;
 * - something was typed: saving stops, and the author chooses between
 *   keeping their changes on top of the latest draft
 *   (`rebaseCollectionItemForm`) and dropping them for it. Either way the
 *   form then shows exactly what a save will leave stored.
 *
 * Sending the newer version with the values loaded before it would write
 * the other writer's fields back to what this form had, with no conflict.
 */
export function CollectionItemForm({
  entry,
  item,
  storefrontId,
  themeId,
}: {
  entry: CollectionAdminEntry;
  /** The item as last loaded; null when creating. */
  item: StorefrontCollectionItemDTO | null;
  storefrontId: string | null;
  themeId: string | null;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  // Back to this collection's list. The shared close goes to the parent
  // path alone, which would drop `?collection=` and land on the chooser.
  // An item in the trash was opened from there, and closes back to it.
  const inTrash = item?.status === "archived";
  const close = useCallback(
    () =>
      void navigate({
        to: "/dashboard/$slug",
        params: { slug: CONTENT_COLLECTIONS_SLUG },
        search: {
          collection: entry.key,
          ...(inTrash ? { trash: true } : {}),
        },
        replace: true,
      }),
    [navigate, entry.key, inTrash],
  );
  useCloseOnEscape(close);
  const declaration = entry.declaration;
  const writable = entry.state.kind === "ready" && item?.status !== "archived";

  // The draft this form shows and diffs against: the item as the form took
  // it, not as it was last loaded (see the component's note).
  const [base, setBase] = useState(item);
  const [slug, setSlug] = useState(item?.slug ?? "");
  const [values, setValues] = useState<Record<string, unknown>>(() => ({
    ...(item?.data ?? {}),
  }));
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  // Fields holding text that is no value (a number field with "abc"). The
  // control reports such a field as cleared, so nothing is saved meanwhile.
  const invalidFields = useInvalidFields();
  const [busy, setBusy] = useState(false);
  // Set once a write succeeded: the form is on its way out, and the reload
  // that follows is the author's own write, not another writer's.
  const [closing, setClosing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [slugChange, setSlugChange] = useState<{
    oldUrl: string;
    newUrl: string;
    publish: boolean;
  } | null>(null);

  const take = (next: StorefrontCollectionItemDTO, form: FormState) => {
    setBase(next);
    setSlug(form.slug);
    setValues(form.values);
    setErrors({});
  };
  const moved = item !== null && base !== null && item.version !== base.version;
  const dirty =
    base !== null &&
    (slug !== base.slug ||
      Object.keys(changedCollectionItemData(entry, base.data, values)).length >
        0);
  if (moved && !dirty) {
    // Nothing typed, nothing to lose: the form follows the latest draft.
    // (State set while rendering; React renders again before painting.)
    take(item, { slug: item.slug, values: { ...item.data } });
  }
  // The draft moved under what was typed. Nothing is sent until the author
  // chose what happens to their changes.
  const stale = moved && dirty && !closing ? { base, latest: item } : null;
  const overlap = stale
    ? overlappingCollectionItemChanges(entry, stale.base, stale.latest, {
        slug,
        values,
      })
    : [];
  const staleNotice = useRef<HTMLDivElement>(null);
  const isStale = stale !== null;
  useEffect(() => {
    if (isStale) staleNotice.current?.scrollIntoView?.({ block: "nearest" });
  }, [isStale]);

  const finish = async (result: Answer) => {
    if (result.success) {
      setClosing(true);
      await client.invalidateQueries({
        queryKey: contentCollectionQueries.all(),
      });
      toast.success(result.message, { position: "top-center" });
      close();
      return;
    }
    if (
      result.error === COLLECTION_ITEM_CONFLICT ||
      result.error === COLLECTION_DECLARATION_CHANGED
    ) {
      // Changed elsewhere: the latest is loaded and the form stays open
      // with what was typed. Nothing is resent on its own; when the item
      // itself moved, the reload raises the choice above.
      await client.invalidateQueries({
        queryKey: contentCollectionQueries.all(),
      });
    }
    setBusy(false);
    setErrors(result.errors ?? {});
    toast.error(result.message, { position: "top-center" });
  };

  const save = async (publish: boolean, confirmSlugChange = false) => {
    if (stale || invalidFields.any) return;
    setBusy(true);
    setErrors({});
    const loaded = base;
    const data = changedCollectionItemData(entry, loaded?.data ?? {}, values);
    const result = (await (loaded
      ? saveCollectionItem({
          data: {
            id: loaded.id,
            slug,
            data,
            publish,
            expectedDraftVersion: loaded.version,
            confirmSlugChange,
          },
        })
      : createCollectionItem({
          data: { collection: entry.key, slug, data, publish },
        }))) as Answer;
    if (
      !result.success &&
      result.error === COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED
    ) {
      // Nothing was written. The author sees both URLs before it is.
      setBusy(false);
      setSlugChange({
        oldUrl: result.errors?.oldUrl?.[0] ?? loaded?.slug ?? "",
        newUrl: result.errors?.newUrl?.[0] ?? slug,
        publish,
      });
      return;
    }
    await finish(result);
  };

  const act = async (action: "unpublish" | "delete") => {
    const loaded = base;
    if (!loaded || stale) return;
    setBusy(true);
    const input = {
      data: { id: loaded.id, expectedDraftVersion: loaded.version },
    };
    await finish(
      (await (action === "delete"
        ? deleteCollectionItem(input)
        : unpublishCollectionItem(input))) as Answer,
    );
  };

  const marked = item?.published && !item.published.removed;
  const live = item?.live && !item.live.removed;
  const title = item ? `Edit ${entry.label}` : `New ${entry.label}`;
  const blocked = busy || stale !== null;
  const unsavable = blocked || invalidFields.any;
  const fieldLabel = (key: string) =>
    key === "slug" ? "Slug" : (declaration?.fields[key]?.label ?? key);
  const url = collectionItemUrl(declaration, slug || "…");

  return (
    <RouteFullscreenSurface
      onClose={close}
      label={title}
      bodyClassName="overflow-y-auto"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {item && writable ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={blocked}
                data-testid="collection-item-delete"
                onClick={() => setConfirmingDelete(true)}
              >
                Delete
              </Button>
            ) : null}
            {item && writable && marked ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={blocked}
                data-testid="collection-item-unpublish"
                onClick={() => void act("unpublish")}
              >
                Unpublish
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={close}
            >
              {writable ? "Cancel" : "Close"}
            </Button>
            {writable ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={unsavable}
                  data-testid="collection-item-save"
                  onClick={() => void save(false)}
                >
                  Save draft
                </Button>
                <Button
                  type="button"
                  variant="form"
                  size="sm"
                  disabled={unsavable}
                  data-testid="collection-item-publish"
                  onClick={() => void save(true)}
                >
                  Publish
                </Button>
              </>
            ) : null}
          </div>
        </div>
      }
    >
      <div className={createSurface.content} data-testid="collection-item-form">
        <h2 className="text-md font-medium">{title}</h2>
        <p className="text-base text-muted-foreground">
          Saving writes a new draft version. Publishing only marks it; it goes
          live when the site is published.
        </p>

        <div className="mt-6 flex flex-col gap-4">
          <CollectionStateNotice state={entry.state} />
          {stale ? (
            <Alert
              ref={staleNotice}
              variant="destructive"
              data-testid="collection-item-stale"
            >
              <AlertTitle>
                Changed elsewhere to v{stale.latest.version}; saving is paused
              </AlertTitle>
              <AlertDescription className="flex flex-col gap-3">
                <span>
                  This form was opened from v{stale.base.version} and has
                  unsaved changes. Saving now would overwrite the other change,
                  so choose what to do with yours first.
                </span>
                {overlap.length > 0 ? (
                  <span data-testid="collection-item-stale-overlap">
                    Changed on both sides: {overlap.map(fieldLabel).join(", ")}.
                    If you keep your changes, these fields use your content.
                  </span>
                ) : null}
                <span className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    data-testid="collection-item-stale-keep"
                    onClick={() =>
                      take(
                        stale.latest,
                        rebaseCollectionItemForm(
                          entry,
                          stale.base,
                          stale.latest,
                          { slug, values },
                        ),
                      )
                    }
                  >
                    Keep my changes on the latest version
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    data-testid="collection-item-stale-reload"
                    onClick={() =>
                      take(stale.latest, {
                        slug: stale.latest.slug,
                        values: { ...stale.latest.data },
                      })
                    }
                  >
                    Discard my changes and load the latest
                  </Button>
                </span>
                <span>
                  Neither saves right away: the form shows what will be stored,
                  and you save when it looks right.
                </span>
              </AlertDescription>
            </Alert>
          ) : null}
          {item?.status === "archived" ? (
            <Alert variant="muted">
              <AlertTitle>This item is in the trash</AlertTitle>
              <AlertDescription>
                It can be viewed but not edited. Restore it or delete it
                permanently from this collection's trash. Other items can use
                its slug.
              </AlertDescription>
            </Alert>
          ) : null}
          {item ? (
            <dl
              className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm"
              data-testid="collection-item-status"
            >
              <dt className="text-muted-foreground">Status</dt>
              <dd>
                <CollectionItemSiteBadge state={item.siteState} />
              </dd>
              <dt className="text-muted-foreground">Live version</dt>
              <dd data-testid="collection-item-live-version">
                {liveVersionText(item)}
              </dd>
              <dt className="text-muted-foreground">Workspace version</dt>
              <dd data-testid="collection-item-workspace-version">
                v{item.version}
                {item.hasUnpublishedChanges && marked
                  ? ` (v${item.published?.version} is marked to publish)`
                  : ""}
              </dd>
            </dl>
          ) : null}
          {item && awaitsSitePublish(item.siteState) ? (
            <Alert variant="muted" data-testid="collection-item-pending">
              <AlertTitle>
                {item.siteState === "pending-publish"
                  ? "Marked to publish, not live yet"
                  : "Marked to unpublish, still live"}
              </AlertTitle>
              <AlertDescription className="flex flex-wrap items-center gap-3">
                <span>This takes effect when the site is published.</span>
                <PublishSiteLink
                  storefrontId={storefrontId}
                  themeId={themeId}
                />
              </AlertDescription>
            </Alert>
          ) : null}
        </div>

        <div className="mt-8 flex flex-col gap-4">
          <div className="space-y-1">
            <label
              htmlFor="collection-item-slug"
              className="block text-[11px] font-medium text-muted-foreground"
            >
              Slug
            </label>
            <Input
              id="collection-item-slug"
              value={slug}
              onChange={(event) => setSlug(event.currentTarget.value)}
              disabled={!writable || busy}
              autoComplete="off"
              aria-invalid={errors.slug ? true : undefined}
            />
            {url ? (
              <p className="text-[11px] text-muted-foreground">URL: {url}</p>
            ) : null}
            <FieldErrors errors={errors.slug} />
          </div>

          {Object.entries(declaration?.fields ?? {}).map(
            ([key, definition]) => (
              <div key={key} data-collection-field={key}>
                <ContentFieldControl
                  name={key}
                  definition={definition}
                  value={values[key]}
                  disabled={!writable || busy}
                  onChange={(next) =>
                    setValues((current) => ({ ...current, [key]: next }))
                  }
                  onValidityChange={(valid) => invalidFields.report(key, valid)}
                />
                <FieldErrors errors={errors[key]} />
              </div>
            ),
          )}
        </div>
      </div>

      <AlertDialog
        open={slugChange !== null}
        onOpenChange={(open) => {
          if (!open) setSlugChange(null);
        }}
      >
        <AlertDialogContent data-testid="collection-slug-change">
          <AlertDialogHeader>
            <AlertDialogTitle>Change the URL?</AlertDialogTitle>
            <AlertDialogDescription>
              This item is published. Changing the slug changes its URL; once
              the site is published, the old URL no longer shows this item.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Old URL</dt>
            <dd data-testid="collection-slug-old">{slugChange?.oldUrl}</dd>
            <dt className="text-muted-foreground">New URL</dt>
            <dd data-testid="collection-slug-new">{slugChange?.newUrl}</dd>
          </dl>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="form"
              data-testid="collection-slug-confirm"
              onClick={() => {
                const publish = slugChange?.publish ?? false;
                setSlugChange(null);
                void save(publish, true);
              }}
            >
              Change URL
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <AlertDialogContent data-testid="collection-item-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete {entry.label} "{base?.slug}"?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The item moves to the trash, where you can restore it or delete it
              permanently.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="list-disc space-y-1 pl-4 text-sm text-muted-foreground">
            <li>
              The slug "{base?.slug}" is freed at once for other items. If it is
              taken when you restore this item, you enter a new one.
            </li>
            {marked || live ? (
              <li>
                This item is {live ? "live" : "marked to publish"}: deleting
                only marks it, and it leaves the live site when the site is
                published. After a restore it has to be published again.
              </li>
            ) : null}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              data-testid="collection-item-delete-confirm"
              onClick={() => {
                setConfirmingDelete(false);
                void act("delete");
              }}
            >
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </RouteFullscreenSurface>
  );
}

function FieldErrors({ errors }: { errors?: string[] }) {
  if (!errors?.length) return null;
  return (
    <p role="alert" className="mt-1 text-xs text-destructive">
      {errors.join(" ")}
    </p>
  );
}
