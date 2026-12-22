import type { ReleaseSiteMigrationStep } from "../service/storefront-release-reconciler";
import type { ResolvedSiteBinding, SiteEnvironment } from "./site-binding-types";
import {
  canBeSiteMigrationFile,
  type SourceFileForMigrations,
} from "./site-d1-migration-files";
import {
  readSiteBindingDeclaration,
  runSiteD1Migrations,
  type SiteMigrationLedger,
  type SiteMigrationRunner,
} from "./site-d1-migrations";

/**
 * Publish's site-migration step (`deployReleaseArtifact`'s `siteMigrations`),
 * assembled from its ports. The composition root (the publish server
 * function) supplies the real ones; tests supply fakes.
 */
export function createPublishSiteMigrationStep(ports: {
  environment?: SiteEnvironment;
  /**
   * The release's mapped bindings for this environment. Absent (publish), the
   * bindings of the approved deployment plan are used: resolved once, held
   * against Morph's own resources, and the very ones the Worker is bound to.
   */
  resolveBindings?(args: {
    storefrontId: string;
    environment: SiteEnvironment;
  }): Promise<readonly ResolvedSiteBinding[]>;
  /** The files of one immutable source revision whose path is `needed`. */
  readRevisionFiles(
    sourceRevisionId: string,
    needed: (path: string) => boolean,
  ): Promise<readonly SourceFileForMigrations[]>;
  createRunner(ids: {
    storefrontId: string;
    releaseId: string;
  }): Promise<SiteMigrationRunner | null>;
  ledger: SiteMigrationLedger;
  /** From the publish request, with the verified session user. */
  confirmation: { token: string; confirmedBy: string } | null;
}): ReleaseSiteMigrationStep {
  const environment = ports.environment ?? "publish";
  return async (context) => {
    const declared = readSiteBindingDeclaration(context.manifestJson);
    if (!declared.ok) {
      return {
        ok: false,
        code: "SITE_MIGRATION_DECLARATION_INVALID",
        message: declared.message,
      };
    }
    return runSiteD1Migrations({
      storefrontId: context.storefrontId,
      environment,
      releaseId: context.releaseId,
      themeBuildId: context.themeBuildId,
      declaration: declared.declaration,
      resolveBindings: async () =>
        ports.resolveBindings
          ? ports.resolveBindings({ storefrontId: context.storefrontId, environment })
          : context.siteBindings,
      readSourceFiles: async () => {
        // Migrations come from the build's own immutable revision only.
        if (!context.sourceRevisionId) {
          throw new Error("The build names no source revision.");
        }
        return ports.readRevisionFiles(
          context.sourceRevisionId,
          canBeSiteMigrationFile,
        );
      },
      createRunner: () =>
        ports.createRunner({
          storefrontId: context.storefrontId,
          releaseId: context.releaseId,
        }),
      ledger: ports.ledger,
      confirmation: ports.confirmation,
    });
  };
}
