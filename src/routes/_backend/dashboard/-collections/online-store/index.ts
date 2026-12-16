import { createRouteSurfacePendingView } from "@/components/dialog/route-surface-pending";
import type {
  CollectionGroup,
  CollectionLoadContext,
} from "@/lib/config/create-config";
import { lazyView } from "@/lib/config/lazy-view";
import { createCollectionIndexPendingView } from "@/routes/_backend/dashboard/-components/loading/collection-page-skeletons";
import OnlineStoreOverviewPendingView from "@views/global/online-store/online-store-pending";
import StorefrontPageDetailPending from "@views/global/online-store/pages/page-detail-pending";

const PagesIndexPendingView = createCollectionIndexPendingView(4);
const PageCreatePendingView = createRouteSurfacePendingView(3);
const PageEditPendingView = createRouteSurfacePendingView(3);
const StorefrontEditPendingView = createRouteSurfacePendingView(4);
const ContentCollectionsPendingView = createCollectionIndexPendingView(5);
const CollectionItemPendingView = createRouteSurfacePendingView(4);
const StorefrontAccessPendingView = createRouteSurfacePendingView(2);

export const OnlineStore: CollectionGroup = {
  slug: "/",
  title: "Sales channels",
  collections: [
    {
      title: "Online Store",
      slug: "online-store",
      icon: "Store",
      label: "Online Store",
      index: {
        view: lazyView(() => import("@views/global/online-store")),
        pendingView: OnlineStoreOverviewPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { storefrontQueries } =
            await import("@queries/storefront.queries");
          void queryClient.prefetchQuery(storefrontQueries.detail());
        },
      },
      edit: {
        view: lazyView(
          () => import("@views/global/online-store/storefront-edit"),
        ),
        pendingView: StorefrontEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { storefrontQueries } =
            await import("@queries/storefront.queries");
          void queryClient.prefetchQuery(storefrontQueries.detail(params.id));
        },
      },
      pages: {
        access: {
          view: lazyView(
            () => import("@views/global/online-store/storefront-access"),
          ),
          pendingView: StorefrontAccessPendingView,
          breadcrumb: () => "Storefront access",
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { storefrontQueries } =
              await import("@queries/storefront.queries");
            void queryClient.prefetchQuery(
              storefrontQueries.detail(params.id),
            );
          },
        },
      },
      items: [
        {
          title: "Pages",
          slug: "pages",
          label: "Pages",
          index: {
            view: lazyView(() => import("@views/global/online-store/pages")),
            pendingView: PagesIndexPendingView,
            prefetch: async ({
              queryClient,
              search,
            }: CollectionLoadContext) => {
              const {
                normalizeStorefrontPageListParams,
                storefrontPageQueries,
              } = await import("@queries/storefront-page.queries");
              void queryClient.prefetchQuery(
                storefrontPageQueries.list(
                  normalizeStorefrontPageListParams(search),
                ),
              );
            },
          },
          create: {
            view: lazyView(
              () => import("@views/global/online-store/pages/page-create"),
            ),
            pendingView: PageCreatePendingView,
          },
          detail: {
            view: lazyView(
              () => import("@views/global/online-store/pages/page-detail"),
            ),
            pendingView: StorefrontPageDetailPending,
            breadcrumb: async ({
              queryClient,
              params,
            }: CollectionLoadContext) => {
              if (!params.id) return null;
              const { storefrontPageQueries } =
                await import("@queries/storefront-page.queries");
              const result = await queryClient.ensureQueryData(
                storefrontPageQueries.detail(params.id),
              );
              return result.success ? result.data.title : null;
            },
            prefetch: async ({
              queryClient,
              params,
            }: CollectionLoadContext) => {
              if (!params.id) return;
              const { storefrontPageQueries } =
                await import("@queries/storefront-page.queries");
              void queryClient.prefetchQuery(
                storefrontPageQueries.detail(params.id),
              );
            },
          },
          edit: {
            view: lazyView(
              () => import("@views/global/online-store/pages/page-edit"),
            ),
            pendingView: PageEditPendingView,
            prefetch: async ({
              queryClient,
              params,
            }: CollectionLoadContext) => {
              if (!params.id) return;
              const { storefrontPageQueries } =
                await import("@queries/storefront-page.queries");
              void queryClient.prefetchQuery(
                storefrontPageQueries.detail(params.id),
              );
            },
          },
          pages: {
            metadata: {
              view: lazyView(
                () => import("@views/global/online-store/pages/page-metadata"),
              ),
              pendingView: createRouteSurfacePendingView(1),
              breadcrumb: () => "Metadata",
              prefetch: async ({
                queryClient,
                params,
              }: CollectionLoadContext) => {
                if (!params.id) return;
                const { storefrontPageQueries } =
                  await import("@queries/storefront-page.queries");
                void queryClient.prefetchQuery(
                  storefrontPageQueries.detail(params.id),
                );
              },
            },
            revisions: {
              view: lazyView(
                () => import("@views/global/online-store/pages/page-revisions"),
              ),
              pendingView: createCollectionIndexPendingView(3),
              presentation: "replace",
              breadcrumb: () => "Revision history",
              prefetch: async ({
                queryClient,
                params,
                search,
              }: CollectionLoadContext) => {
                if (!params.id) return;
                const { storefrontPageQueries } =
                  await import("@queries/storefront-page.queries");
                void queryClient.prefetchQuery(
                  storefrontPageQueries.revisions(
                    params.id,
                    Number(search.page) || 1,
                  ),
                );
              },
            },
          },
        },
        {
          // One route for every content collection the Theme declares:
          // `?collection=<name>` says which. The collections are data, so
          // the sidebar lists them from a query (`dashboard.tsx`) and this
          // entry itself is not listed.
          title: "Content collections",
          slug: "content-collections",
          label: "Content collections",
          hideInSidebar: true,
          index: {
            view: lazyView(
              () => import("@views/global/online-store/content-collections"),
            ),
            pendingView: ContentCollectionsPendingView,
            prefetch: async ({
              queryClient,
              search,
            }: CollectionLoadContext) => {
              const {
                contentCollectionQueries,
                normalizeCollectionItemListParams,
              } = await import("@queries/content-collection.queries");
              const params = normalizeCollectionItemListParams(search);
              if (params) {
                void queryClient.prefetchQuery(
                  contentCollectionQueries.list(params),
                );
              } else {
                void queryClient.prefetchQuery(
                  contentCollectionQueries.overview(),
                );
              }
            },
          },
          create: {
            view: lazyView(
              () =>
                import(
                  "@views/global/online-store/content-collections/item-create"
                ),
            ),
            pendingView: CollectionItemPendingView,
          },
          edit: {
            view: lazyView(
              () =>
                import(
                  "@views/global/online-store/content-collections/item-edit"
                ),
            ),
            pendingView: CollectionItemPendingView,
            prefetch: async ({
              queryClient,
              params,
            }: CollectionLoadContext) => {
              if (!params.id) return;
              const { contentCollectionQueries } =
                await import("@queries/content-collection.queries");
              void queryClient.prefetchQuery(
                contentCollectionQueries.detail(params.id),
              );
            },
          },
        },
      ],
    },
  ],
};
