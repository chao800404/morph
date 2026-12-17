// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  collectSiteMigrationFiles,
  destructiveStatements,
  normalizeSiteMigrationsDir,
  SITE_MIGRATION_LIMITS,
} from "./site-d1-migration-files";

describe("destructiveStatements", () => {
  it("passes additive SQL (守拙's 0001/0002 shapes)", () => {
    expect(
      destructiveStatements(
        `-- better-auth tables\ncreate table "user" ("id" text not null primary key);\nCREATE INDEX inquiry_address ON inquiry (addressKey, createdAt);\nALTER TABLE inquiry ADD COLUMN mailedAt INTEGER;`,
      ),
    ).toEqual([]);
  });

  it("flags DROP TABLE/INDEX, ALTER ... DROP COLUMN and RENAME", () => {
    const found = destructiveStatements(
      "drop table legacy;\nDROP INDEX IF EXISTS a_idx;\nALTER TABLE t DROP COLUMN c;\nALTER TABLE t RENAME TO u;\nalter table u rename column a to b",
    );
    expect(found.map((entry) => entry.keyword)).toEqual([
      "DROP",
      "DROP",
      "DROP",
      "RENAME",
      "RENAME",
    ]);
    expect(found[0]!.statement).toBe("drop table legacy");
    expect(found[4]!.statement).toBe("alter table u rename column a to b");
  });

  it("ignores the words inside strings, quoted identifiers and comments", () => {
    expect(
      destructiveStatements(
        `INSERT INTO notes VALUES ('drop table x; rename'); -- DROP TABLE y\n/* RENAME */ CREATE TABLE "drop" ("rename" text);`,
      ),
    ).toEqual([]);
  });

  it("handles doubled quotes inside a literal", () => {
    expect(destructiveStatements(`INSERT INTO t VALUES ('it''s; DROP');`)).toEqual([]);
  });

  it("treats SQL it cannot split as destructive (fails closed)", () => {
    expect(destructiveStatements("INSERT INTO t VALUES ('unterminated); DROP")).toEqual([
      expect.objectContaining({ keyword: "UNPARSED" }),
    ]);
    expect(destructiveStatements("/* never closed DROP")).toEqual([
      expect.objectContaining({ keyword: "UNPARSED" }),
    ]);
  });
});

describe("normalizeSiteMigrationsDir", () => {
  it("defaults to migrations and normalises a relative dir", () => {
    expect(normalizeSiteMigrationsDir(null)).toBe("migrations");
    expect(normalizeSiteMigrationsDir("./db/migrations/")).toBe("db/migrations");
  });

  it("refuses paths outside the site", () => {
    for (const dir of ["../x", "/abs", "a/../b", "", ".", "a b"]) {
      expect(normalizeSiteMigrationsDir(dir)).toBeNull();
    }
  });
});

describe("collectSiteMigrationFiles", () => {
  it("takes the top-level .sql files of the directory, sorted, with digests", async () => {
    const result = await collectSiteMigrationFiles(
      [
        { path: "migrations/0002_inquiry.sql", content: "CREATE TABLE b (id);" },
        { path: "migrations/0001_auth.sql", content: "CREATE TABLE a (id);" },
        { path: "migrations/nested/0003.sql", content: "DROP TABLE a;" },
        { path: "migrations/README.md", content: "notes" },
        { path: "other/0001.sql", content: "DROP TABLE a;" },
      ],
      "migrations",
    );
    expect(result.ok && result.files.map((file) => file.name)).toEqual([
      "0001_auth.sql",
      "0002_inquiry.sql",
    ]);
    expect(result.ok && result.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a name Morph cannot pass on, naming the file", async () => {
    const result = await collectSiteMigrationFiles(
      [{ path: "migrations/0001 auth.sql", content: "x" }],
      "migrations",
    );
    expect(result).toMatchObject({ ok: false, file: "migrations/0001 auth.sql" });
  });

  it("refuses a binary file and an oversize file", async () => {
    expect(
      await collectSiteMigrationFiles(
        [{ path: "migrations/0001.sql", content: null }],
        "migrations",
      ),
    ).toMatchObject({ ok: false });
    expect(
      await collectSiteMigrationFiles(
        [
          {
            path: "migrations/0001.sql",
            content: "x".repeat(SITE_MIGRATION_LIMITS.maxFileBytes + 1),
          },
        ],
        "migrations",
      ),
    ).toMatchObject({ ok: false });
  });
});
