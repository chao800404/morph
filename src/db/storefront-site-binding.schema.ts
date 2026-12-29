import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { timestamps } from "./columns";
import { storefronts } from "./storefront.schema";

/** Kept in step with `SiteBindingType` minus `send_email`, which maps no resource. */
export type StorefrontSiteBindingResourceType = "d1" | "r2" | "kv" | "analytics_engine" | "ratelimit";
/** Kept in step with `SiteEnvironment` (site-binding-types.ts). */
export type StorefrontSiteBindingEnvironment = "publish";

/**
 * Which Cloudflare resource a site's declared binding is bound to, per
 * environment (theme-owned-bindings plan §3a/§3b).
 *
 * The Theme's own config never names a resource: Morph provisions one in the
 * deployment account (`created_by_morph`), or an admin adopts an existing one.
 * Publish binds only what is here (the allow lock); every row is checked
 * against Morph's own resources again at deploy (the deny lock).
 *
 * - `resource_id`: D1 database uuid, KV namespace id, ratelimit namespace id,
 *   or, for R2 (whose identity is its name), the bucket name.
 * - `resource_name`: D1 database name, KV namespace title, R2 bucket name;
 *   null for ratelimit, which names nothing.
 *
 * A resource maps to at most one live row (`..._resource_unique`), so one
 * storefront's binding can never share another's database, and a ratelimit
 * namespace id is unique in the account.
 */
export const storefrontSiteBindings = sqliteTable(
  "storefront_site_bindings",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id")
      .notNull()
      .references(() => storefronts.id, { onDelete: "cascade" }),
    environment: text("environment")
      .$type<StorefrontSiteBindingEnvironment>()
      .notNull(),
    bindingName: text("binding_name").notNull(),
    type: text("type").$type<StorefrontSiteBindingResourceType>().notNull(),
    resourceId: text("resource_id").notNull(),
    resourceName: text("resource_name"),
    createdByMorph: integer("created_by_morph", { mode: "boolean" }).notNull(),
    /** The admin who adopted the resource; null when publish provisioned it. */
    createdBy: text("created_by"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("storefront_site_bindings_binding_unique")
      .on(table.storefrontId, table.environment, table.bindingName)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("storefront_site_bindings_resource_unique")
      .on(table.type, table.resourceId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("storefront_site_bindings_storefront_idx").on(
      table.storefrontId,
      table.environment,
      table.deletedAt,
    ),
  ],
);

export type StorefrontSiteBindingRow = typeof storefrontSiteBindings.$inferSelect;
