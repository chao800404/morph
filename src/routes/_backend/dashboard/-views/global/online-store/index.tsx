import { Button } from "@/components/ui/button";
import {
  ThemePreviewDraftDesktop,
  ThemePreviewDraftMobile,
} from "@/components/storefront/theme-preview-draft";
import {
  ThemePreviewPlaceholderDesktop,
  ThemePreviewPlaceholderMobile,
} from "@/components/storefront/theme-preview-placeholder";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CardWrapper } from "@/routes/_backend/dashboard/-components/card-wrapper";
import {
  EditCard,
  type EditCardField,
} from "@/routes/_backend/dashboard/-components/edit-card/edit-card";
import { PageSplitLayout } from "@/routes/_backend/dashboard/-components/layout/page-split-layout";
import { ThemeCaptureImage } from "@/routes/_backend/dashboard/-components/theme-capture-image";
import { ResourceLinkCard } from "@/routes/_backend/dashboard/-components/resource-link-card";
import { findCollection } from "@/lib/config/navigation";
import { viewPreloader } from "@/lib/config/lazy-view";
import { salesChannelTypeLabel } from "@/lib/sales-channel/types";
import { packageRefusalNotice } from "@/lib/storefront/package-refusal-notice";
import { getConfig } from "@/server/get-config";
import { recaptureStorefront } from "@/server/storefront/storefronts.serverFn";
import { storefrontQueries } from "@queries/storefront.queries";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  Camera,
  CircleCheck,
  CircleDashed,
  ExternalLink,
  LoaderCircle,
  LockKeyhole,
  MoreHorizontal,
  Store,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import OnlineStorePendingView from "./online-store-pending";
import { CapturePlaceholder, PreviewFrames } from "./preview-frames";
import { SiteExternalAssets } from "./site-external-assets";

const RECAPTURE_POLL_MS = 5_000;
/** The queue's delay, an ordinary session and a WebGL one, at their longest. */
const RECAPTURE_LIMIT_MS = 150_000;

const StorefrontPreview = ({
  storefrontId,
  themeId,
  releaseId,
  capturedAt,
  preparing,
  building,
}: {
  /** Both frames draw a page, as long as there is no captured picture. */
  building: boolean;
  /** The editor has nothing to show yet, so the picture does not open it. */
  preparing: boolean;
  storefrontId?: string;
  themeId?: string;
  releaseId?: string;
  capturedAt?: string;
}) => {
  const Desktop = building
    ? ThemePreviewDraftDesktop
    : ThemePreviewPlaceholderDesktop;
  const Mobile = building
    ? ThemePreviewDraftMobile
    : ThemePreviewPlaceholderMobile;
  const preview = (
    <PreviewFrames
      header={!capturedAt}
      desktop={
        <ThemeCaptureImage
          releaseId={releaseId}
          capturedAt={capturedAt}
          viewport="desktop"
          placeholder={
            <CapturePlaceholder>
              <Desktop className="size-full" />
            </CapturePlaceholder>
          }
        />
      }
      mobile={
        <ThemeCaptureImage
          releaseId={releaseId}
          capturedAt={capturedAt}
          viewport="mobile"
          placeholder={
            <CapturePlaceholder>
              <Mobile className="size-full" />
            </CapturePlaceholder>
          }
        />
      }
    />
  );

  if (!storefrontId || !themeId || preparing) return preview;

  return (
    <Link
      to="/store/$storefrontId/themes/$themeId/editor"
      params={{ storefrontId, themeId }}
      search={{ template: "index", viewport: "desktop" }}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Open visual theme editor"
      className="group block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {preview}
    </Link>
  );
};

export default function OnlineStoreOverview() {
  const navigate = useNavigate();
  const router = useRouter();
  // The picture a new one was asked to replace (null: there was none).
  const [replacing, setReplacing] = useState<string | null>();
  const query = useQuery({
    ...storefrontQueries.detail(),
    refetchInterval: replacing === undefined ? false : RECAPTURE_POLL_MS,
  });
  const storefront = query.data?.success ? query.data.data : null;
  const themeId = storefront?.activeThemeId;
  const packagesQuery = useQuery({
    ...storefrontQueries.packages(storefront?.id ?? "", themeId ?? ""),
    enabled: Boolean(storefront && themeId),
  });
  const packages = packagesQuery.data;
  const refusal =
    packages?.success && packages.data.refusal
      ? packageRefusalNotice(packages.data.refusal)
      : null;
  const [savingAssets, setSavingAssets] = useState(false);
  const preparing =
    savingAssets ||
    (packages?.success === true && packages.data.state === "installing");
  // Closed as well until the first answer, so it never opens for a moment.
  const editorClosed =
    preparing || (packagesQuery.isLoading && packagesQuery.failureCount === 0);
  const capturedAt = storefront?.activeReleaseCapturedAt ?? null;
  if (replacing !== undefined && replacing !== capturedAt) {
    setReplacing(undefined);
  }
  // It is taken in the background, so a capture that never arrives is said.
  useEffect(() => {
    if (replacing === undefined) return;
    const timer = setTimeout(() => {
      setReplacing(undefined);
      toast.error("The screenshot did not arrive. Try again later.");
    }, RECAPTURE_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [replacing]);
  const recapture = useMutation({
    mutationFn: async () => {
      const result = await recaptureStorefront({
        data: { id: storefront?.id ?? "" },
      });
      if (!result.success) throw new Error(result.message);
      return result;
    },
    onSuccess: (result) => {
      toast.success(result.message);
      setReplacing(capturedAt);
    },
    onError: (error) => toast.error(error.message),
  });
  const editView = useMemo(
    () =>
      findCollection(getConfig().client.collections.global, "online-store")
        ?.edit?.view,
    [],
  );
  const salesChannelDetailView = useMemo(
    () =>
      findCollection(getConfig().client.collections.settings, "sales-channels")
        ?.detail?.view,
    [],
  );
  const accessView = useMemo(
    () =>
      findCollection(getConfig().client.collections.global, "online-store")
        ?.pages?.access?.view,
    [],
  );
  const openEdit = useCallback(() => {
    if (!storefront) return;
    void navigate({
      to: "/dashboard/$slug/$id/edit",
      params: { slug: "online-store", id: storefront.id },
    });
  }, [navigate, storefront]);
  const preloadEdit = useCallback(() => {
    if (!storefront) return;
    void viewPreloader(editView)?.();
    void router.preloadRoute({
      to: "/dashboard/$slug/$id/edit",
      params: { slug: "online-store", id: storefront.id },
    });
  }, [editView, router, storefront]);
  const preloadSalesChannel = useCallback(() => {
    void viewPreloader(salesChannelDetailView)?.();
  }, [salesChannelDetailView]);
  const openAccess = useCallback(() => {
    if (!storefront) return;
    void navigate({
      to: "/dashboard/$slug/$id/$page",
      params: { slug: "online-store", id: storefront.id, page: "access" },
    });
  }, [navigate, storefront]);
  const preloadAccess = useCallback(() => {
    if (!storefront) return;
    void viewPreloader(accessView)?.();
    void router.preloadRoute({
      to: "/dashboard/$slug/$id/$page",
      params: { slug: "online-store", id: storefront.id, page: "access" },
    });
  }, [accessView, router, storefront]);

  if (query.isPending) return <OnlineStorePendingView />;

  const websiteFields: EditCardField[] = [
    {
      key: "name",
      label: "Website name",
      displayValue: storefront?.name,
    },
    {
      key: "seoTitle",
      label: "Default SEO title",
      displayValue: storefront?.preferences.seoTitle,
    },
    {
      key: "seoDescription",
      label: "SEO description",
      displayValue: storefront?.preferences.seoDescription,
    },
    {
      key: "domain",
      label: "Primary domain",
      displayValue: storefront?.domain ?? "Not connected",
      disabled: true,
    },
    {
      key: "status",
      label: "Status",
      displayValue: storefront?.status,
      disabled: true,
    },
  ];

  return (
    <PageSplitLayout
      sidebar={
        <div className="flex flex-col gap-4">
          <EditCard
            id="storefront-website-information"
            title="Website information"
            description="Identity and default storefront metadata"
            fields={websiteFields}
            onEdit={storefront ? openEdit : undefined}
            onEditPreload={storefront ? preloadEdit : undefined}
          />
          {storefront?.connectedSalesChannel ? (
            <ResourceLinkCard
              id="storefront-sales-channel"
              title="Sales channel"
              headerAction={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Sales channel actions"
                  disabled
                >
                  <MoreHorizontal />
                </Button>
              }
              item={{
                href: `/dashboard/settings/sales-channels/${storefront.connectedSalesChannel.id}`,
                icon: Store,
                title: storefront.connectedSalesChannel.name,
                description: salesChannelTypeLabel(
                  storefront.connectedSalesChannel.type,
                ),
                onPreload: preloadSalesChannel,
              }}
            />
          ) : null}
        </div>
      }
    >
      <CardWrapper
        customHeader={
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-base font-medium text-foreground">
                Current theme
              </p>
              <p className="text-sm text-muted-foreground">
                The published presentation for your primary sales channel.
              </p>
            </div>
            <DropdownMenu onOpenChange={(open) => open && preloadAccess()}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Theme actions"
                  disabled={!storefront}
                >
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={openAccess}>
                  <LockKeyhole className="size-4" />
                  Manage storefront access
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={
                    recapture.isPending ||
                    replacing !== undefined ||
                    !storefront?.activeReleaseId
                  }
                  onSelect={() => recapture.mutate()}
                >
                  <Camera className="size-4" />
                  Retake screenshot
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
        classNames={{ cardWrapper: "overflow-hidden" }}
      >
        <div className="overflow-hidden border-t bg-muted/35">
          <StorefrontPreview
            preparing={editorClosed}
            building={preparing}
            storefrontId={storefront?.id}
            themeId={storefront?.activeThemeId ?? undefined}
            releaseId={storefront?.activeReleaseId ?? undefined}
            capturedAt={capturedAt ?? undefined}
          />

          <div className="flex flex-col gap-3 border-t border-amber-500/30 bg-amber-500/15 px-5 py-3 text-amber-950 dark:border-amber-400/25 dark:bg-amber-400/25 dark:text-amber-100 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2 text-sm">
              <LockKeyhole className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
              <span>
                {storefront?.preferences.accessMode === "public"
                  ? "Storefront is publicly accessible."
                  : "Storefront access is limited to authorized dashboard users."}
              </span>
            </div>
            <Button
              variant="outline"
              size="xs"
              disabled={!storefront}
              onClick={openAccess}
              onPointerEnter={preloadAccess}
              onFocus={preloadAccess}
              onTouchStart={preloadAccess}
            >
              Manage access
            </Button>
          </div>

          {/* Told here, before a preview that can only fail. The code stays
              reachable: that is where it is put right. */}
          {refusal ? (
            <div
              role="alert"
              className="flex items-start gap-2 border-t border-border/70 px-5 py-4 text-sm"
            >
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-foreground">{refusal.title}</p>
                <p className="break-words text-xs text-muted-foreground">
                  {refusal.detail}
                </p>
              </div>
            </div>
          ) : null}

          {/* Asked once, before the first preview needs them. A published
              site's builds have them already. */}
          {storefront && themeId && !storefront.activeReleaseId ? (
            <SiteExternalAssets
              storefrontId={storefront.id}
              themeId={themeId}
              onBusyChange={setSavingAssets}
            />
          ) : null}

          <div className="flex flex-col gap-5 bg-component px-5 py-5 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-2">
              <div>
                <h2 className="text-base font-semibold text-foreground">
                  Default
                </h2>
                <p className="text-sm text-muted-foreground">
                  Your active storefront theme
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {preparing ? (
                  <>
                    <LoaderCircle className="size-3.5 animate-spin" />
                    <span role="status">
                      Preparing your site… This can take a few minutes.
                    </span>
                  </>
                ) : storefront?.activeReleaseId ? (
                  <>
                    <CircleCheck className="size-3.5 text-primary" />
                    <span>Published</span>
                  </>
                ) : (
                  <>
                    <CircleDashed className="size-3.5" />
                    <span>Not published</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <Link
                  to="/dashboard/$slug"
                  params={{ slug: "pages" }}
                  className="font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Manage pages
                </Link>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {storefront?.activeThemeId && !editorClosed ? (
                <Button variant="cardHeader" size="xs" asChild>
                  <Link
                    to="/store/$storefrontId/themes/$themeId/editor"
                    params={{
                      storefrontId: storefront.id,
                      themeId: storefront.activeThemeId,
                    }}
                    search={{ template: "index", viewport: "desktop" }}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Customize theme
                    <ExternalLink className="size-3.5" />
                  </Link>
                </Button>
              ) : (
                <Button variant="cardHeader" size="xs" disabled>
                  Customize theme
                </Button>
              )}
            </div>
          </div>
        </div>
      </CardWrapper>
    </PageSplitLayout>
  );
}
