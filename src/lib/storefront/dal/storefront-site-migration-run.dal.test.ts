// @vitest-environment node
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "@/db";
import * as siteMigrationSchema from "@/db/storefront-site-migration.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontSiteMigrationRunDal } from "./storefront-site-migration-run.dal";
import type { SiteMigrationRunRecord } from "../site-bindings/site-d1-migrations";

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

const run = (overrides: Partial<SiteMigrationRunRecord> = {}): SiteMigrationRunRecord => ({
  id: "run-1",
  storefrontId: "storefront-a",
  environment: "publish",
  releaseId: "release-1",
  themeBuildId: "build-1",
  bindingName: "AUTH_DB",
  databaseId: "db-1",
  pending: [{ name: "0001_auth.sql", sha256: "a".repeat(64) }],
  bookmark: "bm-1",
  destructiveConfirmedBy: null,
  ...overrides,
});

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE storefronts (id text PRIMARY KEY);");
  sqlite.exec("INSERT INTO storefronts VALUES ('storefront-a'), ('storefront-b');");
  // The generated migration itself, so the table is what production creates.
  const sql = readFileSync(
    resolve("drizzle/0091_storefront_site_migration_runs.sql"),
    "utf8",
  );
  for (const statement of sql.split("--> statement-breakpoint")) {
    sqlite.exec(statement);
  }
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: siteMigrationSchema }) as never,
  );
});

describe("storefrontSiteMigrationRunDal", () => {
  it("records a run as applying, then its outcome, and reads its digests back", async () => {
    await storefrontSiteMigrationRunDal.begin(run());
    expect(
      sqlite.prepare("SELECT status FROM storefront_site_migration_runs").get(),
    ).toEqual({ status: "applying" });
    // An applying run's digests already count.
    expect(
      await storefrontSiteMigrationRunDal.recordedDigests({
        storefrontId: "storefront-a",
        environment: "publish",
        databaseId: "db-1",
      }),
    ).toEqual(new Map([["0001_auth.sql", "a".repeat(64)]]));
    await storefrontSiteMigrationRunDal.finish({ id: "run-1", status: "applied", error: null });
    expect(
      sqlite.prepare("SELECT status, error FROM storefront_site_migration_runs").get(),
    ).toEqual({ status: "applied", error: null });
  });

  it("never rewrites an outcome already recorded", async () => {
    await storefrontSiteMigrationRunDal.begin(run());
    await storefrontSiteMigrationRunDal.finish({ id: "run-1", status: "failed", error: "x" });
    await storefrontSiteMigrationRunDal.finish({ id: "run-1", status: "applied", error: null });
    expect(
      sqlite.prepare("SELECT status FROM storefront_site_migration_runs").get(),
    ).toEqual({ status: "failed" });
  });

  it("scopes digests to the storefront and database", async () => {
    await storefrontSiteMigrationRunDal.begin(run());
    await storefrontSiteMigrationRunDal.begin(
      run({ id: "run-2", storefrontId: "storefront-b", pending: [{ name: "0002.sql", sha256: "b".repeat(64) }] }),
    );
    await storefrontSiteMigrationRunDal.begin(
      run({ id: "run-3", databaseId: "db-2", pending: [{ name: "0003.sql", sha256: "c".repeat(64) }] }),
    );
    expect(
      [...(await storefrontSiteMigrationRunDal.recordedDigests({
        storefrontId: "storefront-a",
        environment: "publish",
        databaseId: "db-1",
      })).keys()],
    ).toEqual(["0001_auth.sql"]);
  });

  it("refuses when one name was recorded with two digests", async () => {
    await storefrontSiteMigrationRunDal.begin(run());
    await storefrontSiteMigrationRunDal.begin(
      run({ id: "run-2", pending: [{ name: "0001_auth.sql", sha256: "f".repeat(64) }] }),
    );
    await expect(
      storefrontSiteMigrationRunDal.recordedDigests({
        storefrontId: "storefront-a",
        environment: "publish",
        databaseId: "db-1",
      }),
    ).rejects.toThrow(/two different digests/);
  });
});
