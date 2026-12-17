import { getDb } from "@/db";
import { storefrontSiteMigrationRuns } from "@/db/storefront-site-migration.schema";
import { and, eq } from "drizzle-orm";
import type { SiteEnvironment } from "../site-bindings/site-binding-types";
import type {
  SiteMigrationLedger,
  SiteMigrationRunRecord,
} from "../site-bindings/site-d1-migrations";

/** `storefront_site_migration_runs`, as the publish step's ledger. */
export const storefrontSiteMigrationRunDal: SiteMigrationLedger = {
  async recordedDigests(args: {
    storefrontId: string;
    environment: SiteEnvironment;
    databaseId: string;
  }): Promise<ReadonlyMap<string, string>> {
    const db = await getDb();
    const rows = await db
      .select({ files: storefrontSiteMigrationRuns.files })
      .from(storefrontSiteMigrationRuns)
      .where(
        and(
          eq(storefrontSiteMigrationRuns.storefrontId, args.storefrontId),
          eq(storefrontSiteMigrationRuns.environment, args.environment),
          eq(storefrontSiteMigrationRuns.databaseId, args.databaseId),
        ),
      );
    const digests = new Map<string, string>();
    for (const row of rows) {
      if (!Array.isArray(row.files)) {
        throw new Error("A site migration run has unreadable files.");
      }
      for (const file of row.files) {
        if (
          !file ||
          typeof file.name !== "string" ||
          typeof file.sha256 !== "string"
        ) {
          throw new Error("A site migration run has an unreadable file entry.");
        }
        const known = digests.get(file.name);
        // Two digests for one applied name: which one ran is unknown.
        if (known !== undefined && known !== file.sha256) {
          throw new Error(
            `Site migration ${file.name} was recorded with two different digests.`,
          );
        }
        digests.set(file.name, file.sha256);
      }
    }
    return digests;
  },

  async begin(run: SiteMigrationRunRecord): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();
    await db.insert(storefrontSiteMigrationRuns).values({
      id: run.id,
      storefrontId: run.storefrontId,
      environment: run.environment,
      releaseId: run.releaseId,
      themeBuildId: run.themeBuildId,
      bindingName: run.bindingName,
      databaseId: run.databaseId,
      status: "applying",
      files: run.pending.map(({ name, sha256 }) => ({ name, sha256 })),
      bookmark: run.bookmark,
      destructiveConfirmedBy: run.destructiveConfirmedBy,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
  },

  async finish(args: {
    id: string;
    status: "applied" | "failed";
    error: string | null;
  }): Promise<void> {
    const db = await getDb();
    await db
      .update(storefrontSiteMigrationRuns)
      .set({
        status: args.status,
        error: args.error,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storefrontSiteMigrationRuns.id, args.id),
          eq(storefrontSiteMigrationRuns.status, "applying"),
        ),
      );
  },
};
