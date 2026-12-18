// @vitest-environment node
/**
 * D2 list parity on an Astro Theme (binding-case-table rows 25 and 26), held
 * against a real SQLite database and the real `.astro` parser Worker: Core's
 * claim of an array-valued declared field through a spread and through
 * `items={section.items}`, the whole-list write, the refusal of a list no
 * call site proves, and the row values the row shape does not declare.
 *
 * The pages are the very fixtures the container spec opens
 * (`e2e/astro-list-parity.spec.ts`, `astro-d3-cases.ts`).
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
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import {
  D2_LIST,
  D2_LIST_EXPECTED_CLAIMS,
  D2_LIST_FIELDS_PATH,
  D2_LIST_PATH,
  D2_LIST_REF,
  D2_LIST_SECTIONS,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d2ListFields,
  d2ListPage,
  d2ListRow,
  d2Rows,
  d3HeroFields,
  d3Row,
} from "@/lib/test-utils/astro-d3-cases";

import { storefrontThemeDal } from "./storefront-theme.dal";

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
            if (sql.trim().toUpperCase().startsWith("SELECT")) {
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

let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const STOREFRONT = "storefront-a";
const THEME = "theme-a";
const INDEX = "src/pages/index.astro";
const NONCE = "0123456789abcdef";
const REVISION = "11111111-1111-4111-8111-111111111111";

const DOCUMENT = {
  version: 1,
  sections: [
    d2ListRow("gallery", {
      heading: "Gallery",
      items: d2Rows("gallery"),
      count: 3,
      featured: false,
      tone: "plain",
      undeclared: { keep: true },
    }),
    d2ListRow("pair", { items: d2Rows("pair") }),
    d2ListRow("fixed", { heading: "Fixed", items: d2Rows("fixed") }),
    d3Row("d1", { title: "D1" }),
    d3Row("d2", { title: "D2" }),
  ],
};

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
    CREATE TABLE storefront_theme_files (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, path text NOT NULL, content text NOT NULL,
      mime_type text, is_entry integer DEFAULT 0, version integer DEFAULT 1,
      last_write_attempt_id text, created_at text NOT NULL,
      updated_at text NOT NULL, deleted_at text,
      encoding text DEFAULT 'utf8' NOT NULL, blob_digest text,
      size_bytes integer
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, revision_number integer NOT NULL,
      source_generation integer, message text, source text, snapshot text,
      source_manifest text, created_by text, created_at text NOT NULL,
      updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY NOT NULL, theme_id text NOT NULL,
      type text NOT NULL, name text NOT NULL, route_path text,
      document text NOT NULL, draft_revision_id text,
      published_revision_id text,
      draft_generation integer DEFAULT 1 NOT NULL,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE UNIQUE INDEX storefront_theme_templates_active_name_unique
      ON storefront_theme_templates (theme_id, type, name)
      WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX storefront_theme_templates_active_route_unique
      ON storefront_theme_templates (theme_id, route_path)
      WHERE route_path IS NOT NULL AND deleted_at IS NULL;
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY NOT NULL, template_id text NOT NULL,
      version integer NOT NULL, document text NOT NULL, created_by text,
      created_at text NOT NULL, published_at text
    );
    CREATE TABLE storefront_theme_builds (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, source_revision_id text NOT NULL,
      status text NOT NULL, artifact_prefix text, manifest_json text,
      content_publication_id text, content_dependency text, created_by text,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_releases (
      id text PRIMARY KEY NOT NULL, storefront_id text NOT NULL,
      theme_id text NOT NULL, source_revision_id text NOT NULL,
      theme_build_id text NOT NULL, content_publication_id text,
      status text NOT NULL, metadata text, created_by text,
      created_at text NOT NULL, updated_at text NOT NULL, deleted_at text
    );
    CREATE TABLE storefront_content_publication_items (
      id text PRIMARY KEY NOT NULL, publication_id text NOT NULL,
      item_type text NOT NULL, content_id text NOT NULL,
      revision_id text NOT NULL, metadata text, created_at text NOT NULL,
      updated_at text NOT NULL, deleted_at text
    );
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'active', 'now', 'now'),
           ('storefront-b', 'channel-b', 'Store B', 'active', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, framework, created_at, updated_at)
    VALUES ('theme-a', 'storefront-a', 'Astro Theme', 'draft', 3, 'astro', 'now', 'now'),
           ('theme-b', 'storefront-b', 'Other Theme', 'draft', 3, 'astro', 'now', 'now');
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as never,
  );
  mock.env.DATABASE = database;
  mock.env[parser.bindingName] = parser.binding;
  const insert = sqlite.prepare(
    `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'now', 'now')`,
  );
  for (const file of [
    {
      path: "astro.config.mjs",
      content: 'export default { output: "server" };\n',
    },
    { path: D3_HERO_PATH, content: D3_HERO },
    { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
    { path: D2_LIST_PATH, content: D2_LIST },
    { path: D2_LIST_FIELDS_PATH, content: d2ListFields() },
    { path: INDEX, content: d2ListPage() },
  ]) {
    insert.run(
      `${THEME}:${file.path}`,
      STOREFRONT,
      THEME,
      file.path,
      file.content,
    );
  }
  sqlite
    .prepare(
      `INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, published_revision_id, draft_generation, created_at, updated_at)
       VALUES ('tpl-home', 'theme-a', 'index', 'Default', '/', ?, ?, NULL, 2, 'now', 'now')`,
    )
    .run(JSON.stringify(DOCUMENT), REVISION);
  sqlite
    .prepare(
      `INSERT INTO storefront_theme_template_revisions (id, template_id, version, document, created_at)
       VALUES (?, 'tpl-home', 1, ?, 'now')`,
    )
    .run(REVISION, JSON.stringify(DOCUMENT));
});

afterEach(() => {
  sqlite.close();
  for (const key of Object.keys(mock.env)) delete mock.env[key];
  vi.clearAllMocks();
});

/** Everything a refused write must leave as it was. */
const stored = () => ({
  template: sqlite
    .prepare(
      "SELECT document, draft_revision_id, draft_generation FROM storefront_theme_templates WHERE id = 'tpl-home'",
    )
    .get(),
  revisions: sqlite
    .prepare(
      "SELECT id, version, document FROM storefront_theme_template_revisions WHERE template_id = 'tpl-home' ORDER BY version",
    )
    .all(),
  theme: sqlite
    .prepare(
      "SELECT source_generation FROM storefront_themes WHERE id = 'theme-a'",
    )
    .get(),
});

const draftDocument = () => {
  const row = sqlite
    .prepare(
      "SELECT r.document AS document FROM storefront_theme_templates t JOIN storefront_theme_template_revisions r ON r.id = t.draft_revision_id WHERE t.id = 'tpl-home'",
    )
    .get() as { document: string };
  return JSON.parse(row.document) as typeof DOCUMENT;
};

async function view() {
  const result = await storefrontThemeDal.readRouteBindings({
    storefrontId: STOREFRONT,
    themeId: THEME,
    routePath: "/",
    expectedSourceGeneration: 3,
  });
  if (result.status !== "view") throw new Error(`no view: ${result.status}`);
  return result.view;
}

/** The identity the editor would send for the instance rendering `section`. */
async function identityOf(section: string) {
  const instance = (await view()).instances.find(
    (entry) => entry.section === section,
  );
  if (!instance) throw new Error(`no instance renders ${section}`);
  const { rule, src, start, end } = instance.identity;
  return {
    identity: `${NONCE}:${rule}:${src}:${start}:${end}`,
    componentDigest: instance.componentDigest,
  };
}

const write = async (
  sectionId: string,
  props: Record<string, unknown>,
  expectedDraftGeneration = 2,
) =>
  storefrontThemeDal.updateSectionProps({
    storefrontId: STOREFRONT,
    themeId: THEME,
    templateId: "tpl-home",
    sectionId,
    props,
    expectedDraftGeneration,
    expectedSourceGeneration: 3,
    createdBy: "user-1",
    routePath: "/",
    ...(await identityOf(sectionId)),
  });

/** A row as the editor sends it: its id and declared fields only. */
const declared = <T extends { extra?: unknown }>({ extra: _extra, ...row }: T) =>
  row;

describe("an Astro list field, as Core claims and writes it (D2 rows 25, 26)", () => {
  it("claims the list through a spread and through items={section.items}, and nothing for the page's own list", async () => {
    const bindings = await view();
    expect(bindings.status).toEqual({ kind: "confirmed" });
    expect(
      Object.fromEntries(
        bindings.instances.map((instance) => [
          instance.section,
          instance.claims.map((claim) => claim.field),
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        D2_LIST_SECTIONS.map((section) => [
          section,
          D2_LIST_EXPECTED_CLAIMS[section],
        ]),
      ),
    );
    for (const instance of bindings.instances) {
      if (instance.componentPath !== D2_LIST_PATH) {
        expect(instance.positionFields).toBeUndefined();
        continue;
      }
      expect(instance.componentRef).toBe(D2_LIST_REF);
      expect(instance.sectionType).toBe("list");
      // D2 row 27: proven on the component's own source, whatever the call
      // site passes.
      expect(instance.positionFields).toEqual({ items: "imagePosition" });
      expect(instance.declaredFields).toEqual([
        "heading",
        "items",
        "count",
        "featured",
        "tone",
      ]);
    }
  });

  it("accepts a whole-list write through the spread: a row edited, one added, and only that list changes", async () => {
    const rows = d2Rows("gallery");
    const result = await write("gallery", {
      items: [
        declared({ ...rows[0]!, title: "gallery first, edited" }),
        declared(rows[1]!),
        { id: "gallery-c", title: "gallery third" },
      ],
    });
    expect(result).toMatchObject({ draftGeneration: 3, droppedProps: [] });
    const document = draftDocument();
    expect(document.sections[0]).toEqual({
      ...DOCUMENT.sections[0],
      props: {
        ...DOCUMENT.sections[0]!.props,
        items: [
          { ...rows[0], title: "gallery first, edited" },
          rows[1],
          { id: "gallery-c", title: "gallery third" },
        ],
      },
    });
    // Every other section, byte for byte.
    expect(JSON.stringify(document.sections.slice(1))).toBe(
      JSON.stringify(DOCUMENT.sections.slice(1)),
    );
  });

  it("accepts a whole-list write through items={pair.items}: a row removed, then the rows reordered", async () => {
    const rows = d2Rows("pair");
    const removed = await write("pair", { items: [declared(rows[1]!)] });
    expect(removed).toMatchObject({ draftGeneration: 3, droppedProps: [] });
    expect(draftDocument().sections[1]!.props).toEqual({ items: [rows[1]] });
    const reordered = await write(
      "pair",
      { items: [declared(rows[1]!), declared(rows[0]!)] },
      3,
    );
    expect(reordered).toMatchObject({ draftGeneration: 4 });
    expect(
      (draftDocument().sections[1]!.props.items as { id: string }[]).map(
        (row) => row.id,
      ),
    ).toEqual(["pair-b", "pair-a"]);
  });

  it("keeps the values a row stores beside its declared fields (carryStoredRowValues)", async () => {
    const rows = d2Rows("gallery");
    await write("gallery", {
      items: [rows[1]!, rows[0]!].map((row) => ({
        ...declared(row),
        imagePosition: "top",
      })),
    });
    const props = draftDocument().sections[0]!.props as Record<string, unknown>;
    expect(props.items).toEqual([
      { ...rows[1], imagePosition: "top" },
      { ...rows[0], imagePosition: "top" },
    ]);
    // And the section's own undeclared prop.
    expect(props.undeclared).toEqual({ keep: true });
  });

  it("refuses a list no call site proves (unproven-source), and writes nothing", async () => {
    const before = stored();
    await expect(
      write("fixed", { items: [declared(d2Rows("fixed")[0]!)] }),
    ).rejects.toThrow(
      /INVALID_THEME_CONTENT_FIELD_VALUE:items:unproven-source/,
    );
    expect(stored()).toEqual(before);
    // A declared field this call site does not pass is refused the same way.
    await expect(
      write("pair", { heading: "not passed by this call site" }),
    ).rejects.toThrow(
      /INVALID_THEME_CONTENT_FIELD_VALUE:heading:unproven-source/,
    );
    expect(stored()).toEqual(before);
  });

  it("refuses a list write on a stale draft generation and on a stale source generation", async () => {
    const before = stored();
    const base = {
      storefrontId: STOREFRONT,
      themeId: THEME,
      templateId: "tpl-home",
      sectionId: "gallery",
      props: { items: [] },
      createdBy: "user-1",
      routePath: "/",
      ...(await identityOf("gallery")),
    };
    await expect(
      storefrontThemeDal.updateSectionProps({
        ...base,
        expectedDraftGeneration: 1,
        expectedSourceGeneration: 3,
      }),
    ).rejects.toThrow(/CONFLICT_DRAFT_GENERATION_MISMATCH/);
    await expect(
      storefrontThemeDal.updateSectionProps({
        ...base,
        expectedDraftGeneration: 2,
        expectedSourceGeneration: 2,
      }),
    ).rejects.toThrow(/SELECTION_SOURCE_CONFLICT/);
    expect(stored()).toEqual(before);
  });

  // Owner decision Q4, held by Core and not only by the Inspector: a
  // number, boolean or select reaches the component through the spread, so
  // B1 claims it, yet an Astro write or reset of it is refused with nothing
  // written (Codex review of the D2 design, finding 4).
  it("refuses a direct write or reset of a number, boolean or select field through a spread (Q4), and writes nothing", async () => {
    expect(D2_LIST_EXPECTED_CLAIMS.gallery).toEqual(
      expect.arrayContaining(["count", "featured", "tone"]),
    );
    const before = stored();
    for (const [key, value] of [
      ["count", 5],
      ["featured", false],
      ["tone", "quiet"],
    ] as const) {
      await expect(write("gallery", { [key]: value })).rejects.toThrow(
        new RegExp(`INVALID_THEME_CONTENT_FIELD_VALUE:${key}:deferred-type`),
      );
      expect(stored()).toEqual(before);
    }
    // Beside an accepted field, the whole write is refused.
    await expect(
      write("gallery", { heading: "with a number", count: 7 }),
    ).rejects.toThrow(/INVALID_THEME_CONTENT_FIELD_VALUE:count:deferred-type/);
    expect(stored()).toEqual(before);
    await expect(
      storefrontThemeDal.updateSectionProps({
        storefrontId: STOREFRONT,
        themeId: THEME,
        templateId: "tpl-home",
        sectionId: "gallery",
        props: {},
        resetProps: ["tone"],
        expectedDraftGeneration: 2,
        expectedSourceGeneration: 3,
        createdBy: "user-1",
        routePath: "/",
        ...(await identityOf("gallery")),
      }),
    ).rejects.toThrow(/INVALID_THEME_CONTENT_FIELD_VALUE:tone:deferred-type/);
    expect(stored()).toEqual(before);
  });
});
