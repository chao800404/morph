import type {
  ReleaseActivationFailureReason,
  ReleaseDeploymentFailureDetail,
} from "./storefront-release-reconciler";

/**
 * The stable reason a publish's deployment failed, and a sentence for the
 * author.
 *
 * The most specific code wins: the plan rule or deployer reason when there is
 * one, then the reconciler's own reason. `DEPLOY_ERROR` covers a deployer
 * that threw instead of reporting.
 */
export type ReleaseDeploymentFailureCode =
  | ReleaseDeploymentFailureDetail
  | Exclude<
      ReleaseActivationFailureReason,
      | "PLAN_REJECTED"
      | "DEPLOY_FAILED"
      | "ACTIVATION_CONFLICT"
      | "DEPLOYMENT_BUSY"
    >;

const EXPLANATIONS: Record<ReleaseDeploymentFailureCode, string> = {
  MISSING_WORKER_ENTRY:
    "the build has no Worker entry the storefront could run",
  MISSING_CLIENT_ASSETS: "the build wrote no client output",
  INVALID_WORKER_CONFIG: "the build's Worker config is missing or incomplete",
  FORBIDDEN_BINDING:
    "the build's Worker config asks for a binding the platform does not provide",
  INVALID_SCRIPT_NAME: "this storefront's id cannot name a Theme Worker",
  INVALID_STATIC_PAGES:
    "the build's static pages do not match the files it holds",
  NATIVE_PROOF_MISSING:
    "the native build carries no proof that it reads content through Morph's SDK; rebuild the Theme",
  NATIVE_HTML_ASSET_UNAVAILABLE:
    "the native build serves static HTML, which is not published yet; remove the prerender setting or the HTML file",
  CONFLICTING_COMPATIBILITY_FLAG:
    "the build's Worker config sets global_fetch_private_origin, which a production Theme Worker cannot run with; remove it from compatibility_flags",
  RELEASE_NOT_FOUND: "the release was not found",
  BUILD_NOT_DEPLOYABLE: "the release has no succeeded build to deploy",
  WORKER_CONFIG_UNREADABLE: "the build's Worker config could not be read",
  DEPLOYER_NOT_CONFIGURED:
    "Theme Worker deployment is not configured in this environment",
  CREDENTIALS_MISSING: "Cloudflare deployment credentials are not configured",
  MISSING_ACCESS_HANDOFF_SECRET:
    "protected Pages Functions routes require THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET) for cryptographic handoff",
  ARTIFACT_UNREADABLE: "a file of the build could not be read",
  UPLOAD_REJECTED: "Cloudflare rejected the upload",
  DEPLOY_TIMEOUT: "the deployment timed out",
  DEPLOY_ERROR: "the deployment failed unexpectedly",
  SITE_BINDING_UNMAPPED:
    "a resource the site declares (D1, R2, KV, mail or rate limit) has no resource of its own yet; see Settings > Site resources",
  SITE_BINDING_INVALID:
    "the site's declared resources do not match what Morph resolved for it",
  SITE_BINDING_DENIED:
    "a resource the site would be bound to is one of Morph's own, or Morph could not tell; nothing was bound",
  SITE_EMAIL_DOMAIN_NOT_ONBOARDED:
    "the site sends mail from a domain that is not onboarded to Cloudflare Email Sending in this account",
  SITE_SECRET_MISSING:
    "a secret the site declares has no value; set it in Settings and publish again",
  PAGES_FAILING:
    "pages of the new version answer with a server error",
  SITE_MIGRATION_REFUSED: "the site's D1 migrations could not be applied",
  SITE_MIGRATION_DECLARATION_INVALID:
    "the build's D1 binding names a migrations directory outside the site",
  SITE_MIGRATION_DIR_AMBIGUOUS:
    "the site declares more than one D1 database without a migrations_dir for each",
  SITE_MIGRATION_FILE_INVALID: "a migration file cannot be applied as it is",
  SITE_MIGRATION_BINDING_UNMAPPED:
    "a D1 binding with migrations has no database in this environment",
  SITE_MIGRATION_UNAVAILABLE:
    "this environment cannot run the site's D1 migrations",
  SITE_MIGRATION_APPLIED_UNREADABLE:
    "the site database's applied migrations could not be read",
  SITE_MIGRATION_APPLIED_MISSING:
    "an applied migration file was removed or renamed",
  SITE_MIGRATION_APPLIED_EDITED: "an applied migration file was edited",
  SITE_MIGRATION_APPLIED_UNRECORDED:
    "the site database has a migration Morph has no record of applying",
  SITE_MIGRATION_OUT_OF_ORDER:
    "a new migration sorts before one already applied",
  SITE_MIGRATION_DRY_RUN_FAILED:
    "the migrations failed on an empty test database",
  SITE_MIGRATION_CONFIRM_REQUIRED:
    "the migrations drop or rename data and need the owner's confirmation",
  SITE_MIGRATION_BOOKMARK_FAILED:
    "no Time Travel bookmark of the site database could be taken",
  SITE_MIGRATION_RECORD_FAILED:
    "Morph's record of the site's migrations could not be read or written",
  SITE_MIGRATION_APPLY_FAILED: "a migration failed on the site database",
};

/** Codes that a retry cannot fix: the build itself has to change. */
const BUILD_SHAPE_CODES = new Set<ReleaseDeploymentFailureCode>([
  "MISSING_WORKER_ENTRY",
  "MISSING_CLIENT_ASSETS",
  "INVALID_WORKER_CONFIG",
  "FORBIDDEN_BINDING",
  "INVALID_STATIC_PAGES",
  "NATIVE_PROOF_MISSING",
  "NATIVE_HTML_ASSET_UNAVAILABLE",
  "CONFLICTING_COMPATIBILITY_FLAG",
  "SITE_BINDING_INVALID",
  "SITE_MIGRATION_DECLARATION_INVALID",
  "SITE_MIGRATION_DIR_AMBIGUOUS",
  "SITE_MIGRATION_FILE_INVALID",
  "SITE_MIGRATION_APPLIED_MISSING",
  "SITE_MIGRATION_APPLIED_EDITED",
  "SITE_MIGRATION_OUT_OF_ORDER",
  "SITE_MIGRATION_DRY_RUN_FAILED",
]);

function isCode(value: unknown): value is ReleaseDeploymentFailureCode {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(EXPLANATIONS, value)
  );
}

export function releaseDeploymentFailureCode(outcome: {
  reason?: unknown;
  detail?: unknown;
}): ReleaseDeploymentFailureCode {
  if (isCode(outcome.detail)) return outcome.detail;
  if (isCode(outcome.reason)) return outcome.reason;
  return "DEPLOY_ERROR";
}

/**
 * What a failed publish deployment tells the author. The previous activation
 * is restored either way, unless `deploymentDrift` says it could not be, or
 * was never replaced (`nothingSwitched`).
 */
export function describeReleaseDeploymentFailure(outcome: {
  reason?: unknown;
  detail?: unknown;
  deploymentDrift?: boolean;
  nothingSwitched?: boolean;
}): {
  error: "RELEASE_DEPLOYMENT_FAILED" | "RELEASE_DEPLOYMENT_DRIFT";
  reason: ReleaseDeploymentFailureCode;
  message: string;
} {
  const reason = releaseDeploymentFailureCode(outcome);
  const because = `Deployment failed: ${EXPLANATIONS[reason]} (${reason}).`;
  if (outcome.deploymentDrift) {
    return {
      error: "RELEASE_DEPLOYMENT_DRIFT",
      reason,
      message: `${because} The previous activation could not be restored. The storefront requires reconciliation.`,
    };
  }
  const live = outcome.nothingSwitched
    ? "The live site was not changed"
    : "The previous activation was restored";
  return {
    error: "RELEASE_DEPLOYMENT_FAILED",
    reason,
    message: BUILD_SHAPE_CODES.has(reason)
      ? `${because} ${live}; change the Theme and publish again.`
      : `${because} ${live}; reload and retry publishing.`,
  };
}
