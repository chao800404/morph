import { DashboardHeader } from "@/components/header/dashboard-header";
import { sanitizeReturnPath } from "@/lib/auth/return-path";
import { AppSidebar } from "@/components/nav/app-sidebar";
import { RegisterPathnameHistory } from "@/components/pathname-history/pathname-history";
import { IdleTimerProvider } from "@/components/provider/idle-timer-provider";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";
import { findBreadcrumbsFromCollections } from "@/lib/config/navigation";
import { withoutCommerce } from "@/lib/store-setup/store-setup";
import { cn } from "@/lib/utils";
import { getSession } from "@/server/auth/getSession";
import { NotFound } from "@/components/not-found/not-found";
import { getConfig } from "@/server/get-config";
import {
  createFileRoute,
  Outlet,
  redirect,
  useMatches,
  useRouterState,
} from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useMemo } from "react";
import {
  CONTENT_COLLECTIONS_SLUG,
  contentCollectionQueries,
  contentCollectionSidebarTitle,
} from "./dashboard/-queries/content-collection.queries";
import { storeSetupQueries } from "./dashboard/-queries/store-setup.queries";
// Not lazy: the server draws it, and a chunk that is still on its way when the
// page hydrates makes React take it away again until it arrives.
import SetupGuide from "./dashboard/-views/setup/setup-guide";
import { SetupChecklist } from "./dashboard/-views/setup/setup-checklist";
import { DashboardAdapters } from "./dashboard/-components/dashboard-component-adapters";

const EditDialog = lazy(() =>
  import("./dashboard/-views/features/global-edit/edit-dialog").then((m) => ({
    default: m.EditDialog,
  })),
);
const InfoAlert = lazy(() =>
  import("./dashboard/-views/features/global-info/info-alert").then((m) => ({
    default: m.InfoAlert,
  })),
);
const AssetMoveDialog = lazy(() =>
  import("./dashboard/-views/features/asset/move/asset-move-dialog").then(
    (m) => ({ default: m.AssetMoveDialog }),
  ),
);
const AssetPostProcessDialog = lazy(() =>
  import("./dashboard/-views/features/asset/post-process/asset-post-process-dialog").then(
    (m) => ({ default: m.AssetPostProcessDialog }),
  ),
);
export const Route = createFileRoute("/_backend/dashboard")({
  beforeLoad: async ({ location }) => {
    const session = await getSession();

    if (!session?.user) {
      // An expired session is the common way out of the app: the guard fires on
      // the next navigation or reload. Carrying the interrupted path means
      // signing back in returns here instead of dumping the user on /dashboard.
      throw redirect({
        to: "/sign-in",
        search: { callbackURL: sanitizeReturnPath(location.href) ?? undefined },
      });
    }
    return { session };
  },
  // With the page, so a store that does not sell never flashes a shop's menu.
  // A failure is not the page's: the menu then shows everything.
  loader: async ({ context }) => {
    await context.queryClient
      .ensureQueryData(storeSetupQueries.current())
      .catch(() => undefined);
  },
  component: RouteComponent,
  notFoundComponent: () => <NotFound />,
});

function RouteComponent() {
  const { publicURL, autoLogoutOff, session } = Route.useRouteContext();
  // The shell follows the requested location immediately. Route-level pending
  // components below replace the outlet with the destination's skeleton while
  // its loader resolves, so the sidebar never describes the previous page.
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const config = getConfig().client;
  const isSettings = pathname.startsWith("/dashboard/settings");
  const setupResult = useQuery(storeSetupQueries.current()).data;
  const setup = setupResult?.success ? setupResult.data : null;
  const showsSetupList =
    setup?.stage === "checklist" && session.user.role === "admin";
  const rawSideData = useMemo(() => {
    const groups = isSettings
      ? config.collections.settings
      : config.collections.global;
    return setup?.commerceEnabled === false ? withoutCommerce(groups) : groups;
  }, [config, isSettings, setup?.commerceEnabled]);

  // The Theme's content collections, one sidebar entry each. A query of its
  // own: while it loads or when it fails, only these entries are missing.
  const collectionsQuery = useQuery({
    ...contentCollectionQueries.overview(),
    enabled: !isSettings,
  });
  const contentCollections = collectionsQuery.data?.success
    ? collectionsQuery.data.data.collections
    : undefined;
  const activeCollection = useRouterState({
    select: (state) =>
      (state.location.search as { collection?: unknown }).collection,
  });
  const activeSearch = useMemo(
    () => ({ collection: activeCollection }),
    [activeCollection],
  );

  const sideData = useMemo(
    () =>
      rawSideData.map((group) => ({
        title: group.title,
        items: group.collections.map((item) => {
          const prefix = `/dashboard${group.slug === "/" ? "" : `/${group.slug}`}`;
          const dynamic = item.items?.some(
            (sub) => sub.slug === CONTENT_COLLECTIONS_SLUG,
          )
            ? (contentCollections ?? []).map((collection) => ({
                title: contentCollectionSidebarTitle(collection),
                url: `${prefix}/${CONTENT_COLLECTIONS_SLUG}`,
                search: { collection: collection.key },
              }))
            : [];
          return {
            title: item.title,
            url: `${prefix}/${item.slug}`,
            icon: item.icon,
            // Nesting is a sidebar affordance only; a nested collection has its
            // own flat URL, not one under its visual parent.
            items: item.items
              ? [
                  ...item.items
                    .filter((sub) => !sub.hideInSidebar)
                    .map((sub) => ({
                      title: sub.title,
                      url: `${prefix}/${sub.slug}`,
                    })),
                  ...dynamic,
                ]
              : undefined,
          };
        }),
      })),
    [rawSideData, contentCollections],
  );
  const sidebarUser = useMemo(
    () => ({
      name: session.user.name,
      email: session.user.email,
      avatar: session.user.image,
    }),
    [session.user.email, session.user.image, session.user.name],
  );

  const slugs = pathname.split("/").filter(Boolean).slice(1);
  const allCollections = [
    ...config.collections.global,
    ...config.collections.settings,
  ];

  const breadcrumbs = findBreadcrumbsFromCollections(allCollections, slugs);
  // Like Medusa's route handles, every matched record route contributes its
  // own loader-resolved label. The parent product and child variant therefore
  // compose naturally without a page publishing global state in an effect.
  const trailingCrumbs = useMatches({
    select: (matches) =>
      matches.flatMap((match) => {
        const data = match.loaderData as
          | { breadcrumb?: unknown; breadcrumbHref?: unknown }
          | undefined;
        if (typeof data?.breadcrumb !== "string" || !data.breadcrumb) return [];
        return [
          {
            name: data.breadcrumb,
            href:
              typeof data.breadcrumbHref === "string"
                ? data.breadcrumbHref
                : match.pathname,
          },
        ];
      }),
  });
  const items = [...breadcrumbs, ...trailingCrumbs];

  return (
    <DashboardAdapters>
      <IdleTimerProvider
        publicURL={publicURL}
        enabled={!autoLogoutOff && (config.auth?.autoLogout?.enabled ?? true)}
        timeout={config.auth?.autoLogout?.timeout ?? 30}
        promptBeforeIdle={config.auth?.autoLogout?.promptBeforeIdle ?? 25}
      >
        <RegisterPathnameHistory pathname={pathname} />
        <SidebarProvider>
          <AppSidebar
            sideData={sideData}
            showSettings={!isSettings}
            storeName={setup?.name ?? `${config.appName} store`}
            publicURL={publicURL}
            user={sidebarUser}
            activePathname={pathname}
            activeSearch={activeSearch}
          />
          <SidebarInset>
            <DashboardHeader items={items} />
            <div
              id="dashboard-content"
              className={cn(
                "h-[calc(100svh-56px)] mt-14 overflow-hidden",
                "max-lg:h-full max-lg:max-h-full max-lg:overflow-y-visible max-lg:pb-6",
              )}
            >
              <Suspense fallback={null}>
                <EditDialog />
                <InfoAlert />
                <AssetMoveDialog />
                <AssetPostProcessDialog />
              </Suspense>
              {(setup?.stage === "guide" || setup?.stage === "site") &&
              session.user.role === "admin" ? (
                <SetupGuide siteOnly={setup.stage === "site"} />
              ) : null}

              {/*
                The shell above is a fixed viewport box with `overflow-hidden`,
                so this is the only scroll container a page gets. Without it a
                page taller than the viewport is simply clipped — the product
                detail page's cards were unreachable below the fold.

                Assets needs no exception: its cards are `h-content`
                (`100lvh - 5.5rem`), which is exactly this box minus its own
                padding, so it fills the area and never scrolls.
              */}
              <div
                id="dashboard-scroll-container"
                className={cn(
                  "h-full min-h-0 overflow-y-auto p-4 max-lg:h-auto",
                  // So the end of a page can be scrolled clear of the list.
                  showsSetupList && "pb-20",
                )}
              >
                <Outlet />
              </div>
              {showsSetupList ? (
                <SetupChecklist source={setup.siteSource} pathname={pathname} />
              ) : null}
              <Toaster />
            </div>
          </SidebarInset>
        </SidebarProvider>
      </IdleTimerProvider>
    </DashboardAdapters>
  );
}
