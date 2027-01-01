import { z } from "zod";
import { currencyCodeSchema } from "@/lib/validations/currency";
import { countryCodeSchema } from "@/lib/validations/commerce";

/**
 * Where a new store is in its first setup. `guide` opens the setup guide by
 * itself; `checklist` shows what is left on the dashboard; `done` shows
 * nothing. Stores from before the guide are `done`. `site` asks again where the
 * site comes from, after its front end was deleted.
 */
export type StoreSetupStage = "guide" | "site" | "checklist" | "done";

export const SITE_SOURCES = ["template", "import", "api"] as const;
export type SiteSource = (typeof SITE_SOURCES)[number];

export const SITE_FRAMEWORKS = ["tanstack-start", "astro"] as const;
export type SiteFramework = (typeof SITE_FRAMEWORKS)[number];

export type StoreSetup = {
  /** Null until the store has a row. */
  name: string | null;
  stage: StoreSetupStage;
  siteSource: SiteSource | null;
  /** What the Morph template is to be written in; null for other sources. */
  siteFramework: SiteFramework | null;
  commerceEnabled: boolean;
};

/** The answer to `site`: the guide's first step without the store's name. */
export const chooseSiteInputSchema = z.object({
  siteSource: z.enum(SITE_SOURCES),
  siteFramework: z.enum(SITE_FRAMEWORKS),
});
export type ChooseSiteInput = z.infer<typeof chooseSiteInputSchema>;

export const finishStoreSetupInputSchema = z.discriminatedUnion(
  "commerceEnabled",
  [
    z.object({
      name: z.string().trim().min(1, "Site name is required").max(100),
      siteSource: z.enum(SITE_SOURCES),
      siteFramework: z.enum(SITE_FRAMEWORKS),
      commerceEnabled: z.literal(false),
    }),
    z.object({
      name: z.string().trim().min(1, "Site name is required").max(100),
      siteSource: z.enum(SITE_SOURCES),
      siteFramework: z.enum(SITE_FRAMEWORKS),
      commerceEnabled: z.literal(true),
      currencyCode: currencyCodeSchema,
      countryCodes: z.array(countryCodeSchema).min(1).max(250),
      /**
       * Each country pays in its own currency, with a Region for each; else
       * all of them pay in the store's.
       */
      localCurrencies: z.boolean(),
      /** Only the countries the store collects tax in. */
      taxes: z
        .array(
          z.object({
            countryCode: countryCodeSchema,
            name: z.string().trim().min(1).max(200),
            rate: z.number().min(0).max(100),
            /** The prices already have it in them; else it is added. */
            includedInPrice: z.boolean(),
          }),
        )
        .max(100),
    }),
  ],
);
export type FinishStoreSetupInput = z.infer<typeof finishStoreSetupInputSchema>;

export const SETUP_TASK_IDS = [
  "publish",
  "domain",
  "api-key",
  "region",
  "product",
  "location",
  "shipping",
  "tax",
  "order",
  "staff",
  "google",
] as const;
export type SetupTaskId = (typeof SETUP_TASK_IDS)[number];

export const skipSetupTaskInputSchema = z.object({
  id: z.enum(SETUP_TASK_IDS),
  skipped: z.boolean(),
});

export type SetupTask = { id: SetupTaskId; done: boolean };

/** The tasks a store has, in the order they are worth doing. */
export function setupTasks(
  setup: Pick<StoreSetup, "siteSource" | "commerceEnabled">,
  done: Readonly<Record<SetupTaskId, boolean>>,
  skipped: readonly SetupTaskId[] = [],
): SetupTask[] {
  const ids: SetupTaskId[] = [
    ...(setup.siteSource === "api"
      ? (["api-key"] as const)
      : (["publish"] as const)),
    // Without these nothing can be sold.
    ...(setup.commerceEnabled
      ? (["region", "product", "location", "shipping", "order"] as const)
      : []),
    ...(setup.siteSource === "api" ? [] : (["domain"] as const)),
    ...(setup.commerceEnabled ? (["tax"] as const) : []),
    "staff",
    ...(setup.siteSource === "api" ? [] : (["google"] as const)),
  ];
  return ids
    .filter((id) => !skipped.includes(id))
    .map((id) => ({ id, done: done[id] }));
}

/** The menu entries that are only of use to a store that sells. */
const COMMERCE_SLUGS: ReadonlySet<string> = new Set([
  "orders",
  "price-lists",
  "promotions",
  "products",
  "store-credits",
  "regions",
  "tax-regions",
  "sales-channels",
  "locations",
  "shipping-profiles",
  "shipping-option-types",
  "return-reasons",
  "refund-reasons",
  "product-types",
  "product-tags",
]);

export const isCommerceSlug = (slug: string) => COMMERCE_SLUGS.has(slug);

type Entry = { slug: string; items?: { slug: string }[] };

/**
 * The menu of a store that does not sell. Only the menu: the pages keep their
 * addresses and their permissions, and nothing is deleted.
 */
export function withoutCommerce<
  Item extends Entry,
  Group extends { collections: Item[] },
>(groups: Group[]): Group[] {
  return groups
    .map((group) => ({
      ...group,
      collections: group.collections
        .filter((item) => !isCommerceSlug(item.slug))
        .map((item) =>
          item.items
            ? {
                ...item,
                items: item.items.filter((sub) => !isCommerceSlug(sub.slug)),
              }
            : item,
        ),
    }))
    .filter((group) => group.collections.length > 0);
}
