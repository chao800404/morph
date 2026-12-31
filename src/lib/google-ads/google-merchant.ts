import { z } from "zod";

/** Marketing > Google Ads: the shop's products at Merchant Center. Client-safe. */

export const PRODUCTS_PER_STEP = 5;

export const feedSettingsSchema = z.object({
  accountId: z.string().regex(/^\d{1,20}$/, "Choose a Merchant Center account"),
  /** Where they are sold; Google's name for the feed as well. */
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "Use a two-letter country, such as TW"),
  language: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}$/, "Use a two-letter language, such as zh"),
  /** A Theme decides its own addresses, so they are said here. */
  address: z
    .string()
    .trim()
    .max(300)
    .regex(/^\/(?!\/)\S*$/, "Start the address with /")
    .refine(
      (address) => address.includes("{handle}"),
      "The address needs {handle}",
    ),
});
export type FeedSettings = z.infer<typeof feedSettingsSchema>;

export const saveFeedInputSchema = feedSettingsSchema.extend({
  /** Google requires it of every product in stock. */
  hasCheckout: z.literal(true, {
    error: "Google accepts products only from a site where they can be bought",
  }),
});

/** Sends the products a few at a time, then takes away what is not sold. */
export const syncProductsInputSchema = z.object({
  /** What the page showed: a change made meanwhile ends the run. */
  settings: feedSettingsSchema,
  step: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("send"),
      page: z.number().int().min(1).max(10_000),
    }),
    z.object({
      kind: z.literal("clean"),
      pageToken: z.string().max(2048).nullable(),
    }),
  ]),
});

export type SyncProgress = Readonly<{
  done: number;
  /** Variants left out, and why. */
  skipped: readonly Readonly<{ name: string; reason: string }>[];
  next: z.infer<typeof syncProductsInputSchema>["step"] | null;
}>;

export type MerchantAccount = Readonly<{ id: string; name: string }>;
export type FeedAnswer = Readonly<{
  /** Whether the connected account let Morph manage products. */
  allowed: boolean;
  accounts: readonly MerchantAccount[];
  saved: FeedSettings | null;
  siteUrl: string | null;
  problem: string | null;
}>;

/** What a shop's variant is to Google, or why it cannot be one. */
export function productInput(args: {
  settings: FeedSettings;
  siteUrl: string;
  decimalDigits: number;
  product: {
    id: string;
    title: string;
    handle: string;
    description: string | null;
    thumbnailUrl: string | null;
    assets: readonly { url: string }[];
    several: boolean;
  };
  variant: {
    id: string;
    title: string;
    availableQuantity: number;
    assets: readonly { url: string }[];
    price: {
      currencyCode: string;
      amount: number;
      originalAmount: number;
    } | null;
  };
}): { input: Record<string, unknown> } | { reason: string } {
  const { settings, siteUrl, product, variant } = args;
  if (!variant.price || variant.price.amount <= 0) {
    return { reason: "No price" };
  }
  const images = [
    ...variant.assets.map(({ url }) => url),
    ...(product.thumbnailUrl ? [product.thumbnailUrl] : []),
    ...product.assets.map(({ url }) => url),
  ].map((url) => new URL(url, siteUrl).href);
  const [imageLink, ...others] = [...new Set(images)];
  if (!imageLink) return { reason: "No picture" };
  // Whole numbers only: the price is in the currency's smallest unit.
  const money = (amount: number) => ({
    amountMicros: String(amount * 10 ** (6 - args.decimalDigits)),
    currencyCode: variant.price!.currencyCode.toUpperCase(),
  });
  const { amount, originalAmount } = variant.price;
  const reduced = originalAmount > amount;
  const text = (product.description ?? "").replace(/<[^>]*>/g, " ");
  return {
    input: {
      offerId: variant.id,
      contentLanguage: settings.language,
      feedLabel: settings.country,
      productAttributes: {
        title: (product.several && variant.title
          ? `${product.title} - ${variant.title}`
          : product.title
        ).slice(0, 150),
        description:
          text.replace(/\s+/g, " ").trim().slice(0, 5000) || product.title,
        link: new URL(
          settings.address
            .replaceAll("{handle}", encodeURIComponent(product.handle))
            .replaceAll("{variant}", encodeURIComponent(variant.id)),
          siteUrl,
        ).href,
        imageLink,
        additionalImageLinks: others.slice(0, 10),
        availability:
          variant.availableQuantity > 0 ? "IN_STOCK" : "OUT_OF_STOCK",
        condition: "NEW",
        price: money(reduced ? originalAmount : amount),
        ...(reduced ? { salePrice: money(amount) } : {}),
        // Without a GTIN or brand, which Morph's products do not hold.
        identifierExists: false,
        ...(product.several ? { itemGroupId: product.id } : {}),
      },
    },
  };
}
