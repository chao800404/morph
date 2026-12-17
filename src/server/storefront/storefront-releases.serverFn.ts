import { astroThemesEnabled } from "@/lib/storefront/service/astro-themes-enabled";
import { env } from "cloudflare:workers";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import { activateReleaseWithDeployment } from "@/lib/storefront/service/storefront-release-reconciler";
import { syncStorefrontMappedRouteStates } from "@/lib/storefront/service/storefront-published-routes.server";
import { releaseDeploymentFailureCode } from "@/lib/storefront/service/release-deployment-failure";
import { createServerThemeWorkerDeployer } from "@/lib/storefront/service/theme-worker-deployer.factory";
import { serverReleaseSiteBindingPorts } from "@/lib/storefront/site-bindings/site-binding.server";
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
        ports: {
          getRelease: async (releaseId) => {
            const release = await storefrontReleaseDal.getById(
              data.storefrontId,
              releaseId,
            );
            return release
              ? {
                  id: release.id,
                  storefrontId: data.storefrontId,
                  themeId: release.themeId,
                  sourceRevisionId: release.sourceRevisionId,
                  themeBuildId: release.themeBuildId,
                  contentPublicationId: release.contentPublicationId ?? null,
                }
              : null;
          },
          getBuild: (buildId) => storefrontThemeBuildDal.getBuildById(buildId),
          // A rollback binds the site's resources that are already mapped
          // (never provisions), held against Morph's own by the plan.
          ...serverReleaseSiteBindingPorts(),
          activateRelease: (args) => storefrontReleaseDal.activateRelease(args),
          // What the Worker now runs, and under which deployment policy,
          // recorded after the deployment succeeded and still under the
          // lease, as publish records it; without it a rollback's upload
          // would not count, and the next publish of the same build would
          // upload again.
          recordDeployedThemeBuild: (args) =>
            storefrontReleaseDal.recordDeployedThemeBuild(args),
          syncMappedRouteStates: (args) =>
            syncStorefrontMappedRouteStates(args),
          markMappedRoutesUnverified: (storefrontId) =>
            storefrontDomainDal.markMappedRoutesUnverified(storefrontId),
          // Serialises the whole activate-and-deploy sequence for this
          // storefront, which the activation CAS alone does not cover.
          deploymentLease: {
            acquire: (leaseArgs) =>
              storefrontReleaseDal.acquireDeploymentLease(leaseArgs),
            release: (leaseArgs) =>
              storefrontReleaseDal.releaseDeploymentLease(leaseArgs),
          },
        },
      });

      if (!result.success) {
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
