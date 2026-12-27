import { env } from "cloudflare:workers";
import Database from "better-sqlite3";
import { and, asc, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import {
  createThemePreviewContentSnapshot,
  previewContentDigest,
} from "@/lib/storefront/compiler/theme-preview-content";
import { normalizeDocumentRowIds } from "@/lib/storefront/editor/normalize-row-ids";
import { storefrontPageDocumentSchema } from "@/lib/validations/storefront-page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontPageDal } from "./storefront-page.dal";
import { storefrontPreviewContentTicketDal } from "./storefront-preview-content-ticket.dal";

vi.mock("cloudflare:workers", () => ({
  env: {
    DATABASE: {
      prepare: (sql: string) => ({
        bind: (...args: any[]) => {
          const hasNumbered = /\?\d+/.test(sql);
          const params = hasNumbered
            ? Object.fromEntries(args.map((val, idx) => [String(idx + 1), val]))
            : args;
          return {
            run: () => {
              const stmt = sqlite.prepare(sql);
              const res = hasNumbered ? stmt.run(params) : stmt.run(...args);
              return { meta: { changes: res.changes, duration: 0.4 } };
            },
            all: () => {
              const stmt = sqlite.prepare(sql);
              const res = hasNumbered ? stmt.all(params) : stmt.all(...args);
              return { results: res, meta: { duration: 0.4 } };
            },
            first: () => {
              const stmt = sqlite.prepare(sql);
              return hasNumbered ? stmt.get(params) : stmt.get(...args);
            },
          };
        },
      }),
      batch: async (statements: Array<any>) => {
        return sqlite.transaction(() =>
          statements.map((s) => {
            if (typeof s.all === "function") return s.all();
            if (typeof s.run === "function") return s.run();
            return {};
          }),
        )();
      },
    },
  },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

const EMPTY_DOC = { version: 1, sections: [] };
const DRAFT_UUID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL,
      framework text,
      preview_runtime text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY NOT NULL,
      theme_id text NOT NULL,
      type text NOT NULL,
      name text NOT NULL,
      route_path text,
      document text NOT NULL,
      draft_revision_id text,
      draft_generation integer NOT NULL DEFAULT 1,
      deleted_at text
    );
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY NOT NULL,
      template_id text NOT NULL,
      version integer NOT NULL,
      document text NOT NULL
    );
    CREATE TABLE storefront_pages (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      title text NOT NULL,
      handle text NOT NULL,
      status text NOT NULL,
      draft_revision_id text,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_page_revisions (
      id text PRIMARY KEY NOT NULL,
      page_id text NOT NULL,
      version integer NOT NULL,
      document text NOT NULL
    );
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('sf-1', 'ch-1', 'Store 1', 'draft', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, framework, preview_runtime, created_at, updated_at)
    VALUES ('th-1', 'sf-1', 'Theme 1', 'draft', 'tanstack-start', 'start', 'now', 'now');
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as unknown as Awaited<
      ReturnType<typeof getDb>
    >,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

describe("storefrontPreviewContentTicketDal.readConsistentContentSnapshot", () => {
  it("reads theme metadata, template draft revisions, page revisions, and matching draft versions in one D1 batch", async () => {
    const baseTemplateDoc = {
      version: 1,
      sections: [
        { id: "hero", type: "hero", enabled: true, props: { heading: "Base" } },
      ],
    };
    const draftTemplateDoc = {
      version: 1,
      sections: [
        {
          id: "hero",
          type: "hero",
          enabled: true,
          props: { heading: "Draft", items: [{ label: "One" }] },
        },
      ],
    };
    const pageDraftDoc = {
      version: 1,
      sections: [
        {
          id: "body",
          type: "body",
          enabled: true,
          props: { title: "About Page" },
        },
      ],
    };

    sqlite.exec(`
      INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, draft_generation)
      VALUES
        ('tpl-b', 'th-1', 'layout', 'Layout', NULL, '${JSON.stringify(baseTemplateDoc)}', NULL, 1),
        ('tpl-a', 'th-1', 'index', 'Home', NULL, '${JSON.stringify(baseTemplateDoc)}', '${DRAFT_UUID}', 4);
      INSERT INTO storefront_theme_template_revisions (id, template_id, version, document)
      VALUES ('${DRAFT_UUID}', 'tpl-a', 2, '${JSON.stringify(draftTemplateDoc)}');
      INSERT INTO storefront_pages (id, storefront_id, title, handle, status, draft_revision_id, updated_at)
      VALUES
        ('pg-1', 'sf-1', 'About', '/about', 'draft', 'page-rev-1', '2026-01-01T00:00:00Z'),
        ('pg-2', 'sf-1', 'Empty', '/empty', 'draft', NULL, '2026-01-01T00:00:00Z');
      INSERT INTO storefront_page_revisions (id, page_id, version, document)
      VALUES ('page-rev-1', 'pg-1', 1, '${JSON.stringify(pageDraftDoc)}');
    `);

    const batchSpy = vi.spyOn(env.DATABASE, "batch");
    const expectedVersions =
      await storefrontPreviewContentTicketDal.readDraftVersions({
        storefrontId: "sf-1",
        themeId: "th-1",
      });

    const snapshot =
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "sf-1",
        themeId: "th-1",
      });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.theme).toEqual({
      id: "th-1",
      framework: "tanstack-start",
      previewRuntime: "start",
      starterVersion: undefined,
    });
    sqlite.exec(
      `UPDATE storefront_themes SET metadata = '{"starterTemplateVersion":1}' WHERE id = 'th-1'`,
    );
    const withVersion =
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "sf-1",
        themeId: "th-1",
      });
    expect(withVersion!.theme.starterVersion).toBe(1);
    expect(snapshot!.versions).toBe(expectedVersions);
    expect(snapshot!.d1SqlMs).toBeCloseTo(1.2, 2);
    expect(snapshot!.pages).toEqual([
      {
        handle: "/about",
        document: expect.objectContaining({
          version: 1,
          sections: [
            expect.objectContaining({
              id: "body",
              props: { title: "About Page" },
            }),
          ],
        }),
      },
    ]);
    const tplA = snapshot!.templates.find((t) => t.id === "tpl-a")!;
    expect(tplA.document.sections[0]?.props.heading).toBe("Draft");
    // normalizeDocumentRowIds assigns deterministic morph-mig- row ids.
    expect(
      (
        tplA.document.sections[0]?.props.items as
          | Array<{ id?: string }>
          | undefined
      )?.[0]?.id,
    ).toMatch(/^morph-mig-/);
  });

  it("returns null for wrong storefront, soft-deleted theme, or soft-deleted storefront", async () => {
    sqlite.exec(`
      INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, draft_generation)
      VALUES ('tpl-1', 'th-1', 'index', 'Home', NULL, '${JSON.stringify(EMPTY_DOC)}', NULL, 1);
    `);

    expect(
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "wrong-sf",
        themeId: "th-1",
      }),
    ).toBeNull();

    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'th-1'",
    );
    expect(
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "sf-1",
        themeId: "th-1",
      }),
    ).toBeNull();

    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = NULL WHERE id = 'th-1'",
    );
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'sf-1'",
    );
    expect(
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "sf-1",
        themeId: "th-1",
      }),
    ).toBeNull();
  });

  it("matches legacy draft read path output across template types, missing revisions, legacy row ids, and isolates tenants/themes", async () => {
    const HOME_REV_UUID = "22222222-2222-4222-8222-222222222222";
    const ABOUT_REV_UUID = "33333333-3333-4333-8333-333333333333";
    const MISSING_REV_UUID = "44444444-4444-4444-8444-444444444444";
    const PAGE_REV_UUID = "55555555-5555-4555-8555-555555555555";
    const OTHER_REV_UUID = "66666666-6666-4666-8666-666666666666";

    const homeBaseDoc = {
      version: 1,
      sections: [{ id: "base-home", type: "hero", props: { title: "Base" } }],
    };
    const homeDraftDoc = {
      version: 1,
      sections: [{ id: "draft-home", type: "hero", props: { title: "Draft Home" } }],
    };
    const legacyAboutDraftDoc = {
      version: 1,
      sections: [
        {
          id: "about-links",
          type: "nav-list",
          props: {
            items: [{ label: "Missing Id" }, { id: "", label: "Blank Id" }],
          },
        },
      ],
    };
    const layoutBaseDoc = {
      version: 1,
      sections: [{ id: "layout-hdr", type: "header", props: { brand: "Morph" } }],
    };
    const productBaseDoc = {
      version: 1,
      sections: [{ id: "prod-main", type: "product-detail", props: {} }],
    };
    const storyPageDoc = {
      version: 1,
      sections: [{ id: "story-1", type: "hero", props: { title: "Our Story" } }],
    };
    const leakDoc = {
      version: 1,
      sections: [{ id: "leak-1", type: "hero", props: { title: "Must Not Leak" } }],
    };

    sqlite.exec(`
      INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
      VALUES ('sf-other', 'ch-other', 'Other Store', 'draft', 'now', 'now');
      INSERT INTO storefront_themes (id, storefront_id, name, status, framework, preview_runtime, created_at, updated_at)
      VALUES
        ('th-2', 'sf-1', 'Other Theme Same Store', 'draft', 'tanstack-start', 'start', 'now', 'now'),
        ('th-other', 'sf-other', 'Other Store Theme', 'draft', 'tanstack-start', 'start', 'now', 'now');

      INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, draft_generation)
      VALUES
        ('tpl-1-home', 'th-1', 'index', 'Home', '/', '${JSON.stringify(homeBaseDoc)}', '${HOME_REV_UUID}', 5),
        ('tpl-2-about', 'th-1', 'page', 'About', '/about', '${JSON.stringify(EMPTY_DOC)}', '${ABOUT_REV_UUID}', 3),
        ('tpl-3-layout', 'th-1', 'layout', 'Layout', NULL, '${JSON.stringify(layoutBaseDoc)}', '${MISSING_REV_UUID}', 2),
        ('tpl-4-product', 'th-1', 'product', 'Product', '/products/*', '${JSON.stringify(productBaseDoc)}', NULL, 1),
        ('tpl-9-th2', 'th-2', 'index', 'Other Theme Home', '/', '${JSON.stringify(leakDoc)}', NULL, 9),
        ('tpl-8-sfother', 'th-other', 'page', 'Other Store Page', '/leak', '${JSON.stringify(leakDoc)}', NULL, 9);

      INSERT INTO storefront_theme_template_revisions (id, template_id, version, document)
      VALUES
        ('${HOME_REV_UUID}', 'tpl-1-home', 2, '${JSON.stringify(homeDraftDoc)}'),
        ('${ABOUT_REV_UUID}', 'tpl-2-about', 1, '${JSON.stringify(legacyAboutDraftDoc)}');

      INSERT INTO storefront_pages (id, storefront_id, title, handle, status, draft_revision_id, updated_at)
      VALUES
        ('pg-1-story', 'sf-1', 'Story', '/story', 'draft', '${PAGE_REV_UUID}', '2026-12-07T01:00:00Z'),
        ('pg-2-faq', 'sf-1', 'FAQ', '/faq', 'draft', NULL, '2026-12-07T02:00:00Z'),
        ('pg-other', 'sf-other', 'Leak', '/leak-page', 'draft', '${OTHER_REV_UUID}', '2026-12-07T03:00:00Z');

      INSERT INTO storefront_page_revisions (id, page_id, version, document)
      VALUES
        ('${PAGE_REV_UUID}', 'pg-1-story', 1, '${JSON.stringify(storyPageDoc)}'),
        ('${OTHER_REV_UUID}', 'pg-other', 1, '${JSON.stringify(leakDoc)}');
    `);

    const db = drizzle(sqlite, { schema: storefrontSchema });
    vi.mocked(getDb).mockReturnValue(db as never);
    const batchSpy = vi.spyOn(env.DATABASE, "batch");

    // 1. Legacy read path: readDraftVersions + per-template revision lookup + storefrontPageDal.listDraftDocuments
    const legacyVersions = await storefrontPreviewContentTicketDal.readDraftVersions({
      storefrontId: "sf-1",
      themeId: "th-1",
    });
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const legacyTemplateRows = await db
      .select({
        id: storefrontSchema.storefrontThemeTemplates.id,
        type: storefrontSchema.storefrontThemeTemplates.type,
        routePath: storefrontSchema.storefrontThemeTemplates.routePath,
        document: storefrontSchema.storefrontThemeTemplates.document,
        draftRevisionId:
          storefrontSchema.storefrontThemeTemplates.draftRevisionId,
      })
      .from(storefrontSchema.storefrontThemeTemplates)
      .where(
        and(
          eq(storefrontSchema.storefrontThemeTemplates.themeId, "th-1"),
          isNull(storefrontSchema.storefrontThemeTemplates.deletedAt),
        ),
      )
      .orderBy(asc(storefrontSchema.storefrontThemeTemplates.id));
    const legacyTemplates = await Promise.all(
      legacyTemplateRows.map(async (template) => {
        let draftDocument = template.document;
        if (
          typeof template.draftRevisionId === "string" &&
          uuidPattern.test(template.draftRevisionId)
        ) {
          const [rev] = await db
            .select({
              document: storefrontSchema.storefrontThemeTemplateRevisions.document,
            })
            .from(storefrontSchema.storefrontThemeTemplateRevisions)
            .where(
              and(
                eq(
                  storefrontSchema.storefrontThemeTemplateRevisions.id,
                  template.draftRevisionId,
                ),
                eq(
                  storefrontSchema.storefrontThemeTemplateRevisions.templateId,
                  template.id,
                ),
              ),
            )
            .limit(1);
          if (rev) {
            draftDocument = rev.document;
          }
        }
        return {
          id: template.id,
          type: template.type,
          routePath: template.routePath ?? null,
          document: normalizeDocumentRowIds(
            storefrontPageDocumentSchema.parse(draftDocument),
            template.id,
          ).value,
        };
      }),
    );
    const legacyPages = await storefrontPageDal.listDraftDocuments("sf-1");
    const legacySnapshot = createThemePreviewContentSnapshot({
      templates: legacyTemplates,
      pages: legacyPages,
    });
    const legacyHash = await previewContentDigest(JSON.stringify(legacySnapshot));

    // 2. New single-transaction D1 batch() read path
    const batched =
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId: "sf-1",
        themeId: "th-1",
      });
    expect(batched).not.toBeNull();
    expect(batchSpy).toHaveBeenCalledTimes(1);

    const batchedSnapshot = createThemePreviewContentSnapshot({
      templates: batched!.templates,
      pages: batched!.pages,
    });
    const batchedHash = await previewContentDigest(JSON.stringify(batchedSnapshot));

    expect(batched!.versions).toBe(legacyVersions);
    expect(batchedSnapshot).toEqual(legacySnapshot);
    expect(batchedHash).toBe(legacyHash);
    expect(JSON.stringify(batchedSnapshot)).not.toContain("Must Not Leak");
    expect(
      (
        batched!.templates
          .find((t) => t.id === "tpl-2-about")
          ?.document.sections[0]?.props as { items: Array<{ id?: string }> }
      ).items.every(
        (item) => typeof item.id === "string" && item.id.startsWith("morph-mig-"),
      ),
    ).toBe(true);
    expect(
      batched!.templates.find((t) => t.id === "tpl-3-layout")?.document,
    ).toEqual(storefrontPageDocumentSchema.parse(layoutBaseDoc));
    expect(batched!.pages.map((p) => p.handle)).toEqual(["/story"]);
  });
});
