import { storefrontReleaseDal } from "../dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "../dal/storefront-theme-build.dal";
import { readSiteSecretVersions } from "../secrets/storefront-secrets.server";
import { requiresStaticAstroVerification } from "./astro-static-release";
import {
  declaredSiteSecretNames,
  readDeployedSiteSecretVersions,
  staleSiteSecretNames,
  type SiteSecretVersions,
} from "./site-secret-deployment-state";

/**
 * Whether the live Theme Worker runs the vault's current site secret values
 * (server side of `site-secret-deployment-state.ts`).
 *
 * Reads versions only (`readSiteSecretVersions`), never a value: what this
 * module returns may be shown to the admin.
 */

/**
 * The secrets a build declares that the deploy recorded as `deployed` holds
 * an older value of (or none), against the vault now. Empty for a build that
 * declares none, without reading the vault.
 */
export async function staleSiteSecretsForBuild(args: {
  storefrontId: string;
  manifestJson: unknown;
  deployed: SiteSecretVersions | null;
}): Promise<string[]> {
  const declared = declaredSiteSecretNames(args.manifestJson);
  if (declared.length === 0) return [];
  const current = await readSiteSecretVersions(
    args.storefrontId,
    "publish",
    declared,
  );
  return staleSiteSecretNames({ declared, deployed: args.deployed, current });
}

/**
 * Whether a publish may skip the Worker upload as far as site secrets go:
 * false when the live deploy holds an older value of a secret the build
 * declares. Any failure to tell counts as stale, so the publish deploys
 * (the deploy reads the vault itself and refuses properly) rather than
 * report a live site that still runs the old values.
 */
export async function siteSecretsAllowSkip(args: {
  storefrontId: string;
  themeBuildId: string;
  deployed: SiteSecretVersions | null;
}): Promise<boolean> {
  try {
    const build = await storefrontThemeBuildDal.getBuildById(args.themeBuildId);
    if (!build || build.storefrontId !== args.storefrontId) return false;
    const stale = await staleSiteSecretsForBuild({
      storefrontId: args.storefrontId,
      manifestJson: build.manifestJson,
      deployed: args.deployed,
    });
    return stale.length === 0;
  } catch {
    return false;
  }
}

export type SiteSecretDeploymentStatus = {
  /** The release that is live, or null when nothing is. */
  liveReleaseId: string | null;
  /**
   * Declared secrets the live Worker holds an older value of, sorted. Names
   * only. Empty when nothing is live, the live site is static, or this
   * server's deployer injects no secrets.
   */
  staleSecretNames: string[];
  /**
   * Whether "redeploy to apply secrets" can run here: a Worker release is
   * live and this server's deployer uploads (not the local operator-managed
   * one, which injects nothing).
   */
  redeployAvailable: boolean;
};

/**
 * The live release's site secrets against the vault, for Settings >
 * 私密金鑰 and the editor's publish confirmation.
 */
export async function getSiteSecretDeploymentStatus(args: {
  storefrontId: string;
  /** `deployerUploadsPlan` of this server's deployer. */
  deployerUploads: boolean;
}): Promise<SiteSecretDeploymentStatus> {
  const live = await storefrontReleaseDal.getActive(args.storefrontId);
  if (!live) {
    return { liveReleaseId: null, staleSecretNames: [], redeployAvailable: false };
  }
  const build = await storefrontThemeBuildDal.getBuildById(live.themeBuildId);
  if (
    !build ||
    build.storefrontId !== args.storefrontId ||
    requiresStaticAstroVerification(build) ||
    !args.deployerUploads
  ) {
    return { liveReleaseId: live.id, staleSecretNames: [], redeployAvailable: false };
  }
  return {
    liveReleaseId: live.id,
    staleSecretNames: await staleSiteSecretsForBuild({
      storefrontId: args.storefrontId,
      manifestJson: build.manifestJson,
      deployed: readDeployedSiteSecretVersions(
        (live.metadata ?? null) as Record<string, unknown> | null,
      ),
    }),
    redeployAvailable: true,
  };
}
