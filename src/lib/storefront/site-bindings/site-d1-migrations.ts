import {
  collectSiteMigrationFiles,
  compareMigrationNames,
  destructiveStatements,
  normalizeSiteMigrationsDir,
  sha256Hex,
  type DestructiveStatement,
  type SiteMigrationFile,
  type SourceFileForMigrations,
} from "./site-d1-migration-files";
import type {
  DeclaredSiteBinding,
  ResolvedSiteBinding,
  SiteBindingDeclaration,
  SiteEnvironment,
} from "./site-binding-types";

/**
 * The site's own D1 migrations, applied at publish before the Theme Worker is
 * uploaded (plan §3e, Webflow Cloud's model):
 *
 *  1. every check first, for every D1 binding, before anything is written:
 *     the files, the database the binding is mapped to, what that database
 *     has already applied (an applied file that was edited, deleted or
 *     overtaken refuses), a dry run of the whole chain on an empty local D1,
 *     and the owner's confirmation for destructive statements;
 *  2. then, per database: a Time Travel bookmark, a Morph-side record of
 *     what is about to be applied, `d1 migrations apply --remote`, and the
 *     record's outcome.
 *
 * Only if all of it succeeds does publish go on to upload the Worker. A
 * failure returns a refusal naming the file and the D1 error; the caller
 * restores the previous activation, so `active_release_id` and the live
 * Worker are unchanged. Migrations are forward-only: what already applied
 * stays applied, and a rollback never runs this.
 */

export const SITE_MIGRATION_FAILURE_CODES = [
  "SITE_MIGRATION_DECLARATION_INVALID",
  "SITE_MIGRATION_DIR_AMBIGUOUS",
  "SITE_MIGRATION_FILE_INVALID",
  "SITE_MIGRATION_BINDING_UNMAPPED",
  "SITE_MIGRATION_UNAVAILABLE",
  "SITE_MIGRATION_APPLIED_UNREADABLE",
  "SITE_MIGRATION_APPLIED_MISSING",
  "SITE_MIGRATION_APPLIED_EDITED",
  "SITE_MIGRATION_APPLIED_UNRECORDED",
  "SITE_MIGRATION_OUT_OF_ORDER",
  "SITE_MIGRATION_DRY_RUN_FAILED",
  "SITE_MIGRATION_CONFIRM_REQUIRED",
  "SITE_MIGRATION_BOOKMARK_FAILED",
  "SITE_MIGRATION_RECORD_FAILED",
  "SITE_MIGRATION_APPLY_FAILED",
] as const;
export type SiteMigrationFailureCode =
  (typeof SITE_MIGRATION_FAILURE_CODES)[number];

/** A mapped D1 database the migrations are applied to. */
export type SiteD1Target = Readonly<{
  bindingName: string;
  databaseId: string;
  databaseName: string;
}>;

export type SiteMigrationCommandFailure = Readonly<{
  ok: false;
  /** The migration file the error came from, when the output named it. */
  file: string | null;
  /** Scrubbed of credentials; never a raw provider response body. */
  error: string;
}>;

/**
 * Runs the D1 commands of one publish. The production runner
 * (`sandbox-wrangler-site-migration-runner.ts`) runs the pinned Wrangler in a
 * deploy container; tests use fakes. Every remote call names the target it
 * was given, never another database.
 */
export interface SiteMigrationRunner {
  /** Applies `files`, in order, to an empty local D1. Never remote. */
  dryRun(input: {
    files: readonly SiteMigrationFile[];
  }): Promise<{ ok: true } | SiteMigrationCommandFailure>;
  /** Names in the target's `d1_migrations`, in applied order; [] without the table. */
  readApplied(
    target: SiteD1Target,
  ): Promise<{ ok: true; names: readonly string[] } | { ok: false; error: string }>;
  /** The target's current Time Travel bookmark. */
  bookmark(
    target: SiteD1Target,
  ): Promise<{ ok: true; bookmark: string } | { ok: false; error: string }>;
  /** Applies exactly `files` (already known to be pending) to the target. */
  applyRemote(
    target: SiteD1Target,
    files: readonly SiteMigrationFile[],
  ): Promise<{ ok: true } | SiteMigrationCommandFailure>;
  /** Ends the runner's container; called once, whatever happened. */
  close?(): Promise<void>;
}

export type SiteMigrationRunRecord = Readonly<{
  id: string;
  storefrontId: string;
  environment: SiteEnvironment;
  releaseId: string;
  themeBuildId: string;
  bindingName: string;
  databaseId: string;
  /** The files this run applies, with the digests they had. */
  pending: readonly { name: string; sha256: string }[];
  bookmark: string;
  /** Who confirmed destructive statements, or null when there were none. */
  destructiveConfirmedBy: string | null;
}>;

/**
 * Morph's own record of what each publish applied (`storefront_site_migration_runs`).
 * Wrangler's `d1_migrations` holds names only, so the digests that prove an
 * applied file was not edited since live here.
 */
export interface SiteMigrationLedger {
  /**
   * Name → SHA-256 of every file a run for this database recorded, applied
   * or attempted. Throws when one name was recorded with two digests.
   */
  recordedDigests(args: {
    storefrontId: string;
    environment: SiteEnvironment;
    databaseId: string;
  }): Promise<ReadonlyMap<string, string>>;
  /** Written before the remote apply, with status `applying`. */
  begin(run: SiteMigrationRunRecord): Promise<void>;
  finish(args: {
    id: string;
    status: "applied" | "failed";
    error: string | null;
  }): Promise<void>;
}

export type SiteMigrationDestructiveFile = Readonly<{
  bindingName: string;
  file: string;
  statements: readonly DestructiveStatement[];
}>;

export type SiteMigrationRefusal = Readonly<{
  ok: false;
  code: SiteMigrationFailureCode;
  message: string;
  bindingName?: string;
  /** Path of the file, as the Theme holds it (`migrations/0002_x.sql`). */
  file?: string;
  /** The D1 or Wrangler error, scrubbed. */
  error?: string;
  /** Taken before a remote apply that then failed: where to restore to. */
  bookmark?: string;
  /** With SITE_MIGRATION_CONFIRM_REQUIRED: what needs the confirmation. */
  destructive?: readonly SiteMigrationDestructiveFile[];
  /** With SITE_MIGRATION_CONFIRM_REQUIRED: send back to confirm exactly these. */
  confirmToken?: string;
}>;

/** A refusal as a failed publish carries it to the editor (`ServerFailure.details`). */
export type SiteMigrationFailureDetails = Readonly<{
  kind: "site-migration";
  code: SiteMigrationFailureCode;
  bindingName?: string;
  file?: string;
  d1Error?: string;
  bookmark?: string;
  destructive?: readonly SiteMigrationDestructiveFile[];
  confirmToken?: string;
}>;

export function siteMigrationFailureDetails(
  refusal: SiteMigrationRefusal,
): SiteMigrationFailureDetails {
  return {
    kind: "site-migration",
    code: refusal.code,
    ...(refusal.bindingName ? { bindingName: refusal.bindingName } : {}),
    ...(refusal.file ? { file: refusal.file } : {}),
    ...(refusal.error ? { d1Error: refusal.error } : {}),
    ...(refusal.bookmark ? { bookmark: refusal.bookmark } : {}),
    ...(refusal.destructive ? { destructive: refusal.destructive } : {}),
    ...(refusal.confirmToken ? { confirmToken: refusal.confirmToken } : {}),
  };
}

export type SiteMigrationOutcome =
  | Readonly<{
      ok: true;
      /** Per binding, the files this publish applied (empty: none pending). */
      applied: readonly { bindingName: string; files: readonly string[] }[];
    }>
  | SiteMigrationRefusal;

export type SiteMigrationConfirmation = Readonly<{
  token: string;
  /** The verified session user who sent the confirmation. */
  confirmedBy: string;
}>;

export type RunSiteD1MigrationsInput = Readonly<{
  storefrontId: string;
  environment: SiteEnvironment;
  releaseId: string;
  themeBuildId: string;
  declaration: SiteBindingDeclaration | null;
  /** Read only when a D1 binding is declared. */
  resolveBindings(): Promise<readonly ResolvedSiteBinding[]>;
  /** The build's immutable source revision; read only when a D1 binding is declared. */
  readSourceFiles(): Promise<readonly SourceFileForMigrations[]>;
  /** Created only when some binding has migration files. */
  createRunner(): Promise<SiteMigrationRunner | null>;
  ledger: SiteMigrationLedger;
  confirmation: SiteMigrationConfirmation | null;
  newRunId?: () => string;
}>;

/**
 * Reads the `siteBindings` field of a build manifest. Absent is null (a build
 * from before site bindings, or one that declares none); present but not the
 * declaration's shape is refused rather than guessed at.
 */
export function readSiteBindingDeclaration(
  manifest: unknown,
):
  | { ok: true; declaration: SiteBindingDeclaration | null }
  | { ok: false; message: string } {
  if (!manifest || typeof manifest !== "object") {
    return { ok: true, declaration: null };
  }
  const raw = (manifest as { siteBindings?: unknown }).siteBindings;
  if (raw === undefined || raw === null) return { ok: true, declaration: null };
  const invalid = {
    ok: false as const,
    message: "The build's siteBindings declaration is not readable.",
  };
  if (typeof raw !== "object" || !Array.isArray((raw as { bindings?: unknown }).bindings)) {
    return invalid;
  }
  const bindings: DeclaredSiteBinding[] = [];
  for (const entry of (raw as { bindings: unknown[] }).bindings) {
    if (!entry || typeof entry !== "object") return invalid;
    const { name, type } = entry as { name?: unknown; type?: unknown };
    if (typeof name !== "string" || typeof type !== "string") return invalid;
    if (type === "d1") {
      const dir = (entry as { migrationsDir?: unknown }).migrationsDir;
      if (dir !== null && dir !== undefined && typeof dir !== "string") {
        return invalid;
      }
      bindings.push({ name, type: "d1", migrationsDir: dir ?? null });
    } else {
      // Other types carry nothing this step reads; their shape is the
      // admission's and the deployer's to check.
      bindings.push(entry as DeclaredSiteBinding);
    }
  }
  const secrets = (raw as { secrets?: unknown }).secrets;
  const ignored = (raw as { ignoredRoutingKeys?: unknown }).ignoredRoutingKeys;
  return {
    ok: true,
    declaration: {
      bindings,
      secrets: Array.isArray(secrets) ? (secrets as { name: string }[]) : [],
      ignoredRoutingKeys: Array.isArray(ignored) ? (ignored as string[]) : [],
    },
  };
}

/**
 * The confirmation token for a set of destructive files: bound to the
 * storefront and to each database and file digest, so a confirmation given
 * for one set of statements never approves another.
 */
export async function siteMigrationConfirmToken(
  storefrontId: string,
  entries: readonly { databaseId: string; file: string; sha256: string }[],
): Promise<string> {
  const lines = entries
    .map((entry) => `${entry.databaseId}\n${entry.file}\n${entry.sha256}`)
    .sort();
  return sha256Hex(
    ["morph-site-migration-confirm:v1", storefrontId, ...lines].join("\n"),
  );
}

type PlannedTarget = {
  target: SiteD1Target;
  directory: string;
  pending: SiteMigrationFile[];
};

function refuse(
  code: SiteMigrationFailureCode,
  message: string,
  extra: Omit<SiteMigrationRefusal, "ok" | "code" | "message"> = {},
): SiteMigrationRefusal {
  return { ok: false, code, message, ...extra };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runSiteD1Migrations(
  input: RunSiteD1MigrationsInput,
): Promise<SiteMigrationOutcome> {
  const d1Bindings = (input.declaration?.bindings ?? []).filter(
    (binding): binding is Extract<DeclaredSiteBinding, { type: "d1" }> =>
      binding.type === "d1",
  );
  if (d1Bindings.length === 0) return { ok: true, applied: [] };

  // Wrangler's default directory belongs to one database: with two, a
  // directory left implicit would run one chain against both.
  const implicit = d1Bindings.filter((binding) => binding.migrationsDir === null);
  if (d1Bindings.length > 1 && implicit.length > 0) {
    return refuse(
      "SITE_MIGRATION_DIR_AMBIGUOUS",
      `The site declares ${d1Bindings.length} D1 databases; set migrations_dir for ${implicit.map((binding) => binding.name).join(", ")} so each database has its own migrations.`,
    );
  }

  const sourceFiles = await input.readSourceFiles();
  const withFiles: { binding: (typeof d1Bindings)[number]; directory: string; files: readonly SiteMigrationFile[] }[] = [];
  for (const binding of d1Bindings) {
    const directory = normalizeSiteMigrationsDir(binding.migrationsDir);
    if (directory === null) {
      return refuse(
        "SITE_MIGRATION_DECLARATION_INVALID",
        `D1 binding ${binding.name} names migrations_dir "${binding.migrationsDir}", which is not a relative directory inside the site.`,
        { bindingName: binding.name },
      );
    }
    const collected = await collectSiteMigrationFiles(sourceFiles, directory);
    if (!collected.ok) {
      return refuse("SITE_MIGRATION_FILE_INVALID", collected.message, {
        bindingName: binding.name,
        ...(collected.file ? { file: collected.file } : {}),
      });
    }
    // No files: nothing to apply, and nothing to compare against.
    if (collected.files.length > 0) {
      withFiles.push({ binding, directory, files: collected.files });
    }
  }
  if (withFiles.length === 0) return { ok: true, applied: [] };

  const resolved = await input.resolveBindings();
  const targets: { target: SiteD1Target; directory: string; files: readonly SiteMigrationFile[] }[] = [];
  for (const entry of withFiles) {
    const mapped = resolved.find(
      (binding): binding is Extract<ResolvedSiteBinding, { type: "d1" }> =>
        binding.type === "d1" && binding.name === entry.binding.name,
    );
    if (!mapped || !mapped.databaseId || !mapped.databaseName) {
      return refuse(
        "SITE_MIGRATION_BINDING_UNMAPPED",
        `D1 binding ${entry.binding.name} has no database in this environment, so its migrations cannot be applied.`,
        { bindingName: entry.binding.name },
      );
    }
    targets.push({
      target: {
        bindingName: entry.binding.name,
        databaseId: mapped.databaseId,
        databaseName: mapped.databaseName,
      },
      directory: entry.directory,
      files: entry.files,
    });
  }

  const runner = await input.createRunner();
  if (!runner) {
    return refuse(
      "SITE_MIGRATION_UNAVAILABLE",
      "This environment cannot run the site's D1 migrations (no deploy container or Cloudflare credentials), so nothing was published.",
    );
  }

  try {
    // 1. Checks, for every database, before anything is written anywhere.
    const planned: PlannedTarget[] = [];
    for (const { target, directory, files } of targets) {
      const path = (name: string) => `${directory}/${name}`;
      const applied = await runner.readApplied(target);
      if (!applied.ok) {
        return refuse(
          "SITE_MIGRATION_APPLIED_UNREADABLE",
          `Could not read which migrations database ${target.databaseName} has applied, so nothing was applied.`,
          { bindingName: target.bindingName, error: applied.error },
        );
      }
      let digests: ReadonlyMap<string, string>;
      try {
        digests = await input.ledger.recordedDigests({
          storefrontId: input.storefrontId,
          environment: input.environment,
          databaseId: target.databaseId,
        });
      } catch (error) {
        return refuse(
          "SITE_MIGRATION_RECORD_FAILED",
          "Could not read Morph's record of earlier migrations, so nothing was applied.",
          { bindingName: target.bindingName, error: errorText(error) },
        );
      }
      const byName = new Map(files.map((file) => [file.name, file]));
      for (const name of applied.names) {
        const file = byName.get(name);
        if (!file) {
          return refuse(
            "SITE_MIGRATION_APPLIED_MISSING",
            `${path(name)} was already applied to ${target.databaseName} but is no longer in the site. Applied migrations cannot be removed or renamed; restore the file.`,
            { bindingName: target.bindingName, file: path(name) },
          );
        }
        const recorded = digests.get(name);
        if (recorded === undefined) {
          return refuse(
            "SITE_MIGRATION_APPLIED_UNRECORDED",
            `${path(name)} is applied to ${target.databaseName}, but Morph has no record of applying it, so it cannot tell whether the file changed since.`,
            { bindingName: target.bindingName, file: path(name) },
          );
        }
        if (recorded !== file.sha256) {
          return refuse(
            "SITE_MIGRATION_APPLIED_EDITED",
            `${path(name)} was edited after it was applied to ${target.databaseName}. Applied migrations cannot change; restore the file and put the change in a new migration.`,
            { bindingName: target.bindingName, file: path(name) },
          );
        }
      }
      const appliedSet = new Set(applied.names);
      const pending = files.filter((file) => !appliedSet.has(file.name));
      const lastApplied = [...applied.names].sort(compareMigrationNames).at(-1);
      const early =
        lastApplied === undefined
          ? undefined
          : pending.find((file) => compareMigrationNames(file.name, lastApplied) < 0);
      if (early) {
        return refuse(
          "SITE_MIGRATION_OUT_OF_ORDER",
          `${path(early.name)} is new but sorts before ${path(lastApplied!)}, which is already applied. Name new migrations after the last applied one.`,
          { bindingName: target.bindingName, file: path(early.name) },
        );
      }
      if (pending.length === 0) continue;

      // The whole chain, from empty: what a new environment would run.
      const dry = await runner.dryRun({ files });
      if (!dry.ok) {
        return refuse(
          "SITE_MIGRATION_DRY_RUN_FAILED",
          dry.file
            ? `${path(dry.file)} failed on an empty test database, so nothing was applied: ${dry.error}`
            : `The migrations failed on an empty test database, so nothing was applied: ${dry.error}`,
          {
            bindingName: target.bindingName,
            ...(dry.file ? { file: path(dry.file) } : {}),
            error: dry.error,
          },
        );
      }
      planned.push({ target, directory, pending });
    }
    if (planned.length === 0) {
      return {
        ok: true,
        applied: targets.map(({ target }) => ({
          bindingName: target.bindingName,
          files: [],
        })),
      };
    }

    const destructive: (SiteMigrationDestructiveFile & {
      databaseId: string;
      sha256: string;
    })[] = [];
    for (const { target, directory, pending } of planned) {
      for (const file of pending) {
        const statements = destructiveStatements(file.sql);
        if (statements.length > 0) {
          destructive.push({
            bindingName: target.bindingName,
            file: `${directory}/${file.name}`,
            statements,
            databaseId: target.databaseId,
            sha256: file.sha256,
          });
        }
      }
    }
    let confirmedBy: string | null = null;
    if (destructive.length > 0) {
      const token = await siteMigrationConfirmToken(
        input.storefrontId,
        destructive.map(({ databaseId, file, sha256 }) => ({
          databaseId,
          file,
          sha256,
        })),
      );
      if (!input.confirmation || input.confirmation.token !== token) {
        return refuse(
          "SITE_MIGRATION_CONFIRM_REQUIRED",
          `This publish runs migrations that drop or rename data (${destructive.map((entry) => entry.file).join(", ")}). Confirm them to publish; nothing was applied.`,
          {
            destructive: destructive.map(({ bindingName, file, statements }) => ({
              bindingName,
              file,
              statements,
            })),
            confirmToken: token,
          },
        );
      }
      confirmedBy = input.confirmation.confirmedBy;
    }

    // 2. Per database: bookmark, record, apply, record the outcome.
    const applied: { bindingName: string; files: readonly string[] }[] = [];
    for (const { target, directory, pending } of planned) {
      const bookmark = await runner.bookmark(target);
      if (!bookmark.ok) {
        return refuse(
          "SITE_MIGRATION_BOOKMARK_FAILED",
          `Could not take a Time Travel bookmark of ${target.databaseName}, so nothing was applied to it.`,
          { bindingName: target.bindingName, error: bookmark.error },
        );
      }
      const runId = (input.newRunId ?? (() => crypto.randomUUID()))();
      const touchesDestructive = destructive.some(
        (entry) => entry.databaseId === target.databaseId,
      );
      try {
        await input.ledger.begin({
          id: runId,
          storefrontId: input.storefrontId,
          environment: input.environment,
          releaseId: input.releaseId,
          themeBuildId: input.themeBuildId,
          bindingName: target.bindingName,
          databaseId: target.databaseId,
          pending: pending.map(({ name, sha256 }) => ({ name, sha256 })),
          bookmark: bookmark.bookmark,
          destructiveConfirmedBy: touchesDestructive ? confirmedBy : null,
        });
      } catch (error) {
        return refuse(
          "SITE_MIGRATION_RECORD_FAILED",
          `Could not record the migrations about to be applied to ${target.databaseName}, so nothing was applied to it.`,
          { bindingName: target.bindingName, error: errorText(error) },
        );
      }
      const result = await runner.applyRemote(target, pending);
      if (!result.ok) {
        const file = result.file ? `${directory}/${result.file}` : undefined;
        try {
          await input.ledger.finish({
            id: runId,
            status: "failed",
            error: `${file ?? "(file unknown)"}: ${result.error}`.slice(0, 2000),
          });
        } catch {
          // The run stays `applying`; its digests still count as recorded.
        }
        return refuse(
          "SITE_MIGRATION_APPLY_FAILED",
          `${file ?? "A migration"} failed on ${target.databaseName}: ${result.error}. The previous release stays live. Migrations before it in this publish are applied; Time Travel bookmark before this publish: ${bookmark.bookmark}.`,
          {
            bindingName: target.bindingName,
            ...(file ? { file } : {}),
            error: result.error,
            bookmark: bookmark.bookmark,
          },
        );
      }
      try {
        await input.ledger.finish({ id: runId, status: "applied", error: null });
      } catch {
        // Applied; the `applying` row already holds the digests.
      }
      applied.push({
        bindingName: target.bindingName,
        files: pending.map((file) => file.name),
      });
    }
    return { ok: true, applied };
  } finally {
    try {
      await runner.close?.();
    } catch {}
  }
}
