import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import type { CollectionDeclaration } from "@/lib/storefront/collections/collection-declaration";
import type {
  CollectionItemSiteState,
  StorefrontCollectionItemSummaryDTO,
} from "@/lib/storefront/dto/storefront-collection.dto";
import type { CollectionAdminState } from "@/lib/storefront/service/storefront-collection.service";
import { Link } from "@tanstack/react-router";

/**
 * How an item stands between the workspace and the live site. Publishing one
 * item only marks it: it goes live with the next publish of the whole site.
 */
export const SITE_STATE_LABELS: Record<
  CollectionItemSiteState,
  { label: string; color: "green" | "grey" | "amber" | "blue" }
> = {
  draft: { label: "Draft", color: "grey" },
  "pending-publish": {
    label: "Marked to publish, not live yet",
    color: "amber",
  },
  live: { label: "Live", color: "green" },
  "pending-unpublish": {
    label: "Marked to unpublish, still live",
    color: "amber",
  },
  unpublished: { label: "Unpublished", color: "grey" },
};

export function CollectionItemSiteBadge({
  state,
}: {
  state: CollectionItemSiteState;
}) {
  const { label, color } = SITE_STATE_LABELS[state];
  return (
    <StatusBadge variant="plain" color={color} data-site-state={state}>
      {label}
    </StatusBadge>
  );
}

/** Whether an item waits for a publish of the whole site to take effect. */
export const awaitsSitePublish = (state: CollectionItemSiteState) =>
  state === "pending-publish" || state === "pending-unpublish";

/** The version the live site serves, apart from the workspace's. */
export const liveVersionText = (
  item: Pick<StorefrontCollectionItemSummaryDTO, "live">,
) => (item.live && !item.live.removed ? `v${item.live.version}` : "—");

/**
 * Where the whole site is published from: the Theme editor. One item is
 * never published alone, so this is the way an item marked as published
 * goes live.
 */
export function PublishSiteLink({
  storefrontId,
  themeId,
}: {
  storefrontId: string | null;
  themeId: string | null;
}) {
  if (!storefrontId || !themeId) return null;
  return (
    <Button variant="cardHeader" size="xs" asChild>
      <Link
        to="/store/$storefrontId/themes/$themeId/editor"
        params={{ storefrontId, themeId }}
        search={{ template: "index", viewport: "desktop" }}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="collection-publish-site"
      >
        Publish site
      </Link>
    </Button>
  );
}

/** The site path one item is shown at, when the declaration names it. */
export const collectionItemUrl = (
  declaration: Pick<CollectionDeclaration, "path"> | null,
  slug: string,
) => (declaration?.path ? declaration.path.replace("[slug]", slug) : null);

/** Why a collection cannot be written, said on its own page only. */
export function CollectionStateNotice({
  state,
}: {
  state: CollectionAdminState;
}) {
  if (state.kind === "ready") return null;
  const title = {
    breaking:
      "Read-only: the Theme's declaration does not match the stored items",
    invalid:
      "Read-only: the Theme's declaration of this collection has an error",
    removed: "Read-only: this collection is no longer in the Theme",
    "file-invalid": "Read-only: src/morph/collections.ts cannot be parsed",
  }[state.kind];
  const lines =
    state.kind === "breaking"
      ? state.problems
      : state.kind === "invalid"
        ? state.diagnostics
        : state.kind === "file-invalid"
          ? [
              `${state.error.message}${
                state.error.line
                  ? ` (line ${state.error.line}${
                      state.error.column ? `, column ${state.error.column}` : ""
                    })`
                  : ""
              }`,
            ]
          : [
              "Declare it in the Theme again to edit it, or delete the whole collection by confirming its name.",
            ];
  return (
    <Alert
      variant={state.kind === "removed" ? "muted" : "destructive"}
      data-testid="collection-state-notice"
      data-collection-state={state.kind}
    >
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-4">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
