import { describe, expect, it } from "vitest";
import {
  DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY,
  declaredSiteSecretNames,
  readDeployedSiteSecretVersions,
  staleSiteSecretNames,
} from "./site-secret-deployment-state";
import { withDeployedThemeBuildId } from "./theme-worker-deployment-state";

/**
 * Which site secrets the live Theme Worker runs an older value of: a vault
 * change after the deploy is only applied by a new deploy, and only the
 * secrets the live build declares count (a value the Worker never receives
 * cannot be stale in it).
 */

const versions = (entries: Record<string, number>) =>
  new Map(Object.entries(entries));

describe("staleSiteSecretNames", () => {
  it("names a declared secret whose vault value changed after the deploy", () => {
    expect(
      staleSiteSecretNames({
        declared: ["ANTHROPIC_API_KEY", "CONTACT_TO"],
        deployed: { ANTHROPIC_API_KEY: 2, CONTACT_TO: 1 },
        current: versions({ ANTHROPIC_API_KEY: 3, CONTACT_TO: 1 }),
      }),
    ).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("ignores a vault change to a secret the live build does not declare", () => {
    expect(
      staleSiteSecretNames({
        declared: ["ANTHROPIC_API_KEY"],
        deployed: { ANTHROPIC_API_KEY: 2 },
        current: versions({ ANTHROPIC_API_KEY: 2, OPENAI_API_KEY: 9 }),
      }),
    ).toEqual([]);
  });

  it("names a declared secret that was cleared after the deploy", () => {
    expect(
      staleSiteSecretNames({
        declared: ["CONTACT_TO"],
        deployed: { CONTACT_TO: 4 },
        current: versions({}),
      }),
    ).toEqual(["CONTACT_TO"]);
  });

  it("names every declared secret when the deploy recorded none (deployed before tracking)", () => {
    expect(
      staleSiteSecretNames({
        declared: ["B_KEY", "A_KEY"],
        deployed: null,
        current: versions({ A_KEY: 1, B_KEY: 1 }),
      }),
    ).toEqual(["A_KEY", "B_KEY"]);
  });

  it("is empty for a build that declares no secret, whatever the record", () => {
    expect(
      staleSiteSecretNames({
        declared: [],
        deployed: null,
        current: versions({ A_KEY: 5 }),
      }),
    ).toEqual([]);
  });
});

describe("readDeployedSiteSecretVersions", () => {
  it("reads the recorded name → version map", () => {
    expect(
      readDeployedSiteSecretVersions({
        [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: { A_KEY: 1, B_KEY: 7 },
      }),
    ).toEqual({ A_KEY: 1, B_KEY: 7 });
  });

  it("treats a missing or malformed record as none (fail safe: stale)", () => {
    for (const value of [
      undefined,
      null,
      "A_KEY=1",
      [1],
      { A_KEY: "1" },
      { A_KEY: 1.5 },
      { A_KEY: -1 },
    ]) {
      expect(
        readDeployedSiteSecretVersions(
          value === undefined
            ? {}
            : { [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: value },
        ),
      ).toBeNull();
    }
    expect(readDeployedSiteSecretVersions(null)).toBeNull();
  });
});

describe("declaredSiteSecretNames", () => {
  it("reads the secret names a build's manifest declares", () => {
    expect(
      declaredSiteSecretNames({
        siteBindings: {
          bindings: [],
          secrets: [{ name: "ANTHROPIC_API_KEY" }, { name: "CONTACT_TO" }],
          ignoredRoutingKeys: [],
        },
      }),
    ).toEqual(["ANTHROPIC_API_KEY", "CONTACT_TO"]);
  });

  it("is empty for a manifest with no or an unreadable declaration", () => {
    expect(declaredSiteSecretNames({})).toEqual([]);
    expect(declaredSiteSecretNames(null)).toEqual([]);
    expect(declaredSiteSecretNames({ siteBindings: "nope" })).toEqual([]);
  });
});

describe("the deployment record of site secret versions", () => {
  it("keeps names and versions only, beside the build and policy", () => {
    expect(
      withDeployedThemeBuildId({ note: "n" }, "bld", true, { A_KEY: 2 }),
    ).toEqual({
      note: "n",
      deployedThemeBuildId: "bld",
      deployedThemeWorkerPolicyVersion: 1,
      [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: { A_KEY: 2 },
    });
  });

  it("drops an earlier record when the deployer injected nothing", () => {
    expect(
      withDeployedThemeBuildId(
        { [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: { A_KEY: 2 } },
        "bld",
        false,
        { A_KEY: 3 },
      ),
    ).toEqual({ deployedThemeBuildId: "bld" });
    expect(
      withDeployedThemeBuildId(
        { [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: { A_KEY: 2 } },
        "bld",
        true,
      ),
    ).toEqual({
      deployedThemeBuildId: "bld",
      deployedThemeWorkerPolicyVersion: 1,
    });
  });
});
