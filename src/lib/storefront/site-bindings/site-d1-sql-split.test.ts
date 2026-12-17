// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
import { splitD1Sql } from "./site-d1-sql-split";

/**
 * The Live Preview's copy of Wrangler's D1 statement splitter, held equal to
 * Wrangler's own over the same inputs. A difference is a bug in the copy.
 */
const SHOUZHUO_LIKE_AUTH = `-- better-auth tables
create table "user" ("id" text not null primary key, "name" text not null);
create table "session" ("id" text not null primary key, "userId" text not null references "user" ("id") on delete cascade);
create index "session_userId_idx" on "session" ("userId");
`;
const SHOUZHUO_LIKE_INQUIRY = `-- 線上預約 on /contact/; a ; in a comment splits nothing
CREATE TABLE inquiry (
  id TEXT PRIMARY KEY,
  createdAt INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX inquiry_created ON inquiry (createdAt);`;

const INPUTS: Record<string, string> = {
  "single statement": "CREATE TABLE a (id INTEGER);",
  "single, no semicolon": "SELECT 1",
  "auth (better-auth shape)": SHOUZHUO_LIKE_AUTH,
  "inquiry (multi-line, CJK comment)": SHOUZHUO_LIKE_INQUIRY,
  "semicolons in strings and names":
    "INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`, [g;h]);\nINSERT INTO t VALUES ('it''s;');",
  "block comments": "/* one; */ CREATE TABLE a (id INTEGER); /* two; */\nCREATE TABLE b (id INTEGER);",
  trigger:
    "CREATE TABLE a (id INTEGER);\nCREATE TRIGGER t AFTER INSERT ON a BEGIN\n  UPDATE a SET id = 1;\n  DELETE FROM a WHERE id = 2;\nEND;\nCREATE TABLE b (id INTEGER);",
  "temp trigger": "CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; SELECT 2;",
  explain: "EXPLAIN SELECT 1; SELECT 2;",
  "transaction wrapper": "BEGIN TRANSACTION;\nCREATE TABLE a (id INTEGER);\nCREATE TABLE b (id INTEGER);\nCOMMIT;",
  "trailing comment without newline": "SELECT 1; SELECT 2; -- end",
  "empty statements": ";;SELECT 1;;SELECT 2;;",
  "unterminated string": "SELECT 1; SELECT 'open",
  "CRLF line endings": "CREATE TABLE a (id INTEGER);\r\nCREATE TABLE b (id INTEGER);\r\n",
};

describe("splitD1Sql", () => {
  for (const [label, sql] of Object.entries(INPUTS)) {
    it(`splits like Wrangler: ${label}`, () => {
      expect(splitD1Sql(sql)).toEqual(unstable_splitSqlQuery(sql));
    });
  }

  it("refuses a file with several transactions, as Wrangler does", () => {
    const sql = "BEGIN TRANSACTION; SELECT 1; COMMIT; BEGIN TRANSACTION; SELECT 2; COMMIT;";
    expect(() => unstable_splitSqlQuery(sql)).toThrow();
    expect(() => splitD1Sql(sql)).toThrow(/SITE_D1_MIGRATION_TRANSACTIONS/);
  });

  it("keeps a trigger body whole", () => {
    expect(splitD1Sql(INPUTS.trigger!)).toHaveLength(3);
  });

  it("runs embedded by toString(), naming nothing outside itself", () => {
    const embedded = new Function(`return (${splitD1Sql.toString()});`)() as typeof splitD1Sql;
    expect(embedded(SHOUZHUO_LIKE_INQUIRY)).toEqual(unstable_splitSqlQuery(SHOUZHUO_LIKE_INQUIRY));
  });

  it("stays self-contained: its module imports nothing", () => {
    const source = readFileSync(new URL("./site-d1-sql-split.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^import /m);
  });
});
