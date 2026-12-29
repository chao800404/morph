import { env } from "cloudflare:workers";
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontThemeFileDal } from "./storefront-theme-file.dal";
import {
  createStarterThemeWorkspaceUpgradePlan,
  starterThemeWorkspaceFiles,
} from "../starter-theme-files";
import { LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE } from "../starter-theme-v3-files";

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
              const upper = sql.trim().toUpperCase();
              if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
                const res = hasNumbered ? stmt.all(params) : stmt.all(...args);
                return { results: res };
              }
              const res = hasNumbered ? stmt.run(params) : stmt.run(...args);
              return { meta: { changes: res.changes } };
            },
            all: () => {
              const stmt = sqlite.prepare(sql);
              const res = hasNumbered ? stmt.all(params) : stmt.all(...args);
              return { results: res };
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
            if (typeof s.run === "function") return s.run();
            if (typeof s.all === "function") return s.all();
            return {};
          }),
        )();
      },
    },
  },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));
/**
 * Which Starter paths count as needing the full Start preview. Null keeps the
 * real detection (from Starter 32 it finds `src/morph/content.ts`); a list
 * stands in for a Starter whose files do or, empty, for one whose files do
 * not, so the init's condition runs on real SQLite either way.
 */
const startPreview = vi.hoisted(() => ({
  requiredPaths: null as null | readonly string[],
}));
vi.mock("../starter-upgrade-start-preview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../starter-upgrade-start-preview")>();
  return {
    ...actual,
    starterPlanFilesRequiringStartPreview: (
      files: ReadonlyArray<{ path: string; content: string }>,
    ) =>
      startPreview.requiredPaths === null
        ? actual.starterPlanFilesRequiringStartPreview(files)
        : files
            .map((file) => file.path)
            .filter((path) => startPreview.requiredPaths!.includes(path))
            .sort(),
  };
});

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      domain text,
      status text NOT NULL,
      active_theme_id text,
      active_release_id text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
      framework text,
      preview_runtime text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_files (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      path text NOT NULL,
      content text NOT NULL,
      mime_type text,
      is_entry integer DEFAULT 0,
      version integer DEFAULT 1,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text,
      encoding text DEFAULT 'utf8' NOT NULL,
      blob_digest text,
      size_bytes integer,
      last_write_attempt_id text
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      revision_number integer NOT NULL,
      source_generation integer,
      message text,
      source text,
      snapshot text,
      source_manifest text,
      source_index text,
      created_by text,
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
      document text NOT NULL DEFAULT '{"version":1,"sections":[]}',
      draft_revision_id text,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY NOT NULL,
      template_id text NOT NULL,
      version integer NOT NULL,
      document text NOT NULL,
      created_by text,
      created_at text NOT NULL,
      published_at text
    );
    CREATE UNIQUE INDEX storefront_theme_templates_active_name_unique
      ON storefront_theme_templates (theme_id, type, name)
      WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX storefront_theme_templates_active_route_unique
      ON storefront_theme_templates (theme_id, route_path)
      WHERE route_path IS NOT NULL AND deleted_at IS NULL;
    CREATE TABLE storefront_theme_route_document_moves (
      id text PRIMARY KEY NOT NULL,
      theme_id text NOT NULL,
      from_route_path text NOT NULL,
      to_route_path text NOT NULL,
      source_generation integer NOT NULL,
      sequence integer NOT NULL,
      created_at text NOT NULL
    );
    CREATE TABLE storefront_content_publication_items (
      id text PRIMARY KEY NOT NULL,
      item_type text NOT NULL,
      content_id text NOT NULL,
      metadata text NOT NULL DEFAULT '{}',
      deleted_at text
    );
    CREATE UNIQUE INDEX storefront_theme_files_unique_path_idx
    ON storefront_theme_files (storefront_id, theme_id, path)
    WHERE deleted_at IS NULL;
  `);

  sqlite.exec(`
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'draft', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, created_at, updated_at)
    VALUES ('theme-a', 'storefront-a', 'Theme A', 'draft', 1, 'now', 'now');
  `);

  const db = drizzle(sqlite, { schema: storefrontSchema });
  vi.mocked(getDb).mockResolvedValue(db as any);
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
});

/** theme-a records the full Start preview, as an author who switched has. */
function recordStart() {
  sqlite
    .prepare(
      "UPDATE storefront_themes SET preview_runtime = 'start' WHERE id = 'theme-a'",
    )
    .run();
}

describe("storefront theme file DAL", () => {
  it("persists a write-attempt receipt and clears it on a later ordinary save", async () => {
    const created = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/components/Hero.tsx",
      "export const Hero = () => null;",
      "text/typescript",
      { expectedSourceGeneration: 1, expectMissing: true },
    );
    const writeAttemptId = "00000000-0000-4000-8000-000000000001";
    const saved = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/components/Hero.tsx",
      "export const Hero = () => <main />;",
      "text/typescript",
      {
        expectedSourceGeneration: 2,
        expectedFileId: created.id,
        expectedVersion: created.version,
        writeAttemptId,
      },
    );

    expect(saved.lastWriteAttemptId).toBe(writeAttemptId);
    const snapshot = await storefrontThemeFileDal.listWorkspaceEntries(
      "storefront-a",
      "theme-a",
    );
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({
      path: "src/components/Hero.tsx",
      lastWriteAttemptId: writeAttemptId,
    });
    expect(
      (await storefrontThemeFileDal.listFiles("storefront-a", "theme-a"))[0]
        ?.lastWriteAttemptId,
    ).toBe(writeAttemptId);
    expect(
      (
        await storefrontThemeFileDal.getFileByPath(
          "storefront-a",
          "theme-a",
          "src/components/Hero.tsx",
        )
      )?.lastWriteAttemptId,
    ).toBe(writeAttemptId);

    const [updated] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/components/Hero.tsx",
          content: "export const Hero = () => <main />;",
          expectedFileId: saved.id,
          expectedVersion: saved.version,
        },
      ],
      { expectedSourceGeneration: 3 },
    );
    expect(updated?.lastWriteAttemptId).toBeUndefined();
    const afterOrdinarySave = await storefrontThemeFileDal.listWorkspaceEntries(
      "storefront-a",
      "theme-a",
    );
    expect(afterOrdinarySave[0]).not.toHaveProperty("lastWriteAttemptId");
    expect(
      (
        await storefrontThemeFileDal.getFileByPath(
          "storefront-a",
          "theme-a",
          "src/components/Hero.tsx",
        )
      )?.lastWriteAttemptId,
    ).toBeUndefined();
  });

  it("replaces receipts per file, clears them on delete, and binds a recreated file to its own receipt", async () => {
    const [first, second] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/components/First.tsx",
          content: "export const First = () => null;",
          expectMissing: true,
        },
        {
          path: "src/components/Second.tsx",
          content: "export const Second = () => null;",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const previousReceipt = "00000000-0000-4000-8000-000000000011";
    const [firstWithReceipt, secondWithReceipt] =
      await storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: first!.path,
            content: first!.content,
            expectedFileId: first!.id,
            expectedVersion: first!.version,
            writeAttemptId: previousReceipt,
          },
          {
            path: second!.path,
            content: second!.content,
            expectedFileId: second!.id,
            expectedVersion: second!.version,
            writeAttemptId: previousReceipt,
          },
        ],
        { expectedSourceGeneration: 2 },
      );
    expect(firstWithReceipt?.lastWriteAttemptId).toBe(previousReceipt);
    expect(secondWithReceipt?.lastWriteAttemptId).toBe(previousReceipt);

    const replacementReceipt = "00000000-0000-4000-8000-000000000012";
    const [firstReplaced, secondCleared] =
      await storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: first!.path,
            content: "export const First = () => <main />;",
            expectedFileId: firstWithReceipt!.id,
            expectedVersion: firstWithReceipt!.version,
            writeAttemptId: replacementReceipt,
          },
          {
            path: second!.path,
            content: "export const Second = () => <main />;",
            expectedFileId: secondWithReceipt!.id,
            expectedVersion: secondWithReceipt!.version,
          },
        ],
        { expectedSourceGeneration: 3 },
      );
    expect(firstReplaced?.lastWriteAttemptId).toBe(replacementReceipt);
    expect(secondCleared?.lastWriteAttemptId).toBeUndefined();

    await storefrontThemeFileDal.saveFilesBatch("storefront-a", "theme-a", [], {
      expectedSourceGeneration: 4,
      deletions: [
        {
          path: first!.path,
          expectedFileId: firstReplaced!.id,
          expectedVersion: firstReplaced!.version,
        },
      ],
    });
    const deleted = sqlite
      .prepare(
        `SELECT last_write_attempt_id, deleted_at FROM storefront_theme_files WHERE id = ?`,
      )
      .get(firstReplaced!.id) as {
      last_write_attempt_id: string | null;
      deleted_at: string | null;
    };
    expect(deleted.last_write_attempt_id).toBeNull();
    expect(deleted.deleted_at).not.toBeNull();

    const recreatedReceipt = "00000000-0000-4000-8000-000000000013";
    const recreated = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      first!.path,
      "export const First = () => <aside />;",
      "text/typescript",
      {
        expectedSourceGeneration: 5,
        expectMissing: true,
        writeAttemptId: recreatedReceipt,
      },
    );
    expect(recreated.id).not.toBe(firstReplaced!.id);
    expect(recreated.lastWriteAttemptId).toBe(recreatedReceipt);
  });

  it("rolls back a file receipt and source generation when a later batch mutation fails", async () => {
    const created = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/components/Hero.tsx",
      "export const Hero = () => null;",
      "text/typescript",
      { expectedSourceGeneration: 1, expectMissing: true },
    );
    const attemptId = "00000000-0000-4000-8000-000000000021";

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: created.path,
            content: "export const Hero = () => <main />;",
            expectedFileId: created.id,
            expectedVersion: created.version,
            writeAttemptId: attemptId,
          },
          {
            path: "src/components/Duplicate.tsx",
            content: "export const Duplicate = () => null;",
            expectMissing: true,
            writeAttemptId: attemptId,
          },
          {
            path: "src/components/Duplicate.tsx",
            content: "export const Duplicate = () => <main />;",
            expectMissing: true,
            writeAttemptId: "00000000-0000-4000-8000-000000000022",
          },
        ],
        { expectedSourceGeneration: 2 },
      ),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");

    const unchanged = await storefrontThemeFileDal.getFileByPath(
      "storefront-a",
      "theme-a",
      created.path,
    );
    expect(unchanged).toMatchObject({
      id: created.id,
      content: created.content,
      version: created.version,
    });
    expect(unchanged?.lastWriteAttemptId).toBeUndefined();
    await expect(
      storefrontThemeFileDal.getFileByPath(
        "storefront-a",
        "theme-a",
        "src/components/Duplicate.tsx",
      ),
    ).resolves.toBeNull();
    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
  });

  it("does not persist a receipt when the file version compare-and-swap is rejected", async () => {
    const created = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/components/Hero.tsx",
      "export const Hero = () => null;",
      "text/typescript",
      { expectedSourceGeneration: 1, expectMissing: true },
    );
    const attemptId = "00000000-0000-4000-8000-000000000031";

    await expect(
      storefrontThemeFileDal.saveFile(
        "storefront-a",
        "theme-a",
        created.path,
        "export const Hero = () => <main />;",
        "text/typescript",
        {
          expectedSourceGeneration: 2,
          expectedFileId: created.id,
          expectedVersion: created.version + 1,
          writeAttemptId: attemptId,
        },
      ),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");

    const unchanged = await storefrontThemeFileDal.getFileByPath(
      "storefront-a",
      "theme-a",
      created.path,
    );
    expect(unchanged).toMatchObject({
      id: created.id,
      content: created.content,
      version: created.version,
    });
    expect(unchanged?.lastWriteAttemptId).toBeUndefined();
    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
  });

  it("applies migration 0083 to existing file data without changing its contents", () => {
    const migrationDb = new Database(":memory:");
    try {
      migrationDb.exec(`
        CREATE TABLE storefront_theme_files (
          id text PRIMARY KEY NOT NULL,
          content text NOT NULL
        );
        INSERT INTO storefront_theme_files (id, content)
        VALUES ('existing-file', 'export const Hero = () => <main />;');
      `);

      const migration = readFileSync(
        "drizzle/0083_style_replay_causal_receipt.sql",
        "utf8",
      );
      migrationDb.exec(migration);

      expect(
        migrationDb
          .prepare(
            "SELECT id, content, last_write_attempt_id FROM storefront_theme_files",
          )
          .get(),
      ).toEqual({
        id: "existing-file",
        content: "export const Hero = () => <main />;",
        last_write_attempt_id: null,
      });
    } finally {
      migrationDb.close();
    }
  });

  it("applies migration 0083 on the real 0082 schema with rows, leaving rows and existing columns unchanged", () => {
    // The schema 0083 meets in a deployed database: every migration before it,
    // in the order wrangler applies `migrations_dir` (file name), not a
    // hand-written stand-in for `storefront_theme_files`.
    const migrationDb = new Database(":memory:");
    const refused: string[] = [];
    const refusedSql: string[] = [];
    try {
      const files = readdirSync("drizzle")
        .filter((file) => file.endsWith(".sql"))
        .sort();
      expect(files).toContain("0082_preview_access_resolved_grant.sql");
      for (const file of files) {
        if (file >= "0083") break;
        const sql = readFileSync(`drizzle/${file}`, "utf8");
        const statements = sql.split("--> statement-breakpoint");
        statements.forEach((statement, index) => {
          if (!statement.replace(/--.*$/gm, "").trim()) return;
          try {
            migrationDb.exec(statement);
          } catch {
            refused.push(`${file}#${index}`);
            refusedSql.push(statement);
          }
        });
      }
      // better-sqlite3 is built without double-quoted string literals, which
      // two old `users` table rebuild copies use. Each refused statement is
      // named exactly (file and statement index); any other refusal, or a
      // second one in the same file, fails here instead of being skipped.
      expect(refused).toEqual([
        "0005_curly_blazing_skull.sql#13",
        "0007_concerned_vapor.sql#2",
      ]);
      for (const statement of refusedSql) {
        expect(statement).toMatch(/INSERT INTO `__new_users`/);
        expect(statement).not.toMatch(/storefront_theme_files/);
      }

      migrationDb.exec(`
        INSERT INTO storefronts (id, sales_channel_id, name, created_at, updated_at)
        VALUES ('storefront-m', 'channel-m', 'Store', '2026-01-01', '2026-01-01');
        INSERT INTO storefront_themes (id, storefront_id, name, created_at, updated_at)
        VALUES ('theme-m', 'storefront-m', 'Theme', '2026-01-01', '2026-01-01');
        INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, mime_type, is_entry,
           created_at, updated_at, deleted_at, version)
        VALUES
          ('file-text', 'storefront-m', 'theme-m', 'src/components/Hero.tsx',
           'export const Hero = () => <main />;', 'text/typescript', 1,
           '2026-01-01', '2026-01-02', NULL, 7),
          ('file-deleted', 'storefront-m', 'theme-m', 'src/old.tsx',
           'export {};', 'text/typescript', 0,
           '2026-01-01', '2026-01-03', '2026-01-04', 2);
        INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, mime_type, is_entry,
           created_at, updated_at, version, encoding, blob_digest, size_bytes)
        VALUES
          ('file-binary', 'storefront-m', 'theme-m', 'public/logo.png', '',
           'image/png', 0, '2026-01-01', '2026-01-05', 3, 'binary',
           '${"a".repeat(64)}', 128);
      `);

      const columnsOf = () =>
        (
          migrationDb
            .prepare("PRAGMA table_info(storefront_theme_files)")
            .all() as Array<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: unknown;
            pk: number;
          }>
        ).map(({ name, type, notnull, dflt_value, pk }) => ({
          name,
          type,
          notnull,
          dflt_value,
          pk,
        }));
      const schemaObjects = () =>
        migrationDb
          .prepare(
            "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'storefront_theme_files' AND type != 'table' ORDER BY name",
          )
          .all();
      const rowsOf = (columns: readonly string[]) =>
        migrationDb
          .prepare(
            `SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM storefront_theme_files ORDER BY id`,
          )
          .all();

      const columnsBefore = columnsOf();
      const namesBefore = columnsBefore.map((column) => column.name);
      expect(namesBefore).not.toContain("last_write_attempt_id");
      const rowsBefore = rowsOf(namesBefore);
      const objectsBefore = schemaObjects();
      expect(rowsBefore).toHaveLength(3);

      migrationDb.exec(
        readFileSync("drizzle/0083_style_replay_causal_receipt.sql", "utf8"),
      );

      expect(columnsOf()).toEqual([
        ...columnsBefore,
        {
          name: "last_write_attempt_id",
          type: "TEXT",
          notnull: 0,
          dflt_value: null,
          pk: 0,
        },
      ]);
      expect(rowsOf(namesBefore)).toEqual(rowsBefore);
      expect(schemaObjects()).toEqual(objectsBefore);
      expect(
        migrationDb
          .prepare(
            "SELECT id, last_write_attempt_id FROM storefront_theme_files ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "file-binary", last_write_attempt_id: null },
        { id: "file-deleted", last_write_attempt_id: null },
        { id: "file-text", last_write_attempt_id: null },
      ]);
    } finally {
      migrationDb.close();
    }
  });

  it("increments source_generation on saveFilesBatch", async () => {
    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(1);

    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "export default function() { return <div>Home</div>; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(2);
  });

  it("writes and removes in one batch, which is what a move is", async () => {
    const [created] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/components/Card.tsx",
          content: "export default function Card() { return <div />; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/components/ui/Card.tsx",
          content: created.content,
          expectMissing: true,
        },
      ],
      {
        expectedSourceGeneration: 2,
        deletions: [
          {
            path: created.path,
            expectedFileId: created.id,
            expectedVersion: created.version,
          },
        ],
      },
    );

    const paths = (
      await storefrontThemeFileDal.listFiles("storefront-a", "theme-a")
    ).map((file) => file.path);

    // Both halves land together: writing without removing duplicates the file,
    // removing without writing loses it.
    expect(paths).toContain("src/components/ui/Card.tsx");
    expect(paths).not.toContain("src/components/Card.tsx");
  });

  it("moves a route-owned document and freezes its old publication path", async () => {
    const [routeFile] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/routes/about.tsx",
          content: 'export const Route = createFileRoute("/about")({});',
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );
    sqlite.exec(`
      INSERT INTO storefront_theme_templates
        (id, theme_id, type, name, route_path, updated_at)
      VALUES ('about-document', 'theme-a', 'page', '/about', '/about', 'now');
      INSERT INTO storefront_content_publication_items
        (id, item_type, content_id, metadata)
      VALUES ('old-release', 'template', 'about-document', '{}');
      INSERT INTO storefront_content_publication_items
        (id, item_type, content_id, metadata)
      VALUES ('older-snapshot', 'template', 'about-document', '{"routePath":"/legacy-about"}');
    `);

    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/routes/company.tsx",
          content: 'export const Route = createFileRoute("/company")({});',
          expectMissing: true,
        },
      ],
      {
        expectedSourceGeneration: 2,
        deletions: [
          {
            path: routeFile!.path,
            expectedFileId: routeFile!.id,
            expectedVersion: routeFile!.version,
          },
        ],
        routePathMoves: [
          {
            fromSourcePath: "src/routes/about.tsx",
            toSourcePath: "src/routes/company.tsx",
          },
        ],
      },
    );

    expect(
      sqlite
        .prepare(
          "SELECT route_path FROM storefront_theme_templates WHERE id = 'about-document'",
        )
        .get(),
    ).toEqual({ route_path: "/company" });
    expect(
      sqlite
        .prepare(
          "SELECT metadata FROM storefront_content_publication_items WHERE id = 'old-release'",
        )
        .get(),
    ).toEqual({ metadata: '{"routePath":"/about"}' });
    expect(
      sqlite
        .prepare(
          "SELECT metadata FROM storefront_content_publication_items WHERE id = 'older-snapshot'",
        )
        .get(),
    ).toEqual({ metadata: '{"routePath":"/legacy-about"}' });
  });

  describe("rolling back across a route move", () => {
    const aboutRoute = {
      path: "src/routes/about.tsx",
      content: 'export const Route = createFileRoute("/about")({});',
    };

    /** Saves /about as revision #1 (generation 2). */
    async function saveAboutRevision() {
      const [routeFile] = await storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [{ ...aboutRoute, expectMissing: true }],
        { expectedSourceGeneration: 1, createRevision: true },
      );
      return routeFile!;
    }

    /** Renames /about to /company (generation 3). */
    async function renameAboutToCompany(routeFile: {
      path: string;
      id: string;
      version: number;
    }) {
      await storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/company.tsx",
            content: 'export const Route = createFileRoute("/company")({});',
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 2,
          deletions: [
            {
              path: routeFile.path,
              expectedFileId: routeFile.id,
              expectedVersion: routeFile.version,
            },
          ],
          routePathMoves: [
            {
              fromSourcePath: "src/routes/about.tsx",
              toSourcePath: "src/routes/company.tsx",
            },
          ],
        },
      );
    }

    /** What `ensureRouteTemplate` creates on a route's first content write. */
    const createRouteDocument = (id: string, path: string) =>
      sqlite
        .prepare(
          `INSERT INTO storefront_theme_templates
             (id, theme_id, type, name, route_path, updated_at)
           VALUES (?, 'theme-a', 'page', ?, ?, 'now')`,
        )
        .run(id, path, path);

    const placement = (id: string) =>
      sqlite
        .prepare(
          "SELECT route_path, name FROM storefront_theme_templates WHERE id = ?",
        )
        .get(id);

    const rollBackToAbout = () =>
      storefrontThemeFileDal.rollbackToRevision("storefront-a", "theme-a", 1, {
        expectedSourceGeneration: 3,
      });

    it("carries the document back with its route, name and all", async () => {
      const routeFile = await saveAboutRevision();
      createRouteDocument("about-document", "/about");
      await renameAboutToCompany(routeFile);
      expect(placement("about-document")).toEqual({
        route_path: "/company",
        name: "/company",
      });

      const files = await rollBackToAbout();

      expect(files.map((file) => file.path)).toEqual(["src/routes/about.tsx"]);
      expect(placement("about-document")).toEqual({
        route_path: "/about",
        name: "/about",
      });
      // The move back is recorded too, so rolling the rollback back works.
      expect(
        sqlite
          .prepare(
            `SELECT from_route_path, to_route_path, source_generation
             FROM storefront_theme_route_document_moves
             ORDER BY source_generation`,
          )
          .all(),
      ).toEqual([
        {
          from_route_path: "/about",
          to_route_path: "/company",
          source_generation: 3,
        },
        {
          from_route_path: "/company",
          to_route_path: "/about",
          source_generation: 4,
        },
      ]);
    });

    it("carries content first written after the route was renamed", async () => {
      const routeFile = await saveAboutRevision();
      await renameAboutToCompany(routeFile);
      // /about had no document when it moved; /company's first write made one.
      createRouteDocument("written-later", "/company");

      await expect(
        storefrontThemeFileDal.planRouteDocumentRollback(
          "storefront-a",
          "theme-a",
          {
            sourceGeneration: 2,
            paths: [aboutRoute.path],
          },
        ),
      ).resolves.toMatchObject({
        ok: true,
        documentMoves: [
          {
            templateId: "written-later",
            fromRoutePath: "/company",
            toRoutePath: "/about",
          },
        ],
      });
      await rollBackToAbout();
      expect(placement("written-later")).toEqual({
        route_path: "/about",
        name: "/about",
      });
    });

    it("lets the old path get a document of its own after a rename", async () => {
      const routeFile = await saveAboutRevision();
      createRouteDocument("about-document", "/about");
      await renameAboutToCompany(routeFile);

      // Would hit the (theme, type, name) index if the name stayed /about.
      expect(() => createRouteDocument("new-about", "/about")).not.toThrow();
    });

    it("refuses when the old path has a document of its own again", async () => {
      const routeFile = await saveAboutRevision();
      createRouteDocument("about-document", "/about");
      await renameAboutToCompany(routeFile);
      createRouteDocument("new-about", "/about");

      await expect(rollBackToAbout()).rejects.toThrow(
        "ROLLBACK_ROUTE_DOCUMENT_CONFLICT",
      );
      expect(placement("about-document")).toEqual({
        route_path: "/company",
        name: "/company",
      });
      await expect(
        storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
      ).resolves.toBe(3);
    });

    it("refuses a revision without its generation that would strand content", async () => {
      const routeFile = await saveAboutRevision();
      createRouteDocument("about-document", "/about");
      await renameAboutToCompany(routeFile);
      sqlite.exec(
        "UPDATE storefront_theme_revisions SET source_generation = NULL",
      );

      await expect(rollBackToAbout()).rejects.toThrow(
        "ROLLBACK_ROUTE_DOCUMENT_CONFLICT",
      );
      expect(placement("about-document")).toEqual({
        route_path: "/company",
        name: "/company",
      });
    });

    it("allows a revision without its generation when no content is stranded", async () => {
      await saveAboutRevision();
      createRouteDocument("about-document", "/about");
      await storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/team.tsx",
            content: 'export const Route = createFileRoute("/team")({});',
            expectMissing: true,
          },
        ],
        { expectedSourceGeneration: 2 },
      );
      sqlite.exec(
        "UPDATE storefront_theme_revisions SET source_generation = NULL",
      );

      const files = await rollBackToAbout();
      expect(files.map((file) => file.path)).toEqual([aboutRoute.path]);
      expect(placement("about-document")).toEqual({
        route_path: "/about",
        name: "/about",
      });
    });
  });

  it("refuses to move a page document onto a path another document is named after", async () => {
    const [routeFile] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/routes/about.tsx",
          content: 'export const Route = createFileRoute("/about")({});',
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );
    sqlite.exec(`
      INSERT INTO storefront_theme_templates
        (id, theme_id, type, name, route_path, updated_at)
      VALUES
        ('about-document', 'theme-a', 'page', '/about', '/about', 'now'),
        ('stale-name', 'theme-a', 'page', '/company', NULL, 'now');
    `);

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/company.tsx",
            content: 'export const Route = createFileRoute("/company")({});',
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 2,
          deletions: [
            {
              path: routeFile!.path,
              expectedFileId: routeFile!.id,
              expectedVersion: routeFile!.version,
            },
          ],
          routePathMoves: [
            {
              fromSourcePath: "src/routes/about.tsx",
              toSourcePath: "src/routes/company.tsx",
            },
          ],
        },
      ),
    ).rejects.toThrow("ROUTE_DOCUMENT_MOVE_CONFLICT");
  });

  it("refuses to move an owned page document onto a shared template route", async () => {
    sqlite.exec(`
      INSERT INTO storefront_theme_templates
        (id, theme_id, type, name, route_path, updated_at)
      VALUES ('about-document', 'theme-a', 'page', '/about', '/about', 'now');
    `);

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/products/new.tsx",
            content:
              "export const Route = createFileRoute('/products/new')({});",
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 1,
          deletions: [
            {
              path: "src/routes/about.tsx",
              expectedFileId: "route-file",
              expectedVersion: 1,
            },
          ],
          routePathMoves: [
            {
              fromSourcePath: "src/routes/about.tsx",
              toSourcePath: "src/routes/products/new.tsx",
            },
          ],
        },
      ),
    ).rejects.toThrow("ROUTE_DOCUMENT_MOVE_UNSUPPORTED");
  });

  it("strictly requires expectedSourceGeneration at the DAL layer", async () => {
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/pages/index.tsx",
            content: "export default function() { return <div>Home</div>; }",
            expectMissing: true,
          },
        ],
        undefined as any,
      ),
    ).rejects.toThrow("expectedSourceGeneration is required");
  });

  it("rejects an empty workspace instead of creating an unusable revision", async () => {
    await expect(
      storefrontThemeFileDal.createRevision("storefront-a", "theme-a", {
        expectedSourceGeneration: 1,
      }),
    ).rejects.toThrow("EMPTY_THEME_WORKSPACE");

    await expect(
      storefrontThemeFileDal.listRevisions("storefront-a", "theme-a"),
    ).resolves.toMatchObject({
      revisions: [],
      pagination: { total: 0 },
    });
  });

  it("freezes source revision without incrementing source_generation and guards with OCC", async () => {
    // Save a file so source_generation becomes 2
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "export default function() { return <div>Home</div>; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(2);

    // Freezing with matching expectedSourceGeneration (2) succeeds and DOES NOT bump generation
    const rev = await storefrontThemeFileDal.createRevision(
      "storefront-a",
      "theme-a",
      {
        expectedSourceGeneration: 2,
        message: "Frozen checkpoint",
        source: "publish",
      },
    );

    expect(rev.id).toBeDefined();
    expect(rev.message).toBe("Frozen checkpoint");
    expect(rev.source).toBe("publish");

    // Generation must remain 2 after snapshot
    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(2);

    // Attempting to freeze with stale expectedSourceGeneration (e.g. 1) rejects due to OCC
    await expect(
      storefrontThemeFileDal.createRevision("storefront-a", "theme-a", {
        expectedSourceGeneration: 1,
        message: "Stale checkpoint",
      }),
    ).rejects.toThrow("CONFLICT_SOURCE_GENERATION_MISMATCH");
  });

  it("pages revision history and reports the total the pager needs", async () => {
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ path: "src/pages/index.tsx", content: "v1", expectMissing: true }],
      { expectedSourceGeneration: 1 },
    );

    for (let i = 0; i < 3; i += 1) {
      await storefrontThemeFileDal.createRevision("storefront-a", "theme-a", {
        expectedSourceGeneration: 2,
        message: `checkpoint ${i + 1}`,
      });
    }

    const firstPage = await storefrontThemeFileDal.listRevisions(
      "storefront-a",
      "theme-a",
      { limit: 2, offset: 0 },
    );
    expect(firstPage.revisions).toHaveLength(2);
    // The total must come from a count, not the row count: a full page is
    // otherwise indistinguishable from the last page.
    expect(firstPage.pagination).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });

    const secondPage = await storefrontThemeFileDal.listRevisions(
      "storefront-a",
      "theme-a",
      { limit: 2, offset: 2 },
    );
    expect(secondPage.revisions).toHaveLength(1);
    expect(secondPage.pagination.page).toBe(2);

    // Newest first, and the pages must not overlap.
    const numbers = [...firstPage.revisions, ...secondPage.revisions].map(
      (revision) => revision.revisionNumber,
    );
    expect(numbers).toEqual([...numbers].sort((a, b) => b - a));
    expect(new Set(numbers).size).toBe(3);
  });

  it("clamps an out-of-range page size instead of trusting the caller", async () => {
    const page = await storefrontThemeFileDal.listRevisions(
      "storefront-a",
      "theme-a",
      { limit: 5000, offset: -10 },
    );
    expect(page.pagination.limit).toBe(100);
    expect(page.pagination.page).toBe(1);
  });

  it("finds a revision by number without reading the whole history", async () => {
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ path: "src/pages/index.tsx", content: "v1", expectMissing: true }],
      { expectedSourceGeneration: 1 },
    );
    const created = await storefrontThemeFileDal.createRevision(
      "storefront-a",
      "theme-a",
      { expectedSourceGeneration: 2, message: "target" },
    );

    const found = await storefrontThemeFileDal.findRevisionByNumber(
      "storefront-a",
      "theme-a",
      created.revisionNumber,
    );
    expect(found?.id).toBe(created.id);
    expect(found?.message).toBe("target");

    expect(
      await storefrontThemeFileDal.findRevisionByNumber(
        "storefront-a",
        "theme-a",
        9999,
      ),
    ).toBeNull();

    // Another tenant must not reach this revision by number.
    expect(
      await storefrontThemeFileDal.findRevisionByNumber(
        "storefront-b",
        "theme-a",
        created.revisionNumber,
      ),
    ).toBeNull();
  });

  it("stores R2-backed revisions with a manifest and no duplicated D1 source payload", async () => {
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "export default function() { return <div>Home</div>; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    const rev = await storefrontThemeFileDal.createRevision(
      "storefront-a",
      "theme-a",
      {
        expectedSourceGeneration: 2,
        sourceManifest: {
          version: 1,
          algorithm: "sha256",
          files: [
            {
              path: "src/pages/index.tsx",
              digest: "a".repeat(64),
              sizeBytes: 53,
              mimeType: "text/typescript",
              isEntry: true,
            },
          ],
        },
      },
    );

    expect(rev.sourceManifest?.version).toBe(1);
    expect(rev.snapshot).toEqual([]);
  });

  it("rejects saveFilesBatch with CONFLICT_SOURCE_GENERATION_MISMATCH when expectedSourceGeneration does not match server", async () => {
    // Server generation is 1. Client attempts to save expecting 99
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/pages/index.tsx",
            content: "export default function() { return <div>Home</div>; }",
            expectMissing: true,
          },
        ],
        { expectedSourceGeneration: 99 },
      ),
    ).rejects.toThrow("CONFLICT_SOURCE_GENERATION_MISMATCH");
  });

  it("rejects saveFilesBatch with CONFLICT_VERSION_MISMATCH when file version mismatches but generation matches", async () => {
    // Save file at gen 1 -> gen becomes 2, file version becomes 1
    const [file] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "initial content",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    // Attempt to update with wrong expectedVersion (e.g. 99) while expectedSourceGeneration is 2
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/pages/index.tsx",
            content: "new content",
            expectedFileId: file.id,
            expectedVersion: 99,
          },
        ],
        { expectedSourceGeneration: 2 },
      ),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");
  });

  it("increments source_generation on deleteFile with matching expectedSourceGeneration", async () => {
    const [file] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/components/Header.tsx",
          content: "export const Header = () => null;",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(2);

    await storefrontThemeFileDal.deleteFile(
      "storefront-a",
      "theme-a",
      "src/components/Header.tsx",
      file.id,
      file.version,
      { expectedSourceGeneration: 2 },
    );

    expect(
      await storefrontThemeFileDal.getSourceGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBe(3);
  });

  it("saves route files and deletes an obsolete page in one OCC generation", async () => {
    const [legacyPage] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "export default function LegacyPage() { return null; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/routes/index.tsx",
          content: "export const Route = {};",
          expectMissing: true,
        },
      ],
      {
        expectedSourceGeneration: 2,
        deletions: [
          {
            path: legacyPage.path,
            expectedFileId: legacyPage.id,
            expectedVersion: legacyPage.version,
          },
        ],
        createRevision: true,
        revisionMessage: "Adopt route workspace",
      },
    );

    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(3);
    await expect(
      storefrontThemeFileDal.listFiles("storefront-a", "theme-a"),
    ).resolves.toEqual([
      expect.objectContaining({ path: "src/routes/index.tsx" }),
    ]);
  });

  it("rolls back route writes when an atomic deletion precondition is stale", async () => {
    const [legacyPage] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/pages/index.tsx",
          content: "export default function LegacyPage() { return null; }",
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/index.tsx",
            content: "export const Route = {};",
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 2,
          deletions: [
            {
              path: legacyPage.path,
              expectedFileId: legacyPage.id,
              expectedVersion: legacyPage.version + 1,
            },
          ],
        },
      ),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");

    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
    const files = await storefrontThemeFileDal.listFiles(
      "storefront-a",
      "theme-a",
    );
    expect(files.map((file) => file.path)).toEqual(["src/pages/index.tsx"]);
  });

  it("initializes starter theme idempotently without duplicating files or revisions", async () => {
    // The current Starter needs the full Start preview, which the Theme
    // records (the runtime rule has its own describe below).
    recordStart();
    const files1 = await storefrontThemeFileDal.initStarterTheme(
      "storefront-a",
      "theme-a",
    );
    expect(files1.length).toBeGreaterThan(0);
    const gen1 = await storefrontThemeFileDal.getSourceGeneration(
      "storefront-a",
      "theme-a",
    );

    // Second call should return existing files cleanly without incrementing generation
    const files2 = await storefrontThemeFileDal.initStarterTheme(
      "storefront-a",
      "theme-a",
    );
    expect(files2.length).toBe(files1.length);
    const gen2 = await storefrontThemeFileDal.getSourceGeneration(
      "storefront-a",
      "theme-a",
    );
    expect(gen2).toBe(gen1);
  });

  it("rolls back to revision with expectedSourceGeneration OCC guard", async () => {
    recordStart();
    await storefrontThemeFileDal.initStarterTheme("storefront-a", "theme-a");
    const gen = await storefrontThemeFileDal.getSourceGeneration(
      "storefront-a",
      "theme-a",
    );

    // Rollback with matching generation
    const rolledBack = await storefrontThemeFileDal.rollbackToRevision(
      "storefront-a",
      "theme-a",
      1,
      { expectedSourceGeneration: gen ?? 1 },
    );
    expect(rolledBack.length).toBeGreaterThan(0);

    // Rollback with stale generation should fail
    await expect(
      storefrontThemeFileDal.rollbackToRevision("storefront-a", "theme-a", 1, {
        expectedSourceGeneration: 999,
      }),
    ).rejects.toThrow();
  });
});

describe("a Starter upgrade racing another tab's save", () => {
  const CONTENT = "src/morph/content.ts";
  const AUTHOR_EDIT = "export const authored = true;\n";

  /**
   * A source-first workspace with the pre-pages content module, an upgrade
   * planned from it, and then another tab saving content.ts first.
   */
  async function planThenAnotherTabSaves() {
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      starterThemeWorkspaceFiles().map((file) => ({
        path: file.path,
        content:
          file.path === CONTENT
            ? LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE
            : file.content,
        mimeType: file.mimeType,
        expectMissing: true,
      })),
      { expectedSourceGeneration: 1 },
    );
    const listed = await storefrontThemeFileDal.listFiles(
      "storefront-a",
      "theme-a",
    );
    const planned = createStarterThemeWorkspaceUpgradePlan(
      listed.map((file) => ({
        id: file.id,
        path: file.path,
        content: file.content,
        version: file.version,
      })),
    );
    expect(planned.files.map((file) => file.path)).toEqual([CONTENT]);
    const plannedGeneration = await storefrontThemeFileDal.getSourceGeneration(
      "storefront-a",
      "theme-a",
    );

    const before = listed.find((file) => file.path === CONTENT)!;
    await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: CONTENT,
          content: AUTHOR_EDIT,
          expectedFileId: before.id,
          expectedVersion: before.version,
        },
      ],
      { expectedSourceGeneration: plannedGeneration! },
    );
    return { planned, plannedGeneration: plannedGeneration! };
  }

  const contentNow = async () =>
    (await storefrontThemeFileDal.listFiles("storefront-a", "theme-a")).find(
      (file) => file.path === CONTENT,
    )?.content;

  it("refuses the plan when it was made at an earlier source generation", async () => {
    const { planned, plannedGeneration } = await planThenAnotherTabSaves();

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        planned.files,
        {
          expectedSourceGeneration: plannedGeneration,
          deletions: planned.deletions,
        },
      ),
    ).rejects.toThrow("CONFLICT_SOURCE_GENERATION_MISMATCH");
    expect(await contentNow()).toBe(AUTHOR_EDIT);
  });

  it("refuses the plan on the file's version even when the generation is read late", async () => {
    // The upgrade reads the generation after listing the files, so another
    // tab's save can land in between; the file version still catches it.
    const { planned } = await planThenAnotherTabSaves();
    const lateGeneration = await storefrontThemeFileDal.getSourceGeneration(
      "storefront-a",
      "theme-a",
    );

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        planned.files,
        {
          expectedSourceGeneration: lateGeneration!,
          deletions: planned.deletions,
        },
      ),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");
    expect(await contentNow()).toBe(AUTHOR_EDIT);
  });
});

describe("theme ownership against soft-deleted rows", () => {
  beforeEach(() => {
    sqlite.exec(`
      INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
      VALUES ('storefront-b', 'channel-b', 'Store B', 'draft', 'now', 'now');
      INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, created_at, updated_at)
      VALUES ('theme-b', 'storefront-b', 'Theme B', 'draft', 1, 'now', 'now');
    `);
  });

  it("accepts a live theme of a live storefront", async () => {
    expect(
      await storefrontThemeFileDal.verifyOwnership("storefront-a", "theme-a"),
    ).toBe(true);
  });

  it("refuses another storefront's theme", async () => {
    expect(
      await storefrontThemeFileDal.verifyOwnership("storefront-a", "theme-b"),
    ).toBe(false);
    await expect(
      storefrontThemeFileDal.listWorkspaceEntries("storefront-a", "theme-b"),
    ).resolves.toEqual([]);
  });

  it("refuses a soft-deleted theme", async () => {
    sqlite.exec(`
      INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
      VALUES ('file-del-theme', 'storefront-a', 'theme-a', 'src/a.ts', 'export {}', 'now', 'now');
    `);
    sqlite.exec(
      `UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'theme-a'`,
    );
    expect(
      await storefrontThemeFileDal.verifyOwnership("storefront-a", "theme-a"),
    ).toBe(false);
    await expect(
      storefrontThemeFileDal.listFiles("storefront-a", "theme-a"),
    ).resolves.toEqual([]);
    await expect(
      storefrontThemeFileDal.listWorkspaceEntries("storefront-a", "theme-a"),
    ).resolves.toEqual([]);
  });

  it("refuses a live theme whose storefront is soft-deleted", async () => {
    sqlite.exec(`
      INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
      VALUES ('file-a', 'storefront-a', 'theme-a', 'src/a.ts', 'export {}', 'now', 'now');
    `);
    expect(
      await storefrontThemeFileDal.listFiles("storefront-a", "theme-a"),
    ).toHaveLength(1);
    expect(
      await storefrontThemeFileDal.listWorkspaceEntries(
        "storefront-a",
        "theme-a",
      ),
    ).toHaveLength(1);
    sqlite.exec(
      `UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'`,
    );
    expect(
      await storefrontThemeFileDal.verifyOwnership("storefront-a", "theme-a"),
    ).toBe(false);
    await expect(
      storefrontThemeFileDal.listFiles("storefront-a", "theme-a"),
    ).resolves.toEqual([]);
    await expect(
      storefrontThemeFileDal.listWorkspaceEntries("storefront-a", "theme-a"),
    ).resolves.toEqual([]);
    await expect(
      storefrontThemeFileDal.initStarterTheme("storefront-a", "theme-a"),
    ).rejects.toThrow("Theme not found or does not belong to storefront");
    // Another storefront's live theme is unaffected.
    expect(
      await storefrontThemeFileDal.verifyOwnership("storefront-b", "theme-b"),
    ).toBe(true);
  });
});

describe("the batch ownership guard against soft-deleted rows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const storedFile = () =>
    sqlite
      .prepare(
        "SELECT id, content, version, deleted_at FROM storefront_theme_files WHERE path = 'src/a.ts'",
      )
      .get() as
      | {
          id: string;
          content: string;
          version: number;
          deleted_at: string | null;
        }
      | undefined;
  const generation = () =>
    (
      sqlite
        .prepare(
          "SELECT source_generation AS g FROM storefront_themes WHERE id = 'theme-a'",
        )
        .get() as { g: number }
    ).g;

  // A plain save has no ownership check besides the guard in its batch.
  const save = () =>
    storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ path: "src/a.ts", content: "export {}", expectMissing: true }],
      { expectedSourceGeneration: 1 },
    );

  it("saves into a live theme of a live storefront", async () => {
    await save();
    expect(storedFile()?.content).toBe("export {}");
    expect(generation()).toBe(2);
  });

  it("saves nothing into a soft-deleted theme", async () => {
    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'theme-a'",
    );
    await expect(save()).rejects.toThrow();
    expect(storedFile()).toBeUndefined();
    expect(generation()).toBe(1);
  });

  it("saves nothing into a live theme of a soft-deleted storefront", async () => {
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'",
    );
    await expect(save()).rejects.toThrow();
    expect(storedFile()).toBeUndefined();
    expect(generation()).toBe(1);
  });

  // deleteFile checks ownership first, then writes in a guarded batch. The
  // storefront is deleted after the check passed: only the guard is left.
  it("deletes nothing when the storefront is soft-deleted after the ownership check", async () => {
    await save();
    const file = storedFile()!;
    const verify = storefrontThemeFileDal.verifyOwnership.bind(
      storefrontThemeFileDal,
    );
    vi.spyOn(storefrontThemeFileDal, "verifyOwnership").mockImplementation(
      async (storefrontId, themeId) => {
        const owned = await verify(storefrontId, themeId);
        sqlite.exec(
          "UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'",
        );
        return owned;
      },
    );
    await expect(
      storefrontThemeFileDal.deleteFile(
        "storefront-a",
        "theme-a",
        "src/a.ts",
        file.id,
        file.version,
        { expectedSourceGeneration: 2 },
      ),
    ).rejects.toThrow();
    expect(storedFile()).toMatchObject({ id: file.id, deleted_at: null });
    expect(generation()).toBe(2);
  });

  it("reports D1 batch SQL duration and statement counts via onD1BatchMeta on saveFile and deleteFile", async () => {
    const metas: Array<{
      sqlDurationMs: number;
      wallMs: number;
      statements: number;
    }> = [];
    const saved = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/a.ts",
      "export const v = 1;",
      "text/typescript",
      {
        expectMissing: true,
        expectedSourceGeneration: 1,
        onD1BatchMeta: (meta) => metas.push(meta),
      },
    );
    expect(metas).toHaveLength(1);
    expect(metas[0]!.statements).toBeGreaterThan(0);
    expect(metas[0]!.sqlDurationMs).toBeGreaterThanOrEqual(0);
    expect(metas[0]!.wallMs).toBeGreaterThanOrEqual(0);

    const deleted = await storefrontThemeFileDal.deleteFile(
      "storefront-a",
      "theme-a",
      "src/a.ts",
      saved.id,
      saved.version,
      {
        expectedSourceGeneration: 2,
        onD1BatchMeta: (meta) => metas.push(meta),
      },
    );
    expect(deleted).toBe(true);
    expect(metas).toHaveLength(2);
    expect(metas[1]!.statements).toBeGreaterThan(0);
  });
});

describe("route Documents of an Astro Theme follow its pages (D7)", () => {
  const ABOUT = {
    path: "src/pages/about.astro",
    content: "<h1>About</h1>\n",
  };
  beforeEach(() => {
    sqlite.exec(
      "UPDATE storefront_themes SET framework = 'astro' WHERE id = 'theme-a'",
    );
  });

  const saveAbout = async () => {
    const [file] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ ...ABOUT, expectMissing: true }],
      { expectedSourceGeneration: 1, createRevision: true },
    );
    return file!;
  };
  const createRouteDocument = (id: string, path: string) =>
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_templates
           (id, theme_id, type, name, route_path, updated_at)
         VALUES (?, 'theme-a', 'page', ?, ?, 'now')`,
      )
      .run(id, path, path);
  const placement = (id: string) =>
    sqlite
      .prepare(
        "SELECT route_path, name FROM storefront_theme_templates WHERE id = ?",
      )
      .get(id);
  const rename = (
    file: { path: string; id: string; version: number },
    to: string,
  ) =>
    storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ path: to, content: ABOUT.content, expectMissing: true }],
      {
        expectedSourceGeneration: 2,
        deletions: [
          {
            path: file.path,
            expectedFileId: file.id,
            expectedVersion: file.version,
          },
        ],
        routePathMoves: [{ fromSourcePath: file.path, toSourcePath: to }],
      },
    );

  it("moves /about's Document to /company in the page rename's own batch", async () => {
    const file = await saveAbout();
    createRouteDocument("about-document", "/about");
    await rename(file, "src/pages/company.astro");
    expect(placement("about-document")).toEqual({
      route_path: "/company",
      name: "/company",
    });
  });

  it("carries the Document back to /about with a source rollback", async () => {
    const file = await saveAbout();
    createRouteDocument("about-document", "/about");
    await rename(file, "src/pages/company.astro");
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-a",
        "theme-a",
        {
          sourceGeneration: 2,
          paths: [ABOUT.path],
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      documentMoves: [
        {
          templateId: "about-document",
          fromRoutePath: "/company",
          toRoutePath: "/about",
        },
      ],
    });
    const files = await storefrontThemeFileDal.rollbackToRevision(
      "storefront-a",
      "theme-a",
      1,
      { expectedSourceGeneration: 3 },
    );
    expect(files.map((entry) => entry.path)).toEqual([ABOUT.path]);
    expect(placement("about-document")).toEqual({
      route_path: "/about",
      name: "/about",
    });
  });

  it("refuses to move a Document onto a dynamic page, and moves nothing", async () => {
    const file = await saveAbout();
    createRouteDocument("about-document", "/about");
    await expect(rename(file, "src/pages/[slug].astro")).rejects.toThrow(
      "ROUTE_DOCUMENT_MOVE_UNSUPPORTED",
    );
    expect(placement("about-document")).toEqual({
      route_path: "/about",
      name: "/about",
    });
    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
  });

  it("refuses a Start route move on an Astro Theme, and moves nothing", async () => {
    // A leftover Start route file: never an Astro Theme's page.
    const [file] = await storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [
        {
          path: "src/routes/about.tsx",
          content: 'export const Route = createFileRoute("/about")({});',
          expectMissing: true,
        },
      ],
      { expectedSourceGeneration: 1 },
    );
    createRouteDocument("about-document", "/about");
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [
          {
            path: "src/routes/company.tsx",
            content: 'export const Route = createFileRoute("/company")({});',
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 2,
          deletions: [
            {
              path: file!.path,
              expectedFileId: file!.id,
              expectedVersion: file!.version,
            },
          ],
          routePathMoves: [
            {
              fromSourcePath: "src/routes/about.tsx",
              toSourcePath: "src/routes/company.tsx",
            },
          ],
        },
      ),
    ).rejects.toThrow("INVALID_ROUTE_DOCUMENT_MOVE");
    expect(placement("about-document")).toEqual({
      route_path: "/about",
      name: "/about",
    });
    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
  });

  it("counts an Astro page's Document as owned by the revision that has the page", async () => {
    createRouteDocument("about-document", "/about");
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-a",
        "theme-a",
        {
          sourceGeneration: null,
          paths: [ABOUT.path],
        },
      ),
    ).resolves.toMatchObject({ ok: true });
    // Read as Start, the same revision would strand /about's content.
    sqlite.exec(
      "UPDATE storefront_themes SET framework = NULL WHERE id = 'theme-a'",
    );
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-a",
        "theme-a",
        {
          sourceGeneration: null,
          paths: [ABOUT.path],
        },
      ),
    ).resolves.toMatchObject({ ok: false });
  });

  it("reads the recorded framework only through the Theme's own live storefront (L3)", async () => {
    createRouteDocument("about-document", "/about");
    const revision = { sourceGeneration: null, paths: [ABOUT.path] };
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-a",
        "theme-a",
        revision,
      ),
    ).resolves.toMatchObject({ ok: true });
    // Another storefront's id with this Theme's id: not this Theme.
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-b",
        "theme-a",
        revision,
      ),
    ).rejects.toThrow("THEME_NOT_FOUND");
    // A deleted storefront's Theme is not live, whatever its own row says.
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'then' WHERE id = 'storefront-a'",
    );
    await expect(
      storefrontThemeFileDal.planRouteDocumentRollback(
        "storefront-a",
        "theme-a",
        revision,
      ),
    ).rejects.toThrow("THEME_NOT_FOUND");
  });

  it("moves no Document of a deleted storefront's Theme (L3)", async () => {
    const file = await saveAbout();
    createRouteDocument("about-document", "/about");
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'then' WHERE id = 'storefront-a'",
    );
    await expect(rename(file, "src/pages/company.astro")).rejects.toThrow(
      "THEME_NOT_FOUND",
    );
    expect(placement("about-document")).toEqual({
      route_path: "/about",
      name: "/about",
    });
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = NULL WHERE id = 'storefront-a'",
    );
    await expect(
      storefrontThemeFileDal.getSourceGeneration("storefront-a", "theme-a"),
    ).resolves.toBe(2);
  });
});

describe("a Starter write whose files need the full Start preview", () => {
  // Option B, the switch-then-apply order: every write that puts Starter
  // files needing the full Start preview into a Theme (empty-workspace init,
  // the reviewed upgrade, the editor's restore) commits only while the Theme
  // records `start`, checked in the same D1 batch as its source generation.
  // On any other value (NULL, the deployment's default, is not the author's
  // confirmation) nothing of the write remains: no file, revision or
  // generation.
  const CONTENT = "src/morph/content.ts";
  const START_ONLY = `import { createServerFn } from "@tanstack/react-start";
export const readPage = createServerFn({ method: "GET" }).handler(async () => null);
`;

  const setRuntime = (runtime: string | null) =>
    sqlite
      .prepare(
        "UPDATE storefront_themes SET preview_runtime = ? WHERE id = 'theme-a'",
      )
      .run(runtime);
  const stored = () => ({
    files: sqlite
      .prepare(
        "SELECT path, content, version, deleted_at FROM storefront_theme_files ORDER BY path",
      )
      .all(),
    revisions: sqlite
      .prepare("SELECT id, source_generation FROM storefront_theme_revisions")
      .all(),
    theme: sqlite
      .prepare(
        "SELECT source_generation, source_index, preview_runtime, updated_at FROM storefront_themes WHERE id = 'theme-a'",
      )
      .get(),
  });
  const writeStartOnly = (expectedSourceGeneration = 1) =>
    storefrontThemeFileDal.saveFilesBatch(
      "storefront-a",
      "theme-a",
      [{ path: CONTENT, content: START_ONLY, expectMissing: true }],
      {
        expectedSourceGeneration,
        createRevision: true,
        requirePreviewRuntime: "start",
      },
    );

  afterEach(() => {
    startPreview.requiredPaths = null;
  });

  it.each([null, "client"])(
    "commits nothing of a batch on a Theme that records %s",
    async (runtime) => {
      setRuntime(runtime);
      const before = stored();

      await expect(writeStartOnly()).rejects.toThrow(
        "PREVIEW_RUNTIME_START_REQUIRED",
      );

      expect(stored()).toEqual(before);
    },
  );

  it("commits the batch, its revision and the next generation on a Theme that records start", async () => {
    setRuntime("start");

    const saved = await writeStartOnly();

    expect(saved.sourceGeneration).toBe(2);
    expect(stored().files).toEqual([
      { path: CONTENT, content: START_ONLY, version: 1, deleted_at: null },
    ]);
    expect(stored().revisions).toEqual([
      expect.objectContaining({ source_generation: 2 }),
    ]);
  });

  it("still answers a stale source generation as that conflict on a Theme that records start", async () => {
    setRuntime("start");
    const before = stored();

    await expect(writeStartOnly(7)).rejects.toThrow(
      "CONFLICT_SOURCE_GENERATION_MISMATCH",
    );

    expect(stored()).toEqual(before);
  });

  it("does not ask the runtime of a write that does not require it", async () => {
    setRuntime("client");

    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        "storefront-a",
        "theme-a",
        [{ path: CONTENT, content: START_ONLY, expectMissing: true }],
        { expectedSourceGeneration: 1 },
      ),
    ).resolves.toMatchObject({ sourceGeneration: 2 });
  });

  it("carries the condition through a single-file save", async () => {
    setRuntime("client");
    const before = stored();

    await expect(
      storefrontThemeFileDal.saveFile(
        "storefront-a",
        "theme-a",
        CONTENT,
        START_ONLY,
        "text/typescript",
        {
          expectedSourceGeneration: 1,
          expectMissing: true,
          requirePreviewRuntime: "start",
        },
      ),
    ).rejects.toThrow("PREVIEW_RUNTIME_START_REQUIRED");

    expect(stored()).toEqual(before);
  });

  it.each([null, "client"])(
    "initialises no Starter file into an empty Theme that records %s when the Starter needs Start",
    async (runtime) => {
      startPreview.requiredPaths = [CONTENT];
      setRuntime(runtime);
      const before = stored();

      await expect(
        storefrontThemeFileDal.initStarterTheme("storefront-a", "theme-a"),
      ).rejects.toThrow("PREVIEW_RUNTIME_START_REQUIRED");

      expect(stored()).toEqual(before);
    },
  );

  it("initialises an empty Theme that records start when the Starter needs Start", async () => {
    startPreview.requiredPaths = [CONTENT];
    setRuntime("start");

    const files = await storefrontThemeFileDal.initStarterTheme(
      "storefront-a",
      "theme-a",
    );

    expect(files.map((file) => file.path)).toEqual(
      starterThemeWorkspaceFiles()
        .map((file) => file.path)
        .sort(),
    );
    expect(stored().theme).toMatchObject({
      source_generation: 2,
      preview_runtime: "start",
    });
  });

  it("initialises an empty Theme on the client runtime as before when no Starter file needs Start", async () => {
    // From Starter 32 the real detection finds the content module, so the
    // Starter without a Start-only file is the empty stand-in list.
    startPreview.requiredPaths = [];
    setRuntime("client");

    const files = await storefrontThemeFileDal.initStarterTheme(
      "storefront-a",
      "theme-a",
    );

    expect(files.length).toBe(starterThemeWorkspaceFiles().length);
    expect(stored().theme).toMatchObject({ preview_runtime: "client" });
  });

  it.each([null, "client"])(
    "on the real detection, initialises nothing of the current Starter into an empty Theme that records %s",
    async (runtime) => {
      // No stand-in: the shipped Starter's content module reads through
      // @morph/sdk/start, so the init itself is held to start.
      setRuntime(runtime);
      const before = stored();

      await expect(
        storefrontThemeFileDal.initStarterTheme("storefront-a", "theme-a"),
      ).rejects.toThrow("PREVIEW_RUNTIME_START_REQUIRED");

      expect(stored()).toEqual(before);
    },
  );
});

describe("getWorkspaceSnapshotWithGeneration", () => {
  it("pairs the workspace with only its latest live revision's external assets", async () => {
    const asset = {
      requestUrl: "https://images.example.com/a.jpg",
      finalUrl: "https://images.example.com/a.jpg",
      origin: "https://images.example.com",
      acquiredAt: "2026-12-28T00:00:00.000Z",
      digest: "a".repeat(64), kind: "image", sizeBytes: 1234,
      mimeType: "image/jpeg", width: 24, height: 24,
    };
    for (const revision of [1, 2, 3]) {
      await env.DATABASE.prepare(
        `INSERT INTO storefront_theme_revisions
         (id, storefront_id, theme_id, revision_number, source_manifest, created_at, updated_at, deleted_at)
         VALUES (?1,'storefront-a','theme-a',?2,?3,'now','now',?4)`,
      ).bind("asset-" + revision, revision, JSON.stringify({
        version: 1, algorithm: "sha256", files: [],
        externalAssets: revision === 2 ? [asset] : [],
      }), revision === 3 ? "deleted" : null).run();
    }
    const snapshot = await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
      "storefront-a", "theme-a",
    );
    expect(snapshot?.externalAssets).toEqual([asset]);
    expect(await storefrontThemeFileDal.getLatestRevisionManifestMeta(
      "storefront-a", "theme-a",
    )).toEqual({
      revisionId: "asset-2",
      digests: [asset.digest],
      externalAssets: [asset],
    });
  });

  it("returns paired sourceGeneration plus UTF-8 and binary entries in a single batch and rejects non-owned or soft-deleted themes", async () => {
    const saved = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/routes/index.tsx",
      "export default function Home() { return null; }",
      "text/tsx",
      { expectMissing: true, expectedSourceGeneration: 1 },
    );
    const bin = await storefrontThemeFileDal.saveBinaryFile(
      "storefront-a",
      "theme-a",
      {
        path: "public/logo.png",
        blobDigest: "b".repeat(64),
        sizeBytes: 128,
        mimeType: "image/png",
        expectMissing: true,
      },
      { expectedSourceGeneration: saved.sourceGeneration! },
    );

    const batchSpy = vi.spyOn(env.DATABASE, "batch");
    const snap =
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "storefront-a",
        "theme-a",
      );
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(snap).not.toBeNull();
    expect(snap!.sourceGeneration).toBe(bin.sourceGeneration);
    expect(snap!.entries).toEqual([
      expect.objectContaining({
        path: "public/logo.png",
        encoding: "binary",
        blobDigest: "b".repeat(64),
        sizeBytes: 128,
        version: 1,
      }),
      expect.objectContaining({
        path: "src/routes/index.tsx",
        content: "export default function Home() { return null; }",
        version: 1,
      }),
    ]);

    // Wrong storefront
    expect(
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "other-store",
        "theme-a",
      ),
    ).toBeNull();

    // Soft-deleted theme
    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'theme-a'",
    );
    expect(
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBeNull();

    // Soft-deleted storefront
    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = NULL WHERE id = 'theme-a'",
    );
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'",
    );
    expect(
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "storefront-a",
        "theme-a",
      ),
    ).toBeNull();
    batchSpy.mockRestore();
  });

  it("returns a self-consistent (sourceGeneration, entries) pair across a concurrent save", async () => {
    const first = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/routes/index.tsx",
      "v1",
      "text/tsx",
      { expectMissing: true, expectedSourceGeneration: 1 },
    );
    const snapBefore =
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "storefront-a",
        "theme-a",
      );
    await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/routes/index.tsx",
      "v2",
      "text/tsx",
      {
        expectedFileId: first.id,
        expectedVersion: first.version,
        expectedSourceGeneration: first.sourceGeneration!,
      },
    );
    const snapAfter =
      await storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        "storefront-a",
        "theme-a",
      );
    expect(snapBefore!.sourceGeneration).toBe(2);
    expect(snapBefore!.entries[0]).toMatchObject({ content: "v1", version: 1 });
    expect(snapAfter!.sourceGeneration).toBe(3);
    expect(snapAfter!.entries[0]).toMatchObject({ content: "v2", version: 2 });
  });
});

describe("getActiveThemeSourceFile", () => {
  const PATH = "src/morph/collections.ts";
  const activate = (themeId: string | null) =>
    sqlite
      .prepare(
        "UPDATE storefronts SET active_theme_id = ? WHERE id = 'storefront-a'",
      )
      .run(themeId);

  it("reads one UTF-8 file of the storefront's active Theme with its source generation, in one batch", async () => {
    // No active Theme: nothing to read from.
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        PATH,
      ),
    ).toBeNull();
    activate("theme-a");
    // The Theme has no such file.
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        PATH,
      ),
    ).toEqual({ themeId: "theme-a", sourceGeneration: 1, content: null });

    const saved = await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      PATH,
      "export const collections = {};",
      "text/typescript",
      { expectMissing: true, expectedSourceGeneration: 1 },
    );
    await storefrontThemeFileDal.saveFile(
      "storefront-a",
      "theme-a",
      "src/other.ts",
      "export {};",
      "text/typescript",
      {
        expectMissing: true,
        expectedSourceGeneration: saved.sourceGeneration!,
      },
    );
    const batchSpy = vi.spyOn(env.DATABASE, "batch");
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        PATH,
      ),
    ).toEqual({
      themeId: "theme-a",
      sourceGeneration: saved.sourceGeneration! + 1,
      content: "export const collections = {};",
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    batchSpy.mockRestore();

    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "other-store",
        PATH,
      ),
    ).toBeNull();
  });

  it("answers no content for a binary or deleted file, and nothing for a deleted Theme or storefront", async () => {
    activate("theme-a");
    const bin = await storefrontThemeFileDal.saveBinaryFile(
      "storefront-a",
      "theme-a",
      {
        path: "public/logo.png",
        blobDigest: "b".repeat(64),
        sizeBytes: 128,
        mimeType: "image/png",
        expectMissing: true,
      },
      { expectedSourceGeneration: 1 },
    );
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        "public/logo.png",
      ),
    ).toEqual({
      themeId: "theme-a",
      sourceGeneration: bin.sourceGeneration,
      content: null,
    });

    sqlite
      .prepare(
        `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at, deleted_at)
         VALUES ('gone', 'storefront-a', 'theme-a', ?, 'old', 'now', 'now', 'deleted')`,
      )
      .run(PATH);
    expect(
      (
        await storefrontThemeFileDal.getActiveThemeSourceFile(
          "storefront-a",
          PATH,
        )
      )?.content,
    ).toBeNull();

    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'theme-a'",
    );
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        PATH,
      ),
    ).toBeNull();
    sqlite.exec(
      "UPDATE storefront_themes SET deleted_at = NULL WHERE id = 'theme-a'",
    );
    sqlite.exec(
      "UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'",
    );
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-a",
        PATH,
      ),
    ).toBeNull();
  });

  it("does not read a Theme that belongs to another storefront, even when named as the active one", async () => {
    sqlite.exec(`
      INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
      VALUES ('storefront-b', 'channel-b', 'Store B', 'draft', 'theme-a', 'now', 'now');
    `);
    expect(
      await storefrontThemeFileDal.getActiveThemeSourceFile(
        "storefront-b",
        PATH,
      ),
    ).toBeNull();
  });
});
