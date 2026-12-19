import { env } from "cloudflare:workers";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { astroThemesEnabled } from "@/lib/storefront/service/astro-themes-enabled";
import { releaseDeploymentFailureCode } from "@/lib/storefront/service/release-deployment-failure";
import { getSiteSecretDeploymentStatus } from "@/lib/storefront/service/site-secret-deployment.server";
import { activateReleaseWithDeployment } from "@/lib/storefront/service/storefront-release-reconciler";
import { createServerThemeWorkerDeployer } from "@/lib/storefront/service/theme-worker-deployer.factory";
import { deployerUploadsPlan } from "@/lib/storefront/service/theme-worker-deployer.types";
import { redeploySiteForSecretsInputSchema } from "@/lib/validations/storefront-secret";
import { createServerFn } from "@tanstack/react-start";
import { secretsAdminMiddleware } from "../middleware/auth.middleware";
import { serverReleaseActivationPorts } from "./release-activation-ports.server";

/**
 * Site secrets changed after the live deploy (Settings > 私密金鑰 and the
 * editor's publish confirmation).
 *
 * A Theme Worker receives its secrets only when deployed, so a value set,
 * replaced or cleared afterwards does nothing until the next deploy. The
 * status says which declared secrets the live Worker holds an older value
 * of (names only); the redeploy uploads the live release's own artifact
 * again, with the vault's current values, through the same path a rollback
 * takes (`activateReleaseWithDeployment`: the storefront's deployment lease,
 * the activation CAS on the release the admin saw, the plan, the deployment
 * record). Nothing here reads or returns a value.
 *
 * Admin only, like the vault itself: secret names say which providers the
 * store uses.
 */

const noStorefront = () =>
  fail("請先建立網站，再設定私密金鑰", { error: "NOT_FOUND" });

export const getSiteSecretDeploymentStatusFn = createServerFn({
  method: "POST",
})
  .middleware([secretsAdminMiddleware])
  .handler(async () => {
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      return ok(
        "Site secret deployment status fetched",
        await getSiteSecretDeploymentStatus({
          storefrontId: storefront.id,
          deployerUploads: deployerUploadsPlan(createServerThemeWorkerDeployer()),
        }),
      );
    } catch (error) {
      return failure(
        "Site secret deployment status error",
        error,
        "GET_FAILED",
        "無法確認網站使用的私密金鑰是否為最新",
      );
    }
  });

const REDEPLOY_CONFLICT_MESSAGE =
  "網站正在發佈或部署，或上線的版本已經變更。請重新整理後再試。";

export const redeploySiteForSecretsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(redeploySiteForSecretsInputSchema, data),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const { expectedActiveReleaseId } = input.data;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const deployer = createServerThemeWorkerDeployer();
      const status = await getSiteSecretDeploymentStatus({
        storefrontId: storefront.id,
        deployerUploads: deployerUploadsPlan(deployer),
      });
      // Said early; the lease and the activation CAS below are what hold it.
      if (status.liveReleaseId !== expectedActiveReleaseId) {
        return fail(REDEPLOY_CONFLICT_MESSAGE, {
          error: "SITE_REDEPLOY_CONFLICT",
        });
      }
      if (!status.redeployAvailable) {
        return fail("目前上線的網站不需要也無法重新部署私密金鑰。", {
          error: "SITE_REDEPLOY_UNAVAILABLE",
        });
      }

      // The live release activated onto itself: same release, same build,
      // same plan, and the vault's values now. Its CAS expects the release
      // the admin saw, so a publish or rollback since then refuses it.
      const result = await activateReleaseWithDeployment({
        releaseId: expectedActiveReleaseId,
        expectedActiveReleaseId,
        astroThemes: astroThemesEnabled(
          env as unknown as Record<string, unknown>,
        ),
        deployer,
        r2Bucket: (env as unknown as { R2_BUCKET?: unknown })
          .R2_BUCKET as never,
        ports: serverReleaseActivationPorts(storefront.id),
      });

      if (!result.success) {
        if (result.reason === "ACTIVATION_CONFLICT") {
          return fail(REDEPLOY_CONFLICT_MESSAGE, {
            error: "SITE_REDEPLOY_CONFLICT",
          });
        }
        const reason = releaseDeploymentFailureCode(result);
        console.error(`Site secret redeploy failed: ${reason}`);
        return fail(
          reason === "SITE_SECRET_MISSING"
            ? "網站宣告的私密金鑰有的沒有值，沒有重新部署。請先在私密金鑰設定值。"
            : result.deploymentDrift
              ? "重新部署失敗，而且上線版本與網站 Worker 可能不一致，需要人工確認。"
              : "重新部署失敗，網站維持原本的版本與私密金鑰。",
          { error: "SITE_REDEPLOY_FAILED", reason },
        );
      }
      return ok("網站已重新部署，現在使用最新的私密金鑰", {
        releaseId: result.releaseId,
        ...(result.bookkeepingWarning
          ? { bookkeepingWarning: result.bookkeepingWarning }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("RELEASE_ACTIVATION_CONFLICT")) {
        return fail(REDEPLOY_CONFLICT_MESSAGE, {
          error: "SITE_REDEPLOY_CONFLICT",
        });
      }
      return failure(
        "Site secret redeploy error",
        error,
        "SITE_REDEPLOY_FAILED",
        "重新部署失敗，請稍後再試",
      );
    }
  });
