import type { StaticActivation } from "../service/astro-static-release";
import { env } from "cloudflare:workers";
import { getDb } from "@/db";
import { paginationOf, type Pagination } from "@/lib/db/server-result";
import { normalizeReleaseNote } from "@/lib/storefront/release-note";
import type { ReleasePreview } from "@/lib/storefront/release-preview";
import {
  DEPLOYED_THEME_BUILD_METADATA_KEY,
  DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY,
  THEME_WORKER_DEPLOYMENT_POLICY_VERSION,
} from "../service/theme-worker-deployment-state";
import {
  DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY,
  type SiteSecretVersions,
} from "../service/site-secret-deployment-state";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import {
  storefrontReleases,
  storefrontThemeBuilds,
  storefronts,
} from "@/db/storefront.schema";
import type { StorefrontReleaseDTO } from "@/lib/storefront/dto/storefront-release.dto";
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";

function mapReleaseRowToDTO(
  row: typeof storefrontReleases.$inferSelect,
): StorefrontReleaseDTO {
  return {
    id: row.id,
    storefrontId: row.storefrontId,
    themeId: row.themeId,
    sourceRevisionId: row.sourceRevisionId,
    themeBuildId: row.themeBuildId,
    contentPublicationId: row.contentPublicationId,
    status: row.status,
    metadata: row.metadata,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const storefrontReleaseDal = {
  async getById(
    storefrontId: string,
    releaseId: string,
  ): Promise<StorefrontReleaseDTO | null> {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontReleases)
      .where(
        and(
          eq(storefrontReleases.id, releaseId),
          eq(storefrontReleases.storefrontId, storefrontId),
          isNull(storefrontReleases.deletedAt),
        ),
      )
      .limit(1);

    return row ? mapReleaseRowToDTO(row) : null;
  },

  async getActive(storefrontId: string): Promise<StorefrontReleaseDTO | null> {
    const db = await getDb();
    const [storefront] = await db
      .select({ activeReleaseId: storefronts.activeReleaseId })
      .from(storefronts)
      .where(
        and(eq(storefronts.id, storefrontId), isNull(storefronts.deletedAt)),
      )
      .limit(1);

    if (!storefront?.activeReleaseId) return null;

    const [row] = await db
      .select()
      .from(storefrontReleases)
      .where(
        and(
          eq(storefrontReleases.id, storefront.activeReleaseId),
          eq(storefrontReleases.storefrontId, storefrontId),
          eq(storefrontReleases.status, "available"),
          isNull(storefrontReleases.deletedAt),
        ),
      )
      .limit(1);

    return row ? mapReleaseRowToDTO(row) : null;
  },

  /**
   * Records that this release's artifact reached the Theme Worker.
   *
   * Written only after a deployment succeeded. An activated release is not
   * evidence on its own: a deploy can fail after activation, and treating the
   * two as the same thing would let a later publish skip a deployment that
   * never landed.
   */
  async recordDeployedThemeBuild(data: {
    storefrontId: string;
    releaseId: string;
    themeBuildId: string;
    /**
     * Whether the deployer uploaded the plan with the current deployment
     * policy (`deployerUploadsPlan`). The build id is written either way:
     * it is also the record that this release went live, which
     * `resolveCarriedRevisions` reads. The policy version is written only
     * when this is true, and removed otherwise (`withDeployedThemeBuildId`).
     */
    deploymentPolicyApplied: boolean;
    /**
     * The vault `value_version` of each site secret the deploy injected
     * (names and numbers only, never a value). Written only beside the
     * policy, since only an uploading deployer injects secrets; otherwise
     * any earlier record is removed (`withDeployedThemeBuildId`).
     */
    siteSecretVersions?: SiteSecretVersions | null;
  }): Promise<boolean> {
    const db = await getDb();
    // One UPDATE that sets only these fields of the stored JSON, so a
    // concurrent write of another field (a release rename's note) is never
    // replaced by a copy read before it.
    const base = sql`coalesce(${storefrontReleases.metadata}, '{}')`;
    const buildKey = `$.${DEPLOYED_THEME_BUILD_METADATA_KEY}`;
    const policyKey = `$.${DEPLOYED_THEME_WORKER_POLICY_METADATA_KEY}`;
    const secretsKey = `$.${DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY}`;
    const metadata = !data.deploymentPolicyApplied
      ? sql`json_remove(json_set(${base}, ${buildKey}, ${data.themeBuildId}), ${policyKey}, ${secretsKey})`
      : data.siteSecretVersions
        ? sql`json_set(${base}, ${buildKey}, ${data.themeBuildId}, ${policyKey}, ${THEME_WORKER_DEPLOYMENT_POLICY_VERSION}, ${secretsKey}, json(${JSON.stringify(data.siteSecretVersions)}))`
        : sql`json_remove(json_set(${base}, ${buildKey}, ${data.themeBuildId}, ${policyKey}, ${THEME_WORKER_DEPLOYMENT_POLICY_VERSION}), ${secretsKey})`;
    const updated = await db
      .update(storefrontReleases)
      .set({
        metadata: metadata as never,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storefrontReleases.id, data.releaseId),
          eq(storefrontReleases.storefrontId, data.storefrontId),
          isNull(storefrontReleases.deletedAt),
        ),
      )
      .returning({ id: storefrontReleases.id });
    return updated.length > 0;
  },

  /**
   * One page of release history, with the count the pager needs.
   *
   * The total is read alongside the page rather than inferred from the row
   * count: a full page is indistinguishable from the last page without it, so
   * the pager cannot say whether a next page exists.
   */
  async listHistory(
    storefrontId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<{
    releases: StorefrontReleaseDTO[];
    pagination: Pagination;
  }> {
    const db = await getDb();
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(options.offset ?? 0, 0);
    const scope = and(
      eq(storefrontReleases.storefrontId, storefrontId),
      isNull(storefrontReleases.deletedAt),
    );

    const [rows, [counted]] = await Promise.all([
      db
        .select()
        .from(storefrontReleases)
        .where(scope)
        .orderBy(desc(storefrontReleases.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: count() }).from(storefrontReleases).where(scope),
    ]);

    const total = counted?.total ?? 0;
    return {
      releases: rows.map(mapReleaseRowToDTO),
      pagination: paginationOf(total, Math.floor(offset / limit) + 1, limit),
    };
  },

  /** Atomically switches the production pointer to an existing release. */
  async activateRelease(data: {
    storefrontId: string;
    releaseId: string;
    expectedActiveReleaseId: string | null;
    staticActivation?: StaticActivation;
  }): Promise<StorefrontReleaseDTO> {
    const db = await getDb();
    const [target] = await db
      .select({
        id: storefrontReleases.id,
        storefrontId: storefrontReleases.storefrontId,
        status: storefrontReleases.status,
        buildStatus: storefrontThemeBuilds.status,
        artifactPrefix: storefrontThemeBuilds.artifactPrefix,
        manifestJson: storefrontThemeBuilds.manifestJson,
        contentPublicationId: storefrontReleases.contentPublicationId,
      })
      .from(storefrontReleases)
      .innerJoin(
        storefrontThemeBuilds,
        eq(storefrontReleases.themeBuildId, storefrontThemeBuilds.id),
      )
      .where(
        and(
          eq(storefrontReleases.id, data.releaseId),
          eq(storefrontReleases.storefrontId, data.storefrontId),
          eq(storefrontReleases.status, "available"),
          isNull(storefrontReleases.deletedAt),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .limit(1);
    if (
      !target ||
      target.buildStatus !== "succeeded" ||
      !target.artifactPrefix ||
      !target.manifestJson ||
      !target.contentPublicationId
    ) {
      throw new Error(
        "RELEASE_NOT_ACTIVATABLE: Release must reference an available release with a succeeded immutable build artifact and ContentPublication.",
      );
    }

    try {
      await storefrontContentPublicationDal.assertValidForRelease({
        storefrontId: data.storefrontId,
        publicationId: target.contentPublicationId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error("RELEASE_NOT_ACTIVATABLE: " + message);
    }

    const activation = data.staticActivation;
    const manifest = target.manifestJson as {
      compilerId?: string;
      runtime?: { kind?: string };
    };
    const isStatic =
      manifest.compilerId === "astro-native" &&
      manifest.runtime?.kind === "static";
    if (isStatic !== Boolean(activation)) {
      throw new Error(
        "RELEASE_NOT_ACTIVATABLE: Static activation verification required.",
      );
    }
    const expected = data.expectedActiveReleaseId ?? "";
    const now = new Date().toISOString();
    try {
      const switchPointer = env.DATABASE.prepare(
        `
        UPDATE storefronts SET active_release_id = ?1, updated_at = ?2
        WHERE id = ?3 AND deleted_at IS NULL
          AND (active_release_id = ?4 OR (active_release_id IS NULL AND ?4 = ''))
          AND EXISTS (
            SELECT 1 FROM storefront_releases r
            INNER JOIN storefront_theme_builds b ON b.id = r.theme_build_id
            INNER JOIN storefront_content_publications p ON p.id = r.content_publication_id
              AND p.storefront_id = r.storefront_id AND p.deleted_at IS NULL
            WHERE r.id = ?5 AND r.storefront_id = ?3 AND r.status = 'available'
              AND r.deleted_at IS NULL AND b.status = 'succeeded'
              AND b.artifact_prefix IS NOT NULL AND b.manifest_json IS NOT NULL
              AND b.deleted_at IS NULL AND r.content_publication_id IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM storefront_content_publication_items i
                WHERE i.publication_id = p.id AND (
                  i.deleted_at IS NOT NULL OR i.item_type NOT IN ('template', 'page', 'collection_item')
                  OR TRIM(i.content_id) = '' OR TRIM(i.revision_id) = ''
                  OR (i.item_type = 'template' AND NOT EXISTS (
                    SELECT 1 FROM storefront_theme_template_revisions tr
                    INNER JOIN storefront_theme_templates t ON t.id = tr.template_id
                    INNER JOIN storefront_themes th ON th.id = t.theme_id
                    WHERE tr.id = i.revision_id AND tr.template_id = i.content_id
                      AND th.storefront_id = r.storefront_id AND t.deleted_at IS NULL AND th.deleted_at IS NULL
                  ))
                  OR (i.item_type = 'page' AND NOT EXISTS (
                    SELECT 1 FROM storefront_page_revisions pr
                    INNER JOIN storefront_pages pg ON pg.id = pr.page_id
                    WHERE pr.id = i.revision_id AND pr.page_id = i.content_id
                      AND pg.storefront_id = r.storefront_id
                  ))
                  OR (i.item_type = 'collection_item' AND NOT EXISTS (
                    SELECT 1 FROM storefront_collection_item_revisions cr
                    INNER JOIN storefront_collection_items ci ON ci.id = cr.item_id
                    WHERE cr.id = i.revision_id AND cr.item_id = i.content_id
                      AND ci.storefront_id = r.storefront_id
                  ))
                )
              )
          )
      `,
      ).bind(data.releaseId, now, data.storefrontId, expected, data.releaseId);
      // The same pointer CAS applies to both paths. A static activation must
      // also record the served build atomically; it never deployed a Worker.
      const result = activation
        ? (
            await env.DATABASE.batch([
              env.DATABASE.prepare(
                `
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM storefronts s
            JOIN storefront_releases r ON r.storefront_id = s.id
            JOIN storefront_theme_builds b ON b.id = r.theme_build_id
            WHERE s.id = ?1 AND s.deleted_at IS NULL AND s.deployment_lease_owner = ?2
              AND s.active_release_id IS ?3 AND r.id = ?4
              AND r.theme_id = ?5 AND b.theme_id = ?5 AND b.storefront_id = s.id
              AND r.source_revision_id = ?6 AND b.source_revision_id = ?6
              AND b.id = ?7 AND r.content_publication_id = ?8
              AND b.content_publication_id = ?8 AND b.content_dependency = 'dependent'
              AND b.compiler_id = 'astro-native'
              AND json_extract(b.manifest_json, '$.runtime.kind') = 'static'
          ) THEN 1 ELSE json('') END AS ok
        `,
              ).bind(
                data.storefrontId,
                activation.owner,
                data.expectedActiveReleaseId,
                data.releaseId,
                activation.themeId,
                activation.sourceRevisionId,
                activation.buildId,
                activation.publicationId,
              ),
              switchPointer,
              env.DATABASE.prepare(
                "SELECT CASE WHEN changes() = ?1 THEN 1 ELSE json('') END AS ok",
              ).bind(1),
              env.DATABASE.prepare(
                `
          UPDATE storefront_releases SET metadata =
            json_set(coalesce(metadata, '{}'), '$.activatedReleaseBuildId', ?1), updated_at = ?2
          WHERE id = ?3 AND storefront_id = ?4 AND theme_build_id = ?1
        `,
              ).bind(
                activation.buildId,
                now,
                data.releaseId,
                data.storefrontId,
              ),
              env.DATABASE.prepare(
                "SELECT CASE WHEN changes() = ?1 THEN 1 ELSE json('') END AS ok",
              ).bind(1),
            ])
          )[1]
        : await switchPointer.run();
      const changes =
        (result as { meta?: { changes?: number } }).meta?.changes ?? 0;
      if (changes !== 1)
        throw new Error(
          "RELEASE_ACTIVATION_CONFLICT: Active release changed concurrently or target release is no longer activatable.",
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        throw new Error(
          "RELEASE_ACTIVATION_CONFLICT: Active release changed concurrently or target release is no longer activatable.",
        );
      }
      throw error;
    }

    const activated = await this.getById(data.storefrontId, data.releaseId);
    if (!activated) {
      throw new Error(
        "RELEASE_ACTIVATION_FAILED: Activated release was not found after the atomic switch.",
      );
    }
    return activated;
  },

  /**
   * Rewrites what a release says it was for.
   *
   * Only the note changes: a release points at an immutable build and content
   * publication, and renaming must not become a way to alter what is served.
   * Scoped by storefront so a release id alone never authorises the write.
   */
  /**
   * Records a release's preview capture (`preview` in its metadata).
   *
   * One UPDATE that sets that one field of the stored JSON. Every metadata
   * writer works this way (the note, the deployment record), so none can
   * restore or erase another's fields from a copy it read earlier. Scoped by
   * storefront, and touches nothing but `metadata`: a release points at an
   * immutable build, and no write here may alter what is served.
   */
  async setReleasePreview(data: {
    storefrontId: string;
    releaseId: string;
    preview: ReleasePreview;
  }): Promise<void> {
    const db = await getDb();
    await db
      .update(storefrontReleases)
      .set({
        metadata: sql`json_set(coalesce(${storefrontReleases.metadata}, '{}'), '$.preview', json(${JSON.stringify(data.preview)}))` as never,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storefrontReleases.id, data.releaseId),
          eq(storefrontReleases.storefrontId, data.storefrontId),
          isNull(storefrontReleases.deletedAt),
        ),
      );
  },

  /**
   * Rewrites what a release says it was for.
   *
   * Only the note changes: a release points at an immutable build and content
   * publication, and renaming must not become a way to alter what is served.
   * Scoped by storefront so a release id alone never authorises the write.
   *
   * One UPDATE that sets (or, for an empty note, removes) only the `note`
   * field of the stored JSON, so a deployment record or preview written
   * meanwhile is neither restored nor erased. Metadata left with no field
   * at all is stored as NULL, as before.
   */
  async renameRelease(data: {
    storefrontId: string;
    releaseId: string;
    note: string;
  }): Promise<StorefrontReleaseDTO> {
    const note = normalizeReleaseNote(data.note);
    const next = note
      ? sql`json_set(coalesce(${storefrontReleases.metadata}, '{}'), '$.note', ${note})`
      : sql`json_remove(coalesce(${storefrontReleases.metadata}, '{}'), '$.note')`;
    const db = await getDb();
    const [updated] = await db
      .update(storefrontReleases)
      .set({
        metadata: sql`nullif(${next}, '{}')` as never,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storefrontReleases.id, data.releaseId),
          eq(storefrontReleases.storefrontId, data.storefrontId),
          isNull(storefrontReleases.deletedAt),
        ),
      )
      .returning();

    if (!updated) {
      throw new Error(
        `RELEASE_NOT_FOUND: Release "${data.releaseId}" was not found for this storefront.`,
      );
    }
    return mapReleaseRowToDTO(updated);
  },

  /**
   * Claims the storefront's deployment slot, or reports it already taken.
   *
   * One conditional statement: reading the holder and then writing it would
   * leave the same gap between check and act that the activation CAS already
   * leaves around the deploy. An expired lease is taken over only while it is
   * still `preparing`: its holder can then no longer pass
   * `beginDeploymentSwitch`, so whatever it goes on doing never reaches the
   * site. A `switching` lease, or one with no phase (an older server's), is
   * never taken over: the upload API cannot fence a stale writer, so its
   * abandoned owner needs verified operational recovery.
   */
  async acquireDeploymentLease(args: {
    storefrontId: string;
    owner: string;
    expiresAt: number;
    now: number;
  }): Promise<boolean> {
    const result = await env.DATABASE.prepare(
      `
      UPDATE storefronts
      SET deployment_lease_owner = ?1,
          deployment_lease_expires_at = ?2,
          deployment_lease_phase = 'preparing'
      WHERE id = ?3
        AND deleted_at IS NULL
        AND (
          deployment_lease_owner IS NULL
          OR (
            deployment_lease_phase = 'preparing'
            AND deployment_lease_expires_at < ?4
          )
        )
    `,
    )
      .bind(args.owner, args.expiresAt, args.storefrontId, args.now)
      .run();

    return (result.meta?.changes ?? 0) > 0;
  },

  /**
   * Moves this owner's lease from `preparing` to `switching`, or reports that
   * it no longer holds it. From here on nobody can take the lease over, so
   * the holder may change what the site serves.
   */
  async beginDeploymentSwitch(args: {
    storefrontId: string;
    owner: string;
  }): Promise<boolean> {
    const result = await env.DATABASE.prepare(
      `
      UPDATE storefronts
      SET deployment_lease_phase = 'switching'
      WHERE id = ?1
        AND deployment_lease_owner = ?2
        AND deployment_lease_phase = 'preparing'
    `,
    )
      .bind(args.storefrontId, args.owner)
      .run();

    return (result.meta?.changes ?? 0) > 0;
  },

  /** Releases the lease only if this owner still holds it. */
  async releaseDeploymentLease(args: {
    storefrontId: string;
    owner: string;
  }): Promise<void> {
    await env.DATABASE.prepare(
      `
      UPDATE storefronts
      SET deployment_lease_owner = NULL,
          deployment_lease_expires_at = NULL,
          deployment_lease_phase = NULL
      WHERE id = ?1 AND deployment_lease_owner = ?2
    `,
    )
      .bind(args.storefrontId, args.owner)
      .run();
  },
};
