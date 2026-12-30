import type {
  CollectionGroup,
  CollectionLoadContext,
} from "@/lib/config/create-config";
import { CurrencyAddPendingView } from "@views/settings/store/currency-add-skeleton";
import { UserDetailPendingView } from "@views/settings/users/user-detail-skeleton";
import { lazyView } from "@/lib/config/lazy-view";
import {
  createCollectionIndexPendingView,
  SimpleDetailSkeleton,
  StoreIndexSkeleton,
  TaxRegionDetailSkeleton,
  TableDetailSkeleton,
} from "@/routes/_backend/dashboard/-components/loading/collection-page-skeletons";
import { createRouteSurfacePendingView } from "@/components/dialog/route-surface-pending";

const StoreEditPendingView = createRouteSurfacePendingView(4);
const DomainsIndexPendingView = createCollectionIndexPendingView(4);
const DomainCreatePendingView = createRouteSurfacePendingView(1);
const SiteResourcesIndexPendingView = createCollectionIndexPendingView(5);
const ExternalHostsIndexPendingView = createCollectionIndexPendingView(2);
const GoogleIndexPendingView = createCollectionIndexPendingView(2);
const UsageIndexPendingView = createCollectionIndexPendingView(3);
const UsersIndexPendingView = createCollectionIndexPendingView(5);
const UserInvitePendingView = createRouteSurfacePendingView(2);
const UserEditPendingView = createRouteSurfacePendingView(6);
const UserMetadataPendingView = createRouteSurfacePendingView(3);
const RegionsIndexPendingView = createCollectionIndexPendingView(4);
const RegionCreatePendingView = createRouteSurfacePendingView(8);
const RegionEditPendingView = createRouteSurfacePendingView(8);
const RegionMetadataPendingView = createRouteSurfacePendingView(3);
const TaxRegionsIndexPendingView = createCollectionIndexPendingView(5);
const TaxRegionCreatePendingView = createRouteSurfacePendingView(6);
const TaxRegionEditPendingView = createRouteSurfacePendingView(2);
const TaxProvinceCreatePendingView = createRouteSurfacePendingView(5);
const TaxDefaultRateFormPendingView = createRouteSurfacePendingView(4);
const TaxOverrideFormPendingView = createRouteSurfacePendingView(8);
const TaxRegionMetadataPendingView = createRouteSurfacePendingView(3);
const SalesChannelsIndexPendingView = createCollectionIndexPendingView(4);
const SalesChannelCreatePendingView = createRouteSurfacePendingView(3);
const SalesChannelEditPendingView = createRouteSurfacePendingView(3);
const SalesChannelProductsPendingView = createRouteSurfacePendingView(2);
const SalesChannelMetadataPendingView = createRouteSurfacePendingView(3);
const LocationsIndexPendingView = createCollectionIndexPendingView(3);
const LocationCreatePendingView = createRouteSurfacePendingView(5);
const LocationEditPendingView = createRouteSurfacePendingView(5);
const LocationMetadataPendingView = createRouteSurfacePendingView(3);
const LocationSalesChannelsPendingView = createRouteSurfacePendingView(2);
const LocationFulfillmentProvidersPendingView =
  createRouteSurfacePendingView(2);
const LocationShippingOptionsPendingView = createRouteSurfacePendingView(3);
const LocationShippingOptionCreatePendingView =
  createRouteSurfacePendingView(6);
const ShippingProfilesIndexPendingView = createCollectionIndexPendingView(4);
const ShippingProfileCreatePendingView = createRouteSurfacePendingView(2);
const ShippingProfileEditPendingView = createRouteSurfacePendingView(2);
const SecretApiKeysIndexPendingView = createCollectionIndexPendingView(4);
const SecretsIndexPendingView = createCollectionIndexPendingView(5);
const SecretCreatePendingView = createRouteSurfacePendingView(3);
const ShippingOptionTypesIndexPendingView = createCollectionIndexPendingView(4);
const ShippingOptionTypeCreatePendingView = createRouteSurfacePendingView(3);
const ShippingOptionTypeEditPendingView = createRouteSurfacePendingView(3);
const ReferenceTaxonomyIndexPendingView = createCollectionIndexPendingView(3);
const ReferenceReasonIndexPendingView = createCollectionIndexPendingView(5);
const ReferenceRefundIndexPendingView = createCollectionIndexPendingView(4);
const ReferenceTaxonomyFormPendingView = createRouteSurfacePendingView(1);
const ReferenceReasonFormPendingView = createRouteSurfacePendingView(4);
const ReferenceRefundFormPendingView = createRouteSurfacePendingView(3);
const ReferenceDataMetadataPendingView = createRouteSurfacePendingView(3);

export const referenceDataCollections = [
  { slug: "return-reasons", title: "Return Reasons", icon: "Undo2" },
  { slug: "refund-reasons", title: "Refund Reasons", icon: "BadgeDollarSign" },
  { slug: "product-types", title: "Types", icon: "Boxes" },
  { slug: "product-tags", title: "Tags", icon: "Tags" },
].map(({ slug, title, icon }) => ({
  title,
  slug,
  icon,
  label: title,
  index: {
    view: lazyView(() => import("@views/settings/reference-data")),
    pendingView:
      slug === "refund-reasons"
        ? ReferenceRefundIndexPendingView
        : slug.startsWith("product-")
          ? ReferenceTaxonomyIndexPendingView
          : ReferenceReasonIndexPendingView,
    prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
      const { normalizeReferenceDataListParams, referenceDataQueries } =
        await import("@queries/reference-data.queries");
      void queryClient.prefetchQuery(
        referenceDataQueries.list(
          normalizeReferenceDataListParams(
            slug as
              | "return-reasons"
              | "refund-reasons"
              | "product-types"
              | "product-tags",
            search,
          ),
        ),
      );
    },
  },
  create: {
    view: lazyView(
      () => import("@views/settings/reference-data/reference-data-create"),
    ),
    pendingView:
      slug === "refund-reasons"
        ? ReferenceRefundFormPendingView
        : slug.startsWith("product-")
          ? ReferenceTaxonomyFormPendingView
          : ReferenceReasonFormPendingView,
    prefetch: async ({ queryClient }: CollectionLoadContext) => {
      if (slug !== "return-reasons") return;
      const { normalizeReferenceDataListParams, referenceDataQueries } =
        await import("@queries/reference-data.queries");
      void queryClient.prefetchQuery(
        referenceDataQueries.list(
          normalizeReferenceDataListParams("return-reasons", { limit: 100 }),
        ),
      );
    },
  },
  detail: {
    view: lazyView(
      () => import("@views/settings/reference-data/reference-data-detail"),
    ),
    pendingView: SimpleDetailSkeleton,
    breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
      if (!params.id) return null;
      const { referenceDataQueries } =
        await import("@queries/reference-data.queries");
      const result = await queryClient.ensureQueryData(
        referenceDataQueries.detail(
          slug as
            | "return-reasons"
            | "refund-reasons"
            | "product-types"
            | "product-tags",
          params.id,
        ),
      );
      return result.success ? result.data.name : null;
    },
    prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
      if (!params.id) return;
      const { referenceDataQueries } =
        await import("@queries/reference-data.queries");
      void queryClient.prefetchQuery(
        referenceDataQueries.detail(
          slug as
            | "return-reasons"
            | "refund-reasons"
            | "product-types"
            | "product-tags",
          params.id,
        ),
      );
    },
  },
  edit: {
    view: lazyView(
      () => import("@views/settings/reference-data/reference-data-edit"),
    ),
    pendingView:
      slug === "refund-reasons"
        ? ReferenceRefundFormPendingView
        : slug.startsWith("product-")
          ? ReferenceTaxonomyFormPendingView
          : ReferenceReasonFormPendingView,
    prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
      if (!params.id) return;
      const { normalizeReferenceDataListParams, referenceDataQueries } =
        await import("@queries/reference-data.queries");
      void queryClient.prefetchQuery(
        referenceDataQueries.detail(
          slug as
            | "return-reasons"
            | "refund-reasons"
            | "product-types"
            | "product-tags",
          params.id,
        ),
      );
      if (slug === "return-reasons") {
        void queryClient.prefetchQuery(
          referenceDataQueries.list(
            normalizeReferenceDataListParams("return-reasons", { limit: 100 }),
          ),
        );
      }
    },
  },
  pages: {
    metadata: {
      view: lazyView(
        () => import("@views/settings/reference-data/reference-data-metadata"),
      ),
      pendingView: ReferenceDataMetadataPendingView,
      prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
        if (!params.id) return;
        const { referenceDataQueries } =
          await import("@queries/reference-data.queries");
        void queryClient.prefetchQuery(
          referenceDataQueries.detail(
            slug as
              | "return-reasons"
              | "refund-reasons"
              | "product-types"
              | "product-tags",
            params.id,
          ),
        );
      },
    },
  },
}));

export const General: CollectionGroup = {
  slug: "settings",
  title: "General",
  collections: [
    {
      title: "Admin API keys",
      slug: "secret-api-keys",
      icon: "KeyRound",
      label: "Admin API keys",
      index: {
        view: lazyView(() => import("@views/settings/secret-api-keys")),
        pendingView: SecretApiKeysIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { secretApiKeyQueries } =
            await import("@queries/secret-api-key.queries");
          void queryClient.prefetchQuery(secretApiKeyQueries.list());
        },
      },
    },
    {
      title: "Store",
      slug: "store",
      icon: "Store",
      label: "Store",
      index: {
        view: lazyView(() => import("@views/settings/store")),
        pendingView: StoreIndexSkeleton,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { currencyQueries } = await import("@queries/currency.queries");
          void queryClient.prefetchQuery(currencyQueries.store());
        },
      },
      create: {
        label: "Add currencies",
        view: lazyView(() => import("@views/settings/store/currency-add")),
        pendingView: CurrencyAddPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { currencyQueries } = await import("@queries/currency.queries");
          // The table lists every currency and ticks the enabled ones.
          void queryClient.prefetchQuery(currencyQueries.store());
          void queryClient.prefetchQuery(currencyQueries.available());
        },
      },
      edit: {
        view: lazyView(() => import("@views/settings/store/store-edit")),
        pendingView: StoreEditPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { currencyQueries } = await import("@queries/currency.queries");
          void queryClient.prefetchQuery(currencyQueries.store());
        },
      },
    },
    {
      title: "Domains",
      slug: "domains",
      icon: "Globe2",
      label: "Domains",
      index: {
        view: lazyView(() => import("@views/settings/domains")),
        pendingView: DomainsIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const {
            storefrontDomainQueries,
            normalizeStorefrontDomainListParams,
          } = await import("@queries/storefront-domain.queries");
          void queryClient.prefetchQuery(
            storefrontDomainQueries.list(
              normalizeStorefrontDomainListParams(search),
            ),
          );
        },
      },
      create: {
        label: "Connect domain",
        view: lazyView(() => import("@views/settings/domains/domain-create")),
        pendingView: DomainCreatePendingView,
      },
    },
    {
      title: "Saved secrets",
      slug: "secrets",
      icon: "LockKeyhole",
      label: "Saved secrets",
      index: {
        view: lazyView(() => import("@views/settings/secrets")),
        pendingView: SecretsIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { storefrontSecretQueries } =
            await import("@queries/storefront-secret.queries");
          void queryClient.prefetchQuery(storefrontSecretQueries.list());
        },
      },
      create: {
        label: "New secret",
        view: lazyView(() => import("@views/settings/secrets/secret-create")),
        pendingView: SecretCreatePendingView,
      },
    },
    {
      title: "External hosts",
      slug: "external-hosts",
      icon: "Globe",
      label: "External hosts",
      index: {
        view: lazyView(() => import("@views/settings/external-hosts")),
        pendingView: ExternalHostsIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { externalHostQueries } =
            await import("@queries/external-host.queries");
          void queryClient.prefetchQuery(externalHostQueries.list());
        },
      },
    },
    {
      title: "Site resources",
      slug: "site-resources",
      icon: "Database",
      label: "Site resources",
      index: {
        view: lazyView(() => import("@views/settings/site-resources")),
        pendingView: SiteResourcesIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { storefrontSiteBindingQueries } =
            await import("@queries/storefront-site-binding.queries");
          void queryClient.prefetchQuery(storefrontSiteBindingQueries.list());
        },
      },
    },
    {
      title: "Google",
      slug: "google",
      icon: "ChartLine",
      label: "Google",
      index: {
        view: lazyView(() => import("@views/settings/google")),
        pendingView: GoogleIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { googleInsightsQueries } =
            await import("@queries/google-insights.queries");
          void queryClient.prefetchQuery(googleInsightsQueries.current());
        },
      },
    },
    {
      title: "Usage & costs",
      slug: "usage",
      icon: "ChartColumn",
      label: "Usage & costs",
      index: {
        view: lazyView(() => import("@views/settings/usage")),
        pendingView: UsageIndexPendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { cloudflareUsageQueries } =
            await import("@queries/cloudflare-usage.queries");
          void queryClient.prefetchQuery(
            cloudflareUsageQueries.period("current"),
          );
        },
      },
    },
    {
      title: "Users",
      slug: "users",
      icon: "UsersRound",
      label: "Users",
      index: {
        view: lazyView(() => import("@views/settings/users")),
        pendingView: UsersIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { dashboardUserQueries, normalizeDashboardUserListParams } =
            await import("@queries/dashboard-user.queries");
          void queryClient.prefetchQuery(
            dashboardUserQueries.list(normalizeDashboardUserListParams(search)),
          );
        },
      },
      create: {
        label: "Invite",
        view: lazyView(() => import("@views/settings/users/user-invite")),
        pendingView: UserInvitePendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { inviteQueries, normalizeInviteListParams } =
            await import("@queries/invite.queries");
          void queryClient.prefetchQuery(
            inviteQueries.list(normalizeInviteListParams(search)),
          );
        },
      },
      detail: {
        view: lazyView(() => import("@views/settings/users/user-detail")),
        pendingView: UserDetailPendingView,
        breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return null;
          const { dashboardUserQueries } =
            await import("@queries/dashboard-user.queries");
          const result = await queryClient.ensureQueryData(
            dashboardUserQueries.detail(params.id),
          );
          return result.success ? result.data.email : null;
        },
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { dashboardUserQueries } =
            await import("@queries/dashboard-user.queries");
          void queryClient.prefetchQuery(
            dashboardUserQueries.detail(params.id),
          );
        },
      },
      edit: {
        view: lazyView(() => import("@views/settings/users/user-edit")),
        pendingView: UserEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { dashboardUserQueries } =
            await import("@queries/dashboard-user.queries");
          void queryClient.prefetchQuery(
            dashboardUserQueries.detail(params.id),
          );
        },
      },
      pages: {
        metadata: {
          view: lazyView(() => import("@views/settings/users/user-metadata")),
          pendingView: UserMetadataPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { dashboardUserQueries } =
              await import("@queries/dashboard-user.queries");
            void queryClient.prefetchQuery(
              dashboardUserQueries.detail(params.id),
            );
          },
        },
      },
    },
    {
      title: "Regions",
      slug: "regions",
      icon: "Globe2",
      label: "Regions",
      index: {
        view: lazyView(() => import("@views/settings/regions")),
        pendingView: RegionsIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { regionQueries, normalizeRegionListParams } =
            await import("@queries/region.queries");
          void queryClient.prefetchQuery(
            regionQueries.list(normalizeRegionListParams(search)),
          );
        },
      },
      create: {
        view: lazyView(() => import("@views/settings/regions/region-create")),
        pendingView: RegionCreatePendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { regionQueries } = await import("@queries/region.queries");
          const { currencyQueries } = await import("@queries/currency.queries");
          void queryClient.prefetchQuery(
            regionQueries.assignableCountries(null),
          );
          void queryClient.prefetchQuery(regionQueries.paymentProviders());
          void queryClient.prefetchQuery(currencyQueries.store());
        },
      },
      detail: {
        view: lazyView(() => import("@views/settings/regions/region-detail")),
        pendingView: SimpleDetailSkeleton,
        breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return null;
          const { regionQueries } = await import("@queries/region.queries");
          const result = await queryClient.ensureQueryData(
            regionQueries.detail(params.id),
          );
          return result.success ? result.data.name : null;
        },
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { regionQueries } = await import("@queries/region.queries");
          void queryClient.prefetchQuery(regionQueries.detail(params.id));
        },
      },
      edit: {
        view: lazyView(() => import("@views/settings/regions/region-edit")),
        pendingView: RegionEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { regionQueries } = await import("@queries/region.queries");
          const { currencyQueries } = await import("@queries/currency.queries");
          void queryClient.prefetchQuery(regionQueries.detail(params.id));
          void queryClient.prefetchQuery(
            regionQueries.assignableCountries(params.id),
          );
          void queryClient.prefetchQuery(regionQueries.paymentProviders());
          void queryClient.prefetchQuery(currencyQueries.store());
        },
      },
      pages: {
        metadata: {
          view: lazyView(
            () => import("@views/settings/regions/region-metadata"),
          ),
          pendingView: RegionMetadataPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { regionQueries } = await import("@queries/region.queries");
            void queryClient.prefetchQuery(regionQueries.detail(params.id));
          },
        },
      },
    },
    {
      title: "Tax Regions",
      slug: "tax-regions",
      icon: "BadgePercent",
      label: "Tax Regions",
      index: {
        view: lazyView(() => import("@views/settings/tax-regions")),
        pendingView: TaxRegionsIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { normalizeTaxRegionListParams, taxQueries } =
            await import("@queries/tax.queries");
          void queryClient.prefetchQuery(
            taxQueries.list(normalizeTaxRegionListParams(search)),
          );
        },
      },
      create: {
        view: lazyView(
          () => import("@views/settings/tax-regions/tax-region-create"),
        ),
        pendingView: TaxRegionCreatePendingView,
        prefetch: async ({ queryClient }: CollectionLoadContext) => {
          const { taxQueries } = await import("@queries/tax.queries");
          void queryClient.prefetchQuery(taxQueries.options());
        },
      },
      detail: {
        view: lazyView(
          () => import("@views/settings/tax-regions/tax-region-detail"),
        ),
        pendingView: TaxRegionDetailSkeleton,
        breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return null;
          const { taxQueries } = await import("@queries/tax.queries");
          const result = await queryClient.ensureQueryData(
            taxQueries.detail(params.id),
          );
          if (!result.success) return null;
          return result.data.provinceCode
            ? `${result.data.countryName} — ${result.data.provinceCode}`
            : result.data.countryName;
        },
        prefetch: async ({
          queryClient,
          params,
          search,
        }: CollectionLoadContext) => {
          if (!params.id) return;
          const {
            normalizeTaxProvinceListParams,
            normalizeTaxRateListParams,
            taxQueries,
          } = await import("@queries/tax.queries");
          void Promise.all([
            queryClient.prefetchQuery(taxQueries.detail(params.id)),
            queryClient.prefetchQuery(
              taxQueries.provinces(
                normalizeTaxProvinceListParams(params.id, search),
              ),
            ),
            queryClient.prefetchQuery(
              taxQueries.rates(
                normalizeTaxRateListParams(params.id, "default", search),
              ),
            ),
            queryClient.prefetchQuery(
              taxQueries.rates(
                normalizeTaxRateListParams(params.id, "override", search),
              ),
            ),
          ]);
        },
      },
      edit: {
        view: lazyView(
          () => import("@views/settings/tax-regions/tax-region-edit"),
        ),
        pendingView: TaxRegionEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { taxQueries } = await import("@queries/tax.queries");
          void Promise.all([
            queryClient.prefetchQuery(taxQueries.detail(params.id)),
            queryClient.prefetchQuery(taxQueries.options()),
          ]);
        },
      },
      pages: {
        "create-province": {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-province-create"),
          ),
          pendingView: TaxProvinceCreatePendingView,
        },
        "create-rate": {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-rate-create"),
          ),
          pendingView: TaxDefaultRateFormPendingView,
        },
        "create-override": {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-override-create"),
          ),
          pendingView: TaxOverrideFormPendingView,
        },
        "edit-default-rate": {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-rate-edit"),
          ),
          pendingView: TaxDefaultRateFormPendingView,
          breadcrumb: async ({
            queryClient,
            params,
          }: CollectionLoadContext) => {
            if (!params.childId) return null;
            const { taxQueries } = await import("@queries/tax.queries");
            const result = await queryClient.ensureQueryData(
              taxQueries.rate(params.childId),
            );
            return result.success ? result.data.name : null;
          },
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.childId) return;
            const { taxQueries } = await import("@queries/tax.queries");
            void queryClient.prefetchQuery(taxQueries.rate(params.childId));
          },
        },
        "edit-override": {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-rate-edit"),
          ),
          pendingView: TaxOverrideFormPendingView,
          breadcrumb: async ({
            queryClient,
            params,
          }: CollectionLoadContext) => {
            if (!params.childId) return null;
            const { taxQueries } = await import("@queries/tax.queries");
            const result = await queryClient.ensureQueryData(
              taxQueries.rate(params.childId),
            );
            return result.success ? result.data.name : null;
          },
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.childId) return;
            const { taxQueries } = await import("@queries/tax.queries");
            void queryClient.prefetchQuery(taxQueries.rate(params.childId));
          },
        },
        metadata: {
          view: lazyView(
            () => import("@views/settings/tax-regions/tax-region-metadata"),
          ),
          pendingView: TaxRegionMetadataPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { taxQueries } = await import("@queries/tax.queries");
            void queryClient.prefetchQuery(taxQueries.detail(params.id));
          },
        },
      },
    },
    ...referenceDataCollections.filter(
      ({ slug }) => slug === "return-reasons" || slug === "refund-reasons",
    ),
    {
      title: "Sales Channels",
      slug: "sales-channels",
      icon: "RadioTower",
      label: "Sales Channels",
      index: {
        view: lazyView(() => import("@views/settings/sales-channels")),
        pendingView: SalesChannelsIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { salesChannelQueries, normalizeSalesChannelListParams } =
            await import("@queries/sales-channel.queries");
          void queryClient.prefetchQuery(
            salesChannelQueries.list(normalizeSalesChannelListParams(search)),
          );
        },
      },
      create: {
        view: lazyView(
          () => import("@views/settings/sales-channels/sales-channel-create"),
        ),
        pendingView: SalesChannelCreatePendingView,
      },
      detail: {
        view: lazyView(
          () => import("@views/settings/sales-channels/sales-channel-detail"),
        ),
        pendingView: TableDetailSkeleton,
        breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return null;
          const { salesChannelQueries } =
            await import("@queries/sales-channel.queries");
          const result = await queryClient.ensureQueryData(
            salesChannelQueries.detail(params.id),
          );
          return result.success ? result.data.name : null;
        },
        prefetch: async ({
          queryClient,
          params,
          search,
        }: CollectionLoadContext) => {
          if (!params.id) return;
          const { salesChannelQueries } =
            await import("@queries/sales-channel.queries");
          const { productQueries, normalizeProductListParams } =
            await import("@queries/product.queries");
          const { tableViewQueries } =
            await import("@queries/table-view.queries");
          void queryClient.prefetchQuery(salesChannelQueries.detail(params.id));
          void queryClient.prefetchQuery(
            productQueries.list({
              ...normalizeProductListParams(search),
              salesChannelId: params.id,
            }),
          );
          // The embedded Products card uses the same persisted column view as
          // `/dashboard/products`; await it so both pages paint the same first
          // frame without briefly exposing default/hidden columns.
          await queryClient.ensureQueryData(
            tableViewQueries.detail("products"),
          );
        },
      },
      edit: {
        view: lazyView(
          () => import("@views/settings/sales-channels/sales-channel-edit"),
        ),
        pendingView: SalesChannelEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { salesChannelQueries } =
            await import("@queries/sales-channel.queries");
          void queryClient.prefetchQuery(salesChannelQueries.detail(params.id));
        },
      },
      pages: {
        "add-products": {
          view: lazyView(
            () =>
              import("@views/settings/sales-channels/sales-channel-add-products"),
          ),
          pendingView: SalesChannelProductsPendingView,
          prefetch: async ({
            queryClient,
            params,
            search,
          }: CollectionLoadContext) => {
            if (!params.id) return;
            const { salesChannelQueries } =
              await import("@queries/sales-channel.queries");
            const { productQueries, normalizeProductListParams } =
              await import("@queries/product.queries");
            const { tableViewQueries } =
              await import("@queries/table-view.queries");
            void queryClient.prefetchQuery(
              salesChannelQueries.detail(params.id),
            );
            void queryClient.prefetchQuery(
              productQueries.list({
                ...normalizeProductListParams(search),
                limit: Number(search.limit) || 50,
              }),
            );
            await queryClient.ensureQueryData(
              tableViewQueries.detail("products"),
            );
          },
        },
        metadata: {
          view: lazyView(
            () =>
              import("@views/settings/sales-channels/sales-channel-metadata"),
          ),
          pendingView: SalesChannelMetadataPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { salesChannelQueries } =
              await import("@queries/sales-channel.queries");
            void queryClient.prefetchQuery(
              salesChannelQueries.detail(params.id),
            );
          },
        },
      },
    },
    {
      title: "Locations & Shipping",
      slug: "locations",
      icon: "MapPinHouse",
      label: "Locations & Shipping",
      index: {
        view: lazyView(() => import("@views/settings/locations")),
        pendingView: LocationsIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { stockLocationQueries, normalizeStockLocationListParams } =
            await import("@queries/stock-location.queries");
          void queryClient.prefetchQuery(
            stockLocationQueries.list(normalizeStockLocationListParams(search)),
          );
        },
      },
      create: {
        view: lazyView(
          () => import("@views/settings/locations/location-create"),
        ),
        pendingView: LocationCreatePendingView,
      },
      detail: {
        view: lazyView(
          () => import("@views/settings/locations/location-detail"),
        ),
        pendingView: SimpleDetailSkeleton,
        breadcrumb: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return null;
          const { stockLocationQueries } =
            await import("@queries/stock-location.queries");
          const result = await queryClient.ensureQueryData(
            stockLocationQueries.detail(params.id),
          );
          return result.success ? result.data.name : null;
        },
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { stockLocationQueries } =
            await import("@queries/stock-location.queries");
          void queryClient.prefetchQuery(
            stockLocationQueries.detail(params.id),
          );
        },
      },
      edit: {
        view: lazyView(() => import("@views/settings/locations/location-edit")),
        pendingView: LocationEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { stockLocationQueries } =
            await import("@queries/stock-location.queries");
          void queryClient.prefetchQuery(
            stockLocationQueries.detail(params.id),
          );
        },
      },
      pages: {
        metadata: {
          view: lazyView(
            () => import("@views/settings/locations/location-metadata"),
          ),
          pendingView: LocationMetadataPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { stockLocationQueries } =
              await import("@queries/stock-location.queries");
            void queryClient.prefetchQuery(
              stockLocationQueries.detail(params.id),
            );
          },
        },
        "sales-channels": {
          view: lazyView(
            () => import("@views/settings/locations/location-sales-channels"),
          ),
          pendingView: LocationSalesChannelsPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { stockLocationQueries } =
              await import("@queries/stock-location.queries");
            const { normalizeSalesChannelListParams, salesChannelQueries } =
              await import("@queries/sales-channel.queries");
            void queryClient.prefetchQuery(
              stockLocationQueries.detail(params.id),
            );
            void queryClient.prefetchQuery(
              salesChannelQueries.list(
                normalizeSalesChannelListParams({
                  sortBy: "name",
                  sortOrder: "asc",
                  page: 1,
                  limit: 100,
                }),
              ),
            );
          },
        },
        "fulfillment-providers": {
          view: lazyView(
            () =>
              import("@views/settings/locations/location-fulfillment-providers"),
          ),
          pendingView: LocationFulfillmentProvidersPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { stockLocationQueries } =
              await import("@queries/stock-location.queries");
            void queryClient.prefetchQuery(
              stockLocationQueries.detail(params.id),
            );
            void queryClient.prefetchQuery(
              stockLocationQueries.fulfillmentProviders(params.id),
            );
          },
        },
        "shipping-options": {
          view: lazyView(
            () => import("@views/settings/locations/location-shipping-options"),
          ),
          presentation: "replace",
          breadcrumb: () => "Shipping options",
          pendingView: LocationShippingOptionsPendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { shippingAdminQueries } =
              await import("@queries/shipping-admin.queries");
            const {
              normalizeShippingProfileListParams,
              shippingProfileQueries,
            } = await import("@queries/shipping-profile.queries");
            void queryClient.prefetchQuery(
              shippingAdminQueries.forLocation(params.id),
            );
            void queryClient.prefetchQuery(
              shippingProfileQueries.list(
                normalizeShippingProfileListParams({
                  sortBy: "name",
                  sortOrder: "asc",
                  page: 1,
                  limit: 100,
                }),
              ),
            );
          },
        },
        "shipping-option-create": {
          view: lazyView(
            () =>
              import("@views/settings/locations/location-shipping-option-create"),
          ),
          pendingView: LocationShippingOptionCreatePendingView,
          prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
            if (!params.id) return;
            const { shippingAdminQueries } =
              await import("@queries/shipping-admin.queries");
            const {
              normalizeShippingProfileListParams,
              shippingProfileQueries,
            } = await import("@queries/shipping-profile.queries");
            const { stockLocationQueries } =
              await import("@queries/stock-location.queries");
            void queryClient.prefetchQuery(
              shippingAdminQueries.forLocation(params.id),
            );
            void queryClient.prefetchQuery(
              stockLocationQueries.detail(params.id),
            );
            void queryClient.prefetchQuery(
              shippingProfileQueries.list(
                normalizeShippingProfileListParams({
                  sortBy: "name",
                  sortOrder: "asc",
                  page: 1,
                  limit: 100,
                }),
              ),
            );
          },
        },
      },
    },
    {
      title: "Shipping Profiles",
      slug: "shipping-profiles",
      icon: "PackageCheck",
      label: "Shipping profiles",
      index: {
        view: lazyView(() => import("@views/settings/shipping-profiles")),
        pendingView: ShippingProfilesIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const { normalizeShippingProfileListParams, shippingProfileQueries } =
            await import("@queries/shipping-profile.queries");
          void queryClient.prefetchQuery(
            shippingProfileQueries.list(
              normalizeShippingProfileListParams(search),
            ),
          );
        },
      },
      create: {
        view: lazyView(
          () =>
            import("@views/settings/shipping-profiles/shipping-profile-create"),
        ),
        pendingView: ShippingProfileCreatePendingView,
      },
      edit: {
        view: lazyView(
          () =>
            import("@views/settings/shipping-profiles/shipping-profile-edit"),
        ),
        pendingView: ShippingProfileEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { shippingProfileQueries } =
            await import("@queries/shipping-profile.queries");
          void queryClient.prefetchQuery(
            shippingProfileQueries.detail(params.id),
          );
        },
      },
    },
    {
      title: "Shipping Option Types",
      slug: "shipping-option-types",
      icon: "Truck",
      label: "Shipping option types",
      index: {
        view: lazyView(() => import("@views/settings/shipping-option-types")),
        pendingView: ShippingOptionTypesIndexPendingView,
        prefetch: async ({ queryClient, search }: CollectionLoadContext) => {
          const {
            normalizeShippingOptionTypeListParams,
            shippingOptionTypeQueries,
          } = await import("@queries/shipping-option-type.queries");
          void queryClient.prefetchQuery(
            shippingOptionTypeQueries.list(
              normalizeShippingOptionTypeListParams(search),
            ),
          );
        },
      },
      create: {
        view: lazyView(
          () =>
            import("@views/settings/shipping-option-types/shipping-option-type-create"),
        ),
        pendingView: ShippingOptionTypeCreatePendingView,
      },
      edit: {
        view: lazyView(
          () =>
            import("@views/settings/shipping-option-types/shipping-option-type-edit"),
        ),
        pendingView: ShippingOptionTypeEditPendingView,
        prefetch: async ({ queryClient, params }: CollectionLoadContext) => {
          if (!params.id) return;
          const { shippingOptionTypeQueries } =
            await import("@queries/shipping-option-type.queries");
          void queryClient.prefetchQuery(
            shippingOptionTypeQueries.detail(params.id),
          );
        },
      },
    },
  ],
};
