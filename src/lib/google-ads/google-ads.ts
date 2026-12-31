import { z } from "zod";

/**
 * Marketing > Google Ads: what is asked for and what is answered. Google Ads
 * itself holds the campaigns; Morph keeps no copy. Client-safe.
 */

/** Days the figures cover. */
export const ADS_DAYS = 30;
/** Google charges no more than this many daily budgets in a month. */
export const MONTH_OF_BUDGETS = 30.4;
export const MICROS = 1_000_000;

/** What Morph can create. A plain video campaign can only be read. */
export const AD_TYPES = [
  "SEARCH",
  "DISPLAY",
  "DEMAND_GEN",
  "PERFORMANCE_MAX",
  "SHOPPING",
] as const;
export type AdType = (typeof AD_TYPES)[number];

/** Google counts a full-width character, such as 廣, as two. */
export const adTextWidth = (text: string): number => {
  let width = 0;
  for (const character of text) {
    width +=
      /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(
        character,
      ) || character.codePointAt(0)! > 0xffff
        ? 2
        : 1;
  }
  return width;
};

const adText = (limit: number, what: string) =>
  z
    .string()
    .trim()
    .min(1, `Enter ${what}`)
    .refine(
      (text) => adTextWidth(text) <= limit,
      `${what} is over ${limit} characters (full-width ones count as two)`,
    );

const adTexts = (limit: number, what: string, least: number, most: number) =>
  z
    .array(adText(limit, what))
    .min(least, `Enter at least ${least} of ${what}`)
    .max(most, `Use at most ${most} of ${what}`)
    .refine(
      (texts) =>
        new Set(texts.map((text) => text.toLowerCase())).size === texts.length,
      `Two of ${what} are the same`,
    );

const id = z.string().regex(/^\d{1,20}$/);
const webAddress = z
  .url({
    protocol: /^https$/,
    error: "Use an address that starts with https://",
  })
  .max(2048);

export const keywordSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Enter a keyword")
    .max(80, "A keyword has at most 80 characters")
    .refine(
      (text) => text.split(/\s+/).length <= 10,
      "A keyword has at most 10 words",
    )
    .refine(
      (text) => !/[!@%,*^(){}~`<>?\\|[\]"]/.test(text),
      "A keyword cannot have symbols such as ! @ % , *",
    ),
  match: z.enum(["EXACT", "PHRASE", "BROAD"]),
});
export type AdKeyword = z.infer<typeof keywordSchema>;

/** A picture already cut to the shape Google wants, as base64. */
const MAX_IMAGE = 5 * 1024 * 1024;
const pictureSchema = z
  .string()
  .min(1)
  .max(Math.ceil(MAX_IMAGE / 3) * 4, "A picture is over 5 MB")
  .regex(/^(?:\/9j\/|iVBORw0KGgo)[A-Za-z0-9+/]+={0,2}$/, "Use a JPEG or PNG");

const picturesSchema = z.object({
  /** 1.91:1 */
  landscape: z.array(pictureSchema).max(5),
  /** 1:1 */
  square: z.array(pictureSchema).max(5),
  /** 1:1 */
  logo: pictureSchema.nullable(),
});
export type AdPictures = z.infer<typeof picturesSchema>;

/** The id in a YouTube address, or an id by itself. */
export function youtubeId(text: string): string | null {
  const given = text.trim();
  if (/^[\w-]{11}$/.test(given)) return given;
  try {
    const url = new URL(given);
    const host = url.hostname.replace(/^(?:www|m)\./, "");
    const found =
      host === "youtu.be"
        ? url.pathname.split("/")[1]
        : host === "youtube.com"
          ? (url.searchParams.get("v") ??
            /^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[1])
          : null;
    return found && /^[\w-]{11}$/.test(found) ? found : null;
  } catch {
    return null;
  }
}

const common = {
  /** One per form: a request that is sent twice cannot make two campaigns. */
  operation: z.uuid(),
  /** The account the form was shown for. */
  customerId: id,
  name: z.string().trim().min(1, "Enter a name").max(100),
  /** In the account's currency. */
  dailyBudget: z
    .number({ error: "Enter a daily budget" })
    .positive("Enter a daily budget")
    .max(1_000_000, "That budget is too high to set here")
    .multipleOf(0.01, "Use at most two decimals"),
  /** Without one, Google shows the ads everywhere. */
  locations: z
    .array(id)
    .min(1, "Choose at least one place to show the ads")
    .max(50),
  languages: z.array(id).max(20),
  /** Declared by the advertiser, as Google requires; never assumed. */
  euPolitical: z.boolean({
    error: "Say whether these are political ads for the EU",
  }),
};
const bidding = z.enum(["clicks", "conversions"]);
const keywords = z.array(keywordSchema).max(100);
const shown = { landscape: true, square: true, logo: true } as const;
const allPictures = picturesSchema.required(shown).superRefine((given, ctx) => {
  if (given.landscape.length === 0 || given.square.length === 0) {
    ctx.addIssue({ code: "custom", message: "Choose at least one picture" });
  }
  if (!given.logo) ctx.addIssue({ code: "custom", message: "Choose a logo" });
});
const businessName = adText(25, "the business name");

export const createCampaignInputSchema = z.discriminatedUnion("type", [
  z.object({
    ...common,
    type: z.literal("SEARCH"),
    bidding,
    url: webAddress,
    keywords: keywords.min(1, "Enter at least one keyword"),
    negatives: keywords,
    headlines: adTexts(30, "the headlines", 3, 15),
    descriptions: adTexts(90, "the descriptions", 2, 4),
  }),
  z.object({
    ...common,
    type: z.literal("DISPLAY"),
    bidding,
    url: webAddress,
    keywords,
    headlines: adTexts(30, "the headlines", 1, 5),
    longHeadline: adText(90, "the long headline"),
    descriptions: adTexts(90, "the descriptions", 1, 5),
    businessName,
    pictures: allPictures,
  }),
  z
    .object({
      ...common,
      type: z.literal("DEMAND_GEN"),
      bidding,
      url: webAddress,
      headlines: adTexts(40, "the headlines", 1, 5),
      longHeadline: adText(90, "the long headline"),
      descriptions: adTexts(90, "the descriptions", 1, 5),
      businessName,
      pictures: picturesSchema,
      /** With one, the ad is the video; else it is the pictures. */
      video: z
        .string()
        .regex(/^[\w-]{11}$/, "Use a YouTube address")
        .nullable(),
    })
    .superRefine(({ pictures, video }, ctx) => {
      const fail = (message: string) =>
        ctx.addIssue({ code: "custom", message });
      if (!pictures.logo) fail("Choose a logo");
      if (!video && !(pictures.landscape.length && pictures.square.length)) {
        fail("Choose at least one picture, or a YouTube video");
      }
    }),
  z.object({
    ...common,
    type: z.literal("PERFORMANCE_MAX"),
    url: webAddress,
    headlines: adTexts(30, "the headlines", 3, 15),
    longHeadline: adText(90, "the long headline"),
    descriptions: adTexts(90, "the descriptions", 2, 5),
    businessName,
    pictures: allPictures,
    video: z
      .string()
      .regex(/^[\w-]{11}$/, "Use a YouTube address")
      .nullable(),
    /** What the customers search for. */
    themes: z.array(z.string().trim().min(1).max(80)).max(25),
  }),
  z.object({
    ...common,
    type: z.literal("SHOPPING"),
    merchantId: id,
  }),
]);
export type CreateCampaignInput = z.infer<typeof createCampaignInputSchema>;

export const chooseAdsAccountInputSchema = z.object({ customerId: id });

const campaignRef = { customerId: id, campaignId: id };
export const adsCampaignInputSchema = z.object(campaignRef);

export const changeCampaignInputSchema = z.discriminatedUnion("change", [
  z.object({ ...campaignRef, change: z.literal("pause") }),
  z.object({ ...campaignRef, change: z.literal("remove") }),
  z.object({
    ...campaignRef,
    change: z.literal("enable"),
    /** The budget that was shown when it was agreed to. */
    seenBudgetMicros: id,
  }),
  z.object({
    ...campaignRef,
    change: z.literal("budget"),
    seenBudgetMicros: id,
    dailyBudget: common.dailyBudget,
  }),
]);
export type ChangeCampaignInput = z.infer<typeof changeCampaignInputSchema>;

export const changeKeywordsInputSchema = z.object({
  ...campaignRef,
  add: keywords,
  /** Never shown for these. */
  addNegatives: keywords,
  /** Resource names this account's keywords have. */
  remove: z
    .array(
      z
        .string()
        .regex(
          /^customers\/\d+\/(?:adGroupCriteria|campaignCriteria)\/\d+~\d+$/,
        ),
    )
    .max(100),
});
export type ChangeKeywordsInput = z.infer<typeof changeKeywordsInputSchema>;

export const findPlacesInputSchema = z.object({
  text: z.string().trim().min(2).max(80),
});
export const keywordIdeasInputSchema = z.object({
  customerId: id,
  seeds: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
  locations: z.array(id).max(10),
  language: id.nullable(),
});
export const linkAnalyticsInputSchema = z.object({
  customerId: id,
  property: z.string().regex(/^properties\/\d+$/),
});
export const countConversionInputSchema = z.object({
  customerId: id,
  conversionId: id,
  /** Whether Google bids for it; counted without it otherwise. */
  use: z.enum(["primary", "secondary"]),
});

export type AdsAccount = Readonly<{
  customerId: string;
  /** The manager account it is reached through. */
  managerId: string | null;
  name: string;
  currency: string;
}>;

export type AdsFigures = Readonly<{
  impressions: number;
  clicks: number;
  costMicros: number;
  conversions: number;
}>;

export type AdsCampaign = AdsFigures &
  Readonly<{
    id: string;
    name: string;
    type: string;
    status: "ENABLED" | "PAUSED";
    /** Google's own word for whether it is shown, and why not. */
    serving: string;
    reasons: readonly string[];
    /** Null when it is not a daily budget of its own. */
    budgetMicros: string | null;
  }>;

export type AdsOverview = Readonly<{
  account: AdsAccount & { testAccount: boolean; autoTagging: boolean };
  campaigns: readonly AdsCampaign[];
  fetchedAt: string;
}>;

export type AdsAnswer = Readonly<{
  /** Whether a Google account is connected at all. */
  connected: boolean;
  /** Whether it let Morph manage ads. */
  allowed: boolean;
  chosen: AdsAccount | null;
  /** To choose from, while none is chosen. */
  accounts: readonly AdsAccount[];
  overview: AdsOverview | null;
  /** The site's own address, which the ads go to. */
  siteUrl: string | null;
  merchantId: string | null;
  problem: string | null;
}>;

export type AdsCampaignDetail = Readonly<{
  /** Names of places; empty when it is shown everywhere. */
  places: readonly string[];
  keywords: readonly (AdsFigures &
    AdKeyword & { resource: string; negative: boolean })[];
  /** What people searched for. */
  searches: readonly (AdsFigures & { text: string })[];
  ads: readonly Readonly<{
    id: string;
    /** Google's review: APPROVED, DISAPPROVED… */
    approval: string;
    topics: readonly string[];
  }>[];
}>;

export type AdsConversion = Readonly<{
  id: string;
  name: string;
  counted: boolean;
  primary: boolean;
}>;
export type AdsConversions = Readonly<{
  /** False when a manager account keeps them. */
  own: boolean;
  actions: readonly AdsConversion[];
}>;

export type AdsPlace = Readonly<{ id: string; name: string; kind: string }>;
export type KeywordIdea = Readonly<{
  text: string;
  monthlySearches: number | null;
  competition: string | null;
  lowBidMicros: number | null;
  highBidMicros: number | null;
}>;

/** Google's ids of the languages offered; none is every language. */
export const AD_LANGUAGES = [
  { id: "1018", name: "Chinese (Traditional)" },
  { id: "1017", name: "Chinese (Simplified)" },
  { id: "1000", name: "English" },
  { id: "1005", name: "Japanese" },
  { id: "1012", name: "Korean" },
  { id: "1003", name: "Spanish" },
  { id: "1002", name: "French" },
  { id: "1001", name: "German" },
  { id: "1044", name: "Thai" },
  { id: "1040", name: "Vietnamese" },
] as const;

/** Money as whole millionths, without the rounding of a multiplication. */
export const toMicros = (amount: number): string =>
  String(Math.round(amount * 100) * (MICROS / 100));

export const formatMicros = (
  micros: number | string,
  currency: string,
): string =>
  new Intl.NumberFormat(undefined, { style: "currency", currency }).format(
    Number(micros) / MICROS,
  );
