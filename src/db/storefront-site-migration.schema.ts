import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { storefronts } from "./storefront.schema";

export type StorefrontSiteMigrationRunStatus = "applying" | "applied" | "failed";

/** One file a run applied or attempted, with the digest it had then. */
export type StorefrontSiteMigrationRunFile = { name: string; sha256: string };

/**
 * Morph's record of the site D1 migrations each publish applied
 * (`site-d1-migrations.ts`), one row per publish and mapped database.
 *
 * Wrangler's own `d1_migrations` table inside the site's database names what
 * ran but not what the file held, so the digests here are what proves an
 * applied migration was not edited since. A row is written as `applying`
 * before the remote apply, so its digests count even if the outcome is never
 * recorded. Rows are never updated except for that outcome, and never
 * deleted by a rollback: schema is forward-only.
 *
 * `release_id` is plain text: a publish whose deployment then fails has its
 * release removed again, while what it applied to the site's database stays.
 */
export const storefrontSiteMigrationRuns = sqliteTable(
  "storefront_site_migration_runs",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id")
      .notNull()
      .references(() => storefronts.id, { onDelete: "cascade" }),
    environment: text("environment").$type<"publish">().notNull(),
    releaseId: text("release_id").notNull(),
    themeBuildId: text("theme_build_id").notNull(),
    bindingName: text("binding_name").notNull(),
    databaseId: text("database_id").notNull(),
    status: text("status").$type<StorefrontSiteMigrationRunStatus>().notNull(),
    files: text("files", { mode: "json" })
      .$type<StorefrontSiteMigrationRunFile[]>()
      .notNull(),
    /** Time Travel bookmark taken just before the apply. */
    bookmark: text("bookmark").notNull(),
    /** Session user who confirmed destructive statements, when there were any. */
    destructiveConfirmedBy: text("destructive_confirmed_by"),
    /** The failing file and D1 error, scrubbed; null unless failed. */
    error: text("error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("storefront_site_migration_runs_database_idx").on(
      table.storefrontId,
      table.environment,
      table.databaseId,
    ),
  ],
);
