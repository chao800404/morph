// @vitest-environment node
/**
 * `storefrontThemeDal.setFramework` against a real SQLite database (Astro
 * staging gate design 2): the one write that records a site as Astro. One
 * way only, NULL to `astro`; every refusal is read back from the database.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";

import { storefrontThemeDal } from "./storefront-theme.dal";

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

const STOREFRONT = "storefront-a";
const THEME = "theme-a";

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL, sales_channel_id text NOT NULL,
      name text NOT NULL, domain text, status text NOT NULL,
      active_theme_id text, active_release_id text, metadata text,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      name text NOT NULL, status text NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      release_generation integer DEFAULT 1 NOT NULL,
      framework text, preview_runtime text, metadata text,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY NOT NULL, theme_id text NOT NULL,
      type text NOT NULL, name text NOT NULL, route_path text,
      document text NOT NULL, draft_revision_id text,
      published_revision_id text,
      draft_generation integer DEFAULT 1 NOT NULL,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, revision_number integer NOT NULL,
      source_generation integer, message text, source text, snapshot text,
      source_manifest text, created_by text, created_at text NOT NULL,
      updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_theme_builds (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, source_revision_id text NOT NULL,
      status text NOT NULL, framework text, created_at text NOT NULL,
      updated_at text NOT NULL, deleted_at text
    );
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at, deleted_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'active', 'then', 'then', NULL),
           ('storefront-b', 'channel-b', 'Store B', 'active', 'then', 'then', NULL),
           ('storefront-gone', 'channel-c', 'Store C', 'active', 'then', 'then', 'gone');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, release_generation, framework, preview_runtime, created_at, updated_at, deleted_at)
    VALUES ('theme-a', 'storefront-a', 'Site', 'draft', 7, 4, NULL, 'start', 'then', 'then', NULL),
           ('theme-b', 'storefront-b', 'Other', 'draft', 3, 1, NULL, 'client', 'then', 'then', NULL),
           ('theme-start', 'storefront-a', 'Recorded Start', 'draft', 2, 1, 'tanstack-start', 'start', 'then', 'then', NULL),
           ('theme-astro', 'storefront-a', 'Already Astro', 'draft', 2, 1, 'astro', NULL, 'then', 'then', NULL),
           ('theme-deleted', 'storefront-a', 'Deleted', 'draft', 2, 1, NULL, 'start', 'then', 'then', 'gone'),
           ('theme-orphan', 'storefront-gone', 'Of a deleted storefront', 'draft', 2, 1, NULL, 'start', 'then', 'then', NULL);
    INSERT INTO storefront_theme_templates (id, theme_id, type, name, document, draft_generation, created_at, updated_at)
    VALUES ('template-a', 'theme-a', 'home', 'Home', '{}', 5, 'then', 'then');
    INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, source_generation, created_at, updated_at)
    VALUES ('revision-a', 'storefront-a', 'theme-a', 1, 6, 'then', 'then');
    INSERT INTO storefront_theme_builds (id, storefront_id, theme_id, source_revision_id, status, framework, created_at, updated_at)
    VALUES ('build-old', 'storefront-a', 'theme-a', 'revision-a', 'succeeded', NULL, 'then', 'then'),
           ('build-start', 'storefront-a', 'theme-a', 'revision-a', 'succeeded', 'tanstack-start', 'then', 'then');
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as never,
  );
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
});

const rows = (sql: string) => sqlite.prepare(sql).all();
const state = () => ({
  storefronts: rows("SELECT * FROM storefronts ORDER BY id"),
  themes: rows("SELECT * FROM storefront_themes ORDER BY id"),
  templates: rows("SELECT * FROM storefront_theme_templates ORDER BY id"),
  revisions: rows("SELECT * FROM storefront_theme_revisions ORDER BY id"),
  builds: rows("SELECT * FROM storefront_theme_builds ORDER BY id"),
});
const theme = (id: string) =>
  sqlite.prepare("SELECT * FROM storefront_themes WHERE id = ?").get(id) as {
    framework: string | null;
    preview_runtime: string | null;
    source_generation: number;
    release_generation: number;
    updated_at: string;
  };

const set = (
  overrides: Partial<
    Parameters<typeof storefrontThemeDal.setFramework>[0]
  > = {},
) =>
  storefrontThemeDal.setFramework({
    storefrontId: STOREFRONT,
    themeId: THEME,
    framework: "astro",
    expectedFramework: null,
    ...overrides,
  });

describe("storefrontThemeDal.setFramework", () => {
  it("records Astro on a Theme that records no framework, and clears its preview runtime", async () => {
    expect(await set()).toEqual({ ok: true, framework: "astro" });
    expect(theme(THEME)).toMatchObject({
      framework: "astro",
      preview_runtime: null,
    });
    expect(theme(THEME).updated_at).not.toBe("then");
  });

  it("is not Theme source: generations, templates, revisions and builds stay as they were", async () => {
    const before = state();
    await set();
    const after = state();
    expect(theme(THEME)).toMatchObject({
      source_generation: 7,
      release_generation: 4,
    });
    expect(after.templates).toEqual(before.templates);
    expect(after.revisions).toEqual(before.revisions);
    // Each build froze its own framework when it was made.
    expect(after.builds).toEqual(before.builds);
    expect(after.storefronts).toEqual(before.storefronts);
    // No other Theme is touched.
    expect(
      after.themes.filter((row) => (row as { id: string }).id !== THEME),
    ).toEqual(
      before.themes.filter((row) => (row as { id: string }).id !== THEME),
    );
  });

  it("answers a second write as a conflict with what the Theme records, writing nothing", async () => {
    await set();
    const before = state();
    expect(await set()).toEqual({
      ok: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "astro",
    });
    expect(state()).toEqual(before);
  });

  it.each([
    ["theme-start", "tanstack-start"],
    ["theme-astro", "astro"],
  ])(
    "refuses %s, which already records %s, as a conflict",
    async (themeId, framework) => {
      const before = state();
      expect(await set({ themeId })).toEqual({
        ok: false,
        error: "THEME_FRAMEWORK_CONFLICT",
        framework,
      });
      expect(state()).toEqual(before);
    },
  );

  it.each([
    ["a Theme of another storefront", { themeId: "theme-b" }],
    [
      "another storefront's id with this Theme",
      { storefrontId: "storefront-b" },
    ],
    ["a deleted Theme", { themeId: "theme-deleted" }],
    [
      "a Theme whose storefront is deleted",
      { storefrontId: "storefront-gone", themeId: "theme-orphan" },
    ],
    ["a Theme that does not exist", { themeId: "theme-none" }],
  ])("answers null for %s, writing nothing", async (_label, overrides) => {
    const before = state();
    expect(await set(overrides)).toBeNull();
    expect(state()).toEqual(before);
  });

  it.each([["tanstack-start"], [null], [""], ["Astro"], ["vue"]])(
    "refuses to write %j: only astro is recorded through this path",
    async (framework) => {
      const before = state();
      expect(await set({ framework: framework as never })).toEqual({
        ok: false,
        error: "THEME_FRAMEWORK_UNSUPPORTED",
      });
      expect(state()).toEqual(before);
    },
  );

  it.each([["astro"], ["tanstack-start"], [undefined]])(
    "refuses an expected framework of %j: there is no way back from a recorded one",
    async (expectedFramework) => {
      const before = state();
      expect(
        await set({
          themeId: "theme-astro",
          expectedFramework: expectedFramework as never,
        }),
      ).toEqual({ ok: false, error: "THEME_FRAMEWORK_UNSUPPORTED" });
      expect(state()).toEqual(before);
    },
  );

  it("writes in one statement, so a Theme recorded meanwhile is not overwritten", async () => {
    // The row changes between any read the DAL might make and its write:
    // the compare-and-set has to live in the UPDATE itself.
    const db = drizzle(sqlite, { schema: storefrontSchema });
    const update = db.update.bind(db);
    let statements = 0;
    (db as { update: unknown }).update = (
      ...args: Parameters<typeof update>
    ) => {
      statements += 1;
      sqlite
        .prepare(
          "UPDATE storefront_themes SET framework = 'tanstack-start' WHERE id = ?",
        )
        .run(THEME);
      return update(...args);
    };
    vi.mocked(getDb).mockResolvedValue(db as never);
    expect(await set()).toEqual({
      ok: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "tanstack-start",
    });
    expect(statements).toBe(1);
    expect(theme(THEME)).toMatchObject({
      framework: "tanstack-start",
      preview_runtime: "start",
    });
  });
});
