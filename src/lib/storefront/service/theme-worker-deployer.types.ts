import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { ThemeWorkerDeploymentPlan } from "./theme-worker-deployment-plan";

export type ThemeWorkerDeploymentRequest = Readonly<{
  plan: ThemeWorkerDeploymentPlan;
  /** Immutable R2 prefix the artifact bytes are read from. */
  artifactPrefix: string;
  storefrontId: string;
  releaseId: string;
  themeBuildId: string;
  /**
   * Already-loaded canonical build manifest (`build.manifestJson`), when the
   * caller holds it, so API deployers can reuse sealed SHA-256 digests without
   * an extra R2 read and without modifying historical `ThemeWorkerDeploymentPlan`
   * snapshots.
   */
  manifest?: CanonicalThemeBuildManifest;
  /**
   * The deployment lease's `beginSwitch`. A deployer awaits it before any
   * step of `prepare` that would replace a live script, and lets its error
   * stop the deployment. Absent for a caller that holds no lease.
   */
  beginSwitch?: () => Promise<void>;
}>;

export type ThemeWorkerDeploymentFailureReason =
  | "DEPLOYER_NOT_CONFIGURED"
  | "CREDENTIALS_MISSING"
  | "ARTIFACT_UNREADABLE"
  | "UPLOAD_REJECTED"
  | "DEPLOY_TIMEOUT"
  | "DEPLOY_ERROR"
  /** A secret the build declares has no value; nothing was deployed. */
  | "SITE_SECRET_MISSING"
  /** Protected Pages Functions route requires the Access handoff secret; nothing was deployed. */
  | "MISSING_ACCESS_HANDOFF_SECRET";

export type ThemeWorkerDeploymentResult =
  | {
      success: true;
      scriptName: string;
      /** Provider-side identity of what was deployed, when available. */
      deploymentId: string | null;
      durationMs: number;
      /**
       * The vault `value_version` of each site secret this deploy set on the
       * Worker, by name; present when the plan has a site section (a native
       * build), whose deploy leaves the Worker with exactly these secrets.
       * Names and numbers only: never a value.
       */
      siteSecretVersions?: Readonly<Record<string, number>>;
    }
  | {
      success: false;
      reason: ThemeWorkerDeploymentFailureReason;
      message: string;
      /** Never include credentials or raw provider responses here. */
      diagnostics?: readonly string[];
    };

export type ThemeWorkerTrial = Readonly<{
  /** Sent on a service binding request, it is answered by the new version. */
  headers: Readonly<Record<string, string>>;
  /**
   * A path only this version answers. Until the version has arrived the live
   * one answers in its place without saying so, and has no such file. Absent
   * when the build has no file to serve there.
   */
  proofPath?: string;
  /** Takes the version off again. Not needed before `activate`. */
  close(): Promise<void>;
}>;

/**
 * A build uploaded as a version of the Theme Worker that serves nobody yet.
 * `activate` makes it the live one; without it the upload changes nothing a
 * visitor sees, and needs no undoing.
 */
export type PreparedThemeWorkerDeployment =
  | Readonly<{
      success: true;
      activate(): Promise<ThemeWorkerDeploymentResult>;
      /**
       * Lets Core alone reach the version before it serves anyone. Null when
       * there is no live version to put it beside, or it cannot be done; that
       * is not a failed deployment. The caller holds the lease's switch.
       */
      openTrial?(): Promise<ThemeWorkerTrial | null>;
    }>
  | Extract<ThemeWorkerDeploymentResult, { success: false }>;

/**
 * Uploads one immutable build artifact as the storefront's Theme Worker.
 *
 * A deployer only ever transports bytes that a build produced and a plan
 * approved. It must not read the theme workspace, choose which release is live,
 * or mutate release state — activation remains a D1 decision that deployment
 * reconciles towards.
 *
 * Implementations must never write credentials into logs, diagnostics or the
 * returned result.
 */
export interface ThemeWorkerDeployer {
  readonly kind:
    | "sandbox-wrangler"
    | "cloudflare-api"
    | "operator-managed"
    | "unavailable";
  deploy(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<ThemeWorkerDeploymentResult>;
  /**
   * The first half of `deploy`, for a deployer that can upload without
   * activating: `deploy` is this and then `activate`. Absent, the whole
   * deploy happens at the activation.
   */
  prepare?(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<PreparedThemeWorkerDeployment>;
}

/**
 * Explicit fail-closed deployer for environments with no deployment transport.
 *
 * Reporting an unavailable deployment is required: silently succeeding would
 * let a release be marked active while production still serves older bytes.
 */
export class UnavailableThemeWorkerDeployer implements ThemeWorkerDeployer {
  readonly kind = "unavailable" as const;

  constructor(private readonly detail?: string) {}

  async deploy(): Promise<ThemeWorkerDeploymentResult> {
    return {
      success: false,
      reason: "DEPLOYER_NOT_CONFIGURED",
      message:
        this.detail ??
        "No Theme Worker deployer is configured for this environment.",
    };
  }
}

/**
 * Whether a successful `deploy` from this deployer means Morph uploaded the
 * plan, with the platform's deployment policy, to Cloudflare. Only then may
 * the deployed build and policy be recorded: the operator-managed deployer
 * reports success for an upload it never made, and a record from it would
 * let a later publish against the same D1 with real credentials skip an
 * upload that never happened.
 */
export function deployerUploadsPlan(
  deployer: Pick<ThemeWorkerDeployer, "kind">,
): boolean {
  return (
    deployer.kind === "sandbox-wrangler" || deployer.kind === "cloudflare-api"
  );
}

/**
 * Local development deployer for an operator-managed Theme Worker.
 *
 * When `MORPH_LOCAL_THEME_ORIGIN` is used, the Theme Worker is started by hand
 * (see `scripts/theme-artifact-smoke.mjs`) and requests are forwarded to it
 * directly, so activation has nothing to upload. Reporting success is accurate
 * here — it is not a stubbed deployment, it is a topology where deployment is
 * the operator's step.
 *
 * It must never be selected in production, where a successful activation has to
 * mean the artifact was actually uploaded.
 */
export class OperatorManagedThemeWorkerDeployer implements ThemeWorkerDeployer {
  readonly kind = "operator-managed" as const;

  async deploy(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<ThemeWorkerDeploymentResult> {
    return {
      success: true,
      scriptName: request.plan.scriptName,
      deploymentId: null,
      durationMs: 0,
    };
  }
}
