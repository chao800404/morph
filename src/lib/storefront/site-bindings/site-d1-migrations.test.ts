// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ResolvedSiteBinding, SiteBindingDeclaration } from "./site-binding-types";
import { sha256Hex } from "./site-d1-migration-files";
import {
  readSiteBindingDeclaration,
  runSiteD1Migrations,
  siteMigrationConfirmToken,
  type SiteD1Target,
  type SiteMigrationLedger,
  type SiteMigrationRunRecord,
  type SiteMigrationRunner,
} from "./site-d1-migrations";

const STOREFRONT = "storefront-a";
const DB_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_DB_ID = "99999999-2222-4333-8444-555555555555";

const AUTH_SQL = `create table "user" ("id" text not null primary key, "email" text not null unique);\ncreate index "user_email_idx" on "user" ("email");`;
const INQUIRY_SQL = `CREATE TABLE inquiry (id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL);`;

const d1Declaration = (
  bindings: SiteBindingDeclaration["bindings"] = [
    { name: "AUTH_DB", type: "d1", migrationsDir: null },
  ],
): SiteBindingDeclaration => ({ bindings, secrets: [], ignoredRoutingKeys: [] });

const mapped: ResolvedSiteBinding[] = [
  {
    name: "AUTH_DB",
    type: "d1",
    databaseId: DB_ID,
    databaseName: "morph-site-storefront-a-publish-auth-db",
  },
];

type Call =
  | { kind: "dryRun"; files: string[] }
  | { kind: "readApplied"; target: SiteD1Target }
  | { kind: "bookmark"; target: SiteD1Target }
  | { kind: "applyRemote"; target: SiteD1Target; files: string[] }
  | { kind: "close" };

/** A fake site database plus the runner around it. */
function fakeRunner(
  options: {
    applied?: string[];
    dryRunFailsOn?: { file: string; error: string };
    applyFailsOn?: { file: string; error: string };
    readAppliedFails?: boolean;
    bookmarkFails?: boolean;
  } = {},
) {
  const remote = { applied: [...(options.applied ?? [])] };
  const calls: Call[] = [];
  const runner: SiteMigrationRunner = {
    async dryRun({ files }) {
      calls.push({ kind: "dryRun", files: files.map((f) => f.name) });
      if (options.dryRunFailsOn) {
        return { ok: false, ...options.dryRunFailsOn };
      }
      return { ok: true };
    },
    async readApplied(target) {
      calls.push({ kind: "readApplied", target });
      if (options.readAppliedFails) return { ok: false, error: "API 10000" };
      return { ok: true, names: [...remote.applied] };
    },
    async bookmark(target) {
      calls.push({ kind: "bookmark", target });
      if (options.bookmarkFails) return { ok: false, error: "time travel down" };
      return { ok: true, bookmark: "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683" };
    },
    async applyRemote(target, files) {
      calls.push({ kind: "applyRemote", target, files: files.map((f) => f.name) });
      for (const file of files) {
        if (options.applyFailsOn?.file === file.name) {
          return { ok: false, ...options.applyFailsOn };
        }
        remote.applied.push(file.name);
      }
      return { ok: true };
    },
    async close() {
      calls.push({ kind: "close" });
    },
  };
  return { runner, calls, remote };
}

function memoryLedger(initial: SiteMigrationRunRecord[] = []) {
  const runs = initial.map((run) => ({
    ...run,
    status: "applied" as "applying" | "applied" | "failed",
    error: null as string | null,
  }));
  const ledger: SiteMigrationLedger = {
    async recordedDigests({ storefrontId, environment, databaseId }) {
      const map = new Map<string, string>();
      for (const run of runs) {
        if (
          run.storefrontId !== storefrontId ||
          run.environment !== environment ||
          run.databaseId !== databaseId
        ) {
          continue;
        }
        for (const file of run.pending) map.set(file.name, file.sha256);
      }
      return map;
    },
    async begin(run) {
      runs.push({ ...run, status: "applying", error: null });
    },
    async finish({ id, status, error }) {
      const run = runs.find((entry) => entry.id === id);
      if (run && run.status === "applying") {
        run.status = status;
        run.error = error;
      }
    },
  };
  return { ledger, runs };
}

const files = (entries: Record<string, string>) =>
  Object.entries(entries).map(([path, content]) => ({ path, content }));

const shouzhuoFiles = files({
  "migrations/0001_auth.sql": AUTH_SQL,
  "migrations/0002_inquiry.sql": INQUIRY_SQL,
  "src/pages/index.astro": "---\n---\n<h1>hi</h1>",
});

async function recordedRun(
  name: string,
  sql: string,
  databaseId = DB_ID,
): Promise<SiteMigrationRunRecord> {
  return {
    id: `run-${name}`,
    storefrontId: STOREFRONT,
    environment: "publish",
    releaseId: "release-0",
    themeBuildId: "build-0",
    bindingName: "AUTH_DB",
    databaseId,
    pending: [{ name, sha256: await sha256Hex(sql) }],
    bookmark: "b0",
    destructiveConfirmedBy: null,
  };
}

function run(
  overrides: Partial<Parameters<typeof runSiteD1Migrations>[0]> & {
    runner?: SiteMigrationRunner | null;
  },
) {
  const { runner, ...rest } = overrides;
  return runSiteD1Migrations({
    storefrontId: STOREFRONT,
    environment: "publish",
    releaseId: "release-1",
    themeBuildId: "build-1",
    declaration: d1Declaration(),
    resolveBindings: async () => mapped,
    readSourceFiles: async () => shouzhuoFiles,
    createRunner: async () => (runner === undefined ? fakeRunner().runner : runner),
    ledger: memoryLedger().ledger,
    confirmation: null,
    newRunId: () => "run-new",
    ...rest,
  });
}

describe("runSiteD1Migrations", () => {
  it("does nothing, and creates no runner, for a build that declares no D1", async () => {
    let created = false;
    const outcome = await run({
      declaration: d1Declaration([{ name: "UPLOADS", type: "r2" }]),
      createRunner: async () => {
        created = true;
        return fakeRunner().runner;
      },
    });
    expect(outcome).toEqual({ ok: true, applied: [] });
    expect(created).toBe(false);
  });

  it("applies 守拙's migrations on first publish: dry run, bookmark, record, apply, in that order", async () => {
    const fake = fakeRunner();
    const { ledger, runs } = memoryLedger();
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toEqual({
      ok: true,
      applied: [{ bindingName: "AUTH_DB", files: ["0001_auth.sql", "0002_inquiry.sql"] }],
    });
    expect(fake.calls.map((call) => call.kind)).toEqual([
      "readApplied",
      "dryRun",
      "bookmark",
      "applyRemote",
      "close",
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "applied",
      releaseId: "release-1",
      databaseId: DB_ID,
      bookmark: expect.any(String),
      pending: [
        { name: "0001_auth.sql", sha256: await sha256Hex(AUTH_SQL) },
        { name: "0002_inquiry.sql", sha256: await sha256Hex(INQUIRY_SQL) },
      ],
    });
  });

  it("a second publish of the same migrations applies nothing and runs no dry run", async () => {
    const fake = fakeRunner();
    const { ledger, runs } = memoryLedger();
    await run({ runner: fake.runner, ledger });
    const second = fakeRunner({ applied: fake.remote.applied });
    const outcome = await run({ runner: second.runner, ledger });
    expect(outcome).toEqual({
      ok: true,
      applied: [{ bindingName: "AUTH_DB", files: [] }],
    });
    expect(second.calls.map((call) => call.kind)).toEqual(["readApplied", "close"]);
    expect(runs).toHaveLength(1);
  });

  it("a dry-run failure writes nothing remotely and names the file", async () => {
    const fake = fakeRunner({
      dryRunFailsOn: { file: "0002_inquiry.sql", error: "near \"TABL\": syntax error" },
    });
    const { ledger, runs } = memoryLedger();
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({
      ok: false,
      code: "SITE_MIGRATION_DRY_RUN_FAILED",
      file: "migrations/0002_inquiry.sql",
      error: 'near "TABL": syntax error',
    });
    expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
    expect(fake.calls.map((call) => call.kind)).not.toContain("bookmark");
    expect(runs).toHaveLength(0);
    expect(fake.calls.at(-1)).toEqual({ kind: "close" });
  });

  it("refuses an applied migration that was edited since", async () => {
    const fake = fakeRunner({ applied: ["0001_auth.sql"] });
    const { ledger } = memoryLedger([
      await recordedRun("0001_auth.sql", `${AUTH_SQL}\n-- original`),
    ]);
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({
      ok: false,
      code: "SITE_MIGRATION_APPLIED_EDITED",
      file: "migrations/0001_auth.sql",
    });
    expect(fake.calls.map((call) => call.kind)).toEqual(["readApplied", "close"]);
  });

  it("refuses an applied migration that was removed", async () => {
    const fake = fakeRunner({ applied: ["0000_old.sql"] });
    const outcome = await run({ runner: fake.runner });
    expect(outcome).toMatchObject({
      ok: false,
      code: "SITE_MIGRATION_APPLIED_MISSING",
      file: "migrations/0000_old.sql",
    });
  });

  it("refuses an applied migration Morph has no digest for (fails closed)", async () => {
    const fake = fakeRunner({ applied: ["0001_auth.sql"] });
    const outcome = await run({ runner: fake.runner });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_APPLIED_UNRECORDED" });
    expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
  });

  it("does not take another database's record as proof", async () => {
    const fake = fakeRunner({ applied: ["0001_auth.sql"] });
    const { ledger } = memoryLedger([
      await recordedRun("0001_auth.sql", AUTH_SQL, OTHER_DB_ID),
    ]);
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_APPLIED_UNRECORDED" });
  });

  it("refuses a new migration that sorts before an applied one", async () => {
    const fake = fakeRunner({ applied: ["0002_inquiry.sql"] });
    const { ledger } = memoryLedger([await recordedRun("0002_inquiry.sql", INQUIRY_SQL)]);
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({
      ok: false,
      code: "SITE_MIGRATION_OUT_OF_ORDER",
      file: "migrations/0001_auth.sql",
    });
  });

  it("a failing file aborts with the file, the D1 error and the bookmark, and records the failure", async () => {
    const fake = fakeRunner({
      applyFailsOn: { file: "0002_inquiry.sql", error: "table inquiry already exists: SQLITE_ERROR" },
    });
    const { ledger, runs } = memoryLedger();
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({
      ok: false,
      code: "SITE_MIGRATION_APPLY_FAILED",
      file: "migrations/0002_inquiry.sql",
      error: "table inquiry already exists: SQLITE_ERROR",
      bookmark: expect.any(String),
    });
    expect((outcome as { message: string }).message).toContain("migrations/0002_inquiry.sql");
    expect(runs[0]).toMatchObject({
      status: "failed",
      error: expect.stringContaining("migrations/0002_inquiry.sql"),
    });
  });

  it("migrations only ever target the mapped database id", async () => {
    const fake = fakeRunner();
    await run({ runner: fake.runner });
    const targeted = fake.calls.flatMap((call) =>
      "target" in call ? [call.target.databaseId] : [],
    );
    expect(targeted.length).toBeGreaterThan(0);
    expect(new Set(targeted)).toEqual(new Set([DB_ID]));
  });

  it("refuses a D1 binding with migrations and no mapped database, before any runner", async () => {
    let created = false;
    const outcome = await run({
      resolveBindings: async () => [],
      createRunner: async () => {
        created = true;
        return fakeRunner().runner;
      },
    });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_BINDING_UNMAPPED", bindingName: "AUTH_DB" });
    expect(created).toBe(false);
  });

  it("refuses when no runner can be created (no container or credentials)", async () => {
    const outcome = await run({ runner: null });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_UNAVAILABLE" });
  });

  it("refuses two D1 bindings when either leaves migrations_dir implicit", async () => {
    const outcome = await run({
      declaration: d1Declaration([
        { name: "AUTH_DB", type: "d1", migrationsDir: null },
        { name: "DATA_DB", type: "d1", migrationsDir: "data-migrations" },
      ]),
    });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_DIR_AMBIGUOUS" });
  });

  it("refuses a migrations_dir that leaves the site", async () => {
    const outcome = await run({
      declaration: d1Declaration([{ name: "AUTH_DB", type: "d1", migrationsDir: "../core" }]),
    });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_DECLARATION_INVALID" });
  });

  it("refuses when the applied list cannot be read, writing nothing", async () => {
    const fake = fakeRunner({ readAppliedFails: true });
    const outcome = await run({ runner: fake.runner });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_APPLIED_UNREADABLE" });
    expect(fake.calls.map((call) => call.kind)).toEqual(["readApplied", "close"]);
  });

  it("refuses when no bookmark can be taken, before applying or recording", async () => {
    const fake = fakeRunner({ bookmarkFails: true });
    const { ledger, runs } = memoryLedger();
    const outcome = await run({ runner: fake.runner, ledger });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_BOOKMARK_FAILED" });
    expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
    expect(runs).toHaveLength(0);
  });

  it("refuses when the record cannot be written, before applying", async () => {
    const fake = fakeRunner();
    const { ledger } = memoryLedger();
    const outcome = await run({
      runner: fake.runner,
      ledger: {
        ...ledger,
        begin: async () => {
          throw new Error("D1 down");
        },
      },
    });
    expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_RECORD_FAILED" });
    expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
  });

  describe("destructive statements", () => {
    const destructiveFiles = files({
      "migrations/0001_auth.sql": AUTH_SQL,
      "migrations/0002_drop.sql": "DROP TABLE legacy;\nALTER TABLE inquiry RENAME TO request;",
    });

    it("are refused without the owner's confirmation, applying nothing", async () => {
      const fake = fakeRunner();
      const { ledger, runs } = memoryLedger();
      const outcome = await run({
        runner: fake.runner,
        ledger,
        readSourceFiles: async () => destructiveFiles,
      });
      expect(outcome).toMatchObject({
        ok: false,
        code: "SITE_MIGRATION_CONFIRM_REQUIRED",
        confirmToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        destructive: [
          {
            bindingName: "AUTH_DB",
            file: "migrations/0002_drop.sql",
            statements: [
              { keyword: "DROP", statement: "DROP TABLE legacy" },
              { keyword: "RENAME", statement: "ALTER TABLE inquiry RENAME TO request" },
            ],
          },
        ],
      });
      expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
      expect(fake.calls.map((call) => call.kind)).not.toContain("bookmark");
      expect(runs).toHaveLength(0);
    });

    it("are applied with the matching confirmation, recording who confirmed", async () => {
      const first = await run({ readSourceFiles: async () => destructiveFiles });
      const token = (first as { confirmToken: string }).confirmToken;
      const fake = fakeRunner();
      const { ledger, runs } = memoryLedger();
      const outcome = await run({
        runner: fake.runner,
        ledger,
        readSourceFiles: async () => destructiveFiles,
        confirmation: { token, confirmedBy: "user-owner" },
      });
      expect(outcome).toMatchObject({ ok: true });
      expect(runs[0]).toMatchObject({ destructiveConfirmedBy: "user-owner", status: "applied" });
    });

    it("a confirmation for other statements does not approve these", async () => {
      const otherToken = await siteMigrationConfirmToken(STOREFRONT, [
        { databaseId: DB_ID, file: "migrations/0002_drop.sql", sha256: await sha256Hex("DROP TABLE other;") },
      ]);
      const fake = fakeRunner();
      const outcome = await run({
        runner: fake.runner,
        readSourceFiles: async () => destructiveFiles,
        confirmation: { token: otherToken, confirmedBy: "user-owner" },
      });
      expect(outcome).toMatchObject({ ok: false, code: "SITE_MIGRATION_CONFIRM_REQUIRED" });
      expect(fake.calls.map((call) => call.kind)).not.toContain("applyRemote");
    });

    it("an additive migration needs no confirmation", async () => {
      const outcome = await run({});
      expect(outcome).toMatchObject({ ok: true });
    });
  });
});

describe("readSiteBindingDeclaration", () => {
  it("is null without siteBindings", () => {
    expect(readSiteBindingDeclaration({ version: 1 })).toEqual({ ok: true, declaration: null });
  });

  it("reads a D1 binding's migrations dir", () => {
    const read = readSiteBindingDeclaration({
      siteBindings: {
        bindings: [{ name: "AUTH_DB", type: "d1", migrationsDir: null }],
        secrets: [],
        ignoredRoutingKeys: ["domains"],
      },
    });
    expect(read).toEqual({
      ok: true,
      declaration: {
        bindings: [{ name: "AUTH_DB", type: "d1", migrationsDir: null }],
        secrets: [],
        ignoredRoutingKeys: ["domains"],
      },
    });
  });

  it("refuses a malformed declaration rather than guessing", () => {
    expect(readSiteBindingDeclaration({ siteBindings: { bindings: "AUTH_DB" } })).toMatchObject({ ok: false });
    expect(
      readSiteBindingDeclaration({ siteBindings: { bindings: [{ name: "AUTH_DB", type: "d1", migrationsDir: 3 }] } }),
    ).toMatchObject({ ok: false });
  });
});
