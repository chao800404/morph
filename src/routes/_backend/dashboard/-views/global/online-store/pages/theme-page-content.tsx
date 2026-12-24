import { createSurface } from "@/components/dialog/create-surface";
import { RouteFullscreenSurface } from "@/components/dialog/route-fullscreen-surface";
import { useCloseOnEscape } from "@/components/dialog/route-modal-close";
import { RouteSurfaceMessage } from "@/components/dialog/route-surface-message";
import { RouteSurfacePending } from "@/components/dialog/route-surface-pending";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import type { StorefrontPageContentDTO } from "@/lib/storefront/dto/storefront-page.dto";
import {
  SELECTION_SOURCE_CONFLICT,
  TEMPLATE_DRAFT_CONFLICT,
} from "@/lib/storefront/theme-write-errors";
import { ContentFieldControl } from "@/routes/_editor/-components/content-fields/content-field-control";
import { useInvalidFields } from "@/routes/_editor/-components/content-fields/use-invalid-fields";
import { storefrontPageQueries } from "@queries/storefront-page.queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { PublishSiteLink } from "../content-collections/collection-shared";
import {
  changedPageContent,
  savePageContent,
  type PageContentValues,
} from "./theme-page-content-save";

interface ThemePageContentProps {
  /** The page's address, as the Pages list names it. */
  path: string;
  title: string;
  onClose: () => void;
  onOpenInEditor: (
    page: Pick<StorefrontPageContentDTO, "storefrontId" | "themeId">,
  ) => void;
}

/**
 * A page of the Theme, edited as a form: one group per section its source
 * renders, one control per content field that section's component declares.
 *
 * The form is drawn from the declarations alone, so any Theme gets one for
 * whatever its own components declare. Values are the page's draft; saving
 * writes that draft through the visual editor's own write, and visitors see
 * it with the next publish of the site.
 */
export function ThemePageContent(props: ThemePageContentProps) {
  const query = useQuery(storefrontPageQueries.themeContent(props.path));
  if (query.isPending) return <RouteSurfacePending />;
  const content = query.data?.success ? query.data.data : null;
  if (!content)
    return (
      <RouteSurfaceMessage>
        {query.data?.message ?? "Page not found"}
      </RouteSurfaceMessage>
    );
  return <PageContentForm {...props} loaded={content} />;
}

function PageContentForm({
  title,
  loaded,
  onClose,
  onOpenInEditor,
}: ThemePageContentProps & { loaded: StorefrontPageContentDTO }) {
  useCloseOnEscape(onClose);
  const client = useQueryClient();
  // The page this form compares against. A later load replaces it only when
  // nothing was typed, or when a refused save asked for the latest.
  const [base, setBase] = useState(loaded);
  const [typed, setTyped] = useState<PageContentValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidFields = useInvalidFields();

  const changes = changedPageContent(base, typed);
  const dirty = changes.length > 0;
  if (loaded !== base && !dirty && !busy) setBase(loaded);

  const save = async () => {
    if (!dirty || invalidFields.any) return;
    setBusy(true);
    setError(null);
    const result = await savePageContent(base, changes);
    await client.invalidateQueries({
      queryKey: storefrontPageQueries.themeContent(base.path).queryKey,
    });
    if (result.success) {
      toast.success("Page content saved", { position: "top-center" });
      onClose();
      return;
    }
    // Changed elsewhere, or saved in part: what was typed stays, over the
    // page as it is now. Never sent again on its own.
    const latest = client.getQueryData(
      storefrontPageQueries.themeContent(base.path).queryKey,
    );
    if (latest?.success) setBase(latest.data);
    setBusy(false);
    setError(
      result.error === TEMPLATE_DRAFT_CONFLICT ||
        result.error === SELECTION_SOURCE_CONFLICT
        ? "This page was changed elsewhere. What you typed is kept on top of the latest version; check it, then save again."
        : result.message,
    );
  };

  const openInEditor = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => onOpenInEditor(base)}
    >
      Open in editor
    </Button>
  );

  return (
    <RouteFullscreenSurface
      onClose={onClose}
      label={`Edit ${title}`}
      bodyClassName="overflow-y-auto"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {openInEditor}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="form"
              size="sm"
              disabled={busy || !dirty || invalidFields.any}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        </div>
      }
    >
      <div className={createSurface.content} data-testid="theme-page-content">
        <h2 className="text-md font-medium">{title}</h2>
        <p className="text-base text-muted-foreground">{base.path}</p>
        <div className="mt-6 flex flex-col gap-4">
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>Not saved</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {base.sections.length === 0 ? (
            <Alert variant="muted">
              <AlertTitle>No content fields</AlertTitle>
              <AlertDescription>
                {base.notice ??
                  "No component on this page declares content fields yet. Declare them in the component's code and this form fills in by itself."}
              </AlertDescription>
            </Alert>
          ) : (
            <Alert variant="muted">
              <AlertDescription className="flex flex-wrap items-center gap-3">
                <span>
                  Saving changes the draft. Visitors see it once the site is
                  published.
                </span>
                <PublishSiteLink
                  storefrontId={base.storefrontId}
                  themeId={base.themeId}
                />
              </AlertDescription>
            </Alert>
          )}
        </div>
        {base.sections.map((section) => (
          <section
            key={section.id}
            className="mt-8 flex flex-col gap-4"
            aria-label={section.label}
            data-page-section={section.id}
          >
            <h3 className="flex items-center gap-2 text-sm font-medium">
              {section.label}
              {section.hidden ? (
                <StatusBadge variant="plain" color="grey">
                  Hidden
                </StatusBadge>
              ) : null}
            </h3>
            {section.fields.map((field) => {
              const own = typed[section.id];
              const value =
                own && field.key in own ? own[field.key] : field.value;
              return (
                <div key={field.key} data-page-field={field.key}>
                  <ContentFieldControl
                    name={field.key}
                    definition={field.definition}
                    value={value}
                    disabled={!field.editable || busy}
                    onChange={(next) =>
                      setTyped((current) => ({
                        ...current,
                        [section.id]: {
                          ...current[section.id],
                          [field.key]: next,
                        },
                      }))
                    }
                    onValidityChange={(valid) =>
                      invalidFields.report(`${section.id}.${field.key}`, valid)
                    }
                  />
                  {field.editable ? null : (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      Set in the page's code.
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </RouteFullscreenSurface>
  );
}
