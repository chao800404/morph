// @vitest-environment node
/**
 * The `astro-modes` fixture Theme (category D2 design §4; Codex review of the
 * design, finding 12) against a real SQLite database and the real `.astro`
 * parser Worker: Core's binding view and section write of each fixed page,
 * and the island-sibling B1 rule.
 *
 * - Deferred output has no claims. Only verified page inputs and fallback
 *   fields can be written. An unbound island leaves its neighbors editable.
 * - A Client Island beside a heading: the heading stays editable.
 * - The dynamic `[slug]` page has no Document (`dynamic-route`).
 *
 * The pages are the very fixtures the container spec opens
 * (`e2e/astro-render-modes.spec.ts`, `astro-modes-cases.ts`).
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
import { D3_HERO_PATH, d3Row } from "@/lib/test-utils/astro-d3-cases";
import {
  MODES_CLOCK_PATH,
  MODES_DOCUMENT_ROUTES,
  MODES_PAGES,
  astroModesFiles,
} from "@/lib/test-utils/astro-modes-cases";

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
const NONCE = "0123456789abcdef";

type ModesRoute = (typeof MODES_DOCUMENT_ROUTES)[number];
const templateId = (routePath: string) =>
  `tpl-${routePath === "/" ? "home" : routePath.slice(1)}`;
const documentOf = (routePath: string) => ({
  version: 1,
  sections: [d3Row("hero", { title: `${routePath} title`, desc: `${routePath} desc` })],
});

/**
 * The Theme with its Server Island passed the page's `clock` section, the
 * Clock declaring a `label` text field it renders: a spread B1 would claim
 * anywhere but on a `server:defer` call site.
 */
const withIslandSection = () =>
  astroModesFiles()
    .map((file) =>
      file.path === MODES_PAGES["/server-island"]
        ? {
            ...file,
            content: file.content.replace(
              "<Clock server:defer>",
              "<Clock server:defer {...content.clock}>",
            ),
          }
        : file.path === MODES_CLOCK_PATH
          ? {
              ...file,
              content: file.content
                .replace(
                  "const servedAt",
                  'const { label = "CLOCK-DEFAULT" } = Astro.props;\nconst servedAt',
                )
                .replace("</p>", " {label}</p>"),
            }
          : file,
    )
    .concat({
      path: "src/components/Clock.fields.ts",
      content:
        'export const contentFields = {\n  label: { type: "text", label: "Label" },\n} as const;\n',
    });

const seed = (files: readonly { path: string; content: string }[]) => {
  const insert = sqlite.prepare(
    `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'now', 'now')`,
  );
  for (const file of files) {
    insert.run(`${THEME}:${file.path}`, STOREFRONT, THEME, file.path, file.content);
  }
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
  for (const routePath of MODES_DOCUMENT_ROUTES) {
    const revision = `rev-${templateId(routePath)}`;
    const document = JSON.stringify(documentOf(routePath));
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document, draft_revision_id, published_revision_id, draft_generation, created_at, updated_at)
         VALUES (?, 'theme-a', ?, ?, ?, ?, ?, NULL, 2, 'now', 'now')`,
      )
      .run(
        templateId(routePath),
        routePath === "/" ? "index" : "page",
        routePath === "/" ? "Default" : routePath,
        routePath,
        document,
        revision,
      );
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_template_revisions (id, template_id, version, document, created_at)
         VALUES (?, ?, 1, ?, 'now')`,
      )
      .run(revision, templateId(routePath), document);
  }
});

afterEach(() => {
  sqlite.close();
  for (const key of Object.keys(mock.env)) delete mock.env[key];
  vi.clearAllMocks();
});

/** Everything a refused write must leave as it was. */
const stored = (routePath: string) => ({
  template: sqlite
    .prepare(
      "SELECT document, draft_revision_id, draft_generation FROM storefront_theme_templates WHERE id = ?",
    )
    .get(templateId(routePath)),
  revisions: sqlite
    .prepare(
      "SELECT id, version, document FROM storefront_theme_template_revisions WHERE template_id = ? ORDER BY version",
    )
    .all(templateId(routePath)),
});

const draftDocument = (routePath: string) => {
  const row = sqlite
    .prepare(
      "SELECT r.document AS document FROM storefront_theme_templates t JOIN storefront_theme_template_revisions r ON r.id = t.draft_revision_id WHERE t.id = ?",
    )
    .get(templateId(routePath)) as { document: string };
  return JSON.parse(row.document) as ReturnType<typeof documentOf>;
};

async function readView(routePath: string) {
  const result = await storefrontThemeDal.readRouteBindings({
    storefrontId: STOREFRONT,
    themeId: THEME,
    routePath,
    expectedSourceGeneration: 3,
  });
  if (result.status !== "view") throw new Error(`no view: ${result.status}`);
  return result.view;
}

/** The identity the editor would send for `instance`. */
const identityFor = (instance: {
  identity: { rule: number; src: string; start: number; end: number };
  componentDigest: string;
}) => {
  const { rule, src, start, end } = instance.identity;
  return {
    identity: `${NONCE}:${rule}:${src}:${start}:${end}`,
    componentDigest: instance.componentDigest,
  };
};

const write = async (
  routePath: ModesRoute,
  sectionId: string,
  props: Record<string, unknown>,
  instanceOf: (view: Awaited<ReturnType<typeof readView>>) => Parameters<typeof identityFor>[0],
) =>
  storefrontThemeDal.updateSectionProps({
    storefrontId: STOREFRONT,
    themeId: THEME,
    templateId: templateId(routePath),
    sectionId,
    props,
    expectedDraftGeneration: 2,
    expectedSourceGeneration: 3,
    createdBy: "user-1",
    routePath,
    ...identityFor(instanceOf(await readView(routePath))),
  });

const heroOf = (view: Awaited<ReturnType<typeof readView>>) => {
  const hero = view.instances.find((instance) => instance.section === "hero");
  if (!hero) throw new Error("no instance renders hero");
  return hero;
};
const clockOf = (view: Awaited<ReturnType<typeof readView>>) => {
  const clock = view.instances.find(
    (instance) => instance.componentPath === MODES_CLOCK_PATH,
  );
  if (!clock) throw new Error("no Clock instance");
  return clock;
};

describe("the astro-modes Theme as Core reads and writes it (D2 design §4)", () => {
  it("reads the Server Island page: the heading is claimed, the island is a candidate that claims nothing and is marked as a Server Island", async () => {
    seed(astroModesFiles());
    const view = await readView("/server-island");
    expect(view.status).toEqual({ kind: "confirmed" });
    const hero = heroOf(view);
    expect(hero.componentPath).toBe(D3_HERO_PATH);
    expect(hero.claims.map((claim) => claim.field)).toEqual(["desc", "title"]);
    expect(hero.serverIsland).toBeUndefined();
    const clock = clockOf(view);
    expect(clock.section).toBeNull();
    expect(clock.claims).toEqual([]);
    expect(clock.serverIsland).toBe(true);
  });

  it("writes the heading beside the Server Island, and only that section", async () => {
    seed(astroModesFiles());
    const result = await write("/server-island", "hero", { title: "edited beside the island" }, heroOf);
    expect(result).toMatchObject({ draftGeneration: 3, droppedProps: [] });
    expect(draftDocument("/server-island")).toEqual({
      version: 1,
      sections: [
        d3Row("hero", { title: "edited beside the island", desc: "/server-island desc" }),
      ],
    });
  });

  const direct = "<Clock server:defer {...content.clock} />";
  const child = "<Clock {...content.clock} />";
  it.each([
    ["conditional", `{true && ${direct}}`],
    ["loop", `{[1].map(() => ${direct})}`],
    [
      "nested deferred fallback",
      `<Clock server:defer><div slot="fallback">${direct}</div></Clock>`,
    ],
    [
      "second level",
      `<Clock server:defer><div slot="fallback"><span>${child}</span></div></Clock>`,
    ],
    [
      "expression slot",
      `<Clock server:defer><div slot={"fallback"}>${child}</div></Clock>`,
    ],
    [
      "wrapper spread",
      `<Clock server:defer><div slot="fallback" {...{}}>${child}</div></Clock>`,
    ],
    [
      "fragment",
      `<Clock server:defer><Fragment slot="fallback">${child}</Fragment></Clock>`,
    ],
    [
      "shared input",
      `<Clock server:defer {...content.clock}><div slot="fallback">${child}</div></Clock>`,
    ],
  ])("does not grant page input for %s", async (_, source) => {
    seed(
      withIslandSection().map((file) =>
        file.path === MODES_PAGES["/server-island"]
          ? {
              ...file,
              content: file.content.replace(
                /<Clock server:defer[\s\S]*?<\/Clock>/,
                source,
              ),
            }
          : file,
      ),
    );
    const view = await readView("/server-island");
    const clocks = view.instances.filter(
      (instance) => instance.componentPath === MODES_CLOCK_PATH,
    );
    expect(clocks.length).toBeGreaterThan(0);
    for (const clock of clocks) {
      expect(clock.pageInput).toBeUndefined();
      expect(clock.claims).toEqual([]);
    }
    expect(heroOf(view).claims.length).toBeGreaterThan(0);
  });

  it.each(["input", "fallback"] as const)(
    "writes a declared %s field from the page without claiming rendered island output",
    async (kind) => {
      const files = withIslandSection().map((file) => {
        if (file.path === MODES_CLOCK_PATH)
          return {
            ...file,
            content: file.content.replace(" {label}", " {label.toUpperCase()}"),
          };
        if (kind !== "fallback" || file.path !== MODES_PAGES["/server-island"])
          return file;
        return {
          ...file,
          content: file.content
            .replace(
              "<Clock server:defer {...content.clock}>",
              "<Clock server:defer>",
            )
            .replace(
              /<p slot="fallback".*?<\/p>/,
              '<div slot="fallback"><Clock {...content.clock} /></div>',
            ),
        };
      });
      seed(files);
      const select = (view: Awaited<ReturnType<typeof readView>>) =>
        view.instances.find((instance) => instance.section === "clock")!;
      const view = await readView("/server-island");
      expect(view.status).toEqual({ kind: "confirmed" });
      expect(view.instances.map((i) => i.section)).toContain("clock");
      const clock = select(view);
      expect(clock.serverIsland).toBe(true);
      expect(clock.claims).toEqual([]);
      expect(clock.pageInput?.kind).toBe(kind);
      expect(clock.pageInput?.claims.map((c) => c.field)).toEqual(["label"]);
      // The stored Document has a `clock` section for the island to read.
      const withClock = JSON.stringify({
        version: 1,
        sections: [
          ...documentOf("/server-island").sections,
          {
            id: "clock",
            type: clock.sectionType,
            componentRef: clock.componentRef,
            enabled: true,
            props: { label: "stored label" },
          },
        ],
      });
      sqlite
        .prepare(
          "UPDATE storefront_theme_template_revisions SET document = ? WHERE template_id = ?",
        )
        .run(withClock, templateId("/server-island"));
      sqlite
        .prepare(
          "UPDATE storefront_theme_templates SET document = ? WHERE id = ?",
        )
        .run(withClock, templateId("/server-island"));
      const before = stored("/server-island");
      const request = {
        storefrontId: STOREFRONT,
        themeId: THEME,
        templateId: templateId("/server-island"),
        sectionId: "clock",
        props: { label: "stale" },
        createdBy: "user-1",
        routePath: "/server-island",
        expectedDraftGeneration: 2,
        expectedSourceGeneration: 3,
        ...identityFor(clock),
      };
      await expect(
        storefrontThemeDal.updateSectionProps({
          ...request,
          componentDigest: "0".repeat(64),
        }),
      ).rejects.toThrow(/SECTION_SOURCE_UNCONFIRMABLE: source-stale/);
      expect(stored("/server-island")).toEqual(before);
      await expect(
        storefrontThemeDal.updateSectionProps({
          ...request,
          expectedSourceGeneration: 2,
        }),
      ).rejects.toThrow(/source/i);
      expect(stored("/server-island")).toEqual(before);
      const result = await write(
        "/server-island",
        "clock",
        { label: "island text" },
        select,
      );
      expect(result).toMatchObject({ draftGeneration: 3, droppedProps: [] });
      const after = stored("/server-island");
      await expect(
        storefrontThemeDal.updateSectionProps(request),
      ).rejects.toThrow(/CONFLICT_DRAFT_GENERATION_MISMATCH/);
      expect(stored("/server-island")).toEqual(after);
      expect(draftDocument("/server-island").sections[1]?.props).toEqual({
        label: "island text",
      });
    },
  );

  it("refuses an unproved deferred prop and still lets the neighboring heading write", async () => {
    seed(
      withIslandSection().map((file) =>
        file.path === MODES_PAGES["/server-island"]
          ? {
              ...file,
              content: file.content.replace(
                "{...content.clock}",
                '{...content.clock} label="controlled"',
              ),
            }
          : file,
      ),
    );
    const clock = clockOf(await readView("/server-island"));
    expect(clock.pageInput).toBeUndefined();
    // The stored Document has a `clock` section for the island to read.
    const withClock = JSON.stringify({
      version: 1,
      sections: [
        ...documentOf("/server-island").sections,
        {
          id: "clock",
          type: clock.sectionType,
          componentRef: clock.componentRef,
          enabled: true,
          props: { label: "stored label" },
        },
      ],
    });
    sqlite
      .prepare(
        "UPDATE storefront_theme_template_revisions SET document = ? WHERE template_id = ?",
      )
      .run(withClock, templateId("/server-island"));
    sqlite
      .prepare(
        "UPDATE storefront_theme_templates SET document = ? WHERE id = ?",
      )
      .run(withClock, templateId("/server-island"));
    const before = stored("/server-island");
    await expect(
      write("/server-island", "clock", { label: "island text" }, clockOf),
    ).rejects.toThrow(
      /SECTION_SOURCE_UNCONFIRMED.*server-island.*Server Island/,
    );
    expect(stored("/server-island")).toEqual(before);
    const result = await write(
      "/server-island",
      "hero",
      { title: "still editable" },
      heroOf,
    );
    expect(result).toMatchObject({ draftGeneration: 3 });
  });

  it("writes the heading beside a Client Island, on the static page and on the SSR page", async () => {
    seed(astroModesFiles());
    for (const routePath of ["/island", "/", "/ssr"] as const) {
      const view = await readView(routePath);
      expect(view.status, routePath).toEqual({ kind: "confirmed" });
      expect(heroOf(view).claims.map((claim) => claim.field), routePath).toEqual([
        "desc",
        "title",
      ]);
      const result = await write(routePath, "hero", { title: `${routePath} edited` }, heroOf);
      expect(result, routePath).toMatchObject({ draftGeneration: 3 });
      expect(draftDocument(routePath).sections[0]!.props).toEqual({
        title: `${routePath} edited`,
        desc: `${routePath} desc`,
      });
    }
  });

  it("refuses the dynamic [slug] page as a whole: it has no Document (dynamic-route)", async () => {
    seed(astroModesFiles());
    const view = await readView("/blog/[slug]");
    expect(view.status).toMatchObject({
      kind: "refused",
      class: "capability-limit",
      reason: "dynamic-route",
    });
    expect(view.instances).toEqual([]);
  });
});
