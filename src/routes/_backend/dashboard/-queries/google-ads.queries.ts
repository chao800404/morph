import {
  getAdsAccounts,
  getAdsCampaign,
  getAdsConversions,
  getGoogleAds,
  getProductFeed,
} from "@/server/settings/google-ads.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const googleAdsQueries = {
  all: () => ["google-ads"] as const,
  current: () =>
    queryOptions({
      queryKey: [...googleAdsQueries.all(), "current"],
      queryFn: () => getGoogleAds({ data: {} }),
      staleTime: 60_000,
    }),
  accounts: () =>
    queryOptions({
      queryKey: [...googleAdsQueries.all(), "accounts"],
      queryFn: () => getAdsAccounts(),
      staleTime: 60_000,
    }),
  campaign: (customerId: string, campaignId: string) =>
    queryOptions({
      queryKey: [...googleAdsQueries.all(), "campaign", customerId, campaignId],
      queryFn: () => getAdsCampaign({ data: { customerId, campaignId } }),
      staleTime: 60_000,
    }),
  conversions: (customerId: string) =>
    queryOptions({
      queryKey: [...googleAdsQueries.all(), "conversions", customerId],
      queryFn: () => getAdsConversions(),
      staleTime: 60_000,
    }),
  products: () =>
    queryOptions({
      queryKey: [...googleAdsQueries.all(), "products"],
      queryFn: () => getProductFeed(),
      staleTime: 60_000,
    }),
};
