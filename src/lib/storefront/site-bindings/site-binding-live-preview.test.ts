// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import {
  SITE_D1_MIGRATIONS_VIRTUAL_ID,
  applySiteD1Migrations,
  compareD1MigrationNames,
  siteD1MigrationPlanFrom,
  siteD1MigrationsVitePluginSource,
  siteD1MigrationsWorkerSource,
  type SiteD1MigrationPlan,
} from "./site-binding-live-preview";
import { splitD1Sql } from "./site-d1-sql-split";
import { themePreviewStartWorkerSource } from "../compiler/theme-preview-start-runtime";

/** 守拙's config, as `@cloudflare/config` parses it in mode "development". */
const SHOUZHUO_ENV = {
  UPLOADS: { type: "r2", name: "shouzhuo-site-assets" },
  USAGE: { type: "kv", id: "f27b3d13da664bde96e2a9b15e2dd0c5" },
  AUTH_DB: { type: "d1", id: "770e9aea-5b9d-4bc0-9641-5273cfe04ab8" },
  EMAIL: { type: "send-email", allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"] },
  AI_RATE_LIMIT: { type: "rate-limit", namespace: "1001", simple: { limit: 30, period: 60 } },
  ANTHROPIC_API_KEY: { type: "secret" },
  BETTER_AUTH_SECRET: { type: "secret" },
};
const AUTH_SQL = `-- better-auth tables
create table "user" ("id" text not null primary key, "email" text not null unique);
create table "session" ("id" text not null primary key, "userId" text not null references "user" ("id") on delete cascade);
create index "session_userId_idx" on "session" ("userId");
`;
const INQUIRY_SQL = `CREATE TABLE inquiry (
  id TEXT PRIMARY KEY,
  createdAt INTEGER NOT NULL
);
CREATE INDEX inquiry_created ON inquiry (createdAt);`;

const plan = (files: Array<{ name: string; sql: string }> | null, env: Record<string, unknown> = SHOUZHUO_ENV) =>
  siteD1MigrationPlanFrom(env, files, splitD1Sql, compareD1MigrationNames);

describe("the Live Preview's D1 migration plan", () => {
  it("targets the one D1 binding, files in Wrangler's order, split as Wrangler splits", () => {
    const result = plan([
      { name: "0002_inquiry.sql", sql: INQUIRY_SQL },
      { name: "0001_auth.sql", sql: AUTH_SQL },
    ]);
    expect(result.binding).toBe("AUTH_DB");
    expect(result.note).toBeNull();
    expect(result.migrations.map((m) => m.name)).toEqual(["0001_auth.sql", "0002_inquiry.sql"]);
    expect(result.migrations[0]!.statements).toEqual(unstable_splitSqlQuery(AUTH_SQL));
  });

  it("orders by migration number, then name, like compareMigrationPaths", () => {
    const names = ["10_c.sql", "2_b.sql", "init.sql", "0001_a.sql", "0001_0.sql"];
    expect([...names].sort(compareD1MigrationNames)).toEqual([
      "0001_0.sql",
      "0001_a.sql",
      "2_b.sql",
      "10_c.sql",
      "init.sql",
    ]);
  });

  it("carries no id, account or secret from the config into the plan", () => {
    const text = JSON.stringify(plan([{ name: "0001_auth.sql", sql: AUTH_SQL }]));
    expect(text).not.toContain("770e9aea");
    expect(text).not.toContain("f27b3d13");
    expect(text).not.toContain("ANTHROPIC_API_KEY");
    expect(text).not.toContain("1001");
  });

  it("applies nothing with no D1 binding, and says nothing", () => {
    expect(plan([{ name: "0001_auth.sql", sql: AUTH_SQL }], { USAGE: { type: "kv" } })).toEqual({
      binding: null,
      migrations: [],
      note: null,
    });
  });

  it("applies nothing with two D1 bindings, and says why", () => {
    const result = plan([{ name: "0001_auth.sql", sql: AUTH_SQL }], {
      A: { type: "d1" },
      B: { type: "d1" },
    });
    expect(result.binding).toBeNull();
    expect(result.note).toMatch(/2 D1 databases \(A, B\)/);
  });

  it("keeps the files before one that cannot be split, and names that one", () => {
    const result = plan([
      { name: "0001_auth.sql", sql: AUTH_SQL },
      { name: "0002_bad.sql", sql: "BEGIN TRANSACTION; SELECT 1; COMMIT; BEGIN TRANSACTION; SELECT 2; COMMIT;" },
    ]);
    expect(result.migrations.map((m) => m.name)).toEqual(["0001_auth.sql"]);
    expect(result.note).toMatch(/0002_bad\.sql/);
  });
});

/** A real local D1 (Miniflare, through Wrangler), no network, no account. */
describe("applying the plan to a local D1", () => {
  let dir = "";
  let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
  let db: { prepare(sql: string): { all(): Promise<{ results: Array<Record<string, unknown>> }> } };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "site-d1-preview-"));
    await writeFile(
      join(dir, "wrangler.json"),
      JSON.stringify({
        name: "site-d1-preview-test",
        compatibility_date: "2026-09-01",
        d1_databases: [{ binding: "AUTH_DB", database_name: "local", database_id: "morph-preview-local-auth-db" }],
      }),
    );
    proxy = await getPlatformProxy({
      configPath: join(dir, "wrangler.json"),
      persist: false,
      remoteBindings: false,
    });
    db = (proxy.env as Record<string, unknown>).AUTH_DB as typeof db;
  }, 60_000);

  afterAll(async () => {
    await proxy?.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const tables = async () =>
    (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).results.map(
      (row) => row.name,
    );

  it("applies every file to the empty database and records it as Wrangler does", async () => {
    const migrations = plan([
      { name: "0001_auth.sql", sql: AUTH_SQL },
      { name: "0002_inquiry.sql", sql: INQUIRY_SQL },
    ]);
    const result = await applySiteD1Migrations(proxy!.env as Record<string, unknown>, migrations);
    expect(result.applied).toEqual(["0001_auth.sql", "0002_inquiry.sql"]);
    expect(await tables()).toEqual(expect.arrayContaining(["d1_migrations", "inquiry", "session", "user"]));
    const recorded = await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
    expect(recorded.results.map((row) => row.name)).toEqual(["0001_auth.sql", "0002_inquiry.sql"]);
  });

  it("applies nothing the second time (a module evaluated again)", async () => {
    const migrations = plan([
      { name: "0001_auth.sql", sql: AUTH_SQL },
      { name: "0002_inquiry.sql", sql: INQUIRY_SQL },
    ]);
    const result = await applySiteD1Migrations(proxy!.env as Record<string, unknown>, migrations);
    expect(result.applied).toEqual([]);
  });

  it("applies only a new file, and names a failing one without applying it", async () => {
    const migrations: SiteD1MigrationPlan = plan([
      { name: "0001_auth.sql", sql: AUTH_SQL },
      { name: "0002_inquiry.sql", sql: INQUIRY_SQL },
      { name: "0003_more.sql", sql: "CREATE TABLE more (id INTEGER);" },
      { name: "0004_broken.sql", sql: "CREATE TABLE broken (id INTEGER);\nINSERT INTO nowhere VALUES (1);" },
    ]);
    await expect(applySiteD1Migrations(proxy!.env as Record<string, unknown>, migrations)).rejects.toThrow(
      /SITE_D1_MIGRATION_FAILED: 0004_broken\.sql/,
    );
    const names = await tables();
    expect(names).toContain("more");
    // The failing file is one transaction: its first statement is gone too.
    expect(names).not.toContain("broken");
  });

  it("refuses a binding that is not a D1 database, naming it", async () => {
    await expect(
      applySiteD1Migrations({ AUTH_DB: { get() {} } }, plan([{ name: "0001_auth.sql", sql: AUTH_SQL }])),
    ).rejects.toThrow(/SITE_D1_BINDING_MISSING: "AUTH_DB"/);
  });

  it("runs embedded by toString(), as the Worker entry carries it", async () => {
    const embedded = new Function(`return (${applySiteD1Migrations.toString()});`)() as typeof applySiteD1Migrations;
    const result = await embedded(
      proxy!.env as Record<string, unknown>,
      plan([{ name: "0001_auth.sql", sql: AUTH_SQL }]),
    );
    expect(result.applied).toEqual([]);
  });
});

describe("the preview Worker entry", () => {
  it("imports the plan and awaits the migrations only when asked to", () => {
    const off = themePreviewStartWorkerSource("p1", "@astrojs/cloudflare/entrypoints/server", {
      pinRequestSnapshot: true,
    });
    const on = themePreviewStartWorkerSource("p1", "@astrojs/cloudflare/entrypoints/server", {
      pinRequestSnapshot: true,
      siteD1Migrations: true,
    });
    expect(off).not.toContain(SITE_D1_MIGRATIONS_VIRTUAL_ID);
    expect(off).not.toContain("ensureSiteD1Migrations");
    expect(on).toContain(`import siteD1MigrationPlan from ${JSON.stringify(SITE_D1_MIGRATIONS_VIRTUAL_ID)};`);
    expect(on).toContain("await ensureSiteD1Migrations(env);");
    // Inside fetch, after the address probe's answer: every page request
    // waits for it, the probe does not.
    const call = on.indexOf("await ensureSiteD1Migrations(env);");
    expect(call).toBeGreaterThan(on.indexOf("async fetch(request, env, ctx)"));
    expect(call).toBeGreaterThan(on.indexOf("status: 200,"));
    // Off, the entry is exactly what it was without the option.
    expect(on.replace(siteD1MigrationsWorkerSource(), "").replace(
      "    // Never throws: a failure is logged and the page is served.\n    await ensureSiteD1Migrations(env);\n",
      "",
    )).toBe(off);
  });

  it("never throws from ensureSiteD1Migrations: a failure is logged", async () => {
    const source = siteD1MigrationsWorkerSource().replace(/^import .*\n/m, "");
    const errors: string[] = [];
    const run = new Function(
      "siteD1MigrationPlan",
      "console",
      `${source}\nreturn ensureSiteD1Migrations;`,
    )(
      { binding: "AUTH_DB", migrations: [{ name: "0001_x.sql", statements: ["SELECT 1"] }], note: null },
      { log() {}, warn() {}, error: (message: string) => errors.push(message) },
    ) as (env: Record<string, unknown>) => Promise<void>;
    await expect(run({})).resolves.toBeUndefined();
    expect(errors.join("\n")).toMatch(/SITE_D1_BINDING_MISSING: "AUTH_DB"/);
  });
});

describe("the integration's virtual module", () => {
  it("serves a plan that applies nothing when the config cannot be read, and never throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "site-d1-plugin-"));
    try {
      await writeFile(join(dir, "cloudflare.config.ts"), "export default {};\n");
      const fs = await import("node:fs");
      const path = await import("node:path");
      const plugin = new Function(
        "fs",
        "path",
        "workspaceRoot",
        `return ${siteD1MigrationsVitePluginSource("workspaceRoot")};`,
      )(fs, path, dir) as {
        resolveId(source: string): string | null;
        load(this: { addWatchFile(file: string): void }, id: string): Promise<string | null>;
      };
      const id = plugin.resolveId(SITE_D1_MIGRATIONS_VIRTUAL_ID);
      expect(id).toBe(`\0${SITE_D1_MIGRATIONS_VIRTUAL_ID}`);
      expect(plugin.resolveId("virtual:other")).toBeNull();
      const code = await plugin.load.call({ addWatchFile() {} }, id!);
      const served = JSON.parse(code!.replace(/^export default /, "").replace(/;\s*$/, "")) as SiteD1MigrationPlan;
      // Morph's own repository has no @cloudflare/config: the loader is the
      // Theme toolchain's, so here it fails, and the plan says so.
      expect(served.binding).toBeNull();
      expect(served.migrations).toEqual([]);
      expect(served.note).toMatch(/cloudflare\.config\.ts could not be read/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
