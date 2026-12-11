// @vitest-environment node
/**
 * D3 (M3b) D5, Codex review of the D2 design, finding 8: a source write on
 * an Astro Theme (Code save, file delete, workspace rollback) is judged
 * against the Theme's hidden draft sections with the one Hide plan, and
 * carries a guard that those hidden sections still stand, in the same batch
 * as the source-generation CAS. Real SQLite, real `.astro` parser Worker.
 *
 * Every refusal is read back from the database: nothing of the write lands.
 */
import Database from "better-sqlite3";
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

import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";
import {
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  D3_HERO_REF,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";

import { storefrontThemeFileDal } from "./storefront-theme-file.dal";

const mock = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
}));
vi.mock("cloudflare:workers", () => ({ env: mock.env }));
vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

/** D1's `prepare().bind()` over better-sqlite3, as the other DAL tests do. */
const database = {
  prepare: (sql: string) => ({
    bind: (...args: unknown[]) => {
      const numbered = /\?\d+/.test(sql);
      const params = numbered
        ? Object.fromEntries(
            args.map((value, index) => [String(index + 1), value]),
          )
        : args;
      const call = <T>(fn: (stmt: Database.Statement) => T) =>
        fn(sqlite.prepare(sql));
      return {
        run: () =>
          call((stmt) => {
            const upper = sql.trim().toUpperCase();
            if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
              return {
                results: numbered ? stmt.all(params) : stmt.all(...args),
              };
            }
            const result = numbered ? stmt.run(params) : stmt.run(...args);
            return { meta: { changes: result.changes } };
          }),
        all: () =>
          call((stmt) => ({
            results: numbered ? stmt.all(params) : stmt.all(...args),
          })),
        first: () =>
          call((stmt) => (numbered ? stmt.get(params) : stmt.get(...args))),
      };
    },
  }),
  batch: async (
    statements: Array<{ run?: () => unknown; all?: () => unknown }>,
  ) =>
    sqlite.transaction(() =>
      statements.map((statement) =>
        typeof statement.run === "function"
          ? statement.run()
          : typeof statement.all === "function"
            ? statement.all()
            : {},
      ),
    )(),
};

let parser: LocalAstroParser;
beforeAll(async () => {
  parser = await startLocalAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const STOREFRONT = "storefront-a";
const THEME = "theme-a";
const INDEX = "src/pages/index.astro";
const ABOUT = "src/pages/about.astro";

const INDEX_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
---
<html><body><Hero {...home.hero} /></body></html>
`;

/** `team` is hideable here: one mount, the page object only member-read in it. */
const ABOUT_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const about = await morph.pages.get("/about");
---
<html><body><Hero {...about.team} /><Hero {...about.intro} /></body></html>
`;

/** The same page reading `team` before its mount: no longer hideable. */
const ABOUT_EARLY = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const about = await morph.pages.get("/about");
const { title } = about.team;
---
<html><body><p>{title}</p><Hero {...about.team} /><Hero {...about.intro} /></body></html>
`;

/** The same page with other markup and the mount unchanged: still hideable. */
const ABOUT_EDITED = ABOUT_PAGE.replace(
  "<html><body>",
  "<html><body><p>Edited</p>",
);

const section = (id: string, enabled: boolean) => ({
  id,
  type: "hero",
  componentRef: D3_HERO_REF,
  enabled,
  props: {},
});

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
      source_index_version integer, source_index_status text,
      source_index text, framework text, preview_runtime text,
      metadata text, created_at text NOT NULL, updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_files (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, path text NOT NULL, content text NOT NULL,
      mime_type text, is_entry integer DEFAULT 0, version integer DEFAULT 1,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text,
      encoding text DEFAULT 'utf8' NOT NULL, blob_digest text,
      size_bytes integer, last_write_attempt_id text
    );
    CREATE UNIQUE INDEX storefront_theme_files_unique_path_idx
      ON storefront_theme_files (storefront_id, theme_id, path)
      WHERE deleted_at IS NULL;
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, revision_number integer NOT NULL,
      source_generation integer, message text, source text, snapshot text,
      source_manifest text, source_index text, created_by text,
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
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY NOT NULL, template_id text NOT NULL,
      version integer NOT NULL, document text NOT NULL, created_by text,
      created_at text NOT NULL, published_at text
    );
    CREATE TABLE storefront_theme_route_document_moves (
      id text PRIMARY KEY NOT NULL, theme_id text NOT NULL,
      from_route_path text NOT NULL, to_route_path text NOT NULL,
      source_generation integer NOT NULL, sequence integer NOT NULL,
      created_at text NOT NULL
    );
    CREATE TABLE storefront_content_publication_items (
      id text PRIMARY KEY NOT NULL, item_type text NOT NULL,
      content_id text NOT NULL, revision_id text,
      metadata text NOT NULL DEFAULT '{}', deleted_at text
    );
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'active', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, framework, created_at, updated_at)
    VALUES ('theme-a', 'storefront-a', 'Astro Theme', 'draft', 3, 'astro', 'now', 'now');
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as never,
  );
  mock.env.DATABASE = database;
  mock.env.ASTRO_PARSER = parser.binding;
  const insert = sqlite.prepare(
    `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
     VALUES (?, 'storefront-a', 'theme-a', ?, ?, 'now', 'now')`,
  );
  for (const [path, content] of [
    ["astro.config.mjs", "export default {};\n"],
    [D3_HERO_PATH, D3_HERO],
    [D3_HERO_FIELDS_PATH, d3HeroFields()],
    [INDEX, INDEX_PAGE],
    [ABOUT, ABOUT_PAGE],
  ] as const) {
    insert.run(`file:${path}`, path, content);
  }
  // The /about Document: a draft revision hides `team` (the document the
  // editor reads), while the row's own document still shows it.
  sqlite
    .prepare(
      `INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, draft_generation, created_at, updated_at)
       VALUES ('tpl-about', 'theme-a', 'page', '/about', '/about', ?, 'rev-about', 2, 'now', 'now')`,
    )
    .run(
      JSON.stringify({
        version: 1,
        sections: [section("team", true), section("intro", true)],
      }),
    );
  setAboutDraft({ team: false, intro: true });
});

afterEach(() => {
  sqlite.close();
  for (const key of Object.keys(mock.env)) delete mock.env[key];
  vi.clearAllMocks();
});

/** Rewrites /about's draft, as a Hide or Show commit would leave it. */
function setAboutDraft(visibility: { team: boolean; intro: boolean }) {
  sqlite
    .prepare(
      `INSERT INTO storefront_theme_template_revisions (id, template_id, version, document, created_at)
       VALUES ('rev-about', 'tpl-about', 1, ?, 'now')
       ON CONFLICT(id) DO UPDATE SET document = excluded.document`,
    )
    .run(
      JSON.stringify({
        version: 1,
        sections: [
          section("team", visibility.team),
          section("intro", visibility.intro),
        ],
      }),
    );
}

/** The source a refused write must leave exactly as it was. */
function sourceState() {
  return {
    files: sqlite
      .prepare(
        "SELECT path, content, version, deleted_at FROM storefront_theme_files ORDER BY path, id",
      )
      .all(),
    theme: sqlite
      .prepare(
        "SELECT source_generation FROM storefront_themes WHERE id = 'theme-a'",
      )
      .get(),
    revisions: sqlite
      .prepare("SELECT COUNT(*) AS n FROM storefront_theme_revisions")
      .get(),
  };
}

function countParserCalls() {
  const binding = parser.binding;
  const counter = { calls: 0 };
  mock.env.ASTRO_PARSER = {
    fetch: (input: string, init: RequestInit) => {
      counter.calls += 1;
      return binding.fetch(input, init);
    },
  };
  return counter;
}

/** Runs `between` just before the write's batch commits (another writer). */
function commitBeforeBatch(between: () => void) {
  mock.env.DATABASE = {
    ...database,
    batch: async (statements: Parameters<typeof database.batch>[0]) => {
      between();
      mock.env.DATABASE = database;
      return database.batch(statements);
    },
  };
}

const saveAbout = (content: string, expectedSourceGeneration = 3) =>
  storefrontThemeFileDal.saveFile(
    STOREFRONT,
    THEME,
    ABOUT,
    content,
    undefined,
    {
      expectedFileId: `file:${ABOUT}`,
      expectedVersion: 1,
      expectedSourceGeneration,
    },
  );

describe("a Code save on an Astro Theme with a hidden section (D5)", () => {
  it("saves a change that keeps the hidden section's mount guardable", async () => {
    const saved = await saveAbout(ABOUT_EDITED);
    expect(saved).toMatchObject({ content: ABOUT_EDITED, sourceGeneration: 4 });
  });

  it("refuses a save that makes the hidden section unguardable, names it and the remedy, and saves nothing", async () => {
    const before = sourceState();
    await expect(saveAbout(ABOUT_EARLY)).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team" of the \/about page is hidden, .*early-computation.*Show it again first, or keep the mount guardable\./,
    );
    expect(sourceState()).toEqual(before);
  });

  it("judges a batch save on the whole Theme it leaves: a new file reading the page's Document", async () => {
    const before = sourceState();
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        STOREFRONT,
        THEME,
        [
          {
            path: "src/pages/other.astro",
            content: `---
import { morph } from "@morph/sdk/astro";
const about = await morph.pages.get("/about");
---
<p>{about.team.title}</p>
`,
            expectMissing: true,
          },
        ],
        { expectedSourceGeneration: 3 },
      ),
    ).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team" of the \/about page is hidden, .*component-reads-content/,
    );
    expect(sourceState()).toEqual(before);
  });

  it("judges a batch save on the files it leaves, deletions included", async () => {
    const before = sourceState();
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        STOREFRONT,
        THEME,
        [
          {
            path: "src/components/Note.astro",
            content: "<p>note</p>\n",
            expectMissing: true,
          },
        ],
        {
          expectedSourceGeneration: 3,
          deletions: [
            {
              path: ABOUT,
              expectedFileId: `file:${ABOUT}`,
              expectedVersion: 1,
            },
          ],
        },
      ),
    ).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team" of the \/about page is hidden, .*no-call-site/,
    );
    expect(sourceState()).toEqual(before);
  });

  it("refuses deleting the page that guards the hidden section, and deletes nothing", async () => {
    const before = sourceState();
    await expect(
      storefrontThemeFileDal.deleteFile(
        STOREFRONT,
        THEME,
        ABOUT,
        `file:${ABOUT}`,
        1,
        { expectedSourceGeneration: 3 },
      ),
    ).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team" of the \/about page is hidden, .*no-call-site/,
    );
    expect(sourceState()).toEqual(before);
  });

  it("deletes a file the plan does not need", async () => {
    await expect(
      storefrontThemeFileDal.deleteFile(
        STOREFRONT,
        THEME,
        INDEX,
        `file:${INDEX}`,
        1,
        { expectedSourceGeneration: 3 },
      ),
    ).resolves.toBe(true);
  });

  it("refuses retryably when the parser is unavailable, never saving unjudged", async () => {
    const before = sourceState();
    delete mock.env.ASTRO_PARSER;
    await expect(saveAbout(ABOUT_EDITED)).rejects.toThrow(
      /^THEME_HIDDEN_SECTIONS_UNCONFIRMABLE: .*Try again in a moment\./,
    );
    expect(sourceState()).toEqual(before);
  });

  it("with nothing hidden, saves without asking the parser, even an unguardable page", async () => {
    setAboutDraft({ team: true, intro: true });
    const fetch = countParserCalls();
    const saved = await saveAbout(ABOUT_EARLY);
    expect(saved).toMatchObject({ sourceGeneration: 4 });
    expect(fetch.calls).toBe(0);
  });
});

describe("Hide and a Code save racing (D5, both commit orders)", () => {
  it("a Hide committing between the save's judgement and its batch fails the save (nothing hidden before)", async () => {
    setAboutDraft({ team: true, intro: true });
    const before = sourceState();
    commitBeforeBatch(() => setAboutDraft({ team: false, intro: true }));
    await expect(saveAbout(ABOUT_EARLY)).rejects.toThrow(
      /^CONFLICT_HIDDEN_SECTIONS_CHANGED: /,
    );
    expect(sourceState()).toEqual(before);
    // Judged again with `team` hidden, the same save is refused for it.
    await expect(saveAbout(ABOUT_EARLY)).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team"/,
    );
    expect(sourceState()).toEqual(before);
  });

  it("a second Hide committing in that window fails the save as well", async () => {
    const before = sourceState();
    commitBeforeBatch(() => setAboutDraft({ team: false, intro: false }));
    await expect(saveAbout(ABOUT_EDITED)).rejects.toThrow(
      /^CONFLICT_HIDDEN_SECTIONS_CHANGED: /,
    );
    expect(sourceState()).toEqual(before);
  });

  it("a Show in that window fails the save too, and the retry saves", async () => {
    commitBeforeBatch(() => setAboutDraft({ team: true, intro: true }));
    await expect(saveAbout(ABOUT_EDITED)).rejects.toThrow(
      /^CONFLICT_HIDDEN_SECTIONS_CHANGED: /,
    );
    await expect(saveAbout(ABOUT_EDITED)).resolves.toMatchObject({
      sourceGeneration: 4,
    });
  });

  it("a source generation change still wins over the hidden-sections conflict", async () => {
    commitBeforeBatch(() => {
      setAboutDraft({ team: true, intro: true });
      sqlite.exec(
        "UPDATE storefront_themes SET source_generation = 4 WHERE id = 'theme-a'",
      );
    });
    await expect(saveAbout(ABOUT_EDITED)).rejects.toThrow(
      /^CONFLICT_SOURCE_GENERATION_MISMATCH: /,
    );
  });
});

describe("workspace rollback after Hide (D5)", () => {
  const seedRevision = (revisionNumber: number, about: string) =>
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, source_generation, snapshot, created_at, updated_at)
         VALUES (?, 'storefront-a', 'theme-a', ?, 2, ?, 'now', 'now')`,
      )
      .run(
        `revision-${revisionNumber}`,
        revisionNumber,
        JSON.stringify(
          (
            sqlite
              .prepare(
                "SELECT path, content, mime_type AS mimeType, is_entry AS isEntry FROM storefront_theme_files WHERE deleted_at IS NULL ORDER BY path",
              )
              .all() as Array<{
              path: string;
              content: string;
              mimeType: string | null;
              isEntry: number;
            }>
          ).map((file) => ({
            path: file.path,
            content: file.path === ABOUT ? about : file.content,
            mimeType: file.mimeType ?? "text/plain",
            isEntry: Boolean(file.isEntry),
          })),
        ),
      );

  it("refuses rolling back to source that cannot guard the hidden section, and restores nothing", async () => {
    seedRevision(1, ABOUT_EARLY);
    const before = sourceState();
    await expect(
      storefrontThemeFileDal.rollbackToRevision(STOREFRONT, THEME, 1, {
        expectedSourceGeneration: 3,
      }),
    ).rejects.toThrow(
      /^THEME_HIDDEN_SECTION_UNGUARDED: The section "team" of the \/about page is hidden, .*Show it again first, or keep the mount guardable\./,
    );
    expect(sourceState()).toEqual(before);
  });

  it("rolls back to source that still guards it", async () => {
    seedRevision(2, ABOUT_EDITED);
    const files = await storefrontThemeFileDal.rollbackToRevision(
      STOREFRONT,
      THEME,
      2,
      { expectedSourceGeneration: 3 },
    );
    expect(files.find((file) => file.path === ABOUT)).toMatchObject({
      content: ABOUT_EDITED,
    });
  });

  it("refuses a rollback a Hide raced, retryably", async () => {
    setAboutDraft({ team: true, intro: true });
    seedRevision(1, ABOUT_EARLY);
    const before = sourceState();
    commitBeforeBatch(() => setAboutDraft({ team: false, intro: true }));
    await expect(
      storefrontThemeFileDal.rollbackToRevision(STOREFRONT, THEME, 1, {
        expectedSourceGeneration: 3,
      }),
    ).rejects.toThrow(/^CONFLICT_HIDDEN_SECTIONS_CHANGED: /);
    expect(sourceState()).toEqual(before);
  });
});

describe("a Start Theme's source writes are unchanged (D5 is Astro only)", () => {
  it("saves without reading hidden sections or asking the parser", async () => {
    sqlite.exec(
      "UPDATE storefront_themes SET framework = 'tanstack-start' WHERE id = 'theme-a'",
    );
    const fetch = countParserCalls();
    const saved = await saveAbout(ABOUT_EARLY);
    expect(saved).toMatchObject({ sourceGeneration: 4 });
    expect(fetch.calls).toBe(0);
  });
});
