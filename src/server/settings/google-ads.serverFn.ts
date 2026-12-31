import { fail, ok, parseInput } from "@/lib/db/server-result";
import {
  changeCampaignInputSchema,
  changeKeywordsInputSchema,
  adsCampaignInputSchema,
  chooseAdsAccountInputSchema,
  countConversionInputSchema,
  createCampaignInputSchema,
  findPlacesInputSchema,
  keywordIdeasInputSchema,
  linkAnalyticsInputSchema,
  type AdsAnswer,
} from "@/lib/google-ads/google-ads";
import {
  changeCampaign,
  changeKeywords,
  countConversion,
  createCampaign,
  findPlaces,
  keywordIdeas,
  readAdsAccounts,
  readAdsOverview,
  readCampaignDetail,
  readConversions,
  turnOnAutoTagging,
  type AdsTarget,
} from "@/lib/google-ads/google-ads.server";
import {
  saveFeedInputSchema,
  syncProductsInputSchema,
  type FeedAnswer,
} from "@/lib/google-ads/google-merchant";
import {
  cleanProducts,
  prepareFeed,
  readMerchantAccounts,
  sendProducts,
} from "@/lib/google-ads/google-merchant.server";
import {
  changeGoogleConnection,
  readGoogleConnection,
  type GoogleConnection,
} from "@/lib/google-insights/google-connection.server";
import { GoogleAccessError } from "@/lib/google-insights/google-oauth.server";
import { linkGoogleAds } from "@/lib/google-insights/google-streams.server";
import { storeContextDal } from "@/lib/storefront/dal/store-context.dal";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import {
  StorefrontSecretConflictError,
  StorefrontSecretLimitError,
} from "@/lib/storefront/secrets/secret-errors";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  commerceAdminMiddleware,
  secretsAdminMiddleware,
} from "../middleware/auth.middleware";

/**
 * Marketing > Google Ads. Whatever changes something at Google needs the same
 * right as the saved connection does, and names the account the page showed:
 * one chosen since then refuses it.
 */

function refusal(error: unknown, message: string) {
  if (error instanceof GoogleAccessError) {
    return fail(error.message, { error: "GOOGLE_REFUSED" });
  }
  if (
    error instanceof StorefrontSecretConflictError ||
    error instanceof StorefrontSecretLimitError
  ) {
    return fail(error.message, { error: error.code });
  }
  // It may be raised beside a token: only its name is logged.
  console.error(
    "Google Ads error:",
    error instanceof Error ? error.name : "unknown error",
  );
  return fail(message, { error: "FAILED" });
}
const NO_ANSWER = "Google did not answer. Try again later.";

type Connected = GoogleConnection & {
  account: NonNullable<GoogleConnection["account"]>;
};
async function connected(): Promise<{
  site: { id: string; domain: string | null; activeThemeId: string | null };
  connection: Connected;
}> {
  const site = await storefrontDal.findActive();
  const connection = site && (await readGoogleConnection(site.id));
  if (!site || !connection?.account) {
    throw new GoogleAccessError("Connect Google first.");
  }
  return {
    site: {
      id: site.id,
      domain: site.domain ?? null,
      activeThemeId: site.activeThemeId ?? null,
    },
    connection: { ...connection, account: connection.account },
  };
}

const access = (connection: Connected) => ({
  client: connection,
  refreshToken: connection.account.refreshToken,
});

/** The chosen account, when it is still the one the page was shown for. */
async function chosen(customerId?: string): Promise<AdsTarget> {
  const { connection } = await connected();
  if (!connection.ads) {
    throw new GoogleAccessError("Choose a Google Ads account first.");
  }
  if (customerId && connection.ads.customerId !== customerId) {
    throw new GoogleAccessError(
      "Another Google Ads account was chosen meanwhile, so nothing was done. Reload the page.",
    );
  }
  return { ...access(connection), account: connection.ads };
}

const urlOf = (domain: string | null) => (domain ? `https://${domain}` : null);

export const getGoogleAds = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(z.object({ refresh: z.boolean().default(false) }), data ?? {}),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const site = await storefrontDal.findActive();
      const connection = site && (await readGoogleConnection(site.id));
      const account = connection?.account ?? null;
      const answer = {
        connected: account !== null,
        allowed: account?.canAdvertise === true,
        chosen: connection?.ads ?? null,
        siteUrl: urlOf(site?.domain ?? null),
        merchantId: connection?.feed?.accountId ?? null,
        accounts: [],
        overview: null,
        problem: null,
      } satisfies AdsAnswer;
      if (!connection || !account || !answer.allowed) {
        return ok("Google Ads fetched", answer as AdsAnswer);
      }
      const asked = { client: connection, refreshToken: account.refreshToken };
      try {
        const found: Partial<AdsAnswer> = connection.ads
          ? {
              overview: await readAdsOverview({
                ...asked,
                account: connection.ads,
                refresh: input.data.refresh,
              }),
            }
          : { accounts: await readAdsAccounts(asked) };
        return ok("Google Ads fetched", { ...answer, ...found } as AdsAnswer);
      } catch (error) {
        return ok("Google Ads fetched", {
          ...answer,
          problem: refusal(error, NO_ANSWER).message,
        } as AdsAnswer);
      }
    } catch (error) {
      return refusal(error, "Could not read the connection. Try again later.");
    }
  });

export const getAdsAccounts = createServerFn({ method: "POST" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      const { connection } = await connected();
      return ok("Accounts fetched", await readAdsAccounts(access(connection)));
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const chooseAdsAccount = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(chooseAdsAccountInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const { site, connection } = await connected();
      // Its manager and currency are Google's to say, not the page's.
      const account = (await readAdsAccounts(access(connection))).find(
        ({ customerId }) => customerId === input.data.customerId,
      );
      if (!account) {
        return fail("The connected account cannot use that one.", {
          error: "NOT_FOUND",
        });
      }
      await changeGoogleConnection(
        { storefrontId: site.id, actorId: context.user.id },
        (current) => {
          if (
            current?.account?.refreshToken !== connection.account.refreshToken
          )
            throw new GoogleAccessError(
              "Google was connected again meanwhile. Choose once more.",
            );
          return { ...current, ads: account };
        },
      );
      return ok("Account chosen", {});
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const createAdsCampaign = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(createCampaignInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      return ok(
        "Campaign created",
        await createCampaign({ ...target, input: input.data }),
      );
    } catch (error) {
      return refusal(
        error,
        "Google did not answer. Send it again: it cannot be made twice.",
      );
    }
  });

export const changeAdsCampaign = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(changeCampaignInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      await changeCampaign({ ...target, input: input.data });
      return ok("Campaign changed", {});
    } catch (error) {
      return refusal(
        error,
        "Google did not answer, so it may or may not be changed. Check again.",
      );
    }
  });

export const getAdsCampaign = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(adsCampaignInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      return ok(
        "Campaign fetched",
        await readCampaignDetail({
          ...target,
          campaignId: input.data.campaignId,
        }),
      );
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const changeAdsKeywords = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(changeKeywordsInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      await changeKeywords({ ...target, input: input.data });
      return ok("Keywords changed", {});
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const findAdsPlaces = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(findPlacesInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen();
      return ok(
        "Places found",
        await findPlaces({ ...target, text: input.data.text }),
      );
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const getKeywordIdeas = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(keywordIdeasInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      return ok(
        "Ideas fetched",
        await keywordIdeas({ ...target, ...input.data }),
      );
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const getAdsConversions = createServerFn({ method: "POST" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      return ok("Conversions fetched", await readConversions(await chosen()));
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

/** Ties the Analytics property to the ad account, and visits to their ads. */
export const linkAnalyticsToAds = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(linkAnalyticsInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      await linkGoogleAds({ ...target, ...input.data });
      await turnOnAutoTagging(target);
      return ok("Analytics linked", {});
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const countAdsConversion = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(countConversionInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const target = await chosen(input.data.customerId);
      await countConversion({ ...target, ...input.data });
      return ok("Conversion changed", {});
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

// ----------------------------------------------------------------- Products

export const getProductFeed = createServerFn({ method: "POST" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      const { site, connection } = await connected();
      const { feed } = connection;
      const answer: FeedAnswer = {
        allowed: connection.account.canSell === true,
        accounts: [],
        saved: feed ?? null,
        siteUrl: urlOf(site.domain),
        problem: null,
      };
      if (!answer.allowed) return ok("Products fetched", answer);
      try {
        return ok("Products fetched", {
          ...answer,
          accounts: await readMerchantAccounts(access(connection)),
        });
      } catch (error) {
        return ok("Products fetched", {
          ...answer,
          problem: refusal(error, NO_ANSWER).message,
        });
      }
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const saveProductFeed = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(saveFeedInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const { site, connection } = await connected();
      const { hasCheckout: _, ...settings } = input.data;
      const dataSource = await prepareFeed({
        ...access(connection),
        settings,
        email: connection.account.email,
        storefrontId: site.id,
      });
      await changeGoogleConnection(
        { storefrontId: site.id, actorId: context.user.id },
        (current) => {
          if (
            current?.account?.refreshToken !== connection.account.refreshToken
          )
            throw new GoogleAccessError(
              "Google was connected again meanwhile. Save once more.",
            );
          return { ...current, feed: { ...settings, dataSource } };
        },
      );
      return ok("Products set up", {});
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });

export const syncProductsStep = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(syncProductsInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { site, connection } = await connected();
      const { feed } = connection;
      const shown = input.data.settings;
      if (
        !feed ||
        feed.accountId !== shown.accountId ||
        feed.country !== shown.country ||
        feed.language !== shown.language ||
        feed.address !== shown.address
      ) {
        throw new GoogleAccessError("The setup changed. Reload the page.");
      }
      const context =
        site.activeThemeId &&
        (await storeContextDal.resolveForTheme(site.id, site.activeThemeId));
      const siteUrl = urlOf(site.domain);
      if (!context || !siteUrl) {
        throw new GoogleAccessError("Give the site a domain first.");
      }
      const { currencyCode, regionId, salesChannelId } = context;
      if (!currencyCode || !regionId) {
        throw new GoogleAccessError(
          "Give the shop a region and currency first.",
        );
      }
      const { dataSource, ...settings } = feed;
      const common = { ...access(connection), settings, dataSource };
      const { step } = input.data;
      return ok(
        "Products sent",
        step.kind === "send"
          ? await sendProducts({
              ...common,
              page: step.page,
              shop: { siteUrl, salesChannelId, currencyCode, regionId },
            })
          : await cleanProducts({
              ...common,
              salesChannelId,
              pageToken: step.pageToken,
            }),
      );
    } catch (error) {
      return refusal(error, NO_ANSWER);
    }
  });
