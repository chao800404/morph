import { getDb } from "@/db";
import { productSalesChannels } from "@/db/link.schema";
import { products, productVariants } from "@/db/product.schema";
import { findCurrency } from "@/lib/currency/catalog";
import { DB_FANOUT_CONCURRENCY } from "@/lib/db/concurrency";
import { storeCatalogDal } from "@/lib/storefront/dal/store-catalog.dal";
import { and, eq, inArray, isNull } from "drizzle-orm";
import pLimit from "p-limit";
import { z } from "zod";
import {
  googleAsk,
  type GoogleAsk,
} from "../google-insights/google-insights.server";
import {
  GoogleAccessError,
  type GoogleClient,
} from "../google-insights/google-oauth.server";
import {
  productInput,
  PRODUCTS_PER_STEP,
  type FeedSettings,
  type MerchantAccount,
  type SyncProgress,
} from "./google-merchant";

/**
 * The Merchant API: the shop's own catalogue, as an anonymous visitor sees it,
 * in one data source of its own. Other sources of the account are not touched.
 */

const MERCHANT = "https://merchantapi.googleapis.com";
const PRODUCT = "Merchant Center";

type Access = { client: GoogleClient; refreshToken: string };
type Deps = { fetch?: typeof fetch };
export type Shop = {
  siteUrl: string;
  salesChannelId: string;
  currencyCode: string;
  regionId: string;
};

export async function readMerchantAccounts(
  access: Access,
  deps: Deps = {},
): Promise<MerchantAccount[]> {
  const ask = await googleAsk(access, deps);
  const { accounts } = await ask(
    PRODUCT,
    `${MERCHANT}/accounts/v1/accounts?pageSize=100`,
    z.object({
      accounts: z
        .array(
          z.object({
            accountId: z.string(),
            accountName: z.string().default(""),
          }),
        )
        .default([]),
    }),
  );
  return accounts.map(({ accountId, accountName }) => ({
    id: accountId,
    name: accountName || accountId,
  }));
}

/** Lets the merchant's Cloud project in, and finds or makes the source. */
export async function prepareFeed(
  args: Access & {
    settings: FeedSettings;
    email: string;
    storefrontId: string;
  },
  deps: Deps = {},
): Promise<string> {
  const { accountId, country, language } = args.settings;
  const ask = await googleAsk(args, deps);
  // Once for the project, whichever account it was done with.
  const registered = await ask(
    PRODUCT,
    `${MERCHANT}/accounts/v1/accounts:getAccountForGcpRegistration`,
    z.unknown(),
  ).then(
    () => true,
    () => false,
  );
  if (!registered) {
    await ask(
      PRODUCT,
      `${MERCHANT}/accounts/v1/accounts/${accountId}/developerRegistration:registerGcp`,
      z.unknown(),
      { developerEmail: args.email },
    );
  }
  const sources = `${MERCHANT}/datasources/v1/accounts/${accountId}/dataSources`;
  const sourceSchema = z.object({
    name: z.string(),
    displayName: z.string().default(""),
    input: z.string().optional(),
    primaryProductDataSource: z
      .object({
        feedLabel: z.string().optional(),
        contentLanguage: z.string().optional(),
      })
      .optional(),
  });
  // Its own: what this shop does not sell is taken out of it.
  const displayName = `Morph ${args.storefrontId} ${country} ${language}`;
  const { dataSources } = await ask(
    PRODUCT,
    `${sources}?pageSize=1000`,
    z.object({ dataSources: z.array(sourceSchema).default([]) }),
  );
  const own = dataSources.find(
    (source) =>
      source.displayName === displayName &&
      source.input === "API" &&
      source.primaryProductDataSource?.feedLabel === country &&
      source.primaryProductDataSource.contentLanguage === language,
  );
  if (own) return own.name;
  return (
    await ask(PRODUCT, sources, sourceSchema, {
      displayName,
      primaryProductDataSource: {
        countries: [country],
        contentLanguage: language,
        feedLabel: country,
      },
    })
  ).name;
}

export async function sendProducts(
  args: Access & {
    settings: FeedSettings;
    dataSource: string;
    shop: Shop;
    page: number;
  },
  deps: Deps = {},
): Promise<SyncProgress> {
  const { settings, shop, page } = args;
  const currency = findCurrency(shop.currencyCode);
  if (!currency) throw new GoogleAccessError("The shop's currency is unknown.");
  const listed = await storeCatalogDal.listProducts({
    salesChannelId: shop.salesChannelId,
    page,
    limit: PRODUCTS_PER_STEP,
    // By the last change, so one made meanwhile moves to the end.
    sortOrder: "asc",
  });
  const skipped: { name: string; reason: string }[] = [];
  let done = 0;
  const limit = pLimit(DB_FANOUT_CONCURRENCY);
  for (const { handle } of listed.products) {
    const product = await storeCatalogDal.findProductByHandle(
      handle,
      shop.salesChannelId,
      shop.currencyCode,
      shop.regionId,
    );
    if (!product) continue;
    // Anew for each product: one permission has one time limit.
    const ask = await googleAsk(args, deps);
    await Promise.all(
      product.variants.map((variant) =>
        limit(async () => {
          const made = productInput({
            settings,
            siteUrl: shop.siteUrl,
            decimalDigits: currency.decimalDigits,
            product: { ...product, several: product.variants.length > 1 },
            variant,
          });
          if ("reason" in made) {
            skipped.push({
              name: `${product.title} ${variant.title}`.trim(),
              reason: made.reason,
            });
            // Sent before it lost that, perhaps.
            await takeAway(ask, args.dataSource, settings, variant.id);
            return;
          }
          await ask(
            PRODUCT,
            `${MERCHANT}/products/v1/accounts/${settings.accountId}/productInputs:insert?dataSource=${encodeURIComponent(args.dataSource)}`,
            z.unknown(),
            made.input,
          );
          done += 1;
        }),
      ),
    );
  }
  return {
    done,
    skipped,
    next:
      page * PRODUCTS_PER_STEP < listed.total
        ? { kind: "send", page: page + 1 }
        : { kind: "clean", pageToken: null },
  };
}

async function takeAway(
  ask: GoogleAsk,
  dataSource: string,
  of: { accountId: string; language: string; country: string },
  offerId: string,
): Promise<void> {
  try {
    await ask(
      PRODUCT,
      `${MERCHANT}/products/v1/accounts/${of.accountId}/productInputs/${encodeURIComponent(`${of.language}~${of.country}~${offerId}`)}?dataSource=${encodeURIComponent(dataSource)}`,
      z.unknown(),
      undefined,
      "DELETE",
    );
  } catch (error) {
    // Not there is what was wanted.
    if (!(error instanceof Error && /^answered 404\b/.test(error.message))) {
      throw error;
    }
  }
}

/** The variants of these that the shop still sells. */
async function stillSold(
  ids: readonly string[],
  salesChannelId: string,
): Promise<Set<string>> {
  const db = await getDb();
  const sold = new Set<string>();
  for (let at = 0; at < ids.length; at += 50) {
    const found = await db
      .select({ id: productVariants.id })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .innerJoin(
        productSalesChannels,
        and(
          eq(productSalesChannels.productId, products.id),
          eq(productSalesChannels.salesChannelId, salesChannelId),
        ),
      )
      .where(
        and(
          inArray(productVariants.id, ids.slice(at, at + 50)),
          isNull(productVariants.deletedAt),
          isNull(products.deletedAt),
          eq(products.status, "published"),
        ),
      );
    for (const { id } of found) sold.add(id);
  }
  return sold;
}

/** Takes what is not sold any more out of Morph's own source. */
export async function cleanProducts(
  args: Access & {
    settings: FeedSettings;
    dataSource: string;
    salesChannelId: string;
    pageToken: string | null;
  },
  deps: Deps = {},
): Promise<SyncProgress> {
  const ask: GoogleAsk = await googleAsk(args, deps);
  const { accountId } = args.settings;
  const { products: listed, nextPageToken } = await ask(
    PRODUCT,
    `${MERCHANT}/products/v1/accounts/${accountId}/products?pageSize=250${args.pageToken ? `&pageToken=${encodeURIComponent(args.pageToken)}` : ""}`,
    z.object({
      products: z
        .array(
          z.object({
            offerId: z.string(),
            contentLanguage: z.string(),
            feedLabel: z.string(),
            dataSource: z.string().default(""),
          }),
        )
        .default([]),
      nextPageToken: z.string().optional(),
    }),
  );
  const own = listed.filter(({ dataSource }) => dataSource === args.dataSource);
  const sold = await stillSold(
    own.map(({ offerId }) => offerId),
    args.salesChannelId,
  );
  const gone = own.filter(({ offerId }) => !sold.has(offerId));
  const limit = pLimit(DB_FANOUT_CONCURRENCY);
  await Promise.all(
    gone.map(({ offerId, contentLanguage, feedLabel }) =>
      limit(() =>
        takeAway(
          ask,
          args.dataSource,
          { accountId, language: contentLanguage, country: feedLabel },
          offerId,
        ),
      ),
    ),
  );
  return {
    done: gone.length,
    skipped: [],
    next: nextPageToken ? { kind: "clean", pageToken: nextPageToken } : null,
  };
}
