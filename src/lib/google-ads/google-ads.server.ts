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
  GoogleAccessError,
  googleAccessToken,
  type GoogleClient,
} from "../google-insights/google-oauth.server";
import {
  toMicros,
  type AdsAccount,
  type AdsCampaign,
  type AdsCampaignDetail,
  type AdsConversions,
  type AdsFigures,
  type AdsOverview,
  type AdsPlace,
  type ChangeCampaignInput,
  type ChangeKeywordsInput,
  type CreateCampaignInput,
  type KeywordIdea,
} from "./google-ads";
import {
  addKeyword,
  addNegative,
  campaignMark,
  campaignName,
  campaignOperations,
  type AdsOperation,
} from "./google-ads-campaign";

/**
 * The Google Ads API, asked as the connected administrator and with the
 * merchant's own Google Cloud project. Everything that costs money reads the
 * campaign again first and refuses when it is not what was shown.
 */

const ADS = "https://googleads.googleapis.com/v26";
const LIMIT_MS = 30_000;
const KEPT_SECONDS = 15 * 60;
const LISTED = 200;

type Access = { client: GoogleClient; refreshToken: string };
export type AdsDeps = {
  fetch?: typeof fetch;
  cache?: AnswerCache | null;
  now?: () => Date;
};
type Ask = <T>(
  path: string,
  schema: z.ZodType<T>,
  body?: unknown,
) => Promise<T>;
export type AdsTarget = Access & { account: AdsAccount };

const failureSchema = z.object({
  error: z.object({
    status: z.string().optional(),
    details: z
      .array(
        z.object({
          reason: z.string().optional(),
          errors: z
            .array(
              z.object({
                errorCode: z.record(z.string(), z.string()).default({}),
                message: z.string().default(""),
              }),
            )
            .optional(),
        }),
      )
      .default([]),
  }),
});

/** What Google refused, with its own codes for the caller to tell apart. */
export class GoogleAdsRefusal extends GoogleAccessError {
  constructor(
    message: string,
    readonly codes: readonly string[],
  ) {
    super(message);
    this.name = "GoogleAdsRefusal";
  }
}

function refusal(status: number, body: unknown): Error {
  const details = failureSchema.safeParse(body).data?.error.details ?? [];
  const errors = details.flatMap((detail) => detail.errors ?? []);
  const codes = [
    ...details.flatMap(({ reason }) => (reason ? [reason] : [])),
    ...errors.flatMap(({ errorCode }) => Object.values(errorCode)),
  ];
  const says = (message: string) => new GoogleAdsRefusal(message, codes);
  const has = (...any: string[]) => any.some((code) => codes.includes(code));
  if (has("SERVICE_DISABLED")) {
    return says(
      "The Google Ads API is not enabled in the Google Cloud project of the saved client. Enable it there, then check again.",
    );
  }
  if (
    has(
      "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION",
      "DEVELOPER_TOKEN_NOT_APPROVED",
      "ACTION_NOT_PERMITTED",
    )
  ) {
    return says(
      "The Google Cloud project may not do this yet. On its Google Ads API page, ask for a higher access level.",
    );
  }
  if (has("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
    return says("Allow Google Ads for the connected account first.");
  }
  if (has("NOT_ADS_USER")) {
    return says("The connected Google account has no Google Ads account.");
  }
  if (has("CUSTOMER_NOT_ENABLED")) {
    return says(
      "This Google Ads account is not active. Finish setting it up in Google Ads.",
    );
  }
  if (status === 429 || has("RESOURCE_EXHAUSTED")) {
    return says(
      "Google Ads' request limit is used up for now. Try again later.",
    );
  }
  // Written for the advertiser, such as which text breaks a policy.
  const messages = [...new Set(errors.map(({ message }) => message.trim()))]
    .filter(Boolean)
    .slice(0, 3);
  if (messages.length) return says(`Google Ads: ${messages.join(" ")}`);
  if (status === 401 || status === 403) {
    return says(
      "Google Ads refused the connected account. Connect again with one that may manage it.",
    );
  }
  return new Error(`Google Ads answered ${status}`);
}

async function adsAsk(
  access: Access,
  managerId: string | null,
  deps: AdsDeps,
): Promise<Ask> {
  const fetcher: typeof fetch = deps.fetch ?? ((...call) => fetch(...call));
  const signal = AbortSignal.timeout(LIMIT_MS);
  const token = await googleAccessToken(access.client, access.refreshToken, {
    fetch: fetcher,
    signal,
  });
  return async (path, schema, body) => {
    const response = await fetcher(`${ADS}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(managerId ? { "login-customer-id": managerId } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const said: unknown = await response.json().catch(() => null);
    if (!response.ok) throw refusal(response.status, said);
    const answer = schema.safeParse(said);
    if (!answer.success) {
      throw new Error("Google Ads answered in a form that cannot be read");
    }
    return answer.data;
  };
}

/** The rows of a report, up to Google's first page of 10,000. */
const rows = async <T>(
  ask: Ask,
  customerId: string,
  row: z.ZodType<T>,
  query: string,
): Promise<T[]> =>
  (
    await ask(
      `customers/${customerId}/googleAds:search`,
      z.object({ results: z.array(row).default([]) }),
      { query },
    )
  ).results;

const mutate = (ask: Ask, customerId: string, operations: AdsOperation[]) =>
  ask(`customers/${customerId}/googleAds:mutate`, z.unknown(), {
    mutateOperations: operations,
    partialFailure: false,
  });

// ----------------------------------------------------------------- Accounts

const clientRow = z.object({
  customerClient: z.object({
    id: z.string(),
    descriptiveName: z.string().default(""),
    currencyCode: z.string(),
    manager: z.boolean().default(false),
  }),
});

/** The accounts the administrator can advertise with, through managers too. */
export async function readAdsAccounts(
  access: Access,
  deps: AdsDeps = {},
): Promise<AdsAccount[]> {
  const direct = await adsAsk(access, null, deps);
  const { resourceNames } = await direct(
    "customers:listAccessibleCustomers",
    z.object({ resourceNames: z.array(z.string()).default([]) }),
  );
  const ids = resourceNames.map((name) => name.split("/")[1]!).slice(0, 20);
  const found = await Promise.allSettled(
    ids.map(async (root) => {
      const ask = await adsAsk(access, root, deps);
      const clients = await rows(
        ask,
        root,
        clientRow,
        `SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager FROM customer_client WHERE customer_client.status = 'ENABLED' LIMIT ${LISTED}`,
      );
      return clients
        .filter(({ customerClient }) => !customerClient.manager)
        .map(({ customerClient: { id, descriptiveName, currencyCode } }) => ({
          customerId: id,
          managerId: id === root ? null : root,
          name: descriptiveName || id,
          currency: currencyCode,
        }));
    }),
  );
  const accounts = new Map<string, AdsAccount>();
  for (const answer of found) {
    if (answer.status !== "fulfilled") continue;
    for (const account of answer.value) {
      // Reached directly is better than through a manager.
      if (!accounts.has(account.customerId) || !account.managerId) {
        accounts.set(account.customerId, account);
      }
    }
  }
  if (accounts.size === 0) {
    // An account that is closed is no reason to hide what the others say.
    const refused = found.find((answer) => answer.status === "rejected");
    if (refused) throw refused.reason;
  }
  return [...accounts.values()];
}

// ---------------------------------------------------------------- Campaigns

const metricsSchema = z
  .object({
    impressions: z.coerce.number().default(0),
    clicks: z.coerce.number().default(0),
    costMicros: z.coerce.number().default(0),
    conversions: z.coerce.number().default(0),
  })
  .default({ impressions: 0, clicks: 0, costMicros: 0, conversions: 0 });
const METRICS =
  "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions";
const NO_FIGURES: AdsFigures = {
  impressions: 0,
  clicks: 0,
  costMicros: 0,
  conversions: 0,
};
const DURING = "segments.date DURING LAST_30_DAYS";

const customerRow = z.object({
  customer: z.object({
    testAccount: z.boolean().default(false),
    autoTaggingEnabled: z.boolean().default(false),
    conversionTrackingSetting: z
      .object({ googleAdsConversionCustomer: z.string().optional() })
      .default({}),
  }),
});
const campaignRow = z.object({
  campaign: z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    advertisingChannelType: z.string(),
    primaryStatus: z.string().default("UNKNOWN"),
    primaryStatusReasons: z.array(z.string()).default([]),
  }),
  campaignBudget: z
    .object({
      resourceName: z.string(),
      amountMicros: z.string().optional(),
      explicitlyShared: z.boolean().default(false),
      period: z.string().optional(),
    })
    .optional(),
});
type CampaignRow = z.infer<typeof campaignRow>;
const CAMPAIGN_FIELDS =
  "campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.primary_status, campaign.primary_status_reasons, campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.period";

/** Only a daily budget of the campaign's own is one Morph changes. */
const ownBudget = ({ campaignBudget: budget }: CampaignRow) =>
  budget?.amountMicros &&
  !budget.explicitlyShared &&
  budget.period !== "CUSTOM_PERIOD"
    ? { resource: budget.resourceName, micros: budget.amountMicros }
    : null;

const overviewKey = async ({ refreshToken, account }: AdsTarget) =>
  answerKey(
    "google-ads",
    account.customerId,
    account.managerId ?? "",
    await fingerprint(refreshToken),
  );

export async function readAdsOverview(
  target: AdsTarget & { refresh: boolean },
  deps: AdsDeps = {},
): Promise<AdsOverview> {
  const cache = deps.cache === undefined ? workerAnswerCache() : deps.cache;
  const key = await overviewKey(target);
  const kept = target.refresh ? null : await readKept<AdsOverview>(cache, key);
  if (kept) return kept;
  const { customerId, managerId } = target.account;
  const ask = await adsAsk(target, managerId, deps);
  // Apart, since a report by date leaves out what was not shown.
  const [customers, campaigns, figures] = await Promise.all([
    rows(
      ask,
      customerId,
      customerRow,
      "SELECT customer.test_account, customer.auto_tagging_enabled FROM customer",
    ),
    rows(
      ask,
      customerId,
      campaignRow,
      `SELECT ${CAMPAIGN_FIELDS} FROM campaign WHERE campaign.status IN ('ENABLED', 'PAUSED') ORDER BY campaign.id DESC LIMIT ${LISTED}`,
    ),
    rows(
      ask,
      customerId,
      z.object({
        campaign: z.object({ id: z.string() }),
        metrics: metricsSchema,
      }),
      `SELECT campaign.id, ${METRICS} FROM campaign WHERE campaign.status IN ('ENABLED', 'PAUSED') AND ${DURING}`,
    ),
  ]);
  const byCampaign = new Map(
    figures.map(({ campaign, metrics }) => [campaign.id, metrics]),
  );
  const overview: AdsOverview = {
    account: {
      ...target.account,
      testAccount: customers[0]?.customer.testAccount ?? false,
      autoTagging: customers[0]?.customer.autoTaggingEnabled ?? false,
    },
    campaigns: campaigns.map((row): AdsCampaign => ({
      ...NO_FIGURES,
      ...byCampaign.get(row.campaign.id),
      id: row.campaign.id,
      name: row.campaign.name,
      type: row.campaign.advertisingChannelType,
      status: row.campaign.status === "ENABLED" ? "ENABLED" : "PAUSED",
      serving: row.campaign.primaryStatus,
      reasons: row.campaign.primaryStatusReasons,
      budgetMicros: ownBudget(row)?.micros ?? null,
    })),
    fetchedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  await keep(cache, key, overview, KEPT_SECONDS);
  return overview;
}

/** Makes the paused campaign, or finds that this form has made it already. */
export async function createCampaign(
  target: AdsTarget & { input: CreateCampaignInput },
  deps: AdsDeps = {},
): Promise<{ name: string }> {
  const { account, input } = target;
  const ask = await adsAsk(target, account.managerId, deps);
  // The form was sent before, perhaps under another name.
  const [made] = await rows(
    ask,
    account.customerId,
    z.object({ campaign: z.object({ name: z.string() }) }),
    `SELECT campaign.name FROM campaign WHERE campaign.name LIKE '%${campaignMark(input)}' AND campaign.status != 'REMOVED' LIMIT 1`,
  );
  if (made) return { name: made.campaign.name };
  try {
    await mutate(ask, account.customerId, campaignOperations(input));
  } catch (error) {
    // The first answer was lost, not the campaign.
    const again =
      error instanceof GoogleAdsRefusal &&
      error.codes.includes("DUPLICATE_CAMPAIGN_NAME");
    if (!again) throw error;
  }
  return { name: campaignName(input) };
}

async function campaignNow(
  ask: Ask,
  customerId: string,
  campaignId: string,
): Promise<CampaignRow> {
  const [row] = await rows(
    ask,
    customerId,
    campaignRow,
    `SELECT ${CAMPAIGN_FIELDS} FROM campaign WHERE campaign.id = ${campaignId}`,
  );
  if (!row || !["ENABLED", "PAUSED"].includes(row.campaign.status)) {
    throw new GoogleAccessError("This campaign is not there any more.");
  }
  return row;
}

export async function changeCampaign(
  target: AdsTarget & { input: ChangeCampaignInput },
  deps: AdsDeps = {},
): Promise<void> {
  const { account, input } = target;
  const { customerId } = account;
  const ask = await adsAsk(target, account.managerId, deps);
  const resourceName = `customers/${customerId}/campaigns/${input.campaignId}`;
  const setStatus = (status: "ENABLED" | "PAUSED") =>
    mutate(ask, customerId, [
      {
        campaignOperation: {
          update: { resourceName, status },
          updateMask: "status",
        },
      },
    ]);
  // Stopping never waits for anything else.
  if (input.change === "pause") return void (await setStatus("PAUSED"));
  if (input.change === "remove") {
    await mutate(ask, customerId, [
      { campaignOperation: { remove: resourceName } },
    ]);
    return;
  }
  const budget = ownBudget(
    await campaignNow(ask, customerId, input.campaignId),
  );
  if (!budget) {
    throw new GoogleAccessError(
      "This campaign's budget is shared or for a whole period. Change it in Google Ads.",
    );
  }
  if (budget.micros !== input.seenBudgetMicros) {
    throw new GoogleAccessError(
      "The budget was changed meanwhile, so nothing was done. Look at it again.",
    );
  }
  if (input.change === "enable") {
    await setStatus("ENABLED");
    // Google has no way to start it only at this budget, so it is read again.
    const now = await campaignNow(ask, customerId, input.campaignId);
    if (ownBudget(now)?.micros !== input.seenBudgetMicros) {
      await setStatus("PAUSED");
      throw new GoogleAccessError(
        "The budget was changed at the same moment, so the campaign was paused again. Look at it again.",
      );
    }
    return;
  }
  await mutate(ask, customerId, [
    {
      campaignBudgetOperation: {
        update: {
          resourceName: budget.resource,
          amountMicros: toMicros(input.dailyBudget),
        },
        updateMask: "amountMicros",
      },
    },
  ]);
}

// ------------------------------------------------------ One campaign's parts

const keywordFields = z.object({
  text: z.string(),
  matchType: z.enum(["EXACT", "PHRASE", "BROAD"]).catch("BROAD"),
});
const PMAX = "PERFORMANCE_MAX";

export async function readCampaignDetail(
  target: AdsTarget & { campaignId: string },
  deps: AdsDeps = {},
): Promise<AdsCampaignDetail> {
  const { account, campaignId } = target;
  const { customerId } = account;
  const ask = await adsAsk(target, account.managerId, deps);
  const { campaign } = await campaignNow(ask, customerId, campaignId);
  const type = campaign.advertisingChannelType;
  const of = `campaign.id = ${campaignId}`;
  const table =
    type === "DEMAND_GEN" ? "ad_group_criterion" : "campaign_criterion";
  const field =
    type === "DEMAND_GEN" ? "adGroupCriterion" : "campaignCriterion";
  const searchView =
    type === PMAX
      ? "campaign_search_term_view"
      : type === "SEARCH" || type === "SHOPPING"
        ? "search_term_view"
        : null;
  const listsKeywords = type === "SEARCH" || type === "DISPLAY";
  const [aimed, words, wordFigures, negatives, searches, ads] =
    await Promise.all([
      rows(
        ask,
        customerId,
        z.object({
          [field]: z.object({
            location: z.object({ geoTargetConstant: z.string() }),
          }),
        }),
        `SELECT ${table}.location.geo_target_constant FROM ${table} WHERE ${of} AND ${table}.type = 'LOCATION' AND ${table}.negative = FALSE LIMIT 50`,
      ),
      listsKeywords
        ? rows(
            ask,
            customerId,
            z.object({
              adGroupCriterion: z.object({
                resourceName: z.string(),
                keyword: keywordFields,
              }),
            }),
            `SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion WHERE ${of} AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status = 'ENABLED' LIMIT ${LISTED}`,
          )
        : [],
      type === "SEARCH"
        ? rows(
            ask,
            customerId,
            z.object({
              adGroupCriterion: z.object({ resourceName: z.string() }),
              metrics: metricsSchema,
            }),
            `SELECT ad_group_criterion.resource_name, ${METRICS} FROM keyword_view WHERE ${of} AND ${DURING}`,
          )
        : [],
      type === "SEARCH"
        ? rows(
            ask,
            customerId,
            z.object({
              campaignCriterion: z.object({
                resourceName: z.string(),
                keyword: keywordFields,
              }),
            }),
            `SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE ${of} AND campaign_criterion.type = 'KEYWORD' AND campaign_criterion.negative = TRUE LIMIT ${LISTED}`,
          )
        : [],
      searchView
        ? rows(
            ask,
            customerId,
            z.object({
              searchTermView: z.object({ searchTerm: z.string() }).optional(),
              campaignSearchTermView: z
                .object({ searchTerm: z.string() })
                .optional(),
              metrics: metricsSchema,
            }),
            `SELECT ${searchView}.search_term, ${METRICS} FROM ${searchView} WHERE ${of} AND ${DURING} ORDER BY metrics.clicks DESC LIMIT 1000`,
          )
        : [],
      type === PMAX
        ? []
        : rows(
            ask,
            customerId,
            z.object({
              adGroupAd: z.object({
                ad: z.object({ id: z.string() }),
                policySummary: z
                  .object({
                    approvalStatus: z.string().default("UNKNOWN"),
                    policyTopicEntries: z
                      .array(z.object({ topic: z.string().default("") }))
                      .default([]),
                  })
                  .default({
                    approvalStatus: "UNKNOWN",
                    policyTopicEntries: [],
                  }),
              }),
            }),
            `SELECT ad_group_ad.ad.id, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.policy_topic_entries FROM ad_group_ad WHERE ${of} AND ad_group_ad.status != 'REMOVED' LIMIT 50`,
          ),
    ]);
  const places = aimed.map((row) => row[field]!.location.geoTargetConstant);
  const names = places.length
    ? await rows(
        ask,
        customerId,
        z.object({
          geoTargetConstant: z.object({ canonicalName: z.string() }),
        }),
        `SELECT geo_target_constant.canonical_name FROM geo_target_constant WHERE geo_target_constant.resource_name IN (${places.map((name) => `'${name.replace(/[^\w/]/g, "")}'`).join(", ")})`,
      )
    : [];
  const figures = new Map(
    wordFigures.map((row) => [row.adGroupCriterion.resourceName, row.metrics]),
  );
  return {
    // A place without a name is still a place.
    places: names.length
      ? names.map((row) => row.geoTargetConstant.canonicalName)
      : places,
    keywords: [
      ...words.map(({ adGroupCriterion: { resourceName, keyword } }) => ({
        ...(figures.get(resourceName) ?? NO_FIGURES),
        resource: resourceName,
        text: keyword.text,
        match: keyword.matchType,
        negative: false,
      })),
      ...negatives.map(({ campaignCriterion: { resourceName, keyword } }) => ({
        ...NO_FIGURES,
        resource: resourceName,
        text: keyword.text,
        match: keyword.matchType,
        negative: true,
      })),
    ],
    searches: bySearch(
      searches.map((row) => ({
        ...row.metrics,
        text:
          (row.searchTermView ?? row.campaignSearchTermView)?.searchTerm ?? "",
      })),
    ),
    ads: ads.map(({ adGroupAd: { ad, policySummary } }) => ({
      id: ad.id,
      approval: policySummary.approvalStatus,
      topics: policySummary.policyTopicEntries.map(({ topic }) => topic),
    })),
  };
}

/** One row a search, which Google gives once for every ad group. */
function bySearch(
  found: readonly (AdsFigures & { text: string })[],
): (AdsFigures & { text: string })[] {
  const totals = new Map<string, AdsFigures & { text: string }>();
  for (const one of found) {
    const total = totals.get(one.text) ?? { ...NO_FIGURES, text: one.text };
    totals.set(one.text, {
      text: one.text,
      impressions: total.impressions + one.impressions,
      clicks: total.clicks + one.clicks,
      costMicros: total.costMicros + one.costMicros,
      conversions: total.conversions + one.conversions,
    });
  }
  return [...totals.values()].sort((a, b) => b.clicks - a.clicks).slice(0, 20);
}

export async function changeKeywords(
  target: AdsTarget & { input: ChangeKeywordsInput },
  deps: AdsDeps = {},
): Promise<void> {
  const { account, input } = target;
  const { customerId } = account;
  const ask = await adsAsk(target, account.managerId, deps);
  const { campaign } = await campaignNow(ask, customerId, input.campaignId);
  if (campaign.advertisingChannelType !== "SEARCH") {
    throw new GoogleAccessError("Only a search campaign has keywords here.");
  }
  // What is removed must be this campaign's, whatever the page says.
  const own = new Set(
    (
      await readCampaignDetail(
        { ...target, campaignId: input.campaignId },
        deps,
      )
    ).keywords.map(({ resource }) => resource),
  );
  if (input.remove.some((resource) => !own.has(resource))) {
    throw new GoogleAccessError("A keyword was removed already. Look again.");
  }
  let adGroup = "";
  if (input.add.length) {
    const [group] = await rows(
      ask,
      customerId,
      z.object({ adGroup: z.object({ resourceName: z.string() }) }),
      `SELECT ad_group.resource_name FROM ad_group WHERE campaign.id = ${input.campaignId} AND ad_group.status = 'ENABLED' ORDER BY ad_group.id LIMIT 1`,
    );
    if (!group) {
      throw new GoogleAccessError("This campaign has no active ad group.");
    }
    adGroup = group.adGroup.resourceName;
  }
  const operations: AdsOperation[] = [
    ...input.remove.map((resource) => ({
      [resource.includes("/adGroupCriteria/")
        ? "adGroupCriterionOperation"
        : "campaignCriterionOperation"]: { remove: resource },
    })),
    ...input.add.map((keyword) => addKeyword(adGroup, keyword)),
    ...input.addNegatives.map((keyword) =>
      addNegative(
        `customers/${customerId}/campaigns/${input.campaignId}`,
        keyword,
      ),
    ),
  ];
  if (operations.length) await mutate(ask, customerId, operations);
}

// --------------------------------------------------------- Places and words

export async function findPlaces(
  access: AdsTarget & { text: string },
  deps: AdsDeps = {},
): Promise<AdsPlace[]> {
  const ask = await adsAsk(access, access.account.managerId, deps);
  const { geoTargetConstantSuggestions } = await ask(
    "geoTargetConstants:suggest",
    z.object({
      geoTargetConstantSuggestions: z
        .array(
          z.object({
            geoTargetConstant: z.object({
              id: z.string(),
              canonicalName: z.string().default(""),
              targetType: z.string().default(""),
              status: z.string().optional(),
            }),
          }),
        )
        .default([]),
    }),
    {
      locale: /[\u3400-\u9FFF]/.test(access.text) ? "zh_TW" : "en",
      locationNames: { names: [access.text] },
    },
  );
  return geoTargetConstantSuggestions
    .filter(
      ({ geoTargetConstant }) => geoTargetConstant.status !== "REMOVAL_PLANNED",
    )
    .slice(0, 10)
    .map(({ geoTargetConstant: { id, canonicalName, targetType } }) => ({
      id,
      name: canonicalName,
      kind: targetType,
    }));
}

const optionalNumber = z.coerce.number().optional();

/** Needs the Cloud project's Basic access, which Google's refusal says. */
export async function keywordIdeas(
  target: AdsTarget & {
    seeds: string[];
    locations: string[];
    language: string | null;
  },
  deps: AdsDeps = {},
): Promise<KeywordIdea[]> {
  const ask = await adsAsk(target, target.account.managerId, deps);
  const { results } = await ask(
    `customers/${target.account.customerId}:generateKeywordIdeas`,
    z.object({
      results: z
        .array(
          z.object({
            text: z.string(),
            keywordIdeaMetrics: z
              .object({
                avgMonthlySearches: optionalNumber,
                competition: z.string().optional(),
                lowTopOfPageBidMicros: optionalNumber,
                highTopOfPageBidMicros: optionalNumber,
              })
              .default({}),
          }),
        )
        .default([]),
    }),
    {
      keywordSeed: { keywords: target.seeds },
      geoTargetConstants: target.locations.map(
        (place) => `geoTargetConstants/${place}`,
      ),
      ...(target.language
        ? { language: `languageConstants/${target.language}` }
        : {}),
      keywordPlanNetwork: "GOOGLE_SEARCH",
      pageSize: 30,
    },
  );
  return results.map(({ text, keywordIdeaMetrics: metrics }) => ({
    text,
    monthlySearches: metrics.avgMonthlySearches ?? null,
    competition: metrics.competition ?? null,
    lowBidMicros: metrics.lowTopOfPageBidMicros ?? null,
    highBidMicros: metrics.highTopOfPageBidMicros ?? null,
  }));
}

// -------------------------------------------------------------- Conversions

/** Key events of Google Analytics, which it offers to a linked account. */
const FROM_ANALYTICS = [
  "GOOGLE_ANALYTICS_4_CUSTOM",
  "GOOGLE_ANALYTICS_4_PURCHASE",
  "GOOGLE_ANALYTICS_4_GENERATE_LEAD",
  "GOOGLE_ANALYTICS_4_QUALIFY_LEAD",
  "GOOGLE_ANALYTICS_4_CLOSE_CONVERT_LEAD",
];

async function conversionsOf(
  ask: Ask,
  customerId: string,
): Promise<AdsConversions> {
  const [customers, actions] = await Promise.all([
    rows(
      ask,
      customerId,
      customerRow,
      "SELECT customer.conversion_tracking_setting.google_ads_conversion_customer FROM customer",
    ),
    rows(
      ask,
      customerId,
      z.object({
        conversionAction: z.object({
          id: z.string(),
          name: z.string(),
          status: z.string(),
          primaryForGoal: z.boolean().default(false),
        }),
      }),
      `SELECT conversion_action.id, conversion_action.name, conversion_action.status, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.status != 'REMOVED' AND conversion_action.type IN (${FROM_ANALYTICS.map((type) => `'${type}'`).join(", ")})`,
    ),
  ]);
  const keeper =
    customers[0]?.customer.conversionTrackingSetting
      .googleAdsConversionCustomer;
  return {
    own: !keeper || keeper === `customers/${customerId}`,
    actions: actions.map(({ conversionAction: action }) => ({
      id: action.id,
      name: action.name,
      counted: action.status === "ENABLED",
      primary: action.primaryForGoal,
    })),
  };
}

export async function readConversions(
  target: AdsTarget,
  deps: AdsDeps = {},
): Promise<AdsConversions> {
  const ask = await adsAsk(target, target.account.managerId, deps);
  return conversionsOf(ask, target.account.customerId);
}

export async function countConversion(
  target: AdsTarget & { conversionId: string; use: "primary" | "secondary" },
  deps: AdsDeps = {},
): Promise<void> {
  const { customerId, managerId } = target.account;
  const ask = await adsAsk(target, managerId, deps);
  const { own, actions } = await conversionsOf(ask, customerId);
  if (!own) {
    throw new GoogleAccessError(
      "A manager account keeps this account's conversions. Change them there.",
    );
  }
  if (!actions.some(({ id }) => id === target.conversionId)) {
    throw new GoogleAccessError("This key event is not offered any more.");
  }
  await ask(`customers/${customerId}/conversionActions:mutate`, z.unknown(), {
    operations: [
      {
        update: {
          resourceName: `customers/${customerId}/conversionActions/${target.conversionId}`,
          status: "ENABLED",
          primaryForGoal: target.use === "primary",
        },
        updateMask: "status,primaryForGoal",
      },
    ],
  });
}

/** Adds the click's id to the address, which ties a visit to its ad. */
export async function turnOnAutoTagging(
  target: AdsTarget,
  deps: AdsDeps = {},
): Promise<void> {
  const { customerId, managerId } = target.account;
  const ask = await adsAsk(target, managerId, deps);
  await ask(`customers/${customerId}:mutate`, z.unknown(), {
    operation: {
      update: {
        resourceName: `customers/${customerId}`,
        autoTaggingEnabled: true,
      },
      updateMask: "autoTaggingEnabled",
    },
  });
}
