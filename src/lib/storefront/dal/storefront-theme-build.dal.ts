import {
  parseCollectionsDeclaration,
  type CollectionDeclaration,
} from "../collections/collection-declaration";
import {
  COLLECTION_SCHEMA_BREAKING,
  collectionSchemaUsageOf,
  judgeCollectionSchemaChange,
} from "../collections/collection-schema-compat";
import { storefrontCollectionItemDal } from "./storefront-collection-item.dal";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import {
  assertCollectionPublishLimits,
  projectCollectionEntries,
} from "../collections/collection-projection";
import { getDb } from "@/db";
import {
  storefrontReleases,
  storefrontThemeBuilds,
  storefrontThemeRevisions,
  storefrontThemes,
  storefronts,
  type StorefrontThemeBuildContentDependency,
} from "@/db/storefront.schema";
import type {
  StorefrontThemeBuildDTO,
  ThemeBuildContentSnapshot,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { ThemeFrameworkId } from "@/lib/storefront/theme-framework/theme-framework.types";
import { storefrontContentPublicationDal } from "./storefront-content-publication.dal";
import type { StorefrontThemeRevisionDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  isCancellableThemeBuildStatus,
  isTerminalThemeBuildStatus,
} from "@/lib/storefront/theme-build-status";
import { and, asc, desc, eq, isNotNull, isNull, lt } from "drizzle-orm";

/** A row's accepted declaration, as far as the judge reads it; else null. */
function acceptedCollectionDeclaration(
  value: unknown,
): CollectionDeclaration | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = (value as { fields?: unknown }).fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return null;
  }
  for (const field of Object.values(fields)) {
    if (
      !field ||
      typeof field !== "object" ||
      typeof (field as { type?: unknown }).type !== "string"
    ) {
      return null;
    }
  }
  return value as CollectionDeclaration;
}

/**
 * The seal's schema check (collections v1 design, B3 "建置封存"): the
 * declaration of the source revision being built, against the declaration
 * last accepted for each collection, by the one compatibility function the
 * admin's writes use. Reads only; never writes `storefront_collections`.
 *
 * - A revision older than the accepted declaration (`sourceGeneration` below
 *   `accepted_source_generation`) is not judged: it lacks fields added since,
 *   and the projection leaves those out.
 * - Otherwise a breaking change (a field's type changed, a field or option
 *   still in use removed) fails the seal. Projected instead, values of the
 *   old type would reach the Theme as the new one, and a removed field's
 *   values would vanish without a word.
 * - A collection the revision does not declare, or declares wrongly, is not
 *   judged: it is projected out, and a read of it is refused.
 */
async function assertCollectionSchemasSealable(input: {
  storefrontId: string;
  declared: readonly CollectionDeclaration[];
  sourceGeneration: number | null;
}): Promise<void> {
  if (input.declared.length === 0) return;
  const rows = new Map(
    (await storefrontCollectionItemDal.listCollections(input.storefrontId)).map(
      (row) => [row.key, row],
    ),
  );
  const refusals: string[] = [];
  for (const declared of input.declared) {
    const row = rows.get(declared.key);
    if (!row) continue;
    if (
      input.sourceGeneration !== null &&
      input.sourceGeneration < row.acceptedSourceGeneration
    ) {
      continue;
    }
    const accepted = acceptedCollectionDeclaration(row.acceptedSchema);
    if (!accepted) {
      refusals.push(
        `the stored declaration of "${declared.key}" could not be read.`,
      );
      continue;
    }
    // "In use" is read only when the verdict depends on it.
    let asked = false;
    const first = judgeCollectionSchemaChange(accepted, declared, {
      itemsWithField: () => ((asked = true), 0),
      itemsWithValue: () => ((asked = true), 0),
    });
    const verdict = asked
      ? judgeCollectionSchemaChange(
          accepted,
          declared,
          collectionSchemaUsageOf(
            await storefrontCollectionItemDal.listRevisionDataInUse(
              input.storefrontId,
              row.id,
            ),
          ),
        )
      : first;
    if (!verdict.compatible) {
      refusals.push(
        `Collection "${declared.key}": ${verdict.problems.map((problem) => problem.message).join(" ")}`,
      );
    }
  }
  if (refusals.length > 0) {
    throw new Error(
      `${COLLECTION_SCHEMA_BREAKING}: src/morph/collections.ts in this source does not match the stored items. ${refusals.join(" ")} Change the declaration back, or edit the items in the dashboard first. Nothing was built.`,
    );
  }
}

function mapBuildRowToDTO(
  row: typeof storefrontThemeBuilds.$inferSelect,
): StorefrontThemeBuildDTO {
  return {
    id: row.id,
    storefrontId: row.storefrontId,
    themeId: row.themeId,
    sourceRevisionId: row.sourceRevisionId,
    status: row.status,
    inputHash: row.inputHash,
    compilerId: row.compilerId,
    compilerVersion: row.compilerVersion,
    framework: row.framework ?? null,
    inputHashFormat: row.inputHashFormat ?? null,
    toolchainId: row.toolchainId ?? null,
    dependencies: row.dependenciesJson ?? null,
    contentPublicationId: row.contentPublicationId ?? null,
    contentDependency: row.contentDependency ?? null,
    routeManifestJson: row.routeManifestJson ?? null,
    routeManifestDigest: row.routeManifestDigest ?? null,
    artifactPrefix: row.artifactPrefix,
    manifestJson: row.manifestJson,
    diagnosticsJson: row.diagnosticsJson,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRevisionRowToDTO(
  row: typeof storefrontThemeRevisions.$inferSelect,
): StorefrontThemeRevisionDTO {
  return {
    id: row.id,
    storefrontId: row.storefrontId,
    themeId: row.themeId,
    revisionNumber: row.revisionNumber,
    // The workspace generation the revision was cut at: what the seal's
    // schema check compares with a collection's accepted generation.
    sourceGeneration: row.sourceGeneration,
    message: row.message,
    source: row.source as "manual" | "ai" | "publish" | "rollback",
    sourceManifest: (row.sourceManifest ??
      null) as StorefrontThemeRevisionDTO["sourceManifest"],
    snapshot: (row.snapshot ?? []) as StorefrontThemeRevisionDTO["snapshot"],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

/**
 * A release's projected collections, by storefront and release. A release's
 * publication and source revision never change, so neither does this; kept
 * for the few releases a Worker instance answers for (the active one, and
 * one a render is still pinned to across a publish).
 */
const RELEASE_COLLECTIONS_KEPT = 4;
const releaseCollections = new Map<
  string,
  Readonly<{ publicationId: string; collections: StorefrontCollectionsContent }>
>();

export const storefrontThemeBuildDal = {
  /**
   * What a release answers a collection read with (`collection-read.ts`):
   * the collection entries its publication sealed, projected by the
   * declaration of the release's own source revision, through the same
   * function its build was sealed and its publish was compared with (design
   * B2). Never an item's draft, and never another release's content.
   *
   * `publicationId` is the publication the read was resolved to (the active
   * release's, or a render context's pin); null when the release is not this
   * storefront's or does not hold that publication.
   */
  async readReleaseCollections(data: {
    storefrontId: string;
    releaseId: string;
    publicationId: string | null;
    /**
     * The release's Theme source while a publish checks it before writing it
     * to the database. A release that is there is read, whatever this says.
     */
    unreleasedSource?: { themeId: string; sourceRevisionId: string };
    /**
     * The text of `src/morph/collections.ts` in the release's source
     * revision, through the revision store
     * (`ThemeRevisionStore.readRevisionTextFile`); null when the revision has
     * no such file. Never `getRevision().snapshot`, which is empty for a
     * revision stored as blobs.
     */
    readDeclarationSource(source: {
      themeId: string;
      sourceRevisionId: string;
    }): Promise<string | null>;
  }): Promise<StorefrontCollectionsContent | null> {
    if (!data.publicationId) return null;
    const key = `${data.storefrontId}:${data.releaseId}`;
    const kept = releaseCollections.get(key);
    if (kept) {
      return kept.publicationId === data.publicationId
        ? kept.collections
        : null;
    }
    const db = await getDb();
    const [stored] = await db
      .select({
        themeId: storefrontReleases.themeId,
        sourceRevisionId: storefrontReleases.sourceRevisionId,
        contentPublicationId: storefrontReleases.contentPublicationId,
      })
      .from(storefrontReleases)
      .where(
        and(
          eq(storefrontReleases.id, data.releaseId),
          eq(storefrontReleases.storefrontId, data.storefrontId),
          isNull(storefrontReleases.deletedAt),
        ),
      )
      .limit(1);
    const release =
      stored ??
      (data.unreleasedSource && {
        ...data.unreleasedSource,
        contentPublicationId: data.publicationId,
      });
    if (!release || release.contentPublicationId !== data.publicationId) {
      return null;
    }
    const [declarationSource, publication] = await Promise.all([
      data.readDeclarationSource({
        themeId: release.themeId,
        sourceRevisionId: release.sourceRevisionId,
      }),
      storefrontContentPublicationDal.getById(
        data.storefrontId,
        data.publicationId,
      ),
    ]);
    if (!publication) return null;
    const collections = projectCollectionEntries(
      await storefrontContentPublicationDal.readCollectionEntriesForDraft({
        publication,
      }),
      parseCollectionsDeclaration(declarationSource),
    );
    releaseCollections.set(key, {
      publicationId: data.publicationId,
      collections,
    });
    while (releaseCollections.size > RELEASE_COLLECTIONS_KEPT) {
      releaseCollections.delete(releaseCollections.keys().next().value!);
    }
    return collections;
  },

  /**
   * The collection entries a Build Preview reads: `publicationId`'s (the
   * content the preview shows), projected by the declaration of the build's
   * own source revision, as the build's seal was (design B2). Null when the
   * build is not this storefront's and Theme's, or the publication is not
   * this storefront's; every collection read is then refused.
   */
  async readBuildCollections(data: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    publicationId: string | null;
    /** As `readReleaseCollections` takes it. */
    readDeclarationSource(source: {
      themeId: string;
      sourceRevisionId: string;
    }): Promise<string | null>;
  }): Promise<StorefrontCollectionsContent | null> {
    if (!data.publicationId) return null;
    const build = await this.getBuildById(data.buildId);
    if (
      !build ||
      build.storefrontId !== data.storefrontId ||
      build.themeId !== data.themeId
    ) {
      return null;
    }
    const [declarationSource, publication] = await Promise.all([
      data.readDeclarationSource({
        themeId: build.themeId,
        sourceRevisionId: build.sourceRevisionId,
      }),
      storefrontContentPublicationDal.getById(
        data.storefrontId,
        data.publicationId,
      ),
    ]);
    if (!publication) return null;
    return projectCollectionEntries(
      await storefrontContentPublicationDal.readCollectionEntriesForDraft({
        publication,
      }),
      parseCollectionsDeclaration(declarationSource),
    );
  },

  /**
   * `collectionsDeclarationSource` is the text of the build's source
   * revision's `src/morph/collections.ts` (null when that revision has no
   * such file): the publication's collection entries are projected by it and
   * by nothing else (design B2). Left out, the snapshot carries no
   * collection data and every collection read of it is refused; only a
   * caller that validates the publication without building from it may.
   */
  async readBuildContentSnapshot(data: {
    storefrontId: string;
    themeId: string;
    contentPublicationId?: string | null;
    collectionsDeclarationSource?: string | null;
    /**
     * Given by the seal of a build (and by nothing else): the
     * `source_generation` of the build's source revision, null when the
     * revision records none. The revision's declaration is then judged
     * against each collection's accepted one (design B3, "建置封存"), and a
     * breaking change fails the seal with `COLLECTION_SCHEMA_BREAKING`.
     */
    sealSourceGeneration?: number | null;
  }): Promise<ThemeBuildContentSnapshot | undefined> {
    if (!data.contentPublicationId) return undefined;
    await storefrontContentPublicationDal.assertValidForRelease({
      storefrontId: data.storefrontId,
      publicationId: data.contentPublicationId,
    });
    const publication = await storefrontContentPublicationDal.getById(
      data.storefrontId,
      data.contentPublicationId,
    );
    if (!publication) throw new Error("BUILD_CONTENT_PUBLICATION_NOT_FOUND");
    const documents =
      await storefrontContentPublicationDal.readDocumentsForDraft({
        themeId: data.themeId,
        publication,
      });
    if (data.collectionsDeclarationSource === undefined) {
      return {
        publicationId: publication.id,
        storefrontId: publication.storefrontId,
        themeId: data.themeId,
        documents,
      };
    }
    const declaration = parseCollectionsDeclaration(
      data.collectionsDeclarationSource,
    );
    if (data.sealSourceGeneration !== undefined) {
      await assertCollectionSchemasSealable({
        storefrontId: data.storefrontId,
        declared: declaration.collections.flatMap((collection) =>
          collection.status === "valid" ? [collection.declaration] : [],
        ),
        sourceGeneration: data.sealSourceGeneration,
      });
    }
    const collections = projectCollectionEntries(
      await storefrontContentPublicationDal.readCollectionEntriesForDraft({
        publication,
      }),
      declaration,
    );
    assertCollectionPublishLimits(collections);
    return {
      publicationId: publication.id,
      storefrontId: publication.storefrontId,
      themeId: data.themeId,
      documents,
      collections,
    };
  },

  /**
   * Validates that theme belongs to storefront and neither is deleted.
   */
  async verifyThemeOwnership(
    storefrontId: string,
    themeId: string,
  ): Promise<boolean> {
    const db = await getDb();
    const [theme] = await db
      .select({ id: storefrontThemes.id })
      .from(storefrontThemes)
      .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
      .where(
        and(
          eq(storefrontThemes.id, themeId),
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )
      .limit(1);
    return Boolean(theme);
  },

  /**
   * The framework the site records (`storefront_themes.framework`), as
   * stored: NULL for a site that records none, `undefined` for no such
   * site. Never mapped here; `ThemeBuildService` checks it.
   */
  async readThemeFramework(
    storefrontId: string,
    themeId: string,
  ): Promise<string | null | undefined> {
    const db = await getDb();
    const [theme] = await db
      .select({ framework: storefrontThemes.framework })
      .from(storefrontThemes)
      .where(
        and(
          eq(storefrontThemes.id, themeId),
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
        ),
      )
      .limit(1);
    return theme ? theme.framework : undefined;
  },

  /**
   * Validates that the source revision exists, belongs to the exact storefrontId and themeId,
   * and is not deleted.
   */
  async verifyRevisionOwnership(
    storefrontId: string,
    themeId: string,
    sourceRevisionId: string,
  ): Promise<boolean> {
    const revision = await this.getRevision(
      storefrontId,
      themeId,
      sourceRevisionId,
    );
    return Boolean(revision);
  },

  /**
   * Retrieves a single revision record by ID.
   */
  async getRevision(
    storefrontId: string,
    themeId: string,
    sourceRevisionId: string,
  ): Promise<StorefrontThemeRevisionDTO | null> {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeRevisions)
      .where(
        and(
          eq(storefrontThemeRevisions.id, sourceRevisionId),
          eq(storefrontThemeRevisions.storefrontId, storefrontId),
          eq(storefrontThemeRevisions.themeId, themeId),
          isNull(storefrontThemeRevisions.deletedAt),
        ),
      )
      .limit(1);
    return row ? mapRevisionRowToDTO(row) : null;
  },

  /**
   * Creates a new Theme Build record permanently bound to an immutable sourceRevisionId.

   * Initial status is "queued".
   */
  async createBuild(
    storefrontId: string,
    themeId: string,
    options: {
      sourceRevisionId: string;
      createdBy?: string;
      dependencies?: Readonly<Record<string, string>>;
      contentPublicationId?: string;
      /** Absent records nothing, which reads as TanStack Start. */
      framework?: ThemeFrameworkId;
      /** Every new build: format 2 with its framework and toolchain recorded. */
      inputHashFormat?: 2;
      toolchainId?: string;
    },
  ): Promise<StorefrontThemeBuildDTO> {
    const isThemeOwner = await this.verifyThemeOwnership(storefrontId, themeId);
    if (!isThemeOwner) {
      throw new Error("Theme not found or does not belong to storefront");
    }

    const isRevisionValid = await this.verifyRevisionOwnership(
      storefrontId,
      themeId,
      options.sourceRevisionId,
    );
    if (!isRevisionValid) {
      throw new Error(
        "Theme source revision not found or does not belong to specified storefront and theme",
      );
    }

    // Only an existing, validated publication can bind queued content input.
    // Source-only builds do not query content and keep their existing identity.
    await this.readBuildContentSnapshot({
      storefrontId,
      themeId,
      contentPublicationId: options.contentPublicationId,
    });
    const db = await getDb();
    const buildId = crypto.randomUUID();
    const now = new Date().toISOString();

    const [created] = await db
      .insert(storefrontThemeBuilds)
      .values({
        id: buildId,
        storefrontId,
        themeId,
        sourceRevisionId: options.sourceRevisionId,
        contentPublicationId: options.contentPublicationId ?? null,
        framework: options.framework ?? null,
        inputHashFormat: options.inputHashFormat ?? null,
        toolchainId: options.toolchainId ?? null,
        dependenciesJson: options.dependencies
          ? { ...options.dependencies }
          : null,
        status: "queued",
        createdBy: options.createdBy ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!created) {
      throw new Error("Failed to create theme build record");
    }

    return mapBuildRowToDTO(created);
  },

  /**
   * Retrieves a single build record by ID.
   */
  async getBuild(
    storefrontId: string,
    themeId: string,
    buildId: string,
  ): Promise<StorefrontThemeBuildDTO | null> {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .limit(1);

    return row ? mapBuildRowToDTO(row) : null;
  },

  /**
   * Retrieves a build record by ID across all storefronts/themes.
   * Note: Caller MUST perform tenant authorization and theme ownership validation.
   */
  async getBuildById(buildId: string): Promise<StorefrontThemeBuildDTO | null> {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .limit(1);

    return row ? mapBuildRowToDTO(row) : null;
  },

  /**
   * Retrieves both Build and bound Source Revision records needed for materialization.
   */
  async getBuildMaterializationSource(
    storefrontId: string,
    themeId: string,
    buildId: string,
  ): Promise<{
    build: StorefrontThemeBuildDTO;
    revision: StorefrontThemeRevisionDTO;
  }> {
    const db = await getDb();
    const [buildRow] = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .limit(1);

    if (!buildRow) {
      throw new Error(
        `BUILD_NOT_FOUND: Theme build "${buildId}" not found for storefront "${storefrontId}" and theme "${themeId}".`,
      );
    }

    const [revisionRow] = await db
      .select()
      .from(storefrontThemeRevisions)
      .where(
        and(
          eq(storefrontThemeRevisions.id, buildRow.sourceRevisionId),
          eq(storefrontThemeRevisions.storefrontId, storefrontId),
          eq(storefrontThemeRevisions.themeId, themeId),
          isNull(storefrontThemeRevisions.deletedAt),
        ),
      )
      .limit(1);

    if (!revisionRow) {
      throw new Error(
        `SOURCE_REVISION_NOT_FOUND: Immutable source revision "${buildRow.sourceRevisionId}" bound to build "${buildId}" was not found or was deleted.`,
      );
    }

    return {
      build: mapBuildRowToDTO(buildRow),
      revision: mapRevisionRowToDTO(revisionRow),
    };
  },

  /**
   * Lists historical build records for a theme.
   */
  async listBuilds(
    storefrontId: string,
    themeId: string,
    options?: { limit?: number; offset?: number; succeededOnly?: boolean },
  ): Promise<StorefrontThemeBuildDTO[]> {
    const isOwner = await this.verifyThemeOwnership(storefrontId, themeId);
    if (!isOwner) return [];

    const db = await getDb();
    const rows = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          options?.succeededOnly ? eq(storefrontThemeBuilds.status, "succeeded") : undefined,
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .orderBy(desc(storefrontThemeBuilds.createdAt))
      .limit(options?.limit ?? 50)
      .offset(options?.offset ?? 0);

    return rows.map(mapBuildRowToDTO);
  },

  /**
   * Builds of any storefront still "building" that started before
   * `startedBefore` (ISO), oldest first. For the sweep that fails abandoned
   * builds: it reads here and writes through `markBuildFailed`, whose write
   * holds only while the row is still in the state it read.
   */
  async listBuildingStartedBefore(
    startedBefore: string,
    limit = 50,
  ): Promise<StorefrontThemeBuildDTO[]> {
    const db = await getDb();
    const rows = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.status, "building"),
          lt(storefrontThemeBuilds.startedAt, startedBefore),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .orderBy(asc(storefrontThemeBuilds.startedAt))
      .limit(limit);
    return rows.map(mapBuildRowToDTO);
  },

  /**
   * Finds the latest succeeded build that strictly matches the complete 4-tuple identity:

   * sourceRevisionId + inputHash + compilerId + compilerVersion.
   */
  async findSucceededBuildByIdentity(params: {
    storefrontId: string;
    themeId: string;
    sourceRevisionId: string;
    inputHash: string;
    compilerId: string;
    compilerVersion: string;
  }): Promise<StorefrontThemeBuildDTO | null> {
    const isOwner = await this.verifyThemeOwnership(
      params.storefrontId,
      params.themeId,
    );
    if (!isOwner) return null;

    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.storefrontId, params.storefrontId),
          eq(storefrontThemeBuilds.themeId, params.themeId),
          eq(storefrontThemeBuilds.sourceRevisionId, params.sourceRevisionId),
          eq(storefrontThemeBuilds.inputHash, params.inputHash),
          eq(storefrontThemeBuilds.compilerId, params.compilerId),
          eq(storefrontThemeBuilds.compilerVersion, params.compilerVersion),
          eq(storefrontThemeBuilds.status, "succeeded"),
          isNotNull(storefrontThemeBuilds.artifactPrefix),
          isNotNull(storefrontThemeBuilds.manifestJson),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .orderBy(desc(storefrontThemeBuilds.createdAt))
      .limit(1);

    return row ? mapBuildRowToDTO(row) : null;
  },

  /**
   * State Transition: queued -> building with atomic compiler/input identity freeze.
   * Throws INVALID_STATE_TRANSITION if current status is not "queued".
   */
  async markBuildStarted(
    storefrontId: string,
    themeId: string,
    buildId: string,
    options: {
      inputHash: string;
      compilerId: string;
      compilerVersion: string;
      startedAt?: string;
    },
  ): Promise<StorefrontThemeBuildDTO> {
    const existing = await this.getBuild(storefrontId, themeId, buildId);
    if (!existing) {
      throw new Error(`Build ${buildId} not found`);
    }

    if (existing.status !== "queued") {
      throw new Error(
        `INVALID_STATE_TRANSITION: Cannot start build from status "${existing.status}". Only "queued" builds can transition to "building".`,
      );
    }

    const db = await getDb();
    const now = new Date().toISOString();
    const startedAt = options.startedAt ?? now;

    const [updated] = await db
      .update(storefrontThemeBuilds)
      .set({
        status: "building",
        inputHash: options.inputHash,
        compilerId: options.compilerId,
        compilerVersion: options.compilerVersion,
        startedAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          eq(storefrontThemeBuilds.status, "queued"),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .returning();

    if (!updated) {
      throw new Error(
        "CONFLICT_STATE_CONCURRENCY: Build status changed concurrently during start transition or already building",
      );
    }

    return mapBuildRowToDTO(updated);
  },

  /**
   * State Transition: building -> succeeded
   * Throws INVALID_STATE_TRANSITION if current status is not "building".
   * Note: Build identity fields (sourceRevisionId, inputHash, compilerId, compilerVersion) are permanently frozen and cannot be altered.
   * Requires non-empty artifactPrefix and non-null manifestJson to guarantee full build provenance.
   */
  async markBuildSucceeded(
    storefrontId: string,
    themeId: string,
    buildId: string,
    options: {
      artifactPrefix: string;
      manifestJson: any;
      diagnosticsJson?: any;
      completedAt?: string;
      /** What the runner proved; omitted leaves the build unknown (NULL). */
      contentDependency?: StorefrontThemeBuildContentDependency;
      /**
       * The build's own route manifest, as the runner read and Core judged
       * it; stored as given, with its digest. Omitted or null stores none.
       */
      routeManifest?: Readonly<{ json: string; digest: string }> | null;
    },
  ): Promise<StorefrontThemeBuildDTO> {
    const existing = await this.getBuild(storefrontId, themeId, buildId);
    if (!existing) {
      throw new Error(`Build ${buildId} not found`);
    }

    if (existing.status !== "building") {
      throw new Error(
        `INVALID_STATE_TRANSITION: Cannot succeed build from status "${existing.status}". Only "building" builds can transition to "succeeded".`,
      );
    }

    if (
      options.contentDependency !== undefined &&
      options.contentDependency !== "dependent" &&
      options.contentDependency !== "independent"
    ) {
      throw new Error(
        `INVALID_CONTENT_DEPENDENCY: "${String(options.contentDependency)}" is not a recorded content dependency.`,
      );
    }

    if (
      !options?.artifactPrefix ||
      typeof options.artifactPrefix !== "string" ||
      options.artifactPrefix.trim().length === 0
    ) {
      throw new Error(
        "CANNOT_SUCCEED_BUILD_WITHOUT_ARTIFACT: markBuildSucceeded requires a valid non-empty artifactPrefix.",
      );
    }

    if (
      options?.manifestJson === undefined ||
      options?.manifestJson === null ||
      typeof options.manifestJson !== "object"
    ) {
      throw new Error(
        "CANNOT_SUCCEED_BUILD_WITHOUT_MANIFEST: markBuildSucceeded requires a valid canonical manifestJson object.",
      );
    }

    const db = await getDb();
    const now = new Date().toISOString();
    const completedAt = options.completedAt ?? now;

    const [updated] = await db
      .update(storefrontThemeBuilds)
      .set({
        status: "succeeded",
        artifactPrefix: options.artifactPrefix.trim(),
        manifestJson: options.manifestJson,
        diagnosticsJson: options.diagnosticsJson ?? existing.diagnosticsJson,
        contentDependency: options.contentDependency ?? null,
        routeManifestJson: options.routeManifest?.json ?? null,
        routeManifestDigest: options.routeManifest?.digest ?? null,
        completedAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          eq(storefrontThemeBuilds.status, "building"),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .returning();

    if (!updated) {
      throw new Error(
        "CONFLICT_STATE_CONCURRENCY: Build status changed concurrently during success transition",
      );
    }

    return mapBuildRowToDTO(updated);
  },

  /**
   * State Transition: building -> failed OR queued -> failed (for pre-runner launch orchestration failure).
   * Throws INVALID_STATE_TRANSITION if current status is already terminal
   * ("succeeded", "failed" or "cancelled").
   */
  async markBuildFailed(
    storefrontId: string,
    themeId: string,
    buildId: string,
    options: {
      errorMessage: string;
      diagnosticsJson?: any;
      completedAt?: string;
    },
  ): Promise<StorefrontThemeBuildDTO> {
    const existing = await this.getBuild(storefrontId, themeId, buildId);
    if (!existing) {
      throw new Error(`Build ${buildId} not found`);
    }

    // A cancelled build is terminal and the cancel already won the row.
    // Destroying its Sandbox is what makes the runner fail, so without this the
    // runner would immediately relabel the cancellation as a failure.
    if (isTerminalThemeBuildStatus(existing.status)) {
      throw new Error(
        `INVALID_STATE_TRANSITION: Cannot fail build from terminal status "${existing.status}".`,
      );
    }

    const db = await getDb();
    const now = new Date().toISOString();
    const completedAt = options.completedAt ?? now;

    const [updated] = await db
      .update(storefrontThemeBuilds)
      .set({
        status: "failed",
        errorMessage: options.errorMessage,
        diagnosticsJson: options.diagnosticsJson ?? existing.diagnosticsJson,
        completedAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          eq(storefrontThemeBuilds.status, existing.status),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .returning();

    if (!updated) {
      throw new Error(
        "CONFLICT_STATE_CONCURRENCY: Build status changed concurrently during failure transition",
      );
    }

    return mapBuildRowToDTO(updated);
  },

  /**
   * State Transition: queued | building -> cancelled.
   *
   * Claiming the row is what makes a cancel authoritative. Queues cannot revoke
   * an in-flight message, so the caller destroys the build's Sandbox afterwards
   * and relies on this row to stop the runner's own write from landing.
   *
   * Returns `null` when the build already reached a terminal state, which is a
   * normal outcome — the build simply won the race — and not an error.
   */
  async markBuildCancelled(
    storefrontId: string,
    themeId: string,
    buildId: string,
    options: { reason?: string; completedAt?: string } = {},
  ): Promise<StorefrontThemeBuildDTO | null> {
    const existing = await this.getBuild(storefrontId, themeId, buildId);
    if (!existing) {
      throw new Error(`Build ${buildId} not found`);
    }
    if (!isCancellableThemeBuildStatus(existing.status)) {
      return null;
    }

    const db = await getDb();
    const now = new Date().toISOString();

    const [updated] = await db
      .update(storefrontThemeBuilds)
      .set({
        status: "cancelled",
        errorMessage: options.reason ?? "Build cancelled.",
        completedAt: options.completedAt ?? now,
        updatedAt: now,
      })
      .where(
        and(
          eq(storefrontThemeBuilds.id, buildId),
          eq(storefrontThemeBuilds.storefrontId, storefrontId),
          eq(storefrontThemeBuilds.themeId, themeId),
          // Compare-and-set on the status observed above: a build that settled
          // in between keeps its own result.
          eq(storefrontThemeBuilds.status, existing.status),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .returning();

    return updated ? mapBuildRowToDTO(updated) : null;
  },
};

export { isTerminalThemeBuildStatus };

export type StorefrontThemeBuildDAL = typeof storefrontThemeBuildDal;
