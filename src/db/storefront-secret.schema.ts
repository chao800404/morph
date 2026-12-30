import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { storefronts } from "./storefront.schema";

/**
 * Where a stored secret may be used.
 *
 * Only `publish` exists today: Live Preview and Build Preview receive no
 * secrets at all (owner decision 2026-12-17). It stays a column so a later
 * environment (a real staging site) gets its own values rather than a
 * schema change.
 */
export type StorefrontSecretEnvironment = "publish";

/**
 * Who a secret is for.
 *
 * - `site`: a value the merchant's own Theme Worker will receive (PR-B).
 * - `platform`: a key Morph itself uses server-side (payment, email, AI).
 * - `morph-server-key`: reserved for the scoped server key Morph injects
 *   into its own site Worker (PR-D); never written from the admin.
 */
export type StorefrontSecretKind = "site" | "platform" | "morph-server-key";

/**
 * The secrets vault: one encrypted value per (storefront, environment, name).
 *
 * The value is AES-256-GCM ciphertext; the plaintext is never stored and no
 * DTO or route returns `ciphertext` or `iv`. `last4` is the only part of the
 * value the admin ever sees. Clearing a secret nulls the value columns and
 * keeps the row, so `value_version` keeps counting up and a stale editor's
 * expected version can never match a later value (no ABA).
 */
export const storefrontSecrets = sqliteTable(
  "storefront_secrets",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id")
      .notNull()
      .references(() => storefronts.id, { onDelete: "cascade" }),
    environment: text("environment")
      .$type<StorefrontSecretEnvironment>()
      .notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<StorefrontSecretKind>().notNull(),
    /** Base64 AES-GCM ciphertext (with tag); null once cleared. */
    ciphertext: text("ciphertext"),
    /** Base64 96-bit IV; null once cleared. */
    iv: text("iv"),
    /** Which `MORPH_SECRETS_KEY_V<n>` encrypted the value; null once cleared. */
    keyVersion: integer("key_version"),
    /** OCC counter, bumped by every set, replace and clear. */
    valueVersion: integer("value_version").notNull(),
    /** Last four characters of a value of at least eight; otherwise null. */
    last4: text("last4"),
    /**
     * Whether Live Preview and Build Preview hand the value itself to the
     * site's code. Off, they hand it a placeholder.
     */
    previewReadable: integer("preview_readable", { mode: "boolean" })
      .notNull()
      .default(false),
    updatedBy: text("updated_by").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("storefront_secrets_name_unique").on(
      table.storefrontId,
      table.environment,
      table.name,
    ),
  ],
);

export type StorefrontSecretAuditAction =
  | "set"
  | "replace"
  | "clear"
  | "preview-on"
  | "preview-off";

/**
 * Append-only audit trail of vault writes. It records who changed which
 * name and to which `value_version`, never the value, its ciphertext or its
 * last four characters.
 */
export const storefrontSecretAuditEvents = sqliteTable(
  "storefront_secret_audit_events",
  {
    id: text("id").primaryKey(),
    storefrontId: text("storefront_id").notNull(),
    environment: text("environment")
      .$type<StorefrontSecretEnvironment>()
      .notNull(),
    name: text("name").notNull(),
    action: text("action").$type<StorefrontSecretAuditAction>().notNull(),
    valueVersion: integer("value_version").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("storefront_secret_audit_events_secret").on(
      table.storefrontId,
      table.environment,
      table.name,
    ),
  ],
);
