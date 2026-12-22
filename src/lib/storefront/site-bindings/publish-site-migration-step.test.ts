// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  activateReleaseWithDeployment,
  deployWithRecovery,
  type ReleaseReconcilerPorts,
} from "../service/storefront-release-reconciler";
import { deployReleaseArtifact } from "../service/storefront-release-reconciler.test-support";
import { describeReleaseDeploymentFailure } from "../service/release-deployment-failure";
import { createPublishSiteMigrationStep } from "./publish-site-migration-step";
import type { SiteMigrationLedger, SiteMigrationRunner } from "./site-d1-migrations";
import { CORE_SELF_RAW } from "./site-binding.test-support";

const DB_ID = "11111111-2222-4333-8444-555555555555";

const WORKER_CONFIG = {
  name: "morph-theme-bld-1",
  main: "index.js",
  compatibility_date: "2025-09-02",
  compatibility_flags: ["nodejs_compat"],
  no_bundle: true,
};

const manifest = {
  artifactEntry: "preview/index.html",
  runtime: {
    kind: "cloudflare-worker",
    workerEntry: "runtime/server/index.js",
    clientAssetsDirectory: "runtime/client",
  },
  files: [
    { path: "runtime/server/index.js", contentType: "application/javascript", sizeBytes: 195, sha256: "0" },
    { path: "runtime/server/wrangler.json", contentType: "application/json", sizeBytes: 100, sha256: "0" },
    { path: "runtime/client/assets/app.js", contentType: "application/javascript", sizeBytes: 10, sha256: "0" },
  ],
  siteBindings: {
    bindings: [{ name: "AUTH_DB", type: "d1", migrationsDir: null }],
    secrets: [],
    ignoredRoutingKeys: [],
  },
};

const r2 = {
  get: vi.fn(async () => ({ text: async () => JSON.stringify(WORKER_CONFIG) })),
} as never;

/** One storefront's `active_release_id` and its site database. */
function world() {
  const state = { activeReleaseId: "rel_0", applied: [] as string[] };
  const order: string[] = [];
  const resolveCalls: boolean[] = [];
  const deployer = {
    kind: "sandbox-wrangler" as const,
    deploy: vi.fn(async () => {
      order.push("deploy");
      return {
        success: true as const,
        scriptName: "morph-theme-sf-1",
        deploymentId: "dep_1",
        durationMs: 1,
      };
    }),
  };
  const ports: ReleaseReconcilerPorts = {
    getRelease: async (id) => ({
      id,
      storefrontId: "sf_1",
      themeId: "th_1",
      sourceRevisionId: "rev_1",
      themeBuildId: "bld_1",
      contentPublicationId: "pub_1",
    }),
    getBuild: async () => ({
      id: "bld_1",
      storefrontId: "sf_1",
      status: "succeeded",
      sourceRevisionId: "rev_1",
      artifactPrefix: "themes/th_1/builds/bld_1",
      manifestJson: manifest,
    }),
    // The resolver (publish provisions, a rollback only binds) and Core's
    // self list for the plan's deny lock; the migrations then target the
    // database the approved plan binds.
    resolveSiteBindings: async (args) => {
      resolveCalls.push(args.provision);
      return [
        { name: "AUTH_DB", type: "d1", databaseId: DB_ID, databaseName: "morph-site-sf-1-publish-auth-db" },
      ];
    },
    morphSelfResources: CORE_SELF_RAW,
    activateRelease: async ({ releaseId, expectedActiveReleaseId }) => {
      if (state.activeReleaseId !== expectedActiveReleaseId) {
        throw new Error("RELEASE_ACTIVATION_CONFLICT");
      }
      state.activeReleaseId = releaseId;
      return {};
    },
  };
  const runner = (failOn?: string): SiteMigrationRunner => ({
    dryRun: async () => {
      order.push("dryRun");
      return { ok: true };
    },
    readApplied: async () => ({ ok: true, names: [...state.applied] }),
    bookmark: async () => ({ ok: true, bookmark: "bm-1" }),
    applyRemote: async (target, files) => {
      order.push(`apply:${target.databaseId}`);
      for (const file of files) {
        if (file.name === failOn) {
          return { ok: false, file: file.name, error: "no such table: users: SQLITE_ERROR" };
        }
        state.applied.push(file.name);
      }
      return { ok: true };
    },
  });
  const digests = new Map<string, string>();
  const ledger: SiteMigrationLedger = {
    recordedDigests: async () => new Map(digests),
    begin: async (run) => {
      for (const file of run.pending) digests.set(file.name, file.sha256);
    },
    finish: async () => {},
  };
  const step = (failOn?: string) =>
    createPublishSiteMigrationStep({
      readRevisionFiles: async (revision, needed) => {
        expect(revision).toBe("rev_1");
        // Every file a migrations directory of any name could hold, and
        // nothing else of the site's source.
        expect(needed("db/sql/0001_auth.SQL")).toBe(true);
        expect(needed("src/pages/index.astro")).toBe(false);
        return [
          { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
          { path: "migrations/0001_auth.sql", content: "CREATE TABLE users (id TEXT);" },
          { path: "migrations/0002_inquiry.sql", content: "INSERT INTO users VALUES ('x');" },
        ].filter((file) => needed(file.path));
      },
      createRunner: async () => runner(failOn),
      ledger,
      confirmation: null,
    });

  /** The publish path: `publishTemplate` already claimed rel_1; restore on failure. */
  const publish = async (failOn?: string) => {
    state.activeReleaseId = "rel_1";
    return deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer,
          r2Bucket: r2,
          ports: {
            getRelease: ports.getRelease,
            getBuild: ports.getBuild,
            resolveSiteBindings: ports.resolveSiteBindings,
            morphSelfResources: ports.morphSelfResources,
          },
          siteMigrations: step(failOn),
        }),
      restore: async () => {
        state.activeReleaseId = "rel_0";
      },
    });
  };
  return { state, order, deployer, ports, publish, resolveCalls };
}

describe("site migrations in the publish path", () => {
  it("applies the migrations to the mapped database before the Worker upload", async () => {
    const w = world();
    const result = await w.publish();
    expect(result.success).toBe(true);
    expect(w.order).toEqual(["dryRun", `apply:${DB_ID}`, "deploy"]);
    expect(w.state).toEqual({
      activeReleaseId: "rel_1",
      applied: ["0001_auth.sql", "0002_inquiry.sql"],
    });
  });

  it("a failing file aborts with file and error: no Worker upload, active_release_id unchanged", async () => {
    const w = world();
    const result = await w.publish("0002_inquiry.sql");
    expect(result).toMatchObject({
      success: false,
      reason: "SITE_MIGRATION_REFUSED",
      detail: "SITE_MIGRATION_APPLY_FAILED",
      deploymentDrift: false,
      siteMigration: {
        file: "migrations/0002_inquiry.sql",
        error: "no such table: users: SQLITE_ERROR",
        bookmark: "bm-1",
      },
    });
    expect(w.deployer.deploy).not.toHaveBeenCalled();
    expect(w.state.activeReleaseId).toBe("rel_0");
    expect(describeReleaseDeploymentFailure(result as never).reason).toBe(
      "SITE_MIGRATION_APPLY_FAILED",
    );
  });

  it("a step that throws refuses the deployment instead of uploading", async () => {
    const w = world();
    const result = await deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer: w.deployer,
          r2Bucket: r2,
          ports: w.ports,
          siteMigrations: async () => {
            throw new Error("container start failed");
          },
        }),
      restore: async () => {},
    });
    expect(result).toMatchObject({
      success: false,
      reason: "SITE_MIGRATION_REFUSED",
      detail: "SITE_MIGRATION_UNAVAILABLE",
    });
    expect(w.deployer.deploy).not.toHaveBeenCalled();
  });

  it("a second publish of the same build applies nothing and still deploys", async () => {
    const w = world();
    await w.publish();
    w.order.length = 0;
    const result = await w.publish();
    expect(result.success).toBe(true);
    expect(w.order).toEqual(["deploy"]);
  });

  it("a rollback deploys Worker code only and never touches the site database", async () => {
    const w = world();
    await w.publish();
    const appliedBefore = [...w.state.applied];
    w.order.length = 0;
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_0",
      expectedActiveReleaseId: "rel_1",
      deployer: w.deployer,
      r2Bucket: r2,
      ports: w.ports,
    });
    expect(result.success).toBe(true);
    expect(w.order).toEqual(["deploy"]);
    expect(w.state.applied).toEqual(appliedBefore);
    // Publish provisioned; the rollback only bound what was mapped.
    expect(w.resolveCalls).toEqual([true, false]);
  });

  it("a resolver refusal names its code and deploys nothing", async () => {
    const w = world();
    const refused = Object.assign(new Error("SITE_BINDING_DENIED: AUTH_DB is Morph's own"), {
      code: "SITE_BINDING_DENIED",
    });
    w.ports = {
      ...w.ports,
      resolveSiteBindings: async () => {
        throw refused;
      },
    };
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer: w.deployer,
      r2Bucket: r2,
      ports: w.ports,
    });
    expect(result).toMatchObject({
      success: false,
      reason: "PLAN_REJECTED",
      detail: "SITE_BINDING_DENIED",
    });
    expect(w.order).toEqual([]);
  });

  it("without Core's self list a release that binds a resource is refused", async () => {
    const w = world();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer: w.deployer,
      r2Bucket: r2,
      ports: { ...w.ports, morphSelfResources: undefined },
    });
    expect(result).toMatchObject({ success: false, detail: "SITE_BINDING_DENIED" });
    expect(w.order).toEqual([]);
  });
});
