import Database from "better-sqlite3";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontThemeBuildDal } from "./storefront-theme-build.dal";

vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      domain text,
      status text NOT NULL,
      active_theme_id text,
      preferences text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
      release_generation integer DEFAULT 1 NOT NULL,
      framework text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_files (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      path text NOT NULL,
      content text NOT NULL,
      mime_type text,
      is_entry integer DEFAULT 0,
      version integer DEFAULT 1,
      last_write_attempt_id text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text,
      encoding text DEFAULT 'utf8' NOT NULL,
      blob_digest text,
      size_bytes integer
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      revision_number integer NOT NULL,
      source_generation integer,
      message text,
      source text,
      snapshot text NOT NULL,
      source_manifest text,
      source_index text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_builds (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      source_revision_id text NOT NULL,
      status text DEFAULT 'queued' NOT NULL,
      input_hash text,
      compiler_id text,
      compiler_version text,
      framework text,
      input_hash_format integer,
      toolchain_id text,
      dependencies_json text,
      content_publication_id text,
      content_dependency text,
      route_manifest_json text,
      route_manifest_digest text,
      artifact_prefix text,
      manifest_json text,
      diagnostics_json text,
      error_message text,
      started_at text,
      completed_at text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
  `);

  const db = drizzle(sqlite, { schema: storefrontSchema });
  vi.mocked(getDb).mockResolvedValue(db as any);
});

afterEach(() => {
  sqlite.close();
});

describe("Theme Build Domain DAL (Phase 4B-1)", () => {
  const seedStorefront = (storefrontId = "storefront-a") => {
    sqlite
      .prepare(
        "INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(storefrontId, `channel-${storefrontId}`, "Test Store", "draft", new Date().toISOString(), new Date().toISOString());
  };

  const seedTheme = (storefrontId = "storefront-a", themeId = "theme-a") => {
    sqlite
      .prepare(
        "INSERT INTO storefront_themes (id, storefront_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(themeId, storefrontId, "Main Theme", "draft", new Date().toISOString(), new Date().toISOString());
  };

  const seedRevision = (
    storefrontId = "storefront-a",
    themeId = "theme-a",
    revisionId = "rev-100",
    revisionNumber = 1,
  ) => {
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, message, source, snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        revisionId,
        storefrontId,
        themeId,
        revisionNumber,
        "Snapshot",
        "manual",
        JSON.stringify([{ path: "src/styles/global.css", content: ".text-48px { font-size: 48px; }", mimeType: "text/css", isEntry: false }]),
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  function seedContentPublication() {
    seedStorefront();
    seedTheme();
    seedRevision();
    sqlite.exec(`
      CREATE TABLE storefront_content_publications (
        id text PRIMARY KEY, storefront_id text, created_by text,
        created_at text, updated_at text, deleted_at text, metadata text
      );
      CREATE TABLE storefront_content_publication_items (
        id text PRIMARY KEY, publication_id text, item_type text,
        content_id text, revision_id text, metadata text,
        created_at text, updated_at text, deleted_at text
      );
      CREATE TABLE storefront_theme_templates (
        id text PRIMARY KEY, theme_id text, type text, deleted_at text
      );
      CREATE TABLE storefront_theme_template_revisions (
        id text PRIMARY KEY, template_id text, document text
      );
      INSERT INTO storefront_content_publications VALUES ('publication-a', 'storefront-a', NULL, 'now', 'now', NULL, NULL);
      INSERT INTO storefront_content_publication_items VALUES ('item-a', 'publication-a', 'template', 'home', 'home-live', NULL, 'now', 'now', NULL);
      INSERT INTO storefront_theme_templates VALUES ('home', 'theme-a', 'index', NULL);
      INSERT INTO storefront_theme_template_revisions VALUES ('home-live', 'home', '{"version":1,"sections":[],"renderPolicy":{"mode":"ssr"}}');
      INSERT INTO storefront_theme_template_revisions VALUES ('home-draft', 'home', '{"version":1,"sections":[],"renderPolicy":{"mode":"ssg"}}');
    `);
  }

  describe("Build content publication binding", () => {
    it("persists the sealed publication ID and reads its revision, not a newer draft", async () => {
      seedContentPublication();
      const created = await storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
        sourceRevisionId: "rev-100", contentPublicationId: "publication-a",
      });
      expect(created.contentPublicationId).toBe("publication-a");
      const stored = await storefrontThemeBuildDal.getBuild("storefront-a", "theme-a", created.id);
      expect(stored?.contentPublicationId).toBe("publication-a");
      const snapshot = await storefrontThemeBuildDal.readBuildContentSnapshot({ storefrontId: "storefront-a", themeId: "theme-a", contentPublicationId: stored?.contentPublicationId });
      expect(snapshot?.documents[0]?.item.revisionId).toBe("home-live");
      expect(snapshot?.documents[0]?.document.renderPolicy).toEqual({ mode: "ssr" });
    });

    it.each(["missing", "deleted", "storefront", "theme", "revision"])("rejects %s content before inserting a build", async (kind) => {
      seedContentPublication();
      if (kind === "deleted") sqlite.exec("UPDATE storefront_content_publications SET deleted_at = 'deleted'");
      if (kind === "storefront") sqlite.exec("UPDATE storefront_content_publications SET storefront_id = 'storefront-b'");
      if (kind === "theme") sqlite.exec("UPDATE storefront_theme_templates SET theme_id = 'theme-b'");
      if (kind === "revision") sqlite.exec("DELETE FROM storefront_theme_template_revisions WHERE id = 'home-live'");
      await expect(storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
        sourceRevisionId: "rev-100", contentPublicationId: kind === "missing" ? "missing" : "publication-a",
      })).rejects.toThrow("CONTENT_PUBLICATION_INVALID");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM storefront_theme_builds").get()).toEqual({ count: 0 });
    });

    it("leaves legacy source-only builds unbound without querying publication tables", async () => {
      seedStorefront(); seedTheme(); seedRevision();
      const created = await storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", { sourceRevisionId: "rev-100" });
      expect(created.contentPublicationId).toBeNull();
      expect(await storefrontThemeBuildDal.readBuildContentSnapshot({ storefrontId: "storefront-a", themeId: "theme-a" })).toBeUndefined();
    });
  });

  describe("Build Creation & Ownership Validation", () => {
    it("successfully creates a build permanently bound to requested sourceRevisionId in queued status", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        {
          sourceRevisionId: "rev-100",
          createdBy: "user-1",
        },
      );

      expect(build.id).toBeDefined();
      expect(build.storefrontId).toBe("storefront-a");
      expect(build.themeId).toBe("theme-a");
      expect(build.sourceRevisionId).toBe("rev-100");
      expect(build.status).toBe("queued");
      expect(build.createdBy).toBe("user-1");
      expect(build.startedAt).toBeNull();
      expect(build.completedAt).toBeNull();
    });

    it("rejects build creation if sourceRevisionId does not exist", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");

      await expect(
        storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
          sourceRevisionId: "non-existent-rev",
        }),
      ).rejects.toThrow(/Theme source revision not found/);
    });

    it("rejects build creation for cross-storefront revision reference", async () => {
      // Storefront A & Storefront B
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");

      seedStorefront("storefront-b");
      seedTheme("storefront-b", "theme-b");
      seedRevision("storefront-b", "theme-b", "rev-b-100", 1);

      // Attempting to create build for Storefront A using Storefront B's revision
      await expect(
        storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
          sourceRevisionId: "rev-b-100",
        }),
      ).rejects.toThrow(/Theme source revision not found or does not belong to specified storefront/);
    });

    it("rejects build creation for cross-theme revision reference within same storefront", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedTheme("storefront-a", "theme-b");
      seedRevision("storefront-a", "theme-b", "rev-theme-b", 1);

      // Attempting to create build for Theme A using Theme B's revision
      await expect(
        storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
          sourceRevisionId: "rev-theme-b",
        }),
      ).rejects.toThrow(/Theme source revision not found or does not belong to specified storefront/);
    });

    it("preserves immutable sourceRevisionId binding even when working source files are later mutated", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      // 1. Create build bound to rev-100
      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        {
          sourceRevisionId: "rev-100",
        },
      );

      // 2. Working source changes and new revision rev-101 is created
      seedRevision("storefront-a", "theme-a", "rev-101", 2);

      // 3. Retrieved build record MUST still point permanently to rev-100
      const retrieved = await storefrontThemeBuildDal.getBuild(
        "storefront-a",
        "theme-a",
        build.id,
      );

      expect(retrieved?.sourceRevisionId).toBe("rev-100");
    });
  });

  describe("theme ownership against soft-deleted rows", () => {
    beforeEach(() => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);
      seedStorefront("storefront-b");
      seedTheme("storefront-b", "theme-b");
    });

    it("accepts a live theme of a live storefront", async () => {
      expect(
        await storefrontThemeBuildDal.verifyThemeOwnership("storefront-a", "theme-a"),
      ).toBe(true);
    });

    it("refuses another storefront's theme", async () => {
      expect(
        await storefrontThemeBuildDal.verifyThemeOwnership("storefront-a", "theme-b"),
      ).toBe(false);
    });

    it("refuses a soft-deleted theme", async () => {
      sqlite.exec("UPDATE storefront_themes SET deleted_at = 'deleted' WHERE id = 'theme-a'");
      expect(
        await storefrontThemeBuildDal.verifyThemeOwnership("storefront-a", "theme-a"),
      ).toBe(false);
    });

    it("refuses a live theme whose storefront is soft-deleted, and creates no build", async () => {
      sqlite.exec("UPDATE storefronts SET deleted_at = 'deleted' WHERE id = 'storefront-a'");
      expect(
        await storefrontThemeBuildDal.verifyThemeOwnership("storefront-a", "theme-a"),
      ).toBe(false);
      await expect(
        storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
          sourceRevisionId: "rev-100",
        }),
      ).rejects.toThrow("Theme not found or does not belong to storefront");
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM storefront_theme_builds").get(),
      ).toEqual({ n: 0 });
      expect(
        await storefrontThemeBuildDal.verifyThemeOwnership("storefront-b", "theme-b"),
      ).toBe(true);
    });
  });

  describe("State Machine Transition Guarantees", () => {
    it("allows valid lifecycle: queued -> building -> succeeded", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );
      expect(build.status).toBe("queued");

      // Transition 1: queued -> building with atomic identity freeze
      const building = await storefrontThemeBuildDal.markBuildStarted(
        "storefront-a",
        "theme-a",
        build.id,
        {
          inputHash: "a".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.1.17",
        },
      );
      expect(building.status).toBe("building");
      expect(building.startedAt).toBeDefined();
      expect(building.inputHash).toBe("a".repeat(64));
      expect(building.compilerId).toBe("tailwind-v4");
      expect(building.compilerVersion).toBe("4.1.17");

      // Transition 2: building -> succeeded (retains frozen inputHash and cannot alter it)
      const succeeded = await storefrontThemeBuildDal.markBuildSucceeded(
        "storefront-a",
        "theme-a",
        build.id,
        {
          artifactPrefix: "r2://artifacts/build-1",
          manifestJson: { entry: "src/index.tsx", filesCount: 1 },
        },
      );
      expect(succeeded.status).toBe("succeeded");
      expect(succeeded.completedAt).toBeDefined();
      expect(succeeded.inputHash).toBe("a".repeat(64));
      expect(succeeded.artifactPrefix).toBe("r2://artifacts/build-1");
      expect(succeeded.manifestJson).toEqual({ entry: "src/index.tsx", filesCount: 1 });
    });

    it("strictly requires valid non-empty artifactPrefix and manifestJson to transition to succeeded", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );
      await storefrontThemeBuildDal.markBuildStarted(
        "storefront-a",
        "theme-a",
        build.id,
        {
          inputHash: "a".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.1.17",
        },
      );

      // Rejects empty artifactPrefix
      await expect(
        storefrontThemeBuildDal.markBuildSucceeded(
          "storefront-a",
          "theme-a",
          build.id,
          { artifactPrefix: "", manifestJson: { entry: "src/index.tsx" } },
        ),
      ).rejects.toThrow(/CANNOT_SUCCEED_BUILD_WITHOUT_ARTIFACT/);

      // Rejects missing manifestJson
      await expect(
        storefrontThemeBuildDal.markBuildSucceeded(
          "storefront-a",
          "theme-a",
          build.id,
          { artifactPrefix: "r2://artifacts", manifestJson: null as any },
        ),
      ).rejects.toThrow(/CANNOT_SUCCEED_BUILD_WITHOUT_MANIFEST/);
    });

    it("allows valid failure lifecycle: queued -> building -> failed", async () => {

      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );

      await storefrontThemeBuildDal.markBuildStarted(
        "storefront-a",
        "theme-a",
        build.id,
        {
          inputHash: "b".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.1.17",
        },
      );

      const failed = await storefrontThemeBuildDal.markBuildFailed(
        "storefront-a",
        "theme-a",
        build.id,
        {
          errorMessage: "Vite build failed due to syntax error in Hero.tsx",
        },
      );

      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toBe(
        "Vite build failed due to syntax error in Hero.tsx",
      );
      expect(failed.completedAt).toBeDefined();
    });

    it("allows pre-runner launch orchestration failure: queued -> failed", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );

      const failed = await storefrontThemeBuildDal.markBuildFailed(
        "storefront-a",
        "theme-a",
        build.id,
        {
          errorMessage: "Runner provisioning timeout",
        },
      );

      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toBe("Runner provisioning timeout");
    });

    it("strictly disallows illegal state transitions from terminal status succeeded", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );
      await storefrontThemeBuildDal.markBuildStarted(
        "storefront-a",
        "theme-a",
        build.id,
        {
          inputHash: "c".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.1.17",
        },
      );
      await storefrontThemeBuildDal.markBuildSucceeded(
        "storefront-a",
        "theme-a",
        build.id,
        {
          artifactPrefix: "r2://artifacts/build-c",
          manifestJson: { entry: "src/index.tsx" },
        },
      );



      // succeeded -> building ❌
      await expect(
        storefrontThemeBuildDal.markBuildStarted(
          "storefront-a",
          "theme-a",
          build.id,
          {
            inputHash: "c".repeat(64),
            compilerId: "tailwind-v4",
            compilerVersion: "4.1.17",
          },
        ),
      ).rejects.toThrow(/INVALID_STATE_TRANSITION/);

      // succeeded -> failed ❌
      await expect(
        storefrontThemeBuildDal.markBuildFailed(
          "storefront-a",
          "theme-a",
          build.id,
          { errorMessage: "Cannot fail succeeded build" },
        ),
      ).rejects.toThrow(/INVALID_STATE_TRANSITION/);
    });

    it("strictly disallows illegal state transitions from terminal status failed", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-100", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-100" },
      );
      await storefrontThemeBuildDal.markBuildStarted(
        "storefront-a",
        "theme-a",
        build.id,
        {
          inputHash: "d".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.1.17",
        },
      );
      await storefrontThemeBuildDal.markBuildFailed(
        "storefront-a",
        "theme-a",
        build.id,
        { errorMessage: "Build error" },
      );

      // failed -> building ❌
      await expect(
        storefrontThemeBuildDal.markBuildStarted(
          "storefront-a",
          "theme-a",
          build.id,
          {
            inputHash: "d".repeat(64),
            compilerId: "tailwind-v4",
            compilerVersion: "4.1.17",
          },
        ),
      ).rejects.toThrow(/INVALID_STATE_TRANSITION/);

      // failed -> succeeded ❌
      await expect(
        storefrontThemeBuildDal.markBuildSucceeded(
          "storefront-a",
          "theme-a",
          build.id,
          {
            artifactPrefix: "r2://artifacts/invalid",
            manifestJson: { entry: "src/index.tsx" },
          },
        ),
      ).rejects.toThrow(/INVALID_STATE_TRANSITION/);

    });


    it("retrieves materialization source (build and revision) from DAL", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-source-1", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-source-1" },
      );

      const source =
        await storefrontThemeBuildDal.getBuildMaterializationSource(
          "storefront-a",
          "theme-a",
          build.id,
        );

      expect(source.build.id).toBe(build.id);
      expect(source.revision.id).toBe("rev-source-1");
      expect(source.revision.revisionNumber).toBe(1);
    });

    it("throws BUILD_NOT_FOUND when attempting to get materialization source for non-existent build", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");

      await expect(
        storefrontThemeBuildDal.getBuildMaterializationSource(
          "storefront-a",
          "theme-a",
          "non-existent-build",
        ),
      ).rejects.toThrow(/BUILD_NOT_FOUND/);
    });

    it("prevents identity drift on competing concurrent markBuildStarted CAS executions", async () => {
      seedStorefront("storefront-a");
      seedTheme("storefront-a", "theme-a");
      seedRevision("storefront-a", "theme-a", "rev-source-2", 1);

      const build = await storefrontThemeBuildDal.createBuild(
        "storefront-a",
        "theme-a",
        { sourceRevisionId: "rev-source-2" },
      );

      // Launch competing start calls
      const [res1, res2] = await Promise.allSettled([
        storefrontThemeBuildDal.markBuildStarted(
          "storefront-a",
          "theme-a",
          build.id,
          {
            inputHash: "1".repeat(64),
            compilerId: "tailwind-v4",
            compilerVersion: "4.1.17",
          },
        ),
        storefrontThemeBuildDal.markBuildStarted(
          "storefront-a",
          "theme-a",
          build.id,
          {
            inputHash: "2".repeat(64),
            compilerId: "tailwind-v4",
            compilerVersion: "4.2.0",
          },
        ),
      ]);

      // Exactly one succeeds, the other fails CAS transition
      const fulfilled = [res1, res2].filter((r) => r.status === "fulfilled");
      const rejected = [res1, res2].filter((r) => r.status === "rejected");

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);

      // The build record in DB must have the winner's frozen identity
      const dbBuild = await storefrontThemeBuildDal.getBuild(
        "storefront-a",
        "theme-a",
        build.id,
      );
      expect(dbBuild?.status).toBe("building");
      expect(
        dbBuild?.inputHash === "1".repeat(64) ||
          dbBuild?.inputHash === "2".repeat(64),
      ).toBe(true);
    });
  });
});

describe("Build cancellation (CAS ownership of the terminal state)", () => {
  const seedStorefront = (storefrontId = "storefront-a") => {
    sqlite
      .prepare(
        "INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(storefrontId, "sc-1", "Store", "active", "2026-01-01", "2026-01-01");
  };
  const seedTheme = (storefrontId = "storefront-a", themeId = "theme-a") => {
    sqlite
      .prepare(
        "INSERT INTO storefront_themes (id, storefront_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(themeId, storefrontId, "Theme", "draft", "2026-01-01", "2026-01-01");
  };
  const seedRevision = (
    storefrontId = "storefront-a",
    themeId = "theme-a",
    revisionId = "rev-100",
    revisionNumber = 1,
  ) => {
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, message, source, snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        revisionId,
        storefrontId,
        themeId,
        revisionNumber,
        "Snapshot",
        "manual",
        JSON.stringify([]),
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  const newBuild = async () => {
    seedStorefront("storefront-a");
    seedTheme("storefront-a", "theme-a");
    seedRevision("storefront-a", "theme-a", "rev-100", 1);
    return storefrontThemeBuildDal.createBuild("storefront-a", "theme-a", {
      sourceRevisionId: "rev-100",
    });
  };

  const startBuild = (buildId: string) =>
    storefrontThemeBuildDal.markBuildStarted("storefront-a", "theme-a", buildId, {
      inputHash: "a".repeat(64),
      compilerId: "tailwind-v4",
      compilerVersion: "4.1.17",
    });

  it("cancels a build that has not been picked up yet", async () => {
    const build = await newBuild();

    const cancelled = await storefrontThemeBuildDal.markBuildCancelled(
      "storefront-a",
      "theme-a",
      build.id,
    );

    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.completedAt).toBeTruthy();
  });

  it("cancels a build that is already running", async () => {
    const build = await newBuild();
    await startBuild(build.id);

    const cancelled = await storefrontThemeBuildDal.markBuildCancelled(
      "storefront-a",
      "theme-a",
      build.id,
    );

    expect(cancelled?.status).toBe("cancelled");
  });

  it("reports no cancellation when the build already succeeded", async () => {
    // The build won the race. Reporting this as an error would make a normal
    // outcome look like a fault.
    const build = await newBuild();
    await startBuild(build.id);
    await storefrontThemeBuildDal.markBuildSucceeded(
      "storefront-a",
      "theme-a",
      build.id,
      {
        artifactPrefix: "r2://artifacts/build-1",
        manifestJson: { entry: "src/index.tsx", filesCount: 1 },
      },
    );

    expect(
      await storefrontThemeBuildDal.markBuildCancelled(
        "storefront-a",
        "theme-a",
        build.id,
      ),
    ).toBeNull();

    const after = await storefrontThemeBuildDal.getBuild(
      "storefront-a",
      "theme-a",
      build.id,
    );
    expect(after?.status).toBe("succeeded");
  });

  it("refuses to relabel a cancelled build as failed", async () => {
    // Destroying the Sandbox is what makes the runner fail, so without this
    // guard every cancellation would immediately be overwritten as a failure.
    const build = await newBuild();
    await startBuild(build.id);
    await storefrontThemeBuildDal.markBuildCancelled(
      "storefront-a",
      "theme-a",
      build.id,
    );

    await expect(
      storefrontThemeBuildDal.markBuildFailed(
        "storefront-a",
        "theme-a",
        build.id,
        { errorMessage: "sandbox destroyed" },
      ),
    ).rejects.toThrow(/INVALID_STATE_TRANSITION/);

    const after = await storefrontThemeBuildDal.getBuild(
      "storefront-a",
      "theme-a",
      build.id,
    );
    expect(after?.status).toBe("cancelled");
  });

  it("refuses to mark a cancelled build succeeded", async () => {
    const build = await newBuild();
    await startBuild(build.id);
    await storefrontThemeBuildDal.markBuildCancelled(
      "storefront-a",
      "theme-a",
      build.id,
    );

    await expect(
      storefrontThemeBuildDal.markBuildSucceeded(
        "storefront-a",
        "theme-a",
        build.id,
        {
        artifactPrefix: "r2://artifacts/build-1",
        manifestJson: { entry: "src/index.tsx", filesCount: 1 },
      },
      ),
    ).rejects.toThrow(/INVALID_STATE_TRANSITION/);
  });

  it("stores the build's own route manifest with success, byte for byte, and NULL when there is none", async () => {
    const columns = (id: string) =>
      sqlite
        .prepare(
          "SELECT route_manifest_json, route_manifest_digest FROM storefront_theme_builds WHERE id = ?",
        )
        .get(id);
    const identity = {
      inputHash: "a".repeat(64),
      compilerId: "tailwind-v4",
      compilerVersion: "4.1.17",
    };
    const success = {
      artifactPrefix: "r2://artifacts/build-1",
      manifestJson: { entry: "src/index.tsx", filesCount: 1 },
    };
    // Key order and spacing are the container's; they are the stored bytes.
    const json = '{"schema":"morph.route-manifest/1",  "pages":[]}';

    const withManifest = await newBuild();
    await storefrontThemeBuildDal.markBuildBuilding(
      "storefront-a",
      "theme-a",
      withManifest.id,
      identity,
    );
    const succeeded = await storefrontThemeBuildDal.markBuildSucceeded(
      "storefront-a",
      "theme-a",
      withManifest.id,
      { ...success, routeManifest: { json, digest: "d".repeat(64) } },
    );
    expect(columns(withManifest.id)).toEqual({
      route_manifest_json: json,
      route_manifest_digest: "d".repeat(64),
    });
    expect(succeeded.routeManifestDigest).toBe("d".repeat(64));

    const without = await newBuild();
    await storefrontThemeBuildDal.markBuildBuilding(
      "storefront-a",
      "theme-a",
      without.id,
      identity,
    );
    const plain = await storefrontThemeBuildDal.markBuildSucceeded(
      "storefront-a",
      "theme-a",
      without.id,
      success,
    );
    expect(columns(without.id)).toEqual({
      route_manifest_json: null,
      route_manifest_digest: null,
    });
    expect(plain.routeManifestDigest).toBeNull();
  });

  it("does not cancel a build belonging to another storefront", async () => {
    const build = await newBuild();

    await expect(
      storefrontThemeBuildDal.markBuildCancelled(
        "storefront-b",
        "theme-a",
        build.id,
      ),
    ).rejects.toThrow(/not found/);
  });
});
