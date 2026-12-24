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
  fail("Create the site before setting secrets", { error: "NOT_FOUND" });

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
        "Could not check whether the site uses the latest secrets",
      );
    }
  });

const REDEPLOY_CONFLICT_MESSAGE =
  "The site is being published or deployed, or the live version changed. Refresh and try again.";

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
        return fail("The live site does not need its secrets redeployed, and cannot have them redeployed.", {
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
        if (
          result.reason === "ACTIVATION_CONFLICT" ||
          result.reason === "DEPLOYMENT_BUSY"
        ) {
          return fail(REDEPLOY_CONFLICT_MESSAGE, {
            error: "SITE_REDEPLOY_CONFLICT",
          });
        }
        const reason = releaseDeploymentFailureCode(result);
        console.error(`Site secret redeploy failed: ${reason}`);
        return fail(
          reason === "SITE_SECRET_MISSING"
            ? "Some secrets the site declares have no value, so it was not redeployed. Set them under Secrets first."
            : result.deploymentDrift
              ? "The redeploy failed, and the live version and the site Worker may not match. Check them by hand."
              : "The redeploy failed. The site keeps its version and secrets.",
          { error: "SITE_REDEPLOY_FAILED", reason },
        );
      }
      return ok("Site redeployed with the latest secrets", {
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
        "The redeploy failed. Try again later",
      );
    }
  });
