import Database from "better-sqlite3";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontReleaseDal } from "./storefront-release.dal";
import { themeToolchainById } from "../theme-framework/theme-toolchains";

let sqlite: Database.Database;

const targetReleaseId = "22222222-2222-4222-8222-222222222222";
const validDocument = JSON.stringify({ version: 1, sections: [] });

function insertValidPublicationItems() {
  sqlite
    .prepare("INSERT INTO storefront_themes (id, storefront_id) VALUES (?, ?)")
    .run("theme-a", "storefront-a");
  sqlite
    .prepare(
      "INSERT INTO storefront_theme_templates (id, theme_id) VALUES (?, ?)",
    )
    .run("template-a", "theme-a");
  sqlite
    .prepare(
      "INSERT INTO storefront_theme_template_revisions (id, template_id, document) VALUES (?, ?, ?)",
    )
    .run("template-revision-a", "template-a", validDocument);
  sqlite
    .prepare("INSERT INTO storefront_pages (id, storefront_id) VALUES (?, ?)")
    .run("page-a", "storefront-a");
  sqlite
    .prepare(
      "INSERT INTO storefront_page_revisions (id, page_id, document) VALUES (?, ?, ?)",
    )
    .run("page-revision-a", "page-a", validDocument);
  sqlite.exec(`
    INSERT INTO storefront_content_publication_items
      (id, publication_id, item_type, content_id, revision_id)
    VALUES
      ('item-template-a', 'publication-b', 'template', 'template-a', 'template-revision-a'),
      ('item-page-a', 'publication-b', 'page', 'page-a', 'page-revision-a');
  `);
}

async function activateTarget() {
  return storefrontReleaseDal.activateRelease({
    storefrontId: "storefront-a",
    releaseId: targetReleaseId,
    expectedActiveReleaseId: null,
  });
}

vi.mock("cloudflare:workers", () => ({
  env: {
    DATABASE: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          sql,
          run: () => {
            const params = Object.fromEntries(
              args.map((value, index) => [String(index + 1), value]),
            );
            const result = sqlite.prepare(sql).run(params);
            return { meta: { changes: result.changes } };
          },
          all: () => ({
            results: sqlite
              .prepare(sql)
              .all(
                Object.fromEntries(
                  args.map((value, index) => [String(index + 1), value]),
                ),
              ),
          }),
        }),
      }),
      batch: async (
        statements: Array<{
          sql: string;
          run: () => unknown;
          all: () => unknown;
        }>,
      ) =>
        statements.map((statement) =>
          /^\s*SELECT/i.test(statement.sql) ? statement.all() : statement.run(),
        ),
    },
  },
}));

vi.mock("@/db", () => ({ getDb: vi.fn() }));

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY,
      active_release_id text,
      deployment_lease_owner text,
      deployment_lease_expires_at integer,
      deployment_lease_phase text,
      updated_at text,
      deleted_at text
    );
    CREATE TABLE storefront_theme_builds (
      id text PRIMARY KEY,
      status text NOT NULL,
      artifact_prefix text,
      manifest_json text,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY,
      storefront_id text NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
      deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY,
      theme_id text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_template_revisions (
      id text PRIMARY KEY,
      template_id text NOT NULL,
      document text NOT NULL
    );
    CREATE TABLE storefront_pages (
      id text PRIMARY KEY,
      storefront_id text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_page_revisions (
      id text PRIMARY KEY,
      page_id text NOT NULL,
      document text NOT NULL
    );
    CREATE TABLE storefront_content_publications (
      id text PRIMARY KEY,
      storefront_id text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_content_publication_items (
      id text PRIMARY KEY,
      publication_id text NOT NULL,
      item_type text NOT NULL,
      content_id text NOT NULL,
      revision_id text NOT NULL,
      metadata text,
      deleted_at text
    );
    CREATE TABLE storefront_collections (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      key text NOT NULL,
      accepted_schema text NOT NULL,
      accepted_source_generation integer NOT NULL,
      schema_generation integer DEFAULT 1 NOT NULL,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_collection_items (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      collection_id text NOT NULL,
      slug text NOT NULL,
      slug_key text NOT NULL,
      status text DEFAULT 'draft' NOT NULL,
      draft_revision_id text,
      published_revision_id text,
      created_by text NOT NULL,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_collection_item_revisions (
      id text PRIMARY KEY NOT NULL,
      item_id text NOT NULL,
      version integer NOT NULL,
      slug text NOT NULL,
      data text NOT NULL,
      removed integer DEFAULT false NOT NULL,
      created_by text NOT NULL,
      created_at text NOT NULL,
      published_at text
    );
    CREATE TABLE storefront_releases (
      id text PRIMARY KEY,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      source_revision_id text NOT NULL,
      theme_build_id text NOT NULL,
      content_publication_id text,
      status text NOT NULL,
      metadata text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
  `);
  vi.mocked(getDb).mockResolvedValue(
    drizzle(sqlite, { schema: storefrontSchema }) as never,
  );
  sqlite.exec(`
    INSERT INTO storefronts (id, active_release_id, updated_at) VALUES ('storefront-a', NULL, '2026-01-01');
    INSERT INTO storefront_content_publications (id, storefront_id)
      VALUES ('publication-a', 'storefront-a'), ('publication-b', 'storefront-a');
    INSERT INTO storefront_theme_builds
      (id, status, artifact_prefix, manifest_json)
    VALUES
      ('build-a', 'succeeded', 'themes/a', '{}'),
      ('build-b', 'succeeded', 'themes/b', '{}');
    INSERT INTO storefront_releases
      (id, storefront_id, theme_id, source_revision_id, theme_build_id, content_publication_id, status, created_at, updated_at)
    VALUES
      ('11111111-1111-4111-8111-111111111111', 'storefront-a', 'theme-a', 'source-a', 'build-a', 'publication-a', 'available', '2026-01-01', '2026-01-01'),
      ('22222222-2222-4222-8222-222222222222', 'storefront-a', 'theme-a', 'source-b', 'build-b', 'publication-b', 'available', '2026-01-02', '2026-01-02');
  `);
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
});

describe("storefront release DAL", () => {
  it("lists release history newest first", async () => {
    const history = await storefrontReleaseDal.listHistory("storefront-a");
    expect(history.releases.map((release) => release.id)).toEqual([
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
    ]);
    // The pager cannot tell a full page from the last one without the total.
    expect(history.pagination).toEqual({
      page: 1,
      limit: 50,
      total: 2,
      totalPages: 1,
    });
  });

  it("counts every release, not just the page it returned", async () => {
    const first = await storefrontReleaseDal.listHistory("storefront-a", {
      limit: 1,
    });
    expect(first.releases).toHaveLength(1);
    expect(first.pagination).toMatchObject({
      page: 1,
      total: 2,
      totalPages: 2,
    });

    const second = await storefrontReleaseDal.listHistory("storefront-a", {
      limit: 1,
      offset: 1,
    });
    expect(second.releases.map((release) => release.id)).toEqual([
      "11111111-1111-4111-8111-111111111111",
    ]);
    expect(second.pagination).toMatchObject({ page: 2, totalPages: 2 });
  });

  it("activates a release with an OCC-protected atomic pointer switch", async () => {
    insertValidPublicationItems();
    const activated = await activateTarget();
    expect(activated.id).toBe(targetReleaseId);
    expect(
      (
        sqlite
          .prepare(
            "SELECT active_release_id FROM storefronts WHERE id = 'storefront-a'",
          )
          .get() as { active_release_id: string }
      ).active_release_id,
    ).toBe(targetReleaseId);
  });

  // Cutover (2026-12-02): a release sealed before the Start toolchain moved
  // names a build whose toolchain id is no longer in the registry. Rolling
  // back to it switches the pointer to the artifact that build already
  // stored; nothing is built, so the retired toolchain is never asked for.
  it("activates a release whose build records a toolchain this Morph no longer has", async () => {
    sqlite.exec(`
      ALTER TABLE storefront_theme_builds ADD COLUMN framework text;
      ALTER TABLE storefront_theme_builds ADD COLUMN input_hash_format integer;
      ALTER TABLE storefront_theme_builds ADD COLUMN toolchain_id text;
      UPDATE storefront_theme_builds
        SET framework = 'tanstack-start', input_hash_format = 2,
            toolchain_id = '333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922'
        WHERE id = 'build-b';
    `);
    expect(
      themeToolchainById(
        "333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922",
      ),
    ).toBeNull();
    insertValidPublicationItems();
    const activated = await activateTarget();
    expect(activated.id).toBe(targetReleaseId);
    expect(activated.themeBuildId).toBe("build-b");
    expect(
      sqlite
        .prepare(
          "SELECT active_release_id FROM storefronts WHERE id = 'storefront-a'",
        )
        .get(),
    ).toEqual({ active_release_id: targetReleaseId });
    // The build's record is not rewritten to the current toolchain either.
    expect(
      sqlite
        .prepare(
          "SELECT status, artifact_prefix, toolchain_id FROM storefront_theme_builds WHERE id = 'build-b'",
        )
        .get(),
    ).toEqual({
      status: "succeeded",
      artifact_prefix: "themes/b",
      toolchain_id:
        "333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922",
    });
  });

  it("rejects a legacy release without ContentPublication", async () => {
    sqlite.exec(
      "UPDATE storefront_releases SET content_publication_id = NULL WHERE id = '22222222-2222-4222-8222-222222222222'",
    );
    await expect(
      storefrontReleaseDal.activateRelease({
        storefrontId: "storefront-a",
        releaseId: "22222222-2222-4222-8222-222222222222",
        expectedActiveReleaseId: null,
      }),
    ).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it.each([
    [
      "missing",
      "UPDATE storefront_releases SET content_publication_id = 'missing' WHERE id = '22222222-2222-4222-8222-222222222222'",
    ],
    [
      "deleted",
      "UPDATE storefront_content_publications SET deleted_at = '2026-01-03' WHERE id = 'publication-b'",
    ],
    [
      "cross-storefront",
      "UPDATE storefront_content_publications SET storefront_id = 'storefront-b' WHERE id = 'publication-b'",
    ],
  ])("rejects a %s ContentPublication", async (_case, sql) => {
    sqlite.exec(sql);
    await expect(activateTarget()).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it("rejects a missing content revision", async () => {
    sqlite.exec(`
      INSERT INTO storefront_content_publication_items
        (id, publication_id, item_type, content_id, revision_id)
      VALUES ('item-missing', 'publication-b', 'page', 'page-missing', 'revision-missing');
    `);
    await expect(activateTarget()).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it("can reactivate an immutable page snapshot after its mutable page owner is deleted", async () => {
    insertValidPublicationItems();
    sqlite.exec(
      "UPDATE storefront_pages SET deleted_at = '2026-01-03' WHERE id = 'page-a'",
    );
    await expect(activateTarget()).resolves.toBeDefined();
  });

  it("rejects a cross-storefront content owner", async () => {
    insertValidPublicationItems();
    sqlite.exec(`
      INSERT INTO storefronts (id, updated_at) VALUES ('storefront-b', '2026-01-03');
      UPDATE storefront_themes SET storefront_id = 'storefront-b' WHERE id = 'theme-a';
    `);
    await expect(activateTarget()).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it("rejects a malformed content snapshot", async () => {
    insertValidPublicationItems();
    sqlite
      .prepare(
        "UPDATE storefront_theme_template_revisions SET document = ? WHERE id = ?",
      )
      .run(JSON.stringify({ version: 2, sections: [] }), "template-revision-a");
    await expect(activateTarget()).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it("rejects unsupported navigation publication items", async () => {
    sqlite.exec(`
      INSERT INTO storefront_content_publication_items
        (id, publication_id, item_type, content_id, revision_id)
      VALUES ('item-navigation', 'publication-b', 'navigation', 'nav-a', 'nav-revision-a');
    `);
    await expect(activateTarget()).rejects.toThrow("RELEASE_NOT_ACTIVATABLE");
  });

  it("rejects a stale expected active release", async () => {
    sqlite.exec(
      "UPDATE storefronts SET active_release_id = '11111111-1111-4111-8111-111111111111'",
    );
    await expect(
      storefrontReleaseDal.activateRelease({
        storefrontId: "storefront-a",
        releaseId: "22222222-2222-4222-8222-222222222222",
        expectedActiveReleaseId: null,
      }),
    ).rejects.toThrow("RELEASE_ACTIVATION_CONFLICT");
  });
});

describe("deployment mutex DAL", () => {
  it("refuses a second holder and permits only owner release", async () => {
    sqlite.exec(
      "INSERT OR IGNORE INTO storefronts (id) VALUES ('mutex-store')",
    );
    const claim = (owner: string, now: number) =>
      storefrontReleaseDal.acquireDeploymentLease({
        storefrontId: "mutex-store",
        owner,
        now,
        expiresAt: now + 1000,
      });
    expect(await claim("slow", 0)).toBe(true);
    expect(await claim("new", 500)).toBe(false);
    await storefrontReleaseDal.releaseDeploymentLease({
      storefrontId: "mutex-store",
      owner: "new",
    });
    expect(await claim("new", 501)).toBe(false);
    await storefrontReleaseDal.releaseDeploymentLease({
      storefrontId: "mutex-store",
      owner: "slow",
    });
    expect(await claim("new", 502)).toBe(true);
  });

  describe("taking over an expired lease", () => {
    const at = 1_000_000;
    const ids = { storefrontId: "takeover-store" };
    const claim = (owner: string, now: number) =>
      storefrontReleaseDal.acquireDeploymentLease({
        ...ids,
        owner,
        now,
        expiresAt: now + 1000,
      });
    const begin = (owner: string) =>
      storefrontReleaseDal.beginDeploymentSwitch({ ...ids, owner });
    const lease = () =>
      sqlite
        .prepare(
          "SELECT deployment_lease_owner AS owner, deployment_lease_phase AS phase, deployment_lease_expires_at AS expires FROM storefronts WHERE id = 'takeover-store'",
        )
        .get();

    beforeEach(() => {
      sqlite.exec("INSERT INTO storefronts (id) VALUES ('takeover-store')");
    });

    it("happens while the holder was still preparing, and only once expired", async () => {
      expect(await claim("old", at)).toBe(true);
      expect(await claim("new", at + 1000)).toBe(false);
      expect(await claim("new", at + 1001)).toBe(true);
      expect(lease()).toEqual({
        owner: "new",
        phase: "preparing",
        expires: at + 2001,
      });
      // The second of two that waited for the same expiry.
      expect(await claim("other", at + 1001)).toBe(false);
    });

    it("leaves the old holder unable to switch or to release", async () => {
      await claim("old", at);
      await claim("new", at + 1001);
      expect(await begin("old")).toBe(false);
      await storefrontReleaseDal.releaseDeploymentLease({ ...ids, owner: "old" });
      expect(await begin("new")).toBe(true);
      expect(lease()).toMatchObject({ owner: "new", phase: "switching" });
    });

    it("never happens once the holder switches, however old the lease", async () => {
      await claim("old", at);
      // Late, but nobody took it over: still the holder's to go on with.
      expect(await begin("old")).toBe(true);
      expect(await claim("new", at * 100)).toBe(false);
      await storefrontReleaseDal.releaseDeploymentLease({ ...ids, owner: "old" });
      expect(lease()).toEqual({ owner: null, phase: null, expires: null });
      expect(await claim("new", at * 100)).toBe(true);
    });

    it("never happens to a lease an older server took, which has no phase", async () => {
      sqlite.exec(
        "UPDATE storefronts SET deployment_lease_owner = 'old', deployment_lease_expires_at = 1 WHERE id = 'takeover-store'",
      );
      expect(await claim("new", at)).toBe(false);
      expect(lease()).toMatchObject({ owner: "old", phase: null });
    });
  });
});

describe("renameRelease", () => {
  function readMetadata(id: string) {
    const row = sqlite
      .prepare("SELECT metadata FROM storefront_releases WHERE id = ?")
      .get(id) as { metadata: string | null };
    return row.metadata === null ? null : JSON.parse(row.metadata);
  }

  it("stores the note without touching what the release serves", async () => {
    await storefrontReleaseDal.renameRelease({
      storefrontId: "storefront-a",
      releaseId: targetReleaseId,
      note: "  Reworded the homepage hero  ",
    });

    expect(readMetadata(targetReleaseId)).toEqual({
      note: "Reworded the homepage hero",
    });
    // A release points at an immutable build and publication. Renaming must
    // never become a second way to change what production serves.
    const row = sqlite
      .prepare(
        "SELECT theme_build_id, content_publication_id, status FROM storefront_releases WHERE id = ?",
      )
      .get(targetReleaseId);
    expect(row).toMatchObject({
      theme_build_id: "build-b",
      content_publication_id: "publication-b",
      status: "available",
    });
  });

  it("keeps other metadata a release already carries", async () => {
    sqlite
      .prepare("UPDATE storefront_releases SET metadata = ? WHERE id = ?")
      .run(JSON.stringify({ deployedBy: "queue" }), targetReleaseId);

    await storefrontReleaseDal.renameRelease({
      storefrontId: "storefront-a",
      releaseId: targetReleaseId,
      note: "Hotfix",
    });

    expect(readMetadata(targetReleaseId)).toEqual({
      deployedBy: "queue",
      note: "Hotfix",
    });
  });

  it("clears the note when renamed to nothing", async () => {
    await storefrontReleaseDal.renameRelease({
      storefrontId: "storefront-a",
      releaseId: targetReleaseId,
      note: "First try",
    });
    await storefrontReleaseDal.renameRelease({
      storefrontId: "storefront-a",
      releaseId: targetReleaseId,
      note: "   ",
    });

    expect(readMetadata(targetReleaseId)).toBeNull();
  });

  it("refuses a release belonging to another storefront", async () => {
    await expect(
      storefrontReleaseDal.renameRelease({
        storefrontId: "storefront-b",
        releaseId: targetReleaseId,
        note: "Not mine",
      }),
    ).rejects.toThrow();

    expect(readMetadata(targetReleaseId)).toBeNull();
  });

  /**
   * Every metadata writer sets only its own fields in one UPDATE (Codex P2
   * on 1d420f3). A rename that read the release before another writer ran
   * used to write that old copy back: restoring a deployment policy an
   * operator-managed rollback had just cleared, or erasing a went-live
   * marker just written. Both orders now keep both writers' fields.
   */
  describe("beside the other metadata writers", () => {
    const stamped = {
      deployedThemeBuildId: "build-b",
      deployedThemeWorkerPolicyVersion: 1,
    };
    const rename = (note: string) =>
      storefrontReleaseDal.renameRelease({
        storefrontId: "storefront-a",
        releaseId: targetReleaseId,
        note,
      });
    const record = (deploymentPolicyApplied: boolean) =>
      storefrontReleaseDal.recordDeployedThemeBuild({
        storefrontId: "storefront-a",
        releaseId: targetReleaseId,
        themeBuildId: "build-b",
        deploymentPolicyApplied,
      });
    const seedMetadata = (metadata: unknown) =>
      sqlite
        .prepare("UPDATE storefront_releases SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(metadata), targetReleaseId);

    /**
     * Secret-change redeploy: the site secret versions a deploy injected,
     * names and numbers only, written by the same UPDATE as the build and
     * policy, and removed whenever a record says nothing was injected.
     */
    it("records the injected site secret versions beside the policy, keeping the note", async () => {
      await rename("Launch");
      await storefrontReleaseDal.recordDeployedThemeBuild({
        storefrontId: "storefront-a",
        releaseId: targetReleaseId,
        themeBuildId: "build-b",
        deploymentPolicyApplied: true,
        siteSecretVersions: { ANTHROPIC_API_KEY: 3, CONTACT_TO: 1 },
      });
      expect(readMetadata(targetReleaseId)).toEqual({
        ...stamped,
        note: "Launch",
        deployedSiteSecretVersions: { ANTHROPIC_API_KEY: 3, CONTACT_TO: 1 },
      });
    });

    it("removes an earlier secret record when the deploy reports none, or uploaded nothing", async () => {
      const withSecrets = {
        ...stamped,
        deployedSiteSecretVersions: { ANTHROPIC_API_KEY: 3 },
      };
      seedMetadata(withSecrets);
      await record(true);
      expect(readMetadata(targetReleaseId)).toEqual(stamped);

      seedMetadata(withSecrets);
      await storefrontReleaseDal.recordDeployedThemeBuild({
        storefrontId: "storefront-a",
        releaseId: targetReleaseId,
        themeBuildId: "build-b",
        deploymentPolicyApplied: false,
        siteSecretVersions: { ANTHROPIC_API_KEY: 4 },
      });
      expect(readMetadata(targetReleaseId)).toEqual({
        deployedThemeBuildId: "build-b",
      });
    });

    it("an operator-managed rollback clearing the policy, then a rename: the policy stays cleared", async () => {
      seedMetadata(stamped);
      await record(false);
      await rename("Launch");
      expect(readMetadata(targetReleaseId)).toEqual({
        deployedThemeBuildId: "build-b",
        note: "Launch",
      });
    });

    it("a rename, then an operator-managed rollback clearing the policy: the note stays", async () => {
      seedMetadata(stamped);
      await rename("Launch");
      await record(false);
      expect(readMetadata(targetReleaseId)).toEqual({
        deployedThemeBuildId: "build-b",
        note: "Launch",
      });
    });

    it("the went-live marker, then a rename: the marker stays", async () => {
      await record(true);
      await rename("Launch");
      expect(readMetadata(targetReleaseId)).toEqual({
        ...stamped,
        note: "Launch",
      });
    });

    it("a rename, then the went-live marker: the note stays", async () => {
      await rename("Launch");
      await record(true);
      expect(readMetadata(targetReleaseId)).toEqual({
        ...stamped,
        note: "Launch",
      });
    });

    /**
     * The other writer lands while a rename is in flight: right after any
     * read the rename makes, or (with no read to make) before its single
     * UPDATE runs. A rename that writes back a copy it read restores or
     * erases the other writer's fields; a field-level one cannot.
     */
    async function renameWhile(note: string, other: () => Promise<unknown>) {
      let ran = false;
      const realGetById = storefrontReleaseDal.getById.bind(storefrontReleaseDal);
      const spy = vi
        .spyOn(storefrontReleaseDal, "getById")
        .mockImplementation(async (...args) => {
          const row = await realGetById(...args);
          if (!ran) {
            ran = true;
            await other();
          }
          return row;
        });
      try {
        if (!ran) {
          // No read in the rename: the other write simply comes first, the
          // only order a single UPDATE leaves.
          const renamed = rename(note);
          if (!ran) {
            ran = true;
            await other();
          }
          await renamed;
        }
      } finally {
        spy.mockRestore();
      }
    }

    it("a rename in flight while an operator-managed rollback clears the policy: the policy stays cleared", async () => {
      seedMetadata(stamped);
      await renameWhile("Launch", () => record(false));
      expect(readMetadata(targetReleaseId)).toEqual({
        deployedThemeBuildId: "build-b",
        note: "Launch",
      });
    });

    it("a rename in flight while the went-live marker is written: the marker stays", async () => {
      await renameWhile("Launch", () => record(true));
      expect(readMetadata(targetReleaseId)).toEqual({
        ...stamped,
        note: "Launch",
      });
    });

    it("a rename to nothing keeps the marker, and the preview capture keeps both", async () => {
      await record(true);
      await rename("Launch");
      await storefrontReleaseDal.setReleasePreview({
        storefrontId: "storefront-a",
        releaseId: targetReleaseId,
        preview: {
          desktopKey: "d.png",
          mobileKey: "m.png",
          capturedAt: "2026-11-29T00:00:00.000Z",
        },
      });
      await rename("  ");
      expect(readMetadata(targetReleaseId)).toEqual({
        ...stamped,
        preview: {
          desktopKey: "d.png",
          mobileKey: "m.png",
          capturedAt: "2026-11-29T00:00:00.000Z",
        },
      });
    });

    it("the preview capture writes only its field, and never for another storefront", async () => {
      seedMetadata({ note: "Launch", ...stamped });
      await storefrontReleaseDal.setReleasePreview({
        storefrontId: "storefront-b",
        releaseId: targetReleaseId,
        preview: { desktopKey: "x", mobileKey: "y", capturedAt: "z" },
      });
      expect(readMetadata(targetReleaseId)).toEqual({
        note: "Launch",
        ...stamped,
      });
    });
  });
});

describe("static activation under the storefront lease", () => {
  beforeEach(() => {
    insertValidPublicationItems();
    sqlite.exec(`
      UPDATE storefronts SET deployment_lease_owner = 'own';
      ALTER TABLE storefront_theme_builds ADD COLUMN compiler_id TEXT;
      ALTER TABLE storefront_theme_builds ADD COLUMN content_publication_id TEXT;
      ALTER TABLE storefront_theme_builds ADD COLUMN content_dependency TEXT;
      ALTER TABLE storefront_theme_builds ADD COLUMN source_revision_id TEXT;
      ALTER TABLE storefront_theme_builds ADD COLUMN theme_id TEXT;
      ALTER TABLE storefront_theme_builds ADD COLUMN storefront_id TEXT;
      UPDATE storefront_theme_builds SET compiler_id='astro-native', content_publication_id='publication-b',
        content_dependency='dependent', source_revision_id='source-b', theme_id='theme-a', storefront_id='storefront-a',
        manifest_json='{"compilerId":"astro-native","runtime":{"kind":"static"}}' WHERE id='build-b';
    `);
  });

  function activate(owner: string, expected: string | null) {
    return storefrontReleaseDal.activateRelease({
      storefrontId: "storefront-a",
      releaseId: targetReleaseId,
      expectedActiveReleaseId: expected,
      staticActivation: {
        owner,
        buildId: "build-b",
        themeId: "theme-a",
        sourceRevisionId: "source-b",
        publicationId: "publication-b",
      },
    });
  }

  it("records a live static release without claiming a Worker deployment", async () => {
    const release = await activate("own", null);
    expect(release.metadata).toEqual({ activatedReleaseBuildId: "build-b" });
  });

  it.each([
    ["lost", null],
    ["own", "changed"],
  ] as const)(
    "leaves both rows alone on conflict %s %s",
    async (owner, expected) => {
      await expect(activate(owner, expected)).rejects.toThrow(
        "RELEASE_ACTIVATION_CONFLICT",
      );
      expect(
        sqlite
          .prepare("SELECT active_release_id FROM storefronts")
          .pluck()
          .get(),
      ).toBeNull();
      expect(
        sqlite
          .prepare("SELECT metadata FROM storefront_releases WHERE id=?")
          .pluck()
          .get(targetReleaseId),
      ).toBeNull();
    },
  );
});
