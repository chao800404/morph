import { astroThemesEnabled } from "@/lib/storefront/service/astro-themes-enabled";
import { env } from "cloudflare:workers";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { activateReleaseWithDeployment } from "@/lib/storefront/service/storefront-release-reconciler";
import { releaseDeploymentFailureCode } from "@/lib/storefront/service/release-deployment-failure";
import { createServerThemeWorkerDeployer } from "@/lib/storefront/service/theme-worker-deployer.factory";
import { readReleasePreview } from "@/lib/storefront/release-preview";
import { serverReleaseActivationPorts } from "./release-activation-ports.server";
import { queueReleasePreviewCapture } from "./queue-release-preview-capture";
import {
  activateStorefrontReleaseInputSchema,
  storefrontReleaseHistoryInputSchema,
} from "@/lib/validations/storefront-release";
import { renameStorefrontReleaseInputSchema } from "@/lib/validations/storefront-theme";
import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";

export const listStorefrontReleaseHistory = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(storefrontReleaseHistoryInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      // A page is what the pager speaks; an offset is what the query needs.
      // Translated here so neither side has to know about the other's shape.
      const limit = data.limit ?? 50;
      const offset = data.page ? (data.page - 1) * limit : (data.offset ?? 0);
      return ok(
        "Storefront release history fetched",
        await storefrontReleaseDal.listHistory(data.storefrontId, {
          limit,
          offset,
        }),
      );
    } catch (error) {
      return failure(
        "List storefront release history error",
        error,
        "GET_FAILED",
        "Failed to fetch storefront release history",
      );
    }
  });

/**
 * Renames a release, for a note written after publishing.
 *
 * Only the note changes. A release points at an immutable build and content
 * publication, so this must never become a second way to alter what is served.
 */
export const renameStorefrontRelease = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(renameStorefrontReleaseInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      return ok(
        "Release renamed",
        await storefrontReleaseDal.renameRelease({
          storefrontId: data.storefrontId,
          releaseId: data.releaseId,
          note: data.note,
        }),
      );
    } catch (error) {
      return failure(
        "Rename storefront release error",
        error,
        "RELEASE_RENAME_FAILED",
        "Failed to rename release",
      );
    }
  });

export const activateStorefrontRelease = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(activateStorefrontReleaseInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;
    try {
      // Activation claims the release through the same CAS as before, then
      // deploys its immutable artifact. Both steps live in the reconciler so a
      // release can never be reported active without the matching Theme Worker.
      const result = await activateReleaseWithDeployment({
        releaseId: data.releaseId,
        expectedActiveReleaseId: data.expectedActiveReleaseId,
        astroThemes: astroThemesEnabled(
          env as unknown as Record<string, unknown>,
        ),
        deployer: createServerThemeWorkerDeployer(),
        r2Bucket: (env as unknown as { R2_BUCKET?: unknown })
          .R2_BUCKET as never,
        // The activation CAS, the deployment lease and the deployment
        // record, wired once (`release-activation-ports.server.ts`).
        ports: serverReleaseActivationPorts(data.storefrontId),
      });

      if (!result.success) {
        if (result.reason === "DEPLOYMENT_BUSY") {
          return fail(result.message, { error: "RELEASE_DEPLOYMENT_BUSY" });
        }
        if (result.reason === "ACTIVATION_CONFLICT") {
          return fail(
            "Another release was activated. Refresh release history before retrying.",
            { error: "RELEASE_ACTIVATION_CONFLICT" },
          );
        }
        if (
          result.reason === "RELEASE_NOT_FOUND" ||
          result.reason === "BUILD_NOT_DEPLOYABLE" ||
          result.reason === "PLAN_REJECTED" ||
          result.reason === "WORKER_CONFIG_UNREADABLE"
        ) {
          return fail(result.message, {
            error: "RELEASE_NOT_ACTIVATABLE",
            reason: releaseDeploymentFailureCode(result),
          });
        }
        return fail(
          result.deploymentDrift
            ? `${result.message} The active release no longer matches the deployed Theme Worker and must be reconciled.`
            : result.message,
          {
            error: "RELEASE_DEPLOYMENT_FAILED",
            reason: releaseDeploymentFailureCode(result),
          },
        );
      }

      const release = await storefrontReleaseDal.getById(
        data.storefrontId,
        result.releaseId,
      );
      // Rolling back shows the picture taken when that release shipped; only
      // one that never got a picture is photographed now.
      if (release && !readReleasePreview(release.metadata)) {
        await queueReleasePreviewCapture(data.storefrontId, release.id);
      }
      // The release is live; a deployment record that could not be written
      // is said, not turned into a failure (recordDeploymentOrWarn).
      return ok(
        "Storefront release activated",
        release && result.bookkeepingWarning
          ? { ...release, bookkeepingWarning: result.bookkeepingWarning }
          : release,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("RELEASE_ACTIVATION_CONFLICT")) {
        return fail(
          "Another release was activated. Refresh release history before retrying.",
          { error: "RELEASE_ACTIVATION_CONFLICT" },
        );
      }
      if (message.includes("RELEASE_NOT_ACTIVATABLE")) {
        return fail("The selected release is not activatable.", {
          error: "RELEASE_NOT_ACTIVATABLE",
        });
      }
      return failure(
        "Activate storefront release error",
        error,
        "ACTIVATE_FAILED",
        "Failed to activate storefront release",
      );
    }
  });
