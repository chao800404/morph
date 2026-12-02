import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { storefrontThemeRouteManifestDal } from "./storefront-theme-route-manifest.dal";

vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE storefront_themes (id text PRIMARY KEY NOT NULL);
    CREATE TABLE storefront_theme_builds (id text PRIMARY KEY NOT NULL, manifest_json text);
    INSERT INTO storefront_themes VALUES ('theme'), ('other');
    INSERT INTO storefront_theme_builds VALUES ('old-build', '{}');
  `);
  // The migration itself, as D1 applies it.
  sqlite.exec(
    readFileSync(resolve("drizzle/0085_route_manifests.sql"), "utf8").replaceAll(
      "--> statement-breakpoint",
      "",
    ),
  );
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as never,
  );
});

afterEach(() => sqlite.close());

const rows = () =>
  sqlite
    .prepare(
      "SELECT theme_id, input_digest, framework, generator_version, manifest_json, created_at FROM storefront_theme_route_manifests ORDER BY theme_id, input_digest",
    )
    .all() as Array<Record<string, string>>;

const row = {
  themeId: "theme",
  inputDigest: "a".repeat(64),
  framework: "tanstack-start" as const,
  generatorVersion: "1.167.21",
  manifestJson: '{"schema":"morph.route-manifest/1"}',
};

describe("migration 0085", () => {
  it("adds the two build columns as NULL on every existing build", () => {
    expect(
      sqlite
        .prepare(
          "SELECT route_manifest_json, route_manifest_digest FROM storefront_theme_builds WHERE id = 'old-build'",
        )
        .get(),
    ).toEqual({ route_manifest_json: null, route_manifest_digest: null });
  });

  it("keys a preview manifest by Theme and input digest", () => {
    const columns = sqlite
      .prepare("PRAGMA table_info(storefront_theme_route_manifests)")
      .all() as Array<{ name: string; pk: number; notnull: number }>;
    expect(columns.map((column) => column.name)).toEqual([
      "theme_id",
      "input_digest",
      "framework",
      "generator_version",
      "manifest_json",
      "created_at",
    ]);
    expect(
      columns.filter((column) => column.pk > 0).map((column) => column.name),
    ).toEqual(["theme_id", "input_digest"]);
    expect(columns.every((column) => column.notnull === 1)).toBe(true);
  });

  it("removes a Theme's manifests with the Theme", () => {
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_route_manifests VALUES ('theme', 'd', 'tanstack-start', '1', '{}', '2026-12-02T00:00:00.000Z')",
      )
      .run();
    sqlite.prepare("DELETE FROM storefront_themes WHERE id = 'theme'").run();
    expect(rows()).toEqual([]);
  });
});

describe("storefrontThemeRouteManifestDal.upsert", () => {
  it("writes one row per Theme and input digest, as an ISO timestamp", async () => {
    await storefrontThemeRouteManifestDal.upsert(row);
    await storefrontThemeRouteManifestDal.upsert({ ...row, themeId: "other" });
    await storefrontThemeRouteManifestDal.upsert({
      ...row,
      inputDigest: "b".repeat(64),
    });
    expect(rows().map((r) => [r.theme_id, r.input_digest])).toEqual([
      ["other", "a".repeat(64)],
      ["theme", "a".repeat(64)],
      ["theme", "b".repeat(64)],
    ]);
    expect(rows()[0]).toMatchObject({
      framework: "tanstack-start",
      generator_version: "1.167.21",
      manifest_json: row.manifestJson,
    });
    expect(new Date(rows()[0]!.created_at!).toISOString()).toBe(
      rows()[0]!.created_at,
    );
  });

  it("replaces the manifest of the same key with the later capture", async () => {
    await storefrontThemeRouteManifestDal.upsert(row);
    await storefrontThemeRouteManifestDal.upsert({
      ...row,
      manifestJson: '{"later":true}',
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.manifest_json).toBe('{"later":true}');
  });

  it("refuses a manifest larger than the route manifest cap", async () => {
    await expect(
      storefrontThemeRouteManifestDal.upsert({
        ...row,
        manifestJson: "x".repeat(256 * 1024 + 1),
      }),
    ).rejects.toThrow(/ROUTE_MANIFEST_TOO_LARGE/);
    expect(rows()).toEqual([]);
  });
});
