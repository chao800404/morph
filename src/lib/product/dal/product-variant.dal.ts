import { getDb } from "@/db";
import {
  productCollections,
  productOptions,
  productOptionValues,
  productTypes,
  productVariantAssets,
  productVariantOptionValues,
  productVariantPriceHistory,
  productVariantPrices,
  productVariants,
  products,
} from "@/db/product.schema";
import { assets } from "@/db/asset.schema";
import { inventoryItems } from "@/db/inventory.schema";
import {
  productVariantInventoryItems,
  productVariantPriceSets,
} from "@/db/link.schema";
import { priceSets, prices as pricingPrices } from "@/db/pricing.schema";
import { users } from "@/db/auth.schema";
import { priceSetDal } from "@/lib/pricing/dal/price-set.dal";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { likeContains } from "@/lib/db/like-query";
import { toGlobalSearchTerms } from "@/lib/search/global-search";
import { chunk, chunkForInsert } from "./d1-batch";
import type {
  ProductVariantDTO,
  ProductVariantInsertDTO,
  ProductVariantListParams,
  ProductVariantPriceHistoryDTO,
  ProductVariantPriceHistoryFacets,
  ProductVariantPriceHistoryListParams,
  ProductVariantSearchResultDTO,
  UpdateProductVariantDTO,
} from "../dto/product-variant.dto";
import {
  toProductVariantDTO,
  type ProductVariantOptionValueRow,
  type ProductVariantAssetRow,
  type ProductVariantInventoryKitRow,
  type ProductVariantPriceRow,
  type ProductVariantRow,
} from "../mappers/product-variant.mapper";

// Column counts drive the insert batch size; see d1-batch.ts.
const VARIANT_COLUMNS = 19;
const PRICE_COLUMNS = 12;
const OPTION_LINK_COLUMNS = 2;
const ASSET_LINK_COLUMNS = 3;

/** Load prices and option links for a set of variants, then assemble the DTOs. */
const hydrate = async (
  variantRows: ProductVariantRow[],
): Promise<ProductVariantDTO[]> => {
  if (variantRows.length === 0) return [];
  const db = await getDb();
  const variantIds = variantRows.map((row) => row.id);

  const priceRows: ProductVariantPriceRow[] = [];
  const linkRows: ProductVariantOptionValueRow[] = [];
  const assetRows: ProductVariantAssetRow[] = [];
  const inventoryKitRows: ProductVariantInventoryKitRow[] = [];

  for (const ids of chunk(variantIds, 50)) {
    const [
      legacyPrices,
      normalizedPrices,
      optionLinks,
      variantAssets,
      kitItems,
    ] = await Promise.all([
      db
        .select()
        .from(productVariantPrices)
        .where(inArray(productVariantPrices.variantId, ids)),
      db
        .select({
          id: pricingPrices.id,
          variantId: productVariantPriceSets.variantId,
          currencyCode: pricingPrices.currencyCode,
          amount: pricingPrices.amount,
          createdAt: pricingPrices.createdAt,
          updatedAt: pricingPrices.updatedAt,
        })
        .from(productVariantPriceSets)
        .innerJoin(
          priceSets,
          and(
            eq(priceSets.id, productVariantPriceSets.priceSetId),
            isNull(priceSets.deletedAt),
          ),
        )
        .innerJoin(
          pricingPrices,
          and(
            eq(pricingPrices.priceSetId, priceSets.id),
            isNull(pricingPrices.priceListId),
            isNull(pricingPrices.minQuantity),
            isNull(pricingPrices.maxQuantity),
            eq(pricingPrices.rulesCount, 0),
            isNull(pricingPrices.deletedAt),
          ),
        )
        .where(inArray(productVariantPriceSets.variantId, ids))
        .orderBy(
          asc(productVariantPriceSets.priceSetId),
          asc(pricingPrices.currencyCode),
        ),
      db
        .select()
        .from(productVariantOptionValues)
        .where(inArray(productVariantOptionValues.variantId, ids)),
      db
        .select({
          variantId: productVariantAssets.variantId,
          assetId: productVariantAssets.assetId,
          rank: productVariantAssets.rank,
          name: assets.name,
          url: assets.url,
          width: assets.width,
          height: assets.height,
        })
        .from(productVariantAssets)
        .innerJoin(assets, eq(assets.id, productVariantAssets.assetId))
        .where(
          and(
            inArray(productVariantAssets.variantId, ids),
            isNull(assets.deletedAt),
          ),
        ),
      db
        .select({
          variantId: productVariantInventoryItems.variantId,
          inventoryItemId: productVariantInventoryItems.inventoryItemId,
          title: inventoryItems.title,
          sku: inventoryItems.sku,
          unitOfMeasure: inventoryItems.unitOfMeasure,
          requiredQuantity: productVariantInventoryItems.requiredQuantity,
        })
        .from(productVariantInventoryItems)
        .innerJoin(
          inventoryItems,
          eq(inventoryItems.id, productVariantInventoryItems.inventoryItemId),
        )
        .where(
          and(
            inArray(productVariantInventoryItems.variantId, ids),
            isNull(inventoryItems.deletedAt),
          ),
        ),
    ]);
    const normalizedPriceCurrencies = new Set(
      normalizedPrices.map(
        (price) => `${price.variantId}:${price.currencyCode}`,
      ),
    );
    priceRows.push(...normalizedPrices);
    priceRows.push(
      ...legacyPrices.filter(
        (price) =>
          !normalizedPriceCurrencies.has(
            `${price.variantId}:${price.currencyCode}`,
          ),
      ),
    );
    linkRows.push(...optionLinks);
    assetRows.push(...variantAssets);
    inventoryKitRows.push(...kitItems);
  }

  return variantRows.map((row) =>
    toProductVariantDTO(row, priceRows, linkRows, assetRows, inventoryKitRows),
  );
};

export const productVariantDal = {
  /**
   * Build the catalogue snapshot an order line needs at the time it is created.
   * Draft orders use the same product ownership and snapshot boundary as
   * checkout, while remaining independent of later catalogue edits.
   */
  async findOrderSnapshot(variantId: string, salesChannelId?: string) {
    const db = await getDb();
    const [row] = await db
      .select({
        variantId: productVariants.id,
        productId: products.id,
        productTitle: products.title,
        productDescription: products.description,
        productSubtitle: products.subtitle,
        productTypeId: products.typeId,
        productCollectionId: products.collectionId,
        productHandle: products.handle,
        productDiscountable: products.discountable,
        productIsGiftcard: products.isGiftcard,
        variantTitle: productVariants.title,
        variantSku: productVariants.sku,
        variantBarcode: productVariants.barcode,
        thumbnailAssetId: assets.id,
        productType: productTypes.value,
        productCollection: productCollections.title,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(
        productCollections,
        and(
          eq(productCollections.id, products.collectionId),
          isNull(productCollections.deletedAt),
        ),
      )
      .leftJoin(
        productTypes,
        and(
          eq(productTypes.id, products.typeId),
          isNull(productTypes.deletedAt),
        ),
      )
      .leftJoin(
        assets,
        and(
          eq(
            assets.id,
            sql<string>`coalesce(${productVariants.thumbnailAssetId}, ${products.thumbnailAssetId})`,
          ),
          isNull(assets.deletedAt),
        ),
      )
      .where(
        and(
          eq(productVariants.id, variantId),
          isNull(productVariants.deletedAt),
          isNull(products.deletedAt),
          ...(salesChannelId
            ? [
                eq(products.status, "published"),
                sql`EXISTS (
                  SELECT 1 FROM product_sales_channels psc
                  WHERE psc.product_id = ${products.id}
                    AND psc.sales_channel_id = ${salesChannelId}
                )`,
              ]
            : []),
        ),
      )
      .limit(1);
    if (!row) return null;

    const optionValues = await db
      .select({
        option: productOptions.title,
        value: productOptionValues.value,
        optionRank: productOptions.rank,
        valueRank: productOptionValues.rank,
      })
      .from(productVariantOptionValues)
      .innerJoin(
        productOptionValues,
        eq(productOptionValues.id, productVariantOptionValues.optionValueId),
      )
      .innerJoin(
        productOptions,
        eq(productOptions.id, productOptionValues.optionId),
      )
      .where(
        and(
          eq(productVariantOptionValues.variantId, variantId),
          isNull(productOptionValues.deletedAt),
          isNull(productOptions.deletedAt),
        ),
      )
      .orderBy(asc(productOptions.rank), asc(productOptionValues.rank));

    return {
      ...row,
      title: `${row.productTitle} - ${row.variantTitle}`,
      subtitle: row.productSubtitle,
      thumbnail: row.thumbnailAssetId
        ? `/api/store/assets/${row.thumbnailAssetId}`
        : null,
      requiresShipping: !row.productIsGiftcard,
      isDiscountable: row.productDiscountable,
      isGiftcard: row.productIsGiftcard,
      variantOptionValues: optionValues.map(({ option, value }) => ({
        option,
        value,
      })),
    };
  },

  async findById(id: string): Promise<ProductVariantDTO | null> {
    const db = await getDb();
    const rows = await db
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.id, id), isNull(productVariants.deletedAt)))
      .limit(1);
    const hydrated = await hydrate(rows);
    return hydrated[0] ?? null;
  },

  async listPage(options: ProductVariantListParams): Promise<{
    variants: ProductVariantDTO[];
    total: number;
  }> {
    const db = await getDb();
    const conditions: SQL[] = [
      eq(productVariants.productId, options.productId),
      isNull(productVariants.deletedAt),
    ];
    const optionSearchText = sql<string>`coalesce((
      select group_concat(pov.value, ' ')
      from product_variant_option_values as pvov
      inner join product_option_values as pov on pov.id = pvov.option_value_id
      where pvov.variant_id = ${productVariants.id}
        and pov.deleted_at is null
    ), '')`;
    if (options.query?.trim()) {
      const term = options.query.trim();
      conditions.push(
        or(
          likeContains(productVariants.title, term),
          likeContains(productVariants.sku, term),
          likeContains(optionSearchText, term),
        )!,
      );
    }

    const optionId = options.sortBy.startsWith("option:")
      ? options.sortBy.slice("option:".length)
      : null;
    const sortExpression = optionId
      ? sql<number | null>`(
          select pov.rank
          from product_variant_option_values as pvov
          inner join product_option_values as pov on pov.id = pvov.option_value_id
          where pvov.variant_id = ${productVariants.id}
            and pov.option_id = ${optionId}
            and pov.deleted_at is null
          limit 1
        )`
      : options.sortBy === "name"
        ? productVariants.title
        : options.sortBy === "updatedAt"
          ? productVariants.updatedAt
          : productVariants.createdAt;
    const direction = options.sortOrder === "asc" ? asc : desc;
    const offset = options.offset ?? (options.page - 1) * options.limit;
    const [totals, rows] = await Promise.all([
      db
        .select({ value: count() })
        .from(productVariants)
        .where(and(...conditions)),
      db
        .select()
        .from(productVariants)
        .where(and(...conditions))
        .orderBy(
          asc(sql`${sortExpression} is null`),
          direction(sortExpression),
          asc(productVariants.id),
        )
        .limit(options.limit)
        .offset(offset),
    ]);

    return {
      variants: await hydrate(rows),
      total: Number(totals[0]?.value ?? 0),
    };
  },

  async existsForProduct(productId: string): Promise<boolean> {
    const db = await getDb();
    const rows = await db
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.productId, productId),
          isNull(productVariants.deletedAt),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },

  /**
   * Global search across a variant and its parent product/options.
   * Every whitespace-delimited term must match somewhere, so a query such as
   * `p01 red` can match the product title and an option value respectively.
   */
  async searchPage(options: {
    query: string;
    limit: number;
    /** Restrict admin pickers to sellable products in one channel. */
    publishedSalesChannelId?: string;
  }): Promise<{
    variants: ProductVariantSearchResultDTO[];
    total: number;
  }> {
    const db = await getDb();
    const optionSearchText = sql<string>`coalesce((
      select group_concat(po.title || ' ' || pov.value, ' ')
      from product_variant_option_values as pvov
      inner join product_option_values as pov on pov.id = pvov.option_value_id
      inner join product_options as po on po.id = pov.option_id
      where pvov.variant_id = ${productVariants.id}
        and pov.deleted_at is null
        and po.deleted_at is null
    ), '')`;
    const searchableText = sql<string>`
      coalesce(${products.title}, '') || ' ' ||
      coalesce(${products.handle}, '') || ' ' ||
      coalesce(${productVariants.title}, '') || ' ' ||
      coalesce(${productVariants.sku}, '') || ' ' ||
      coalesce(${productVariants.barcode}, '') || ' ' ||
      coalesce(${productVariants.ean}, '') || ' ' ||
      coalesce(${productVariants.upc}, '') || ' ' ||
      ${optionSearchText}
    `;
    const matches = toGlobalSearchTerms(options.query).map((term) =>
      likeContains(searchableText, term),
    );
    const conditions = [
      isNull(productVariants.deletedAt),
      isNull(products.deletedAt),
      ...matches,
    ];
    if (options.publishedSalesChannelId) {
      conditions.push(
        eq(products.status, "published"),
        sql`EXISTS (
          SELECT 1 FROM product_sales_channels psc
          WHERE psc.product_id = ${products.id}
            AND psc.sales_channel_id = ${options.publishedSalesChannelId}
        )`,
      );
    }
    const condition = and(...conditions);

    const [totals, rows] = await Promise.all([
      db
        .select({ value: count() })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(condition),
      db
        .select({
          id: productVariants.id,
          productId: productVariants.productId,
          productTitle: products.title,
          title: productVariants.title,
          sku: productVariants.sku,
          optionValues: sql<string | null>`(
            select group_concat(pov.value, ' / ')
            from product_variant_option_values as pvov
            inner join product_option_values as pov on pov.id = pvov.option_value_id
            where pvov.variant_id = ${productVariants.id}
              and pov.deleted_at is null
          )`,
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(condition)
        .orderBy(desc(productVariants.updatedAt), asc(productVariants.id))
        .limit(options.limit),
    ]);

    return { variants: rows, total: Number(totals[0]?.value ?? 0) };
  },

  /**
   * Which of a variant's unique identifiers is already taken.
   *
   * `sku` and `barcode` each have an active-only unique index, so a duplicate
   * is a D1 constraint failure wrapped in Drizzle's `Failed query:` — unusable
   * as a form error. Checking first is what lets the handler point at the field.
   *
   * Racy in principle: nothing stops a concurrent insert between this read and
   * the write. The index is still the real guarantee; this only decides which
   * of the two errors the author sees, and on a single-operator dashboard the
   * friendly one wins nearly always.
   */
  async findIdentifierConflict(options: {
    sku?: string | null;
    barcode?: string | null;
    excludeId?: string;
  }): Promise<"sku" | "barcode" | null> {
    const db = await getDb();

    for (const [field, column, value] of [
      ["sku", productVariants.sku, options.sku],
      ["barcode", productVariants.barcode, options.barcode],
    ] as const) {
      // A blank identifier is "no value" and many variants may share it — the
      // index is partial on `IS NOT NULL` for exactly that reason.
      if (!value) continue;

      const rows = await db
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(and(eq(column, value), isNull(productVariants.deletedAt)))
        .limit(2);

      if (rows.some((row) => row.id !== options.excludeId)) return field;
    }

    return null;
  },

  /**
   * Insert variants together with their option links and prices.
   *
   * D1 has no interactive transactions, so a failure part-way leaves the rows
   * written so far. Callers must treat a rejection as "the product is in an
   * unknown state" and re-read rather than assume nothing happened.
   */
  async createMany(dataList: ProductVariantInsertDTO[]): Promise<void> {
    if (dataList.length === 0) return;
    const db = await getDb();
    const now = new Date().toISOString();

    for (const group of chunkForInsert(dataList, VARIANT_COLUMNS)) {
      await db.insert(productVariants).values(
        group.map((data) => ({
          id: data.id,
          productId: data.productId,
          title: data.title,
          sku: data.sku ?? null,
          barcode: data.barcode ?? null,
          rank: data.rank ?? 0,
          manageInventory: data.manageInventory ?? true,
          allowBackorder: data.allowBackorder ?? false,
          inventoryQuantity: data.inventoryQuantity ?? 0,
          weight: data.weight ?? null,
          length: data.length ?? null,
          width: data.width ?? null,
          height: data.height ?? null,
          metadata: data.metadata ?? {},
          createdBy: data.createdBy,
          updatedBy: data.updatedBy,
          createdAt: data.createdAt?.toISOString() ?? now,
          updatedAt: data.updatedAt?.toISOString() ?? now,
        })),
      );
    }

    const links = dataList.flatMap((data) =>
      (data.optionValueIds ?? []).map((optionValueId) => ({
        variantId: data.id,
        optionValueId,
      })),
    );
    for (const group of chunkForInsert(links, OPTION_LINK_COLUMNS)) {
      await db.insert(productVariantOptionValues).values(group);
    }

    const priceSetByVariant = await priceSetDal.ensureForVariants(
      dataList.map((data) => data.id),
      now,
    );
    const basePrices = dataList.flatMap((data) =>
      (data.prices ?? []).map((price) => ({
        id: crypto.randomUUID(),
        priceSetId: priceSetByVariant.get(data.id)!,
        priceListId: null,
        title: null,
        currencyCode: price.currencyCode,
        amount: price.amount,
        minQuantity: null,
        maxQuantity: null,
        rulesCount: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      })),
    );
    for (const group of chunkForInsert(basePrices, PRICE_COLUMNS)) {
      await db.insert(pricingPrices).values(group);
    }

    for (const data of dataList) {
      if (data.assetIds?.length) await this.setAssets(data.id, data.assetIds);
    }
  },

  async update(id: string, data: UpdateProductVariantDTO): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();

    await db
      .update(productVariants)
      .set({
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.sku !== undefined ? { sku: data.sku } : {}),
        ...(data.barcode !== undefined ? { barcode: data.barcode } : {}),
        ...(data.rank !== undefined ? { rank: data.rank } : {}),
        ...(data.manageInventory !== undefined
          ? { manageInventory: data.manageInventory }
          : {}),
        ...(data.allowBackorder !== undefined
          ? { allowBackorder: data.allowBackorder }
          : {}),
        ...(data.inventoryQuantity !== undefined
          ? { inventoryQuantity: data.inventoryQuantity }
          : {}),
        ...(data.weight !== undefined ? { weight: data.weight } : {}),
        ...(data.length !== undefined ? { length: data.length } : {}),
        ...(data.width !== undefined ? { width: data.width } : {}),
        ...(data.height !== undefined ? { height: data.height } : {}),
        ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
        updatedBy: data.updatedBy,
        updatedAt: now,
      })
      .where(
        and(eq(productVariants.id, id), isNull(productVariants.deletedAt)),
      );

    if (data.prices) {
      await this.replacePrices(id, data.prices, data.updatedBy);
    }
  },

  /** Replaces the variant's whole price list; absent currencies are removed. */
  async replacePrices(
    variantId: string,
    prices: { currencyCode: string; amount: number }[],
    changedBy: string,
  ): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();
    const priceSetByVariant = await priceSetDal.ensureForVariants(
      [variantId],
      now,
    );
    const priceSetId = priceSetByVariant.get(variantId)!;
    const [previousBasePrices, legacyPrices] = await Promise.all([
      db
        .select({
          currencyCode: pricingPrices.currencyCode,
          amount: pricingPrices.amount,
        })
        .from(pricingPrices)
        .where(
          and(
            eq(pricingPrices.priceSetId, priceSetId),
            isNull(pricingPrices.priceListId),
            isNull(pricingPrices.minQuantity),
            isNull(pricingPrices.maxQuantity),
            eq(pricingPrices.rulesCount, 0),
            isNull(pricingPrices.deletedAt),
          ),
        ),
      db
        .select({
          currencyCode: productVariantPrices.currencyCode,
          amount: productVariantPrices.amount,
        })
        .from(productVariantPrices)
        .where(eq(productVariantPrices.variantId, variantId)),
    ]);
    const previousByCurrency = new Map(
      legacyPrices.map((price) => [price.currencyCode, price.amount]),
    );
    for (const price of previousBasePrices)
      previousByCurrency.set(price.currencyCode, price.amount);
    const nextByCurrency = new Map(
      prices.map((price) => [price.currencyCode, price.amount]),
    );
    const changedCurrencies = new Set([
      ...previousByCurrency.keys(),
      ...nextByCurrency.keys(),
    ]);
    const historyRows = [...changedCurrencies]
      .filter(
        (currencyCode) =>
          previousByCurrency.get(currencyCode) !==
          nextByCurrency.get(currencyCode),
      )
      .map((currencyCode) => ({
        id: crypto.randomUUID(),
        variantId,
        currencyCode,
        oldAmount: previousByCurrency.get(currencyCode) ?? null,
        newAmount: nextByCurrency.get(currencyCode) ?? null,
        changedBy,
        changedAt: now,
      }));

    const rows = prices.map((price) => ({
      id: crypto.randomUUID(),
      priceSetId,
      priceListId: null,
      title: null,
      currencyCode: price.currencyCode,
      amount: price.amount,
      minQuantity: null,
      maxQuantity: null,
      rulesCount: 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }));
    const statements: BatchItem<"sqlite">[] = [
      db
        .update(pricingPrices)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(pricingPrices.priceSetId, priceSetId),
            isNull(pricingPrices.priceListId),
            isNull(pricingPrices.minQuantity),
            isNull(pricingPrices.maxQuantity),
            eq(pricingPrices.rulesCount, 0),
            isNull(pricingPrices.deletedAt),
          ),
        ),
      db
        .delete(productVariantPrices)
        .where(eq(productVariantPrices.variantId, variantId)),
    ];
    for (const group of chunkForInsert(rows, PRICE_COLUMNS)) {
      statements.push(db.insert(pricingPrices).values(group));
    }
    for (const group of chunkForInsert(historyRows, 7)) {
      statements.push(db.insert(productVariantPriceHistory).values(group));
    }
    await db.batch(
      statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    );
  },

  async listPriceHistoryPage(
    options: ProductVariantPriceHistoryListParams,
  ): Promise<{
    history: ProductVariantPriceHistoryDTO[];
    total: number;
    facets: ProductVariantPriceHistoryFacets;
  }> {
    const db = await getDb();
    const conditions: SQL[] = [
      eq(productVariantPriceHistory.variantId, options.variantId),
    ];
    if (options.query?.trim()) {
      const term = options.query.trim();
      conditions.push(
        or(
          likeContains(productVariantPriceHistory.currencyCode, term),
          likeContains(users.name, term),
        )!,
      );
    }
    if (options.currencies?.length) {
      conditions.push(
        inArray(productVariantPriceHistory.currencyCode, options.currencies),
      );
    }
    if (options.changedBy?.length) {
      conditions.push(
        inArray(productVariantPriceHistory.changedBy, options.changedBy),
      );
    }
    if (options.changedWithin) {
      const days = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 }[
        options.changedWithin
      ];
      conditions.push(
        gte(
          productVariantPriceHistory.changedAt,
          new Date(Date.now() - days * 86_400_000).toISOString(),
        ),
      );
    }
    if (options.changes?.length) {
      const changeConditions = options.changes.map((change) => {
        if (change === "created") {
          return sql`${productVariantPriceHistory.oldAmount} is null and ${productVariantPriceHistory.newAmount} is not null`;
        }
        if (change === "removed") {
          return sql`${productVariantPriceHistory.oldAmount} is not null and ${productVariantPriceHistory.newAmount} is null`;
        }
        if (change === "increased") {
          return sql`${productVariantPriceHistory.newAmount} > ${productVariantPriceHistory.oldAmount}`;
        }
        return sql`${productVariantPriceHistory.newAmount} < ${productVariantPriceHistory.oldAmount}`;
      });
      conditions.push(or(...changeConditions)!);
    }

    const sortExpression =
      options.sortBy === "code"
        ? productVariantPriceHistory.currencyCode
        : options.sortBy === "name"
          ? users.name
          : productVariantPriceHistory.changedAt;
    const direction = options.sortOrder === "asc" ? asc : desc;
    const offset = (options.page - 1) * options.limit;
    const baseCondition = and(...conditions);
    const [totals, rows, currencyRows, actorRows] = await Promise.all([
      db
        .select({ value: count() })
        .from(productVariantPriceHistory)
        .leftJoin(users, eq(productVariantPriceHistory.changedBy, users.id))
        .where(baseCondition),
      db
        .select({
          history: productVariantPriceHistory,
          changedByName: users.name,
        })
        .from(productVariantPriceHistory)
        .leftJoin(users, eq(productVariantPriceHistory.changedBy, users.id))
        .where(baseCondition)
        .orderBy(direction(sortExpression), asc(productVariantPriceHistory.id))
        .limit(options.limit)
        .offset(offset),
      db
        .selectDistinct({ code: productVariantPriceHistory.currencyCode })
        .from(productVariantPriceHistory)
        .where(eq(productVariantPriceHistory.variantId, options.variantId))
        .orderBy(asc(productVariantPriceHistory.currencyCode)),
      db
        .selectDistinct({
          id: productVariantPriceHistory.changedBy,
          name: users.name,
        })
        .from(productVariantPriceHistory)
        .leftJoin(users, eq(productVariantPriceHistory.changedBy, users.id))
        .where(eq(productVariantPriceHistory.variantId, options.variantId))
        .orderBy(asc(users.name), asc(productVariantPriceHistory.changedBy)),
    ]);

    return {
      history: rows.map((row) => ({
        ...row.history,
        changedByName: row.changedByName,
        changedAt: new Date(row.history.changedAt),
      })),
      total: Number(totals[0]?.value ?? 0),
      facets: {
        currencies: currencyRows.map((row) => row.code),
        changedBy: actorRows.map((row) => ({
          id: row.id,
          name: row.name ?? "Unknown user",
        })),
      },
    };
  },

  async setOptionValues(
    variantId: string,
    optionValueIds: string[],
  ): Promise<void> {
    const db = await getDb();
    await db
      .delete(productVariantOptionValues)
      .where(eq(productVariantOptionValues.variantId, variantId));

    const rows = optionValueIds.map((optionValueId) => ({
      variantId,
      optionValueId,
    }));
    for (const group of chunkForInsert(rows, OPTION_LINK_COLUMNS)) {
      await db.insert(productVariantOptionValues).values(group);
    }
  },

  /** Replace variant media; order defines display order and thumbnail. */
  async setAssets(variantId: string, assetIds: string[]): Promise<void> {
    const db = await getDb();
    await db
      .delete(productVariantAssets)
      .where(eq(productVariantAssets.variantId, variantId));

    const rows = [...new Set(assetIds)].map((assetId, rank) => ({
      variantId,
      assetId,
      rank,
    }));
    for (const group of chunkForInsert(rows, ASSET_LINK_COLUMNS)) {
      await db.insert(productVariantAssets).values(group);
    }

    await db
      .update(productVariants)
      .set({ thumbnailAssetId: rows[0]?.assetId ?? null })
      .where(
        and(
          eq(productVariants.id, variantId),
          isNull(productVariants.deletedAt),
        ),
      );
  },

  async softDelete(ids: string[], updatedBy: string): Promise<void> {
    if (ids.length === 0) return;
    const db = await getDb();
    const now = new Date().toISOString();

    for (const group of chunk(ids, 50)) {
      await db
        .update(productVariants)
        .set({ deletedAt: now, updatedAt: now, updatedBy })
        .where(
          and(
            inArray(productVariants.id, group),
            isNull(productVariants.deletedAt),
          ),
        );
    }
  },

  async softDeleteByProductIds(
    productIds: string[],
    updatedBy: string,
  ): Promise<void> {
    if (productIds.length === 0) return;
    const db = await getDb();
    const now = new Date().toISOString();

    for (const group of chunk(productIds, 50)) {
      await db
        .update(productVariants)
        .set({ deletedAt: now, updatedAt: now, updatedBy })
        .where(
          and(
            inArray(productVariants.productId, group),
            isNull(productVariants.deletedAt),
          ),
        );
    }
  },
};
