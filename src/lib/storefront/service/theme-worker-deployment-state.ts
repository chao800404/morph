import {
  DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY,
  type SiteSecretVersions,
} from "./site-secret-deployment-state";

/**
 * What the Theme Worker is actually running, as opposed to what D1 says should
 * be live.
 *
 * A publish that only changes content reuses the build that is already
 * deployed, so redeploying is pure cost — a container start and a wrangler
 * upload of bytes the Worker already serves. Skipping it safely needs the
 * deployed build recorded somewhere, because the active release is not
 * evidence: a deployment can fail after the release is activated, leaving D1
 * pointing at a build the Worker never received.
 *
 * Recorded on the release whose artifact was deployed. The storefront's own
 * metadata column is user-facing preferences, and a preferences write would
 * drop anything the platform hid there.
 */

/** Key the deployed build id is stored under in a release's metadata. */
export const DEPLOYED_THEME_BUILD_METADATA_KEY = "deployedThemeBuildId";

/**
 * Key the deployment policy a build was deployed under is stored with, beside
 * the build id.
 */
export const DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY =
  "deployedThemeWorkerPolicyVersion";

/**
 * The version of what the platform itself adds to every production Theme
 * Worker deployment (theme-worker-deployment-plan.ts), apart from the build's
 * bytes. Raised whenever that changes, so a Worker deployed under an older
 * policy is redeployed by the next publish even when its build is unchanged:
 * the deployed build id alone cannot say what the Worker was deployed with.
 *
 * - 1: `global_fetch_strictly_public` (same-zone content reads reach Core).
 *   Every record from before it has no version and counts as older.
 */
export const THEME_WORKER_DEPLOYMENT_POLICY_VERSION = 1;

export type StorefrontDeploymentMetadata = Record<string, unknown>;

/** Build the Worker was last successfully given, or `null` if never recorded. */
export function readDeployedThemeBuildId(
  metadata: StorefrontDeploymentMetadata | null | undefined,
): string | null {
  const value = metadata?.[DEPLOYED_THEME_BUILD_METADATA_KEY];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The deployment policy the Worker was last successfully deployed under, or
 * `null` when none is recorded (every deployment before the policy existed).
 */
export function readDeployedThemeWorkerPolicyVersion(
  metadata: StorefrontDeploymentMetadata | null | undefined,
): number | null {
  const value = metadata?.[DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * Whether a release can go live without touching the Theme Worker.
 *
 * True only when the Worker is recorded as already running exactly this build,
 * deployed under the current deployment policy. Every uncertain case — nothing
 * recorded, a different build, a missing id, an older or missing policy —
 * deploys, because a redundant deploy costs time while a skipped one that was
 * needed leaves the storefront serving the wrong bytes, or the right bytes
 * with the wrong platform settings, with no error anywhere.
 */
export function canSkipThemeWorkerDeployment(args: {
  deployedThemeBuildId: string | null | undefined;
  deployedPolicyVersion: number | null | undefined;
  releaseThemeBuildId: string | null | undefined;
  /**
   * Whether this server's deployer uploads the plan (`deployerUploadsPlan`).
   * Only then does the policy decide anything: an operator-managed (local)
   * deployment uploads nothing either way, so its record carries no policy
   * and a skip there must not wait for one.
   */
  deploymentPolicyRequired: boolean;
}): boolean {
  const deployed = args.deployedThemeBuildId;
  const target = args.releaseThemeBuildId;
  if (typeof deployed !== "string" || deployed.trim() === "") return false;
  if (typeof target !== "string" || target.trim() === "") return false;
  if (
    args.deploymentPolicyRequired &&
    args.deployedPolicyVersion !== THEME_WORKER_DEPLOYMENT_POLICY_VERSION
  ) {
    return false;
  }
  return deployed === target;
}

/**
 * Whether a record says the Worker runs exactly this build under the current
 * deployment policy: what a skip under a real deployer needs, and what
 * proves the build already passed the production checks when it was
 * deployed.
 */
export function isDeployedUnderCurrentPolicy(
  metadata: StorefrontDeploymentMetadata | null | undefined,
  themeBuildId: string | null | undefined,
): boolean {
  return (
    typeof themeBuildId === "string" &&
    themeBuildId !== "" &&
    readDeployedThemeBuildId(metadata) === themeBuildId &&
    readDeployedThemeWorkerPolicyVersion(metadata) ===
      THEME_WORKER_DEPLOYMENT_POLICY_VERSION
  );
}

/**
 * The record a successful deployment leaves on its release, as
 * `storefrontReleaseDal.recordDeployedThemeBuild` writes it (atomically, in
 * SQL); this is the same rule over an object, for callers and tests that hold
 * one.
 *
 * Two meanings, written apart:
 * - the build id says the release went live (a publish that was not
 *   restored, a rollback that landed). `resolveCarriedRevisions` and the
 *   unchanged-publish check read it, so it is written whatever the deployer.
 * - the policy version says Morph uploaded the Worker with the current
 *   platform settings. It is written only when the deployer uploaded
 *   (`deploymentPolicyApplied`); otherwise any earlier version is removed,
 *   so a later real deployer uploads.
 *
 * Written only on success: recording an attempt would make the next publish
 * skip a deploy that never landed.
 */
export function withDeployedThemeBuildId<
  T extends StorefrontDeploymentMetadata,
>(
  metadata: T | null | undefined,
  themeBuildId: string,
  deploymentPolicyApplied = true,
  /**
   * The vault versions of the site secrets the deploy injected
   * (`site-secret-deployment-state.ts`); kept only beside the policy, since
   * only an uploading deployer injects secrets. Absent, any earlier record
   * is removed, so the live secrets count as unknown (stale).
   */
  siteSecretVersions: SiteSecretVersions | null = null,
): T {
  const {
    [DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY]: _previous,
    [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: _previousSecrets,
    ...rest
  } = (metadata ?? {}) as StorefrontDeploymentMetadata;
  return {
    ...rest,
    [DEPLOYED_THEME_BUILD_METADATA_KEY]: themeBuildId,
    ...(deploymentPolicyApplied
      ? {
          [DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY]:
            THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
        }
      : {}),
    ...(deploymentPolicyApplied && siteSecretVersions
      ? { [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: { ...siteSecretVersions } }
      : {}),
  } as unknown as T;
}

/**
 * Whether a publish has nothing left to do.
 *
 * Content identity alone is not enough. A publish writes D1 and then deploys;
 * if the deploy failed, every identity below still matches on the retry, so
 * reporting "already published" skipped the deploy and left the active release
 * naming a build the Worker never received. The only way out was to change the
 * content so the identities differed — which is not a recovery, it is a
 * workaround for a state the publish refused to re-enter.
 *
 * So the deployed build is part of the question, and so is the deployment
 * policy it went out under: a Worker deployed before the platform's current
 * settings existed is not live in the sense a publish promises.
 */
export function isPublishAlreadyLive(args: {
  verifiedStaticActivation?: string | null;
  templateUnchanged: boolean;
  sourceUnchanged: boolean;
  activeReleaseSourceRevisionId: string | null | undefined;
  activeReleaseThemeBuildId: string | null | undefined;
  deployedThemeBuildId: string | null | undefined;
  deployedPolicyVersion: number | null | undefined;
  sourceRevisionId: string | null | undefined;
  themeBuildId: string | null | undefined;
  /** As in `canSkipThemeWorkerDeployment`. */
  deploymentPolicyRequired: boolean;
}): boolean {
  return (
    args.templateUnchanged &&
    args.sourceUnchanged &&
    args.activeReleaseSourceRevisionId === args.sourceRevisionId &&
    args.activeReleaseThemeBuildId === args.themeBuildId &&
    (args.verifiedStaticActivation !== undefined
      ? Boolean(
          args.verifiedStaticActivation &&
          args.verifiedStaticActivation === args.themeBuildId,
        )
      : canSkipThemeWorkerDeployment({
          deployedThemeBuildId: args.deployedThemeBuildId,
          deployedPolicyVersion: args.deployedPolicyVersion,
          releaseThemeBuildId: args.themeBuildId,
          deploymentPolicyRequired: args.deploymentPolicyRequired,
        }))
  );
}
