import { z } from "zod";

/**
 * The site's visitors (Google Analytics 4) and Google searches (Search
 * Console), read with the permission an administrator gives by signing in with Google. Client-safe.
 */

/** The vault's name for the OAuth client and the connected account. */
export const GOOGLE_CONNECTION_NAME = "GOOGLE_CONNECTION";

/** Where Google sends the browser after the sign-in. */
export const GOOGLE_CALLBACK_PATH = "/dashboard/google-callback";

/** Days a report covers, and the days before them it is compared with. */
export const INSIGHT_DAYS = 28;

export const googleInsightsInputSchema = z.object({
  refresh: z.boolean().default(false),
});

export const googleClientInputSchema = z.object({
  clientId: z
    .string()
    .trim()
    .max(200)
    .regex(
      /^[\w-]+\.apps\.googleusercontent\.com$/,
      "A client ID ends with .apps.googleusercontent.com",
    ),
  clientSecret: z
    .string()
    .trim()
    .min(1, "Enter the client secret")
    .max(200)
    .regex(/^\S+$/, "A client secret has no spaces"),
});

export const startGoogleConnectInputSchema = z.object({
  /** What it also asks for, beside reading. */
  more: z.enum(["analytics", "ads", "products", "search"]).nullable().default(null),
});

export const finishGoogleConnectInputSchema = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(200),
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
  analytics: InsightSource<AnalyticsInsight>;
  search: InsightSource<SearchInsight>;
  fetchedAt: string;
};

export type GoogleInsightsAnswer = {
  /** What the OAuth client must allow. */
  redirectUri: string;
  /** `null` until the OAuth client is saved. */
  clientId: string | null;
  /** The connected Google account, or `null`. */
  email: string | null;
  /** Whether it may add the site to Search Console. */
  canAddSite: boolean;
  insights: GoogleInsights | null;
  /** Why a connected account gives no figures. */
  problem: string | null;
};

/** Adding the site to Search Console: done, or what is left to do. */
export type SearchSetup =
  | { state: "done"; site: string }
  /** The record is in the DNS; Google has not seen it yet. */
  | { state: "waiting" }
  /** Morph does not manage the domain's DNS: to be added by hand. */
  | { state: "record"; name: string; content: string };

export const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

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
