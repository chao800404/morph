/**
 * The site's own D1 migration files, as a publish reads them from the
 * build's immutable source revision: which files, in which order, their
 * digests, and which of their statements destroy data.
 *
 * Pure: no storage, no Cloudflare. The publish step
 * (`site-d1-migrations.ts`) decides what to do with the answers.
 */

/** Wrangler's default `migrations_dir`, used when a D1 binding names none. */
export const DEFAULT_SITE_MIGRATIONS_DIR = "migrations";

export const SITE_MIGRATION_LIMITS = {
  /** Files in one binding's migrations directory. */
  maxFiles: 200,
  /** Bytes of one `.sql` file (UTF-8). */
  maxFileBytes: 1024 * 1024,
  /** Bytes of all of one binding's files together. */
  maxTotalBytes: 5 * 1024 * 1024,
} as const;

/**
 * A migration file name Morph passes on: it becomes a path in the deploy
 * container and a row in the site's `d1_migrations`, so it is kept to
 * characters that need no quoting anywhere.
 */
const MIGRATION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.sql$/;
const DIRECTORY_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

export type SiteMigrationFile = Readonly<{
  /** The file name inside the migrations directory, as `d1_migrations` records it. */
  name: string;
  sql: string;
  /** Lower-case hex SHA-256 of the file's UTF-8 bytes. */
  sha256: string;
}>;

export type SourceFileForMigrations = Readonly<{
  path: string;
  /** Null for a file stored as binary. */
  content: string | null;
}>;

export type SiteMigrationFilesResult =
  | { ok: true; directory: string; files: readonly SiteMigrationFile[] }
  | { ok: false; message: string; file?: string };

/**
 * The directory a D1 binding's migrations are read from, normalised, or null
 * when the declared value is not a plain relative directory.
 */
export function normalizeSiteMigrationsDir(
  declared: string | null,
): string | null {
  if (declared === null) return DEFAULT_SITE_MIGRATIONS_DIR;
  const trimmed = declared.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (trimmed === "") return null;
  const segments = trimmed.split("/");
  if (
    segments.some(
      (segment) =>
        segment === "." || segment === ".." || !DIRECTORY_SEGMENT.test(segment),
    )
  ) {
    return null;
  }
  return segments.join("/");
}

/**
 * Compares two migration names the way they are applied: by code unit, which
 * for the zero-padded `0001_…` names Wrangler generates is numeric order too.
 */
export function compareMigrationNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Whether a source file can be a migration of any binding, by its name
 * alone: the only files of a revision a publish has to read for them.
 */
export function canBeSiteMigrationFile(path: string): boolean {
  return path.toLowerCase().endsWith(".sql");
}

/**
 * The `.sql` files directly inside `directory`, as Wrangler's default
 * `migrations_pattern` (`<dir>/*.sql`) picks them: files in subdirectories are
 * not migrations. Refuses, naming the file, anything Morph cannot pass on
 * unchanged — a name outside `MIGRATION_FILE_NAME`, a file stored as binary,
 * or more than `SITE_MIGRATION_LIMITS` allows.
 */
export async function collectSiteMigrationFiles(
  sourceFiles: readonly SourceFileForMigrations[],
  directory: string,
): Promise<SiteMigrationFilesResult> {
  const prefix = `${directory}/`;
  const selected = sourceFiles.filter((file) => {
    if (!file.path.startsWith(prefix)) return false;
    const rest = file.path.slice(prefix.length);
    return !rest.includes("/") && canBeSiteMigrationFile(rest);
  });
  if (selected.length > SITE_MIGRATION_LIMITS.maxFiles) {
    return {
      ok: false,
      message: `${directory}/ holds ${selected.length} migration files; at most ${SITE_MIGRATION_LIMITS.maxFiles} are published.`,
    };
  }

  const files: SiteMigrationFile[] = [];
  let totalBytes = 0;
  for (const file of selected) {
    const name = file.path.slice(prefix.length);
    if (!MIGRATION_FILE_NAME.test(name)) {
      return {
        ok: false,
        file: file.path,
        message: `Migration file "${file.path}" has a name Morph cannot apply; use letters, digits, ".", "_" and "-" only, ending in ".sql".`,
      };
    }
    if (file.content === null) {
      return {
        ok: false,
        file: file.path,
        message: `Migration file "${file.path}" is not text.`,
      };
    }
    const bytes = new TextEncoder().encode(file.content).byteLength;
    if (bytes > SITE_MIGRATION_LIMITS.maxFileBytes) {
      return {
        ok: false,
        file: file.path,
        message: `Migration file "${file.path}" is larger than ${SITE_MIGRATION_LIMITS.maxFileBytes} bytes.`,
      };
    }
    totalBytes += bytes;
    if (totalBytes > SITE_MIGRATION_LIMITS.maxTotalBytes) {
      return {
        ok: false,
        message: `The migrations in ${directory}/ are larger than ${SITE_MIGRATION_LIMITS.maxTotalBytes} bytes together.`,
      };
    }
    files.push({ name, sql: file.content, sha256: await sha256Hex(file.content) });
  }
  files.sort((a, b) => compareMigrationNames(a.name, b.name));
  return { ok: true, directory, files };
}

export type DestructiveStatement = Readonly<{
  /** The statement, whitespace collapsed and cut to 200 characters. */
  statement: string;
  /** What made it destructive. */
  keyword: "DROP" | "RENAME" | "UNPARSED";
}>;

type Token = { word: string | null; text: string };

/**
 * Splits SQL into statements of bare-word tokens. Comments, string literals
 * and quoted identifiers never yield a keyword, so `'drop'` or `"rename"` are
 * not flagged. Returns null when a quote or block comment never closes: what
 * the database would make of it is unknown.
 */
function tokenizeStatements(sql: string): Token[][] | null {
  const statements: Token[][] = [];
  let current: Token[] = [];
  let start = 0;
  let i = 0;
  const pushStatement = (end: number) => {
    if (current.length > 0) {
      current.push({ word: null, text: sql.slice(start, end) });
      statements.push(current);
    }
    current = [];
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      if (current.length === 0) start = i;
      let j = i + 1;
      for (;;) {
        const end = sql.indexOf(close, j);
        if (end === -1) return null;
        // A doubled quote is an escaped quote inside the literal.
        if (close !== "]" && sql[end + 1] === close) {
          j = end + 2;
          continue;
        }
        i = end + 1;
        break;
      }
      current.push({ word: null, text: "" });
      continue;
    }
    if (ch === ";") {
      pushStatement(i);
      i += 1;
      start = i;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j]!)) j += 1;
      if (current.length === 0) start = i;
      current.push({ word: sql.slice(i, j).toUpperCase(), text: "" });
      i = j;
      continue;
    }
    if (!/\s/.test(ch) && current.length === 0) start = i;
    if (!/\s/.test(ch)) current.push({ word: null, text: "" });
    i += 1;
  }
  pushStatement(sql.length);
  return statements;
}

function statementText(tokens: Token[]): string {
  const raw = tokens[tokens.length - 1]?.text ?? "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 197)}...` : collapsed;
}

/**
 * The statements of one migration that destroy or move existing data:
 * any statement with a bare `DROP` (DROP TABLE/INDEX/VIEW/TRIGGER,
 * ALTER TABLE … DROP COLUMN) or `RENAME` (ALTER TABLE … RENAME TO/COLUMN).
 *
 * Deliberately broad: an unquoted column that happens to be called `drop`
 * also asks for a confirmation, which costs a click; missing a real DROP
 * costs data. SQL that cannot be split (an unclosed quote or comment) is
 * reported as one UNPARSED statement for the same reason.
 */
export function destructiveStatements(sql: string): DestructiveStatement[] {
  const statements = tokenizeStatements(sql);
  if (statements === null) {
    const collapsed = sql.replace(/\s+/g, " ").trim();
    return [
      {
        statement:
          collapsed.length > 200 ? `${collapsed.slice(0, 197)}...` : collapsed,
        keyword: "UNPARSED",
      },
    ];
  }
  const found: DestructiveStatement[] = [];
  for (const tokens of statements) {
    const words = tokens.map((token) => token.word);
    const keyword = words.includes("DROP")
      ? "DROP"
      : words.includes("RENAME")
        ? "RENAME"
        : null;
    if (keyword) found.push({ statement: statementText(tokens), keyword });
  }
  return found;
}
