import {
  requiresStaticAstroVerification,
  verifyRegisteredStaticPagesArtifact,
  verifyStaticAstroRelease,
  type StaticActivation,
} from "./astro-static-release";
import { artifactStorageKey } from "../compiler/artifact-storage-key.mjs";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  openStoredArtifact,
  readStoredArtifactBody,
} from "../compiler/stored-artifact-object";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import {
  planThemeWorkerDeployment,
  productionCompatibilityFlagConflict,
  type ThemeWorkerDeploymentPlanFailureReason,
} from "./theme-worker-deployment-plan";
import type {
  PreparedThemeWorkerDeployment,
  ThemeWorkerDeployer,
  ThemeWorkerDeploymentFailureReason,
  ThemeWorkerDeploymentRequest,
  ThemeWorkerTrial,
} from "./theme-worker-deployer.types";
import type { FailingPage } from "../publish-failing-pages";
import { deployerUploadsPlan } from "./theme-worker-deployer.types";
import { readManifestSiteBindings } from "../site-bindings/site-binding-admission";
import type {
  ResolvedSiteBinding,
  SiteBindingDeclaration,
} from "../site-bindings/site-binding-types";
import type {
  SiteMigrationFailureCode,
  SiteMigrationOutcome,
  SiteMigrationRefusal,
} from "../site-bindings/site-d1-migrations";

/**
 * Path of the Worker config the build toolchain generates inside the artifact.
 * It is read from the immutable artifact rather than regenerated, so what is
 * deployed always matches what was actually built.
 */
export const GENERATED_WORKER_CONFIG_PATH = "runtime/server/wrangler.json";

/** Both activation callers restore their own CAS claim after deployment failure. */
export async function deployWithRecovery<
  T extends { success: boolean; message?: string },
>({
  deploy,
  restore,
}: {
  deploy: () => Promise<T>;
  restore: () => Promise<unknown>;
}): Promise<T | { success: false; message: string; deploymentDrift: boolean }> {
  let outcome: T | { success: false; message: string };
  try {
    outcome = await deploy();
  } catch {
    outcome = { success: false, message: "Deployment failed unexpectedly." };
  }
  if (outcome.success) return outcome as T;
  try {
    await restore();
    return {
      ...outcome,
      success: false,
      message: outcome.message ?? "Deployment failed.",
      deploymentDrift: false,
    };
  } catch {
    return {
      ...outcome,
      success: false,
      message: outcome.message ?? "Deployment failed.",
      deploymentDrift: true,
    };
  }
}

export type ReleaseActivationFailureReason =
  | "RELEASE_NOT_FOUND"
  | "BUILD_NOT_DEPLOYABLE"
  | "WORKER_CONFIG_UNREADABLE"
  | "PLAN_REJECTED"
  | "DEPLOY_FAILED"
  | "SITE_MIGRATION_REFUSED"
  /** Pages answer with a server error in the version about to go live. */
  | "PAGES_FAILING"
  | "ACTIVATION_CONFLICT"
  /** Another deployment holds, or took over, the storefront's lease. */
  | "DEPLOYMENT_BUSY";

/**
 * Which rule refused, under PLAN_REJECTED, what the deployer reported,
 * under DEPLOY_FAILED, or which site migration check refused, under
 * SITE_MIGRATION_REFUSED. Kept so a publish can name the reason instead of a
 * generic failure.
 */
export type ReleaseDeploymentFailureDetail =
  | ThemeWorkerDeploymentPlanFailureReason
  | ThemeWorkerDeploymentFailureReason
  | SiteMigrationFailureCode;

export type ReleaseActivationResult =
  | {
      success: true;
      releaseId: string;
      scriptName: string | null;
      deploymentId: string | null;
      /**
       * Set when the release went live but its deployment record could not
       * be written (`recordDeploymentOrWarn`).
       */
      bookkeepingWarning?: string;
    }
  | {
      success: false;
      reason: ReleaseActivationFailureReason;
      detail?: ReleaseDeploymentFailureDetail;
      message: string;
      /**
       * True when the Theme Worker was replaced but D1 was not updated, so the
       * deployed bytes and `active_release_id` disagree and need reconciling.
       */
      deploymentDrift?: boolean;
    };

import {
  DEPLOYMENT_LEASE_BUSY_MESSAGE,
  DeploymentLeaseLostError,
  withDeploymentLease,
  type DeploymentLeasePorts,
  type DeploymentLeaseResult,
  type HeldDeploymentLease,
} from "./deployment-lease";

export type ReleaseReconcilerPorts = Readonly<{
  getRelease(releaseId: string): Promise<{
    id: string;
    storefrontId: string;
    themeId: string;
    sourceRevisionId?: string;
    themeBuildId: string;
    /**
     * The release's content publication. Required so every caller states
     * it: a build that registers static pages is only deployed for the
     * content its HTML was built from (`staticPagesContentMismatch`).
     */
    contentPublicationId: string | null;
  } | null>;
  getBuild(buildId: string): Promise<{
    id: string;
    storefrontId: string;
    status: string;
    themeId?: string;
    compilerId?: string | null;
    sourceRevisionId?: string;
    artifactPrefix: string | null;
    manifestJson: unknown;
    contentPublicationId?: string | null;
    contentDependency?: string | null;
  } | null>;
  activateRelease(args: {
    storefrontId: string;
    releaseId: string;
    expectedActiveReleaseId: string | null;
    staticActivation?: StaticActivation;
  }): Promise<unknown>;
  /**
   * Serialises deployments for one storefront.
   *
   * Optional so a caller that never deploys — a smoke harness, a test that
   * only exercises activation — is not forced to implement it. Production
   * wiring must provide it; without it the activate-and-deploy sequence is
   * only guarded at the pointer flip. See `deployment-lease.ts`.
   */
  deploymentLease?: DeploymentLeasePorts;
  /**
   * Resolves (and, the first time, provisions) the storefront's own
   * resources for the bindings a build declares, in the publish environment
   * (site-bindings provisioning; theme-owned bindings plan §3 a, b). Throws
   * when a binding cannot be mapped or is denied; nothing is deployed then.
   * Absent, a build that declares a binding is refused at the plan
   * (`SITE_BINDING_UNMAPPED`), never deployed without it. A thrown error may
   * carry the refusal's `code` (`SiteBindingResolutionError`).
   *
   * `provision` is true for a publish only: a rollback binds what is already
   * mapped and never creates a resource.
   */
  resolveSiteBindings?(args: {
    storefrontId: string;
    environment: "publish";
    declaration: SiteBindingDeclaration;
    provision: boolean;
  }): Promise<readonly ResolvedSiteBinding[]>;
  /**
   * Core's generated `MORPH_SELF_RESOURCES` var, raw, for the deny lock the
   * deployment plan applies to every resolved binding. Absent, a release
   * that binds a resource is refused (`SITE_BINDING_DENIED`).
   */
  morphSelfResources?: unknown;
  /**
   * Records the build the Theme Worker now runs.
   *
   * Optional so a caller that never skips deployments — a smoke harness, a
   * test — is not forced to implement it. A caller that does skip must provide
   * it, or its next content-only publish would deploy again.
   */
  recordDeployedThemeBuild?(args: {
    storefrontId: string;
    releaseId: string;
    themeBuildId: string;
    /** `deployerUploadsPlan` of the deployer that just succeeded. */
    deploymentPolicyApplied: boolean;
    /**
     * The site secret versions the deploy injected, as the deployer
     * reported them (`site-secret-deployment-state.ts`); absent when it
     * reported none.
     */
    siteSecretVersions?: Readonly<Record<string, number>> | null;
  }): Promise<unknown>;
  /**
   * Recomputes `storefront_domains.route_state` for any page subdomains
   * against the newly activated release's source revision (so a rollback to a
   * release lacking a mapped route marks it `"missing"` instead of serving
   * the Theme's 404 forever).
   */
  syncMappedRouteStates?(args: {
    storefrontId: string;
    themeId: string;
    sourceRevisionId?: string;
  }): Promise<unknown>;
  /**
   * Fail-safe fallback called when `syncMappedRouteStates` throws: marks
   * mapped domains `"unverified"` so a stale `"missing"` never 404s a route
   * that exists in the newly activated release.
   */
  markMappedRoutesUnverified?(storefrontId: string): Promise<unknown>;
}>;

/**
 * Why a build's registered static HTML may not go live with this release,
 * or null when it may (or the build registers none).
 *
 * The HTML was rendered from one sealed content publication. Core serves it
 * for whichever release names the build, so the release must name that same
 * publication, and the build must have proved its HTML carries content
 * (`dependent`; `independent` or unknown proves nothing about these bytes).
 * Publish already holds this through PUBLISH_BUILD_CONTENT_MISMATCH; this is
 * the same rule at the one deploy core publish and rollback share.
 *
 * A registration that cannot be read is left to the deployment plan, which
 * refuses it as INVALID_STATIC_PAGES.
 */
export function staticPagesContentMismatch(
  build: Readonly<{
    manifestJson: unknown;
    contentPublicationId?: string | null;
    contentDependency?: string | null;
  }>,
  release: Readonly<{ contentPublicationId: string | null }>,
): string | null {
  const registered = readRegisteredStaticPages(
    build.manifestJson as CanonicalThemeBuildManifest,
  );
  if (!registered.ok || registered.pages.length === 0) return null;
  if (build.contentDependency !== "dependent") {
    return "STATIC_PAGES_CONTENT_MISMATCH: The build's static pages were not proven to be built from sealed content.";
  }
  if (
    !build.contentPublicationId ||
    build.contentPublicationId !== release.contentPublicationId
  ) {
    return "STATIC_PAGES_CONTENT_MISMATCH: The build's static pages were built from other content than this release publishes.";
  }
  return null;
}

/**
 * Refuses, by throwing the planner's own sentence, a build whose generated
 * Worker config sets the flag production cannot run with. Publish calls it
 * before it activates the release, so a refused build is never live, not
 * even until a failed deployment is restored. An unreadable config is left
 * to the deployment, which refuses it as before (WORKER_CONFIG_UNREADABLE).
 */
export async function assertProductionCompatibilityFlags(args: {
  r2Bucket: R2BucketLike | undefined;
  artifactPrefix: string;
  /** The build's manifest, when `build` is not given. */
  manifestJson?: unknown;
  build?: Parameters<typeof verifyRegisteredStaticPagesArtifact>[0]["build"];
}): Promise<void> {
  if (args.build) {
    await verifyRegisteredStaticPagesArtifact({
      bucket: args.r2Bucket,
      build: args.build,
    });
  }
  const workerConfig = await readGeneratedWorkerConfig(
    args.r2Bucket,
    args.artifactPrefix,
    args.build?.manifestJson ?? args.manifestJson,
  );
  if (workerConfig === null) return;
  const conflict = productionCompatibilityFlagConflict(workerConfig);
  if (conflict) throw new Error(conflict);
}

export const DEPLOYMENT_RECORD_FAILURE_LOG_LABEL =
  "[storefront] Deployment record not written";

/** What a caller is told when the deployment record could not be written. */
export const DEPLOYMENT_RECORD_WARNING =
  "DEPLOYMENT_RECORD_NOT_WRITTEN: The release is live, but its deployment record could not be saved; the next publish of this build will upload it again.";

/** Attempts at the deployment record before it becomes a warning. */
export const DEPLOYMENT_RECORD_ATTEMPTS = 3;

/** Waits between attempts: short, since the caller still holds the lease. */
const DEPLOYMENT_RECORD_BACKOFF_MS = [50, 150] as const;

/**
 * Writes a deployment record after the release went live, turning a failure
 * into a warning instead of a failed publish or rollback.
 *
 * The record is one idempotent UPDATE, so it is tried up to
 * DEPLOYMENT_RECORD_ATTEMPTS times with a short backoff, still under the
 * caller's lease, before giving up: a missing went-live marker lets a later
 * publish re-seal content a rollback took off (resolveCarriedRevisions), and
 * a missing policy removal can leave a stale stamp. Logged with fixed fields
 * only (ids, never the error's text, which may quote values).
 */
export async function recordDeploymentOrWarn(
  record: () => Promise<unknown> | undefined,
  ids: { storefrontId: string; releaseId: string; themeBuildId: string },
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= DEPLOYMENT_RECORD_ATTEMPTS; attempt += 1) {
    try {
      await record();
      return undefined;
    } catch {
      if (attempt < DEPLOYMENT_RECORD_ATTEMPTS) {
        await wait(DEPLOYMENT_RECORD_BACKOFF_MS[attempt - 1] ?? 150);
      }
    }
  }
  console.error(DEPLOYMENT_RECORD_FAILURE_LOG_LABEL, {
    code: "DEPLOYMENT_RECORD_NOT_WRITTEN",
    storefrontId: ids.storefrontId,
    releaseId: ids.releaseId,
    themeBuildId: ids.themeBuildId,
    attempts: DEPLOYMENT_RECORD_ATTEMPTS,
  });
  return DEPLOYMENT_RECORD_WARNING;
}

const MAPPED_ROUTE_STATE_SYNC_LOG_LABEL =
  "[storefront] Mapped route state sync failed";
const MAPPED_ROUTE_STATE_SYNC_WARNING =
  "The release is live, but page-subdomain route states could not be verified and were marked unverified.";

async function syncMappedRouteStatesOrWarn(
  ports: Pick<
    ReleaseReconcilerPorts,
    "syncMappedRouteStates" | "markMappedRoutesUnverified"
  >,
  ids: {
    storefrontId: string;
    releaseId: string;
    themeId: string;
    sourceRevisionId?: string;
  },
): Promise<string | undefined> {
  if (!ports.syncMappedRouteStates) return undefined;
  try {
    await ports.syncMappedRouteStates({
      storefrontId: ids.storefrontId,
      themeId: ids.themeId,
      sourceRevisionId: ids.sourceRevisionId,
    });
    return undefined;
  } catch {
    console.error(MAPPED_ROUTE_STATE_SYNC_LOG_LABEL, {
      code: "MAPPED_ROUTE_STATE_SYNC_FAILED",
      storefrontId: ids.storefrontId,
      releaseId: ids.releaseId,
      themeId: ids.themeId,
    });
    try {
      await ports.markMappedRoutesUnverified?.(ids.storefrontId);
    } catch {
      console.error(MAPPED_ROUTE_STATE_SYNC_LOG_LABEL, {
        code: "MAPPED_ROUTE_STATE_UNVERIFIED_FALLBACK_FAILED",
        storefrontId: ids.storefrontId,
        releaseId: ids.releaseId,
        themeId: ids.themeId,
      });
    }
    return MAPPED_ROUTE_STATE_SYNC_WARNING;
  }
}

/**
 * The Worker config a build recorded. An unchanged config is stored by the
 * earlier build its manifest names, so the manifest is required: without it
 * such a build would look like one that has no config. Bytes read from
 * another build's prefix are used only when they are the recorded ones.
 */
export async function readGeneratedWorkerConfig(
  r2Bucket: R2BucketLike | undefined,
  artifactPrefix: string,
  manifestJson: unknown,
): Promise<unknown | null> {
  if (!r2Bucket) return null;
  const files = (manifestJson as Partial<CanonicalThemeBuildManifest> | null | undefined)
    ?.files;
  const recorded = Array.isArray(files)
    ? files.find((file) => file?.path === GENERATED_WORKER_CONFIG_PATH)
    : undefined;
  if (recorded?.storedBuildId !== undefined) {
    try {
      const opened = await openStoredArtifact(
        r2Bucket,
        artifactStorageKey(artifactPrefix, recorded.path, recorded.storedBuildId),
        recorded,
      );
      return opened.ok
        ? JSON.parse(new TextDecoder().decode(await readStoredArtifactBody(opened.body)))
        : null;
    } catch {
      return null;
    }
  }
  const object = await r2Bucket.get(
    `${artifactPrefix}/${GENERATED_WORKER_CONFIG_PATH}`,
  );
  if (!object) return null;
  const text =
    typeof (object as { text?: () => Promise<string> }).text === "function"
      ? await (object as { text: () => Promise<string> }).text()
      : typeof (object as { arrayBuffer?: () => Promise<ArrayBuffer> })
            .arrayBuffer === "function"
        ? new TextDecoder().decode(
            await (
              object as { arrayBuffer: () => Promise<ArrayBuffer> }
            ).arrayBuffer(),
          )
        : null;
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export type ReleaseDeploymentOutcome =
  | {
      success: true;
      scriptName: string;
      deploymentId: string | null;
      /** As the deployer reported it (`ThemeWorkerDeploymentResult`). */
      siteSecretVersions?: Readonly<Record<string, number>>;
    }
  | {
      success: false;
      reason: Exclude<
        ReleaseActivationFailureReason,
        "ACTIVATION_CONFLICT" | "DEPLOYMENT_BUSY"
      >;
      detail?: ReleaseDeploymentFailureDetail;
      message: string;
      /** With SITE_MIGRATION_REFUSED: the file, error, bookmark or confirmation asked for. */
      siteMigration?: SiteMigrationRefusal;
      /** With PAGES_FAILING. */
      failingPages?: readonly FailingPage[];
    };

/**
 * Opens the new version's pages while it serves nobody (`publish-page-check`):
 * null when they may go live.
 */
export type ReleasePageCheck = (
  trial: Pick<ThemeWorkerTrial, "headers" | "proofPath">,
) => Promise<{ message: string; failingPages: readonly FailingPage[] } | null>;

/**
 * The resources resolved for the bindings a release's build declares, or
 * `null` when it declares none (or the declaration is unreadable: the plan
 * refuses that itself). A resolver failure is reported by message only.
 */
async function resolveSiteBindingsForRelease(
  ports: Pick<ReleaseReconcilerPorts, "resolveSiteBindings">,
  storefrontId: string,
  manifest: unknown,
  provision: boolean,
): Promise<
  | { resolved: readonly ResolvedSiteBinding[] }
  | { failure: string; code: SiteBindingResolutionFailureCode }
  | null
> {
  const declaration = readManifestSiteBindings(
    manifest as { siteBindings?: unknown } | null,
  );
  if (!declaration || "ok" in declaration) return null;
  if (declaration.bindings.length === 0) return null;
  if (!ports.resolveSiteBindings) return null;
  try {
    return {
      resolved: await ports.resolveSiteBindings({
        storefrontId,
        environment: "publish",
        declaration,
        provision,
      }),
    };
  } catch (error) {
    return {
      code: siteBindingResolutionFailureCode(error),
      failure:
        error instanceof Error
          ? error.message
          : "SITE_BINDING_UNMAPPED: The site's resources could not be resolved.",
    };
  }
}

type SiteBindingResolutionFailureCode = Extract<
  ThemeWorkerDeploymentPlanFailureReason,
  | "SITE_BINDING_UNMAPPED"
  | "SITE_BINDING_INVALID"
  | "SITE_BINDING_DENIED"
  | "SITE_EMAIL_DOMAIN_NOT_ONBOARDED"
>;

const SITE_BINDING_RESOLUTION_FAILURE_CODES: ReadonlySet<string> = new Set<SiteBindingResolutionFailureCode>([
  "SITE_BINDING_UNMAPPED",
  "SITE_BINDING_INVALID",
  "SITE_BINDING_DENIED",
  "SITE_EMAIL_DOMAIN_NOT_ONBOARDED",
]);

/** The refusal code a resolver error carries; anything else is unmapped. */
function siteBindingResolutionFailureCode(
  error: unknown,
): SiteBindingResolutionFailureCode {
  const code =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && SITE_BINDING_RESOLUTION_FAILURE_CODES.has(code)
    ? (code as SiteBindingResolutionFailureCode)
    : "SITE_BINDING_UNMAPPED";
}

/**
 * The site's own D1 migrations for one release (`runSiteD1Migrations`), run
 * after the deployment plan is approved and before the new Worker serves.
 */
export type ReleaseSiteMigrationStep = (context: {
  storefrontId: string;
  releaseId: string;
  themeBuildId: string;
  sourceRevisionId: string | null;
  manifestJson: unknown;
  /**
   * The bindings the approved plan binds: resolved once for this deploy and
   * held against Morph's own resources, so the migrations target exactly the
   * database the Worker will be bound to.
   */
  siteBindings: readonly ResolvedSiteBinding[];
}) => Promise<SiteMigrationOutcome>;

type DeployableRelease = NonNullable<
  Awaited<ReturnType<ReleaseReconcilerPorts["getRelease"]>>
>;
type DeployableBuild = NonNullable<
  Awaited<ReturnType<ReleaseReconcilerPorts["getBuild"]>>
>;

/**
 * A release whose Worker is ready and serves nobody yet, or why it cannot be.
 * `activate` is the only step a visitor sees.
 */
export type StagedReleaseDeployment =
  | Readonly<{ success: true; activate(): Promise<ReleaseDeploymentOutcome> }>
  | Extract<ReleaseDeploymentOutcome, { success: false }>;

const DEPLOYMENT_THREW = {
  success: false,
  reason: "DEPLOY_FAILED",
  message: "Deployment failed unexpectedly.",
} as const;

/** The build a release names, when it is one that can be deployed for it. */
function deployableBuild(
  release: DeployableRelease,
  build: DeployableBuild | null,
):
  | { build: DeployableBuild & { artifactPrefix: string } }
  | Extract<ReleaseDeploymentOutcome, { success: false }> {
  if (
    !build ||
    build.status !== "succeeded" ||
    !build.artifactPrefix ||
    !build.manifestJson
  ) {
    return {
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message: `Release "${release.id}" has no succeeded build artifact to deploy.`,
    };
  }
  if (build.storefrontId !== release.storefrontId) {
    return {
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message: `Release "${release.id}" references a build outside its storefront.`,
    };
  }
  // Before anything is read, claimed or deployed.
  const contentMismatch = staticPagesContentMismatch(build, release);
  if (contentMismatch) {
    return {
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message: contentMismatch,
    };
  }
  return { build: { ...build, artifactPrefix: build.artifactPrefix } };
}

/**
 * Makes one release's Worker ready without letting it serve: its artifact is
 * checked and planned, uploaded by a deployer that can upload ahead
 * (`ThemeWorkerDeployer.prepare`), and the site's own D1 migrations are
 * applied. Release state is never read or written here: the release may be
 * one D1 does not hold yet, so a refusal leaves nothing to undo.
 *
 * `siteMigrations` is publish's alone. It runs after the upload, so a refused
 * upload has not touched the site's database, and before the activation, so
 * the Worker that needs the new tables serves only once they exist. The
 * previous Worker keeps serving meanwhile, which is why site migrations must
 * stay backward compatible (plan §3e). A rollback never passes it: it rolls
 * back Worker code only, never a site's schema.
 *
 * `checkPages` is publish's alone too: it comes last, when the version has
 * the tables it needs. A rollback is how a broken site is mended, and is
 * never held up by it.
 */
export async function stageReleaseArtifact(args: {
  release: DeployableRelease;
  deployer: ThemeWorkerDeployer;
  ports: Pick<
    ReleaseReconcilerPorts,
    "getBuild" | "resolveSiteBindings" | "morphSelfResources"
  >;
  r2Bucket?: R2BucketLike;
  siteMigrations?: ReleaseSiteMigrationStep;
  checkPages?: ReleasePageCheck;
  /** The lease this runs under; its loss is thrown, not returned. */
  lease?: HeldDeploymentLease;
}): Promise<StagedReleaseDeployment> {
  const { release } = args;
  const deployable = deployableBuild(
    release,
    await args.ports.getBuild(release.themeBuildId),
  );
  if ("success" in deployable) return deployable;
  // Publish: a declared binding with no resource yet is provisioned.
  return stageDeployableRelease({ ...args, ...deployable, provision: true });
}

async function stageDeployableRelease(args: {
  release: DeployableRelease;
  build: DeployableBuild & { artifactPrefix: string };
  deployer: ThemeWorkerDeployer;
  ports: Pick<
    ReleaseReconcilerPorts,
    "resolveSiteBindings" | "morphSelfResources"
  >;
  r2Bucket?: R2BucketLike;
  siteMigrations?: ReleaseSiteMigrationStep;
  checkPages?: ReleasePageCheck;
  lease?: HeldDeploymentLease;
  provision: boolean;
}): Promise<StagedReleaseDeployment> {
  const { release, build } = args;
  try {
    await verifyRegisteredStaticPagesArtifact({
      bucket: args.r2Bucket,
      build,
    });
  } catch (error) {
    return {
      success: false,
      reason: "BUILD_NOT_DEPLOYABLE",
      message:
        error instanceof Error
          ? error.message
          : "Cannot verify the sealed static pages.",
    };
  }

  const workerConfig = await readGeneratedWorkerConfig(
    args.r2Bucket,
    build.artifactPrefix,
    build.manifestJson,
  );
  if (workerConfig === null) {
    return {
      success: false,
      reason: "WORKER_CONFIG_UNREADABLE",
      message: `Build artifact is missing a readable "${GENERATED_WORKER_CONFIG_PATH}".`,
    };
  }

  const siteBindings = await resolveSiteBindingsForRelease(
    args.ports,
    release.storefrontId,
    build.manifestJson,
    args.provision,
  );
  if (siteBindings && "failure" in siteBindings) {
    return {
      success: false,
      reason: "PLAN_REJECTED",
      detail: siteBindings.code,
      message: siteBindings.failure,
    };
  }
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: release.storefrontId,
    manifest: build.manifestJson as CanonicalThemeBuildManifest,
    workerConfig,
    selfResources: args.ports.morphSelfResources,
    ...(siteBindings ? { siteBindings: siteBindings.resolved } : {}),
  });
  if (!planned.success) {
    return {
      success: false,
      reason: "PLAN_REJECTED",
      detail: planned.reason,
      message: planned.message,
    };
  }

  let leaseLost: DeploymentLeaseLostError | undefined;
  const { lease } = args;
  const request: ThemeWorkerDeploymentRequest = {
    plan: planned.plan,
    artifactPrefix: build.artifactPrefix,
    storefrontId: release.storefrontId,
    releaseId: release.id,
    themeBuildId: build.id,
    manifest: build.manifestJson as CanonicalThemeBuildManifest,
    ...(lease
      ? {
          // A deployer reports a failed step as its own kind of failure, so
          // the loss is kept here to be told apart.
          beginSwitch: () =>
            lease.beginSwitch().catch((error: unknown) => {
              if (error instanceof DeploymentLeaseLostError) leaseLost = error;
              throw error;
            }),
        }
      : {}),
  };
  let activate = () => args.deployer.deploy(request);
  let openTrial: (() => Promise<ThemeWorkerTrial | null>) | undefined;
  if (args.deployer.prepare) {
    let prepared: PreparedThemeWorkerDeployment;
    try {
      prepared = await args.deployer.prepare(request);
    } catch {
      if (leaseLost) throw leaseLost;
      return DEPLOYMENT_THREW;
    }
    if (leaseLost) throw leaseLost;
    if (!prepared.success) {
      return {
        success: false,
        reason: "DEPLOY_FAILED",
        detail: prepared.reason,
        message: prepared.message,
      };
    }
    activate = prepared.activate;
    openTrial = prepared.openTrial;
  }

  if (args.siteMigrations) {
    // A migration changes the site's data, and its container runs on without
    // its caller.
    await lease?.beginSwitch();
    let migrated: SiteMigrationOutcome;
    try {
      migrated = await args.siteMigrations({
        storefrontId: release.storefrontId,
        releaseId: release.id,
        themeBuildId: build.id,
        sourceRevisionId: build.sourceRevisionId ?? release.sourceRevisionId ?? null,
        manifestJson: build.manifestJson,
        siteBindings: planned.plan.site?.bindings ?? [],
      });
    } catch {
      return {
        success: false,
        reason: "SITE_MIGRATION_REFUSED",
        detail: "SITE_MIGRATION_UNAVAILABLE",
        message:
          "The site's D1 migrations failed unexpectedly, so the Worker was not deployed and the previous release stays live.",
      };
    }
    if (!migrated.ok) {
      return {
        success: false,
        reason: "SITE_MIGRATION_REFUSED",
        detail: migrated.code,
        message: migrated.message,
        siteMigration: migrated,
      };
    }
  }

  if (args.checkPages && openTrial) {
    // A trial replaces the live script's deployment, so an owner that lost
    // the lease must not open one.
    await lease?.beginSwitch();
    const trial = await openTrial();
    const refused = trial && (await args.checkPages(trial));
    if (refused) {
      await trial.close();
      return { success: false, reason: "PAGES_FAILING", ...refused };
    }
  }

  return {
    success: true,
    activate: async () => {
      const deployed = await activate();
      return deployed.success
        ? {
            success: true,
            scriptName: planned.plan.scriptName,
            deploymentId: deployed.deploymentId,
            ...(deployed.siteSecretVersions
              ? { siteSecretVersions: deployed.siteSecretVersions }
              : {}),
          }
        : {
            success: false,
            reason: "DEPLOY_FAILED",
            detail: deployed.reason,
            message: deployed.message,
          };
    },
  };
}

/**
 * Claims the active release, then deploys its immutable artifact.
 *
 * The storefront's service binding points at a stable script name, so replacing
 * that script is what actually changes production — a pointer flip cannot do
 * it. That makes concurrent activations dangerous, and the CAS on
 * `active_release_id` is used as the lock that prevents them:
 *
 *  1. Upload the artifact as a version that serves nobody, where the deployer
 *     can (`prepare`). A refusal here has changed nothing.
 *  2. Claim the slot with the CAS. A second activation loses here and never
 *     replaces the script, so two deployments can never race for it.
 *  3. Let the version serve (or, for a deployer that cannot upload ahead,
 *     deploy the artifact).
 *  4. If that fails, release the claim by pointing `active_release_id` back at
 *     the previous release.
 *
 * Claiming before the script is replaced is deliberate. Replacing it first
 * would let two activations both do so while only one CAS could win, leaving
 * the loser's bytes live under the winner's release id — divergence that
 * nothing could detect. The cost is a short window where `active_release_id`
 * names a release whose bytes do not serve yet; uploading before the claim
 * keeps the bytes' transport out of it.
 */
/**
 * Activates a release and deploys it, holding the storefront's deployment
 * lease for the whole sequence.
 *
 * The CAS inside only decides who may move the pointer; it says nothing about
 * who is uploading. Without the lease a second request reads the pointer the
 * first just wrote, passes its own CAS and deploys concurrently, and the
 * storefront ends up naming one release while running another's build.
 */
export async function activateReleaseWithDeployment(args: {
  releaseId: string;
  expectedActiveReleaseId: string | null;
  deployer: ThemeWorkerDeployer;
  ports: ReleaseReconcilerPorts;
  r2Bucket?: R2BucketLike;
  astroThemes?: boolean;
}): Promise<ReleaseActivationResult> {
  const lease = args.ports.deploymentLease;
  if (!lease) return activateReleaseWithDeploymentUnsynchronised(args);

  const release = await args.ports.getRelease(args.releaseId);
  if (!release) {
    return {
      success: false,
      reason: "RELEASE_NOT_FOUND",
      message: `Release "${args.releaseId}" was not found.`,
    };
  }

  const owner = `activate:${args.releaseId}:${crypto.randomUUID()}`;
  let held: DeploymentLeaseResult<ReleaseActivationResult>;
  try {
    held = await withDeploymentLease({
      storefrontId: release.storefrontId,
      owner,
      ports: lease,
      operation: (heldLease) =>
        activateReleaseWithDeploymentUnsynchronised(args, owner, heldLease),
    });
  } catch (error) {
    if (!(error instanceof DeploymentLeaseLostError)) throw error;
    return {
      success: false,
      reason: "DEPLOYMENT_BUSY",
      message: error.message,
    };
  }

  if (!held.acquired) {
    return {
      success: false,
      reason: "DEPLOYMENT_BUSY",
      message: DEPLOYMENT_LEASE_BUSY_MESSAGE,
    };
  }
  return held.value;
}

/**
 * Points the storefront back at the release that was active before a failed
 * deployment. A Worker release goes back through the plain CAS. A static
 * Astro release can only be activated with a verified static activation under
 * the held lease, so it is verified again and restored the same way it first
 * went live; if it no longer verifies, this throws and the caller reports
 * drift rather than point traffic at an unverified site.
 */
async function restorePriorActivation(
  args: {
    expectedActiveReleaseId: string | null;
    ports: ReleaseReconcilerPorts;
    r2Bucket?: R2BucketLike;
    astroThemes?: boolean;
  },
  failed: { id: string; storefrontId: string },
  owner: string | undefined,
): Promise<unknown> {
  if (!args.expectedActiveReleaseId) throw new Error("No prior activation.");
  const restore = {
    storefrontId: failed.storefrontId,
    releaseId: args.expectedActiveReleaseId,
    expectedActiveReleaseId: failed.id,
  };
  const prior = await args.ports.getRelease(args.expectedActiveReleaseId);
  const priorBuild = prior ? await args.ports.getBuild(prior.themeBuildId) : null;
  if (!prior || !priorBuild || !requiresStaticAstroVerification(priorBuild)) {
    return args.ports.activateRelease(restore);
  }
  if (
    !owner ||
    prior.storefrontId !== failed.storefrontId ||
    !prior.contentPublicationId ||
    !prior.sourceRevisionId
  ) {
    throw new Error("Missing static activation context.");
  }
  await verifyStaticAstroRelease({
    enabled: args.astroThemes,
    bucket: args.r2Bucket,
    build: priorBuild,
    release: prior,
  });
  return args.ports.activateRelease({
    ...restore,
    staticActivation: {
      owner,
      buildId: priorBuild.id,
      publicationId: prior.contentPublicationId,
      themeId: prior.themeId,
      sourceRevisionId: prior.sourceRevisionId,
    },
  });
}

async function activateReleaseWithDeploymentUnsynchronised(
  args: {
    releaseId: string;
    expectedActiveReleaseId: string | null;
    deployer: ThemeWorkerDeployer;
    ports: ReleaseReconcilerPorts;
    r2Bucket?: R2BucketLike;
    astroThemes?: boolean;
  },
  owner?: string,
  lease?: HeldDeploymentLease,
): Promise<ReleaseActivationResult> {
  const release = await args.ports.getRelease(args.releaseId);
  if (!release) {
    return {
      success: false,
      reason: "RELEASE_NOT_FOUND",
      message: `Release "${args.releaseId}" was not found.`,
    };
  }

  const deployable = deployableBuild(
    release,
    await args.ports.getBuild(release.themeBuildId),
  );
  if ("success" in deployable) return deployable;
  const { build } = deployable;

  if (requiresStaticAstroVerification(build)) {
    if (!owner || !release.contentPublicationId || !release.sourceRevisionId) {
      return {
        success: false,
        reason: "BUILD_NOT_DEPLOYABLE",
        message: "Missing static activation context.",
      };
    }
    try {
      await verifyStaticAstroRelease({
        enabled: args.astroThemes,
        bucket: args.r2Bucket,
        build,
        release,
      });
    } catch {
      return {
        success: false,
        reason: "BUILD_NOT_DEPLOYABLE",
        message: "Cannot verify the sealed static site.",
      };
    }
    await lease?.beginSwitch();
    try {
      await args.ports.activateRelease({
        storefrontId: release.storefrontId,
        releaseId: release.id,
        expectedActiveReleaseId: args.expectedActiveReleaseId,
        staticActivation: {
          owner,
          buildId: build.id,
          publicationId: release.contentPublicationId,
          themeId: release.themeId,
          sourceRevisionId: release.sourceRevisionId,
        },
      });
    } catch {
      return {
        success: false,
        reason: "ACTIVATION_CONFLICT",
        message: "The static release could not be activated.",
      };
    }
    const routeStateWarning = await syncMappedRouteStatesOrWarn(args.ports, {
      storefrontId: release.storefrontId,
      releaseId: release.id,
      themeId: release.themeId,
      sourceRevisionId: release.sourceRevisionId,
    });
    return {
      success: true,
      releaseId: release.id,
      scriptName: null,
      deploymentId: null,
      ...(routeStateWarning ? { bookkeepingWarning: routeStateWarning } : {}),
    };
  }

  // 1. Upload, where the deployer can do that without serving.
  const staged = await stageDeployableRelease({
    release,
    build,
    deployer: args.deployer,
    ports: args.ports,
    r2Bucket: args.r2Bucket,
    // A rollback binds what is mapped; it never creates a resource.
    provision: false,
    ...(lease ? { lease } : {}),
  });
  if (!staged.success) return staged;
  await lease?.beginSwitch();

  // 2. Claim the slot. Losing here means another activation is already in
  //    flight, and this one must not touch the deployed script.
  try {
    await args.ports.activateRelease({
      storefrontId: release.storefrontId,
      releaseId: release.id,
      expectedActiveReleaseId: args.expectedActiveReleaseId,
    });
  } catch (error) {
    return {
      success: false,
      reason: "ACTIVATION_CONFLICT",
      message:
        error instanceof Error
          ? error.message
          : "Another release was activated first.",
    };
  }

  const deployed = await deployWithRecovery({
    deploy: staged.activate,
    restore: () => restorePriorActivation(args, release, owner),
  });

  if (!deployed.success) {
    return {
      success: false,
      reason: "DEPLOY_FAILED",
      // Absent when the deployer threw rather than reporting a reason.
      ...("detail" in deployed && deployed.detail
        ? { detail: deployed.detail }
        : {}),
      message: deployed.message ?? "Deployment failed.",
      ...("deploymentDrift" in deployed && deployed.deploymentDrift
        ? { deploymentDrift: true }
        : {}),
    };
  }

  // 4. Record what the Worker now runs. Written only on success, and after the
  //    claim, so a later publish that changes nothing but content can skip a
  //    redeploy without treating activation alone as evidence. The build id
  //    always (the release went live); the deployment policy only for a
  //    deployer that uploaded (deployerUploadsPlan).
  //
  //    The release is live and the Worker runs it by now, so a failure here
  //    is bookkeeping, not a failed activation: logged with fixed fields and
  //    reported as a warning. A missing record fails safe: the next publish
  //    of this build uploads again.
  const bookkeepingWarning = await recordDeploymentOrWarn(
    () =>
      args.ports.recordDeployedThemeBuild?.({
        storefrontId: release.storefrontId,
        releaseId: release.id,
        themeBuildId: build.id,
        deploymentPolicyApplied: deployerUploadsPlan(args.deployer),
        siteSecretVersions: deployed.siteSecretVersions ?? null,
      }),
    {
      storefrontId: release.storefrontId,
      releaseId: release.id,
      themeBuildId: build.id,
    },
  );

  const routeStateWarning = await syncMappedRouteStatesOrWarn(args.ports, {
    storefrontId: release.storefrontId,
    releaseId: release.id,
    themeId: release.themeId,
    sourceRevisionId: release.sourceRevisionId,
  });
  const combinedWarning =
    bookkeepingWarning && routeStateWarning
      ? `${bookkeepingWarning} ${routeStateWarning}`
      : (bookkeepingWarning ?? routeStateWarning);

  return {
    success: true,
    releaseId: release.id,
    scriptName: deployed.scriptName,
    deploymentId: deployed.deploymentId,
    ...(combinedWarning ? { bookkeepingWarning: combinedWarning } : {}),
  };
}
