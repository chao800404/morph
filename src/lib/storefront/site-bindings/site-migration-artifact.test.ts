// @vitest-environment node
import { describe, expect, it } from "vitest";
import { siteMigrationArtifactFiles } from "./site-migration-artifact";
import {
  isIgnoredThemeProjectFile,
  refuseThemeWorkspacePath,
} from "../compiler/theme-workspace-path";
import { isPreviewSyncSkippedPath } from "../service/preview-file-sync";

const declaration = (bindings: unknown[]) => ({ bindings, secrets: [], ignoredRoutingKeys: [] });

const SOURCES = [
  { path: "migrations/0002_inquiry.sql", content: "CREATE TABLE inquiry (id TEXT);" },
  { path: "migrations/0001_auth.sql", content: "CREATE TABLE users (id TEXT);" },
  { path: "migrations/notes.md", content: "not sql" },
  { path: "migrations/nested/0003.sql", content: "nested" },
  { path: "db/0001_other.sql", content: "elsewhere" },
];

describe("the site's D1 migrations stored with a build", () => {
  it("copies the one D1 binding's files, in order, under site-migrations/", async () => {
    expect(
      await siteMigrationArtifactFiles(
        declaration([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]),
        SOURCES,
      ),
    ).toEqual([
      { path: "site-migrations/0001_auth.sql", content: "CREATE TABLE users (id TEXT);" },
      { path: "site-migrations/0002_inquiry.sql", content: "CREATE TABLE inquiry (id TEXT);" },
    ]);
  });

  it("reads the directory the binding names", async () => {
    expect(
      await siteMigrationArtifactFiles(
        declaration([{ name: "AUTH_DB", type: "d1", migrationsDir: "db" }]),
        SOURCES,
      ),
    ).toEqual([{ path: "site-migrations/0001_other.sql", content: "elsewhere" }]);
  });

  it("stores nothing without one D1 target or with an unreadable declaration", async () => {
    expect(await siteMigrationArtifactFiles(undefined, SOURCES)).toEqual([]);
    expect(await siteMigrationArtifactFiles({ bindings: "x" }, SOURCES)).toEqual([]);
    expect(await siteMigrationArtifactFiles(declaration([{ name: "U", type: "r2" }]), SOURCES)).toEqual([]);
    expect(
      await siteMigrationArtifactFiles(
        declaration([
          { name: "A", type: "d1", migrationsDir: null },
          { name: "B", type: "d1", migrationsDir: null },
        ]),
        SOURCES,
      ),
    ).toEqual([]);
  });

  it("stores nothing when a file would be refused at publish (publish names it)", async () => {
    expect(
      await siteMigrationArtifactFiles(
        declaration([{ name: "AUTH_DB", type: "d1", migrationsDir: null }]),
        [{ path: "migrations/bad name.sql", content: "x" }],
      ),
    ).toEqual([]);
  });
});

describe("a Theme's root migrations/ directory (守拙: migrations/0001_auth.sql, 0002_inquiry.sql)", () => {
  it.each(["migrations/0001_auth.sql", "migrations/0002_inquiry.sql", "db/migrations/0001_x.sql"])(
    "%s is a Theme file every workspace keeps",
    (path) => {
      expect(refuseThemeWorkspacePath(path)).toBeNull();
      expect(refuseThemeWorkspacePath(path, { ownStartConfig: true })).toBeNull();
      expect(isIgnoredThemeProjectFile(path)).toBe(false);
      expect(isPreviewSyncSkippedPath(path)).toBe(false);
    },
  );
});
