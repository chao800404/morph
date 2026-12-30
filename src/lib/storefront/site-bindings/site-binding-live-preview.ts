import { splitD1Sql } from "./site-d1-sql-split";

/**
 * A site's own bindings in an Astro Live Preview (theme-owned-bindings-plan.md
 * 3 f), on `@astrojs/cloudflare` 15.
 *
 * The bindings themselves need nothing from Morph: the adapter's Cloudflare
 * Vite plugin reads the Theme's `cloudflare.config.ts` and gives each binding
 * a local Miniflare stand-in, and the preview's adapter call
 * (`remoteBindings: false, persistState: false`, astro-preview-workspace.ts)
 * keeps every one of them local and in memory: an empty D1, KV and R2 for
 * each dev server, `send_email` recorded by Miniflare and never delivered,
 * a local rate limiter. The plugin reads a declared secret from `.dev.vars` /
 * `.env` files, which the preview leaves out, and from the dev server's
 * environment, where Morph puts a placeholder for each
 * (`siteSecretEnvironment`) and nothing of its own.
 *
 * What the plugin does not do is apply the site's D1 migrations; `cf dev` and
 * `wrangler dev` do not either. Morph does that here, the way
 * `wrangler d1 migrations apply --local` does it (the same `d1_migrations`
 * table, file order and statement split), against the dev server's own
 * database, at the first request each time the Worker module is evaluated:
 *
 * - the Morph integration (Node, in the dev server) reads the config with
 *   `@cloudflare/config`, the loader the plugin itself uses, finds the D1
 *   binding, and reads and splits its migration files into a virtual module;
 * - the preview Worker entry applies what `d1_migrations` does not record yet
 *   before it hands the request on.
 *
 * Nothing here can stop a preview: a config that does not load, two D1
 * bindings with no way to tell which files are whose, a file that fails —
 * each is logged and the page is served; a page that reads a table that is
 * not there shows the Theme's own error or empty state.
 */

export const SITE_D1_MIGRATIONS_VIRTUAL_ID = "virtual:morph/site-d1-migrations";

export type SiteD1MigrationPlan = Readonly<{
  /** The D1 binding the files are applied to; null applies nothing. */
  binding: string | null;
  migrations: ReadonlyArray<Readonly<{ name: string; statements: readonly string[] }>>;
  /** Why nothing is applied, or what was skipped; logged by the Worker. */
  note: string | null;
}>;

type D1Like = {
  prepare(query: string): {
    run(): Promise<unknown>;
    all(): Promise<{ results?: ReadonlyArray<Record<string, unknown>> }>;
  };
  batch(statements: unknown[]): Promise<unknown>;
};

/**
 * Applies the plan's migrations that `d1_migrations` does not record, in
 * order, each file with its record in one batch (one transaction), as
 * `wrangler d1 migrations apply` does. Stops at the first file that fails and
 * names it. Self-contained: the Worker entry embeds it with `toString()`.
 */
export async function applySiteD1Migrations(
  env: Record<string, unknown>,
  plan: SiteD1MigrationPlan,
): Promise<{ applied: string[] }> {
  const binding = plan.binding;
  if (!binding) return { applied: [] };
  const db = env[binding] as D1Like | undefined;
  if (
    !db ||
    typeof db !== "object" ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    throw new Error(
      `SITE_D1_BINDING_MISSING: "${binding}" is not a D1 database in this preview; its migrations were not applied.`,
    );
  }
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations(\n\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,\n\t\tname       TEXT UNIQUE,\n\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL\n);",
    )
    .run();
  const listed = await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
  const done = new Set((listed.results ?? []).map((row) => String(row.name)));
  const applied: string[] = [];
  for (const migration of plan.migrations) {
    if (done.has(migration.name)) continue;
    const record = `INSERT INTO d1_migrations (name)\nvalues ('${migration.name.replace(/'/g, "''")}');`;
    try {
      await db.batch(
        [...migration.statements, record].map((statement) => db.prepare(statement)),
      );
    } catch (error) {
      const cause = (error as { cause?: unknown })?.cause ?? error;
      throw new Error(
        `SITE_D1_MIGRATION_FAILED: ${migration.name}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
    applied.push(migration.name);
  }
  return { applied };
}

/**
 * Wrangler's migration order (`compareMigrationPaths`): by the number before
 * the first `_`, files without one after those with one, then by name.
 * Self-contained, embedded with `toString()`.
 */
export function compareD1MigrationNames(a: string, b: string): number {
  const leading = (name: string) => parseInt(name.split("/")[0]!.split("_")[0]!, 10);
  const segment = (x: string, y: string) => {
    const xn = leading(x);
    const yn = leading(y);
    if (xn !== yn) {
      if (Number.isFinite(xn) && Number.isFinite(yn)) return xn - yn;
      if (Number.isFinite(xn)) return -1;
      if (Number.isFinite(yn)) return 1;
    }
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const as = a.split("/");
  const bs = b.split("/");
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const cmp = segment(as[i]!, bs[i]!);
    if (cmp !== 0) return cmp;
  }
  return as.length - bs.length;
}

/**
 * The plan for one parsed config's `worker.env` and the files of its
 * migrations directory (name → SQL). Pure, for the integration and its tests.
 * Self-contained but for `splitSqlFn` and `compareFn`, which the integration
 * passes in embedded.
 */
export function siteD1MigrationPlanFrom(
  env: Record<string, unknown> | undefined,
  files: ReadonlyArray<Readonly<{ name: string; sql: string }>> | null,
  splitSqlFn: (sql: string) => string[],
  compareFn: (a: string, b: string) => number,
): SiteD1MigrationPlan {
  const d1 = Object.entries(env ?? {})
    .filter(
      ([, binding]) =>
        typeof binding === "object" &&
        binding !== null &&
        (binding as { type?: unknown }).type === "d1",
    )
    .map(([name]) => name);
  if (d1.length === 0) return { binding: null, migrations: [], note: null };
  if (d1.length > 1) {
    return {
      binding: null,
      migrations: [],
      note: `The site declares ${d1.length} D1 databases (${d1.join(", ")}); the Live Preview applies migrations to one database only, so each starts empty.`,
    };
  }
  const binding = d1[0]!;
  if (!files || files.length === 0) {
    return { binding, migrations: [], note: null };
  }
  const ordered = [...files].sort((x, y) => compareFn(x.name, y.name));
  const migrations: Array<{ name: string; statements: string[] }> = [];
  for (const file of ordered) {
    try {
      migrations.push({ name: file.name, statements: splitSqlFn(file.sql) });
    } catch (error) {
      return {
        binding,
        migrations,
        note: `SITE_D1_MIGRATION_FAILED: ${file.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  return { binding, migrations, note: null };
}

/**
 * The Vite plugin a Live Preview adds (Node side): serves
 * `virtual:morph/site-d1-migrations`. `rootExpression` is the config's own
 * variable for the workspace root. Never throws: a failure becomes the
 * plan's note.
 *
 * - Astro (no `fixed`): the D1 binding from `cloudflare.config.ts`, the
 *   files from `migrations/*.sql`.
 * - Start (`fixed`): the binding and directory Morph already read from the
 *   author's `wrangler.jsonc` (`previewD1MigrationsTarget`), since the
 *   preview's own Wrangler config carries local stand-ins only.
 */
export function siteD1MigrationsVitePluginSource(
  rootExpression: string,
  fixed?: Readonly<{ binding: string; directory: string }>,
): string {
  return `(() => {
  const VIRTUAL_ID = ${JSON.stringify(SITE_D1_MIGRATIONS_VIRTUAL_ID)};
  const RESOLVED_ID = "\\0" + VIRTUAL_ID;
  const splitD1Sql = ${splitD1Sql.toString()};
  const compareD1MigrationNames = ${compareD1MigrationNames.toString()};
  const siteD1MigrationPlanFrom = ${siteD1MigrationPlanFrom.toString()};
  const FIXED = ${JSON.stringify(fixed ?? null)};
  async function sitePlan(addWatchFile) {
    if (FIXED) {
      return readPlan({ [FIXED.binding]: { type: "d1" } }, FIXED.directory, addWatchFile);
    }
    const configPath = path.join(${rootExpression}, "cloudflare.config.ts");
    if (!fs.existsSync(configPath)) return { binding: null, migrations: [], note: null };
    let env;
    try {
      // The loader the Cloudflare plugin itself reads this file with, in the
      // mode astro dev evaluates it in.
      const { loadAndParseConfig } = await import("@cloudflare/config");
      const loaded = await loadAndParseConfig(configPath, { isPreview: false, mode: "development" });
      env = loaded && loaded.config && loaded.config.worker ? loaded.config.worker.env : undefined;
    } catch (error) {
      return { binding: null, migrations: [], note: "cloudflare.config.ts could not be read for the site's D1 migrations: " + ((error && error.message) || error) };
    }
    return readPlan(env, "migrations", addWatchFile);
  }
  function readPlan(env, directory, addWatchFile) {
    const dir = path.join(${rootExpression}, ...directory.split("/"));
    let files = null;
    try {
      if (fs.existsSync(dir)) {
        files = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".sql")) continue;
          const file = path.join(dir, entry.name);
          addWatchFile(file);
          files.push({ name: entry.name, sql: fs.readFileSync(file, "utf8") });
        }
      }
    } catch (error) {
      return { binding: null, migrations: [], note: directory + "/ could not be read: " + ((error && error.message) || error) };
    }
    return siteD1MigrationPlanFrom(env, files, splitD1Sql, compareD1MigrationNames);
  }
  return {
    name: "morph:site-d1-migrations",
    enforce: "pre",
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_ID : null;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return null;
      const plan = await sitePlan((file) => this.addWatchFile(file));
      return "export default " + JSON.stringify(plan) + ";\\n";
    },
  };
})()`;
}

/**
 * The preview Worker entry's part (workerd side): the plan's import and the
 * function its `fetch` awaits, `ensureSiteD1Migrations(env)`, which never
 * throws.
 */
export function siteD1MigrationsWorkerSource(): string {
  return `import siteD1MigrationPlan from ${JSON.stringify(SITE_D1_MIGRATIONS_VIRTUAL_ID)};
const applySiteD1Migrations = ${applySiteD1Migrations.toString()};
// Once per evaluation of this module: a dev server's database lives as long
// as the dev server, and a changed migration file evaluates the module again.
let siteD1Migrations = null;
function ensureSiteD1Migrations(env) {
  if (siteD1Migrations) return siteD1Migrations;
  const plan = siteD1MigrationPlan;
  if (plan.note) console.warn("[morph-preview] site D1: " + plan.note);
  siteD1Migrations = applySiteD1Migrations(env, plan).then(
    ({ applied }) => {
      if (applied.length > 0) console.log("[morph-preview] site D1 " + plan.binding + ": applied " + applied.join(", "));
    },
    (error) => {
      console.error("[morph-preview] site D1: " + ((error && error.message) || error));
    },
  );
  return siteD1Migrations;
}
`;
}
