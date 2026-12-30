import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeploymentLeaseLostError } from "./deployment-lease";
import {
  activateReleaseWithDeployment,
  assertProductionCompatibilityFlags,
  DEPLOYMENT_RECORD_ATTEMPTS,
  deployWithRecovery,
  recordDeploymentOrWarn,
  stageReleaseArtifact,
} from "./storefront-release-reconciler";
import { deployReleaseArtifact } from "./storefront-release-reconciler.test-support";
import { describeReleaseDeploymentFailure } from "./release-deployment-failure";
import { THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG } from "./theme-worker-deployment-plan";
import {
  UnavailableThemeWorkerDeployer,
  type ThemeWorkerDeployer,
} from "./theme-worker-deployer.types";
import type { ReleaseReconcilerPorts } from "./storefront-release-reconciler";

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
};

function ports(overrides: Partial<ReleaseReconcilerPorts> = {}): ReleaseReconcilerPorts {
  return {
    getRelease: async () => ({
      id: "rel_1",
      storefrontId: "sf_1",
      themeId: "th_1",
      themeBuildId: "bld_1",
      contentPublicationId: "pub_1",
    }),
    getBuild: async () => ({
      id: "bld_1",
      storefrontId: "sf_1",
      status: "succeeded",
      artifactPrefix: "themes/th_1/builds/bld_1",
      manifestJson: manifest,
    }),
    activateRelease: async () => ({}),
    ...overrides,
  };
}

function r2(config: unknown = WORKER_CONFIG) {
  return {
    get: vi.fn(async () =>
      config === null
        ? null
        : { text: async () => JSON.stringify(config) },
    ),
  } as any;
}

function okDeployer() {
  return {
    kind: "sandbox-wrangler" as const,
    deploy: vi.fn(async () => ({
      success: true as const,
      scriptName: "morph-theme-sf-1",
      deploymentId: "dep_1",
      durationMs: 10,
    })),
  };
}

describe("activateReleaseWithDeployment", () => {
  it("claims the active release before deploying, so two activations cannot race", async () => {
    const order: string[] = [];
    const deployer = {
      kind: "sandbox-wrangler" as const,
      deploy: vi.fn(async () => {
        order.push("deploy");
        return {
          success: true as const,
          scriptName: "morph-theme-sf-1",
          deploymentId: "dep_1",
          durationMs: 10,
        };
      }),
    };

    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async () => {
          order.push("claim");
          return {};
        },
      }),
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.scriptName).toBe("morph-theme-sf-1");
    // The CAS is the lock: claiming must happen before the script is touched.
    expect(order).toEqual(["claim", "deploy"]);
  });

  it("never deploys when the claim is lost to a concurrent activation", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer,
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async () => {
          throw new Error("RELEASE_ACTIVATION_CONFLICT");
        },
      }),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("ACTIVATION_CONFLICT");
    // The loser must leave the deployed script completely untouched.
    expect(deployer.deploy).not.toHaveBeenCalled();
    expect(result.deploymentDrift).toBeUndefined();
  });

  it("releases the claim when deployment fails, so D1 stops naming an undeployed release", async () => {
    const calls: Array<{ releaseId: string; expected: string | null }> = [];
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async (args: any) => {
          calls.push({
            releaseId: args.releaseId,
            expected: args.expectedActiveReleaseId,
          });
          return {};
        },
      }),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("DEPLOY_FAILED");
    expect(result.detail).toBe("DEPLOYER_NOT_CONFIGURED");
    expect(result.deploymentDrift).toBeUndefined();
    expect(calls).toEqual([
      { releaseId: "rel_1", expected: "rel_OLD" },
      { releaseId: "rel_OLD", expected: "rel_1" },
    ]);
  });

  it("reports drift when the claim cannot be released after a failed deployment", async () => {
    let call = 0;
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async () => {
          call += 1;
          if (call === 2) throw new Error("RELEASE_ACTIVATION_CONFLICT");
          return {};
        },
      }),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("DEPLOY_FAILED");
    expect(result.deploymentDrift).toBe(true);
  });

  it("reports drift when a first-ever activation fails to deploy", async () => {
    // Reverting to "no active release" is not expressible through the CAS, so
    // this case must be surfaced rather than silently left inconsistent.
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: r2(),
      ports: ports(),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("DEPLOY_FAILED");
    expect(result.deploymentDrift).toBe(true);
  });

  it("refuses to deploy a release whose build did not succeed", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(),
      ports: ports({
        getBuild: async () => ({
          id: "bld_1",
          storefrontId: "sf_1",
          status: "failed",
          artifactPrefix: null,
          manifestJson: null,
        }),
      }),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("BUILD_NOT_DEPLOYABLE");
    expect(deployer.deploy).not.toHaveBeenCalled();
  });

  it("refuses a release whose build belongs to another storefront", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(),
      ports: ports({
        getBuild: async () => ({
          id: "bld_1",
          storefrontId: "sf_OTHER",
          status: "succeeded",
          artifactPrefix: "themes/th_1/builds/bld_1",
          manifestJson: manifest,
        }),
      }),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("BUILD_NOT_DEPLOYABLE");
    expect(deployer.deploy).not.toHaveBeenCalled();
  });

  it("refuses when the artifact has no readable generated Worker config", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(null),
      ports: ports(),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("WORKER_CONFIG_UNREADABLE");
    expect(deployer.deploy).not.toHaveBeenCalled();
  });

  it("refuses when the plan rejects the artifact", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2({ ...WORKER_CONFIG, d1_databases: [{ binding: "DB" }] }),
      ports: ports(),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("PLAN_REJECTED");
    expect(result.detail).toBe("FORBIDDEN_BINDING");
    expect(result.message).toContain("d1_databases");
    expect(deployer.deploy).not.toHaveBeenCalled();
  });

  it("reads the Worker config from the immutable artifact, not the workspace", async () => {
    const bucket = r2();
    await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: okDeployer(),
      r2Bucket: bucket,
      ports: ports(),
    });

    expect(bucket.get).toHaveBeenCalledWith(
      "themes/th_1/builds/bld_1/runtime/server/wrangler.json",
    );
  });
});

/** A deployer that can upload a version and activate it later. */
function stagingDeployer(
  order: string[],
  outcome: { prepare?: "refused"; activate?: "refused" } = {},
) {
  const refused = {
    success: false as const,
    reason: "UPLOAD_REJECTED" as const,
    message: "rejected",
  };
  return {
    kind: "cloudflare-api" as const,
    deploy: vi.fn(async () => {
      throw new Error("deploy() must not be used where prepare() is");
    }),
    prepare: vi.fn(async () => {
      order.push("prepare");
      if (outcome.prepare === "refused") return refused;
      return {
        success: true as const,
        activate: async () => {
          order.push("activate");
          return outcome.activate === "refused"
            ? refused
            : {
                success: true as const,
                scriptName: "morph-theme-sf-1",
                deploymentId: "dep_1",
                durationMs: 10,
              };
        },
      };
    }),
  };
}

describe("a deployer that uploads before it activates", () => {
  const RELEASE = {
    id: "rel_new",
    storefrontId: "sf_1",
    themeId: "th_1",
    themeBuildId: "bld_1",
    contentPublicationId: "pub_1",
  };
  const claiming = (order: string[]) =>
    ports({
      activateRelease: async (args: { releaseId: string }) => {
        order.push(`claim:${args.releaseId}`);
        return {};
      },
    });

  it("rolls back by uploading, then claiming, then activating", async () => {
    const order: string[] = [];
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer: stagingDeployer(order),
      r2Bucket: r2(),
      ports: claiming(order),
    });
    expect(result).toMatchObject({ success: true, deploymentId: "dep_1" });
    expect(order).toEqual(["prepare", "claim:rel_1", "activate"]);
  });

  it("never claims the release when the upload is refused", async () => {
    const order: string[] = [];
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: stagingDeployer(order, { prepare: "refused" }),
      r2Bucket: r2(),
      ports: claiming(order),
    });
    expect(result).toMatchObject({
      success: false,
      reason: "DEPLOY_FAILED",
      detail: "UPLOAD_REJECTED",
    });
    expect((result as { deploymentDrift?: boolean }).deploymentDrift).toBeUndefined();
    expect(order).toEqual(["prepare"]);
  });

  it("never activates a version whose claim was lost", async () => {
    const order: string[] = [];
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer: stagingDeployer(order),
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async () => {
          throw new Error("RELEASE_ACTIVATION_CONFLICT");
        },
      }),
    });
    expect(result).toMatchObject({ success: false, reason: "ACTIVATION_CONFLICT" });
    expect(order).toEqual(["prepare"]);
  });

  it("gives the claim back when the activation is refused", async () => {
    const order: string[] = [];
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_OLD",
      deployer: stagingDeployer(order, { activate: "refused" }),
      r2Bucket: r2(),
      ports: claiming(order),
    });
    expect(result).toMatchObject({ success: false, detail: "UPLOAD_REJECTED" });
    expect(order).toEqual(["prepare", "claim:rel_1", "activate", "claim:rel_OLD"]);
  });

  it("stages a release D1 does not hold: uploaded, then migrated, and active only when asked", async () => {
    const order: string[] = [];
    const getRelease = vi.fn(async () => null);
    const staged = await stageReleaseArtifact({
      release: RELEASE,
      deployer: stagingDeployer(order),
      r2Bucket: r2(),
      ports: ports({ getRelease }),
      siteMigrations: async (context) => {
        order.push(`migrate:${context.releaseId}`);
        return { ok: true } as never;
      },
    });
    expect(staged.success).toBe(true);
    expect(order).toEqual(["prepare", "migrate:rel_new"]);
    expect(getRelease).not.toHaveBeenCalled();
    if (!staged.success) return;
    expect(await staged.activate()).toMatchObject({ success: true, deploymentId: "dep_1" });
    expect(order).toEqual(["prepare", "migrate:rel_new", "activate"]);
  });

  describe("with a page check", () => {
    const FAILING = {
      message: "Not published: the page / (500)",
      failingPages: [{ path: "/", status: 500 }],
    };
    const stage = async (
      order: string[],
      verdict: typeof FAILING | null,
      trial: "open" | "refused" | "none" = "open",
    ) => {
      const deployer = stagingDeployer(order);
      const prepare = deployer.prepare;
      return stageReleaseArtifact({
        release: RELEASE,
        deployer: {
          ...deployer,
          prepare: vi.fn(async () => {
            const prepared = await prepare();
            return prepared.success && trial !== "none"
              ? {
                  ...prepared,
                  openTrial: async () => {
                    order.push("trial");
                    if (trial === "refused") return null;
                    return {
                      headers: { version: "new" },
                      close: async () => void order.push("close"),
                    };
                  },
                }
              : prepared;
          }),
        } as never,
        r2Bucket: r2(),
        ports: ports(),
        lease: { beginSwitch: async () => void order.push("switch") },
        siteMigrations: async () => {
          order.push("migrate");
          return { ok: true } as never;
        },
        checkPages: async ({ headers }) => {
          order.push(`check:${headers.version}`);
          return verdict;
        },
      });
    };

    it("asks the version that serves nobody, once its tables exist", async () => {
      const order: string[] = [];
      expect((await stage(order, null)).success).toBe(true);
      // The trial changes the live script's deployment, so the lease is
      // switching by then; the activation replaces it, so it is not closed.
      expect(order).toEqual([
        "prepare",
        "switch",
        "migrate",
        "switch",
        "trial",
        "check:new",
      ]);
    });

    it("takes a failing version off again and says which pages", async () => {
      const order: string[] = [];
      expect(await stage(order, FAILING)).toEqual({
        success: false,
        reason: "PAGES_FAILING",
        ...FAILING,
      });
      expect(order.at(-1)).toBe("close");
    });

    it.each(["none", "refused"] as const)(
      "publishes unchecked when a trial cannot be opened (%s)",
      async (trial) => {
        const order: string[] = [];
        expect((await stage(order, FAILING, trial)).success).toBe(true);
        expect(order).not.toContain("check:new");
      },
    );
  });

  it("does not touch the site's database when the upload is refused", async () => {
    const order: string[] = [];
    const staged = await stageReleaseArtifact({
      release: RELEASE,
      deployer: stagingDeployer(order, { prepare: "refused" }),
      r2Bucket: r2(),
      ports: ports(),
      siteMigrations: async () => {
        order.push("migrate");
        return { ok: true } as never;
      },
    });
    expect(staged).toMatchObject({ success: false, detail: "UPLOAD_REJECTED" });
    expect(order).toEqual(["prepare"]);
  });

  it("reports an upload that throws as a failed deployment", async () => {
    const deployer = stagingDeployer([]);
    deployer.prepare.mockRejectedValueOnce(new Error("secret-ish detail"));
    const staged = await stageReleaseArtifact({
      release: RELEASE,
      deployer,
      r2Bucket: r2(),
      ports: ports(),
    });
    expect(staged).toEqual({
      success: false,
      reason: "DEPLOY_FAILED",
      message: "Deployment failed unexpectedly.",
    });
  });

  it("lets a deployer that cannot upload ahead do all of it at the activation", async () => {
    const deployer = okDeployer();
    const staged = await stageReleaseArtifact({
      release: RELEASE,
      deployer,
      r2Bucket: r2(),
      ports: ports(),
    });
    expect(staged.success).toBe(true);
    expect(deployer.deploy).not.toHaveBeenCalled();
    if (staged.success) await staged.activate();
    expect(deployer.deploy).toHaveBeenCalledTimes(1);
  });
});

describe("deployReleaseArtifact", () => {
  const basePorts = ports();

  it("deploys the release artifact without touching activation state", async () => {
    const activateRelease = vi.fn(async () => ({}));
    const deployer = okDeployer();

    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: r2(),
      ports: { getRelease: basePorts.getRelease, getBuild: basePorts.getBuild },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.scriptName).toBe("morph-theme-sf-1");
    expect(deployer.deploy).toHaveBeenCalledOnce();
    // The publish path already wrote activation atomically; this must not
    // re-enter the CAS.
    expect(activateRelease).not.toHaveBeenCalled();
  });

  it("reports a failed deployment rather than reporting success", async () => {
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: r2(),
      ports: { getRelease: basePorts.getRelease, getBuild: basePorts.getBuild },
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("DEPLOY_FAILED");
  });

  it("refuses a build outside the release's storefront", async () => {
    const deployer = okDeployer();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: r2(),
      ports: {
        getRelease: basePorts.getRelease,
        getBuild: async () => ({
          id: "bld_1",
          storefrontId: "sf_OTHER",
          status: "succeeded",
          artifactPrefix: "themes/th_1/builds/bld_1",
          manifestJson: manifest,
        }),
      },
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("BUILD_NOT_DEPLOYABLE");
    expect(deployer.deploy).not.toHaveBeenCalled();
  });
});

/**
 * The production platform flag (global_fetch_strictly_public) and the flag
 * that would turn it off, on the two production paths: a publish's deploy
 * and a rollback's activation, which plans before its CAS claim.
 */
describe("production deployments and global_fetch_strictly_public", () => {
  const conflicting = r2({
    ...WORKER_CONFIG,
    compatibility_flags: ["nodejs_compat", "global_fetch_private_origin"],
  });

  it("refuses a rollback to a build that sets global_fetch_private_origin, before claiming the release", async () => {
    const deployer = okDeployer();
    const activateRelease = vi.fn(async () => ({}));
    const recordDeployedThemeBuild = vi.fn(async () => {});
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer,
      r2Bucket: conflicting,
      ports: ports({ activateRelease, recordDeployedThemeBuild }),
    });

    expect(result).toMatchObject({
      success: false,
      reason: "PLAN_REJECTED",
      detail: "CONFLICTING_COMPATIBILITY_FLAG",
    });
    expect(activateRelease).not.toHaveBeenCalled();
    expect(deployer.deploy).not.toHaveBeenCalled();
    expect(recordDeployedThemeBuild).not.toHaveBeenCalled();
    expect(describeReleaseDeploymentFailure(result as never)).toMatchObject({
      reason: "CONFLICTING_COMPATIBILITY_FLAG",
      message: expect.stringContaining("change the Theme and publish again"),
    });
  });

  it("refuses a publish's deployment of such a build without uploading it", async () => {
    const deployer = okDeployer();
    const base = ports();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: conflicting,
      ports: { getRelease: base.getRelease, getBuild: base.getBuild },
    });

    expect(result).toMatchObject({
      success: false,
      reason: "PLAN_REJECTED",
      detail: "CONFLICTING_COMPATIBILITY_FLAG",
    });
    expect(deployer.deploy).not.toHaveBeenCalled();
  });

  it("deploys every production activation with the flag beside the build's own", async () => {
    const deployer = okDeployer();
    await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer,
      r2Bucket: r2(),
      ports: ports(),
    });

    expect(deployer.deploy).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: expect.objectContaining({
          compatibilityFlags: ["nodejs_compat"],
          platformCompatibilityFlags: ["global_fetch_strictly_public"],
        }),
      }),
    );
  });
});

describe("recording what the Theme Worker runs", () => {
  it("records the deployed build only after the deployment succeeded", async () => {
    const recordDeployedThemeBuild = vi.fn(async () => ({}));

    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: okDeployer(),
      r2Bucket: r2(),
      ports: ports({ recordDeployedThemeBuild }),
    });

    expect(result.success).toBe(true);
    expect(recordDeployedThemeBuild).toHaveBeenCalledWith({
      storefrontId: "sf_1",
      releaseId: "rel_1",
      themeBuildId: "bld_1",
      deploymentPolicyApplied: true,
      // The deployer reported no site secret versions.
      siteSecretVersions: null,
    });
  });

  it("records the site secret versions the deployer reported injecting", async () => {
    const recordDeployedThemeBuild = vi.fn(async () => ({}));
    const deployer = okDeployer();
    deployer.deploy.mockResolvedValueOnce({
      success: true as const,
      scriptName: "morph-theme-sf-1",
      deploymentId: "dep_1",
      durationMs: 10,
      siteSecretVersions: { ANTHROPIC_API_KEY: 4 },
    } as never);

    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(),
      ports: ports({ recordDeployedThemeBuild }),
    });

    expect(result.success).toBe(true);
    expect(recordDeployedThemeBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        deploymentPolicyApplied: true,
        siteSecretVersions: { ANTHROPIC_API_KEY: 4 },
      }),
    );
  });

  it("records nothing when the deployment failed", async () => {
    // A recorded build that never reached the Worker is worse than no record:
    // the next content-only publish would skip a deployment that is still
    // needed, and the storefront would keep serving the previous build with no
    // error anywhere.
    const recordDeployedThemeBuild = vi.fn(async () => ({}));

    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: {
        kind: "sandbox-wrangler" as const,
        deploy: vi.fn(async () => ({
          success: false as const,
          reason: "DEPLOY_ERROR" as const,
          message: "wrangler exited 1",
        })),
      },
      r2Bucket: r2(),
      ports: ports({ recordDeployedThemeBuild }),
    });

    expect(result.success).toBe(false);
    expect(recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("records nothing when another activation claimed the slot first", async () => {
    const recordDeployedThemeBuild = vi.fn(async () => ({}));

    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer: okDeployer(),
      r2Bucket: r2(),
      ports: ports({
        activateRelease: async () => {
          throw new Error("Another release was activated first.");
        },
        recordDeployedThemeBuild,
      }),
    });

    expect(result.success).toBe(false);
    expect(recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("records the release as live without the policy for a deployer that did not upload (operator-managed)", async () => {
    const recordDeployedThemeBuild = vi.fn(async () => {});
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: {
        kind: "operator-managed" as const,
        deploy: vi.fn(async () => ({
          success: true as const,
          scriptName: "morph-theme-sf-1",
          deploymentId: null,
          durationMs: 0,
        })),
      },
      r2Bucket: r2(),
      ports: ports({ recordDeployedThemeBuild }),
    });

    expect(result.success).toBe(true);
    expect(recordDeployedThemeBuild).toHaveBeenCalledWith({
      storefrontId: "sf_1",
      releaseId: "rel_1",
      themeBuildId: "bld_1",
      deploymentPolicyApplied: false,
      // The deployer reported no site secret versions.
      siteSecretVersions: null,
    });
  });

  it("retries the record write, and needs no warning when a later attempt lands", async () => {
    const recordDeployedThemeBuild = vi
      .fn()
      .mockRejectedValueOnce(new Error("D1_ERROR"))
      .mockResolvedValue(true);
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer: okDeployer(),
      r2Bucket: r2(),
      ports: ports({ recordDeployedThemeBuild }),
    });

    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("bookkeepingWarning");
    expect(recordDeployedThemeBuild).toHaveBeenCalledTimes(2);
  });

  it("warns only after every attempt failed, waiting between them", async () => {
    const record = vi.fn(async () => {
      throw new Error("D1_ERROR");
    });
    const waits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const warning = await recordDeploymentOrWarn(
        record,
        { storefrontId: "sf_1", releaseId: "rel_1", themeBuildId: "bld_1" },
        async (ms) => {
          waits.push(ms);
        },
      );
      expect(warning).toMatch(/^DEPLOYMENT_RECORD_NOT_WRITTEN: /);
      expect(record).toHaveBeenCalledTimes(DEPLOYMENT_RECORD_ATTEMPTS);
      expect(DEPLOYMENT_RECORD_ATTEMPTS).toBe(3);
      expect(waits).toEqual([50, 150]);
      expect(error).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });

  it("reports a live activation whose record could not be written as a success with a warning", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await activateReleaseWithDeployment({
        releaseId: "rel_1",
        expectedActiveReleaseId: "rel_0",
        deployer: okDeployer(),
        r2Bucket: r2(),
        ports: ports({
          recordDeployedThemeBuild: vi.fn(async () => {
            throw new Error("D1_ERROR");
          }),
        }),
      });

      expect(result).toMatchObject({
        success: true,
        releaseId: "rel_1",
        bookkeepingWarning: expect.stringMatching(
          /^DEPLOYMENT_RECORD_NOT_WRITTEN: /,
        ),
      });
      expect(error).toHaveBeenCalledWith(
        "[storefront] Deployment record not written",
        {
          code: "DEPLOYMENT_RECORD_NOT_WRITTEN",
          storefrontId: "sf_1",
          releaseId: "rel_1",
          themeBuildId: "bld_1",
          attempts: 3,
        },
      );
    } finally {
      error.mockRestore();
    }
  });

  it("still succeeds when the caller does not implement the port", async () => {
    // A smoke harness or a test that never skips deployments should not be
    // forced to implement it.
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: okDeployer(),
      r2Bucket: r2(),
      ports: ports(),
    });

    expect(result.success).toBe(true);
  });
});

describe("concurrent activation (REL-01)", () => {
  /** Shared active pointer plus the lease, as one storefront's D1 row. */
  function storefront() {
    let active: string | null = "rel_old";
    let leaseOwner: string | null = null;
    let leaseExpires = 0;
    const deployed: string[] = [];

    return {
      deployed,
      activeReleaseId: () => active,
      portsFor(releaseId: string) {
        return ports({
          getRelease: async () => ({
            id: releaseId,
            storefrontId: "sf_1",
            themeId: "th_1",
            themeBuildId: "bld_1",
            contentPublicationId: "pub_1",
          }),
          // The CAS the reconciler already had: it only guards this write.
          activateRelease: async (args) => {
            if (active !== args.expectedActiveReleaseId) {
              throw new Error("Another release was activated first.");
            }
            active = args.releaseId;
            return {};
          },
          deploymentLease: {
            acquire: async ({ owner, expiresAt, now }) => {
              if (leaseOwner !== null && leaseExpires > now) return false;
              leaseOwner = owner;
              leaseExpires = expiresAt;
              return true;
            },
            beginSwitch: async ({ owner }) => leaseOwner === owner,
            release: async ({ owner }) => {
              if (leaseOwner === owner) {
                leaseOwner = null;
                leaseExpires = 0;
              }
            },
          },
        });
      },
      expected: () => active,
    };
  }

  const slowDeployer = (deployed: string[], gate: Promise<void>) => ({
    kind: "sandbox-wrangler" as const,
    deploy: vi.fn(async (input: { releaseId: string }) => {
      await gate;
      deployed.push(input.releaseId);
      return {
        success: true as const,
        scriptName: "morph-theme-sf-1",
        deploymentId: "dep",
        durationMs: 1,
      };
    }),
  });

  // Reproduces the reported drift: A claims the pointer and stalls uploading,
  // B reads the value A just wrote, passes its own CAS and deploys. Without
  // the lease both succeed and the pointer ends up naming a release the Worker
  // is not running.
  it("refuses a second activation while the first is still deploying", async () => {
    const store = storefront();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const first = activateReleaseWithDeployment({
      releaseId: "rel_first",
      expectedActiveReleaseId: "rel_old",
      deployer: slowDeployer(store.deployed, gate),
      ports: store.portsFor("rel_first"),
      r2Bucket: r2(),
    });

    // Give the first activation time to claim the lease and the pointer.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = await activateReleaseWithDeployment({
      releaseId: "rel_second",
      expectedActiveReleaseId: store.expected(),
      deployer: slowDeployer(store.deployed, Promise.resolve()),
      ports: store.portsFor("rel_second"),
      r2Bucket: r2(),
    });

    expect(second.success).toBe(false);
    expect(second).toMatchObject({ reason: "DEPLOYMENT_BUSY" });

    openGate();
    const firstResult = await first;

    expect(firstResult.success).toBe(true);
    // The one that deployed is the one the pointer names — no drift.
    expect(store.deployed).toEqual(["rel_first"]);
    expect(store.activeReleaseId()).toBe("rel_first");
  });

  it("lets the next activation proceed once the first has finished", async () => {
    const store = storefront();

    const first = await activateReleaseWithDeployment({
      releaseId: "rel_first",
      expectedActiveReleaseId: "rel_old",
      deployer: slowDeployer(store.deployed, Promise.resolve()),
      ports: store.portsFor("rel_first"),
      r2Bucket: r2(),
    });
    expect(first.success).toBe(true);

    const second = await activateReleaseWithDeployment({
      releaseId: "rel_second",
      expectedActiveReleaseId: store.expected(),
      deployer: slowDeployer(store.deployed, Promise.resolve()),
      ports: store.portsFor("rel_second"),
      r2Bucket: r2(),
    });

    expect(second.success).toBe(true);
    expect(store.deployed).toEqual(["rel_first", "rel_second"]);
    expect(store.activeReleaseId()).toBe("rel_second");
  });
});

/**
 * The publish path: `publishTemplate` has already moved activation, so
 * `deployReleaseArtifact` runs inside `deployWithRecovery`, whose `restore`
 * is `restoreFailedPublish`. The restore must still run on any failure, and
 * the failure must keep the reason the editor is shown.
 */
describe("publish deployment of a server-only build (D92-C)", () => {
  const ssrManifest = (clientFiles: string[]) => ({
    artifactEntry: "runtime/server/entry.mjs",
    runtime: {
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/entry.mjs",
      clientAssetsDirectory: "runtime/client",
    },
    files: [
      { path: "runtime/server/entry.mjs", contentType: "application/javascript", sizeBytes: 5085, sha256: "0" },
      { path: "runtime/server/chunks/Hero_C5-F9J1l.mjs", contentType: "application/javascript", sizeBytes: 743, sha256: "0" },
      { path: "runtime/server/wrangler.json", contentType: "application/json", sizeBytes: 1579, sha256: "0" },
      ...clientFiles.map((path) => ({ path, contentType: "application/octet-stream", sizeBytes: 24, sha256: "0" })),
    ],
  });
  const astroConfig = {
    main: "entry.mjs",
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat"],
    assets: { binding: "ASSETS", directory: "../client" },
  };
  const buildWith = (manifestJson: unknown) => async () => ({
    id: "bld_1",
    storefrontId: "sf_1",
    status: "succeeded",
    artifactPrefix: "themes/th_1/builds/bld_1",
    manifestJson,
  });

  it("deploys it with no assets and leaves the activation in place", async () => {
    const deployer = okDeployer();
    const restore = vi.fn(async () => ({}));
    const result = await deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer,
          r2Bucket: r2(astroConfig),
          ports: {
            getRelease: ports().getRelease,
            getBuild: buildWith(
              ssrManifest(["runtime/client/_headers", "runtime/client/.assetsignore"]),
            ),
          },
        }),
      restore,
    });

    expect(result.success).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    const [{ plan }] = deployer.deploy.mock.calls[0] as unknown as [
      { plan: { assets: unknown[]; mainModule: string; assetsBinding?: string } },
    ];
    expect(plan.assets).toEqual([]);
    expect(plan.mainModule).toBe("entry.mjs");
    expect(plan.assetsBinding).toBe("ASSETS");
  });

  it("restores the previous activation when the plan still refuses, keeping the reason", async () => {
    const deployer = okDeployer();
    const restore = vi.fn(async () => ({}));
    const result = await deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer,
          r2Bucket: r2(astroConfig),
          // No client output at all: still refused.
          ports: { getRelease: ports().getRelease, getBuild: buildWith(ssrManifest([])) },
        }),
      restore,
    });

    expect(restore).toHaveBeenCalledOnce();
    expect(deployer.deploy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      reason: "PLAN_REJECTED",
      detail: "MISSING_CLIENT_ASSETS",
      deploymentDrift: false,
    });
    if (result.success) throw new Error("expected a failure");
    expect(describeReleaseDeploymentFailure(result)).toMatchObject({
      error: "RELEASE_DEPLOYMENT_FAILED",
      reason: "MISSING_CLIENT_ASSETS",
    });
  });

  it("restores the previous activation when the deployer fails, keeping its reason", async () => {
    const restore = vi.fn(async () => ({}));
    const result = await deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer: new UnavailableThemeWorkerDeployer(),
          r2Bucket: r2(astroConfig),
          ports: {
            getRelease: ports().getRelease,
            getBuild: buildWith(ssrManifest(["runtime/client/.assetsignore"])),
          },
        }),
      restore,
    });

    expect(restore).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      success: false,
      reason: "DEPLOY_FAILED",
      detail: "DEPLOYER_NOT_CONFIGURED",
      deploymentDrift: false,
    });
  });

  it("reports drift, with the reason, when the restore itself fails", async () => {
    const result = await deployWithRecovery({
      deploy: () =>
        deployReleaseArtifact({
          releaseId: "rel_1",
          deployer: okDeployer(),
          r2Bucket: r2({ ...astroConfig, main: undefined, compatibility_date: "" }),
          ports: {
            getRelease: ports().getRelease,
            getBuild: buildWith(ssrManifest(["runtime/client/.assetsignore"])),
          },
        }),
      restore: async () => {
        throw new Error("CAS");
      },
    });

    if (result.success) throw new Error("expected a failure");
    expect(describeReleaseDeploymentFailure(result)).toMatchObject({
      error: "RELEASE_DEPLOYMENT_DRIFT",
      reason: "INVALID_WORKER_CONFIG",
    });
  });
});

describe("production deployments and registered static pages", () => {
  const HTML_SHA = "4".repeat(64);
  const withPage = {
    ...manifest,
    runtime: {
      ...manifest.runtime,
      staticPages: [
        {
          path: "/",
          artifactPath: "runtime/client/index.html",
          sha256: HTML_SHA,
        },
      ],
    },
    files: [
      ...manifest.files,
      {
        path: "runtime/client/index.html",
        contentType: "text/html",
        sizeBytes: 10,
        sha256: HTML_SHA,
      },
    ],
  };
  const portsFor = (
    build: { contentDependency?: string | null; contentPublicationId?: string | null },
    release: { contentPublicationId: string | null } = { contentPublicationId: "pub_1" },
  ) =>
    ports({
      getRelease: async () => ({
        id: "rel_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        themeBuildId: "bld_1",
        ...release,
      }),
      getBuild: async () => ({
        id: "bld_1",
        storefrontId: "sf_1",
        status: "succeeded",
        artifactPrefix: "themes/th_1/builds/bld_1",
        manifestJson: withPage,
        ...build,
      }),
    });
  // The HTML was built from the release's own sealed content.
  const registeredPorts = portsFor({
    contentDependency: "dependent",
    contentPublicationId: "pub_1",
  });
  const deployedAssets = (deployer: ReturnType<typeof okDeployer>) =>
    (
      deployer.deploy.mock.calls[0] as unknown as [
        { plan: { assets: Array<{ artifactPath: string }> } },
      ]
    )[0].plan.assets.map((asset) => asset.artifactPath);

  it("publish deploys the Theme Worker without the registered HTML", async () => {
    const deployer = okDeployer();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: r2(),
      ports: {
        getRelease: registeredPorts.getRelease,
        getBuild: registeredPorts.getBuild,
      },
    });
    expect(result.success).toBe(true);
    expect(deployedAssets(deployer)).toEqual(["runtime/client/assets/app.js"]);
  });

  it("rollback deploys the Theme Worker without the registered HTML", async () => {
    const deployer = okDeployer();
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer,
      r2Bucket: r2(),
      ports: registeredPorts,
    });
    expect(result.success).toBe(true);
    expect(deployedAssets(deployer)).toEqual(["runtime/client/assets/app.js"]);
  });

  describe.each([
    [
      "built from another publication",
      { contentDependency: "dependent", contentPublicationId: "pub_other" },
      undefined,
    ],
    [
      "not proven to carry content",
      { contentDependency: "independent", contentPublicationId: "pub_1" },
      undefined,
    ],
    [
      "with an unknown content dependency",
      { contentDependency: null, contentPublicationId: "pub_1" },
      undefined,
    ],
    [
      "with no content binding",
      { contentDependency: "dependent", contentPublicationId: null },
      { contentPublicationId: null },
    ],
  ])("static HTML %s", (_, build, release) => {
    it("is refused on the publish path, before any deployment", async () => {
      const deployer = okDeployer();
      const bound = portsFor(build, release);
      const result = await deployReleaseArtifact({
        releaseId: "rel_1",
        deployer,
        r2Bucket: r2(),
        ports: { getRelease: bound.getRelease, getBuild: bound.getBuild },
      });
      expect(result).toMatchObject({
        success: false,
        reason: "BUILD_NOT_DEPLOYABLE",
        message: expect.stringMatching(/^STATIC_PAGES_CONTENT_MISMATCH/),
      });
      expect(deployer.deploy).not.toHaveBeenCalled();
    });

    it("is refused on the rollback path, before the activation is claimed", async () => {
      const deployer = okDeployer();
      const activateRelease = vi.fn(async () => ({}));
      const result = await activateReleaseWithDeployment({
        releaseId: "rel_1",
        expectedActiveReleaseId: "rel_0",
        deployer,
        r2Bucket: r2(),
        ports: { ...portsFor(build, release), activateRelease },
      });
      expect(result).toMatchObject({
        success: false,
        reason: "BUILD_NOT_DEPLOYABLE",
        message: expect.stringMatching(/^STATIC_PAGES_CONTENT_MISMATCH/),
      });
      expect(activateRelease).not.toHaveBeenCalled();
      expect(deployer.deploy).not.toHaveBeenCalled();
    });
  });

  it("does not ask a build without static pages for a content binding", async () => {
    const deployer = okDeployer();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: r2(),
      ports: { getRelease: ports().getRelease, getBuild: ports().getBuild },
    });
    expect(result.success).toBe(true);
  });

  it("refuses publish deploy and rollback activation when Start native SSG HTML in R2 is tampered", async () => {
    const html = "<!doctype html><main>Release HTML</main>";
    const tampered = "<!doctype html><main>Forged! HTML</main>";
    const { createHash } = await import("node:crypto");
    const realSha = createHash("sha256").update(html).digest("hex");
    const { NATIVE_PROOF_VERSION } = await import("../theme-framework/native-start-proof");
    const { THEME_START_TOOLCHAIN } = await import("../compiler/theme-start-toolchain");
    const nativeManifest = {
      buildId: "bld_1",
      storefrontId: "sf_1",
      themeId: "th_1",
      sourceRevisionId: "rev_1",
      compilerId: "tanstack-start-native",
      artifactEntry: "runtime/server/index.js",
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        nativeProof: {
          version: NATIVE_PROOF_VERSION,
          sdk: {
            environments: [
              { name: "ssr", output: "server", specifiers: ["@morph/sdk"], edges: 1, sentinelFiles: ["runtime/server/index.js"] },
              { name: "client", output: "client", specifiers: [], edges: 0, sentinelFiles: [] },
            ],
          },
          toolchain: { vite: THEME_START_TOOLCHAIN.vite },
          html: [{ path: "runtime/client/about/index.html", source: "prerender" }],
        },
        staticPages: [
          {
            path: "/about",
            artifactPath: "runtime/client/about/index.html",
            sha256: realSha,
          },
        ],
      },
      files: [
        { path: "runtime/server/index.js", contentType: "application/javascript", sizeBytes: 195, sha256: "0".repeat(64) },
        { path: "runtime/server/wrangler.json", contentType: "application/json", sizeBytes: 100, sha256: "0".repeat(64) },
        { path: "runtime/client/assets/app.js", contentType: "application/javascript", sizeBytes: 10, sha256: "0".repeat(64) },
        { path: "runtime/client/about/index.html", contentType: "text/html", sizeBytes: Buffer.byteLength(html), sha256: realSha },
      ],
    };
    const tamperedBucket = {
      get: vi.fn(async (key: string) => {
        if (key.endsWith("/manifest.json")) {
          const text = JSON.stringify(nativeManifest, null, 2);
          return { text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer };
        }
        if (key.endsWith("/runtime/client/about/index.html")) {
          return { size: Buffer.byteLength(tampered), arrayBuffer: async () => new TextEncoder().encode(tampered).buffer };
        }
        return { text: async () => JSON.stringify(WORKER_CONFIG) };
      }),
    } as any;
    const nativePorts = ports({
      getRelease: async () => ({
        id: "rel_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        themeBuildId: "bld_1",
        contentPublicationId: "pub_1",
      }),
      getBuild: async () => ({
        id: "bld_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        compilerId: "tanstack-start-native",
        status: "succeeded",
        contentDependency: "dependent",
        contentPublicationId: "pub_1",
        artifactPrefix: "storefronts/sf_1/themes/th_1/builds/bld_1",
        manifestJson: nativeManifest,
      }),
    });
    const deployer = okDeployer();
    const deployRes = await deployReleaseArtifact({
      releaseId: "rel_1",
      deployer,
      r2Bucket: tamperedBucket,
      ports: { getRelease: nativePorts.getRelease, getBuild: nativePorts.getBuild },
    });
    expect(deployRes).toMatchObject({
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message: expect.stringMatching(/STATIC_PAGES_RELEASE_INVALID/),
    });
    expect(deployer.deploy).not.toHaveBeenCalled();

    const activateRelease = vi.fn(async () => ({}));
    const rollbackRes = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer,
      r2Bucket: tamperedBucket,
      ports: { ...nativePorts, activateRelease },
    });
    expect(rollbackRes).toMatchObject({
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message: expect.stringMatching(/STATIC_PAGES_RELEASE_INVALID/),
    });
    expect(activateRelease).not.toHaveBeenCalled();
    expect(deployer.deploy).not.toHaveBeenCalled();
  });
});

/**
 * The release/Worker build match (theme-worker-build-match.ts) keeps no
 * state in D1: activation, publish and rollback make exactly the calls they
 * made before it, whichever way the switch is set, so a deploy that
 * succeeded can never be reported as failed by a new read or write.
 */
describe("activation and the release/Worker build match", () => {
  it("touches exactly the ports it touched before the check", async () => {
    const touched: string[] = [];
    const base = ports({
      recordDeployedThemeBuild: async () => ({}),
      deploymentLease: {
        acquire: async () => true,
        beginSwitch: async () => true,
        release: async () => true,
      } as never,
    });
    const recording = new Proxy(base, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value === "function" || (value && typeof value === "object")) {
          touched.push(String(key));
        }
        return value;
      },
    });
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: okDeployer(),
      r2Bucket: r2(),
      ports: recording,
    });
    expect(result.success).toBe(true);
    expect([...new Set(touched)].sort()).toEqual([
      "activateRelease",
      "deploymentLease",
      "getBuild",
      "getRelease",
      "recordDeployedThemeBuild",
    ]);
  });
});

/**
 * A rollback whose lease ran out while it uploaded, and was taken over. It
 * must change nothing: neither the release pointer nor the live script.
 */
describe("a deployment whose lease was taken over", () => {
  const lostLease = {
    acquire: async () => true,
    beginSwitch: async () => false,
    release: async () => {},
  };
  const live = vi.fn();
  const activateRelease = vi.fn(async () => ({}));
  const run = (deployer: ThemeWorkerDeployer, overrides = {}) =>
    activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer,
      r2Bucket: r2(),
      ports: ports({
        deploymentLease: lostLease,
        activateRelease,
        ...overrides,
      }),
    });
  const deploySucceeds = async () => {
    live();
    return {
      success: true as const,
      scriptName: "morph-theme-sf-1",
      deploymentId: "dep_1",
      durationMs: 1,
    };
  };

  beforeEach(() => {
    live.mockClear();
    activateRelease.mockClear();
  });

  it("stops after an upload that serves nobody", async () => {
    const result = await run({
      kind: "cloudflare-api",
      deploy: deploySucceeds,
      prepare: async () => ({ success: true, activate: deploySucceeds }),
    });
    expect(result).toMatchObject({
      success: false,
      reason: "DEPLOYMENT_BUSY",
      message: expect.stringContaining("changed nothing"),
    });
    expect(activateRelease).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });

  it("stops before a deployer that uploads and switches in one step", async () => {
    const result = await run({ kind: "sandbox-wrangler", deploy: deploySucceeds });
    expect(result).toMatchObject({ reason: "DEPLOYMENT_BUSY" });
    expect(live).not.toHaveBeenCalled();
  });

  it("is told apart when the deployer is what finds out", async () => {
    const result = await run({
      kind: "cloudflare-api",
      deploy: deploySucceeds,
      // As the direct upload deployer does: it reports what it caught.
      prepare: async ({ beginSwitch }) => {
        try {
          await beginSwitch!();
        } catch {
          return { success: false, reason: "DEPLOY_ERROR", message: "caught" };
        }
        return { success: true, activate: deploySucceeds };
      },
    });
    expect(result).toMatchObject({ reason: "DEPLOYMENT_BUSY" });
  });

  it("runs no site migration", async () => {
    const siteMigrations = vi.fn();
    await expect(
      stageReleaseArtifact({
        release: {
          id: "rel_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          themeBuildId: "bld_1",
          contentPublicationId: "pub_1",
        },
        deployer: {
          kind: "cloudflare-api",
          deploy: deploySucceeds,
          prepare: async () => ({ success: true, activate: deploySucceeds }),
        },
        ports: ports(),
        r2Bucket: r2(),
        siteMigrations,
        lease: {
          beginSwitch: async () => {
            throw new DeploymentLeaseLostError();
          },
        },
      }),
    ).rejects.toBeInstanceOf(DeploymentLeaseLostError);
    expect(siteMigrations).not.toHaveBeenCalled();
  });
});

describe("activating a sealed Astro site", () => {
  const path = "runtime/client/index.html";
  const prefix = "storefronts/sf_1/themes/th_1/builds/bld_1";
  const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const site = {
    compilerId: "astro-native", buildId: "bld_1", themeId: "th_1", storefrontId: "sf_1",
    sourceRevisionId: "rev_1", artifactEntry: path,
    files: [{ path, contentType: "text/html", sizeBytes: 3, sha256 }],
    runtime: { kind: "static", clientAssetsDirectory: "runtime/client",
      staticPages: [{ path: "/", artifactPath: path, sha256 }] },
  };
  async function activate(options: { bytes?: string; enabled?: boolean; lease?: boolean; lostLease?: boolean; publication?: string } = {}) {
    const deployer = okDeployer();
    const activateRelease = vi.fn(async () => ({}));
    const bucket = r2();
    bucket.get.mockImplementation(async (key: string) => ({
      text: async () => JSON.stringify(site, null, 2),
      arrayBuffer: async () => new TextEncoder().encode(key === prefix + "/" + path ? options.bytes ?? "abc" : "").buffer,
    }));
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_1", expectedActiveReleaseId: null, deployer,
      r2Bucket: bucket, astroThemes: options.enabled ?? true,
      ports: ports({
        getRelease: async () => ({
          id: "rel_1", storefrontId: "sf_1", themeId: "th_1", sourceRevisionId: "rev_1",
          themeBuildId: "bld_1", contentPublicationId: "pub_1",
        }),
        getBuild: async () => ({
          id: "bld_1", status: "succeeded", artifactPrefix: prefix,
          compilerId: "astro-native", themeId: "th_1", storefrontId: "sf_1", sourceRevisionId: "rev_1",
          contentDependency: "dependent", contentPublicationId: options.publication ?? "pub_1", manifestJson: site,
        }),
        deploymentLease: options.lease === false ? undefined : {
          acquire: async () => true, beginSwitch: async () => !options.lostLease, release: async () => {},
        },
        activateRelease,
      }),
    });
    expect(deployer.deploy).not.toHaveBeenCalled();
    return { result, activateRelease };
  }

  it("verifies before CAS and passes the acquired owner without deploying", async () => {
    const { result, activateRelease } = await activate();
    expect(result).toMatchObject({ success: true, releaseId: "rel_1", deploymentId: null });
    expect(activateRelease).toHaveBeenCalledWith(expect.objectContaining({
      expectedActiveReleaseId: null,
      staticActivation: expect.objectContaining({ owner: expect.stringMatching(/^activate:/), buildId: "bld_1" }),
    }));
  });

  it("does not go live once the lease was taken over", async () => {
    const { result, activateRelease } = await activate({ lostLease: true });
    expect(result).toMatchObject({ success: false, reason: "DEPLOYMENT_BUSY" });
    expect(activateRelease).not.toHaveBeenCalled();
  });

  it.each([{ bytes: "abd" }, { enabled: false }, { lease: false }, { publication: "other" }])(
    "refuses unsafe activation before CAS %j", async (options) => {
      const { result, activateRelease } = await activate(options);
      expect(result.success).toBe(false);
      expect(activateRelease).not.toHaveBeenCalled();
    },
  );

  // A rollback from the live static site to a Worker release whose deploy
  // fails must restore the static site through the same verified static
  // activation, not leave the pointer on the undeployed release (drift).
  async function rollbackFromStatic(options: { staticBytes?: string } = {}) {
    const releases = {
      rel_static: {
        id: "rel_static", storefrontId: "sf_1", themeId: "th_1", sourceRevisionId: "rev_1",
        themeBuildId: "bld_1", contentPublicationId: "pub_1",
      },
      rel_ssr: {
        id: "rel_ssr", storefrontId: "sf_1", themeId: "th_1", sourceRevisionId: "rev_0",
        themeBuildId: "bld_ssr", contentPublicationId: "pub_0",
      },
    } as const;
    const builds = {
      bld_1: {
        id: "bld_1", status: "succeeded", artifactPrefix: prefix,
        compilerId: "astro-native", themeId: "th_1", storefrontId: "sf_1", sourceRevisionId: "rev_1",
        contentDependency: "dependent", contentPublicationId: "pub_1", manifestJson: site,
      },
      bld_ssr: {
        id: "bld_ssr", storefrontId: "sf_1", status: "succeeded",
        artifactPrefix: "storefronts/sf_1/themes/th_1/builds/bld_ssr", manifestJson: manifest,
      },
    } as const;
    const bucket = r2();
    bucket.get.mockImplementation(async (key: string) =>
      key.startsWith(prefix + "/")
        ? {
            text: async () => JSON.stringify(site, null, 2),
            arrayBuffer: async () => new TextEncoder().encode(key === prefix + "/" + path ? options.staticBytes ?? "abc" : "").buffer,
          }
        : { text: async () => JSON.stringify(WORKER_CONFIG) },
    );
    const owners: string[] = [];
    const activateRelease = vi.fn(async (args: any) => {
      // The DAL refuses a static release without a verified static activation.
      const isStatic = args.releaseId === "rel_static";
      if (isStatic !== Boolean(args.staticActivation)) {
        throw new Error("RELEASE_NOT_ACTIVATABLE: Static activation verification required.");
      }
      return {};
    });
    const result = await activateReleaseWithDeployment({
      releaseId: "rel_ssr", expectedActiveReleaseId: "rel_static",
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: bucket, astroThemes: true,
      ports: ports({
        getRelease: async (id) => releases[id as keyof typeof releases] ?? null,
        getBuild: async (id) => builds[id as keyof typeof builds] ?? null,
        deploymentLease: {
          acquire: async ({ owner }: any) => { owners.push(owner); return true; },
          beginSwitch: async () => true,
          release: async () => {},
        } as any,
        activateRelease,
      }),
    });
    return { result, activateRelease, owners };
  }

  it("restores the static site with a verified static activation when the rollback deploy fails", async () => {
    const { result, activateRelease, owners } = await rollbackFromStatic();
    expect(result).toMatchObject({ success: false, reason: "DEPLOY_FAILED" });
    if (result.success) return;
    expect(result.deploymentDrift).toBeUndefined();
    expect(activateRelease).toHaveBeenCalledTimes(2);
    expect(activateRelease.mock.calls[1]![0]).toEqual({
      storefrontId: "sf_1",
      releaseId: "rel_static",
      expectedActiveReleaseId: "rel_ssr",
      staticActivation: {
        owner: owners[0],
        buildId: "bld_1",
        publicationId: "pub_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
      },
    });
  });

  it("reports drift rather than restore a static site that no longer verifies", async () => {
    const { result, activateRelease } = await rollbackFromStatic({ staticBytes: "abd" });
    expect(result).toMatchObject({ success: false, reason: "DEPLOY_FAILED", deploymentDrift: true });
    // Only the claim: an unverified static site is never pointed at again.
    expect(activateRelease).toHaveBeenCalledTimes(1);
  });

  it("calls syncMappedRouteStates after a successful release activation and skips it on deploy failure", async () => {
    const syncMappedRouteStates = vi.fn(async () => []);
    const ok = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: null,
      deployer: {
        kind: "operator-managed",
        deploy: async () => ({
          success: true,
          scriptName: "sf-sf_1",
          deploymentId: "dep_1",
          durationMs: 1,
        }),
      },
      r2Bucket: {
        get: async () => ({
          body: null,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => JSON.stringify(WORKER_CONFIG),
        }),
        head: async () => null,
        put: async () => null,
        delete: async () => undefined,
      },
      ports: ports({
        getRelease: async () => ({
          id: "rel_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          themeBuildId: "bld_1",
          contentPublicationId: "pub_1",
        }),
        syncMappedRouteStates,
      }),
    });
    expect(ok.success).toBe(true);
    expect(syncMappedRouteStates).toHaveBeenCalledTimes(1);
    expect(syncMappedRouteStates).toHaveBeenCalledWith({
      storefrontId: "sf_1",
      themeId: "th_1",
      sourceRevisionId: "rev_1",
    });

    syncMappedRouteStates.mockClear();
    const failed = await activateReleaseWithDeployment({
      releaseId: "rel_1",
      expectedActiveReleaseId: "rel_0",
      deployer: new UnavailableThemeWorkerDeployer(),
      r2Bucket: {
        get: async () => ({
          body: null,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => JSON.stringify(WORKER_CONFIG),
        }),
        head: async () => null,
        put: async () => null,
        delete: async () => undefined,
      },
      ports: ports({
        getRelease: async () => ({
          id: "rel_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          themeBuildId: "bld_1",
          contentPublicationId: "pub_1",
        }),
        syncMappedRouteStates,
      }),
    });
    expect(failed.success).toBe(false);
    expect(syncMappedRouteStates).not.toHaveBeenCalled();
  });

  it("syncs mapped route states on static Astro activation and falls back to unverified with a warning when sync throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const staticBucket = r2();
      staticBucket.get.mockImplementation(async (key: string) =>
        key.startsWith(prefix + "/")
          ? {
              text: async () => JSON.stringify(site, null, 2),
              arrayBuffer: async () =>
                new TextEncoder().encode(key === `${prefix}/${path}` ? "abc" : "")
                  .buffer,
            }
          : null,
      );
      const staticRelease = {
        id: "rel_static",
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        themeBuildId: "bld_1",
        contentPublicationId: "pub_1",
      };
      const staticBuild = {
        id: "bld_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        status: "succeeded",
        compilerId: "astro-native",
        sourceRevisionId: "rev_1",
        artifactPrefix: prefix,
        contentDependency: "dependent",
        contentPublicationId: "pub_1",
        manifestJson: site,
      };

      const syncOk = vi.fn(async () => []);
      const okStatic = await activateReleaseWithDeployment({
        releaseId: "rel_static",
        expectedActiveReleaseId: null,
        deployer: new UnavailableThemeWorkerDeployer(),
        r2Bucket: staticBucket,
        astroThemes: true,
        ports: ports({
          getRelease: async () => staticRelease,
          getBuild: async () => staticBuild,
          deploymentLease: {
            acquire: async () => true,
            beginSwitch: async () => true,
            release: async () => {},
          } as never,
          syncMappedRouteStates: syncOk,
        }),
      });
      expect(okStatic.success).toBe(true);
      if (okStatic.success) expect(okStatic.bookkeepingWarning).toBeUndefined();
      expect(syncOk).toHaveBeenCalledWith({
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
      });

      // Throwing sync on static Astro activation: still succeeds, logs structured error,
      // marks mapped routes unverified, and returns bookkeepingWarning.
      const markUnverifiedStatic = vi.fn(async () => undefined);
      const throwingStatic = await activateReleaseWithDeployment({
        releaseId: "rel_static",
        expectedActiveReleaseId: null,
        deployer: new UnavailableThemeWorkerDeployer(),
        r2Bucket: staticBucket,
        astroThemes: true,
        ports: ports({
          getRelease: async () => staticRelease,
          getBuild: async () => staticBuild,
          deploymentLease: {
            acquire: async () => true,
            beginSwitch: async () => true,
            release: async () => {},
          } as never,
          syncMappedRouteStates: async () => {
            throw new Error("R2 transient failure (static)");
          },
          markMappedRoutesUnverified: markUnverifiedStatic,
        }),
      });
      expect(throwingStatic.success).toBe(true);
      if (throwingStatic.success) {
        expect(throwingStatic.bookkeepingWarning).toMatch(/unverified/i);
      }
      expect(markUnverifiedStatic).toHaveBeenCalledWith("sf_1");

      // Throwing sync on Worker activation: still succeeds, logs structured error,
      // marks mapped routes unverified, and returns bookkeepingWarning.
      const markUnverified = vi.fn(async () => undefined);
      const throwingWorker = await activateReleaseWithDeployment({
        releaseId: "rel_1",
        expectedActiveReleaseId: null,
        deployer: {
          kind: "operator-managed",
          deploy: async () => ({
            success: true,
            scriptName: "sf-sf_1",
            deploymentId: "dep_1",
            durationMs: 1,
          }),
        },
        r2Bucket: {
          get: async () => ({
            body: null,
            arrayBuffer: async () => new ArrayBuffer(0),
            text: async () => JSON.stringify(WORKER_CONFIG),
          }),
          head: async () => null,
          put: async () => null,
          delete: async () => undefined,
        },
        ports: ports({
          getRelease: async () => ({
            id: "rel_1",
            storefrontId: "sf_1",
            themeId: "th_1",
            sourceRevisionId: "rev_1",
            themeBuildId: "bld_1",
            contentPublicationId: "pub_1",
          }),
          syncMappedRouteStates: async () => {
            throw new Error("R2 transient failure");
          },
          markMappedRoutesUnverified: markUnverified,
        }),
      });
      expect(throwingWorker.success).toBe(true);
      if (throwingWorker.success) {
        expect(throwingWorker.bookkeepingWarning).toMatch(/unverified/i);
      }
      expect(markUnverified).toHaveBeenCalledWith("sf_1");
      expect(errorSpy).toHaveBeenCalledWith(
        "[storefront] Mapped route state sync failed",
        expect.objectContaining({
          code: "MAPPED_ROUTE_STATE_SYNC_FAILED",
          storefrontId: "sf_1",
          releaseId: "rel_1",
          themeId: "th_1",
        }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("a Worker config stored by an earlier build", () => {
  const PREFIX = "storefronts/sf_1/themes/th_1/builds/bld_2";
  const ORIGIN_KEY =
    "storefronts/sf_1/themes/th_1/builds/bld_1/runtime/server/wrangler.json";

  /** Build 2 changed nothing in its config, so only build 1 holds the bytes. */
  function referenced(config: unknown = WORKER_CONFIG, stored = JSON.stringify(config)) {
    const recorded = JSON.stringify(config);
    const bucket = {
      get: vi.fn(async (key: string) => {
        if (key !== ORIGIN_KEY) return null;
        const bytes = new TextEncoder().encode(stored);
        return {
          size: bytes.byteLength,
          text: async () => stored,
          arrayBuffer: async () => bytes.buffer,
        };
      }),
    } as any;
    const build = {
      id: "bld_2",
      storefrontId: "sf_1",
      status: "succeeded",
      artifactPrefix: PREFIX,
      manifestJson: {
        ...manifest,
        files: manifest.files.map((file) =>
          file.path === "runtime/server/wrangler.json"
            ? {
                ...file,
                sizeBytes: new TextEncoder().encode(recorded).byteLength,
                sha256: createHash("sha256").update(recorded).digest("hex"),
                storedBuildId: "bld_1",
              }
            : file,
        ),
      },
    };
    return { bucket, build };
  }

  it("deploys and activates a release whose config is a reference", async () => {
    const { bucket, build } = referenced();
    const release = {
      releaseId: "rel_1",
      r2Bucket: bucket,
      ports: ports({ getBuild: async () => build }),
    };
    const deployed = await deployReleaseArtifact({ ...release, deployer: okDeployer() });
    expect(deployed).toMatchObject({ success: true });
    const activated = await activateReleaseWithDeployment({
      ...release,
      deployer: okDeployer(),
      expectedActiveReleaseId: null,
    });
    expect(activated).toMatchObject({ success: true });
  });

  it("still refuses a forbidden compatibility flag before activation", async () => {
    const { bucket, build } = referenced({
      ...WORKER_CONFIG,
      compatibility_flags: ["nodejs_compat", THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG],
    });
    const own = { get: async () => ({ text: async () => JSON.stringify({
      ...WORKER_CONFIG,
      compatibility_flags: ["nodejs_compat", THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG],
    }) }) } as any;
    // The same config, first as this build's own object, then referenced.
    const refusal = await assertProductionCompatibilityFlags({
      r2Bucket: own,
      artifactPrefix: PREFIX,
      manifestJson: manifest,
    }).then(() => null, (error: Error) => error.message);
    expect(refusal).not.toBeNull();
    await expect(
      assertProductionCompatibilityFlags({
        r2Bucket: bucket,
        artifactPrefix: PREFIX,
        manifestJson: build.manifestJson,
      }),
    ).rejects.toThrow(refusal!);
  });

  it("refuses referenced bytes that are not the ones the manifest records", async () => {
    const { bucket, build } = referenced(
      WORKER_CONFIG,
      JSON.stringify({ ...WORKER_CONFIG, main: "other.js" }),
    );
    const deployer = okDeployer();
    const result = await deployReleaseArtifact({
      releaseId: "rel_1",
      r2Bucket: bucket,
      deployer,
      ports: ports({ getBuild: async () => build }),
    });
    expect(result).toMatchObject({ success: false, reason: "WORKER_CONFIG_UNREADABLE" });
    expect(deployer.deploy).not.toHaveBeenCalled();
  });
});
