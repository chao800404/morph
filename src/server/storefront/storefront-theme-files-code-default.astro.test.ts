// @vitest-environment node
/**
 * D2 row 31 at the server: `saveStorefrontThemeFile` with operation
 * `code-default` on an `.astro` component. The same branch and the same OCC
 * as Start's (`storefront-theme-files-code-default.test.ts`): the source
 * generation, the file's id and its version are checked before anything is
 * proven, the default and its call sites are proven on that snapshot through
 * the real `.astro` parser, and only Core's own patch is saved.
 */
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import {
  D3_DEFAULT_DESC,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  D2_LIST,
  D2_LIST_FIELDS_PATH,
  D2_LIST_PATH,
  d2ListFields,
  d2ListPage,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(validator: Validator = (data) => data) {
    return {
      validator: (next: Validator) => builder(next),
      middleware: () => builder(validator),
      handler:
        (handler: Handler) =>
        ({ data }: { data: unknown }) =>
          handler({ data: validator(data), context: { user: { id: "u1" } } }),
    };
  }
  return { createServerFn: () => builder() };
});

vi.mock("@/server/middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));

const r2 = vi.hoisted(() => {
  const objects = new Map<string, Uint8Array>();
  const object = (bytes: Uint8Array) => ({
    body: bytes,
    size: bytes.byteLength,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
    text: async () => new TextDecoder().decode(bytes),
  });
  const bucket = {
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes ? object(bytes) : null;
    },
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
    async put(
      key: string,
      value: Uint8Array,
      options?: { onlyIf?: { etagDoesNotMatch?: string } },
    ) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) {
        return null;
      }
      objects.set(key, new Uint8Array(value));
      return { key, size: value.byteLength };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list() {
      return { objects: [], truncated: false };
    },
  };
  return { objects, bucket };
});

vi.mock("cloudflare:workers", () => ({
  env: {
    R2_BUCKET: r2.bucket,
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
      batch: async (statements: Array<any>) =>
        sqlite.transaction(() =>
          statements.map((s) => {
            if (typeof s.run === "function") return s.run();
            if (typeof s.all === "function") return s.all();
            return {};
          }),
        )(),
    },
  },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

function applyBinaryFilesMigration() {
  const migration = readFileSync(
    resolve(process.cwd(), "drizzle/0059_theme_binary_files.sql"),
    "utf8",
  );
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.replace(/--.*$/gm, "").trim()) sqlite.exec(statement);
  }
}

const STORE = "storefront-a";
const THEME = "theme-a";
const HERO_ID = "00000000-0000-4000-8000-000000000001";
const ROUTE_ID = "00000000-0000-4000-8000-000000000002";
const TEMPLATE_ID = "00000000-0000-4000-8000-000000000010";
const HERO_PATH = D3_HERO_PATH;
const ROUTE_PATH = "src/pages/index.astro";

let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
  const { env } = await import("cloudflare:workers");
  (env as unknown as Record<string, unknown>)[parser.bindingName] =
    parser.binding;
}, 120_000);
afterAll(() => parser?.dispose());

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
      framework text,
      status text NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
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
      last_write_attempt_id text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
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
      document text,
      updated_at text NOT NULL,
      deleted_at text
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
    VALUES ('${STORE}', 'channel-a', 'Store A', 'draft', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, created_at, updated_at)
    VALUES ('${THEME}', '${STORE}', 'Theme A', 'draft', 1, 'now', 'now');
    INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, updated_at)
    VALUES (
      '${TEMPLATE_ID}',
      '${THEME}',
      'index',
      'Home',
      '/',
      '{"sections":[{"id":"hero","type":"Hero","enabled":true,"props":{"title":"Stored title","desc":"Stored desc"}}]}',
      'now'
    );
  `);

  applyBinaryFilesMigration();
  r2.objects.clear();

  const db = drizzle(sqlite, { schema: storefrontSchema });
  vi.mocked(getDb).mockResolvedValue(db as any);
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
});

function seedFiles(
  files: ReadonlyArray<{
    id: string;
    path: string;
    content: string;
    version?: number;
  }>,
) {
  const insert = sqlite.prepare(
    `INSERT INTO storefront_theme_files
      (id, storefront_id, theme_id, path, content, mime_type, is_entry, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'text/typescript', 0, ?, 'now', 'now')`,
  );
  for (const file of files) {
    insert.run(
      file.id,
      STORE,
      THEME,
      file.path,
      file.content,
      file.version ?? 1,
    );
  }
}

function readRawTemplateRow() {
  return sqlite
    .prepare(
      `SELECT id, theme_id, type, name, route_path, document, updated_at, deleted_at
       FROM storefront_theme_templates WHERE id = ?`,
    )
    .get(TEMPLATE_ID);
}

function countRevisions(): number {
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS count FROM storefront_theme_revisions WHERE theme_id = ?`,
    )
    .get(THEME) as { count: number };
  return row.count;
}

type SaveResult = {
  success: boolean;
  error?: string;
  message: string;
  data?: Record<string, unknown>;
};

async function callSave(data: Record<string, unknown>): Promise<SaveResult> {
  const { saveStorefrontThemeFile } =
    await import("./storefront-theme-files.serverFn");
  return (
    saveStorefrontThemeFile as unknown as (args: {
      data: unknown;
    }) => Promise<SaveResult>
  )({ data });
}

/** The list page of the container spec: two Hero instances, neither passes `desc`. */
function seedListTheme() {
  seedFiles([
    { id: HERO_ID, path: HERO_PATH, content: D3_HERO },
    { id: ROUTE_ID, path: ROUTE_PATH, content: d2ListPage() },
    {
      id: "00000000-0000-4000-8000-000000000003",
      path: D3_HERO_FIELDS_PATH,
      content: d3HeroFields(),
    },
    {
      id: "00000000-0000-4000-8000-000000000004",
      path: D2_LIST_PATH,
      content: D2_LIST,
    },
    {
      id: "00000000-0000-4000-8000-000000000005",
      path: D2_LIST_FIELDS_PATH,
      content: d2ListFields(),
    },
  ]);
}

const request = (overrides: Record<string, unknown> = {}) => ({
  storefrontId: STORE,
  themeId: THEME,
  path: HERO_PATH,
  content: "---\n---\n<script>alert(1)</script>\n",
  expectedFileId: HERO_ID,
  expectedVersion: 1,
  expectedSourceGeneration: 1,
  operation: "code-default",
  codeDefault: {
    componentPath: HERO_PATH,
    fieldKey: "desc",
    expectedCurrentDefault: D3_DEFAULT_DESC,
    value: "Patched desc default",
  },
  ...overrides,
});

/** What a refused write must leave as it was. */
async function stored() {
  return {
    hero: await themeSourceStore.getFileByPath(STORE, THEME, HERO_PATH),
    generation: await themeSourceStore.getSourceGeneration(STORE, THEME),
    revisions: countRevisions(),
    template: readRawTemplateRow(),
  };
}

describe("saveStorefrontThemeFile operation: 'code-default' on an .astro component (D2 row 31)", () => {
  it("patches only the default's string literal, ignores the client's content, and leaves the Document untouched", async () => {
    seedListTheme();
    const before = await stored();
    const res = await callSave(request());
    expect(res.success, res.message).toBe(true);
    expect(res.data?.noop).toBeUndefined();
    const after = await stored();
    expect(after.hero?.version).toBe(2);
    expect(after.hero?.content).toBe(
      D3_HERO.replace(
        JSON.stringify(D3_DEFAULT_DESC),
        JSON.stringify("Patched desc default"),
      ),
    );
    expect(after.hero?.content).not.toContain("alert");
    expect(after.generation).toBe(2);
    expect(after.template).toEqual(before.template);
  });

  it("refuses a stale source generation before proving anything, and writes nothing", async () => {
    seedListTheme();
    sqlite
      .prepare(
        "UPDATE storefront_themes SET source_generation = 2 WHERE id = ?",
      )
      .run(THEME);
    const before = await stored();
    const res = await callSave(request());
    expect(res).toMatchObject({
      success: false,
      error: "SOURCE_GENERATION_CONFLICT",
    });
    expect(await stored()).toEqual(before);
  });

  it("refuses a stale file version or another file id, and writes nothing", async () => {
    seedListTheme();
    const before = await stored();
    for (const overrides of [
      { expectedVersion: 7 },
      { expectedFileId: "00000000-0000-4000-8000-0000000000ff" },
    ]) {
      const res = await callSave(request(overrides));
      expect(res).toMatchObject({
        success: false,
        error: "FILE_VERSION_CONFLICT",
      });
    }
    expect(await stored()).toEqual(before);
  });

  it("refuses a default that moved since it was shown, and writes nothing", async () => {
    seedListTheme();
    const before = await stored();
    const res = await callSave(
      request({
        codeDefault: {
          componentPath: HERO_PATH,
          fieldKey: "desc",
          expectedCurrentDefault: "what it used to say",
          value: "Patched desc default",
        },
      }),
    );
    expect(res).toMatchObject({
      success: false,
      error: "SOURCE_DEFAULT_STALE",
    });
    expect(await stored()).toEqual(before);
  });

  it("refuses a field a call site passes, and one a call site spreads onto, and writes nothing", async () => {
    seedListTheme();
    const before = await stored();
    // Both Hero call sites pass `title`.
    const passed = await callSave(
      request({
        codeDefault: {
          componentPath: HERO_PATH,
          fieldKey: "title",
          expectedCurrentDefault: "x",
          value: "y",
        },
      }),
    );
    expect(passed).toMatchObject({
      success: false,
      error: "SOURCE_DEFAULT_PASSED_BY_CALLER",
    });
    // The list component: `<List {...gallery} />` spreads onto it.
    const spread = await callSave(
      request({
        path: D2_LIST_PATH,
        expectedFileId: "00000000-0000-4000-8000-000000000004",
        codeDefault: {
          componentPath: D2_LIST_PATH,
          fieldKey: "heading",
          expectedCurrentDefault: "x",
          value: "y",
        },
      }),
    );
    expect(spread).toMatchObject({
      success: false,
      error: "SOURCE_DEFAULT_SPREAD_BY_CALLER",
    });
    expect(await stored()).toEqual(before);
  });

  it("refuses when the .astro parser is not bound: nothing is guessed, nothing is written", async () => {
    seedListTheme();
    const before = await stored();
    const { env } = await import("cloudflare:workers");
    const bound = env as unknown as Record<string, unknown>;
    const binding = bound[parser.bindingName];
    delete bound[parser.bindingName];
    try {
      const res = await callSave(request());
      expect(res).toMatchObject({
        success: false,
        error: "SOURCE_DEFAULT_UNREADABLE",
      });
    } finally {
      bound[parser.bindingName] = binding;
    }
    expect(await stored()).toEqual(before);
  });

  it("answers the value the source already states as a no-op: no new version, no new generation", async () => {
    seedListTheme();
    const before = await stored();
    const res = await callSave(
      request({
        codeDefault: {
          componentPath: HERO_PATH,
          fieldKey: "desc",
          expectedCurrentDefault: D3_DEFAULT_DESC,
          value: D3_DEFAULT_DESC,
        },
      }),
    );
    expect(res.success, res.message).toBe(true);
    expect(res.data?.noop).toBe(true);
    expect(await stored()).toEqual(before);
  });
});
