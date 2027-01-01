import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys } from "@/db/api-key.schema";
import { users } from "@/db/auth.schema";
import { stores } from "@/db/currency.schema";
import { shippingOptions } from "@/db/fulfillment.schema";
import { orders } from "@/db/order.schema";
import { products } from "@/db/product.schema";
import { regions } from "@/db/region.schema";
import { stockLocations } from "@/db/stock-location.schema";
import { storefronts } from "@/db/storefront.schema";
import { taxRegions } from "@/db/tax.schema";
import { DEFAULT_STORE_ID } from "@/lib/currency/dal/currency.dal";
import type {
  SetupTaskId,
  SiteFramework,
  SiteSource,
  StoreSetup,
} from "./store-setup";

/** A store with no row yet is an old one until the guide says otherwise. */
const UNKNOWN: StoreSetup = {
  name: null,
  stage: "done",
  siteSource: null,
  siteFramework: null,
  commerceEnabled: true,
};

export const storeSetupDal = {
  async read(): Promise<StoreSetup> {
    const db = await getDb();
    const [row] = await db
      .select({
        name: stores.name,
        stage: stores.setupStage,
        siteSource: stores.siteSource,
        siteFramework: stores.siteFramework,
        commerceEnabled: stores.commerceEnabled,
      })
      .from(stores)
      .where(eq(stores.id, DEFAULT_STORE_ID))
      .limit(1);
    return row ?? UNKNOWN;
  },

  /** Opens the guide for the store whose first administrator just registered. */
  async begin(): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();
    await db
      .insert(stores)
      .values({
        id: DEFAULT_STORE_ID,
        name: "Morph store",
        setupStage: "guide",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: stores.id,
        set: { setupStage: "guide", updatedAt: now },
      });
  },

  async finishGuide(input: {
    siteSource: SiteSource;
    siteFramework: SiteFramework | null;
    commerceEnabled: boolean;
  }): Promise<void> {
    const db = await getDb();
    await db
      .update(stores)
      .set({
        ...input,
        setupStage: "checklist",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(stores.id, DEFAULT_STORE_ID));
  },

  /** Where the new site comes from, once the one before was deleted. */
  async finishSite(input: {
    siteSource: SiteSource;
    siteFramework: SiteFramework | null;
  }): Promise<void> {
    const db = await getDb();
    await db
      .update(stores)
      .set({
        ...input,
        setupStage: "checklist",
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(eq(stores.id, DEFAULT_STORE_ID), eq(stores.setupStage, "site")),
      );
  },

  /** Moves on from one stage, and only from that one: a late click is nothing. */
  async leave(stage: Exclude<StoreSetup["stage"], "done">): Promise<void> {
    const db = await getDb();
    await db
      .update(stores)
      .set({
        setupStage: stage === "checklist" ? "done" : "checklist",
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(eq(stores.id, DEFAULT_STORE_ID), eq(stores.setupStage, stage)),
      );
  },

  /** Shows the list again, whole: every task that was removed is back. */
  async showList(): Promise<void> {
    const db = await getDb();
    await db
      .update(stores)
      .set({
        setupStage: "checklist",
        setupSkipped: [],
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(eq(stores.id, DEFAULT_STORE_ID), eq(stores.setupStage, "done")),
      );
  },

  /** What the store already has, read in one statement. */
  async progress(salesChannelId: string | null) {
    const db = await getDb();
    const some = (query: { getSQL(): ReturnType<typeof sql> }) =>
      sql<number>`EXISTS ${query}`.mapWith(Boolean);
    const [row] = await db
      .select({
        region: some(
          db
            .select({ id: regions.id })
            .from(regions)
            .where(isNull(regions.deletedAt)),
        ),
        product: some(
          db
            .select({ id: products.id })
            .from(products)
            .where(isNull(products.deletedAt)),
        ),
        location: some(
          db
            .select({ id: stockLocations.id })
            .from(stockLocations)
            .where(isNull(stockLocations.deletedAt)),
        ),
        shipping: some(
          db
            .select({ id: shippingOptions.id })
            .from(shippingOptions)
            .where(isNull(shippingOptions.deletedAt)),
        ),
        tax: some(
          db
            .select({ id: taxRegions.id })
            .from(taxRegions)
            .where(isNull(taxRegions.deletedAt)),
        ),
        order: some(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(isNull(orders.deletedAt)),
        ),
        apiKey: some(
          db
            .select({ id: apiKeys.id })
            .from(apiKeys)
            .where(and(isNull(apiKeys.revokedAt), isNull(apiKeys.deletedAt))),
        ),
        staff:
          sql<number>`(SELECT count(*) FROM ${users} WHERE ${users.role} IN ('admin', 'user')) > 1`.mapWith(
            Boolean,
          ),
      })
      .from(stores)
      .where(eq(stores.id, DEFAULT_STORE_ID))
      .limit(1);
    const [site] = salesChannelId
      ? await db
          .select({
            id: storefronts.id,
            domain: storefronts.domain,
            activeReleaseId: storefronts.activeReleaseId,
          })
          .from(storefronts)
          .where(
            and(
              eq(storefronts.salesChannelId, salesChannelId),
              isNull(storefronts.deletedAt),
            ),
          )
          .limit(1)
      : [];
    return { row, site };
  },

  /**
   * Leaves a task out of the list, or puts it back. One statement, so two
   * tasks removed at once are both removed.
   */
  async setTaskSkipped(id: SetupTaskId, skipped: boolean): Promise<void> {
    const db = await getDb();
    const others = sql`SELECT value FROM json_each(${stores.setupSkipped}) WHERE value <> ${id}`;
    const all = skipped ? sql`${others} UNION ALL SELECT ${id}` : others;
    await db
      .update(stores)
      .set({
        setupSkipped: sql`(SELECT json_group_array(value) FROM (${all}))`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(stores.id, DEFAULT_STORE_ID));
  },

  async taskSettings(): Promise<{
    salesChannelId: string | null;
    skipped: SetupTaskId[];
  }> {
    const db = await getDb();
    const [row] = await db
      .select({
        salesChannelId: stores.defaultSalesChannelId,
        skipped: stores.setupSkipped,
      })
      .from(stores)
      .where(eq(stores.id, DEFAULT_STORE_ID))
      .limit(1);
    return row ?? { salesChannelId: null, skipped: [] };
  },
};
