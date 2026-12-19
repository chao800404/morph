// @vitest-environment node
import { exec as execCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseAppliedMigrationNames,
  parseBookmark,
  parseMigrationFailure,
  SandboxWranglerSiteMigrationRunner,
  siteMigrationWranglerConfig,
  type SiteMigrationShell,
} from "./sandbox-wrangler-site-migration-runner";
import { sha256Hex, type SiteMigrationFile } from "./site-d1-migration-files";

const TOKEN = "test-token-value-0123456789";
const ACCOUNT = "account-id-abcdef0123456789";
const TARGET = {
  bindingName: "AUTH_DB",
  databaseId: "11111111-2222-4333-8444-555555555555",
  databaseName: "morph-site-storefront-a-publish-auth-db",
};

async function file(name: string, sql: string): Promise<SiteMigrationFile> {
  return { name, sql, sha256: await sha256Hex(sql) };
}

function recordingShell(
  answer: (command: string) => { stdout?: string; stderr?: string; exitCode: number },
) {
  const writes = new Map<string, string>();
  const execs: { command: string; cwd: string; env: Record<string, string> }[] = [];
  const shell: SiteMigrationShell = {
    async mkdir() {},
    async writeFile(path, content) {
      writes.set(path, content);
    },
    async exec(command, options) {
      execs.push({ command, cwd: options.cwd, env: options.env });
      return answer(command);
    },
  };
  return { shell, writes, execs };
}

/** Answers `d1 execute ... d1_migrations` with these names, anything else with `apply`. */
function appliedJson(names: string[]) {
  return JSON.stringify([{ success: true, results: names.map((name) => ({ name })) }]);
}
function databaseShell(
  apply: { stdout?: string; stderr?: string; exitCode: number },
  recordedAfter: string[],
) {
  return recordingShell((command) =>
    command.includes(" d1 execute ")
      ? { stdout: appliedJson(recordedAfter), exitCode: 0 }
      : apply,
  );
}

describe("SandboxWranglerSiteMigrationRunner (commands)", () => {
  it("applies only the pending files to the mapped database, with the credential only in its execs", async () => {
    const recorded = databaseShell({ stdout: "ok", exitCode: 0 }, ["0001_auth.sql", "0002_inquiry.sql"]);
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
      rootDir: "/w",
      runId: "r",
      wranglerBin: "/platform/wrangler",
    });
    const result = await runner.applyRemote(TARGET, [await file("0002_inquiry.sql", "CREATE TABLE b (id);")]);
    expect(result).toEqual({ ok: true });
    expect(recorded.execs.map((call) => call.command)).toEqual([
      "/platform/wrangler d1 migrations apply SITE_D1 --remote --force --config /w/r/remote-1/wrangler.json --env-file /dev/null",
      '/platform/wrangler d1 execute SITE_D1 --remote --json --command "SELECT name FROM d1_migrations ORDER BY id" --config /w/r/remote-1/wrangler.json --env-file /dev/null',
    ]);
    const [call] = recorded.execs;
    expect(call!.env.CLOUDFLARE_API_TOKEN).toBe(TOKEN);
    expect(call!.env.CLOUDFLARE_API_BASE_URL).toBe("https://api.cloudflare.com/client/v4");
    expect(call!.env.MINIFLARE_WORKERD_PATH).toBe("/usr/bin/false");
    expect([...recorded.writes.keys()].sort()).toEqual([
      "/w/r/remote-1/migrations/0002_inquiry.sql",
      "/w/r/remote-1/wrangler.json",
    ]);
    const config = JSON.parse(recorded.writes.get("/w/r/remote-1/wrangler.json")!);
    expect(config).toEqual(siteMigrationWranglerConfig(TARGET));
    expect(config.d1_databases).toHaveLength(1);
    expect(config.d1_databases[0].database_id).toBe(TARGET.databaseId);
    // The credential never lands in a file.
    for (const content of recorded.writes.values()) {
      expect(content).not.toContain(TOKEN);
    }
  });

  it("runs the dry run locally with no credential", async () => {
    const recorded = databaseShell({ exitCode: 0 }, ["0001_a.sql"]);
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
      rootDir: "/w",
      runId: "r",
      wranglerBin: "wrangler",
    });
    const result = await runner.dryRun({ files: [await file("0001_a.sql", "CREATE TABLE a (id);")] });
    expect(result).toEqual({ ok: true });
    expect(recorded.execs).toHaveLength(2);
    for (const call of recorded.execs) {
      expect(call.command).toContain("--local --persist-to /w/r/dry-1/state");
      expect(call.command).not.toContain("--remote");
      expect(Object.values(call.env)).not.toContain(TOKEN);
      expect(Object.values(call.env)).not.toContain(ACCOUNT);
    }
    const config = JSON.parse(recorded.writes.get("/w/r/dry-1/wrangler.json")!);
    expect(config.d1_databases[0].database_id).not.toBe(TARGET.databaseId);
  });

  it("names the failing file and scrubs the credential from the error", async () => {
    const recorded = databaseShell(
      {
        stdout: "Migrations to be applied:\n│ 0002_inquiry.sql │",
        stderr: `✘ [ERROR] Migration 0002_inquiry.sql failed with the following errors:\n\n✘ [ERROR] table inquiry already exists: SQLITE_ERROR token=${TOKEN}`,
        exitCode: 1,
      },
      ["0001_auth.sql"],
    );
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
    });
    const result = await runner.applyRemote(TARGET, [await file("0002_inquiry.sql", "CREATE TABLE inquiry (id);")]);
    expect(result).toMatchObject({ ok: false, file: "0002_inquiry.sql" });
    const error = (result as { error: string }).error;
    expect(error).toContain("table inquiry already exists");
    expect(error).not.toContain(TOKEN);
  });

  it("is a failure when Wrangler exits 0 but a file is not recorded as applied", async () => {
    const recorded = databaseShell({ stdout: "✅", exitCode: 0 }, ["0001_auth.sql"]);
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
    });
    const result = await runner.applyRemote(TARGET, [
      await file("0001_auth.sql", "CREATE TABLE a (id);"),
      await file("0002_inquiry.sql", "CREATE TABLE b (id);"),
    ]);
    expect(result).toMatchObject({ ok: false, file: "0002_inquiry.sql" });
  });

  it("is a failure when d1_migrations cannot be read after the apply", async () => {
    const recorded = recordingShell((command) =>
      command.includes(" d1 execute ")
        ? { stderr: "Authentication error", exitCode: 1 }
        : { exitCode: 0 },
    );
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
    });
    const result = await runner.applyRemote(TARGET, [await file("0001_auth.sql", "SELECT 1;")]);
    expect(result).toMatchObject({ ok: false });
  });

  it("refuses a target that is not a D1 id before running anything", async () => {
    const recorded = recordingShell(() => ({ exitCode: 0 }));
    const runner = new SandboxWranglerSiteMigrationRunner({
      shell: recorded.shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
    });
    const result = await runner.applyRemote(
      { ...TARGET, databaseId: "x; rm -rf /" },
      [await file("0001.sql", "SELECT 1;")],
    );
    expect(result).toMatchObject({ ok: false });
    expect(recorded.execs).toHaveLength(0);
  });
});

describe("output parsers", () => {
  it("reads applied names, and no table as none", () => {
    expect(
      parseAppliedMigrationNames(
        JSON.stringify([{ success: true, results: [{ name: "0001_auth.sql" }] }]),
      ),
    ).toEqual({ ok: true, names: ["0001_auth.sql"] });
    expect(
      parseAppliedMigrationNames(
        JSON.stringify({ error: { text: "no such table: d1_migrations: SQLITE_ERROR" } }),
      ),
    ).toEqual({ ok: true, names: [] });
    expect(parseAppliedMigrationNames("Authentication error")).toMatchObject({ ok: false });
    expect(
      parseAppliedMigrationNames(JSON.stringify({ error: { text: "Authentication error [code: 10000]" } })),
    ).toMatchObject({ ok: false });
  });

  it("recognizes Wrangler remote D1 missing-table notes only for the migration ledger", () => {
    const note = "no such table: d1_migrations: SQLITE_ERROR [code: 7500]";
    const parse = (code: number, text: string, notes: string[]) =>
      parseAppliedMigrationNames(JSON.stringify({
        error: { code, text, notes: notes.map((text) => ({ text })) },
      }));
    const failure = "A request to the Cloudflare API failed.";
    expect(parse(7500, failure, [note])).toEqual({ ok: true, names: [] });
    expect(parse(10000, "Authentication error", [note]).ok).toBe(false);
    expect(parse(7500, failure, [note.replace("d1_migrations", "d1_migrations_backup")]).ok).toBe(false);
    expect(parse(7500, failure, [note, "another failure"]).ok).toBe(false);
    expect(parse(7500, failure, ["permission denied"]).ok).toBe(false);
    expect(parse(7500, "no such table: d1_migrations_backup", []).ok).toBe(false);
  });

  it("reads a bookmark and refuses output without one", () => {
    expect(
      parseBookmark('{\n  "bookmark": "00000085-0000024c-00004c6d-8e61117b",\n  "timestamp": "2026-12-17T00:00:00Z"\n}'),
    ).toEqual({ ok: true, bookmark: "00000085-0000024c-00004c6d-8e61117b" });
    expect(parseBookmark("✘ [ERROR] no")).toMatchObject({ ok: false });
  });

  it("reads the D1 error of a local failure, which names no file", () => {
    expect(
      parseMigrationFailure(
        "\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mtable inquiry already exists at offset 13: SQLITE_ERROR\u001b[0m\n\n🪵  Logs were written to x",
        ["0002_inquiry.sql"],
      ),
    ).toEqual({ file: null, error: "table inquiry already exists at offset 13: SQLITE_ERROR" });
  });

  it("does not take a file name the run was not given", () => {
    expect(
      parseMigrationFailure("Migration ../etc.sql failed with the following errors:\nboom", ["0001.sql"]).file,
    ).toBeNull();
  });
});

/**
 * The dry run against a real local D1 (Miniflare), through the repository's
 * pinned Wrangler — the same command the deploy container runs. No network,
 * no credential.
 */
describe("dry run on a local Miniflare D1", () => {
  const exec = promisify(execCallback);
  let root: string;
  const shell: SiteMigrationShell = {
    mkdir: (path, options) => mkdir(path, options),
    writeFile: (path, content) => writeFile(path, content),
    async exec(command, options) {
      try {
        const { stdout, stderr } = await exec(command, {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          timeout: 120_000,
        });
        return { stdout, stderr, exitCode: 0 };
      } catch (error) {
        const failed = error as { stdout?: string; stderr?: string; code?: number };
        return {
          stdout: failed.stdout ?? "",
          stderr: failed.stderr ?? "",
          exitCode: typeof failed.code === "number" ? failed.code : 1,
        };
      }
    },
  };
  const runner = () =>
    new SandboxWranglerSiteMigrationRunner({
      shell,
      credentials: { apiToken: TOKEN, accountId: ACCOUNT },
      rootDir: root,
      wranglerBin: resolve("node_modules/.bin/wrangler"),
    });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "morph-site-migrations-"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("applies 守拙's migrations to an empty database", { timeout: 180_000 }, async () => {
    const result = await runner().dryRun({
      files: [
        await file(
          "0001_auth.sql",
          `create table "user" ("id" text not null primary key, "email" text not null unique);\ncreate table "session" ("id" text not null primary key, "userId" text not null references "user" ("id") on delete cascade);\ncreate index "session_userId_idx" on "session" ("userId");`,
        ),
        await file(
          "0002_inquiry.sql",
          "CREATE TABLE inquiry (\n  id TEXT PRIMARY KEY,\n  createdAt INTEGER NOT NULL\n);\nCREATE INDEX inquiry_created ON inquiry (createdAt);",
        ),
      ],
    });
    expect(result).toEqual({ ok: true });
  });

  it("names the file that fails and the D1 error", { timeout: 180_000 }, async () => {
    const result = await runner().dryRun({
      files: [
        await file("0001_auth.sql", "CREATE TABLE inquiry (id TEXT PRIMARY KEY);"),
        await file("0002_inquiry.sql", "CREATE TABLE inquiry (id TEXT PRIMARY KEY);"),
      ],
    });
    expect(result).toMatchObject({ ok: false, file: "0002_inquiry.sql" });
    expect((result as { error: string }).error).toMatch(/already exists/);
  });
});
