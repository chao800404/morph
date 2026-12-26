import { env } from "cloudflare:workers";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  storefrontPages,
  storefronts,
  storefrontThemePreviewContentTickets,
  storefrontThemeTemplates,
  type StorefrontPageDocument,
  type StorefrontTemplateType,
} from "@/db/storefront.schema";
import { sumD1BatchSqlDurationMs } from "@/lib/db/d1-batch-timing";
import { normalizeDocumentRowIds } from "@/lib/storefront/editor/normalize-row-ids";
import { storefrontPageDocumentSchema } from "@/lib/validations/storefront-page";

const TEMPLATE_REVISION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseDocumentJson(raw: unknown): StorefrontPageDocument {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return storefrontPageDocumentSchema.parse(value);
}

/**
 * Tickets that order the draft content snapshots written into one Live
 * Preview (storefront.schema.ts, `storefrontThemePreviewContentTickets`).
 */
export const storefrontPreviewContentTicketDal = {
  /**
   * The next ticket for `previewId`, taken in one statement so two callers
   * never share one. Take it before reading the drafts the snapshot is built
   * from: the order of tickets is then the order of what they saw.
   *
   * A ticket the editor takes (a start or a content sync, the default) also
   * records when (`editorSyncedAt`). One an admin save's warm takes
   * (`by: "warm"`) does not, so a warm never makes the preview look used
   * (preview-content-warm.ts).
   */
  async next(
    input: {
      previewId: string;
      storefrontId: string;
      themeId: string;
    },
    options: { by?: "editor" | "warm" } = {},
  ): Promise<number> {
    const db = await getDb();
    const now = new Date().toISOString();
    const byEditor = (options.by ?? "editor") === "editor";
    const [row] = await db
      .insert(storefrontThemePreviewContentTickets)
      .values({
        previewId: input.previewId,
        storefrontId: input.storefrontId,
        themeId: input.themeId,
        ticket: 1,
        editorSyncedAt: byEditor ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: storefrontThemePreviewContentTickets.previewId,
        set: {
          ticket: sql`${storefrontThemePreviewContentTickets.ticket} + 1`,
          ...(byEditor ? { editorSyncedAt: now } : {}),
          updatedAt: now,
        },
      })
      .returning({ ticket: storefrontThemePreviewContentTickets.ticket });
    if (!row || !Number.isSafeInteger(row.ticket) || row.ticket < 1) {
      throw new Error("PREVIEW_CONTENT_TICKET_UNAVAILABLE");
    }
    return row.ticket;
  },

  /**
   * When the editor last took a ticket for `previewId` (a start or a content
   * sync); null when it never did, or when the preview was stopped since.
   * Reads only: what an admin save asks before it writes into a preview, so
   * one the editor has not used lately is left alone
   * (preview-content-warm.ts).
   */
  async lastEditorSyncAt(previewId: string): Promise<string | null> {
    const db = await getDb();
    const [row] = await db
      .select({
        editorSyncedAt: storefrontThemePreviewContentTickets.editorSyncedAt,
      })
      .from(storefrontThemePreviewContentTickets)
      .where(eq(storefrontThemePreviewContentTickets.previewId, previewId))
      .limit(1);
    return row?.editorSyncedAt ?? null;
  },

  /**
   * The preview was stopped: until the editor takes a ticket again, an
   * admin save's warm leaves it alone (`lastEditorSyncAt` reads null). The
   * ticket itself is kept, so the order of tickets never goes back.
   */
  async forgetEditorSync(previewId: string): Promise<void> {
    const db = await getDb();
    await db
      .update(storefrontThemePreviewContentTickets)
      .set({ editorSyncedAt: null })
      .where(eq(storefrontThemePreviewContentTickets.previewId, previewId));
  },

  /** The storefront's active Theme: the one its collections belong to. */
  async activeThemeId(storefrontId: string): Promise<string | null> {
    const db = await getDb();
    const [row] = await db
      .select({ themeId: storefronts.activeThemeId })
      .from(storefronts)
      .where(and(eq(storefronts.id, storefrontId), isNull(storefronts.deletedAt)))
      .limit(1);
    return row?.themeId ?? null;
  },

  /**
   * Every draft a preview snapshot is built from, by the version it is now:
   * each template's draft generation and draft revision, each page's draft
   * revision. Every content write moves one of them (a template write
   * advances its generation; a page write points at a new revision). Read
   * before and after the snapshot's own reads, the two agree only when no
   * write landed between them (docs/astro-theme-plan.md 6.6).
   */
  async readDraftVersions(input: {
    storefrontId: string;
    themeId: string;
  }): Promise<string> {
    const db = await getDb();
    const [templates, pages] = await Promise.all([
      db
        .select({
          id: storefrontThemeTemplates.id,
          generation: storefrontThemeTemplates.draftGeneration,
          revision: storefrontThemeTemplates.draftRevisionId,
        })
        .from(storefrontThemeTemplates)
        .where(
          and(
            eq(storefrontThemeTemplates.themeId, input.themeId),
            isNull(storefrontThemeTemplates.deletedAt),
          ),
        )
        .orderBy(asc(storefrontThemeTemplates.id)),
      db
        .select({
          handle: storefrontPages.handle,
          revision: storefrontPages.draftRevisionId,
          updatedAt: storefrontPages.updatedAt,
        })
        .from(storefrontPages)
        .where(
          and(
            eq(storefrontPages.storefrontId, input.storefrontId),
            isNull(storefrontPages.deletedAt),
          ),
        )
        .orderBy(asc(storefrontPages.handle)),
    ]);
    return JSON.stringify({ templates, pages });
  },

  /**
   * Reads the theme record, all template draft documents, all page draft
   * documents, and the consistency version vector in a single D1 `batch()`
   * transaction so `readPreviewContent` avoids 3 sequential D1 round-trips.
   */
  async readConsistentContentSnapshot(input: {
    storefrontId: string;
    themeId: string;
  }): Promise<{
    theme: {
      id: string;
      framework: string | null;
      previewRuntime: "client" | "start" | null;
      starterVersion: unknown;
    };
    templates: Array<{
      id: string;
      type: StorefrontTemplateType;
      routePath: string | null;
      document: StorefrontPageDocument;
    }>;
    pages: Array<{
      handle: string;
      document: StorefrontPageDocument;
    }>;
    versions: string;
    d1SqlMs: number;
  } | null> {
    const batchResults = (await env.DATABASE.batch([
      env.DATABASE.prepare(
        `SELECT t.id, t.framework, t.preview_runtime AS previewRuntime,
                t.metadata AS metadata
         FROM storefront_themes t
         JOIN storefronts s
           ON s.id = t.storefront_id
          AND s.deleted_at IS NULL
         WHERE t.id = ?1 AND t.storefront_id = ?2 AND t.deleted_at IS NULL
         LIMIT 1`,
      ).bind(input.themeId, input.storefrontId),
      env.DATABASE.prepare(
        `SELECT t.id, t.type, t.route_path AS routePath,
                t.document AS baseDocument,
                tr.document AS draftDocument,
                t.draft_revision_id AS draftRevisionId,
                t.draft_generation AS draftGeneration
         FROM storefront_theme_templates t
         LEFT JOIN storefront_theme_template_revisions tr
           ON tr.id = t.draft_revision_id
          AND tr.template_id = t.id
         WHERE t.theme_id = ?1 AND t.deleted_at IS NULL
         ORDER BY t.id ASC`,
      ).bind(input.themeId),
      env.DATABASE.prepare(
        `SELECT p.handle, p.draft_revision_id AS revision,
                p.updated_at AS updatedAt,
                r.document AS document
         FROM storefront_pages p
         LEFT JOIN storefront_page_revisions r
           ON r.id = p.draft_revision_id
          AND r.page_id = p.id
         WHERE p.storefront_id = ?1 AND p.deleted_at IS NULL
         ORDER BY p.handle ASC`,
      ).bind(input.storefrontId),
    ])) as unknown[];

    const [themeResult, templatesResult, pagesResult] = batchResults as Array<{
      results?: Array<Record<string, unknown>>;
    }>;
    const themeRow = (themeResult?.results ?? [])[0] as
      | {
          id: string;
          framework: string | null;
          previewRuntime: "client" | "start" | null;
          metadata?: unknown;
        }
      | undefined;
    if (!themeRow) return null;

    let starterVersion: unknown;
    const rawMetadata = themeRow.metadata;
    if (typeof rawMetadata === "string") {
      try {
        const parsed = JSON.parse(rawMetadata) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          starterVersion = parsed.starterTemplateVersion;
        }
      } catch {
        starterVersion = undefined;
      }
    } else if (rawMetadata && typeof rawMetadata === "object") {
      starterVersion = (rawMetadata as Record<string, unknown>)
        .starterTemplateVersion;
    }

    const templateRows = (templatesResult?.results ?? []) as Array<{
      id: string;
      type: StorefrontTemplateType;
      routePath: string | null;
      baseDocument: unknown;
      draftDocument: unknown;
      draftRevisionId: string | null;
      draftGeneration: number;
    }>;
    const pageRows = (pagesResult?.results ?? []) as Array<{
      handle: string;
      revision: string | null;
      updatedAt: string;
      document: unknown;
    }>;

    const templates = templateRows.map((row) => {
      const useDraftRevision =
        typeof row.draftRevisionId === "string" &&
        TEMPLATE_REVISION_ID_PATTERN.test(row.draftRevisionId) &&
        row.draftDocument !== null &&
        row.draftDocument !== undefined;
      const parsed = parseDocumentJson(
        useDraftRevision ? row.draftDocument : row.baseDocument,
      );
      return {
        id: row.id,
        type: row.type,
        routePath: row.routePath ?? null,
        document: normalizeDocumentRowIds(parsed, row.id).value,
      };
    });

    const pages: Array<{ handle: string; document: StorefrontPageDocument }> = [];
    for (const row of pageRows) {
      if (row.document === null || row.document === undefined) continue;
      pages.push({
        handle: row.handle,
        document: parseDocumentJson(row.document),
      });
    }

    const versions = JSON.stringify({
      templates: templateRows.map((row) => ({
        id: row.id,
        generation: row.draftGeneration,
        revision: row.draftRevisionId,
      })),
      pages: pageRows.map((row) => ({
        handle: row.handle,
        revision: row.revision,
        updatedAt: row.updatedAt,
      })),
    });

    return {
      theme: {
        id: themeRow.id,
        framework: themeRow.framework ?? null,
        previewRuntime: themeRow.previewRuntime ?? null,
        starterVersion,
      },
      templates,
      pages,
      versions,
      d1SqlMs: sumD1BatchSqlDurationMs(batchResults),
    };
  },
};
