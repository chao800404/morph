// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { middleOf } from "./ad-pictures";
import { keywordsOf, readDraft, type CampaignDraft } from "./campaign-draft";

const fns = vi.hoisted(() => ({
  getGoogleAds: vi.fn(),
  getAdsAccounts: vi.fn(),
  getAdsCampaign: vi.fn(),
  getAdsConversions: vi.fn(),
  getProductFeed: vi.fn(),
  chooseAdsAccount: vi.fn(),
  changeAdsCampaign: vi.fn(),
  changeAdsKeywords: vi.fn(),
  createAdsCampaign: vi.fn(),
  findAdsPlaces: vi.fn(),
  getKeywordIdeas: vi.fn(),
}));
vi.mock("@/server/settings/google-ads.serverFn", () => fns);
vi.mock("@/server/settings/google-insights.serverFn", () => ({
  startGoogleConnect: vi.fn(),
}));
vi.mock("./ads-conversions-card", () => ({ AdsConversionsCard: () => null }));
vi.mock("./product-feed-card", () => ({ ProductFeedCard: () => null }));
vi.mock("./ad-picture-field", () => ({ AdPictureField: () => null }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));

const { default: GoogleAdsView } = await import("./index");
const ok = (data: unknown) => ({ success: true, data });
const account = {
  customerId: "123",
  managerId: null,
  name: "Shop",
  currency: "USD",
};
const answer = (over: object = {}) =>
  ok({
    connected: true,
    allowed: true,
    chosen: account,
    accounts: [],
    siteUrl: "https://shop.example",
    merchantId: null,
    problem: null,
    overview: {
      account: { ...account, testAccount: false, autoTagging: true },
      fetchedAt: "2026-12-31T00:00:00.000Z",
      campaigns: [
        {
          id: "7",
          name: "Spring",
          type: "SEARCH",
          status: "PAUSED",
          serving: "PAUSED",
          reasons: ["CAMPAIGN_PAUSED"],
          budgetMicros: "10000000",
          impressions: 0,
          clicks: 0,
          costMicros: 0,
          conversions: 0,
        },
      ],
    },
    ...over,
  });
const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <GoogleAdsView />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  fns.getGoogleAds.mockResolvedValue(answer());
  fns.getAdsCampaign.mockResolvedValue(
    ok({ places: ["Taiwan"], keywords: [], searches: [], ads: [] }),
  );
  fns.changeAdsCampaign.mockResolvedValue(ok({}));
});
afterEach(cleanup);

it("says what comes first while ads are not allowed", async () => {
  fns.getGoogleAds.mockResolvedValue(
    answer({ allowed: false, chosen: null, overview: null }),
  );
  show();
  await screen.findByRole("button", { name: "Allow Google Ads" });
  expect(screen.queryByRole("button", { name: "New campaign" })).toBeNull();
});

it("spends only after the cost and the place were shown and agreed to", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Spring" }));
  const start = await screen.findByRole("button", { name: "Turn on" });
  await waitFor(() => expect(start).toHaveProperty("disabled", false));
  fireEvent.click(start);
  expect(fns.changeAdsCampaign).not.toHaveBeenCalled();
  screen.getByText(/\$10\.00 a day on average.*\$20\.00.*\$304\.00/);
  expect(screen.getAllByText(/Shown in: Taiwan/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Start spending" }));
  await waitFor(() =>
    expect(fns.changeAdsCampaign).toHaveBeenCalledWith({
      data: {
        customerId: "123",
        campaignId: "7",
        change: "enable",
        seenBudgetMicros: "10000000",
      },
    }),
  );
});

it("does not send a form that is not finished", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "New campaign" }));
  fireEvent.click(screen.getByRole("button", { name: "Create paused" }));
  await screen.findByRole("alert");
  expect(fns.createAdsCampaign).not.toHaveBeenCalled();
});

it("reads keywords as Google Ads writes them", () => {
  expect(keywordsOf('[a b]\n"c"\n\n d ')).toEqual([
    { text: "a b", match: "EXACT" },
    { text: "c", match: "PHRASE" },
    { text: "d", match: "BROAD" },
  ]);
});

it("sends only what the type has", () => {
  const draft: CampaignDraft = {
    type: "SHOPPING",
    name: "Shoes",
    dailyBudget: "10",
    bidding: "clicks",
    url: "",
    places: [{ id: "2158", name: "Taiwan" }],
    languages: [],
    euPolitical: "no",
    keywords: "left over",
    negatives: "",
    headlines: "",
    longHeadline: "",
    descriptions: "",
    businessName: "",
    pictures: [],
    logo: [],
    video: "",
    themes: "",
    merchantId: "5",
  };
  const sent = {
    operation: "3f9a1c00-1111-4111-8111-111111111111",
    customerId: "123",
  };
  expect(readDraft(draft, sent)).toEqual({
    input: {
      ...sent,
      type: "SHOPPING",
      name: "Shoes",
      dailyBudget: 10,
      locations: ["2158"],
      languages: [],
      euPolitical: false,
      merchantId: "5",
    },
  });
  expect(readDraft({ ...draft, euPolitical: "" }, sent)).toHaveProperty(
    "problem",
  );
});

it("cuts the middle in the shape that is needed", () => {
  expect(
    middleOf({ width: 2000, height: 1000 }, { width: 100, height: 100 }),
  ).toEqual({ x: 500, y: 0, width: 1000, height: 1000 });
});
