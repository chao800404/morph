import { describe, expect, it, vi } from "vitest";
import {
  adTextWidth,
  createCampaignInputSchema,
  keywordSchema,
  toMicros,
  youtubeId,
  type AdsAccount,
  type CreateCampaignInput,
} from "./google-ads";
import { campaignOperations } from "./google-ads-campaign";
import {
  changeCampaign,
  changeKeywords,
  createCampaign,
  readAdsAccounts,
  readAdsOverview,
} from "./google-ads.server";
import { productInput } from "./google-merchant";

const account: AdsAccount = {
  customerId: "123",
  managerId: "9",
  name: "Shop",
  currency: "TWD",
};
const target = {
  client: { clientId: "1-a", clientSecret: "s" },
  refreshToken: "r",
  account,
};
const search = {
  type: "SEARCH",
  operation: "3f9a1c00-1111-4111-8111-111111111111",
  customerId: "123",
  name: "Spring",
  dailyBudget: 300,
  bidding: "clicks",
  url: "https://shop.example/",
  locations: ["2158"],
  languages: ["1018"],
  euPolitical: false,
  keywords: [{ text: "3d model", match: "PHRASE" }],
  negatives: [{ text: "free", match: "BROAD" }],
  headlines: ["One", "Two", "Three"],
  descriptions: ["First", "Second"],
} satisfies CreateCampaignInput;

type Sent = { url: string; body: any; headers: Record<string, string> };
/** Google, answering each call after the token's with what `on` gives. */
function google(on: (sent: Sent) => unknown) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).includes("oauth2")) {
      return Response.json({ access_token: "t" });
    }
    const one = {
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : null,
      headers: init.headers as Record<string, string>,
    };
    sent.push(one);
    const answer = on(one);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as unknown as typeof globalThis.fetch;
  return { sent, deps: { fetch, cache: null } };
}
const refused = (code: string, message = "Refused.") =>
  Response.json(
    { error: { details: [{ errors: [{ errorCode: { a: code }, message }] }] } },
    { status: 400 },
  );
const campaign = (over: object = {}, budget: object = {}) => ({
  results: [
    {
      campaign: {
        id: "7",
        name: "Spring",
        status: "PAUSED",
        advertisingChannelType: "SEARCH",
        ...over,
      },
      campaignBudget: {
        resourceName: "customers/123/campaignBudgets/5",
        amountMicros: "300000000",
        ...budget,
      },
    },
  ],
});
const mutations = (sent: Sent[]) =>
  sent.filter(({ url }) => url.endsWith(":mutate"));

describe("what is asked for", () => {
  it("counts full-width characters as two, as Google does", () => {
    expect(adTextWidth("3D建模")).toBe(6);
    const over = "建".repeat(16);
    const read = createCampaignInputSchema.safeParse({
      ...search,
      headlines: [over, "b", "c"],
    });
    expect(read.success).toBe(false);
  });

  it("needs a place and the political declaration", () => {
    const { euPolitical: _, ...undeclared } = search;
    expect(createCampaignInputSchema.safeParse(search).success).toBe(true);
    expect(createCampaignInputSchema.safeParse(undeclared).success).toBe(false);
    expect(
      createCampaignInputSchema.safeParse({ ...search, locations: [] }).success,
    ).toBe(false);
  });

  it("turns money into whole millionths", () => {
    expect(toMicros(0.29)).toBe("290000");
    expect(toMicros(1_000_000)).toBe("1000000000000");
  });

  it("reads YouTube addresses and refuses others", () => {
    for (const address of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://youtube.com/shorts/dQw4w9WgXcQ",
    ]) {
      expect(youtubeId(address)).toBe("dQw4w9WgXcQ");
    }
    expect(youtubeId("https://evil.example/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(
      keywordSchema.safeParse({ text: "a!", match: "EXACT" }).success,
    ).toBe(false);
  });
});

describe("a new campaign", () => {
  const pictures = { landscape: ["l"], square: ["s"], logo: "g" };
  const parts = {
    ...search,
    longHeadline: "Long",
    businessName: "Shop",
    pictures,
    video: null,
    themes: [],
    merchantId: "5",
  };
  it.each([
    "SEARCH",
    "DISPLAY",
    "DEMAND_GEN",
    "PERFORMANCE_MAX",
    "SHOPPING",
  ] as const)("%s is paused, with a budget and a place of its own", (type) => {
    const operations = campaignOperations({
      ...parts,
      type,
    } as CreateCampaignInput) as any[];
    const made = operations.find((one) => one.campaignOperation)
      .campaignOperation.create;
    expect(made).toMatchObject({
      status: "PAUSED",
      advertisingChannelType: type,
      containsEuPoliticalAdvertising:
        "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    });
    expect(operations[0].campaignBudgetOperation.create).toMatchObject({
      amountMicros: "300000000",
      explicitlyShared: false,
    });
    expect(JSON.stringify(operations)).toContain("geoTargetConstants/2158");
    // Whatever is used was made before it.
    const text = operations.map((one) => JSON.stringify(one));
    for (const [at, one] of text.entries()) {
      for (const [used] of one.matchAll(/customers\/123\/\w+\/-\d+/g)) {
        expect(
          text.findIndex((other) => other.includes(`"resourceName":"${used}"`)),
        ).toBeLessThanOrEqual(at);
      }
    }
  });

  it("is one request, through the manager, and not made twice", async () => {
    const { sent, deps } = google(({ url }) =>
      url.endsWith(":search") ? {} : refused("DUPLICATE_CAMPAIGN_NAME"),
    );
    await expect(createCampaign({ ...target, input: search }, deps))
      .resolves //
      .toEqual({ name: "Spring (3f9a1c00)" });
    expect(mutations(sent)).toHaveLength(1);
    expect(sent[1]!.headers["login-customer-id"]).toBe("9");
    expect(sent[1]!.body.partialFailure).toBe(false);
  });

  it("is found again when the form was renamed after a lost answer", async () => {
    const { sent, deps } = google(() => ({
      results: [{ campaign: { name: "Spring (3f9a1c00)" } }],
    }));
    const input = { ...search, name: "Summer" };
    expect(await createCampaign({ ...target, input }, deps)).toEqual({
      name: "Spring (3f9a1c00)",
    });
    expect(mutations(sent)).toHaveLength(0);
  });

  it("says what Google refuses", async () => {
    const { deps } = google(({ url }) =>
      url.endsWith(":search") ? {} : refused("POLICY", "Too many capitals."),
    );
    await expect(
      createCampaign({ ...target, input: search }, deps),
    ).rejects.toThrow("Too many capitals.");
    const early = google(() =>
      refused("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION"),
    );
    await expect(
      createCampaign({ ...target, input: search }, early.deps),
    ).rejects.toThrow("higher access level");
  });
});

describe("spending", () => {
  const ref = { customerId: "123", campaignId: "7" };
  const enable = {
    ...ref,
    change: "enable",
    seenBudgetMicros: "300000000",
  } as const;

  it("starts only at the budget that was agreed to", async () => {
    const { sent, deps } = google(() => campaign());
    await changeCampaign({ ...target, input: enable }, deps);
    expect(mutations(sent)[0]!.body.mutateOperations).toEqual([
      {
        campaignOperation: {
          update: {
            resourceName: "customers/123/campaigns/7",
            status: "ENABLED",
          },
          updateMask: "status",
        },
      },
    ]);
  });

  it("is paused again when the budget changed at the same moment", async () => {
    let reads = 0;
    const { sent, deps } = google(({ url }) =>
      url.endsWith(":mutate")
        ? {}
        : campaign({}, { amountMicros: reads++ ? "900000000" : "300000000" }),
    );
    await expect(
      changeCampaign({ ...target, input: enable }, deps),
    ).rejects.toThrow("paused again");
    expect(
      mutations(sent).map(
        ({ body }) => body.mutateOperations[0].campaignOperation.update.status,
      ),
    ).toEqual(["ENABLED", "PAUSED"]);
  });

  it.each([
    ["changed", campaign({}, { amountMicros: "900000000" })],
    ["shared", campaign({}, { explicitlyShared: true })],
    ["for a period", campaign({}, { period: "CUSTOM_PERIOD" })],
    ["removed", campaign({ status: "REMOVED" })],
  ])("does nothing when it is %s", async (_, now) => {
    for (const input of [
      enable,
      { ...enable, change: "budget", dailyBudget: 400 } as const,
    ]) {
      const { sent, deps } = google(() => now);
      await expect(
        changeCampaign({ ...target, input }, deps),
      ).rejects.toThrow();
      expect(mutations(sent)).toHaveLength(0);
    }
  });

  it("pauses at once, without reading anything first", async () => {
    const { sent, deps } = google(() => ({}));
    await changeCampaign(
      { ...target, input: { ...ref, change: "pause" } },
      deps,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.mutateOperations[0].campaignOperation.update.status) //
      .toBe("PAUSED");
  });

  it("does not remove another campaign's keyword", async () => {
    const { sent, deps } = google(({ body }) =>
      /FROM campaign WHERE/.test(body.query) ? campaign() : { results: [] },
    );
    await expect(
      changeKeywords(
        {
          ...target,
          input: {
            ...ref,
            add: [],
            addNegatives: [],
            remove: ["customers/123/adGroupCriteria/1~2"],
          },
        },
        deps,
      ),
    ).rejects.toThrow("removed already");
    expect(mutations(sent)).toHaveLength(0);
  });
});

it("lists a campaign that was never shown, with zeros", async () => {
  const { deps } = google(({ body: { query } }) =>
    /FROM customer/.test(query)
      ? { results: [{ customer: {} }] }
      : /metrics/.test(query)
        ? {}
        : campaign(),
  );
  const overview = await readAdsOverview({ ...target, refresh: true }, deps);
  expect(overview.campaigns).toEqual([
    expect.objectContaining({
      id: "7",
      status: "PAUSED",
      clicks: 0,
      budgetMicros: "300000000",
    }),
  ]);
});

it("finds accounts through managers, past one that is closed", async () => {
  const client = (id: string, manager = false) => ({
    customerClient: { id, descriptiveName: id, currencyCode: "TWD", manager },
  });
  const { deps } = google(({ url }) =>
    url.includes("listAccessible")
      ? { resourceNames: ["customers/1", "customers/2", "customers/3"] }
      : url.includes("customers/1/")
        ? { results: [client("1", true), client("3")] }
        : url.includes("customers/2/")
          ? refused("CUSTOMER_NOT_ENABLED")
          : { results: [client("3")] },
  );
  expect(await readAdsAccounts(target, deps)).toEqual([
    { customerId: "3", managerId: null, name: "3", currency: "TWD" },
  ]);
});

describe("a product for Google", () => {
  const args = {
    settings: {
      accountId: "5",
      country: "TW",
      language: "zh",
      address: "/products/{handle}?variant={variant}",
    },
    siteUrl: "https://shop.example",
    decimalDigits: 2,
    product: {
      id: "p",
      title: "Shoe",
      handle: "a b",
      description: "<p>Red &nbsp;shoe</p>",
      thumbnailUrl: "/api/store/assets/x",
      assets: [{ url: "/api/store/assets/x" }],
      several: true,
    },
    variant: {
      id: "v",
      title: "42",
      availableQuantity: 0,
      assets: [],
      price: { currencyCode: "twd", amount: 9900, originalAmount: 12000 },
    },
  };
  it("has the visitor's price, address and stock", () => {
    const made = productInput(args) as { input: any };
    expect(made.input).toMatchObject({
      offerId: "v",
      feedLabel: "TW",
      productAttributes: {
        title: "Shoe - 42",
        link: "https://shop.example/products/a%20b?variant=v",
        imageLink: "https://shop.example/api/store/assets/x",
        additionalImageLinks: [],
        availability: "OUT_OF_STOCK",
        price: { amountMicros: "120000000", currencyCode: "TWD" },
        salePrice: { amountMicros: "99000000", currencyCode: "TWD" },
        itemGroupId: "p",
      },
    });
  });
  it("is left out without a price", () => {
    expect(
      productInput({ ...args, variant: { ...args.variant, price: null } }),
    ).toEqual({ reason: "No price" });
  });
});
