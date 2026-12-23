import { Button } from "@/components/ui/button";
import { changedCollectionFields } from "@/lib/storefront/collections/collection-item-changes";
import type {
  CollectionDesignEntryDTO,
  CollectionItemData,
} from "@/lib/storefront/dto/storefront-collection.dto";
import { isEditorWritePaused } from "@/lib/storefront/editor/editor-write-gate";
import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import { cn } from "@/lib/utils";
import { updateCollectionItemFields } from "@/server/storefront/storefront-collections.serverFn";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { storefrontCollectionDesignQueries } from "../-queries/storefront-collection-design.queries";
import { ContentFieldControl } from "./content-fields/content-field-control";
import { useInvalidFields } from "./content-fields/use-invalid-fields";

type Answer = { success: boolean; message: string; error?: string };
type DesignEntry = NonNullable<CollectionDesignEntryDTO["entry"]>;

/** The draft the form shows and diffs against: the item as the form took it. */
type FormBase = Readonly<{
  id: string;
  version: number;
  data: CollectionItemData;
}>;

/**
 * What Design shows on an Astro page for the collection entry and the JSON
 * files behind it (collections v1 design §1 B1 and §6, PR 3).
 *
 * - One collection entry the page provably shows (`/works/a`): its label,
 *   then one shared field control per declared field the page shows. A save
 *   names the page, the source generation it was read at and the draft
 *   version the form took; the collection and the slug are the server's to
 *   derive, and it refuses rather than write the page's Document. Only what
 *   changed is sent, as a draft: the site changes at its next publish.
 * - A value read from a JSON file of the Theme: said to be one, with a way to
 *   Code and no input.
 *
 * Everything here is a hint. Nothing is rendered on a page with neither.
 *
 * The form is one view of one draft version. When the entry is read again
 * under typed values and its draft moved, saving stops until the author
 * loads the newer draft: sending it would write over the other writer.
 */
export function EditorCollectionEntryPanel({
  storefrontId,
  themeId,
  routePath,
  sourceGeneration,
  onOpenInCode,
  onSaved,
  className,
}: {
  storefrontId: string;
  themeId: string;
  /** The address the editor is on (`/works/a`), as the frame spelt it. */
  routePath: string;
  /** The saved source generation the editor's workspace holds. */
  sourceGeneration: number;
  onOpenInCode: (filePath: string) => void;
  /** A draft was saved: the Live Preview is to read it. */
  onSaved: () => void;
  className?: string;
}) {
  const asked = Number.isSafeInteger(sourceGeneration) && sourceGeneration >= 1;
  const query = useQuery({
    ...storefrontCollectionDesignQueries.entry(
      storefrontId,
      themeId,
      routePath,
      sourceGeneration,
    ),
    enabled: asked,
  });
  const answer = query.data as
    (Answer & { data?: CollectionDesignEntryDTO }) | undefined;
  const read = answer?.success && answer.data ? answer.data : null;
  const entry = read?.entry ?? null;
  const item = entry?.item ?? null;

  const definitions = useMemo(
    () =>
      Object.fromEntries(
        (entry?.fields ?? []).map((field) => [field.key, field.definition]),
      ),
    [entry?.fields],
  );
  const [base, setBase] = useState<FormBase | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // A number field holding text that is no number: nothing is saved then.
  const invalidFields = useInvalidFields();

  const changed = base
    ? changedCollectionFields(definitions, base.data, values)
    : {};
  const dirty = Object.keys(changed).length > 0;
  const moved =
    item !== null &&
    (base === null || base.id !== item.id || base.version !== item.version);
  const take = (next: NonNullable<DesignEntry["item"]> | null) => {
    setBase(
      next ? { id: next.id, version: next.version, data: next.data } : null,
    );
    setValues(next ? { ...next.data } : {});
    setRefusal(null);
  };
  // State set while rendering (React renders again): the form follows the
  // entry as it is read, unless that would drop what the author typed.
  if (item === null && base !== null) take(null);
  if (moved && (!dirty || base?.id !== item.id)) take(item);
  const stale = moved && dirty && base?.id === item.id;

  if (!asked && query.data === undefined) return null;
  if (query.isPending) {
    return (
      <p
        role="status"
        data-collection-entry-panel={routePath}
        className={cn("px-3 py-3 text-xs text-muted-foreground", className)}
      >
        Reading where this page's content comes from…
      </p>
    );
  }
  if (!read) {
    return (
      <div
        role="alert"
        data-collection-entry-panel={routePath}
        className={cn("space-y-2 px-3 py-3 text-xs", className)}
      >
        <p className="text-destructive">
          {answer?.message ??
            "Could not read where this page's content comes from."}
        </p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (
    !entry &&
    !read.entryNotice &&
    read.jsonFiles.length === 0 &&
    read.codeOnly.length === 0
  ) {
    return null;
  }

  const writable =
    entry !== null &&
    entry.writable &&
    item !== null &&
    item.status !== "archived";

  const save = async () => {
    if (!entry || !base || !dirty || stale || busy || invalidFields.any) return;
    setBusy(true);
    setRefusal(null);
    try {
      const result = (await sendEditorWrite(
        { storefrontId, themeId },
        "theme",
        () =>
          updateCollectionItemFields({
            data: {
              themeId,
              routePath,
              expectedSourceGeneration: read.sourceGeneration,
              fields: changed,
              expectedDraftVersion: base.version,
            },
          }),
      )) as Answer;
      if (!result.success) {
        setRefusal(result.message);
        // The entry as it is now: a draft that moved is then said so.
        await query.refetch();
        return;
      }
      // What was sent is stored: the form is clean against it, and follows
      // the new draft version when the entry is read again.
      const data = { ...base.data };
      for (const [key, value] of Object.entries(changed)) {
        if (value === null) delete data[key];
        else data[key] = value;
      }
      setBase({ ...base, data });
      toast.success(
        "Draft saved. The site updates the next time it is published.",
      );
      await query.refetch();
      onSaved();
    } catch (error) {
      setRefusal(
        isEditorWritePaused(error)
          ? "Cannot save now: the editor's writes are paused. Sign in again, then save."
          : "Could not save. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-collection-entry-panel={routePath}
      aria-label="Collection data on this page"
      className={cn("space-y-3 px-3 py-3", className)}
    >
      {entry ? (
        <div className="space-y-3">
          <h3
            className="text-xs font-medium"
            data-collection-entry-label={entry.collection}
          >
            {`${entry.label}: ${entry.slug} (collection item; changes every page that shows it)`}
          </h3>
          {entry.readOnlyReason ? (
            <p
              className="text-xs text-muted-foreground"
              data-collection-entry-read-only
            >
              {entry.readOnlyReason}
            </p>
          ) : null}
          {item === null ? (
            <p
              className="text-xs text-muted-foreground"
              data-collection-entry-missing
            >
              {`"${entry.label}" has no item with the slug "${entry.slug}". Add it under Content collections in the dashboard.`}
            </p>
          ) : (
            <>
              {item.status === "archived" ? (
                <p className="text-xs text-muted-foreground">
                  This item is archived and cannot be edited here.
                </p>
              ) : null}
              {entry.fields.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  This page has no collection field to edit in Design. Edit it
                  under Content collections in the dashboard, or in Code.
                </p>
              ) : null}
              {entry.fields.map(({ key, definition }) =>
                definition.type === "array" ? (
                  <p
                    key={key}
                    className="text-xs text-muted-foreground"
                    data-collection-entry-field-unavailable={key}
                  >
                    {`${definition.label ?? key}: edit repeating fields under Content collections in the dashboard.`}
                  </p>
                ) : (
                  <div key={key} data-collection-entry-field={key}>
                    <ContentFieldControl
                      name={key}
                      definition={definition}
                      value={values[key]}
                      disabled={!writable || busy || stale}
                      onChange={(next) =>
                        setValues((current) => ({ ...current, [key]: next }))
                      }
                      onValidityChange={(valid) =>
                        invalidFields.report(key, valid)
                      }
                    />
                  </div>
                ),
              )}
              {stale ? (
                <div
                  role="alert"
                  className="space-y-2 text-xs"
                  data-collection-entry-stale
                >
                  <p className="text-destructive">
                    This item changed while you were editing. Load the latest
                    content and edit again; what you typed is not kept.
                  </p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => take(item)}
                  >
                    Load the latest content
                  </Button>
                </div>
              ) : refusal ? (
                <p
                  role="alert"
                  className="text-xs text-destructive"
                  data-collection-entry-refusal
                >
                  {refusal}
                </p>
              ) : null}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  data-collection-entry-save
                  disabled={
                    !writable || !dirty || busy || stale || invalidFields.any
                  }
                  onClick={() => void save()}
                >
                  Save draft
                </Button>
                <span className="text-[11px] text-muted-foreground">
                  This saves a draft. Publish it under Content collections in
                  the dashboard.
                </span>
              </div>
            </>
          )}
        </div>
      ) : null}
      {read.entryNotice ? (
        <p
          className="text-xs text-muted-foreground"
          data-collection-entry-notice
        >
          {read.entryNotice}
        </p>
      ) : null}
      {read.jsonFiles.map((file) => (
        <div
          key={file}
          className="flex items-center justify-between gap-2 text-xs"
          data-collection-json-hint={file}
        >
          <p className="min-w-0 break-words text-muted-foreground">
            This content comes from the JSON file <code>{file}</code>
          </p>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onOpenInCode(file)}
          >
            Open in Code
          </Button>
        </div>
      ))}
      {read.codeOnly.map((reason) => (
        <p
          key={reason}
          className="text-xs text-muted-foreground"
          data-collection-code-only
        >
          {`Only editable in Code: ${reason}`}
        </p>
      ))}
    </section>
  );
}
