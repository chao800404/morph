import {
  toMicros,
  type AdKeyword,
  type CreateCampaignInput,
} from "./google-ads";

/**
 * A new campaign as the operations of one Google Ads request, which makes all
 * of it or nothing. Ids below zero stand for what the same request creates.
 *
 * It is always paused: only an administrator who has seen the budget starts it.
 */

type Json = Record<string, unknown>;
export type AdsOperation = Json;

/** Ends the name, so a form that is sent again finds what it made. */
export const campaignMark = (input: { operation: string }): string =>
  `(${input.operation.slice(0, 8)})`;

/** Google refuses a second campaign of the same name. */
export const campaignName = (input: {
  name: string;
  operation: string;
}): string => `${input.name} ${campaignMark(input)}`;

export function campaignOperations(input: CreateCampaignInput): AdsOperation[] {
  const root = `customers/${input.customerId}`;
  const name = campaignName(input);
  const budget = `${root}/campaignBudgets/-1`;
  const campaign = `${root}/campaigns/-2`;
  const adGroup = `${root}/adGroups/-3`;
  const assetGroup = `${root}/assetGroups/-4`;
  const operations: AdsOperation[] = [];
  const create = (kind: string, value: Json) =>
    operations.push({ [`${kind}Operation`]: { create: value } });

  // An asset, before what uses it. Its name tells it from others' in Google Ads.
  let assets = 0;
  const asset = (value: Json): string => {
    assets += 1;
    const resourceName = `${root}/assets/${-10 - assets}`;
    create("asset", { resourceName, ...value });
    return resourceName;
  };
  const picture = (data: string) =>
    asset({ name: `${name} ${assets + 1}`, imageAsset: { data } });
  const video = (youtubeVideoId: string) =>
    asset({
      name: `${name} ${assets + 1}`,
      youtubeVideoAsset: { youtubeVideoId },
    });
  const used = (resource: string) => ({ asset: resource });
  const texts = (values: readonly string[]) => values.map((text) => ({ text }));

  create("campaignBudget", {
    resourceName: budget,
    name,
    amountMicros: toMicros(input.dailyBudget),
    deliveryMethod: "STANDARD",
    // Its own: a shared one would change what other campaigns spend.
    explicitlyShared: false,
  });
  create("campaign", {
    resourceName: campaign,
    name,
    status: "PAUSED",
    campaignBudget: budget,
    advertisingChannelType: input.type,
    containsEuPoliticalAdvertising: input.euPolitical
      ? "CONTAINS_EU_POLITICAL_ADVERTISING"
      : "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    ...("bidding" in input && input.bidding === "conversions"
      ? { maximizeConversions: {} }
      : input.type === "PERFORMANCE_MAX"
        ? { maximizeConversions: {} }
        : { targetSpend: {} }),
    ...ofType(input),
  });

  // Demand Gen is aimed by its ad group, the others by the campaign.
  const byGroup = input.type === "DEMAND_GEN";
  if (input.type !== "PERFORMANCE_MAX") {
    create("adGroup", {
      resourceName: adGroup,
      name,
      campaign,
      status: "ENABLED",
      ...(input.type === "SEARCH"
        ? { type: "SEARCH_STANDARD" }
        : input.type === "DISPLAY"
          ? { type: "DISPLAY_STANDARD" }
          : input.type === "SHOPPING"
            ? { type: "SHOPPING_PRODUCT_ADS" }
            : {}),
    });
  }
  const aim = (criterion: Json) =>
    byGroup
      ? create("adGroupCriterion", { adGroup, ...criterion })
      : create("campaignCriterion", { campaign, ...criterion });
  for (const place of input.locations) {
    aim({ location: { geoTargetConstant: `geoTargetConstants/${place}` } });
  }
  // Google reads a search ad's language from the ad and its page.
  const languages = input.type === "SEARCH" ? [] : input.languages;
  for (const language of languages) {
    aim({ language: { languageConstant: `languageConstants/${language}` } });
  }

  const ad = (value: Json) =>
    create("adGroupAd", { adGroup, status: "ENABLED", ad: value });
  switch (input.type) {
    case "SEARCH":
      operations.push(
        ...input.keywords.map((keyword) => addKeyword(adGroup, keyword)),
        ...input.negatives.map((keyword) => addNegative(campaign, keyword)),
      );
      ad({
        finalUrls: [input.url],
        responsiveSearchAd: {
          headlines: texts(input.headlines),
          descriptions: texts(input.descriptions),
        },
      });
      break;
    case "DISPLAY":
      operations.push(
        ...input.keywords.map((keyword) => addKeyword(adGroup, keyword)),
      );
      ad({
        finalUrls: [input.url],
        responsiveDisplayAd: {
          headlines: texts(input.headlines),
          longHeadline: { text: input.longHeadline },
          descriptions: texts(input.descriptions),
          businessName: input.businessName,
          marketingImages: input.pictures.landscape.map(picture).map(used),
          squareMarketingImages: input.pictures.square.map(picture).map(used),
          squareLogoImages: [input.pictures.logo!].map(picture).map(used),
        },
      });
      break;
    case "DEMAND_GEN": {
      const logoImages = [input.pictures.logo!].map(picture).map(used);
      const said = {
        headlines: texts(input.headlines),
        descriptions: texts(input.descriptions),
        logoImages,
      };
      ad({
        name,
        finalUrls: [input.url],
        ...(input.video
          ? {
              demandGenVideoResponsiveAd: {
                ...said,
                longHeadlines: texts([input.longHeadline]),
                businessName: { text: input.businessName },
                videos: [used(video(input.video))],
              },
            }
          : {
              demandGenMultiAssetAd: {
                ...said,
                businessName: input.businessName,
                marketingImages: input.pictures.landscape
                  .map(picture)
                  .map(used),
                squareMarketingImages: input.pictures.square
                  .map(picture)
                  .map(used),
              },
            }),
      });
      break;
    }
    case "PERFORMANCE_MAX": {
      const text = (value: string) => asset({ textAsset: { text: value } });
      const parts: [string, string][] = [
        ...input.headlines.map((one): [string, string] => [
          "HEADLINE",
          text(one),
        ]),
        ["LONG_HEADLINE", text(input.longHeadline)],
        ...input.descriptions.map((one): [string, string] => [
          "DESCRIPTION",
          text(one),
        ]),
        ...input.pictures.landscape.map((one): [string, string] => [
          "MARKETING_IMAGE",
          picture(one),
        ]),
        ...input.pictures.square.map((one): [string, string] => [
          "SQUARE_MARKETING_IMAGE",
          picture(one),
        ]),
        ...(input.video
          ? [["YOUTUBE_VIDEO", video(input.video)] as [string, string]]
          : []),
      ];
      // The brand belongs to the campaign, not to one group of its assets.
      for (const [fieldType, resource] of [
        ["BUSINESS_NAME", text(input.businessName)],
        ["LOGO", picture(input.pictures.logo!)],
      ]) {
        create("campaignAsset", { campaign, asset: resource, fieldType });
      }
      create("assetGroup", {
        resourceName: assetGroup,
        name,
        campaign,
        status: "ENABLED",
        finalUrls: [input.url],
      });
      for (const [fieldType, resource] of parts) {
        create("assetGroupAsset", { assetGroup, asset: resource, fieldType });
      }
      for (const theme of input.themes) {
        create("assetGroupSignal", {
          assetGroup,
          searchTheme: { text: theme },
        });
      }
      break;
    }
    case "SHOPPING":
      // One listing group that holds every product.
      create("adGroupCriterion", {
        adGroup,
        status: "ENABLED",
        listingGroup: { type: "UNIT" },
      });
      ad({ shoppingProductAd: {} });
      break;
  }
  return operations;
}

function ofType(input: CreateCampaignInput): Json {
  // People who are in the place, not those who only read about it.
  const geoTargetTypeSetting = { positiveGeoTargetType: "PRESENCE" };
  switch (input.type) {
    case "SEARCH":
      return {
        geoTargetTypeSetting,
        networkSettings: {
          targetGoogleSearch: true,
          targetSearchNetwork: false,
          targetContentNetwork: false,
        },
      };
    case "PERFORMANCE_MAX":
      return {
        geoTargetTypeSetting,
        brandGuidelinesEnabled: true,
        // Only the page and the words the administrator gave.
        assetAutomationSettings: [
          "TEXT_ASSET_AUTOMATION",
          "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION",
        ].map((assetAutomationType) => ({
          assetAutomationType,
          assetAutomationStatus: "OPTED_OUT",
        })),
      };
    case "SHOPPING":
      return {
        geoTargetTypeSetting,
        shoppingSetting: { merchantId: input.merchantId, campaignPriority: 0 },
      };
    case "DISPLAY":
      return { geoTargetTypeSetting };
    case "DEMAND_GEN":
      return {};
  }
}

const words = ({ text, match }: AdKeyword) => ({ text, matchType: match });

export const addKeyword = (
  adGroup: string,
  keyword: AdKeyword,
): AdsOperation => ({
  adGroupCriterionOperation: {
    create: { adGroup, status: "ENABLED", keyword: words(keyword) },
  },
});

export const addNegative = (
  campaign: string,
  keyword: AdKeyword,
): AdsOperation => ({
  campaignCriterionOperation: {
    create: { campaign, negative: true, keyword: words(keyword) },
  },
});
