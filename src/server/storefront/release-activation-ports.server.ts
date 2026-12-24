import { waitUntil } from "cloudflare:workers";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import type { ReleaseReconcilerPorts } from "@/lib/storefront/service/storefront-release-reconciler";
import { syncStorefrontMappedRouteStates } from "@/lib/storefront/service/storefront-published-routes.server";
import { serverReleaseSiteBindingPorts } from "@/lib/storefront/site-bindings/site-binding.server";

/**
 * The ports `activateReleaseWithDeployment` runs against on this server:
 * the activation CAS, the storefront's deployment lease, the deployment
 * record and the site's already-mapped resources. One wiring for every
 * caller that activates a release (a rollback, and a redeploy of the live
 * release to apply changed site secrets), so neither can run with a fence
 * the other has.
 */
export function serverReleaseActivationPorts(
  storefrontId: string,
): ReleaseReconcilerPorts {
  return {
    getRelease: async (releaseId) => {
      const release = await storefrontReleaseDal.getById(
        storefrontId,
        releaseId,
      );
      return release
        ? {
            id: release.id,
            storefrontId,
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
    syncMappedRouteStates: (args) => syncStorefrontMappedRouteStates(args),
    markMappedRoutesUnverified: (id) =>
      storefrontDomainDal.markMappedRoutesUnverified(id),
    // Serialises the whole activate-and-deploy sequence for this
    // storefront, which the activation CAS alone does not cover.
    deploymentLease: {
      acquire: (leaseArgs) =>
        storefrontReleaseDal.acquireDeploymentLease(leaseArgs),
      beginSwitch: (leaseArgs) =>
        storefrontReleaseDal.beginDeploymentSwitch(leaseArgs),
      release: (leaseArgs) =>
        storefrontReleaseDal.releaseDeploymentLease(leaseArgs),
      keepAlive: (work) => waitUntil(work),
    },
  };
}
