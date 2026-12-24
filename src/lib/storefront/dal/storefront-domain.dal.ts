import { getDb } from "@/db";
import {
  storefrontDomains,
  storefrontReleases,
  storefronts,
  storefrontThemeBuilds,
  type StorefrontDomainRouteState,
} from "@/db/storefront.schema";
import { likeContains } from "@/lib/db/like-query";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import type { StorefrontDomainDTO } from "../dto/storefront-domain.dto";
import { toStorefrontDomainDTO } from "../mapper/storefront-domain.mapper";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import { firstOrNull } from "@/lib/db/single-row";

const activeStorefront = async () => {
  const db = await getDb();
  const [storefront] = await db
    .select({ id: storefronts.id })
    .from(storefronts)
    .where(isNull(storefronts.deletedAt))
    .orderBy(asc(storefronts.createdAt))
    .limit(1);
  return storefront ?? null;
};

export const storefrontDomainDal = {
  activeStorefront,
  async findById(id: string) {
    const db = await getDb();
    return firstOrNull(
      await db
        .select()
        .from(storefrontDomains)
        .where(
          and(
            eq(storefrontDomains.id, id),
            isNull(storefrontDomains.deletedAt),
          ),
        )
        .limit(1),
    );
  },
  async findByHostname(hostname: string) {
    const db = await getDb();
    return firstOrNull(
      await db
        .select()
        .from(storefrontDomains)
        .where(
          and(
            eq(storefrontDomains.hostname, hostname),
            isNull(storefrontDomains.deletedAt),
          ),
        )
        .limit(1),
    );
  },
  async listPage(options: {
    query?: string | null;
    sortBy: "hostname" | "createdAt" | "updatedAt";
    sortOrder: "asc" | "desc";
    page: number;
    limit: number;
  }) {
    const storefront = await activeStorefront();
    if (!storefront) return { domains: [] as StorefrontDomainDTO[], total: 0 };
    const db = await getDb();
    const conditions: SQL[] = [
      eq(storefrontDomains.storefrontId, storefront.id),
      isNull(storefrontDomains.deletedAt),
    ];
    if (options.query?.trim())
      conditions.push(
        likeContains(storefrontDomains.hostname, options.query.trim()),
      );
    const condition = and(...conditions);
    const column = {
      hostname: storefrontDomains.hostname,
      createdAt: storefrontDomains.createdAt,
      updatedAt: storefrontDomains.updatedAt,
    }[options.sortBy];
    const [counts, rows] = await Promise.all([
      db.select({ value: count() }).from(storefrontDomains).where(condition),
      db
        .select()
        .from(storefrontDomains)
        .where(condition)
        .orderBy(options.sortOrder === "asc" ? asc(column) : desc(column))
        .limit(options.limit)
        .offset((options.page - 1) * options.limit),
    ]);
    return {
      domains: rows.map(toStorefrontDomainDTO),
      total: Number(counts[0]?.value ?? 0),
    };
  },
  /**
   * The storefront's page subdomains: every hostname with a route, except
   * one whose provisioning failed (it serves nothing). A pending one counts:
   * its route is taken, and it is about to be served.
   */
  async listRouteMappings(storefrontId: string) {
    const db = await getDb();
    const rows = await db
      .select({
        id: storefrontDomains.id,
        hostname: storefrontDomains.hostname,
        routePath: storefrontDomains.routePath,
      })
      .from(storefrontDomains)
      .where(
        and(
          eq(storefrontDomains.storefrontId, storefrontId),
          isNull(storefrontDomains.deletedAt),
          isNotNull(storefrontDomains.routePath),
          ne(storefrontDomains.status, "failed"),
        ),
      )
      .orderBy(asc(storefrontDomains.hostname));
    return rows.flatMap((row) =>
      row.routePath
        ? [{ id: row.id, hostname: row.hostname, routePath: row.routePath }]
        : [],
    );
  },
  /**
   * What a public hostname leads to: its domain, storefront, active release,
   * that release's build, and the storefront's page subdomains in service.
   *
   * Asked for every public request, files included, so it is one round trip:
   * one joined row and, beside it, the mappings. Not a `batch`: Drizzle reads
   * a D1 batch's rows by column name, and joined tables share names.
   *
   * Nothing is judged here. `resolveStorefrontHost` refuses what may not be
   * served, from what is returned.
   */
  async findServingHost(hostname: string) {
    const db = await getDb();
    const [rows, routeMappings] = await Promise.all([
      db
        .select({
          domain: {
            id: storefrontDomains.id,
            storefrontId: storefrontDomains.storefrontId,
            hostname: storefrontDomains.hostname,
            status: storefrontDomains.status,
            routePath: storefrontDomains.routePath,
            routeState: storefrontDomains.routeState,
          },
          storefront: {
            id: storefronts.id,
            status: storefronts.status,
            domain: storefronts.domain,
          },
          release: {
            id: storefrontReleases.id,
            themeId: storefrontReleases.themeId,
            sourceRevisionId: storefrontReleases.sourceRevisionId,
            metadata: storefrontReleases.metadata,
            themeBuildId: storefrontReleases.themeBuildId,
            contentPublicationId: storefrontReleases.contentPublicationId,
          },
          build: {
            id: storefrontThemeBuilds.id,
            storefrontId: storefrontThemeBuilds.storefrontId,
            themeId: storefrontThemeBuilds.themeId,
            status: storefrontThemeBuilds.status,
            artifactPrefix: storefrontThemeBuilds.artifactPrefix,
            manifestJson: storefrontThemeBuilds.manifestJson,
            compilerId: storefrontThemeBuilds.compilerId,
            sourceRevisionId: storefrontThemeBuilds.sourceRevisionId,
            contentDependency: storefrontThemeBuilds.contentDependency,
            contentPublicationId: storefrontThemeBuilds.contentPublicationId,
            routeManifestJson: storefrontThemeBuilds.routeManifestJson,
          },
        })
        .from(storefrontDomains)
        .leftJoin(
          storefronts,
          and(
            eq(storefronts.id, storefrontDomains.storefrontId),
            isNull(storefronts.deletedAt),
          ),
        )
        .leftJoin(
          storefrontReleases,
          and(
            eq(storefrontReleases.id, storefronts.activeReleaseId),
            eq(storefrontReleases.storefrontId, storefronts.id),
            eq(storefrontReleases.status, "available"),
            isNull(storefrontReleases.deletedAt),
          ),
        )
        .leftJoin(
          storefrontThemeBuilds,
          and(
            eq(storefrontThemeBuilds.id, storefrontReleases.themeBuildId),
            isNull(storefrontThemeBuilds.deletedAt),
          ),
        )
        .where(
          and(
            eq(storefrontDomains.hostname, hostname),
            isNull(storefrontDomains.deletedAt),
          ),
        )
        .limit(1),
      storefrontDomainDal.listServedRouteMappings(hostname),
    ]);
    const row = firstOrNull(rows);
    return row && { ...row, routeMappings };
  },
  /**
   * The page subdomains in service (active, with a route the live release
   * serves) of the storefront `hostname` belongs to, through the route-path
   * index.
   */
  async listServedRouteMappings(hostname: string) {
    const db = await getDb();
    const asked = alias(storefrontDomains, "asked");
    const rows = await db
      .select({
        hostname: storefrontDomains.hostname,
        routePath: storefrontDomains.routePath,
      })
      .from(storefrontDomains)
      .where(
        and(
          inArray(
            storefrontDomains.storefrontId,
            db
              .select({ storefrontId: asked.storefrontId })
              .from(asked)
              .where(and(eq(asked.hostname, hostname), isNull(asked.deletedAt))),
          ),
          isNull(storefrontDomains.deletedAt),
          isNotNull(storefrontDomains.routePath),
          eq(storefrontDomains.status, "active"),
          or(
            isNull(storefrontDomains.routeState),
            ne(storefrontDomains.routeState, "missing"),
          ),
        ),
      );
    return rows.flatMap((row) =>
      row.routePath ? [{ hostname: row.hostname, routePath: row.routePath }] : [],
    );
  },
  /**
   * Records each mapped domain's `route_state` against the live release.
   * Scoped to `storefrontId`, non-deleted non-failed rows, and the exact
   * `routePath` that was judged so a concurrent admin edit to `route_path`
   * is never overwritten. Does not touch `updated_at` (which is `setRoutePath`'s
   * OCC token) and only writes rows whose `route_state` actually changes.
   */
  async updateRouteStates(
    storefrontId: string,
    updates: readonly Readonly<{
      id: string;
      routePath: string;
      routeState: StorefrontDomainRouteState;
    }>[],
  ): Promise<void> {
    if (updates.length === 0) return;
    const db = await getDb();
    const statements: BatchItem<"sqlite">[] = updates.map((entry) =>
      db
        .update(storefrontDomains)
        .set({ routeState: entry.routeState })
        .where(
          and(
            eq(storefrontDomains.id, entry.id),
            eq(storefrontDomains.storefrontId, storefrontId),
            isNull(storefrontDomains.deletedAt),
            eq(storefrontDomains.routePath, entry.routePath),
            ne(storefrontDomains.status, "failed"),
            or(
              isNull(storefrontDomains.routeState),
              ne(storefrontDomains.routeState, entry.routeState),
            ),
          ),
        ),
    );
    await db.batch(
      statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    );
  },
  /**
   * Fail-safe fallback when route-state sync fails after a release goes live:
   * marks every mapped non-failed domain `"unverified"` without touching
   * `updated_at`, so a stale `"missing"` can never 404 a route that exists.
   */
  async markMappedRoutesUnverified(storefrontId: string): Promise<void> {
    const db = await getDb();
    await db
      .update(storefrontDomains)
      .set({ routeState: "unverified" })
      .where(
        and(
          eq(storefrontDomains.storefrontId, storefrontId),
          isNull(storefrontDomains.deletedAt),
          isNotNull(storefrontDomains.routePath),
          ne(storefrontDomains.status, "failed"),
          or(
            isNull(storefrontDomains.routeState),
            ne(storefrontDomains.routeState, "unverified"),
          ),
        ),
      );
  },
  /**
   * Sets or clears a hostname's route, only on the row as the caller read it
   * (`expectedUpdatedAt`) and never on the primary domain. False when no row
   * matched: it changed, became primary or was removed in the meantime. Two
   * hostnames for one route are refused by the table's unique index.
   */
  async setRoutePath(data: {
    id: string;
    routePath: string | null;
    expectedUpdatedAt: string;
  }): Promise<boolean> {
    const db = await getDb();
    const updated = await db
      .update(storefrontDomains)
      .set({
        routePath: data.routePath,
        routeState: data.routePath ? "ok" : null,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storefrontDomains.id, data.id),
          eq(storefrontDomains.updatedAt, data.expectedUpdatedAt),
          eq(storefrontDomains.isPrimary, false),
          isNull(storefrontDomains.deletedAt),
        ),
      )
      .returning({ id: storefrontDomains.id });
    return updated.length > 0;
  },
  async createPending(data: {
    id: string;
    storefrontId: string;
    hostname: string;
    routePath?: string | null;
  }) {
    const db = await getDb();
    const now = new Date().toISOString();
    await db.insert(storefrontDomains).values({
      ...data,
      routePath: data.routePath ?? null,
      routeState: data.routePath ? "ok" : null,
      cloudflareDomainId: null,
      isPrimary: false,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
  },
  async activate(
    id: string,
    storefrontId: string,
    hostname: string,
    cloudflareDomainId: string | null,
    makePrimary: boolean,
  ) {
    const db = await getDb();
    const now = new Date().toISOString();
    const statements: BatchItem<"sqlite">[] = [];
    if (makePrimary) {
      statements.push(
        db
          .update(storefrontDomains)
          .set({ isPrimary: false, updatedAt: now })
          .where(
            and(
              eq(storefrontDomains.storefrontId, storefrontId),
              isNull(storefrontDomains.deletedAt),
            ),
          ),
      );
    }
    statements.push(
      db
        .update(storefrontDomains)
        .set({
          cloudflareDomainId,
          isPrimary: makePrimary,
          status: "active",
          errorMessage: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(storefrontDomains.id, id),
            isNull(storefrontDomains.deletedAt),
          ),
        ),
    );
    if (makePrimary) {
      statements.push(
        db
          .update(storefronts)
          .set({ domain: hostname, updatedAt: now })
          .where(eq(storefronts.id, storefrontId)),
      );
    }
    await db.batch(
      statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    );
  },
  async markFailed(id: string, message: string) {
    const db = await getDb();
    await db
      .update(storefrontDomains)
      .set({
        status: "failed",
        errorMessage: message.slice(0, 500),
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(eq(storefrontDomains.id, id), isNull(storefrontDomains.deletedAt)),
      );
  },
  async setPrimary(id: string, storefrontId: string, hostname: string) {
    const db = await getDb();
    const now = new Date().toISOString();
    await db.batch([
      db
        .update(storefrontDomains)
        .set({ isPrimary: false, updatedAt: now })
        .where(
          and(
            eq(storefrontDomains.storefrontId, storefrontId),
            isNull(storefrontDomains.deletedAt),
          ),
        ),
      db
        .update(storefrontDomains)
        .set({ isPrimary: true, updatedAt: now })
        .where(
          and(
            eq(storefrontDomains.id, id),
            eq(storefrontDomains.status, "active"),
            isNull(storefrontDomains.deletedAt),
          ),
        ),
      db
        .update(storefronts)
        .set({ domain: hostname, updatedAt: now })
        .where(eq(storefronts.id, storefrontId)),
    ]);
  },
  async softDelete(ids: string[]) {
    if (!ids.length) return;
    const db = await getDb();
    const now = new Date().toISOString();
    await db
      .update(storefrontDomains)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(storefrontDomains.id, ids));
  },
};
