import { getDb } from "@/db";
import {
  storefrontSiteBindings,
  type StorefrontSiteBindingResourceType,
} from "@/db/storefront-site-binding.schema";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { SiteEnvironment } from "./site-binding-types";
import type {
  SiteBindingInsert,
  SiteBindingInsertResult,
  SiteBindingRecord,
  SiteBindingStore,
} from "./site-binding-store";

function toRecord(row: typeof storefrontSiteBindings.$inferSelect): SiteBindingRecord {
  return {
    id: row.id,
    storefrontId: row.storefrontId,
    environment: row.environment,
    bindingName: row.bindingName,
    type: row.type,
    resourceId: row.resourceId,
    resourceName: row.resourceName,
    createdByMorph: row.createdByMorph,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Which unique index refused an insert, from the error (or its causes). */
function uniqueViolation(error: unknown): SiteBindingInsertResult | null {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth += 1) {
    const message = current.message;
    if (!message.includes("UNIQUE constraint failed")) continue;
    if (message.includes("binding_name") || message.includes("storefront_site_bindings_binding_unique")) return "binding-taken";
    if (message.includes("resource_id") || message.includes("storefront_site_bindings_resource_unique")) return "resource-taken";
  }
  return null;
}

export const siteBindingDal: SiteBindingStore = {
  async list(storefrontId: string, environment: SiteEnvironment) {
    const db = await getDb();
    const rows = await db
      .select()
      .from(storefrontSiteBindings)
      .where(
        and(
          eq(storefrontSiteBindings.storefrontId, storefrontId),
          eq(storefrontSiteBindings.environment, environment),
          isNull(storefrontSiteBindings.deletedAt),
        ),
      )
      .orderBy(asc(storefrontSiteBindings.bindingName));
    return rows.map(toRecord);
  },
  async listRatelimitNamespaceIds() {
    return siteBindingDal.listMappedResourceIds("ratelimit");
  },
  async listMappedResourceIds(type: StorefrontSiteBindingResourceType) {
    const db = await getDb();
    const rows = await db
      .select({ resourceId: storefrontSiteBindings.resourceId })
      .from(storefrontSiteBindings)
      .where(and(eq(storefrontSiteBindings.type, type), isNull(storefrontSiteBindings.deletedAt)));
    return rows.map((row) => row.resourceId);
  },
  async insert(record: SiteBindingInsert) {
    const db = await getDb();
    try {
      await db.insert(storefrontSiteBindings).values({ ...record, updatedAt: record.createdAt, deletedAt: null });
      return "inserted";
    } catch (error) {
      const violation = uniqueViolation(error);
      if (violation) return violation;
      throw error;
    }
  },
  async remove(id: string, storefrontId: string, now: string) {
    const db = await getDb();
    const removed = await db
      .update(storefrontSiteBindings)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(storefrontSiteBindings.id, id),
          eq(storefrontSiteBindings.storefrontId, storefrontId),
          isNull(storefrontSiteBindings.deletedAt),
        ),
      )
      .returning({ id: storefrontSiteBindings.id });
    return removed.length > 0;
  },
};
