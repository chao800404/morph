import { describe, expect, it } from "vitest";
import {
  canSkipThemeWorkerDeployment,
  isPublishAlreadyLive,
  readDeployedThemeBuildId,
  readDeployedThemeWorkerPolicyVersion,
  THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
  withDeployedThemeBuildId,
} from "./theme-worker-deployment-state";

const CURRENT = THEME_WORKER_DEPLOYMENT_POLICY_VERSION;

describe("theme worker deployment state", () => {
  it("skips only when the Worker already runs exactly this build", () => {
    expect(
      canSkipThemeWorkerDeployment({
        deployedThemeBuildId: "bld_1",
        deployedPolicyVersion: CURRENT,
        deploymentPolicyRequired: true,
        releaseThemeBuildId: "bld_1",
      }),
    ).toBe(true);
  });

  it("deploys when nothing has ever been recorded", () => {
    // The active release is not evidence of what the Worker received: a deploy
    // can fail after the release is activated. An unrecorded storefront must
    // always deploy.
    expect(
      canSkipThemeWorkerDeployment({
        deployedThemeBuildId: null,
        deployedPolicyVersion: CURRENT,
        deploymentPolicyRequired: true,
        releaseThemeBuildId: "bld_1",
      }),
    ).toBe(false);
  });

  it("deploys when the recorded build differs", () => {
    expect(
      canSkipThemeWorkerDeployment({
        deployedThemeBuildId: "bld_1",
        deployedPolicyVersion: CURRENT,
        deploymentPolicyRequired: true,
        releaseThemeBuildId: "bld_2",
      }),
    ).toBe(false);
  });

  it("deploys rather than trusting a blank or missing id", () => {
    for (const [deployed, target] of [
      ["", "bld_1"],
      ["   ", "bld_1"],
      ["bld_1", ""],
      ["bld_1", undefined],
      [undefined, undefined],
    ] as const) {
      expect(
        canSkipThemeWorkerDeployment({
          deployedThemeBuildId: deployed,
          deployedPolicyVersion: CURRENT,
          deploymentPolicyRequired: true,
          releaseThemeBuildId: target,
        }),
      ).toBe(false);
    }
  });

  it("reads the recorded build back out of storefront metadata", () => {
    expect(readDeployedThemeBuildId({ deployedThemeBuildId: "bld_9" })).toBe(
      "bld_9",
    );
    expect(readDeployedThemeBuildId({})).toBeNull();
    expect(readDeployedThemeBuildId(null)).toBeNull();
    expect(readDeployedThemeBuildId({ deployedThemeBuildId: 42 })).toBeNull();
  });

  it("records without discarding unrelated storefront metadata", () => {
    expect(
      withDeployedThemeBuildId({ accessMode: "private" }, "bld_2"),
    ).toEqual({
      accessMode: "private",
      deployedThemeBuildId: "bld_2",
      deployedThemeWorkerPolicyVersion: CURRENT,
    });
  });

  /**
   * The deployment policy (global_fetch_strictly_public, version 1): what the
   * platform adds to a deployment is not in the build id, so a Worker
   * deployed before it must be redeployed by the next publish, once.
   */
  describe("the deployment policy version", () => {
    it("is 1, the version that added global_fetch_strictly_public", () => {
      expect(THEME_WORKER_DEPLOYMENT_POLICY_VERSION).toBe(1);
    });

    it("deploys a build recorded before the policy existed, or under another one", () => {
      for (const deployedPolicyVersion of [null, undefined, 0, CURRENT + 1]) {
        expect(
          canSkipThemeWorkerDeployment({
            deployedThemeBuildId: "bld_1",
            deployedPolicyVersion,
            releaseThemeBuildId: "bld_1",
            deploymentPolicyRequired: true,
          }),
          String(deployedPolicyVersion),
        ).toBe(false);
      }
    });

    it("forces exactly one redeploy: the record written after it lets the next publish skip", () => {
      // Recorded before this change: a build id and nothing else.
      const before = { deployedThemeBuildId: "bld_1" };
      expect(
        canSkipThemeWorkerDeployment({
          deployedThemeBuildId: readDeployedThemeBuildId(before),
          deployedPolicyVersion: readDeployedThemeWorkerPolicyVersion(before),
          releaseThemeBuildId: "bld_1",
          deploymentPolicyRequired: true,
        }),
      ).toBe(false);
      // The redeploy succeeds and is recorded.
      const after = withDeployedThemeBuildId(before, "bld_1");
      expect(
        canSkipThemeWorkerDeployment({
          deployedThemeBuildId: readDeployedThemeBuildId(after),
          deployedPolicyVersion: readDeployedThemeWorkerPolicyVersion(after),
          releaseThemeBuildId: "bld_1",
          deploymentPolicyRequired: true,
        }),
      ).toBe(true);
    });

    // An operator-managed (local) deployer uploads nothing, so its records
    // carry no policy and a skip there does not wait for one.
    it("does not require the policy where the deployer uploads nothing", () => {
      expect(
        canSkipThemeWorkerDeployment({
          deployedThemeBuildId: "bld_1",
          deployedPolicyVersion: null,
          releaseThemeBuildId: "bld_1",
          deploymentPolicyRequired: false,
        }),
      ).toBe(true);
      expect(
        canSkipThemeWorkerDeployment({
          deployedThemeBuildId: "bld_1",
          deployedPolicyVersion: null,
          releaseThemeBuildId: "bld_2",
          deploymentPolicyRequired: false,
        }),
      ).toBe(false);
    });

    it("records the build always, and the policy only when the deployer uploaded", () => {
      const stamped = withDeployedThemeBuildId(
        { note: "keep", deployedThemeWorkerPolicyVersion: CURRENT },
        "bld_3",
        false,
      );
      expect(stamped).toEqual({ note: "keep", deployedThemeBuildId: "bld_3" });
      expect(withDeployedThemeBuildId({ note: "keep" }, "bld_3", true)).toEqual({
        note: "keep",
        deployedThemeBuildId: "bld_3",
        deployedThemeWorkerPolicyVersion: CURRENT,
      });
    });

    it("reads only an integer version back", () => {
      expect(
        readDeployedThemeWorkerPolicyVersion({
          deployedThemeWorkerPolicyVersion: 1,
        }),
      ).toBe(1);
      for (const value of ["1", 1.5, null, true]) {
        expect(
          readDeployedThemeWorkerPolicyVersion({
            deployedThemeWorkerPolicyVersion: value,
          }),
        ).toBeNull();
      }
      expect(readDeployedThemeWorkerPolicyVersion({})).toBeNull();
      expect(readDeployedThemeWorkerPolicyVersion(null)).toBeNull();
    });
  });
});
describe("isPublishAlreadyLive (REL-02)", () => {
  const live = {
    templateUnchanged: true,
    sourceUnchanged: true,
    activeReleaseSourceRevisionId: "src_1",
    activeReleaseThemeBuildId: "bld_1",
    deployedThemeBuildId: "bld_1",
    deployedPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
    sourceRevisionId: "src_1",
    themeBuildId: "bld_1",
    deploymentPolicyRequired: true,
  } as const;

  it("checks the verified static activation instead of a deployment record", () => {
    const verified = { ...live, deployedThemeBuildId: null, verifiedStaticActivation: "bld_1" };
    expect(isPublishAlreadyLive(verified)).toBe(true);
    expect(isPublishAlreadyLive({ ...verified, activeReleaseThemeBuildId: "changed" })).toBe(false);
    expect(isPublishAlreadyLive({ ...live, verifiedStaticActivation: null })).toBe(false);
  });

  it("is true only when the Worker is running this exact build", () => {
    expect(isPublishAlreadyLive(live)).toBe(true);
  });

  // The deployment policy: a Worker running this build, but deployed before
  // the platform's current settings, is redeployed rather than called live.
  it("is false when the build went out under an older deployment policy", () => {
    expect(
      isPublishAlreadyLive({ ...live, deployedPolicyVersion: null }),
    ).toBe(false);
    expect(
      isPublishAlreadyLive({
        ...live,
        deployedPolicyVersion: THEME_WORKER_DEPLOYMENT_POLICY_VERSION - 1,
      }),
    ).toBe(false);
  });

  // The reported bug: D1 said published, the deploy had failed, and the retry
  // short-circuited without deploying. Nothing but editing the content could
  // get the storefront out of that state.
  it("is false when the deployment never landed", () => {
    expect(
      isPublishAlreadyLive({ ...live, deployedThemeBuildId: null }),
    ).toBe(false);
    expect(
      isPublishAlreadyLive({ ...live, deployedThemeBuildId: "bld_old" }),
    ).toBe(false);
  });

  it("is false when anything about the content differs", () => {
    expect(isPublishAlreadyLive({ ...live, templateUnchanged: false })).toBe(
      false,
    );
    expect(isPublishAlreadyLive({ ...live, sourceUnchanged: false })).toBe(
      false,
    );
    expect(
      isPublishAlreadyLive({ ...live, activeReleaseSourceRevisionId: "other" }),
    ).toBe(false);
    expect(
      isPublishAlreadyLive({ ...live, activeReleaseThemeBuildId: "other" }),
    ).toBe(false);
  });

  it("is false when there is no build to compare", () => {
    expect(isPublishAlreadyLive({ ...live, themeBuildId: null })).toBe(false);
  });
});
