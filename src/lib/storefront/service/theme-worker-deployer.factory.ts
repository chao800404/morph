import { env } from "cloudflare:workers";
import { readSiteSecretsForDeploy } from "../secrets/storefront-secrets.server";
import { buildContainersBound, buildSession } from "./build-session";
import { CloudflareDirectUploadThemeWorkerDeployer } from "./cloudflare-direct-upload-theme-worker-deployer";
import { SandboxWranglerThemeWorkerDeployer } from "./sandbox-wrangler-theme-worker-deployer";
import { isProductionEnvironment } from "./storefront-domain-provider";
import { releaseWorkerMatchEnabled } from "./theme-worker-build-match";
import {
  OperatorManagedThemeWorkerDeployer,
  UnavailableThemeWorkerDeployer,
  type ThemeWorkerDeployer,
} from "./theme-worker-deployer.types";

/**
 * Server composition root for Theme Worker deployment.
 *
 * Deployment is only available when every requirement is present: a Sandbox
 * container to run the pinned wrangler in, the R2 bucket holding the immutable
 * artifact, and the Cloudflare credentials for the target account. A missing
 * piece yields an explicitly unavailable deployer rather than a partially
 * wired one, so a release can never be reported as deployed when it was not.
 */
export function createServerThemeWorkerDeployer(): ThemeWorkerDeployer {
  const bindings = env as unknown as Record<string, unknown>;

  const r2Bucket = bindings.R2_BUCKET;
  const apiToken =
    typeof bindings.CLOUDFLARE_API_TOKEN === "string"
      ? bindings.CLOUDFLARE_API_TOKEN
      : undefined;
  const accountId =
    typeof bindings.CLOUDFLARE_ACCOUNT_ID === "string"
      ? bindings.CLOUDFLARE_ACCOUNT_ID
      : undefined;

  // Local development forwards to an operator-started Theme Worker instead of
  // deploying one, so activation has nothing to upload. Never in production,
  // where activation must mean the artifact was really uploaded — and never
  // when real credentials are present, so a configured environment cannot
  // silently skip deployment.
  const localThemeOrigin =
    typeof bindings.MORPH_LOCAL_THEME_ORIGIN === "string" &&
    bindings.MORPH_LOCAL_THEME_ORIGIN.trim() !== "";
  if (
    localThemeOrigin &&
    !apiToken &&
    !accountId &&
    !isProductionEnvironment(bindings)
  ) {
    return new OperatorManagedThemeWorkerDeployer();
  }

  const directUpload = bindings.MORPH_DIRECT_UPLOAD_DEPLOY === "1";
  const missing: string[] = [];
  if (!directUpload && !buildContainersBound(bindings)) {
    missing.push("Sandbox container binding");
  }
  if (!r2Bucket) missing.push("R2_BUCKET binding");
  if (!apiToken) missing.push("CLOUDFLARE_API_TOKEN");
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");

  if (missing.length > 0) {
    return new UnavailableThemeWorkerDeployer(
      `Theme Worker deployment is not configured. Missing: ${missing.join(", ")}.`,
    );
  }

  const releaseWorkerMatch = releaseWorkerMatchEnabled(bindings);
  const accessHandoffSecret =
    (typeof bindings.THEME_PREVIEW_SECRET === "string" &&
    bindings.THEME_PREVIEW_SECRET.trim() !== ""
      ? bindings.THEME_PREVIEW_SECRET
      : typeof bindings.BETTER_AUTH_SECRET === "string" &&
          bindings.BETTER_AUTH_SECRET.trim() !== ""
        ? bindings.BETTER_AUTH_SECRET
        : undefined);
  const siteSecrets = (storefrontId: string) => ({
    read: (names: string[]) =>
      readSiteSecretsForDeploy(storefrontId, "publish", names),
  });

  if (directUpload) {
    return new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: r2Bucket as never,
      credentials: { apiToken, accountId },
      releaseWorkerMatch,
      siteSecrets,
      accessHandoffSecret,
    });
  }

  return new SandboxWranglerThemeWorkerDeployer({
    sandboxProvider: { getSandbox: (id) => buildSession(bindings, id) },
    r2Bucket: r2Bucket as never,
    credentials: { apiToken, accountId },
    // Off unless MORPH_RELEASE_WORKER_MATCH=1; the same switch Core reads
    // (storefront-request-routing.ts), so both halves of the check agree.
    releaseWorkerMatch,
    // The site secrets a build declares, read from the vault at deploy for
    // the publish environment only. A Build Preview never deploys through
    // here and gets none.
    siteSecrets,
    accessHandoffSecret,
  });
}
