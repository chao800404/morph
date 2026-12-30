import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { storefronts } from "./storefront.schema";

/**
 * - `asked`: the site tried to reach it from a preview or a build, and was
 *   refused; an admin may allow it.
 * - `approved`: previews and builds may reach it.
 * - `removed`: an approval taken back. The row stays, so `version` keeps
 *   counting and a stale editor's expected version never matches again.
 */
export type StorefrontExternalHostStatus = "asked" | "approved" | "removed";

/** The hosts outside Morph a site asked for or may reach, one per origin. */
export const storefrontExternalHosts = sqliteTable(
  "storefront_external_hosts",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id")
      .notNull()
      .references(() => storefronts.id, { onDelete: "cascade" }),
    /** `https://<hostname>`, exactly as requests are compared. */
    origin: text("origin").notNull(),
    status: text("status").$type<StorefrontExternalHostStatus>().notNull(),
    /** The site secrets put into requests to it (site-secret-placeholder.ts). */
    secretNames: text("secret_names", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    /** OCC counter, bumped by every change. */
    version: integer("version").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("storefront_external_hosts_origin_unique").on(
      table.storefrontId,
      table.origin,
    ),
  ],
);

export type StorefrontExternalHostAuditAction =
  | "approve"
  | "remove"
  | "secrets";

/** Append-only: who allowed or removed which host, and with which secrets. */
export const storefrontExternalHostAuditEvents = sqliteTable(
  "storefront_external_host_audit_events",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id").notNull(),
    origin: text("origin").notNull(),
    action: text("action").$type<StorefrontExternalHostAuditAction>().notNull(),
    secretNames: text("secret_names", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    version: integer("version").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("storefront_external_host_audit_events_host").on(
      table.storefrontId,
      table.origin,
    ),
  ],
);
