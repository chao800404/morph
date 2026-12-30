// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  previousBillingPeriod,
  summarizeUsage,
  type UsageRow,
} from "./cloudflare-usage";
import { readCloudflareUsage } from "./cloudflare-usage.server";

const row = (date: string, name: string, cost: number, quantity = 1): UsageRow => ({
  ServiceName: name,
  ServiceFamilyName: "Workers",
  ChargePeriodStart: `${date}T00:00:00Z`,
  BillingPeriodStart: "2026-12-10T00:00:00Z",
  BillingCurrency: "USD",
  ConsumedQuantity: quantity,
  ConsumedUnit: "",
  PricingUnit: "Count",
  ContractedCost: cost,
});

describe("summarizeUsage", () => {
  it("adds up products and days, and keeps the days nothing was charged", () => {
    const usage = summarizeUsage([
      row("2026-12-11", "Containers", 0.5, 10),
      row("2026-12-13", "Containers", 0.25, 5),
      row("2026-12-13", "D1", 1, 3),
      row("2026-12-13", "KV", 0, 7),
    ]);
    expect(usage).toMatchObject({
      currency: "USD",
      periodStart: "2026-12-10",
      cost: 1.75,
    });
    expect(usage.products.map((p) => [p.name, p.quantity, p.unit, p.cost])).toEqual([
      ["D1", 3, "Count", 1],
      ["Containers", 15, "Count", 0.75],
      ["KV", 7, "Count", 0],
    ]);
    expect(usage.days.map((day) => [day.date, day.cost])).toEqual([
      ["2026-12-10", 0],
      ["2026-12-11", 0.5],
      ["2026-12-12", 0],
      ["2026-12-13", 1.25],
    ]);
    expect(usage.days[3]!.charges).toEqual([
      { name: "D1", cost: 1 },
      { name: "Containers", cost: 0.25 },
    ]);
  });

  it("says nothing was used when Cloudflare has no rows", () => {
    expect(summarizeUsage([])).toEqual({
      currency: "USD",
      periodStart: null,
      cost: 0,
      days: [],
      products: [],
    });
  });
});

describe("previousBillingPeriod", () => {
  it.each([
    ["2023-01-10T00:00:00Z", "2026-12-30", "2026-11-10", "2026-12-10"],
    ["2023-01-10T00:00:00Z", "2026-12-10", "2026-11-10", "2026-12-10"],
    ["2023-01-10T00:00:00Z", "2027-01-05", "2026-11-10", "2026-12-10"],
    ["2023-01-31T00:00:00Z", "2027-03-15", "2027-01-31", "2027-02-28"],
  ])("anchored %s, on %s", (anchor, now, from, to) => {
    expect(previousBillingPeriod(anchor, new Date(now))).toEqual({ from, to });
  });
});

describe("readCloudflareUsage", () => {
  const account = { accountId: "acct", token: "billing-token" };
  let time: number;
  let kept: Map<string, Response>;
  let answers: Record<string, () => Response>;
  let asked: { url: string; authorization: string | null }[];

  const json = (result: unknown) =>
    Response.json({ success: true, errors: [], messages: [], result });
  const deps = () => ({
    now: () => new Date(time),
    cache: {
      match: async (key: RequestInfo | URL) => kept.get(String(key))?.clone(),
      put: async (key: RequestInfo | URL, response: Response) => {
        kept.set(String(key), response);
      },
    },
    fetch: (async (url: string, init: RequestInit) => {
      asked.push({
        url,
        authorization: new Headers(init.headers).get("authorization"),
      });
      return answers[url.split("/accounts/acct/")[1]!]!();
    }) as unknown as typeof fetch,
  });
  const read = (
    options: { period?: "current" | "previous"; refresh?: boolean; token?: string } = {},
  ) =>
    readCloudflareUsage(
      { ...account, period: "current", refresh: false, ...options },
      deps(),
    );

  beforeEach(() => {
    time = Date.parse("2026-12-30T00:00:00Z");
    kept = new Map();
    asked = [];
    answers = { "billable-usage": () => json([row("2026-12-11", "D1", 1)]) };
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks once and answers the next visits from what it kept", async () => {
    const first = await read();
    expect(first).toMatchObject({ cost: 1, period: "current" });
    expect(await read()).toEqual(first);
    expect(asked).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct/billable-usage",
        authorization: "Bearer billing-token",
      },
    ]);
    expect([...kept.keys()].join()).not.toContain("billing-token");
  });

  it("shows the current period only, though Cloudflare answers with the one before too", async () => {
    answers["billable-usage"] = () =>
      json([
        {
          ...row("2026-12-07", "Containers", 3),
          BillingPeriodStart: "2026-11-08T00:00:00Z",
        },
        {
          ...row("2026-12-08", "Containers", 2),
          BillingPeriodStart: "2026-12-08T00:00:00Z",
        },
      ]);
    expect(await read()).toMatchObject({
      cost: 2,
      periodStart: "2026-12-08",
      days: [{ date: "2026-12-08", cost: 2 }],
    });
  });

  it("asks again on a refresh, but not twice within a minute", async () => {
    await read();
    time += 30_000;
    await read({ refresh: true });
    expect(asked).toHaveLength(1);
    time += 31_000;
    await read({ refresh: true });
    expect(asked).toHaveLength(2);
  });

  it("does not answer for a replaced token from the old one's result", async () => {
    await read();
    await read({ token: "another" });
    expect(asked).toHaveLength(2);
  });

  it("reads the previous period by the subscription's own cycle", async () => {
    answers["billable-usage/info"] = () =>
      json({
        covered: true,
        subscriptions: [{ billing_cycle_anchor_timestamp: "2023-01-10T00:00:00Z" }],
      });
    answers["billable-usage?from=2026-11-10&to=2026-12-10"] = () =>
      json([row("2026-11-20", "D1", 2), row("2026-12-10", "D1", 5)]);
    expect(await read({ period: "previous" })).toMatchObject({ cost: 2 });
  });

  it.each([
    [403, "TOKEN_REFUSED"],
    [401, "TOKEN_REFUSED"],
    [500, "UNAVAILABLE"],
  ])("a %i is said as %s and not kept", async (status, code) => {
    answers["billable-usage"] = () =>
      Response.json({ success: false, errors: [{ code: 10000 }] }, { status });
    await expect(read()).rejects.toMatchObject({ code });
    expect(kept.size).toBe(0);
  });

  it("refuses an answer it cannot read instead of showing zero", async () => {
    answers["billable-usage"] = () => json([{ ServiceName: "D1" }]);
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});
