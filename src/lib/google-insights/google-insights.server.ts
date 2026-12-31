import { z } from "zod";
import {
  answerKey,
  fingerprint,
  keep,
  readKept,
  workerAnswerCache,
  type AnswerCache,
} from "../kept-answers.server";
import {
  chooseAnalyticsProperty,
  chooseSearchSite,
  INSIGHT_DAYS,
  type AnalyticsInsight,
  type GoogleInsights,
  type InsightSource,
  type SearchInsight,
} from "./google-insights";
import {
  GoogleAccessError,
  googleAccessToken,
  type GoogleClient,
} from "./google-oauth.server";

/**
 * Asks Google Analytics and Search Console for the site's figures. The two are
 * told apart: one that is not set up yet says what is missing, and the other
 * still answers. Nothing is asked while nobody opens the page.
 */

export const ANALYTICS_ADMIN = "https://analyticsadmin.googleapis.com/v1beta";
const ANALYTICS_DATA = "https://analyticsdata.googleapis.com/v1beta";
const SEARCH_CONSOLE = "https://www.googleapis.com/webmasters/v3";

const LIMIT_MS = 15_000;
const KEPT_SECONDS = 60 * 60;
/** Setup in progress: a grant just given should show soon. */
const PROBLEM_KEPT_SECONDS = 60;
const REFRESH_MIN_MS = 60_000;
const LISTED = 5;
/** Properties whose streams are read to find the site's. */
const PROPERTIES_READ = 20;
/** Search Console's figures are final about this many days late. */
const SEARCH_DELAY_DAYS = 3;
const DAY_MS = 86_400_000;

export type GoogleInsightsDeps = {
  fetch?: typeof fetch;
  cache?: AnswerCache | null;
  now?: () => Date;
};

export type GoogleAsk = <T>(
  product: string,
  url: string,
  schema: z.ZodType<T>,
  body?: unknown,
  method?: "PATCH" | "PUT" | "DELETE",
) => Promise<T>;

/** Asks Google's APIs as the connected account, all within one time limit. */
export async function googleAsk(
  args: { client: GoogleClient; refreshToken: string },
  deps: { fetch?: typeof fetch } = {},
): Promise<GoogleAsk> {
  const fetcher: typeof fetch = deps.fetch ?? ((...call) => fetch(...call));
  const signal = AbortSignal.timeout(LIMIT_MS);
  const token = await googleAccessToken(args.client, args.refreshToken, {
    fetch: fetcher,
    signal,
  });
  return (product, url, schema, body, method) =>
    askGoogle({ fetcher, token, signal, product, url, schema, body, method });
}

export async function readGoogleInsights(
  args: {
    client: GoogleClient;
    refreshToken: string;
    domain: string | null;
    refresh: boolean;
  },
  deps: GoogleInsightsDeps = {},
): Promise<GoogleInsights> {
  const now = (deps.now ?? (() => new Date()))();
  const cache = deps.cache === undefined ? workerAnswerCache() : deps.cache;
  const cacheKey = answerKey(
    "google-insights",
    args.domain ?? "",
    await fingerprint(args.refreshToken),
  );
  const kept = await readKept<GoogleInsights>(cache, cacheKey);
  if (
    kept &&
    (!args.refresh ||
      now.getTime() - Date.parse(kept.fetchedAt) <
        (hasProblem(kept) ? 0 : REFRESH_MIN_MS))
  ) {
    return kept;
  }

  const ask = await googleAsk(args, deps);

  const [analytics, search] = await Promise.all([
    source("Google Analytics", () => readAnalytics(ask, args.domain, now)),
    source("Search Console", () => readSearch(ask, args.domain, now)),
  ]);
  const insights: GoogleInsights = {
    analytics,
    search,
    fetchedAt: now.toISOString(),
  };
  await keep(
    cache,
    cacheKey,
    insights,
    hasProblem(insights) ? PROBLEM_KEPT_SECONDS : KEPT_SECONDS,
  );
  return insights;
}

const hasProblem = (insights: GoogleInsights) =>
  insights.analytics.state === "problem" || insights.search.state === "problem";

async function source<T extends object>(
  product: string,
  read: () => Promise<T>,
): Promise<InsightSource<T>> {
  try {
    return { state: "ready", ...(await read()) };
  } catch (error) {
    if (error instanceof GoogleAccessError) {
      return { state: "problem", message: error.message };
    }
    console.warn(
      `${product} unavailable:`,
      error instanceof Error ? error.message : "unknown error",
    );
    return {
      state: "problem",
      message: `${product} did not answer. Try again later.`,
    };
  }
}

const googleErrorSchema = z.object({
  error: z.object({
    status: z.string().optional(),
    message: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
    errors: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});

/** An answer with no words for an administrator. */
export class GoogleAnswerError extends Error {
  constructor(
    readonly status: number,
    said?: string,
  ) {
    super(`answered ${status} ${said ?? ""}`.trim());
    this.name = "GoogleAnswerError";
  }
}

async function askGoogle<T>(args: {
  fetcher: typeof fetch;
  token: string;
  signal: AbortSignal;
  product: string;
  url: string;
  schema: z.ZodType<T>;
  body?: unknown;
  method?: "PATCH" | "PUT" | "DELETE";
}): Promise<T> {
  const response = await args.fetcher(args.url, {
    method: args.method ?? (args.body === undefined ? "GET" : "POST"),
    headers: {
      authorization: `Bearer ${args.token}`,
      ...(args.body === undefined
        ? {}
        : { "content-type": "application/json" }),
    },
    ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
    signal: args.signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const answer = args.schema.safeParse(body);
    if (answer.success) return answer.data;
    throw new Error("answered in a form that cannot be read");
  }
  const said = googleErrorSchema.safeParse(body).data?.error;
  const reasons = [
    ...(said?.details ?? []).map((detail) => detail.reason),
    ...(said?.errors ?? []).map((error) => error.reason),
  ];
  if (
    reasons.includes("SERVICE_DISABLED") ||
    reasons.includes("accessNotConfigured")
  ) {
    throw new GoogleAccessError(
      `The ${apiName(args.url)} is not enabled in the Google Cloud project of the saved client. Enable it there, then check again.`,
    );
  }
  // Google's consent page has a box for each permission, and signing in
  // succeeds with them left empty.
  if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
    throw new GoogleAccessError(
      `${args.product} was not allowed when connecting. Connect again and tick every box on Google's page.`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new GoogleAccessError(
      `${args.product} refused the connected account. Connect again and allow it, with an account that has access to the site's property.`,
    );
  }
  if (response.status === 429) {
    throw new GoogleAccessError(
      `${args.product}'s request limit is used up for now. Try again later.`,
    );
  }
  throw new GoogleAnswerError(response.status, said?.status);
}

const apiName = (url: string) =>
  url.startsWith("https://analyticsadmin.")
    ? "Google Analytics Admin API"
    : url.startsWith(ANALYTICS_DATA)
      ? "Google Analytics Data API"
      : url.startsWith("https://merchantapi.")
        ? "Merchant API"
        : url.startsWith("https://www.googleapis.com/siteVerification/")
          ? "Google Site Verification API"
        : "Google Search Console API";

// ---------------------------------------------------------------- Analytics

const summariesSchema = z.object({
  accountSummaries: z
    .array(
      z.object({
        propertySummaries: z
          .array(z.object({ property: z.string(), displayName: z.string() }))
          .default([]),
      }),
    )
    .default([]),
});
const streamsSchema = z.object({
  dataStreams: z
    .array(
      z.object({
        webStreamData: z
          .object({ defaultUri: z.string().optional() })
          .optional(),
      }),
    )
    .default([]),
});
const reportSchema = z.object({
  metadata: z.object({ timeZone: z.string().optional() }).optional(),
  rows: z
    .array(
      z.object({
        dimensionValues: z.array(z.object({ value: z.string() })).default([]),
        metricValues: z.array(z.object({ value: z.string() })).default([]),
      }),
    )
    .default([]),
});
const batchSchema = z.object({ reports: z.array(reportSchema).length(3) });

async function readAnalytics(
  ask: GoogleAsk,
  domain: string | null,
  now: Date,
): Promise<AnalyticsInsight> {
  const product = "Google Analytics";
  const { accountSummaries } = await ask(
    product,
    `${ANALYTICS_ADMIN}/accountSummaries?pageSize=200`,
    summariesSchema,
  );
  const found = accountSummaries.flatMap((entry) => entry.propertySummaries);
  if (found.length === 0) {
    throw new GoogleAccessError(
      `This account has no Google Analytics property. Create one for the site, or connect an account that has access to it.`,
    );
  }
  const properties =
    found.length === 1
      ? [{ ...found[0]!, streamUrls: [] as string[] }]
      : await Promise.all(
          found.slice(0, PROPERTIES_READ).map(async (entry) => {
            const { dataStreams } = await ask(
              product,
              `${ANALYTICS_ADMIN}/${entry.property}/dataStreams`,
              streamsSchema,
            );
            return {
              ...entry,
              streamUrls: dataStreams.flatMap((stream) =>
                stream.webStreamData?.defaultUri
                  ? [stream.webStreamData.defaultUri]
                  : [],
              ),
            };
          }),
        );
  const chosen = chooseAnalyticsProperty(properties, domain);
  if (!chosen) {
    throw new GoogleAccessError(
      `This account has ${found.length} Google Analytics properties and none has a web stream for ${domain ?? "this site"}. Add one to the site's property.`,
    );
  }

  const period = {
    startDate: `${INSIGHT_DAYS}daysAgo`,
    endDate: "yesterday",
  };
  const [{ reports }, realtime] = await Promise.all([
    ask(
      product,
      `${ANALYTICS_DATA}/${chosen.property}:batchRunReports`,
      batchSchema,
      {
        requests: [
          {
            dateRanges: [
              { ...period, name: "now" },
              {
                startDate: `${INSIGHT_DAYS * 2}daysAgo`,
                endDate: `${INSIGHT_DAYS + 1}daysAgo`,
                name: "before",
              },
            ],
            metrics: [{ name: "activeUsers" }, { name: "screenPageViews" }],
          },
          {
            dateRanges: [period],
            dimensions: [{ name: "date" }],
            metrics: [{ name: "activeUsers" }],
            orderBys: [{ dimension: { dimensionName: "date" } }],
          },
          {
            dateRanges: [period],
            dimensions: [{ name: "pagePath" }],
            metrics: [{ name: "screenPageViews" }],
            orderBys: [
              { metric: { metricName: "screenPageViews" }, desc: true },
            ],
            limit: LISTED,
          },
        ],
      },
    ),
    ask(
      product,
      `${ANALYTICS_DATA}/${chosen.property}:runRealtimeReport`,
      reportSchema,
      { metrics: [{ name: "activeUsers" }] },
    ),
  ]);
  const [totals, daily, pages] = reports as [
    z.infer<typeof reportSchema>,
    z.infer<typeof reportSchema>,
    z.infer<typeof reportSchema>,
  ];
  const metric = (
    row: z.infer<typeof reportSchema>["rows"][number] | undefined,
    index = 0,
  ) => Number(row?.metricValues[index]?.value ?? 0);
  // With two date ranges Google adds the range's name as the last dimension.
  const range = (name: string) =>
    totals.rows.find((row) => row.dimensionValues.at(-1)?.value === name);
  // Google leaves out the days nobody came.
  const visitorsOn = new Map(
    daily.rows.map((row) => [row.dimensionValues[0]?.value, metric(row)]),
  );
  return {
    property: chosen.displayName,
    visitors: metric(range("now")),
    previousVisitors: metric(range("before")),
    views: metric(range("now"), 1),
    activeNow: metric(realtime.rows[0]),
    days: periodDays(now, daily.metadata?.timeZone).map((date) => ({
      date,
      visitors: visitorsOn.get(date.replaceAll("-", "")) ?? 0,
    })),
    pages: pages.rows.map((row) => ({
      path: row.dimensionValues[0]?.value ?? "",
      views: metric(row),
    })),
  };
}

/** The period's days, oldest first, up to yesterday where the property is. */
function periodDays(now: Date, timeZone = "UTC"): string[] {
  const today = Date.parse(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now),
  );
  return Array.from({ length: INSIGHT_DAYS }, (_, index) =>
    new Date(today - (INSIGHT_DAYS - index) * DAY_MS)
      .toISOString()
      .slice(0, 10),
  );
}

// ----------------------------------------------------------- Search Console

const sitesSchema = z.object({
  siteEntry: z
    .array(z.object({ siteUrl: z.string(), permissionLevel: z.string() }))
    .default([]),
});
const searchSchema = z.object({
  rows: z
    .array(
      z.object({
        keys: z.array(z.string()).default([]),
        clicks: z.number(),
        impressions: z.number(),
        position: z.number(),
      }),
    )
    .default([]),
});

async function readSearch(
  ask: GoogleAsk,
  domain: string | null,
  now: Date,
): Promise<SearchInsight> {
  const product = "Search Console";
  const { siteEntry } = await ask(
    product,
    `${SEARCH_CONSOLE}/sites`,
    sitesSchema,
  );
  const sites = siteEntry
    .filter((entry) => entry.permissionLevel !== "siteUnverifiedUser")
    .map((entry) => entry.siteUrl);
  if (sites.length === 0) {
    throw new GoogleAccessError(
      `This account has no verified Search Console property. Add the site there, or connect an account that has access to it.`,
    );
  }
  const site = chooseSearchSite(sites, domain);
  if (!site) {
    throw new GoogleAccessError(
      `This account has ${sites.length} Search Console properties and none covers ${domain ?? "this site"}. Add the site there.`,
    );
  }
  const day = (ago: number) =>
    new Date(now.getTime() - ago * DAY_MS).toISOString().slice(0, 10);
  const period = {
    startDate: day(SEARCH_DELAY_DAYS + INSIGHT_DAYS - 1),
    endDate: day(SEARCH_DELAY_DAYS),
  };
  const url = `${SEARCH_CONSOLE}/sites/${encodeURIComponent(site)}/searchAnalytics/query`;
  const [totals, queries] = await Promise.all([
    ask(product, url, searchSchema, period),
    ask(product, url, searchSchema, {
      ...period,
      dimensions: ["query"],
      rowLimit: LISTED,
    }),
  ]);
  return {
    site,
    clicks: totals.rows[0]?.clicks ?? 0,
    impressions: totals.rows[0]?.impressions ?? 0,
    queries: queries.rows.map((row) => ({
      query: row.keys[0] ?? "",
      clicks: row.clicks,
      impressions: row.impressions,
      position: row.position,
    })),
  };
}
