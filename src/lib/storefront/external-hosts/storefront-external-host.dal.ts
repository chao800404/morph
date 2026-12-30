import { getDb } from "@/db";
import {
  storefrontExternalHostAuditEvents,
  storefrontExternalHosts,
  type StorefrontExternalHostStatus,
} from "@/db/storefront-external-host.schema";
import { batchGuard } from "@/lib/db/batch-guard";
import { runGuardedBatch } from "@/lib/db/guarded-batch";
import { firstOrNull } from "@/lib/db/single-row";
import { and, asc, count, eq, ne, sql } from "drizzle-orm";
import {
  ExternalHostConflictError,
  ExternalHostLimitError,
} from "./external-host-errors";

/** Rows of one status a site may hold: a site's own code creates `asked`. */
export const EXTERNAL_HOSTS_PER_STATUS = 50;

export type StorefrontExternalHost = Readonly<{
  origin: string;
  status: Exclude<StorefrontExternalHostStatus, "removed">;
  secretNames: readonly string[];
  version: number;
}>;

const ORIGIN_UNIQUE =
  "storefront_external_hosts.storefront_id, storefront_external_hosts.origin";

const scopeOf = (storefrontId: string, origin: string) =>
  and(
    eq(storefrontExternalHosts.storefrontId, storefrontId),
    eq(storefrontExternalHosts.origin, origin),
  );

type Db = Awaited<ReturnType<typeof getDb>>;

const underLimit = (
  db: Db,
  storefrontId: string,
  status: StorefrontExternalHostStatus,
) =>
  sql`${db
    .select({ total: count() })
    .from(storefrontExternalHosts)
    .where(
      and(
        eq(storefrontExternalHosts.storefrontId, storefrontId),
        eq(storefrontExternalHosts.status, status),
      ),
    )} < ${EXTERNAL_HOSTS_PER_STATUS}`;

async function list(storefrontId: string): Promise<StorefrontExternalHost[]> {
  const db = await getDb();
  const rows = await db
    .select({
      origin: storefrontExternalHosts.origin,
      status: storefrontExternalHosts.status,
      secretNames: storefrontExternalHosts.secretNames,
      version: storefrontExternalHosts.version,
    })
    .from(storefrontExternalHosts)
    .where(
      and(
        eq(storefrontExternalHosts.storefrontId, storefrontId),
        ne(storefrontExternalHosts.status, "removed"),
      ),
    )
    .orderBy(asc(storefrontExternalHosts.origin));
  return rows as StorefrontExternalHost[];
}

/** Each allowed origin, with the secrets its requests may carry. */
async function approvedOrigins(
  storefrontId: string,
): Promise<Map<string, readonly string[]>> {
  const db = await getDb();
  const rows = await db
    .select({
      origin: storefrontExternalHosts.origin,
      secretNames: storefrontExternalHosts.secretNames,
    })
    .from(storefrontExternalHosts)
    .where(
      and(
        eq(storefrontExternalHosts.storefrontId, storefrontId),
        eq(storefrontExternalHosts.status, "approved"),
      ),
    );
  return new Map(rows.map((row) => [row.origin, row.secretNames]));
}

/**
 * Records that the site asked for a host nobody allowed. One statement, so
 * it can neither pass the limit nor touch an approval made meanwhile.
 */
async function recordAsked(input: {
  storefrontId: string;
  origin: string;
  now: string;
}): Promise<void> {
  const db = await getDb();
  await db
    .insert(storefrontExternalHosts)
    // Every column, in table order.
    .select(
      sql`SELECT ${crypto.randomUUID()}, ${input.storefrontId}, ${input.origin},
        'asked', '[]', 1, ${input.now}, ${input.now}
      WHERE ${underLimit(db, input.storefrontId, "asked")}`,
    )
    .onConflictDoUpdate({
      target: [
        storefrontExternalHosts.storefrontId,
        storefrontExternalHosts.origin,
      ],
      set: {
        status: "asked",
        version: sql`${storefrontExternalHosts.version} + 1`,
        updatedAt: input.now,
      },
      setWhere: eq(storefrontExternalHosts.status, "removed"),
    });
}

/**
 * Allows a host, takes the approval back, or (approved, with `secretNames`)
 * sets the secrets an allowed host receives. `expectedVersion` is the version
 * the admin saw; null allows a host they typed, which must not be allowed yet.
 * Allowing or removing a host leaves it with no secret.
 */
async function setStatus(input: {
  storefrontId: string;
  origin: string;
  status: "approved" | "removed";
  secretNames?: readonly string[];
  expectedVersion: number | null;
  actorId: string;
  now: string;
}): Promise<{ version: number }> {
  const db = await getDb();
  const scope = scopeOf(input.storefrontId, input.origin);
  const current = firstOrNull(
    await db
      .select({
        status: storefrontExternalHosts.status,
        version: storefrontExternalHosts.version,
      })
      .from(storefrontExternalHosts)
      .where(scope)
      .limit(1),
  );
  const stale =
    input.expectedVersion === null
      ? input.status === "removed" ||
        input.secretNames !== undefined ||
        current?.status === "approved"
      : current?.version !== input.expectedVersion ||
        (current.status === input.status) !== Boolean(input.secretNames);
  if (stale) throw new ExternalHostConflictError();

  const secretNames = [...(input.secretNames ?? [])];
  const approving = input.status === "approved" && !input.secretNames;
  if (
    approving &&
    (await approvedOrigins(input.storefrontId)).size >=
      EXTERNAL_HOSTS_PER_STATUS
  ) {
    throw new ExternalHostLimitError(EXTERNAL_HOSTS_PER_STATUS);
  }
  const version = (current?.version ?? 0) + 1;
  const unchanged = current
    ? sql`EXISTS ${db
        .select({ one: sql`1` })
        .from(storefrontExternalHosts)
        .where(
          and(scope, eq(storefrontExternalHosts.version, current.version)),
        )}`
    : sql`NOT EXISTS ${db
        .select({ one: sql`1` })
        .from(storefrontExternalHosts)
        .where(scope)}`;
  await runGuardedBatch(
    db,
    [
      batchGuard(
        db,
        approving
          ? sql`${unchanged} AND ${underLimit(db, input.storefrontId, "approved")}`
          : unchanged,
      ),
      current
        ? db
            .update(storefrontExternalHosts)
            .set({
              status: input.status,
              secretNames,
              version,
              updatedAt: input.now,
            })
            .where(scope)
        : db.insert(storefrontExternalHosts).values({
            id: crypto.randomUUID(),
            storefrontId: input.storefrontId,
            origin: input.origin,
            status: input.status,
            version,
            createdAt: input.now,
            updatedAt: input.now,
          }),
      db.insert(storefrontExternalHostAuditEvents).values({
        id: crypto.randomUUID(),
        storefrontId: input.storefrontId,
        origin: input.origin,
        action: input.secretNames
          ? "secrets"
          : approving
            ? "approve"
            : "remove",
        secretNames,
        version,
        actorId: input.actorId,
        createdAt: input.now,
      }),
    ],
    {
      uniqueConstraints: [ORIGIN_UNIQUE],
      onRefusal: () => new ExternalHostConflictError(),
    },
  );
  return { version };
}

export const storefrontExternalHostDal = {
  list,
  approvedOrigins,
  recordAsked,
  setStatus,
};
