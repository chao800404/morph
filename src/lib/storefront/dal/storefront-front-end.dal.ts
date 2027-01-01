import { env } from "cloudflare:workers";
import { starterTemplateRows } from "./storefront.dal";
import { defaultPreviewRuntimeForNewTheme } from "../theme-preview-runtime";
import { STOREFRONT_STARTER_TEMPLATE_VERSION } from "../default-storefront-document";

/** A front end that was deleted and can be put back. */
export type DeletedFrontEnd = {
  themeId: string;
  framework: string | null;
  deletedAt: string;
};

/** Someone else changed the site's front end first, or it is not there. */
export class FrontEndChangedError extends Error {}

const ACTIVE = `s.id = ?1 AND s.active_theme_id = ?2 AND s.deleted_at IS NULL`;

/** Fails the whole batch, as the other guards here do, when nothing matches. */
const guard = (exists: string, ...values: unknown[]) =>
  env.DATABASE.prepare(
    `SELECT CASE WHEN EXISTS (${exists}) THEN 1 ELSE json('') END AS ok`,
  ).bind(...values);

/** What a site's pages and entries are kept in, next to its Theme. */
const CONTENT_TABLES = [
  "storefront_pages",
  "storefront_collections",
  "storefront_collection_items",
] as const;

/**
 * Takes the Theme and its content out of use, whole. Every row stays, marked
 * with the one moment it was deleted at: that is the backup, and the site that
 * is live goes on being served from it.
 */
const putAway = (data: {
  storefrontId: string;
  themeId: string;
  at: string;
  by: string;
}) => [
  env.DATABASE.prepare(
    `UPDATE storefront_themes
        SET metadata = json_set(COALESCE(metadata, '{}'), '$.deletedFrontEnd',
              json_object('at', ?2, 'by', ?3, 'name', name, 'status', status)),
            name = name || ' (deleted ' || ?2 || ')',
            status = 'archived',
            release_generation = release_generation + 1,
            updated_at = ?2
      WHERE id = ?1`,
  ).bind(data.themeId, data.at, data.by),
  ...CONTENT_TABLES.map((table) =>
    env.DATABASE.prepare(
      `UPDATE ${table} SET deleted_at = ?2
        WHERE storefront_id = ?1 AND deleted_at IS NULL`,
    ).bind(data.storefrontId, data.at),
  ),
];

const activate = (storefrontId: string, themeId: string, at: string) =>
  env.DATABASE.prepare(
    `UPDATE storefronts SET active_theme_id = ?2, updated_at = ?3 WHERE id = ?1`,
  ).bind(storefrontId, themeId, at);

async function run(statements: D1PreparedStatement[]) {
  try {
    await env.DATABASE.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes("malformed JSON")) {
      throw new FrontEndChangedError();
    }
    throw error;
  }
}

/**
 * The front end of a site as one thing: its Theme (code, files, drafts,
 * comments), its pages and its content entries. Products, orders, customers,
 * domains, media and keys are the store's, and are never touched here.
 */
export const storefrontFrontEndDal = {
  /** Empties the site. Its next visit in the CMS fills the new Theme. */
  async remove(data: {
    storefrontId: string;
    themeId: string;
    userId: string;
    storeId: string;
  }): Promise<{ themeId: string }> {
    const at = new Date().toISOString();
    const themeId = crypto.randomUUID();
    await run([
      guard(
        `SELECT 1 FROM storefronts s WHERE ${ACTIVE}`,
        data.storefrontId,
        data.themeId,
      ),
      ...putAway({ ...data, at, by: data.userId }),
      env.DATABASE.prepare(
        `INSERT INTO storefront_themes
           (id, storefront_id, name, status, preview_runtime, metadata, created_at, updated_at)
         VALUES (?1, ?2, 'Default', 'published', ?3, '{}', ?4, ?4)`,
      ).bind(
        themeId,
        data.storefrontId,
        defaultPreviewRuntimeForNewTheme(STOREFRONT_STARTER_TEMPLATE_VERSION) ??
          null,
        at,
      ),
      ...starterTemplateRows(themeId, at).map((row) =>
        env.DATABASE.prepare(
          `INSERT INTO storefront_theme_templates
             (id, theme_id, type, name, document, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
        ).bind(
          row.id,
          themeId,
          row.type,
          row.name,
          JSON.stringify(row.document),
          at,
        ),
      ),
      activate(data.storefrontId, themeId, at),
      // The dashboard asks where the new site comes from.
      env.DATABASE.prepare(
        `UPDATE stores SET setup_stage = 'site', updated_at = ?2 WHERE id = ?1`,
      ).bind(data.storeId, at),
    ]);
    return { themeId };
  },

  /** Puts a deleted front end back, and the one in its place away. */
  async restore(data: {
    storefrontId: string;
    themeId: string;
    restoreThemeId: string;
    userId: string;
  }): Promise<void> {
    const at = new Date().toISOString();
    await run([
      guard(
        `SELECT 1 FROM storefronts s
           JOIN storefront_themes th ON th.storefront_id = s.id
          WHERE ${ACTIVE} AND th.id = ?3 AND th.deleted_at IS NULL
            AND json_extract(th.metadata, '$.deletedFrontEnd.at') IS NOT NULL`,
        data.storefrontId,
        data.themeId,
        data.restoreThemeId,
      ),
      ...putAway({ ...data, at, by: data.userId }),
      // Only what went away with it: a page deleted before that stays deleted.
      ...CONTENT_TABLES.map((table) =>
        env.DATABASE.prepare(
          `UPDATE ${table} SET deleted_at = NULL
            WHERE storefront_id = ?1 AND deleted_at = (
              SELECT json_extract(metadata, '$.deletedFrontEnd.at')
                FROM storefront_themes WHERE id = ?2)`,
        ).bind(data.storefrontId, data.restoreThemeId),
      ),
      env.DATABASE.prepare(
        `UPDATE storefront_themes
            SET name = json_extract(metadata, '$.deletedFrontEnd.name'),
                status = json_extract(metadata, '$.deletedFrontEnd.status'),
                metadata = json_remove(metadata, '$.deletedFrontEnd'),
                updated_at = ?2
          WHERE id = ?1`,
      ).bind(data.restoreThemeId, at),
      activate(data.storefrontId, data.restoreThemeId, at),
    ]);
  },

  /** The deleted ones, the latest first. */
  async listDeleted(storefrontId: string): Promise<DeletedFrontEnd[]> {
    const { results } = await env.DATABASE.prepare(
      `SELECT id AS themeId, framework,
              json_extract(metadata, '$.deletedFrontEnd.at') AS deletedAt
         FROM storefront_themes
        WHERE storefront_id = ?1 AND status = 'archived' AND deleted_at IS NULL
          AND json_extract(metadata, '$.deletedFrontEnd.at') IS NOT NULL
        ORDER BY deletedAt DESC
        LIMIT 20`,
    )
      .bind(storefrontId)
      .all<DeletedFrontEnd>();
    return results;
  },
};
