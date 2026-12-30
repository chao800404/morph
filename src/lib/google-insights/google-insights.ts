import { z } from "zod";

/**
 * The site's visitors (Google Analytics 4) and Google searches (Search
 * Console), read with a service account the merchant creates. Client-safe.
 */

/** The name the service account's JSON key is kept under in Settings > Saved secrets. */
export const GOOGLE_KEY_NAME = "GOOGLE_SERVICE_ACCOUNT_KEY";

/** Days a report covers, and the days before them it is compared with. */
export const INSIGHT_DAYS = 28;

export const googleInsightsInputSchema = z.object({
  refresh: z.boolean().default(false),
});

/** One of the two products: what it says, or why it says nothing. */
export type InsightSource<T> =
  ({ state: "ready" } & T) | { state: "problem"; message: string };

export type AnalyticsInsight = {
  /** The GA4 property's display name. */
  property: string;
  visitors: number;
  previousVisitors: number;
  views: number;
  /** Visitors of the last 30 minutes. */
  activeNow: number;
  /** Every day of the period; `date` is `YYYY-MM-DD`. */
  days: { date: string; visitors: number }[];
  pages: { path: string; views: number }[];
};

export type SearchInsight = {
  /** The Search Console property, such as `sc-domain:example.com`. */
  site: string;
  clicks: number;
  impressions: number;
  queries: {
    query: string;
    clicks: number;
    impressions: number;
    position: number;
  }[];
};

export type GoogleInsights = {
  /** The address to give access to in both products. */
  serviceAccount: string;
  analytics: InsightSource<AnalyticsInsight>;
  search: InsightSource<SearchInsight>;
  fetchedAt: string;
};

/** `null` until a key is saved. */
export type GoogleInsightsAnswer = { insights: GoogleInsights | null };

const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

function hostOf(url: string): string | null {
  try {
    return bareHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

/** The property whose web stream is the site, or the only one there is. */
export function chooseAnalyticsProperty<
  T extends { streamUrls: readonly string[] },
>(properties: readonly T[], domain: string | null): T | null {
  const host = domain && bareHost(domain);
  const matching = properties.find((property) =>
    property.streamUrls.some((url) => host && hostOf(url) === host),
  );
  return matching ?? (properties.length === 1 ? properties[0]! : null);
}

/**
 * The Search Console property that covers the site: its own address, then the
 * domain it is under, then the only one there is.
 */
export function chooseSearchSite(
  sites: readonly string[],
  domain: string | null,
): string | null {
  const host = domain && bareHost(domain);
  if (host) {
    const own = sites.find(
      (site) =>
        site === `sc-domain:${host}` ||
        (!site.startsWith("sc-domain:") && hostOf(site) === host),
    );
    const above = sites
      .filter(
        (site) =>
          site.startsWith("sc-domain:") &&
          host.endsWith(`.${site.slice("sc-domain:".length)}`),
      )
      .sort((a, b) => b.length - a.length)[0];
    if (own ?? above) return (own ?? above)!;
  }
  return sites.length === 1 ? sites[0]! : null;
}
