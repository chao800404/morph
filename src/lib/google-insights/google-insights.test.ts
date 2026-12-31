// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseAnalyticsProperty, chooseSearchSite } from "./google-insights";
import { readGoogleInsights } from "./google-insights.server";

const client = {
  clientId: "id.apps.googleusercontent.com",
  clientSecret: "hush",
};
const NOW = new Date("2026-12-30T10:00:00Z");

type Answer = { status?: number; body: unknown };
type Call = { url: string; init: RequestInit };

const report = (rows: [string[], string[]][]) => ({
  rows: rows.map(([dimensions, metrics]) => ({
    dimensionValues: dimensions.map((value) => ({ value })),
    metricValues: metrics.map((value) => ({ value })),
  })),
});

const ANSWERS: Record<string, Answer | ((init: RequestInit) => Answer)> = {
  "oauth2.googleapis.com/token": { body: { access_token: "access" } },
  "/accountSummaries": {
    body: {
      accountSummaries: [
        {
          propertySummaries: [
            { property: "properties/1", displayName: "Shop" },
          ],
        },
      ],
    },
  },
  ":batchRunReports": {
    body: {
      reports: [
        report([
          [["before"], ["80", "200"]],
          [["now"], ["100", "300"]],
        ]),
        {
          ...report([
            [["20261203"], ["40"]],
            [["20261230"], ["60"]],
          ]),
          metadata: { timeZone: "Asia/Taipei" },
        },
        report([[["/"], ["250"]]]),
      ],
    },
  },
  ":runRealtimeReport": { body: report([[[], ["3"]]]) },
  "/v3/sites": {
    body: {
      siteEntry: [
        {
          siteUrl: "sc-domain:example.com",
          permissionLevel: "siteRestrictedUser",
        },
      ],
    },
  },
  "/searchAnalytics/query": (init) => ({
    body: String(init.body).includes("query")
      ? {
          rows: [{ keys: ["shop"], clicks: 4, impressions: 40, position: 2.5 }],
        }
      : { rows: [{ clicks: 9, impressions: 90, position: 3 }] },
  }),
};

function google(over: typeof ANSWERS = {}) {
  const calls: Call[] = [];
  const answers = { ...ANSWERS, ...over };
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const path = Object.keys(answers)
      .sort((a, b) => b.length - a.length)
      .find((part) => url.includes(part));
    const answer = answers[path!]!;
    const { status = 200, body } =
      typeof answer === "function" ? answer(init) : answer;
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const read = (
  fetcher: typeof fetch,
  args: Partial<Parameters<typeof readGoogleInsights>[0]> = {},
  deps: Parameters<typeof readGoogleInsights>[1] = {},
) =>
  readGoogleInsights(
    {
      client,
      refreshToken: "refresh-token",
      domain: "example.com",
      refresh: false,
      ...args,
    },
    { fetch: fetcher, cache: null, now: () => NOW, ...deps },
  );

function memoryCache() {
  const kept = new Map<string, string>();
  const ages: (string | null)[] = [];
  return {
    ages,
    names: () => [...kept.keys()].join(),
    cache: {
      match: async (key: unknown) =>
        kept.has(String(key)) ? new Response(kept.get(String(key))) : undefined,
      put: async (key: unknown, response: Response) => {
        ages.push(response.headers.get("cache-control"));
        kept.set(String(key), await response.text());
      },
    } as unknown as Pick<Cache, "match" | "put">,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("readGoogleInsights", () => {
  it("adds up what Analytics and Search Console say", async () => {
    const { fetcher } = google();
    // Already the 31st in Taipei, where the property is.
    const now = new Date("2026-12-30T17:00:00Z");
    const insights = await read(fetcher, {}, { now: () => now });
    const { days } = insights.analytics as { days: object[] };
    expect(days).toHaveLength(28);
    expect(days[1]).toEqual({ date: "2026-12-04", visitors: 0 });
    expect(insights).toEqual({
      analytics: {
        state: "ready",
        property: "Shop",
        visitors: 100,
        previousVisitors: 80,
        views: 300,
        activeNow: 3,
        days: [
          { date: "2026-12-03", visitors: 40 },
          ...days.slice(1, -1),
          { date: "2026-12-30", visitors: 60 },
        ],
        pages: [{ path: "/", views: 250 }],
      },
      search: {
        state: "ready",
        site: "sc-domain:example.com",
        clicks: 9,
        impressions: 90,
        queries: [{ query: "shop", clicks: 4, impressions: 40, position: 2.5 }],
      },
      fetchedAt: now.toISOString(),
    });
  });

  it("still answers with one product when the other is not set up", async () => {
    const { fetcher } = google({
      "/accountSummaries": {
        status: 403,
        body: {
          error: {
            status: "PERMISSION_DENIED",
            details: [{ reason: "SERVICE_DISABLED" }],
          },
        },
      },
    });
    const insights = await read(fetcher);
    expect(insights.analytics).toEqual({
      state: "problem",
      message: expect.stringContaining(
        "Google Analytics Admin API is not enabled",
      ),
    });
    expect(insights.search.state).toBe("ready");
  });

  it("says a permission was left unticked, not that the account lacks access", async () => {
    const { fetcher } = google({
      "/v3/sites": {
        status: 403,
        body: {
          error: {
            status: "PERMISSION_DENIED",
            errors: [{ reason: "insufficientPermissions" }],
            details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
          },
        },
      },
    });
    const insights = await read(fetcher);
    expect(insights.search).toEqual({
      state: "problem",
      message: expect.stringContaining("tick every box"),
    });
  });

  it("says what the account has none of", async () => {
    const { fetcher } = google({
      "/accountSummaries": { body: {} },
      "/v3/sites": {
        body: {
          siteEntry: [
            {
              siteUrl: "https://a.com/",
              permissionLevel: "siteUnverifiedUser",
            },
          ],
        },
      },
    });
    const { analytics, search } = await read(fetcher);
    for (const source of [analytics, search]) {
      expect(source).toMatchObject({
        state: "problem",
        message: expect.stringMatching(/^This account has no /),
      });
    }
  });

  it("shows no figures of another site when several are visible", async () => {
    const { calls, fetcher } = google({
      "/accountSummaries": {
        body: {
          accountSummaries: [
            {
              propertySummaries: [
                { property: "properties/1", displayName: "A" },
                { property: "properties/2", displayName: "B" },
              ],
            },
          ],
        },
      },
      "/dataStreams": {
        body: {
          dataStreams: [{ webStreamData: { defaultUri: "https://a.com" } }],
        },
      },
    });
    expect((await read(fetcher)).analytics.state).toBe("problem");
    expect(calls.some((call) => call.url.includes(":batchRunReports"))).toBe(
      false,
    );
  });

  it("does not repeat an unexpected answer", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fetcher } = google({
      ":batchRunReports": {
        status: 500,
        body: { error: { message: "inner detail" } },
      },
    });
    const insights = await read(fetcher);
    expect(JSON.stringify([insights, log.mock.calls])).not.toContain(
      "inner detail",
    );
    expect(insights.analytics.state).toBe("problem");
  });

  it("says when the permission has ended", async () => {
    const { fetcher } = google({
      "oauth2.googleapis.com/token": {
        status: 400,
        body: { error: "invalid_grant" },
      },
    });
    await expect(read(fetcher)).rejects.toThrow("permission has ended");
  });

  it("asks once an hour, not again within a minute of a refresh", async () => {
    const memory = memoryCache();
    const { calls, fetcher } = google();
    const deps = { cache: memory.cache };
    await read(fetcher, {}, deps);
    const asked = calls.length;
    await read(fetcher, {}, deps);
    await read(fetcher, { refresh: true }, deps);
    expect(calls).toHaveLength(asked);
    await read(
      fetcher,
      { refresh: true },
      { ...deps, now: () => new Date(NOW.getTime() + 61_000) },
    );
    expect(calls).toHaveLength(asked * 2);
    expect(memory.ages[0]).toBe("max-age=3600");
    expect(memory.names()).not.toContain("refresh-token");
  });

  it("checks again at once while something is missing", async () => {
    const memory = memoryCache();
    const deps = { cache: memory.cache };
    const { fetcher } = google({ "/v3/sites": { body: {} } });
    expect((await read(fetcher, {}, deps)).search.state).toBe("problem");
    expect(memory.ages[0]).toBe("max-age=60");
    const granted = await read(google().fetcher, { refresh: true }, deps);
    expect(granted.search.state).toBe("ready");
  });
});

describe("the site's own property", () => {
  it("is the one whose web stream is the site", () => {
    const a = { streamUrls: ["https://a.com"] };
    const b = { streamUrls: ["https://www.example.com/"] };
    expect(chooseAnalyticsProperty([a, b], "example.com")).toBe(b);
    expect(chooseAnalyticsProperty([a, b], "other.com")).toBeNull();
    expect(chooseAnalyticsProperty([a], null)).toBe(a);
  });

  it("is the closest Search Console property that covers the site", () => {
    const sites = [
      "sc-domain:example.com",
      "https://shop.example.com/",
      "sc-domain:ample.com",
    ];
    expect(chooseSearchSite(sites, "shop.example.com")).toBe(sites[1]);
    expect(chooseSearchSite(sites, "blog.example.com")).toBe(sites[0]);
    expect(chooseSearchSite(sites, "other.com")).toBeNull();
    expect(chooseSearchSite(["https://only.com/"], null)).toBe(
      "https://only.com/",
    );
  });
});
