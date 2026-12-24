import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import {
  createDefaultStorefrontHomeDocument,
  createDefaultStorefrontLayoutDocument,
  STOREFRONT_STARTER_TEMPLATE_VERSION,
} from "../default-storefront-document";
import {
  LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE,
  STARTER_THEME_CONTENT_MODULE_SOURCE,
} from "../starter-theme-v3-files";
import { starterThemeWorkspaceFiles } from "../starter-theme-files";
import {
  STARTER_THEME_CATALOG_FILES,
  STARTER_THEME_CATALOG_UPGRADES,
} from "../starter-theme-catalog-files";
import { createSalesChannelWriteService } from "@/lib/sales-channel/service/sales-channel-write.service";
import type { salesChannelDal } from "@/lib/sales-channel/dal/sales-channel.dal";

/**
 * The Starter upgrade's metadata write against a real SQLite database: the
 * Drizzle reads and the D1 statements both run on the same in-memory file, so
 * a writer injected between the upgrade's read and its write is a real
 * interleaving, not a mocked return value.
 */

type WorkspaceFile = {
  id: string;
  path: string;
  content: string;
  version: number;
};

const hooks = vi.hoisted(() => ({
  /**
   * Runs immediately before each attempt of the upgrade record's conditional
   * UPDATE, i.e. after the upgrade read the metadata and before it writes.
   */
  beforeRecordWrite: null as null | (() => void | Promise<void>),
  recordWriteAttempts: 0,
  /**
   * Runs immediately before any write to `storefront_theme_templates`,
   * whether it goes through Drizzle or straight to D1, i.e. after the home
   * rule read the home template and before it writes.
   */
  beforeTemplateWrite: null as null | (() => void),
}));

const workspace = vi.hoisted(() => ({
  files: new Map<string, WorkspaceFile[]>(),
  generation: new Map<string, number>(),
  saveFilesBatch: vi.fn(),
  initStarterTheme: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {
    DATABASE: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          const params = Object.fromEntries(
            args.map((value, index) => [String(index + 1), value]),
          );
          return {
            run: async () => {
              if (
                sql.trim().startsWith("UPDATE storefront_themes") &&
                sql.includes("starterUpgradeRecordRevision")
              ) {
                hooks.recordWriteAttempts += 1;
                await hooks.beforeRecordWrite?.();
              }
              if (sql.trim().startsWith("UPDATE storefront_theme_templates")) {
                hooks.beforeTemplateWrite?.();
              }
              const result = sqlite.prepare(sql).run(params);
              return { meta: { changes: result.changes } };
            },
            first: async () => sqlite.prepare(sql).get(params) ?? null,
            all: async () => ({ results: sqlite.prepare(sql).all(params) }),
          };
        },
      }),
    },
  },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));
/**
 * Which planned paths count as needing the full Start preview. Null keeps the
 * real detection: since Starter 32 the current content module needs it, and
 * no other Starter file does. A list names the paths that do instead, so the
 * refusal is exercised on the real review, apply and record write; an empty
 * list stands in for a Starter none of whose files needs it (every Starter
 * before 32).
 */
const startPreview = vi.hoisted(() => ({
  requiredPaths: null as null | readonly string[],
}));
vi.mock("../starter-upgrade-start-preview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../starter-upgrade-start-preview")>();
  return {
    ...actual,
    starterPlanFilesRequiringStartPreview: (
      files: ReadonlyArray<{ path: string; content: string }>,
    ) =>
      startPreview.requiredPaths === null
        ? actual.starterPlanFilesRequiringStartPreview(files)
        : files
            .map((file) => file.path)
            .filter((path) => startPreview.requiredPaths!.includes(path))
            .sort(),
  };
});
vi.mock("./storefront-theme-file.dal", () => ({
  storefrontThemeFileDal: {
    listFiles: vi.fn(
      async (_storefrontId: string, themeId: string) =>
        workspace.files.get(themeId)?.map((file) => ({ ...file })) ?? [],
    ),
    getSourceGeneration: vi.fn(
      async (_storefrontId: string, themeId: string) =>
        workspace.generation.get(themeId) ?? null,
    ),
    initStarterTheme: workspace.initStarterTheme,
  },
}));
// Whether the store's channel has products; off unless a test turns it on.
const channel = vi.hoisted(() => ({ hasProducts: false }));
vi.mock("./store-context.dal", () => ({
  storeContextDal: {
    resolveForTheme: vi.fn(async () => ({ salesChannelId: "channel-a" })),
  },
}));
vi.mock("./store-catalog.dal", () => ({
  storeCatalogDal: {
    hasChannelProducts: vi.fn(async () => channel.hasProducts),
  },
}));
vi.mock("../storage/theme-storage.server", () => ({
  themeSourceStore: {
    saveFilesBatch: workspace.saveFilesBatch,
    listFiles: vi.fn(
      async (_storefrontId: string, themeId: string) =>
        workspace.files.get(themeId)?.map((file) => ({ ...file })) ?? [],
    ),
    getSourceGeneration: vi.fn(
      async (_storefrontId: string, themeId: string) =>
        workspace.generation.get(themeId) ?? null,
    ),
  },
}));

import {
  StarterUpgradeIncompleteError,
  STARTER_UPGRADE_RECORD_MAX_ATTEMPTS,
  storefrontDal,
} from "./storefront.dal";
import { themeSourceStore } from "../storage/theme-storage.server";

let sqlite: Database.Database;

const STOREFRONT_ID = "storefront-a";
const THEME_ID = "theme-a";
const LEGACY_VERSION = 27;
const CURRENT = STOREFRONT_STARTER_TEMPLATE_VERSION;

function legacyWorkspace(): WorkspaceFile[] {
  return starterThemeWorkspaceFiles().map((file, index) => ({
    id: `file-${index}`,
    path: file.path,
    content:
      file.path === "src/morph/content.ts"
        ? LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE
        : file.content,
    version: 3,
  }));
}

/** The upgrade has already been applied to these files. */
function upgradedWorkspace(): WorkspaceFile[] {
  return legacyWorkspace().map((file) =>
    file.path === "src/morph/content.ts"
      ? { ...file, content: STARTER_THEME_CONTENT_MODULE_SOURCE, version: 4 }
      : file,
  );
}

/**
 * Since Starter 32 every upgrade and initialisation here writes the content
 * module, which only the full Start preview runs, so it is held to a Theme
 * that records `start`. The seeded Theme records it, as one the author has
 * switched to Start does; the cases about that rule set their own runtime.
 */
function seedTheme(
  metadata: Record<string, unknown> | null,
  previewRuntime: string | null = "start",
) {
  const now = "2026-10-01T00:00:00.000Z";
  sqlite
    .prepare(
      `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, metadata, created_at, updated_at)
       VALUES (?, 'channel-a', 'Online Store', 'published', ?, '{}', ?, ?)`,
    )
    .run(STOREFRONT_ID, THEME_ID, now, now);
  sqlite
    .prepare(
      `INSERT INTO storefront_themes (id, storefront_id, name, status, metadata, preview_runtime, created_at, updated_at)
       VALUES (?, ?, 'Default', 'published', ?, ?, ?, ?)`,
    )
    .run(
      THEME_ID,
      STOREFRONT_ID,
      metadata === null ? null : JSON.stringify(metadata),
      previewRuntime,
      now,
      now,
    );
  const template = sqlite.prepare(
    `INSERT INTO storefront_theme_templates (id, theme_id, type, name, document, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  template.run(
    "home",
    THEME_ID,
    "index",
    "Default",
    JSON.stringify(createDefaultStorefrontHomeDocument()),
    now,
    now,
  );
  template.run(
    "product",
    THEME_ID,
    "product",
    "Default product",
    JSON.stringify({ version: 1, sections: [] }),
    now,
    now,
  );
  template.run(
    "layout",
    THEME_ID,
    "layout",
    "Shell",
    JSON.stringify(createDefaultStorefrontLayoutDocument()),
    now,
    now,
  );
}

/** Replaces the seeded Theme's metadata column with raw text. */
function setRawMetadata(text: string) {
  sqlite
    .prepare("UPDATE storefront_themes SET metadata = ? WHERE id = ?")
    .run(text, THEME_ID);
}

function storedRawRow() {
  return sqlite
    .prepare("SELECT metadata, updated_at FROM storefront_themes WHERE id = ?")
    .get(THEME_ID) as { metadata: string | null; updated_at: string };
}

async function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (reason: unknown) => reason,
  );
}

function storedRow(themeId = THEME_ID) {
  const row = sqlite
    .prepare(
      "SELECT metadata, updated_at FROM storefront_themes WHERE id = ?",
    )
    .get(themeId) as { metadata: string | null; updated_at: string };
  return {
    metadata: row.metadata === null ? null : JSON.parse(row.metadata),
    updatedAt: row.updated_at,
  };
}

/**
 * A writer outside the upgrade that sets one key with `json_set`, the shape
 * the manifest migration uses on this column
 * (`storefront-theme-manifest-migration.dal.ts`).
 */
function singleKeyWriter(key: string, value: unknown) {
  sqlite
    .prepare(
      `UPDATE storefront_themes
       SET metadata = json_set(COALESCE(metadata, '{}'), ?, json(?))
       WHERE id = ?`,
    )
    .run(`$.${key}`, JSON.stringify(value), THEME_ID);
}

/**
 * Another record writer: advances the record revision and sets the version it
 * chose, as a concurrent upgrade (or a later same-version record update)
 * would. Applies to every Theme row, so it also reaches a Theme created
 * during the test.
 */
function competingRecordWrite(version: number) {
  sqlite
    .prepare(
      `UPDATE storefront_themes
       SET metadata = json_set(
             COALESCE(metadata, '{}'),
             '$.starterTemplateVersion', ?,
             '$.starterUpgradeRecordRevision',
             COALESCE(json_extract(metadata, '$.starterUpgradeRecordRevision'), 0) + 1
           ),
           updated_at = ?`,
    )
    .run(version, `competitor-${hooks.recordWriteAttempts}`);
}

function openEditor() {
  return storefrontDal.ensureStoredStarterPreview({
    storefrontId: STOREFRONT_ID,
    themeId: THEME_ID,
    createdBy: "user-a",
  });
}

/**
 * The author reviews the upgrade and applies exactly that review. True when
 * it was applied; the record write is the same one either way.
 */
async function applyReviewed() {
  const reviewed = await storefrontDal.reviewStarterUpgrade({
    storefrontId: STOREFRONT_ID,
    themeId: THEME_ID,
  });
  if (!reviewed) throw new Error("no review");
  const applied = await storefrontDal.applyReviewedStarterUpgrade({
    storefrontId: STOREFRONT_ID,
    themeId: THEME_ID,
    createdBy: "user-a",
    expectedSourceGeneration: reviewed.sourceGeneration,
    starterDigest: reviewed.review.digest,
  });
  return applied.status === "applied";
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      domain text,
      status text DEFAULT 'draft' NOT NULL,
      active_theme_id text,
      active_release_id text,
      deployment_lease_owner text,
      deployment_lease_expires_at integer,
      deployment_lease_phase text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      name text NOT NULL,
      status text DEFAULT 'draft' NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
      release_generation integer DEFAULT 1 NOT NULL,
      framework text,
      preview_runtime text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY NOT NULL,
      theme_id text NOT NULL,
      type text NOT NULL,
      name text NOT NULL,
      route_path text,
      document text NOT NULL,
      draft_revision_id text,
      published_revision_id text,
      draft_generation integer DEFAULT 1 NOT NULL,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    -- Read by the upgrade's content migration, which reads each template's
    -- Document from its draft revision as the editor does.
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY NOT NULL,
      template_id text NOT NULL,
      version integer NOT NULL,
      document text NOT NULL,
      created_by text,
      created_at text NOT NULL,
      published_at text
    );
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, {
      schema: storefrontSchema,
      // Drizzle logs each statement just before it runs it, which is where a
      // writer between a read and a Drizzle template update has to land.
      logger: {
        logQuery(query: string) {
          if (/^update "storefront_theme_templates"/i.test(query.trim())) {
            hooks.beforeTemplateWrite?.();
          }
        },
      },
    }) as never,
  );
  hooks.beforeRecordWrite = null;
  hooks.recordWriteAttempts = 0;
  hooks.beforeTemplateWrite = null;
  channel.hasProducts = false;
  startPreview.requiredPaths = null;
  workspace.files.clear();
  workspace.generation.clear();
  workspace.saveFilesBatch.mockReset();
  workspace.initStarterTheme.mockReset();
  // The source store's save with its OCC: a stale generation is refused.
  workspace.saveFilesBatch.mockImplementation(
    async (
      _storefrontId: string,
      themeId: string,
      files: { path: string; content: string }[],
      options: { expectedSourceGeneration: number },
    ) => {
      const generation = workspace.generation.get(themeId);
      if (generation !== options.expectedSourceGeneration) {
        throw new Error("CONFLICT_SOURCE_GENERATION");
      }
      const next = (workspace.files.get(themeId) ?? []).map((file) => {
        const write = files.find((candidate) => candidate.path === file.path);
        return write
          ? { ...file, content: write.content, version: file.version + 1 }
          : file;
      });
      workspace.files.set(themeId, next);
      workspace.generation.set(themeId, generation + 1);
      return [];
    },
  );
  workspace.initStarterTheme.mockImplementation(
    async (_storefrontId: string, themeId: string) => {
      workspace.files.set(themeId, upgradedWorkspace());
      workspace.generation.set(themeId, 1);
      return [];
    },
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

describe("the Starter upgrade record write", () => {
  it("keeps a key another writer sets between the upgrade's read and its write", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION, unrelated: "kept" });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      singleKeyWriter("legacyManifestArchive", { version: 1 });
    };

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
      unrelated: "kept",
      legacyManifestArchive: { version: 1 },
    });
  });

  it("lets the second of two concurrent upgrades see the first one's version instead of writing its own", async () => {
    // Files already upgraded, so both runs plan nothing and go straight to
    // the record write: the path with no file OCC in front of it.
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = async () => {
      // The first run has read revision 0 and is about to write; the second
      // runs to completion in that window.
      hooks.beforeRecordWrite = null;
      await expect(applyReviewed()).resolves.toBe(true);
    };

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      // One write, the second run's. The first run's attempt matched no row
      // and, finding the version already current, did not write again.
      starterUpgradeRecordRevision: 1,
    });
    expect(hooks.recordWriteAttempts).toBe(2);
  });

  it("retries on the fresh revision when another record write kept the version below the target", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      // Same version, new revision: a version-based condition could not see
      // this write; the revision condition does.
      competingRecordWrite(LEGACY_VERSION);
    };

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 2,
    });
    expect(hooks.recordWriteAttempts).toBe(2);
  });

  it("never lowers a version another writer advanced past the target", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      competingRecordWrite(CURRENT + 5);
    };

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT + 5,
      starterUpgradeRecordRevision: 1,
    });
  });

  it("does not rewrite a version that is already above the target on store initialization", async () => {
    seedTheme({
      starterTemplateVersion: CURRENT + 1,
      starterUpgradeRecordRevision: 4,
    });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const before = storedRow();

    await storefrontDal.ensureDefault("channel-a");

    expect(storedRow()).toEqual(before);
    expect(hooks.recordWriteAttempts).toBe(0);
  });

  it("applies the revision condition to a same-version record write once the version is current", async () => {
    seedTheme({
      starterTemplateVersion: LEGACY_VERSION,
      starterUpgradeRecordRevision: 3,
    });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      // The version reaches the target with no change of version afterwards
      // that a version condition could key on.
      competingRecordWrite(CURRENT);
      competingRecordWrite(CURRENT);
    };

    await expect(applyReviewed()).resolves.toBe(true);

    // The upgrade read revision 3; the stored record is at 5. Its write
    // matched nothing, and the record is exactly the other writer's.
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 5,
    });
    expect(storedRow().updatedAt).toBe("competitor-1");
    expect(hooks.recordWriteAttempts).toBe(1);
  });

  it("reads legacy metadata with no revision as revision 0", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION, unrelated: "kept" });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
      unrelated: "kept",
    });
    expect(hooks.recordWriteAttempts).toBe(1);
  });

  it("records the version on a Theme whose metadata column is NULL", async () => {
    seedTheme(null);
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });
});

describe("when every record write loses its revision condition", () => {
  // Forced exhaustion: another writer advances the revision before each of
  // this run's attempts and keeps the version below the target, so the
  // condition never holds.
  let competitorMetadata: unknown;
  let competitorUpdatedAt: string;
  beforeEach(() => {
    hooks.beforeRecordWrite = () => {
      competingRecordWrite(LEGACY_VERSION);
      // Snapshot of the seeded Theme, when the test seeded one.
      const seeded = sqlite
        .prepare("SELECT id FROM storefront_themes WHERE id = ?")
        .get(THEME_ID);
      if (seeded) {
        const row = storedRow();
        competitorMetadata = row.metadata;
        competitorUpdatedAt = row.updatedAt;
      }
    };
  });

  it("reports partial completion, writes no metadata and leaves the version where it was", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION, unrelated: "kept" });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    const error = await applyReviewed().then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
    expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
      status: "partial",
      reason: "record-revision-conflict",
      filesSaved: true,
      attempts: STARTER_UPGRADE_RECORD_MAX_ATTEMPTS,
    });
    expect((error as Error).message).toMatch(/only partly completed/);
    expect(hooks.recordWriteAttempts).toBe(STARTER_UPGRADE_RECORD_MAX_ATTEMPTS);
    // Nothing this run wrote: the row is exactly what the other writer left.
    expect(storedRow().metadata).toEqual(competitorMetadata);
    expect(storedRow().updatedAt).toBe(competitorUpdatedAt);
    // Neither advanced nor lowered.
    expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
    expect(storedRow().metadata.unrelated).toBe("kept");
    // The files were upgraded before the record write.
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(
      workspace.files
        .get(THEME_ID)!
        .find((file) => file.path === "src/morph/content.ts")!.content,
    ).toBe(STARTER_THEME_CONTENT_MODULE_SOURCE);
    expect(console.error).toHaveBeenCalledWith(
      "Starter upgrade record not saved:",
      expect.stringContaining('"status":"partial"'),
    );
  });

  it("is not reported as success by an applied upgrade", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).rejects.toThrow(
      StarterUpgradeIncompleteError,
    );
    expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
  });

  it("is not reported as success by sales channel creation", async () => {
    const channels = {
      findByName: vi.fn(async () => null),
      create: vi.fn(async () => undefined),
      softDelete: vi.fn(async () => undefined),
    } as unknown as typeof salesChannelDal;
    const service = createSalesChannelWriteService({
      channels,
      storefronts: storefrontDal,
      createId: () => "channel-new",
    });

    const result = await service.create({
      name: "Second store",
      type: "storefront",
    });

    expect(result).toMatchObject({
      success: false,
      error: "CREATE_FAILED",
      // The new Theme's Starter files were written before the record.
      message: expect.stringMatching(/only partly completed/),
    });
    expect(channels.softDelete).toHaveBeenCalledWith(["channel-new"]);
  });
});

describe("a restart between the file save and the record write", () => {
  function crashOnFirstRecordWrite() {
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      throw new Error("process stopped");
    };
  }

  /**
   * The apply that stopped at the record step. It used to let the raw error
   * escape, which told no caller that the files had already been saved; it is
   * now the incomplete-upgrade error, with the raw error as its cause.
   */
  async function expectStoppedAfterFiles(promise: Promise<unknown>) {
    const stopped = await rejection(promise);
    expect(stopped).toBeInstanceOf(StarterUpgradeIncompleteError);
    expect((stopped as StarterUpgradeIncompleteError).outcome).toMatchObject({
      status: "partial",
      reason: "record-write-failed",
      filesSaved: true,
    });
    expect(((stopped as Error).cause as Error).message).toBe("process stopped");
  }

  it("re-plans on the next review, writes no file twice and then records the version", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    crashOnFirstRecordWrite();

    await expectStoppedAfterFiles(applyReviewed());
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: LEGACY_VERSION,
    });

    // Next review: still on the old version, so the plan is made again from
    // the already-upgraded files and finds nothing to write.
    await expect(applyReviewed()).resolves.toBe(true);
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });

    // And applying again writes nothing: no file, no record.
    await expect(applyReviewed()).resolves.toBe(true);
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(hooks.recordWriteAttempts).toBe(2);
  });

  it("KNOWN LIMIT: nothing writes the stopped run's record once another writer advances the version", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    crashOnFirstRecordWrite();

    await expectStoppedAfterFiles(applyReviewed());
    // Before the next load, another writer brings the version to current.
    competingRecordWrite(CURRENT);
    const afterOtherWriter = storedRow();

    await expect(applyReviewed()).resolves.toBe(true);

    // This is the known limit, asserted so it cannot be mistaken for a
    // guarantee: the next load sees a current version and does not run the
    // record write, so the stopped run's own record is never written by anything.
    // There is no recovery mechanism for it. Today the record holds only the
    // version, which the other writer set; anything the record later carries
    // per run would be lost here. The same holds whenever a run ends in
    // `already-current` because someone else wrote the version, including a
    // different code version (older or newer than this one): this run's own
    // record is dropped, not merged.
    expect(storedRow()).toEqual(afterOtherWriter);
    expect(hooks.recordWriteAttempts).toBe(1);
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
  });

  describe("on a Starter whose files need the full Start preview", () => {
    // The fault the version record has on its own: the file batch commits
    // (under its `start` guard) and the record, a separate write after it,
    // fails. D1 rolls back only within one batch, and the record cannot join
    // the source store's batch (see the handoff, §10), so the unfinished
    // state has to be visible and the re-apply has to be idempotent.
    const CONTENT_MODULE = "src/morph/content.ts";
    const AUTHORS_MODULE = `${STARTER_THEME_CONTENT_MODULE_SOURCE}\n// the author's draft\n`;
    const AUTHORS_HOME = {
      version: 1,
      sections: [
        {
          id: "author-banner",
          type: "hero",
          enabled: true,
          props: { heading: "The author's own draft" },
        },
      ],
    };

    beforeEach(() => {
      startPreview.requiredPaths = [CONTENT_MODULE];
    });

    function seedStartTheme() {
      seedTheme({ starterTemplateVersion: LEGACY_VERSION });
      sqlite
        .prepare(
          "UPDATE storefront_themes SET preview_runtime = 'start' WHERE id = ?",
        )
        .run(THEME_ID);
      workspace.files.set(THEME_ID, legacyWorkspace());
      workspace.generation.set(THEME_ID, 5);
    }

    function failFirstRecordWrite() {
      hooks.beforeRecordWrite = () => {
        hooks.beforeRecordWrite = null;
        throw new Error("D1_ERROR: the record write failed");
      };
    }

    const reviewNow = async () =>
      (await storefrontDal.reviewStarterUpgrade({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
      }))!;

    function storedHomeDocument() {
      const row = sqlite
        .prepare(
          "SELECT document FROM storefront_theme_templates WHERE id = 'home'",
        )
        .get() as { document: string };
      return JSON.parse(row.document) as unknown;
    }

    it("names the files as saved and the record as not, and the review shows what is left", async () => {
      seedStartTheme();
      failFirstRecordWrite();
      const first = await reviewNow();
      expect(first.review.changes.map((change) => change.path)).toEqual([
        CONTENT_MODULE,
      ]);

      const failed = await rejection(
        storefrontDal.applyReviewedStarterUpgrade({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
          createdBy: "user-a",
          expectedSourceGeneration: first.sourceGeneration,
          starterDigest: first.review.digest,
        }),
      );

      // The batch committed under its `start` guard; the record did not.
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(workspace.saveFilesBatch).toHaveBeenCalledWith(
        STOREFRONT_ID,
        THEME_ID,
        first.review.plan.files,
        expect.objectContaining({ requirePreviewRuntime: "start" }),
      );
      expect(failed).toBeInstanceOf(StarterUpgradeIncompleteError);
      expect((failed as StarterUpgradeIncompleteError).outcome).toEqual({
        status: "partial",
        reason: "record-write-failed",
        filesSaved: true,
        attempts: 1,
      });
      expect((failed as Error).message).toMatch(
        /files were upgraded, but the upgrade record was not saved/,
      );
      expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);

      // What the author sees: the notice still offers the upgrade, and the
      // review has no file left to change, only the version to record.
      await expect(
        storefrontDal.readStarterUpgradeStatus({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
        }),
      ).resolves.toMatchObject({
        versionState: "available",
        storedVersion: LEGACY_VERSION,
        currentVersion: CURRENT,
      });
      const after = await reviewNow();
      expect(after).toMatchObject({
        versionState: "available",
        storedVersion: LEGACY_VERSION,
        sourceGeneration: 6,
        startPreview: { satisfied: true, paths: [] },
      });
      expect(after.review.applies).toBe(true);
      expect(after.review.changes).toEqual([]);
    });

    it("re-applied, writes no file twice and keeps what the author changed in between", async () => {
      seedStartTheme();
      failFirstRecordWrite();
      expect(await rejection(applyReviewed())).toBeInstanceOf(Error);
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);

      // Between the failed apply and the next review, the author edits the
      // module the upgrade wrote and the home Document's draft.
      workspace.files.set(
        THEME_ID,
        workspace.files.get(THEME_ID)!.map((file) =>
          file.path === CONTENT_MODULE
            ? { ...file, content: AUTHORS_MODULE, version: file.version + 1 }
            : file,
        ),
      );
      workspace.generation.set(THEME_ID, 7);
      sqlite
        .prepare(
          `UPDATE storefront_theme_templates
           SET document = ?, draft_generation = draft_generation + 1,
               updated_at = 'author-draft'
           WHERE id = 'home'`,
        )
        .run(JSON.stringify(AUTHORS_HOME));

      const reviewed = await reviewNow();
      // The author's module is kept, not planned again.
      expect(reviewed.review.changes).toEqual([]);
      expect(reviewed.review.kept.map((item) => item.path)).toContain(
        CONTENT_MODULE,
      );

      await expect(
        storefrontDal.applyReviewedStarterUpgrade({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
          createdBy: "user-a",
          expectedSourceGeneration: reviewed.sourceGeneration,
          starterDigest: reviewed.review.digest,
        }),
      ).resolves.toMatchObject({
        status: "applied",
        filesSaved: false,
        sourceGeneration: 7,
        versionRecorded: true,
      });

      // No second batch; the author's module and draft are as they left them.
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(
        workspace.files
          .get(THEME_ID)!
          .find((file) => file.path === CONTENT_MODULE)!.content,
      ).toBe(AUTHORS_MODULE);
      expect(storedHomeDocument()).toEqual(AUTHORS_HOME);
      expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    });

    it("refuses the failed apply sent again, writing nothing", async () => {
      seedStartTheme();
      failFirstRecordWrite();
      const first = await reviewNow();
      const send = () =>
        storefrontDal.applyReviewedStarterUpgrade({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
          createdBy: "user-a",
          expectedSourceGeneration: first.sourceGeneration,
          starterDigest: first.review.digest,
        });
      await rejection(send());
      const afterFailure = storedRawRow();

      // The same request again (a retry, a second click): the batch moved
      // the generation, so it is stale and nothing is written twice.
      await expect(send()).resolves.toEqual({
        status: "stale",
        sourceGeneration: 6,
      });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(storedRawRow()).toEqual(afterFailure);
    });
  });
});

// Classification of stored metadata, case by case.
//
// Legitimate (loading works, existing compatibility rules apply): SQL NULL,
// `{}`, a missing `starterTemplateVersion`, a missing or JSON-null revision.
// See "legitimately unset metadata" below.
//
// Anomalous (the data is kept, the record write is refused, the run reports
// partial with its own reason, and loading fails until the data is fixed by
// hand): JSON `null` text, an array, a string, a number, malformed JSON text,
// and a revision that is a string, a fraction, negative or a boolean.
describe("legitimately unset metadata", () => {
  it("records the version for a SQL NULL column when the author applies the upgrade", async () => {
    seedTheme(null);
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });

  it("records the version for `{}` when the author applies the upgrade", async () => {
    seedTheme({});
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });

  it("records the version and keeps other keys when only the version key is missing once the author applies the upgrade", async () => {
    seedTheme({ unrelated: "kept" });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
      unrelated: "kept",
    });
  });

  it.each([
    ["SQL NULL", null],
    ["{}", {}],
    ["no version key", { unrelated: "kept" }],
  ])(
    "skips the editor-load upgrade, as before, for %s",
    async (_label, metadata) => {
      seedTheme(metadata);
      workspace.files.set(THEME_ID, legacyWorkspace());
      workspace.generation.set(THEME_ID, 5);
      const before = storedRawRow();

      // No version to upgrade from: the editor load does not run the upgrade.
      await expect(openEditor()).resolves.toBe(false);
      expect(storedRawRow()).toEqual(before);
      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
      expect(hooks.recordWriteAttempts).toBe(0);
    },
  );

  it("reads a JSON-null revision as 0 and records", async () => {
    seedTheme({
      starterTemplateVersion: LEGACY_VERSION,
      starterUpgradeRecordRevision: null,
    });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });
});

describe("metadata the record cannot be written into", () => {
  // `json_set` on non-object JSON stores nothing but still reports a changed
  // row, which used to read as `recorded`.
  it.each([
    ["JSON null", "null"],
    ["an array", "[]"],
    ["a string", '"starter"'],
    ["a number", "5"],
  ])(
    "ends in partial, never recorded, when the column holds %s",
    async (_label, raw) => {
      seedTheme({});
      setRawMetadata(raw);
      workspace.files.set(THEME_ID, upgradedWorkspace());
      workspace.generation.set(THEME_ID, 5);
      const before = storedRawRow();

      const error = await rejection(applyReviewed());

      expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
      expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
        status: "partial",
        reason: "non-object-metadata",
        filesSaved: false,
        attempts: 1,
      });
      expect(storedRawRow()).toEqual(before);
      expect(hooks.recordWriteAttempts).toBe(1);

      // Applying keeps failing, with the data untouched, until it is fixed by
      // hand; nothing clears or rewrites it.
      await expect(applyReviewed()).rejects.toThrow(
        StarterUpgradeIncompleteError,
      );
      expect(storedRawRow()).toEqual(before);
      setRawMetadata("{}");
      await expect(applyReviewed()).resolves.toBe(true);
    },
  );

  it("ends in partial when the metadata stops being an object between the read and the write", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      setRawMetadata("[]");
    };

    const error = await rejection(applyReviewed());

    expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
      status: "partial",
      reason: "non-object-metadata",
      filesSaved: true,
      attempts: 1,
    });
    expect(storedRawRow().metadata).toBe("[]");
  });

  it("refuses malformed JSON text at the first read, before any file or metadata write", async () => {
    // Explicit, not partial: the Drizzle read of the JSON column throws before
    // the upgrade decides anything, so nothing was saved.
    seedTheme({});
    setRawMetadata("{not json");
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(openEditor()).rejects.toThrow(SyntaxError);
    await expect(applyReviewed()).rejects.toThrow(SyntaxError);
    await expect(storefrontDal.ensureDefault("channel-a")).rejects.toThrow(
      SyntaxError,
    );

    expect(storedRawRow().metadata).toBe("{not json");
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(hooks.recordWriteAttempts).toBe(0);

    // And on the next load, until the text is fixed by hand.
    await expect(openEditor()).rejects.toThrow(SyntaxError);
    expect(storedRawRow().metadata).toBe("{not json");
  });

  it("throws after the file save when the metadata turns malformed before the upgrade's metadata read", async () => {
    // Fails closed: the files are saved, no metadata is written, and the
    // error reaches the caller. Since the file batch committed, it reaches it
    // named as an upgrade whose files landed without the record
    // (StarterUpgradeIncompleteError, record-write-failed), the parse error
    // as its cause; it used to surface as the bare SyntaxError, which left
    // the caller unable to tell the files had been written.
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const save = workspace.saveFilesBatch.getMockImplementation()!;
    workspace.saveFilesBatch.mockImplementationOnce(async (...args) => {
      const result = await save(...args);
      setRawMetadata("{not json");
      return result;
    });

    const error = await applyReviewed().then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
    expect((error as StarterUpgradeIncompleteError).outcome).toMatchObject({
      status: "partial",
      reason: "record-write-failed",
      filesSaved: true,
    });
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);

    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(storedRawRow().metadata).toBe("{not json");
    expect(hooks.recordWriteAttempts).toBe(0);
  });

  // This test pins that the record write does not raise on malformed text. It
  // cannot pin the CASE nesting over an AND chain: the SQLite build used here
  // happens to short-circuit AND too, so both pass. The nesting stays because
  // only CASE's lazy evaluation is documented.
  it("ends in partial when the metadata turns into malformed JSON between the read and the write", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      setRawMetadata("{not json");
    };

    const error = await rejection(applyReviewed());

    expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
    expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
      status: "partial",
      reason: "malformed-metadata",
      filesSaved: true,
      attempts: 1,
    });
    expect(storedRawRow().metadata).toBe("{not json");
  });
});

describe("a record revision the upgrade cannot read", () => {
  // The lockout itself is deliberate and unchanged: until the stored value is
  // corrected in the database, every load ends in partial.
  it.each([
    ["a string", "1"],
    ["a fraction", 1.5],
    ["a negative number", -1],
    ["JSON true", true],
    ["JSON false", false],
  ])(
    "ends in partial before any record write when the stored revision is %s",
    async (_label, revision) => {
      seedTheme({
        starterTemplateVersion: LEGACY_VERSION,
        starterUpgradeRecordRevision: revision,
      });
      workspace.files.set(THEME_ID, legacyWorkspace());
      workspace.generation.set(THEME_ID, 5);
      const before = storedRawRow();

      const error = await rejection(applyReviewed());

      expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
      expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
        status: "partial",
        reason: "unreadable-record-revision",
        filesSaved: true,
        attempts: 0,
      });
      expect(hooks.recordWriteAttempts).toBe(0);
      // The stored value is never overwritten: raw metadata text and
      // updated_at are byte-identical.
      expect(storedRawRow()).toEqual(before);
      expect(console.error).toHaveBeenCalledWith(
        "Starter upgrade record not saved:",
        expect.stringContaining('"storefrontId":"storefront-a"'),
      );

      // Loading keeps failing until the value is fixed by hand.
      await expect(applyReviewed()).rejects.toThrow(StarterUpgradeIncompleteError);
      expect(storedRawRow()).toEqual(before);
    },
  );

  it.each([
    // json_extract reports these as 1 and 0, the revisions the upgrade read.
    ["JSON true", 1, true],
    ["JSON false", 0, false],
  ])(
    "does not overwrite a revision another writer set to %s between the read and the write",
    async (_label, readRevision, written) => {
      seedTheme({
        starterTemplateVersion: LEGACY_VERSION,
        ...(readRevision === 0 ? {} : { starterUpgradeRecordRevision: readRevision }),
      });
      workspace.files.set(THEME_ID, legacyWorkspace());
      workspace.generation.set(THEME_ID, 5);
      let afterOtherWriter: ReturnType<typeof storedRawRow> | undefined;
      hooks.beforeRecordWrite = () => {
        hooks.beforeRecordWrite = null;
        singleKeyWriter("starterUpgradeRecordRevision", written);
        afterOtherWriter = storedRawRow();
      };

      const error = await rejection(applyReviewed());

      expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
      expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
        status: "partial",
        reason: "unreadable-record-revision",
        filesSaved: true,
        attempts: 1,
      });
      // Byte-identical: neither recorded over the boolean nor rewritten.
      expect(storedRawRow()).toEqual(afterOtherWriter);
      expect(hooks.recordWriteAttempts).toBe(1);
    },
  );

  it("accepts a whole-number revision stored as a JSON real", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    setRawMetadata(
      `{"starterTemplateVersion":${LEGACY_VERSION},"starterUpgradeRecordRevision":2.0}`,
    );
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 3,
    });
    expect(hooks.recordWriteAttempts).toBe(1);
  });

  it("ends in partial when a revision miss re-reads one it cannot use", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    let afterOtherWriter: ReturnType<typeof storedRawRow> | undefined;
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      singleKeyWriter("starterUpgradeRecordRevision", 1.5);
      afterOtherWriter = storedRawRow();
    };

    const error = await rejection(applyReviewed());

    expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
      status: "partial",
      reason: "unreadable-record-revision",
      filesSaved: true,
      attempts: 1,
    });
    // The stored value is never overwritten: the row is byte-identical to
    // what the other writer left.
    expect(storedRawRow()).toEqual(afterOtherWriter);
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: LEGACY_VERSION,
      starterUpgradeRecordRevision: 1.5,
    });
    expect(hooks.recordWriteAttempts).toBe(1);
  });
});

describe("a Theme row that disappears before the record write", () => {
  it("ends in partial when the re-read after a miss finds no row", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    hooks.beforeRecordWrite = () => {
      hooks.beforeRecordWrite = null;
      sqlite.prepare("DELETE FROM storefront_themes WHERE id = ?").run(THEME_ID);
    };

    const error = await rejection(applyReviewed());

    expect(error).toBeInstanceOf(StarterUpgradeIncompleteError);
    expect((error as StarterUpgradeIncompleteError).outcome).toEqual({
      status: "partial",
      reason: "theme-missing",
      filesSaved: true,
      attempts: 1,
    });
  });
});

/**
 * The home rule: on a Theme whose Starter version is not current,
 * `ensureDefault` may replace the home template's document with the default
 * home document.
 */
describe("the Starter home document rule", () => {
  /** Morph's own V14 Starter home, byte for byte. */
  const LEGACY_HOME = {
    version: 1,
    sections: [
      {
        id: "starter-hero",
        type: "hero",
        enabled: true,
        props: {
          eyebrow: "New collection",
          heading: "Objects for everyday rituals.",
          description:
            "Quiet essentials, thoughtfully made for the spaces you call home.",
          actionLabel: "Explore the collection",
          actionHref: "/collections/new",
          imageSrc: "/static/storefront/theme-preview-default.png",
          imageAlt: "A neutral collection of ceramic objects",
        },
      },
    ],
  };
  const EMPTY_HOME = { version: 1, sections: [] };
  const AUTHORED_HOME = {
    version: 1,
    sections: [
      {
        id: "author-banner",
        type: "hero",
        enabled: true,
        props: { heading: "The author's own page" },
      },
    ],
  };

  function setHome(home: {
    document: unknown;
    draftRevisionId?: string | null;
    publishedRevisionId?: string | null;
    draftGeneration?: number;
  }) {
    sqlite
      .prepare(
        `UPDATE storefront_theme_templates
         SET document = ?, draft_revision_id = ?, published_revision_id = ?,
             draft_generation = ?
         WHERE id = 'home'`,
      )
      .run(
        JSON.stringify(home.document),
        home.draftRevisionId ?? null,
        home.publishedRevisionId ?? null,
        home.draftGeneration ?? 1,
      );
  }

  function storedHome(themeId = THEME_ID) {
    const row = sqlite
      .prepare(
        `SELECT document, draft_revision_id, published_revision_id,
                draft_generation, updated_at
         FROM storefront_theme_templates
         WHERE theme_id = ? AND type = 'index'`,
      )
      .get(themeId) as {
      document: string;
      draft_revision_id: string | null;
      published_revision_id: string | null;
      draft_generation: number;
      updated_at: string;
    };
    return { ...row, document: JSON.parse(row.document) as unknown };
  }

  /**
   * An author write that lands on the home template's own document: publishing
   * the home, which stores the published document on the template and
   * advances its draft generation (`storefront-theme.dal.ts`).
   */
  function authorPublishesHome() {
    sqlite
      .prepare(
        `UPDATE storefront_theme_templates
         SET document = ?, draft_revision_id = 'rev-author',
             published_revision_id = 'rev-author',
             draft_generation = draft_generation + 1,
             updated_at = 'author-publish'
         WHERE id = 'home'`,
      )
      .run(JSON.stringify(AUTHORED_HOME));
  }

  it.each([
    ["an empty home", EMPTY_HOME],
    ["Morph's legacy home", LEGACY_HOME],
  ])(
    "keeps an author write that lands between the home read and the home write (%s)",
    async (_label, document) => {
      seedTheme({});
      setHome({ document });
      let raced = 0;
      hooks.beforeTemplateWrite = () => {
        hooks.beforeTemplateWrite = null;
        raced += 1;
        authorPublishesHome();
      };

      await expect(storefrontDal.ensureDefault("channel-a")).resolves.toBe(
        undefined,
      );

      expect(raced).toBe(1);
      // The author's write is exactly what is stored: the home rule's write
      // lost its draft-generation condition and changed nothing.
      expect(storedHome()).toEqual({
        document: AUTHORED_HOME,
        draft_revision_id: "rev-author",
        published_revision_id: "rev-author",
        draft_generation: 2,
        updated_at: "author-publish",
      });
      // The record is written as before.
      expect(storedRow().metadata).toEqual({
        starterTemplateVersion: CURRENT,
        starterUpgradeRecordRevision: 1,
      });
    },
  );

  it.each([
    [
      "published",
      { draftRevisionId: "rev-a", publishedRevisionId: "rev-a", draftGeneration: 3 },
    ],
    [
      "saved as a draft",
      { draftRevisionId: "rev-b", publishedRevisionId: null, draftGeneration: 2 },
    ],
  ])("does not refill a home an author emptied and %s", async (_label, pointers) => {
    seedTheme({});
    setHome({ document: EMPTY_HOME, ...pointers });
    const before = storedHome();

    await storefrontDal.ensureDefault("channel-a");

    expect(storedHome()).toEqual(before);
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });

  it("does not refill an emptied home when the author applies the upgrade either", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    setHome({
      document: EMPTY_HOME,
      draftRevisionId: "rev-a",
      publishedRevisionId: "rev-a",
      draftGeneration: 3,
    });
    const before = storedHome();

    await expect(applyReviewed()).resolves.toBe(true);

    expect(storedHome()).toEqual(before);
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });

  it.each([
    [
      "no revision",
      { draftRevisionId: null, publishedRevisionId: null, draftGeneration: 1 },
    ],
    [
      "a published revision",
      { draftRevisionId: "rev-a", publishedRevisionId: "rev-a", draftGeneration: 4 },
    ],
  ])(
    "still upgrades Morph's legacy home when nothing raced (%s)",
    async (_label, pointers) => {
      seedTheme({});
      setHome({ document: LEGACY_HOME, ...pointers });

      await storefrontDal.ensureDefault("channel-a");

      const home = storedHome();
      expect(home.document).toEqual(createDefaultStorefrontHomeDocument());
      expect(home.draft_revision_id).toBe(pointers.draftRevisionId);
      expect(home.published_revision_id).toBe(pointers.publishedRevisionId);
      // A document write names a new generation, as every other one does.
      expect(home.draft_generation).toBe(pointers.draftGeneration + 1);
      expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    },
  );

  it("fills an empty home no content write ever reached", async () => {
    seedTheme({});
    setHome({ document: EMPTY_HOME });

    await storefrontDal.ensureDefault("channel-a");

    const home = storedHome();
    expect(home.document).toEqual(createDefaultStorefrontHomeDocument());
    expect(home.draft_revision_id).toBeNull();
    expect(home.published_revision_id).toBeNull();
    expect(home.draft_generation).toBe(2);
  });

  it("gives a Theme store initialization creates its default home", async () => {
    await storefrontDal.ensureDefault("channel-new");

    const storefront = sqlite
      .prepare(
        "SELECT id, active_theme_id FROM storefronts WHERE sales_channel_id = ?",
      )
      .get("channel-new") as { id: string; active_theme_id: string };
    const home = storedHome(storefront.active_theme_id);
    expect(home.document).toEqual(createDefaultStorefrontHomeDocument());
    expect(home.draft_revision_id).toBeNull();
    expect(home.draft_generation).toBe(1);
    expect(storedRow(storefront.active_theme_id).metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });
});

describe("a Starter version that is not a number", () => {
  it.each([["28"], [true], [{ version: 28 }]])(
    "is logged with the Theme's ids and a fixed reason only, then recorded as before (%j)",
    async (stored) => {
      seedTheme({
        starterTemplateVersion: stored,
        unrelated: "kept",
      });

      await expect(storefrontDal.ensureDefault("channel-a")).resolves.toBe(
        undefined,
      );

      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(
        "Starter template version is not a number:",
        JSON.stringify({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
          reason: "non-number-starter-template-version",
        }),
      );
      // Overwritten as before (option c1).
      expect(storedRow().metadata).toEqual({
        starterTemplateVersion: CURRENT,
        starterUpgradeRecordRevision: 1,
        unrelated: "kept",
      });
    },
  );

  it.each([
    ["a missing version", {}],
    ["a JSON-null version", { starterTemplateVersion: null }],
    ["a legacy number", { starterTemplateVersion: 3 }],
  ])("is not logged for %s", async (_label, metadata) => {
    seedTheme(metadata);

    await storefrontDal.ensureDefault("channel-a");

    expect(console.error).not.toHaveBeenCalled();
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });
});

describe("opening the editor and store initialization on a Theme that has files", () => {
  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  it.each([
    ["an older version", { starterTemplateVersion: LEGACY_VERSION }],
    ["no version", {}],
    ["a SQL NULL column", null],
    ["a version that is not a number", { starterTemplateVersion: "28" }],
  ])(
    "writes no file, Document or version for %s",
    async (_label, metadata) => {
      seedTheme(metadata);
      workspace.files.set(THEME_ID, legacyWorkspace());
      workspace.generation.set(THEME_ID, 5);
      const before = { row: storedRawRow(), templates: storedTemplates() };
      const filesBefore = workspace.files.get(THEME_ID);

      await expect(openEditor()).resolves.toBe(false);
      await expect(storefrontDal.ensureDefault("channel-a")).resolves.toBe(
        undefined,
      );

      expect(storedRawRow()).toEqual(before.row);
      expect(storedTemplates()).toEqual(before.templates);
      expect(workspace.files.get(THEME_ID)).toBe(filesBefore);
      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
      expect(workspace.initStarterTheme).not.toHaveBeenCalled();
      expect(hooks.recordWriteAttempts).toBe(0);
    },
  );

  it("leaves a version that says nothing pending, not the latest", async () => {
    seedTheme({});
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);

    await storefrontDal.ensureDefault("channel-a");

    await expect(
      storefrontDal.readStarterUpgradeStatus({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
      }),
    ).resolves.toEqual({
      versionState: "pending",
      storedVersion: null,
      currentVersion: CURRENT,
      catalogPending: null,
    });
  });
});

describe("applying a reviewed Starter upgrade", () => {
  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function apply(expectedSourceGeneration: number, planDigest: string) {
    return storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration,
      starterDigest: planDigest,
    });
  }

  it("lists the change, writes nothing while reviewing, and applies only what was reviewed", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const before = storedRawRow();

    const reviewed = await review();

    expect(reviewed.versionState).toBe("available");
    expect(reviewed.review.changes.map((change) => change.path)).toEqual([
      "src/morph/content.ts",
    ]);
    expect(storedRawRow()).toEqual(before);
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();

    await expect(apply(5, reviewed.review.digest)).resolves.toEqual({
      status: "applied",
      filesSaved: true,
      sourceGeneration: 6,
      starter: true,
      versionRecorded: true,
      catalog: false,
    });
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(workspace.saveFilesBatch).toHaveBeenCalledWith(
      STOREFRONT_ID,
      THEME_ID,
      reviewed.review.plan.files,
      expect.objectContaining({
        expectedSourceGeneration: 5,
        createRevision: true,
        createdBy: "user-a",
      }),
    );
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });

  it("writes nothing when the workspace moved on since the review", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const reviewed = await review();
    workspace.generation.set(THEME_ID, 6);
    const before = storedRawRow();

    await expect(apply(5, reviewed.review.digest)).resolves.toEqual({
      status: "stale",
      sourceGeneration: 6,
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRawRow()).toEqual(before);
  });

  it("writes nothing when the plan is not the one reviewed", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const before = storedRawRow();

    await expect(apply(5, "0".repeat(64))).resolves.toEqual({
      status: "stale",
      sourceGeneration: 5,
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRawRow()).toEqual(before);
  });

  it("records a pending version only once the author applies the review", async () => {
    seedTheme({});
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);

    const reviewed = await review();
    expect(reviewed.versionState).toBe("pending");
    expect(reviewed.review.changes).toEqual([]);
    expect(storedRow().metadata).toEqual({});

    await expect(apply(5, reviewed.review.digest)).resolves.toMatchObject({
      status: "applied",
      filesSaved: false,
    });
    expect(storedRow().metadata).toEqual({
      starterTemplateVersion: CURRENT,
      starterUpgradeRecordRevision: 1,
    });
  });
});

describe("a Starter file the author removed", () => {
  it("is not put back on a Theme that records its Starter version", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(
      THEME_ID,
      legacyWorkspace().filter((file) => file.path !== "src/morph/link.tsx"),
    );
    workspace.generation.set(THEME_ID, 5);

    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    expect(
      reviewed!.review.changes.map((change) => change.path),
    ).not.toContain("src/morph/link.tsx");
    expect(reviewed!.review.kept).toContainEqual({
      path: "src/morph/link.tsx",
      reason: "missing",
    });

    await expect(
      storefrontDal.applyReviewedStarterUpgrade({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
        createdBy: "user-a",
        expectedSourceGeneration: 5,
        starterDigest: reviewed!.review.digest,
      }),
    ).resolves.toMatchObject({ status: "applied", starter: true });
    const [, , files] = workspace.saveFilesBatch.mock.calls[0]!;
    expect((files as { path: string }[]).map((file) => file.path)).not.toContain(
      "src/morph/link.tsx",
    );
  });
});

describe("a Theme of unknown origin, upgraded only in part", () => {
  const GROUP = ["src/morph/content-fields.ts", "src/morph/link.tsx"];

  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function status() {
    return storefrontDal.readStarterUpgradeStatus({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
  }

  it("stays pending after the apply, and the next review offers only what is left", async () => {
    // No version, and none of the content-fields/link group: whether the
    // Theme never had it or its author removed it cannot be told.
    seedTheme({});
    workspace.files.set(
      THEME_ID,
      legacyWorkspace().filter((file) => !GROUP.includes(file.path)),
    );
    workspace.generation.set(THEME_ID, 5);
    const before = { row: storedRawRow(), templates: storedTemplates() };

    await expect(status()).resolves.toMatchObject({
      versionState: "pending",
      storedVersion: null,
    });
    const first = await review();
    for (const path of GROUP) {
      expect(first.review.kept).toContainEqual({
        path,
        reason: "origin-unknown",
      });
    }
    const firstPaths = first.review.changes.map((change) => change.path);
    expect(firstPaths).toContain("src/morph/content.ts");
    for (const path of GROUP) expect(firstPaths).not.toContain(path);

    await expect(
      storefrontDal.applyReviewedStarterUpgrade({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
        createdBy: "user-a",
        expectedSourceGeneration: 5,
        starterDigest: first.review.digest,
      }),
    ).resolves.toMatchObject({
      status: "applied",
      starter: true,
      versionRecorded: false,
    });
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    const [, , written] = workspace.saveFilesBatch.mock.calls[0]!;
    const writtenFiles = written as { path: string; content: string }[];
    for (const path of GROUP) {
      expect(writtenFiles.map((file) => file.path)).not.toContain(path);
    }
    // Not turned into a known origin, nor a complete upgrade: no version,
    // no record write, and no home rule.
    expect(storedRawRow()).toEqual(before.row);
    expect(storedTemplates()).toEqual(before.templates);
    expect(hooks.recordWriteAttempts).toBe(0);

    // The store saved what was applied; the editor is opened again.
    const saved = new Map(writtenFiles.map((file) => [file.path, file]));
    workspace.files.set(
      THEME_ID,
      workspace.files.get(THEME_ID)!.map((file) =>
        saved.has(file.path)
          ? {
              ...file,
              content: saved.get(file.path)!.content,
              version: file.version + 1,
            }
          : file,
      ),
    );
    workspace.generation.set(THEME_ID, 6);
    await expect(openEditor()).resolves.toBe(false);
    await expect(status()).resolves.toMatchObject({
      versionState: "pending",
      storedVersion: null,
    });

    // The next review: what was applied is not offered again, and what
    // could not be placed is still said, not quietly added.
    const second = await review();
    const secondPaths = second.review.changes.map((change) => change.path);
    for (const path of writtenFiles.map((file) => file.path)) {
      expect(secondPaths).not.toContain(path);
    }
    for (const path of GROUP) {
      expect(secondPaths).not.toContain(path);
      expect(second.review.kept).toContainEqual({
        path,
        reason: "origin-unknown",
      });
    }
    expect(storedRawRow()).toEqual(before.row);
  });

  it("records the version once nothing is of unknown origin", async () => {
    seedTheme({});
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const reviewed = await review();
    expect(
      reviewed.review.kept.filter((item) => item.reason === "origin-unknown"),
    ).toEqual([]);

    await expect(
      storefrontDal.applyReviewedStarterUpgrade({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
        createdBy: "user-a",
        expectedSourceGeneration: 5,
        starterDigest: reviewed.review.digest,
      }),
    ).resolves.toMatchObject({ status: "applied", versionRecorded: true });
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });
});

describe("the product catalog part of a review", () => {
  const CATALOG_PATHS = STARTER_THEME_CATALOG_FILES.map((file) => file.path).sort();

  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function apply(digests: { starterDigest?: string; catalogDigest?: string }) {
    return storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration: 5,
      ...digests,
    });
  }

  it("is pending on open when only the catalog has something to install, and opening writes nothing", async () => {
    channel.hasProducts = true;
    seedTheme({ starterTemplateVersion: CURRENT });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const before = { row: storedRawRow(), templates: storedTemplates() };

    await expect(openEditor()).resolves.toBe(false);
    await expect(
      storefrontDal.readStarterUpgradeStatus({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
      }),
    ).resolves.toEqual({
      versionState: "current",
      storedVersion: CURRENT,
      currentVersion: CURRENT,
      catalogPending: "install",
    });
    expect(storedRawRow()).toEqual(before.row);
    expect(storedTemplates()).toEqual(before.templates);
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
  });

  it.each([
    ["the current Starter", CURRENT],
    ["an older Starter", LEGACY_VERSION],
  ])(
    "applied alone on %s, installs only the catalog: no home rule, no version record",
    async (_label, version) => {
      channel.hasProducts = true;
      seedTheme({ starterTemplateVersion: version });
      workspace.files.set(THEME_ID, upgradedWorkspace());
      workspace.generation.set(THEME_ID, 5);
      const before = { row: storedRawRow(), templates: storedTemplates() };

      const reviewed = await review();
      expect(reviewed.catalog.kind).toBe("install");
      expect(
        reviewed.catalog.changes.map((change) => change.path).sort(),
      ).toEqual(CATALOG_PATHS);

      await expect(
        apply({ catalogDigest: reviewed.catalog.digest }),
      ).resolves.toMatchObject({
        status: "applied",
        starter: false,
        catalog: true,
      });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      const [, , files, options] = workspace.saveFilesBatch.mock.calls[0]!;
      expect(
        (files as { path: string }[]).map((file) => file.path).sort(),
      ).toEqual(CATALOG_PATHS);
      expect(
        (files as { expectMissing?: boolean }[]).every(
          (file) => file.expectMissing === true,
        ),
      ).toBe(true);
      expect(options).toMatchObject({
        expectedSourceGeneration: 5,
        createRevision: true,
        revisionMessage: "Create storefront product catalog routes (reviewed)",
      });
      // Nothing about the Starter: the version and the home stay as stored.
      expect(storedRawRow()).toEqual(before.row);
      expect(storedTemplates()).toEqual(before.templates);
      expect(hooks.recordWriteAttempts).toBe(0);
    },
  );

  it("writes nothing when the catalog plan is not the one reviewed", async () => {
    channel.hasProducts = true;
    seedTheme({ starterTemplateVersion: CURRENT });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const before = storedRawRow();

    await expect(apply({ catalogDigest: "0".repeat(64) })).resolves.toEqual({
      status: "stale",
      sourceGeneration: 5,
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRawRow()).toEqual(before);
  });

  it("refuses the catalog part once the channel has no products, with nothing written", async () => {
    channel.hasProducts = true;
    seedTheme({ starterTemplateVersion: CURRENT });
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const reviewed = await review();
    channel.hasProducts = false;

    await expect(
      apply({ catalogDigest: reviewed.catalog.digest }),
    ).resolves.toEqual({ status: "not-applicable" });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
  });

  describe("catalog files the author removed", () => {
    const UPGRADE = STARTER_THEME_CATALOG_UPGRADES[0]!;
    const REMOVED = ["src/components/ProductDetail.tsx", "src/routes/products.$slug.tsx"];

    /** The catalog as installed, then with the author's removals. */
    function catalogWorkspace(options: { legacy: boolean }): WorkspaceFile[] {
      const catalog = STARTER_THEME_CATALOG_FILES.filter(
        (file) => !REMOVED.includes(file.path),
      ).map((file, index) => ({
        id: `catalog-${index}`,
        path: file.path,
        content:
          options.legacy && file.path === UPGRADE.path
            ? UPGRADE.legacyContent
            : file.content,
        version: 2,
      }));
      return [...upgradedWorkspace(), ...catalog];
    }

    it("are not offered back: nothing is pending, and the review lists them as kept", async () => {
      expect(REMOVED).not.toContain(UPGRADE.path);
      channel.hasProducts = true;
      seedTheme({ starterTemplateVersion: CURRENT });
      workspace.files.set(THEME_ID, catalogWorkspace({ legacy: false }));
      workspace.generation.set(THEME_ID, 5);

      await expect(
        storefrontDal.readStarterUpgradeStatus({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
        }),
      ).resolves.toMatchObject({ catalogPending: null });
      const reviewed = await review();
      expect(reviewed.catalog.changes).toEqual([]);
      expect(reviewed.catalog.plan.files).toEqual([]);
      for (const path of REMOVED) {
        expect(reviewed.catalog.kept).toContainEqual({ path, reason: "missing" });
      }
      await expect(
        apply({ catalogDigest: reviewed.catalog.digest }),
      ).resolves.toEqual({ status: "not-applicable" });
      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    });

    it("stay removed when the rest of the catalog is updated", async () => {
      channel.hasProducts = true;
      seedTheme({ starterTemplateVersion: CURRENT });
      workspace.files.set(THEME_ID, catalogWorkspace({ legacy: true }));
      workspace.generation.set(THEME_ID, 5);

      await expect(
        storefrontDal.readStarterUpgradeStatus({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
        }),
      ).resolves.toMatchObject({ catalogPending: "update" });
      const reviewed = await review();
      expect(reviewed.catalog.changes.map((change) => change.path)).toEqual([
        UPGRADE.path,
      ]);
      for (const path of REMOVED) {
        expect(reviewed.catalog.kept).toContainEqual({ path, reason: "missing" });
      }

      await expect(
        apply({ catalogDigest: reviewed.catalog.digest }),
      ).resolves.toMatchObject({ status: "applied", catalog: true });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      const [, , files] = workspace.saveFilesBatch.mock.calls[0]!;
      expect((files as { path: string }[]).map((file) => file.path)).toEqual([
        UPGRADE.path,
      ]);
    });
  });

  it("applies both parts in one batch and one revision, and records the Starter version", async () => {
    channel.hasProducts = true;
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const reviewed = await review();

    await expect(
      apply({
        starterDigest: reviewed.review.digest,
        catalogDigest: reviewed.catalog.digest,
      }),
    ).resolves.toMatchObject({ status: "applied", starter: true, catalog: true });
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    const [, , files, options] = workspace.saveFilesBatch.mock.calls[0]!;
    expect(
      (files as { path: string }[]).map((file) => file.path).sort(),
    ).toEqual(["src/morph/content.ts", ...CATALOG_PATHS].sort());
    expect((options as { revisionMessage: string }).revisionMessage).toBe(
      "Upgrade Starter Theme (reviewed); Create storefront product catalog routes (reviewed)",
    );
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });

  it("is not offered to, nor applied on, a Theme recorded as Astro", async () => {
    channel.hasProducts = true;
    seedTheme({ starterTemplateVersion: CURRENT });
    // The Starter's files are still there, so only the record refuses it.
    workspace.files.set(THEME_ID, upgradedWorkspace());
    workspace.generation.set(THEME_ID, 5);
    const startDigest = (await review()).catalog.digest;
    sqlite
      .prepare("UPDATE storefront_themes SET framework = 'astro' WHERE id = ?")
      .run(THEME_ID);
    const before = { row: storedRawRow(), templates: storedTemplates() };

    const reviewed = await review();
    expect(reviewed.catalog).toMatchObject({
      applies: false,
      kind: null,
      changes: [],
      kept: [],
    });
    expect(reviewed.catalog.unavailable).toMatch(
      /^THEME_FRAMEWORK_UNAVAILABLE: .*not offered to astro Themes/,
    );
    // Not even with the digest a Start review of the same files gave.
    for (const catalogDigest of [startDigest, reviewed.catalog.digest]) {
      await expect(apply({ catalogDigest })).resolves.toMatchObject({
        status: "framework-unavailable",
      });
    }
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRawRow()).toEqual(before.row);
    expect(storedTemplates()).toEqual(before.templates);
  });
});

describe("the Starter upgrade on a Theme that is not TanStack Start", () => {
  function setFramework(framework: string | null) {
    sqlite
      .prepare("UPDATE storefront_themes SET framework = ? WHERE id = ?")
      .run(framework, THEME_ID);
  }

  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  function seedLegacyWorkspace() {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
  }

  async function reviewDigest() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function apply(starterDigest: string) {
    return storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration: 5,
      starterDigest,
    });
  }

  it.each(["astro", "nuxt"])(
    "reviews a %s Theme as unavailable, with no plan",
    async (framework) => {
      seedLegacyWorkspace();
      setFramework(framework);

      const reviewed = await reviewDigest();

      expect(reviewed.unavailable).toMatch(
        new RegExp(`cannot be applied to ${framework} Themes`),
      );
      expect(reviewed.review).toMatchObject({
        applies: false,
        changes: [],
        kept: [],
      });
      expect(reviewed.review.plan).toEqual({ files: [], deletions: [] });
      expect(reviewed.catalog.changes).toEqual([]);
    },
  );

  it("refuses to apply on an Astro Theme and changes nothing, whatever digest it is sent", async () => {
    seedLegacyWorkspace();
    // The digest a Start review of the same files gave.
    const startDigest = (await reviewDigest()).review.digest;
    setFramework("astro");
    const before = { row: storedRawRow(), templates: storedTemplates() };
    const filesBefore = JSON.stringify(workspace.files.get(THEME_ID));
    const reviewed = await reviewDigest();

    for (const digest of [
      startDigest,
      reviewed.review.digest,
      "0".repeat(64),
    ]) {
      await expect(apply(digest)).resolves.toMatchObject({
        status: "framework-unavailable",
        reason: expect.stringContaining("astro"),
      });
    }
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(JSON.stringify(workspace.files.get(THEME_ID))).toBe(filesBefore);
    expect(storedRawRow()).toEqual(before.row);
    expect(storedTemplates()).toEqual(before.templates);
  });

  it.each([null, "tanstack-start"])(
    "leaves a Theme recorded as %s reviewed and applied as before",
    async (framework) => {
      seedLegacyWorkspace();
      setFramework(framework);

      const reviewed = await reviewDigest();
      expect(reviewed.unavailable).toBeNull();
      expect(reviewed.review.applies).toBe(true);
      expect(reviewed.review.changes.map((change) => change.path)).toEqual([
        "src/morph/content.ts",
      ]);

      await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
        status: "applied",
        starter: true,
      });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    },
  );
});

describe("opening the editor on a Theme with no files that is not TanStack Start", () => {
  function setFramework(framework: string | null) {
    sqlite
      .prepare("UPDATE storefront_themes SET framework = ? WHERE id = ?")
      .run(framework, THEME_ID);
  }

  it("writes no Start file, Document or version into an Astro Theme", async () => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    setFramework("astro");
    const before = storedRawRow();

    await expect(openEditor()).resolves.toBe(false);

    expect(workspace.initStarterTheme).not.toHaveBeenCalled();
    expect(workspace.files.get(THEME_ID)).toBeUndefined();
    expect(storedRawRow()).toEqual(before);
    expect(hooks.recordWriteAttempts).toBe(0);
  });

  it.each([null, "tanstack-start"])(
    "still initialises an empty workspace recorded as %s",
    async (framework) => {
      seedTheme({ starterTemplateVersion: LEGACY_VERSION });
      setFramework(framework);

      await expect(openEditor()).resolves.toBe(true);

      expect(workspace.initStarterTheme).toHaveBeenCalledTimes(1);
      expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    },
  );
});

describe("the Starter's new pages on a Theme created without them", () => {
  // The workspace commit 97e9474 created (Starter 26): source-first, without
  // src/routes/account.tsx and src/routes/order-transfer.tsx, and with a
  // Header the upgrade replaces with one linking to /account.
  const PAGES = ["src/routes/account.tsx", "src/routes/order-transfer.tsx"];
  const HEADER = "src/components/Header.tsx";
  const fixture = JSON.parse(
    readFileSync(
      join(
        __dirname,
        "..",
        "__fixtures__",
        "starter-history",
        "v26-97e9474.json",
      ),
      "utf8",
    ),
  ) as { files: { path: string; content: string }[] };
  const beforePages = (): WorkspaceFile[] =>
    fixture.files.map((file, index) => ({
      id: `file-${index}`,
      path: file.path,
      content: file.content,
      version: 2,
    }));
  const originalHeader = fixture.files.find((file) => file.path === HEADER)!
    .content;
  const files = () => workspace.files.get(THEME_ID) ?? [];
  const contentOf = (path: string) =>
    files().find((file) => file.path === path)?.content;

  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }
  const apply = (expectedSourceGeneration: number, starterDigest: string) =>
    storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration,
      starterDigest,
    });

  beforeEach(() => {
    seedTheme({ starterTemplateVersion: 26 });
    workspace.files.set(THEME_ID, beforePages());
    workspace.generation.set(THEME_ID, 5);
    // The source store's save, creating what is new, with its OCC.
    workspace.saveFilesBatch.mockImplementation(
      async (
        _storefrontId: string,
        themeId: string,
        writes: { path: string; content: string; expectMissing?: boolean }[],
        options: { expectedSourceGeneration: number },
      ) => {
        const generation = workspace.generation.get(themeId);
        if (generation !== options.expectedSourceGeneration) {
          throw new Error("CONFLICT_SOURCE_GENERATION");
        }
        const next = new Map(
          (workspace.files.get(themeId) ?? []).map((file) => [file.path, file]),
        );
        for (const write of writes) {
          const existing = next.get(write.path);
          if (write.expectMissing && existing) {
            throw new Error("CONFLICT_VERSION_MISMATCH");
          }
          next.set(write.path, {
            id: existing?.id ?? `new-${write.path}`,
            path: write.path,
            content: write.content,
            version: (existing?.version ?? 0) + 1,
          });
        }
        workspace.files.set(themeId, [...next.values()]);
        workspace.generation.set(themeId, generation + 1);
        return [];
      },
    );
  });

  it("offers them unselected; applying the review creates neither and keeps the Header; reopened, it still offers them and selecting adds them", async () => {
    const reviewed = await review();
    expect(reviewed.versionState).toBe("available");
    expect(reviewed.review.optional?.paths).toEqual(PAGES);
    for (const path of PAGES) {
      expect(reviewed.review.kept).toContainEqual({
        path,
        reason: "new-in-starter",
      });
    }
    expect(reviewed.review.kept).toContainEqual({
      path: HEADER,
      reason: "needs-route",
    });

    await expect(apply(5, reviewed.review.digest)).resolves.toEqual({
      status: "applied",
      filesSaved: true,
      sourceGeneration: 6,
      starter: true,
      versionRecorded: true,
      catalog: false,
    });
    const [, , writes] = workspace.saveFilesBatch.mock.calls[0]!;
    const written = (writes as { path: string }[]).map((file) => file.path);
    for (const path of [...PAGES, HEADER]) expect(written).not.toContain(path);
    for (const path of PAGES) expect(contentOf(path)).toBeUndefined();
    expect(contentOf(HEADER)).toBe(originalHeader);
    expect(files().some((file) => file.content.includes('"/account"'))).toBe(
      false,
    );
    // Not selecting them is "not this time": the version is recorded as it
    // always was, so no notice asks again on the next open.
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    await expect(
      storefrontDal.readStarterUpgradeStatus({
        storefrontId: STOREFRONT_ID,
        themeId: THEME_ID,
      }),
    ).resolves.toEqual({
      versionState: "current",
      storedVersion: CURRENT,
      currentVersion: CURRENT,
      catalogPending: null,
    });

    // Reopened (from the Command Palette), the review still offers them, in
    // the same words, and selecting them adds them and the held-back Header.
    const again = await review();
    expect(again.versionState).toBe("current");
    expect(again.review.changes).toEqual([]);
    expect(again.review.optional?.paths).toEqual(PAGES);
    for (const path of PAGES) {
      expect(again.review.kept).toContainEqual({
        path,
        reason: "new-in-starter",
      });
      expect(again.review.kept).not.toContainEqual({ path, reason: "missing" });
    }
    expect(again.review.kept).toContainEqual({
      path: HEADER,
      reason: "needs-route",
    });

    await expect(
      apply(again.sourceGeneration, again.review.optional!.digest),
    ).resolves.toMatchObject({
      status: "applied",
      filesSaved: true,
      starter: true,
      versionRecorded: true,
    });
    const current = new Map(
      starterThemeWorkspaceFiles().map((file) => [file.path, file.content]),
    );
    for (const path of [...PAGES, HEADER]) {
      expect(contentOf(path), path).toBe(current.get(path));
    }
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    const settled = await review();
    expect(settled.review.optional).toBeNull();
    expect(settled.review.changes).toEqual([]);
  });

  it("applying the review with them selected creates both and updates the Header, in one save", async () => {
    const reviewed = await review();
    const selected = reviewed.review.optional!;

    await expect(apply(5, selected.digest)).resolves.toMatchObject({
      status: "applied",
      sourceGeneration: 6,
      starter: true,
      versionRecorded: true,
    });
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(workspace.saveFilesBatch).toHaveBeenCalledWith(
      STOREFRONT_ID,
      THEME_ID,
      selected.plan.files,
      expect.objectContaining({
        expectedSourceGeneration: 5,
        createRevision: true,
      }),
    );
    const current = new Map(
      starterThemeWorkspaceFiles().map((file) => [file.path, file.content]),
    );
    for (const path of [...PAGES, HEADER]) {
      expect(contentOf(path), path).toBe(current.get(path));
    }
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    const again = await review();
    expect(again.review.optional).toBeNull();
    expect(again.review.changes).toEqual([]);
  });

  it("refuses the selection, with nothing written, once the plan it was made for is gone", async () => {
    const reviewed = await review();
    // The author adds the account page by hand, in a write this mock does not
    // count as a new generation, so only the digest can tell.
    workspace.files.set(THEME_ID, [
      ...beforePages(),
      { id: "mine", path: PAGES[0]!, content: "// mine\n", version: 1 },
    ]);
    const before = storedRawRow();

    await expect(apply(5, reviewed.review.optional!.digest)).resolves.toEqual({
      status: "stale",
      sourceGeneration: 5,
    });
    await expect(apply(5, reviewed.review.digest)).resolves.toEqual({
      status: "stale",
      sourceGeneration: 5,
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRawRow()).toEqual(before);
  });

  it("refuses a selection when the workspace moved on since the review", async () => {
    const reviewed = await review();
    workspace.generation.set(THEME_ID, 6);

    await expect(apply(5, reviewed.review.optional!.digest)).resolves.toEqual({
      status: "stale",
      sourceGeneration: 6,
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
  });

  describe("declined while Starter 29 was current, then reviewed for 30", () => {
    const CONTENT = "src/morph/content.ts";
    const v29 = JSON.parse(
      readFileSync(
        join(__dirname, "..", "__fixtures__", "starter-history", "v29.json"),
        "utf8",
      ),
    ) as { starterVersion: number; files: { path: string; content: string }[] };

    /**
     * The Theme as a decline under Starter 29 left it: the review applied
     * without the pages, the version recorded as 29. It is made with today's
     * review, declined through the DAL, then `content.ts` is put back to the
     * module 29 shipped (Starter 30's change to this Theme's files) and the
     * record back to 29.
     */
    async function declinedAt29() {
      const first = await review();
      await expect(apply(5, first.review.digest)).resolves.toMatchObject({
        status: "applied",
        versionRecorded: true,
      });
      workspace.files.set(
        THEME_ID,
        files().map((file) =>
          file.path === CONTENT
            ? { ...file, content: LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE }
            : file,
        ),
      );
      sqlite
        .prepare(
          "UPDATE storefront_themes SET metadata = json_set(metadata, '$.starterTemplateVersion', 29) WHERE id = ?",
        )
        .run(THEME_ID);
      workspace.saveFilesBatch.mockClear();
    }

    it("is left without the pages, with its own Header and 29's content module, recorded at 29", async () => {
      await declinedAt29();
      for (const path of PAGES) expect(contentOf(path)).toBeUndefined();
      expect(contentOf(HEADER)).toBe(originalHeader);
      // The module this Theme keeps is the one a Theme 29 created has.
      expect(
        v29.files.find((file) => file.path === CONTENT)?.content,
      ).toBe(LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE);
      expect(contentOf(CONTENT)).toBe(
        LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE,
      );
      expect(storedRow().metadata.starterTemplateVersion).toBe(29);
    });

    it("the 30 notice shows; its review offers the pages again, unselected; declining again writes only the upgrade", async () => {
      await declinedAt29();
      // Starter 30 brings the notice back by itself: no Command Palette.
      await expect(
        storefrontDal.readStarterUpgradeStatus({
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
        }),
      ).resolves.toEqual({
        versionState: "available",
        storedVersion: 29,
        currentVersion: CURRENT,
        catalogPending: null,
      });

      const reviewed = await review();
      expect(reviewed.versionState).toBe("available");
      expect(reviewed.review.changes).toContainEqual({
        path: CONTENT,
        operation: "update",
        before: LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE,
        after: STARTER_THEME_CONTENT_MODULE_SOURCE,
      });
      // Of this Theme's files, 30 replaces only the untouched content module.
      expect(reviewed.review.changes.map((change) => change.path)).toEqual([
        CONTENT,
      ]);
      expect(reviewed.review.optional?.paths).toEqual(PAGES);
      for (const path of PAGES) {
        expect(reviewed.review.kept).toContainEqual({
          path,
          reason: "new-in-starter",
        });
        expect(reviewed.review.kept).not.toContainEqual({
          path,
          reason: "missing",
        });
      }
      expect(reviewed.review.kept).toContainEqual({
        path: HEADER,
        reason: "needs-route",
      });

      await expect(
        apply(reviewed.sourceGeneration, reviewed.review.digest),
      ).resolves.toMatchObject({
        status: "applied",
        filesSaved: true,
        starter: true,
        versionRecorded: true,
      });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      const [, , writes] = workspace.saveFilesBatch.mock.calls[0]!;
      const written = (writes as { path: string }[]).map((file) => file.path);
      expect(written).toContain(CONTENT);
      for (const path of [...PAGES, HEADER]) expect(written).not.toContain(path);
      expect(contentOf(CONTENT)).toBe(STARTER_THEME_CONTENT_MODULE_SOURCE);
      for (const path of PAGES) expect(contentOf(path)).toBeUndefined();
      expect(contentOf(HEADER)).toBe(originalHeader);
      expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);

      // Declined twice, still not removed: the Command Palette's review
      // offers them once more.
      const again = await review();
      expect(again.versionState).toBe("current");
      expect(again.review.changes).toEqual([]);
      expect(again.review.optional?.paths).toEqual(PAGES);
    });

    it("selecting them in the 30 review adds both, the Header and 30's content module, in one save", async () => {
      await declinedAt29();
      const reviewed = await review();
      const selected = reviewed.review.optional!;
      expect(selected.digest).not.toBe(reviewed.review.digest);

      await expect(
        apply(reviewed.sourceGeneration, selected.digest),
      ).resolves.toMatchObject({
        status: "applied",
        starter: true,
        versionRecorded: true,
      });
      expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(workspace.saveFilesBatch).toHaveBeenCalledWith(
        STOREFRONT_ID,
        THEME_ID,
        selected.plan.files,
        expect.objectContaining({
          expectedSourceGeneration: reviewed.sourceGeneration,
          createRevision: true,
        }),
      );
      const current = new Map(
        starterThemeWorkspaceFiles().map((file) => [file.path, file.content]),
      );
      for (const path of [...PAGES, HEADER, CONTENT]) {
        expect(contentOf(path), path).toBe(current.get(path));
      }
      expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
      const settled = await review();
      expect(settled.review.optional).toBeNull();
      expect(settled.review.changes).toEqual([]);
    });
  });
});

describe("a Starter upgrade whose files need the full Start preview", () => {
  // The legacy workspace's only Starter change is the content module; here it
  // stands in for a Start-only route file (see `startPreview` above).
  const CONTENT = "src/morph/content.ts";

  function setPreviewRuntime(runtime: string | null) {
    sqlite
      .prepare("UPDATE storefront_themes SET preview_runtime = ? WHERE id = ?")
      .run(runtime, THEME_ID);
  }

  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function apply(starterDigest: string) {
    return storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration: 5,
      starterDigest,
    });
  }

  beforeEach(() => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    workspace.files.set(THEME_ID, legacyWorkspace());
    workspace.generation.set(THEME_ID, 5);
    startPreview.requiredPaths = [CONTENT];
  });

  it.each([null, "client"])(
    "is reviewed as needing it on a Theme that records %s",
    async (runtime) => {
      setPreviewRuntime(runtime);

      const reviewed = await review();

      expect(reviewed.review.applies).toBe(true);
      expect(reviewed.startPreview).toEqual({
        paths: [CONTENT],
        satisfied: false,
        reason: expect.stringContaining("Switch this Theme's preview to Start"),
      });
    },
  );

  it.each([null, "client"])(
    "writes no file and records no version on a Theme that records %s",
    async (runtime) => {
      setPreviewRuntime(runtime);
      const reviewed = await review();
      const before = { row: storedRawRow(), templates: storedTemplates() };
      const filesBefore = JSON.stringify(workspace.files.get(THEME_ID));

      await expect(apply(reviewed.review.digest)).resolves.toEqual({
        status: "start-preview-required",
        paths: [CONTENT],
        reason: expect.stringContaining("nothing of this upgrade is applied"),
      });

      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
      expect(JSON.stringify(workspace.files.get(THEME_ID))).toBe(filesBefore);
      expect(storedRawRow()).toEqual(before.row);
      expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
      expect(storedTemplates()).toEqual(before.templates);
      expect(hooks.recordWriteAttempts).toBe(0);
      // The runtime is never switched on the author's behalf.
      expect(
        sqlite
          .prepare("SELECT preview_runtime FROM storefront_themes WHERE id = ?")
          .get(THEME_ID),
      ).toEqual({ preview_runtime: runtime });
    },
  );

  it("refuses a Theme switched back to client after the review, though the review allowed it", async () => {
    setPreviewRuntime("start");
    const reviewed = await review();
    expect(reviewed.startPreview.satisfied).toBe(true);
    setPreviewRuntime("client");

    await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
      status: "start-preview-required",
    });
    expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
    expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
  });

  // The review-to-apply race, a Starter 32 blocker. The author reviewed on
  // start, then switches the Theme back to client before the upgrade is
  // written. However the switch and the apply interleave, a Theme that ends on
  // client must end with nothing of the upgrade: its files, Documents, Starter
  // version and runtime exactly as they were.
  //
  // Expected, read from the code (not run): "before the apply starts" passes
  // today; "after the apply read the runtime" is RED today. The apply reads
  // the runtime once (`readStoredStarterVersion`), before it reads the
  // workspace, and neither the file batch nor the record write asks again, so
  // a switch landing after that read lets the Start-only files and the version
  // through.
  it.each([
    ["before the apply starts", "before-apply"],
    ["after the apply read the runtime, before it writes", "during-apply"],
  ] as const)(
    "leaves files, Documents, version and runtime as they were when the author switches back to client %s",
    async (_label, timing) => {
      setPreviewRuntime("start");
      const reviewed = await review();
      expect(reviewed.startPreview.satisfied).toBe(true);
      const before = { row: storedRawRow(), templates: storedTemplates() };
      const filesBefore = JSON.stringify(workspace.files.get(THEME_ID));
      if (timing === "before-apply") {
        setPreviewRuntime("client");
      } else {
        // The apply's workspace read comes after its runtime read and before
        // any write; the switch lands there. The read answers what the
        // module mock's listFiles answers (the workspace map): the mock's own
        // implementation is gone once an earlier test's afterEach restored
        // all mocks, so it is not borrowed here.
        vi.mocked(themeSourceStore.listFiles).mockImplementationOnce(
          async (_storefrontId: string, themeId: string) => {
            setPreviewRuntime("client");
            return (workspace.files.get(themeId)?.map((file) => ({
              ...file,
            })) ?? []) as never;
          },
        );
      }

      const result = await apply(reviewed.review.digest);

      // Refused, as a runtime refusal or as a lost compare-and-set.
      expect(result.status).not.toBe("applied");
      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
      expect(JSON.stringify(workspace.files.get(THEME_ID))).toBe(filesBefore);
      expect(storedTemplates()).toEqual(before.templates);
      expect(storedRawRow()).toEqual(before.row);
      expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
      expect(hooks.recordWriteAttempts).toBe(0);
      expect(
        sqlite
          .prepare("SELECT preview_runtime FROM storefront_themes WHERE id = ?")
          .get(THEME_ID),
      ).toEqual({ preview_runtime: "client" });
    },
  );

  // Reverse check: the same files and the same review apply once the author
  // has switched the Theme to the full Start preview.
  it("applies the files and records the version on a Theme that records start", async () => {
    setPreviewRuntime("start");
    const reviewed = await review();
    expect(reviewed.startPreview).toEqual({
      paths: [CONTENT],
      satisfied: true,
      reason: null,
    });

    await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
      status: "applied",
      starter: true,
      versionRecorded: true,
    });
    expect(workspace.saveFilesBatch).toHaveBeenCalledTimes(1);
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });

  it("leaves a Theme on the client runtime upgraded as before when no planned file needs Start", async () => {
    // A Starter none of whose files needs Start (every one before 32). The
    // real detection finds the current content module, which does.
    startPreview.requiredPaths = [];
    setPreviewRuntime("client");
    const reviewed = await review();
    expect(reviewed.startPreview).toEqual({
      paths: [],
      satisfied: true,
      reason: null,
    });

    await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
      status: "applied",
      versionRecorded: true,
    });
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
  });
});

describe("opening the editor on an empty Theme while the Starter needs the full Start preview", () => {
  // A Starter 32 blocker. Opening the editor on a Theme that records an older
  // Starter and has no files writes the current Starter and records its
  // version (`ensureStoredStarterPreview`), just as an applied upgrade does.
  // So it follows the upgrade's one compatibility rule, asked through the
  // same `starterPlanFilesRequiringStartPreview`: a Theme that does not record
  // start is not given files only the full Start preview can render, and its
  // runtime is never switched on the author's behalf. The content module
  // stands in for those files (see `startPreview` above).
  //
  // Expected, read from the code (not run): the two refusals are RED today
  // (the workspace is initialised and the version recorded without asking);
  // the two reverse checks pass.
  const CONTENT = "src/morph/content.ts";

  function setPreviewRuntime(runtime: string | null) {
    sqlite
      .prepare("UPDATE storefront_themes SET preview_runtime = ? WHERE id = ?")
      .run(runtime, THEME_ID);
  }

  function storedRuntime() {
    return sqlite
      .prepare("SELECT preview_runtime FROM storefront_themes WHERE id = ?")
      .get(THEME_ID);
  }

  function storedTemplates() {
    return sqlite
      .prepare(
        "SELECT id, document, draft_generation, updated_at FROM storefront_theme_templates ORDER BY id",
      )
      .all();
  }

  beforeEach(() => {
    seedTheme({ starterTemplateVersion: LEGACY_VERSION });
    startPreview.requiredPaths = [CONTENT];
  });

  it.each([null, "client"])(
    "writes no file, Document, version or runtime into an empty Theme that records %s",
    async (runtime) => {
      setPreviewRuntime(runtime);
      const before = { row: storedRawRow(), templates: storedTemplates() };

      await expect(openEditor()).resolves.toBe(false);

      expect(workspace.initStarterTheme).not.toHaveBeenCalled();
      expect(workspace.files.get(THEME_ID)).toBeUndefined();
      expect(storedRawRow()).toEqual(before.row);
      expect(storedRow().metadata.starterTemplateVersion).toBe(LEGACY_VERSION);
      expect(storedTemplates()).toEqual(before.templates);
      expect(hooks.recordWriteAttempts).toBe(0);
      expect(storedRuntime()).toEqual({ preview_runtime: runtime });
    },
  );

  // Reverse checks: the same empty Theme is initialised once it records start,
  // and, as today, whenever no Starter file needs Start.
  it("initialises an empty Theme that records start and records the version", async () => {
    setPreviewRuntime("start");

    await expect(openEditor()).resolves.toBe(true);

    expect(workspace.initStarterTheme).toHaveBeenCalledTimes(1);
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    expect(storedRuntime()).toEqual({ preview_runtime: "start" });
  });

  it("initialises an empty Theme on the client runtime as before when no Starter file needs Start", async () => {
    // A Starter none of whose files needs Start (every one before 32).
    startPreview.requiredPaths = [];
    setPreviewRuntime("client");

    await expect(openEditor()).resolves.toBe(true);

    expect(workspace.initStarterTheme).toHaveBeenCalledTimes(1);
    expect(storedRow().metadata.starterTemplateVersion).toBe(CURRENT);
    expect(storedRuntime()).toEqual({ preview_runtime: "client" });
  });
});

describe("a Starter 31 Theme reviewed for Starter 32 (the real detection)", () => {
  // No stand-in here: `startPreview.requiredPaths` stays null, so the module
  // Starter 32 writes is judged by its own imports. 31's module fetched its
  // own content and needed no Start; 32's reads through `@morph/sdk/start` in
  // a server function, which only the full Start preview runs.
  const CONTENT = "src/morph/content.ts";

  function v31Workspace(): WorkspaceFile[] {
    return starterThemeWorkspaceFiles().map((file, index) => ({
      id: `file-${index}`,
      path: file.path,
      content:
        file.path === CONTENT
          ? LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE
          : file.content,
      version: 3,
    }));
  }

  function setPreviewRuntime(runtime: string | null) {
    sqlite
      .prepare("UPDATE storefront_themes SET preview_runtime = ? WHERE id = ?")
      .run(runtime, THEME_ID);
  }

  function storedRuntime() {
    return sqlite
      .prepare("SELECT preview_runtime FROM storefront_themes WHERE id = ?")
      .get(THEME_ID);
  }

  async function review() {
    const reviewed = await storefrontDal.reviewStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
    });
    if (!reviewed) throw new Error("no review");
    return reviewed;
  }

  function apply(starterDigest: string) {
    return storefrontDal.applyReviewedStarterUpgrade({
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      createdBy: "user-a",
      expectedSourceGeneration: 5,
      starterDigest,
    });
  }

  beforeEach(() => {
    seedTheme({ starterTemplateVersion: 31 });
    workspace.files.set(THEME_ID, v31Workspace());
    workspace.generation.set(THEME_ID, 5);
  });

  it("offers 32's content module in place of 31's untouched one, and nothing else", async () => {
    expect(CURRENT).toBe(34);
    const reviewed = await review();
    expect(reviewed.versionState).toBe("available");
    expect(reviewed.review.changes).toEqual([
      {
        path: CONTENT,
        operation: "update",
        before: LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE,
        after: STARTER_THEME_CONTENT_MODULE_SOURCE,
      },
    ]);
  });

  it.each([null, "client"])(
    "is refused on a Theme that records %s, with nothing written and the runtime left alone",
    async (runtime) => {
      setPreviewRuntime(runtime);
      const reviewed = await review();
      expect(reviewed.startPreview).toEqual({
        paths: [CONTENT],
        satisfied: false,
        reason: expect.stringContaining("Switch this Theme's preview to Start"),
      });
      const before = storedRawRow();
      const filesBefore = JSON.stringify(workspace.files.get(THEME_ID));

      await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
        status: "start-preview-required",
        paths: [CONTENT],
      });

      expect(workspace.saveFilesBatch).not.toHaveBeenCalled();
      expect(JSON.stringify(workspace.files.get(THEME_ID))).toBe(filesBefore);
      expect(storedRawRow()).toEqual(before);
      expect(storedRow().metadata.starterTemplateVersion).toBe(31);
      expect(storedRuntime()).toEqual({ preview_runtime: runtime });
    },
  );

  it("applies on a Theme that records start: 32's module is written and 32 recorded", async () => {
    setPreviewRuntime("start");
    const reviewed = await review();
    expect(reviewed.startPreview).toEqual({
      paths: [CONTENT],
      satisfied: true,
      reason: null,
    });

    await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
      status: "applied",
      versionRecorded: true,
    });
    expect(
      workspace.files.get(THEME_ID)!.find((file) => file.path === CONTENT)
        ?.content,
    ).toBe(STARTER_THEME_CONTENT_MODULE_SOURCE);
    expect(storedRow().metadata.starterTemplateVersion).toBe(34);
    expect(storedRuntime()).toEqual({ preview_runtime: "start" });
  });

  it("keeps an edited 31 module on client: nothing needs Start, so the version is recorded as before", async () => {
    setPreviewRuntime("client");
    const authored = `${LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE}\n// the author's\n`;
    workspace.files.set(
      THEME_ID,
      v31Workspace().map((file) =>
        file.path === CONTENT ? { ...file, content: authored } : file,
      ),
    );
    const reviewed = await review();
    expect(reviewed.review.changes).toEqual([]);
    expect(reviewed.startPreview).toEqual({
      paths: [],
      satisfied: true,
      reason: null,
    });

    await expect(apply(reviewed.review.digest)).resolves.toMatchObject({
      status: "applied",
      versionRecorded: true,
    });
    expect(
      workspace.files.get(THEME_ID)!.find((file) => file.path === CONTENT)
        ?.content,
    ).toBe(authored);
    expect(storedRow().metadata.starterTemplateVersion).toBe(34);
    expect(storedRuntime()).toEqual({ preview_runtime: "client" });
  });
});
