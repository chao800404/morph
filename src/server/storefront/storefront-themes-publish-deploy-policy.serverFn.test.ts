// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The deployment policy (global_fetch_strictly_public, version 1) through
 * the real publish and rollback handlers (`publishStorefrontThemeTemplate`,
 * `activateStorefrontRelease`), the real reconciler, planner and deployment
 * state, against an in-memory store of releases.
 *
 * The publish DAL is stood in by `fakePublishTemplate`, which decides
 * "already published" and the previous release's deployed record with the
 * real `isPublishAlreadyLive` and readers, as the DAL does, and runs the
 * production build check before it activates anything, where the DAL does
 * (storefront-theme.dal.test.ts covers the DAL itself). Every upload goes
 * through a counting deployer, so "exactly one upload" is counted, not
 * inferred.
 */

const BUILD = "00000000-0000-4000-8000-00000000b001";
const SF = "00000000-0000-4000-8000-000000000001";
const THEME = "00000000-0000-4000-8000-000000000002";
const PREFIX = "themes/th/builds/bld_1";

type Release = {
  themeBuildId: string;
  content: string;
  metadata: Record<string, unknown> | null;
};

const state = vi.hoisted(() => ({
  releases: new Map<string, Release>(),
  active: null as string | null,
  seq: 0,
  /** The content the draft being published holds. */
  content: "c1",
  workerFlags: ["nodejs_compat"] as string[],
  deployOutcome: "ok" as "ok" | "fail",
  /** A deployer that uploads ahead: how its upload answers. */
  prepareOutcome: "ok" as "ok" | "fail",
  /** What happened outside and inside D1, in order. */
  order: [] as string[],
  deployerKind: "sandbox-wrangler" as
    | "sandbox-wrangler"
    | "cloudflare-api"
    | "operator-managed"
    | "unavailable",
  /** The R2 read of the build's Worker config throws. */
  r2Throws: false,
  uploads: [] as Array<{ releaseId: string; plan: Record<string, unknown> }>,
}));
const dal = vi.hoisted(() => ({
  publishTemplate: vi.fn(),
  restoreFailedPublish: vi.fn(),
}));
const pageCheck = vi.hoisted(() => ({
  checkUnreleasedPages: vi.fn(),
  checkFirstReleasePages: vi.fn(),
}));
vi.mock("./publish-page-check.server", () => pageCheck);
const releaseDal = vi.hoisted(() => ({
  acquireDeploymentLease: vi.fn(async () => true),
  beginDeploymentSwitch: vi.fn(async () => true),
  releaseDeploymentLease: vi.fn(async () => undefined),
  recordDeployedThemeBuild: vi.fn(),
  getById: vi.fn(),
  activateRelease: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(validator: Validator = (data) => data) {
    return {
      validator: (next: Validator) => builder(next),
      middleware: () => builder(validator),
      handler:
        (handler: Handler) =>
        ({ data }: { data: unknown }) =>
          handler({ data: validator(data), context: { user: { id: "u1" } } }),
    };
  }
  return { createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({ getRequest: vi.fn() }));
/** The request is asked to outlive its browser while it holds the lock. */
const waitUntil = vi.hoisted(() => vi.fn());
vi.mock("cloudflare:workers", () => ({
  waitUntil,
  env: {
    R2_BUCKET: {
      get: async (key: string) => {
        if (state.r2Throws) throw new Error("R2 unavailable");
        return key === "themes/th/builds/bld_1/runtime/server/wrangler.json"
          ? {
              text: async () =>
                JSON.stringify({
                  name: "authors-own-name",
                  main: "index.js",
                  compatibility_date: "2025-09-02",
                  compatibility_flags: state.workerFlags,
                }),
            }
          : null;
      },
    },
  },
}));
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));
vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  PUBLISH_SCOPE_CHANGED: "PUBLISH_SCOPE_CHANGED",
  storefrontThemeDal: dal,
}));
vi.mock("@/lib/storefront/dal/storefront-release.dal", () => ({
  storefrontReleaseDal: releaseDal,
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: {
    getBuildById: async () => ({
      id: "00000000-0000-4000-8000-00000000b001",
      storefrontId: "00000000-0000-4000-8000-000000000001",
      status: "succeeded",
      artifactPrefix: "themes/th/builds/bld_1",
      manifestJson: {
        artifactEntry: "preview/index.html",
        runtime: {
          kind: "cloudflare-worker",
          workerEntry: "runtime/server/index.js",
          clientAssetsDirectory: "runtime/client",
        },
        files: [
          { path: "runtime/server/index.js", contentType: "application/javascript", sizeBytes: 1, sha256: "0" },
          { path: "runtime/client/assets/app.js", contentType: "application/javascript", sizeBytes: 1, sha256: "0" },
        ],
      },
    }),
  },
}));
vi.mock("@/lib/storefront/service/theme-worker-deployer.factory", () => ({
  createServerThemeWorkerDeployer: () => ({
    kind: state.deployerKind,
    ...(state.deployerKind === "cloudflare-api"
      ? {
          prepare: async () => {
            state.order.push(`upload while ${state.active} is live`);
            const refused = {
              success: false,
              reason: "UPLOAD_REJECTED",
              message: "rejected",
            };
            if (state.prepareOutcome === "fail") return refused;
            return {
              success: true,
              openTrial: async () => {
                state.order.push(`trial while ${state.active} is live`);
                return {
                  headers: { "x-trial": "1" },
                  close: async () => {
                    state.order.push("trial closed");
                  },
                };
              },
              activate: async () => {
                state.order.push(`activate for ${state.active}`);
                return state.deployOutcome === "ok"
                  ? {
                      success: true,
                      scriptName: "morph-theme-x",
                      deploymentId: null,
                      durationMs: 1,
                    }
                  : refused;
              },
            };
          },
        }
      : {}),
    deploy: async (request: {
      releaseId: string;
      plan: Record<string, unknown>;
    }) => {
      if (state.deployerKind === "unavailable") {
        return {
          success: false,
          reason: "DEPLOYER_NOT_CONFIGURED",
          message: "Cloudflare Sandbox binding or provider is not configured for deployment.",
        };
      }
      state.uploads.push({ releaseId: request.releaseId, plan: request.plan });
      return state.deployOutcome === "ok"
        ? {
            success: true,
            scriptName: "morph-theme-x",
            deploymentId: null,
            durationMs: 1,
          }
        : {
            success: false,
            reason: "UPLOAD_REJECTED",
            message: "Theme Worker deployment failed: rejected",
          };
    },
  }),
}));

const {
  isDeployedUnderCurrentPolicy,
  isPublishAlreadyLive,
  readDeployedThemeBuildId,
  readDeployedThemeWorkerPolicyVersion,
  withDeployedThemeBuildId,
  THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
} = await import("@/lib/storefront/service/theme-worker-deployment-state");
const { publishStorefrontThemeTemplate } =
  await import("./storefront-themes.serverFn");
const { activateStorefrontRelease } =
  await import("./storefront-releases.serverFn");

type Result = {
  success: boolean;
  error?: string;
  reason?: string;
  message: string;
};
const publish = (options: { allowFailingPages?: boolean } = {}) =>
  (
    publishStorefrontThemeTemplate as unknown as (args: {
      data: unknown;
    }) => Promise<Result>
  )({
    data: {
      storefrontId: SF,
      themeId: THEME,
      templateId: "00000000-0000-4000-8000-000000000003",
      expectedDraftRevisionId: "00000000-0000-4000-8000-000000000004",
      expectedDraftGeneration: 1,
      expectedReleaseGeneration: 1,
      ...options,
    },
  });
const rollBack = (releaseId: string) =>
  (
    activateStorefrontRelease as unknown as (args: {
      data: unknown;
    }) => Promise<Result>
  )({
    data: {
      storefrontId: SF,
      releaseId,
      expectedActiveReleaseId: state.active,
    },
  });

const releaseId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function addRelease(release: Release): string {
  const id = releaseId(++state.seq);
  state.releases.set(id, release);
  return id;
}

/** As the DAL decides, over the in-memory releases. */
async function fakePublishTemplate(data: {
  verifyProductionBuild: (build: {
    themeBuildId: string;
    artifactPrefix: string;
  }) => Promise<void>;
  deploymentPolicyRequired: boolean;
  stage: (target: unknown) => Promise<void>;
  beforeSwitch: () => Promise<void>;
}) {
  const active = state.active ? state.releases.get(state.active)! : null;
  const record = {
    deployedThemeBuildId: readDeployedThemeBuildId(active?.metadata),
    deployedPolicyVersion: readDeployedThemeWorkerPolicyVersion(
      active?.metadata,
    ),
  };
  if (
    active &&
    isPublishAlreadyLive({
      templateUnchanged: active.content === state.content,
      sourceUnchanged: true,
      activeReleaseSourceRevisionId: "src",
      activeReleaseThemeBuildId: active.themeBuildId,
      ...record,
      sourceRevisionId: "src",
      themeBuildId: BUILD,
      deploymentPolicyRequired: data.deploymentPolicyRequired,
    })
  ) {
    return { unchanged: true, releaseId: state.active, themeBuildId: BUILD };
  }
  // Before anything is written, as the DAL runs it, and skipped as the DAL
  // skips it for the live build already deployed under the current policy.
  if (
    !(
      active?.themeBuildId === BUILD &&
      isDeployedUnderCurrentPolicy(active.metadata, BUILD)
    )
  ) {
    await data.verifyProductionBuild({
      themeBuildId: BUILD,
      artifactPrefix: PREFIX,
    });
  }
  const previousActiveReleaseId = state.active;
  // As the DAL asks: once, before anything is written.
  await data.stage({
    releaseId: releaseId(state.seq + 1),
    themeBuildId: BUILD,
    sourceRevisionId: "src",
    contentPublicationId: null,
    previousDeployed: {
      themeBuildId: record.deployedThemeBuildId,
      policyVersion: record.deployedPolicyVersion,
      siteSecretVersions: null,
    },
  });
  await data.beforeSwitch();
  const id = addRelease({
    themeBuildId: BUILD,
    content: state.content,
    metadata: null,
  });
  state.active = id;
  return {
    unchanged: false,
    releaseId: id,
    themeBuildId: BUILD,
    releaseGeneration: 2,
    releaseCreated: true,
    previousActiveReleaseId,
    previousDeployedThemeBuildId: record.deployedThemeBuildId,
    previousDeployedPolicyVersion: record.deployedPolicyVersion,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.releases.clear();
  state.active = null;
  state.seq = 0;
  state.content = "c1";
  state.workerFlags = ["nodejs_compat"];
  state.deployOutcome = "ok";
  state.prepareOutcome = "ok";
  state.order.length = 0;
  state.deployerKind = "sandbox-wrangler";
  state.r2Throws = false;
  state.uploads.length = 0;
  dal.publishTemplate.mockImplementation(fakePublishTemplate);
  pageCheck.checkUnreleasedPages.mockResolvedValue(null);
  pageCheck.checkFirstReleasePages.mockResolvedValue(null);
  dal.restoreFailedPublish.mockImplementation(
    async (args: { previousActiveReleaseId: string | null }) => {
      state.active = args.previousActiveReleaseId;
    },
  );
  releaseDal.acquireDeploymentLease.mockImplementation(async () => true);
  releaseDal.beginDeploymentSwitch.mockImplementation(async () => true);
  releaseDal.releaseDeploymentLease.mockImplementation(async () => undefined);
  releaseDal.recordDeployedThemeBuild.mockImplementation(
    async (args: {
      releaseId: string;
      themeBuildId: string;
      deploymentPolicyApplied: boolean;
    }) => {
      const release = state.releases.get(args.releaseId)!;
      release.metadata = withDeployedThemeBuildId(
        release.metadata,
        args.themeBuildId,
        args.deploymentPolicyApplied,
      );
      return true;
    },
  );
  releaseDal.getById.mockImplementation(async (_sf: string, id: string) => {
    const release = state.releases.get(id);
    return release
      ? {
          id,
          themeId: THEME,
          themeBuildId: release.themeBuildId,
          contentPublicationId: null,
        }
      : null;
  });
  releaseDal.activateRelease.mockImplementation(
    async (args: { releaseId: string; expectedActiveReleaseId: string | null }) => {
      if (state.active !== args.expectedActiveReleaseId) {
        throw new Error("Another release was activated first.");
      }
      state.active = args.releaseId;
      return {};
    },
  );
});

/** A release deployed before the policy: a build id and nothing else. */
const LEGACY = { deployedThemeBuildId: BUILD };

describe("publishing over a Worker deployed before the deployment policy", () => {
  it("uploads exactly once, then skips both the unchanged publish and a content-only publish", async () => {
    state.active = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });

    // Same content, same build: not "already published", since the Worker
    // went out under an older policy. One upload, with the platform flag.
    const first = await publish();
    expect(first).toMatchObject({ success: true, message: "Theme published" });
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.plan).toMatchObject({
      compatibilityFlags: ["nodejs_compat"],
      platformCompatibilityFlags: ["global_fetch_strictly_public"],
    });
    const deployed = state.active!;
    expect(state.releases.get(deployed)!.metadata).toEqual({
      deployedThemeBuildId: BUILD,
      deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
    });

    // Nothing changed since: already published, no upload.
    const again = await publish();
    expect(again).toMatchObject({
      success: true,
      message: "Theme is already published",
    });
    expect(state.uploads).toHaveLength(1);
    expect(state.active).toBe(deployed);

    // Content only: a new release on the same build skips the upload and
    // carries the current-policy record forward.
    state.content = "c2";
    const contentOnly = await publish();
    expect(contentOnly).toMatchObject({ success: true });
    expect(state.uploads).toHaveLength(1);
    expect(state.active).not.toBe(deployed);
    expect(state.releases.get(state.active!)!.metadata).toMatchObject({
      deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
    });
  });

  it("refuses a build that sets global_fetch_private_origin before activating it, keeping the prior release and its record", async () => {
    const prior = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });
    state.active = prior;
    state.content = "c2";
    state.workerFlags = ["nodejs_compat", "global_fetch_private_origin"];

    const result = await publish();

    expect(result).toMatchObject({
      success: false,
      error: "PUBLISH_BUILD_REFUSED",
      reason: "CONFLICTING_COMPATIBILITY_FLAG",
      message: expect.stringMatching(
        /^CONFLICTING_COMPATIBILITY_FLAG: .*global_fetch_private_origin/,
      ),
    });
    expect(state.uploads).toEqual([]);
    expect(state.active).toBe(prior);
    expect(state.releases.size).toBe(1);
    expect(dal.restoreFailedPublish).not.toHaveBeenCalled();
    expect(state.releases.get(prior)!.metadata).toEqual(LEGACY);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("restores the prior release when the deployment fails, and leaves the new release unstamped", async () => {
    const prior = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });
    state.active = prior;
    state.content = "c2";
    state.deployOutcome = "fail";

    const result = await publish();

    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_FAILED",
    });
    expect(state.uploads).toHaveLength(1);
    expect(state.active).toBe(prior);
    const target = state.uploads[0]!.releaseId;
    expect(target).not.toBe(prior);
    expect(state.releases.get(target)!.metadata).toBeNull();
    expect(state.releases.get(prior)!.metadata).toEqual(LEGACY);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });
});

describe("a deployer that uploads ahead of the switch", () => {
  const live = () => {
    state.deployerKind = "cloudflare-api";
    state.active = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.content = "c2";
    return state.active;
  };

  it("uploads while the previous release is live, and activates right after the switch", async () => {
    const prior = live();
    const result = await publish();
    expect(result).toMatchObject({ success: true, message: "Theme published" });
    expect(state.order).toEqual([
      `upload while ${prior} is live`,
      `trial while ${prior} is live`,
      `activate for ${state.active}`,
    ]);
    expect(state.active).not.toBe(prior);
    // The whole-deploy path is not used beside it.
    expect(state.uploads).toEqual([]);
    expect(state.releases.get(state.active!)!.metadata).toMatchObject({
      deployedThemeBuildId: BUILD,
    });
  });

  it("changes nothing in D1 when the upload is refused, and says so", async () => {
    const prior = live();
    state.prepareOutcome = "fail";
    const result = await publish();
    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_FAILED",
      reason: "UPLOAD_REJECTED",
      message: expect.stringContaining("The live site was not changed"),
    });
    expect(state.active).toBe(prior);
    expect(state.releases.size).toBe(1);
    expect(dal.restoreFailedPublish).not.toHaveBeenCalled();
    expect(releaseDal.releaseDeploymentLease).toHaveBeenCalledTimes(1);
    expect(waitUntil.mock.invocationCallOrder[0]).toBeLessThan(
      releaseDal.acquireDeploymentLease.mock.invocationCallOrder[0]!,
    );
  });

  it("changes nothing when another publish took its lease over while it uploaded", async () => {
    const prior = live();
    releaseDal.beginDeploymentSwitch.mockImplementation(async () => false);
    const result = await publish();
    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_BUSY",
      message: expect.stringContaining("changed nothing on the site"),
    });
    expect(state.order).toEqual([`upload while ${prior} is live`]);
    expect(state.active).toBe(prior);
    expect(state.releases.size).toBe(1);
    expect(dal.restoreFailedPublish).not.toHaveBeenCalled();
  });

  it("restores the previous release when the activation is refused", async () => {
    const prior = live();
    state.deployOutcome = "fail";
    const result = await publish();
    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_FAILED",
      message: expect.stringContaining("The previous activation was restored"),
    });
    expect(state.active).toBe(prior);
    expect(dal.restoreFailedPublish).toHaveBeenCalledTimes(1);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("uploads nothing for a publish the live Worker already serves", async () => {
    live();
    await publish();
    state.order.length = 0;
    state.content = "c3";
    expect(await publish()).toMatchObject({ success: true });
    expect(state.order).toEqual([]);
  });
});

describe("a new version whose pages answer with a server error", () => {
  const failingPages = [{ path: "/about", status: 500 }];
  const refusal = { message: "refused", failingPages };
  const live = () => {
    state.deployerKind = "cloudflare-api";
    state.content = "c2";
    state.active = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });
    return state.active;
  };

  it("is refused beside the live release, which nothing touched", async () => {
    const prior = live();
    pageCheck.checkUnreleasedPages.mockResolvedValue(refusal);

    const result = await publish();

    expect(result).toMatchObject({
      success: false,
      error: "PUBLISH_PAGES_FAILING",
      message: expect.stringContaining("/about (500)"),
      details: { kind: "publish-failing-pages", pages: failingPages },
    });
    expect(pageCheck.checkUnreleasedPages).toHaveBeenCalledWith({
      storefrontId: SF,
      release: expect.objectContaining({
        themeId: THEME,
        themeBuildId: BUILD,
        sourceRevisionId: "src",
        contentPublicationId: null,
      }),
      headers: { "x-trial": "1" },
    });
    expect(state.order).toEqual([
      `upload while ${prior} is live`,
      `trial while ${prior} is live`,
      "trial closed",
    ]);
    expect(state.active).toBe(prior);
    expect(state.releases.size).toBe(1);
    expect(dal.restoreFailedPublish).not.toHaveBeenCalled();
    expect(releaseDal.releaseDeploymentLease).toHaveBeenCalledTimes(1);
  });

  it("goes live unchecked when the author publishes anyway", async () => {
    const prior = live();
    pageCheck.checkUnreleasedPages.mockResolvedValue(refusal);
    expect(await publish({ allowFailingPages: true })).toMatchObject({
      success: true,
    });
    expect(pageCheck.checkUnreleasedPages).not.toHaveBeenCalled();
    expect(state.active).not.toBe(prior);
  });

  it("puts a site back to unpublished when it is its first release", async () => {
    state.deployerKind = "cloudflare-api";
    pageCheck.checkFirstReleasePages.mockResolvedValue(refusal);

    expect(await publish()).toMatchObject({
      success: false,
      error: "PUBLISH_PAGES_FAILING",
      details: { pages: failingPages },
    });
    expect(state.active).toBeNull();
    expect(dal.restoreFailedPublish).toHaveBeenCalledTimes(1);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("does not hold up a rollback", async () => {
    const target = live();
    state.active = addRelease({
      themeBuildId: BUILD,
      content: "c2",
      metadata: null,
    });
    expect(await rollBack(target)).toMatchObject({ success: true });
    expect(pageCheck.checkUnreleasedPages).not.toHaveBeenCalled();
    expect(pageCheck.checkFirstReleasePages).not.toHaveBeenCalled();
  });
});

describe("a deployer that does not upload (operator-managed, local only)", () => {
  it("records that the release went live without the policy, so an unchanged re-publish is already published and a later real deployer uploads", async () => {
    state.active = addRelease({ themeBuildId: BUILD, content: "c1", metadata: null });
    state.content = "c2";
    state.deployerKind = "operator-managed";

    const local = await publish();

    expect(local).toMatchObject({ success: true, message: "Theme published" });
    const published = state.active!;
    expect(releaseDal.recordDeployedThemeBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        releaseId: published,
        themeBuildId: BUILD,
        deploymentPolicyApplied: false,
      }),
    );
    // The release-went-live marker resolveCarriedRevisions reads, and no
    // policy: Morph uploaded nothing.
    expect(state.releases.get(published)!.metadata).toEqual({
      deployedThemeBuildId: BUILD,
    });

    // Nothing changed: already published, no new release.
    const again = await publish();
    expect(again).toMatchObject({
      success: true,
      message: "Theme is already published",
    });
    expect(state.active).toBe(published);

    // Real credentials now, same D1: the same build is not taken as
    // deployed under the policy, so a content-only publish uploads.
    state.deployerKind = "sandbox-wrangler";
    state.uploads.length = 0;
    state.content = "c3";
    const real = await publish();
    expect(real).toMatchObject({ success: true });
    expect(state.uploads).toHaveLength(1);
    expect(state.releases.get(state.active!)!.metadata).toEqual({
      deployedThemeBuildId: BUILD,
      deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
    });
  });

  it("records a rollback as live without the policy, and removes a policy the target carried", async () => {
    const target = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: {
        note: "launch",
        deployedThemeBuildId: BUILD,
        deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
      },
    });
    state.active = addRelease({ themeBuildId: BUILD, content: "c2", metadata: null });
    state.deployerKind = "operator-managed";

    const rolled = await rollBack(target);

    expect(rolled).toMatchObject({ success: true });
    expect(state.active).toBe(target);
    expect(releaseDal.recordDeployedThemeBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        releaseId: target,
        deploymentPolicyApplied: false,
      }),
    );
    expect(state.releases.get(target)!.metadata).toEqual({
      note: "launch",
      deployedThemeBuildId: BUILD,
    });
  });
});

/**
 * The deployment record is written after the release went live; a failure
 * to write it must not report a live publish or rollback as failed.
 */
/**
 * An unavailable deployer (its Sandbox binding or credentials missing) is not
 * the operator-managed one: it can upload nothing, so a publish over a
 * legacy record must neither be "already published" nor skip, and must not
 * report success (Codex P2 on 1d420f3).
 */
describe("an unavailable deployer over a legacy record", () => {
  it("does not call an unchanged publish already published, and fails rather than skipping", async () => {
    const prior = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.active = prior;
    state.deployerKind = "unavailable";

    const result = await publish();

    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_FAILED",
    });
    expect(state.active).toBe(prior);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("does not skip the upload of a content-only publish, and fails", async () => {
    const prior = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.active = prior;
    state.content = "c2";
    state.deployerKind = "unavailable";

    const result = await publish();

    expect(result).toMatchObject({
      success: false,
      error: "RELEASE_DEPLOYMENT_FAILED",
    });
    expect(state.active).toBe(prior);
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });
});

describe("a deployment record that cannot be written", () => {
  it("leaves a live publish successful, with a bookkeeping warning and fixed log fields", async () => {
    state.active = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.content = "c2";
    releaseDal.recordDeployedThemeBuild.mockRejectedValue(
      new Error("D1_ERROR: database is locked (secret-ish detail)"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = (await publish()) as Result & {
        data?: { bookkeepingWarning?: string };
      };

      expect(result).toMatchObject({ success: true, message: "Theme published" });
      expect(result.data?.bookkeepingWarning).toMatch(
        /^DEPLOYMENT_RECORD_NOT_WRITTEN: /,
      );
      expect(state.uploads).toHaveLength(1);
      expect(state.active).not.toBeNull();
      expect(dal.restoreFailedPublish).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        "[storefront] Deployment record not written",
        {
          code: "DEPLOYMENT_RECORD_NOT_WRITTEN",
          storefrontId: SF,
          releaseId: state.active,
          themeBuildId: BUILD,
          attempts: 3,
        },
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret-ish");
    } finally {
      error.mockRestore();
    }
  });

  it("leaves a live rollback successful, inside the lease, with a bookkeeping warning", async () => {
    const target = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.active = addRelease({ themeBuildId: BUILD, content: "c2", metadata: null });
    releaseDal.recordDeployedThemeBuild.mockRejectedValue(new Error("D1_ERROR"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rolled = (await rollBack(target)) as Result & {
        data?: { bookkeepingWarning?: string };
      };

      expect(rolled).toMatchObject({ success: true });
      expect(rolled.data?.bookkeepingWarning).toMatch(
        /^DEPLOYMENT_RECORD_NOT_WRITTEN: /,
      );
      expect(state.active).toBe(target);
      expect(
        releaseDal.recordDeployedThemeBuild.mock.invocationCallOrder[0],
      ).toBeLessThan(
        releaseDal.releaseDeploymentLease.mock.invocationCallOrder[0]!,
      );
      // Fails safe: no record, so the next publish of this build uploads.
      releaseDal.recordDeployedThemeBuild.mockImplementation(async () => true);
      state.content = "c3";
      state.uploads.length = 0;
      await publish();
      expect(state.uploads).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });
});

/**
 * The production build check reads the build's Worker config from R2. A
 * content-only publish of the live build, recorded as deployed under the
 * current policy, was checked when it was deployed and does not read it.
 */
describe("the production build check on a content-only publish", () => {
  it("is skipped for the live build already deployed under the current policy", async () => {
    state.active = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: {
        deployedThemeBuildId: BUILD,
        deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
      },
    });
    state.content = "c2";
    state.r2Throws = true;

    const result = await publish();

    expect(result).toMatchObject({ success: true });
    expect(state.uploads).toEqual([]);
  });

  it("still runs for a live build recorded under an older policy", async () => {
    state.active = addRelease({ themeBuildId: BUILD, content: "c1", metadata: { ...LEGACY } });
    state.content = "c2";
    state.r2Throws = true;

    const result = await publish();

    expect(result).toMatchObject({ success: false });
    expect(state.uploads).toEqual([]);
    expect(state.releases.size).toBe(1);
  });
});

describe("rolling back to a release deployed before the deployment policy", () => {
  it("stamps the policy after its upload, so the next publish of that build does not upload again", async () => {
    const legacy = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });
    state.active = addRelease({
      themeBuildId: BUILD,
      content: "c2",
      metadata: {
        deployedThemeBuildId: BUILD,
        deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
      },
    });

    const rolled = await rollBack(legacy);

    expect(rolled).toMatchObject({ success: true });
    expect(state.active).toBe(legacy);
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.plan).toMatchObject({
      platformCompatibilityFlags: ["global_fetch_strictly_public"],
    });
    expect(state.releases.get(legacy)!.metadata).toEqual({
      deployedThemeBuildId: BUILD,
      deployedThemeWorkerPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
    });
    // Recorded inside the deployment lease.
    expect(
      releaseDal.recordDeployedThemeBuild.mock.invocationCallOrder[0],
    ).toBeLessThan(
      releaseDal.releaseDeploymentLease.mock.invocationCallOrder[0]!,
    );

    // The rolled-back release serves "c1"; publishing "c3" on the same build
    // is content-only and skips the upload.
    state.content = "c3";
    const next = await publish();
    expect(next).toMatchObject({ success: true });
    expect(state.uploads).toHaveLength(1);
  });

  it("refuses a rollback to a build that sets global_fetch_private_origin before claiming it", async () => {
    const legacy = addRelease({
      themeBuildId: BUILD,
      content: "c1",
      metadata: { ...LEGACY },
    });
    const current = addRelease({
      themeBuildId: BUILD,
      content: "c2",
      metadata: null,
    });
    state.active = current;
    state.workerFlags = ["global_fetch_private_origin"];

    const rolled = await rollBack(legacy);

    expect(rolled).toMatchObject({
      success: false,
      error: "RELEASE_NOT_ACTIVATABLE",
      reason: "CONFLICTING_COMPATIBILITY_FLAG",
    });
    expect(state.active).toBe(current);
    expect(state.uploads).toEqual([]);
    expect(releaseDal.activateRelease).not.toHaveBeenCalled();
    expect(state.releases.get(legacy)!.metadata).toEqual(LEGACY);
  });
});
