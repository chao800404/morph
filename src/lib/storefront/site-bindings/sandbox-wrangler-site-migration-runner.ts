import {
  CLOUDFLARE_API_BASE_URL,
  NO_LOCAL_WORKERS_RUNTIME,
  scrubDeploymentSecrets,
} from "../service/sandbox-wrangler-theme-worker-deployer";
import { SANDBOX_PLATFORM_WRANGLER_BIN } from "../theme-framework/theme-toolchains";
import type { SiteMigrationFile } from "./site-d1-migration-files";
import type {
  SiteD1Target,
  SiteMigrationCommandFailure,
  SiteMigrationRunner,
} from "./site-d1-migrations";

/**
 * What the runner needs from the container it runs in. A Cloudflare Sandbox
 * session is one; the test that runs the real Wrangler uses a local shell.
 */
export interface SiteMigrationShell {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  writeFile(path: string, content: string): Promise<unknown>;
  exec(
    command: string,
    options: {
      cwd: string;
      env: Record<string, string>;
      timeout?: number;
      timeoutMs?: number;
    },
  ): Promise<{
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    success?: boolean;
  }>;
}

export type SandboxWranglerSiteMigrationRunnerOptions = Readonly<{
  shell: SiteMigrationShell;
  credentials: Readonly<{ apiToken: string; accountId: string }>;
  /** Where the runner writes; created by it. Default `/workspace/site-migrations`. */
  rootDir?: string;
  wranglerBin?: string;
  maxDurationMs?: number;
  /** Ends the container, when the runner owns one. */
  close?: () => Promise<void>;
  /**
   * Names this runner's own directory under `rootDir`; random by default.
   * Every database the runner creates (the dry run's above all) starts in a
   * directory no earlier run used, so "empty" is never an assumption.
   */
  runId?: string;
}>;

/** The one binding name the runner's own Wrangler configs use. */
const RUNNER_BINDING = "SITE_D1";
/** A well-formed id for the local dry-run database; never sent anywhere. */
const DRY_RUN_DATABASE_ID = "00000000-0000-4000-8000-000000000000";
const DEFAULT_ROOT = "/workspace/site-migrations";
const DEFAULT_MAX_DURATION_MS = 180_000;
const COMPATIBILITY_DATE = "2025-01-01";

export const APPLIED_QUERY = "SELECT name FROM d1_migrations ORDER BY id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATABASE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Why a mapped target names no D1 database, or null when it names one. */
export function siteD1TargetProblem(target: SiteD1Target): string | null {
  if (!UUID.test(target.databaseId)) return "The mapped database id is not a D1 id.";
  if (!DATABASE_NAME.test(target.databaseName)) {
    return "The mapped database name is not a D1 name.";
  }
  return null;
}

/**
 * The Wrangler config the runner writes for one database: a single D1
 * binding with the mapped id and name, and the migrations directory beside
 * it. Nothing from the Theme's own config is copied, so the only database a
 * command can reach is the one Morph mapped.
 */
export function siteMigrationWranglerConfig(target: {
  databaseId: string;
  databaseName: string;
}): Record<string, unknown> {
  return {
    name: "morph-site-migrations",
    compatibility_date: COMPATIBILITY_DATE,
    d1_databases: [
      {
        binding: RUNNER_BINDING,
        database_id: target.databaseId,
        database_name: target.databaseName,
        migrations_dir: "migrations",
      },
    ],
  };
}

/** Reads `wrangler d1 execute --json` output of the applied-names query. */
export function parseAppliedMigrationNames(
  stdout: string,
): { ok: true; names: string[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { ok: false, error: "Wrangler did not print JSON." };
  }
  const error = (parsed as {
    error?: { text?: unknown; code?: unknown; notes?: unknown };
  } | null)?.error;
  if (typeof error?.text === "string") {
    const errorText = error.text;
    // Remote Wrangler puts the SQLite diagnostic in a note on a generic
    // API failure. Only an absent ledger on a fresh database means no rows.
    const missingLedger =
      /^no such table: d1_migrations: SQLITE_ERROR(?: \[code: 7500\])?$/;
    const notes = error.notes;
    const direct =
      (error.code === undefined || error.code === 7500) &&
      missingLedger.test(errorText) &&
      (notes === undefined || (Array.isArray(notes) && notes.length === 0));
    const remote =
      error.code === 7500 &&
      Array.isArray(notes) &&
      notes.length === 1 &&
      typeof notes[0]?.text === "string" &&
      missingLedger.test(notes[0].text);
    if (direct || remote) {
      return { ok: true, names: [] };
    }
    return { ok: false, error: errorText.slice(0, 500) };
  }
  const first = Array.isArray(parsed) ? (parsed[0] as unknown) : null;
  const results = (first as { success?: unknown; results?: unknown } | null)
    ?.results;
  if (
    !first ||
    (first as { success?: unknown }).success !== true ||
    !Array.isArray(results)
  ) {
    return { ok: false, error: "Unexpected Wrangler output." };
  }
  const names = results.map((row) => (row as { name?: unknown } | null)?.name);
  if (names.some((name) => typeof name !== "string")) {
    return { ok: false, error: "A d1_migrations row has no name." };
  }
  return { ok: true, names: names as string[] };
}

/** Reads `wrangler d1 time-travel info --json`. */
export function parseBookmark(
  stdout: string,
): { ok: true; bookmark: string } | { ok: false; error: string } {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end < start) {
    return { ok: false, error: "Wrangler printed no bookmark." };
  }
  try {
    const bookmark = (JSON.parse(stdout.slice(start, end + 1)) as {
      bookmark?: unknown;
    }).bookmark;
    if (typeof bookmark === "string" && /^[A-Za-z0-9-]{1,200}$/.test(bookmark)) {
      return { ok: true, bookmark };
    }
  } catch {}
  return { ok: false, error: "Wrangler printed no bookmark." };
}

/**
 * The failing file and error a failed `d1 migrations apply` printed, as far
 * as the output says. Remote failures log `Migration <name> failed with the
 * following errors:`; local ones print only `✘ [ERROR] <D1 error>`. Which
 * file failed is settled by reading `d1_migrations` afterwards
 * (`appliedAfter`), never by this text alone.
 */
export function parseMigrationFailure(
  output: string,
  fileNames: readonly string[],
): Omit<SiteMigrationCommandFailure, "ok"> {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const named = plain.match(/Migration (\S+) failed with the following errors:/);
  const file =
    named && fileNames.includes(named[1]!) ? (named[1] as string) : null;
  const errorLines = plain
    .split("\n")
    .map((line) => line.match(/\[ERROR\]\s*(.*)$/)?.[1]?.trim() ?? "")
    .filter(
      (line) => line !== "" && !/failed with the following errors:/.test(line),
    );
  const error = (errorLines.at(-1) ?? "")
    .replace(/[╭╮╰╯│─┌┐└┘├┤┬┴┼]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { file, error: (error || "wrangler exited non-zero").slice(0, 500) };
}

/**
 * Settles an apply by what the database recorded, not by Wrangler's exit
 * code: every given file must be in `d1_migrations` afterwards. The first
 * file missing is the one that failed.
 */
function settleApply(
  files: readonly SiteMigrationFile[],
  commandOk: boolean,
  output: string,
  applied: { ok: true; names: readonly string[] } | { ok: false; error: string },
): { ok: true } | SiteMigrationCommandFailure {
  const parsed = parseMigrationFailure(
    output,
    files.map((file) => file.name),
  );
  if (!applied.ok) {
    return {
      ok: false,
      file: parsed.file,
      error: `${commandOk ? "" : `${parsed.error}; `}could not read d1_migrations afterwards: ${applied.error}`.slice(0, 500),
    };
  }
  const recorded = new Set(applied.names);
  const missing = files.find((file) => !recorded.has(file.name));
  if (!missing && commandOk) return { ok: true };
  return {
    ok: false,
    file: missing?.name ?? parsed.file,
    error: missing && commandOk
      ? `Wrangler reported success but ${missing.name} is not recorded as applied.`
      : parsed.error,
  };
}

/**
 * Runs a publish's D1 commands with the platform's pinned Wrangler in a
 * deploy container (never a build container: the API token is in these
 * commands' environment).
 *
 * - The dry run applies the chain to an empty local D1 (Miniflare) with no
 *   credential in its environment.
 * - Remote commands get the credential only in their own exec environment,
 *   with the same pinned destination settings the Theme Worker deployment
 *   uses (`wranglerDeployInvocation`), `--env-file /dev/null`, and no local
 *   Workers runtime.
 * - Commands are built only from fixed paths and the fixed binding name; a
 *   Theme's file names are validated (`site-d1-migration-files.ts`) and only
 *   ever become paths of files written, never shell words.
 */
export class SandboxWranglerSiteMigrationRunner implements SiteMigrationRunner {
  private sequence = 0;
  private readonly runId: string;

  constructor(private readonly options: SandboxWranglerSiteMigrationRunnerOptions) {
    this.runId = options.runId ?? crypto.randomUUID();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(this.runId)) {
      throw new Error("A site migration run id must be letters, digits and dashes.");
    }
  }

  private get root() {
    return this.options.rootDir ?? DEFAULT_ROOT;
  }

  private get wrangler() {
    return this.options.wranglerBin ?? SANDBOX_PLATFORM_WRANGLER_BIN;
  }

  private scrub(text: string): string {
    return scrubDeploymentSecrets(text, [
      this.options.credentials.apiToken,
      this.options.credentials.accountId,
    ]);
  }

  /** A fresh directory with a config and the given files as its migrations. */
  private async workspace(
    kind: "dry" | "remote" | "read",
    target: { databaseId: string; databaseName: string },
    files: readonly SiteMigrationFile[],
  ): Promise<string> {
    this.sequence += 1;
    const dir = `${this.root}/${this.runId}/${kind}-${this.sequence}`;
    await this.options.shell.mkdir(`${dir}/migrations`, { recursive: true });
    await this.options.shell.writeFile(
      `${dir}/wrangler.json`,
      JSON.stringify(siteMigrationWranglerConfig(target), null, 2),
    );
    for (const file of files) {
      await this.options.shell.writeFile(`${dir}/migrations/${file.name}`, file.sql);
    }
    return dir;
  }

  private remoteEnv(): Record<string, string> {
    return {
      CLOUDFLARE_API_TOKEN: this.options.credentials.apiToken,
      CLOUDFLARE_ACCOUNT_ID: this.options.credentials.accountId,
      CLOUDFLARE_API_BASE_URL: CLOUDFLARE_API_BASE_URL,
      WRANGLER_API_ENVIRONMENT: "production",
      CLOUDFLARE_COMPLIANCE_REGION: "public",
      WRANGLER_SEND_METRICS: "false",
      CI: "true",
      MINIFLARE_WORKERD_PATH: NO_LOCAL_WORKERS_RUNTIME,
    };
  }

  private localEnv(): Record<string, string> {
    // No credential: the dry run never talks to Cloudflare.
    return {
      CLOUDFLARE_API_TOKEN: "",
      CLOUDFLARE_ACCOUNT_ID: "",
      WRANGLER_SEND_METRICS: "false",
      CI: "true",
    };
  }

  private async run(
    dir: string,
    args: string,
    env: Record<string, string>,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const timeout = this.options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    const command = `${this.wrangler} ${args} --config ${dir}/wrangler.json --env-file /dev/null`;
    try {
      const result = await this.options.shell.exec(command, {
        cwd: dir,
        env,
        timeout,
        timeoutMs: timeout,
      });
      return {
        ok: result.success ?? result.exitCode === 0,
        stdout: this.scrub(result.stdout ?? ""),
        stderr: this.scrub(result.stderr ?? ""),
      };
    } catch (error) {
      return {
        ok: false,
        stdout: "",
        stderr: this.scrub(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async dryRun(input: {
    files: readonly SiteMigrationFile[];
  }): Promise<{ ok: true } | SiteMigrationCommandFailure> {
    const dir = await this.workspace(
      "dry",
      { databaseId: DRY_RUN_DATABASE_ID, databaseName: "morph-site-dry-run" },
      input.files,
    );
    const local = `--local --persist-to ${dir}/state`;
    const result = await this.run(
      dir,
      `d1 migrations apply ${RUNNER_BINDING} ${local} --force`,
      this.localEnv(),
    );
    return settleApply(
      input.files,
      result.ok,
      `${result.stdout}\n${result.stderr}`,
      await this.queryApplied(dir, local, this.localEnv()),
    );
  }

  /** `d1_migrations` of the database `dir`'s config names, local or remote. */
  private async queryApplied(
    dir: string,
    where: string,
    env: Record<string, string>,
  ): Promise<{ ok: true; names: readonly string[] } | { ok: false; error: string }> {
    const result = await this.run(
      dir,
      `d1 execute ${RUNNER_BINDING} ${where} --json --command "${APPLIED_QUERY}"`,
      env,
    );
    // Wrangler prints its JSON on stdout even when the query fails.
    const parsed = parseAppliedMigrationNames(result.stdout);
    if (parsed.ok || result.stdout.trim().startsWith("{")) return parsed;
    return {
      ok: false,
      error: (result.stderr || parsed.error).replace(/\s+/g, " ").slice(0, 500),
    };
  }

  async readApplied(
    target: SiteD1Target,
  ): Promise<{ ok: true; names: readonly string[] } | { ok: false; error: string }> {
    const invalid = siteD1TargetProblem(target);
    if (invalid) return { ok: false, error: invalid };
    const dir = await this.workspace("read", target, []);
    return this.queryApplied(dir, "--remote", this.remoteEnv());
  }

  async bookmark(
    target: SiteD1Target,
  ): Promise<{ ok: true; bookmark: string } | { ok: false; error: string }> {
    const invalid = siteD1TargetProblem(target);
    if (invalid) return { ok: false, error: invalid };
    const dir = await this.workspace("read", target, []);
    const result = await this.run(
      dir,
      `d1 time-travel info ${RUNNER_BINDING} --json`,
      this.remoteEnv(),
    );
    if (!result.ok) {
      return {
        ok: false,
        error: (result.stderr || result.stdout || "wrangler exited non-zero")
          .replace(/\s+/g, " ")
          .slice(0, 500),
      };
    }
    return parseBookmark(result.stdout);
  }

  async applyRemote(
    target: SiteD1Target,
    files: readonly SiteMigrationFile[],
  ): Promise<{ ok: true } | SiteMigrationCommandFailure> {
    const invalid = siteD1TargetProblem(target);
    if (invalid) return { ok: false, file: null, error: invalid };
    // Only the pending files: Wrangler can apply nothing it was not given.
    const dir = await this.workspace("remote", target, files);
    const result = await this.run(
      dir,
      `d1 migrations apply ${RUNNER_BINDING} --remote --force`,
      this.remoteEnv(),
    );
    // Settled by what the database recorded: an apply Wrangler reports as
    // successful is still a failure if a file is not in d1_migrations.
    return settleApply(
      files,
      result.ok,
      `${result.stdout}\n${result.stderr}`,
      await this.queryApplied(dir, "--remote", this.remoteEnv()),
    );
  }

  async close(): Promise<void> {
    await this.options.close?.();
  }
}
