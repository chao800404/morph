import { getDb } from "@/db";
import { users } from "@/db/auth.schema";
import {
  storefrontSecretAuditEvents,
  storefrontSecrets,
  type StorefrontSecretAuditAction,
  type StorefrontSecretEnvironment,
  type StorefrontSecretKind,
} from "@/db/storefront-secret.schema";
import { batchGuard } from "@/lib/db/batch-guard";
import { runGuardedBatch } from "@/lib/db/guarded-batch";
import { firstOrNull } from "@/lib/db/single-row";
import { and, asc, count, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  toStorefrontSecretDTO,
  type StorefrontSecretDTO,
} from "../dto/storefront-secret.dto";
import type { SealedSecret } from "../secrets/secret-crypto";
import {
  StorefrontSecretConflictError,
  StorefrontSecretLimitError,
} from "../secrets/secret-errors";

/**
 * The secrets vault's storage. Server-only, and the only module that reads
 * `ciphertext`/`iv` columns: `list` never selects them, `readSealed` is for
 * the platform reader in `storefront-secrets.server.ts` only.
 */

const NAME_UNIQUE =
  "storefront_secrets.storefront_id, storefront_secrets.environment, storefront_secrets.name";

type Db = Awaited<ReturnType<typeof getDb>>;

const scopeOf = (
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  name: string,
) =>
  and(
    eq(storefrontSecrets.storefrontId, storefrontId),
    eq(storefrontSecrets.environment, environment),
    eq(storefrontSecrets.name, name),
  );

const auditInsert = (
  db: Db,
  event: {
    storefrontId: string;
    environment: StorefrontSecretEnvironment;
    name: string;
    action: StorefrontSecretAuditAction;
    valueVersion: number;
    actorId: string;
    now: string;
  },
): BatchItem<"sqlite"> =>
  db.insert(storefrontSecretAuditEvents).values({
    id: crypto.randomUUID(),
    storefrontId: event.storefrontId,
    environment: event.environment,
    name: event.name,
    action: event.action,
    valueVersion: event.valueVersion,
    actorId: event.actorId,
    createdAt: event.now,
  });

const conflictOnRefusal = {
  uniqueConstraints: [NAME_UNIQUE],
  onRefusal: () => new StorefrontSecretConflictError(),
};

async function list(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
): Promise<StorefrontSecretDTO[]> {
  const db = await getDb();
  const rows = await db
    .select({
      name: storefrontSecrets.name,
      environment: storefrontSecrets.environment,
      kind: storefrontSecrets.kind,
      last4: storefrontSecrets.last4,
      previewReadable: storefrontSecrets.previewReadable,
      valueVersion: storefrontSecrets.valueVersion,
      updatedAt: storefrontSecrets.updatedAt,
      updatedBy: storefrontSecrets.updatedBy,
      updatedByName: users.name,
    })
    .from(storefrontSecrets)
    .leftJoin(users, eq(users.id, storefrontSecrets.updatedBy))
    .where(
      and(
        eq(storefrontSecrets.storefrontId, storefrontId),
        eq(storefrontSecrets.environment, environment),
        isNotNull(storefrontSecrets.ciphertext),
      ),
    )
    .orderBy(asc(storefrontSecrets.name));
  return rows.map(toStorefrontSecretDTO);
}

/**
 * The sealed value of one name, with the `value_version` it is, or null
 * when absent, cleared or of another kind.
 */
async function readSealed(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  name: string,
  kind?: StorefrontSecretKind,
): Promise<
  (SealedSecret & { kind: StorefrontSecretKind; valueVersion: number }) | null
> {
  const db = await getDb();
  const row = firstOrNull(
    await db
      .select({
        kind: storefrontSecrets.kind,
        ciphertext: storefrontSecrets.ciphertext,
        iv: storefrontSecrets.iv,
        keyVersion: storefrontSecrets.keyVersion,
        valueVersion: storefrontSecrets.valueVersion,
      })
      .from(storefrontSecrets)
      .where(
        and(
          scopeOf(storefrontId, environment, name),
          kind ? eq(storefrontSecrets.kind, kind) : undefined,
        ),
      )
      .limit(1),
  );
  if (!row || row.ciphertext === null || row.iv === null || row.keyVersion === null) {
    return null;
  }
  return {
    kind: row.kind,
    ciphertext: row.ciphertext,
    iv: row.iv,
    keyVersion: row.keyVersion,
    valueVersion: row.valueVersion,
  };
}

/**
 * The `value_version` of each of `names` that holds a value of `kind` now;
 * a name absent, cleared or of another kind is left out. Selects no value
 * column: it says which value is current, never what it is.
 */
async function readValueVersions(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  names: readonly string[],
  kind: StorefrontSecretKind,
): Promise<Map<string, number>> {
  const unique = [...new Set(names)];
  if (unique.length === 0) return new Map();
  const db = await getDb();
  const rows = await db
    .select({
      name: storefrontSecrets.name,
      valueVersion: storefrontSecrets.valueVersion,
    })
    .from(storefrontSecrets)
    .where(
      and(
        eq(storefrontSecrets.storefrontId, storefrontId),
        eq(storefrontSecrets.environment, environment),
        eq(storefrontSecrets.kind, kind),
        inArray(storefrontSecrets.name, unique),
        isNotNull(storefrontSecrets.ciphertext),
      ),
    );
  return new Map(rows.map((row) => [row.name, row.valueVersion]));
}

/**
 * Sets a value. `expectedValueVersion` null adds (the name must have no
 * value now), a number replaces (the value must still be that version).
 * Guard, row write and audit event are one batch.
 */
async function writeValue(input: {
  storefrontId: string;
  environment: StorefrontSecretEnvironment;
  name: string;
  kind: StorefrontSecretKind;
  sealed: SealedSecret;
  last4: string | null;
  expectedValueVersion: number | null;
  actorId: string;
  now: string;
  maxPerEnvironment: number;
}): Promise<{ valueVersion: number; action: "set" | "replace" }> {
  const db = await getDb();
  const scope = scopeOf(input.storefrontId, input.environment, input.name);
  const current = firstOrNull(
    await db
      .select({
        id: storefrontSecrets.id,
        valueVersion: storefrontSecrets.valueVersion,
        ciphertext: storefrontSecrets.ciphertext,
      })
      .from(storefrontSecrets)
      .where(scope)
      .limit(1),
  );
  const hasValue = current !== null && current.ciphertext !== null;
  const sealedColumns = {
    kind: input.kind,
    // A key Morph uses itself is never the site's to read.
    ...(input.kind === "site" ? {} : { previewReadable: false }),
    ciphertext: input.sealed.ciphertext,
    iv: input.sealed.iv,
    keyVersion: input.sealed.keyVersion,
    last4: input.last4,
    updatedBy: input.actorId,
    updatedAt: input.now,
  };

  if (input.expectedValueVersion !== null) {
    if (!current || !hasValue || current.valueVersion !== input.expectedValueVersion) {
      throw new StorefrontSecretConflictError();
    }
    const valueVersion = input.expectedValueVersion + 1;
    await runGuardedBatch(
      db,
      [
        batchGuard(
          db,
          sql`EXISTS ${db
            .select({ one: sql`1` })
            .from(storefrontSecrets)
            .where(
              and(
                eq(storefrontSecrets.id, current.id),
                eq(storefrontSecrets.valueVersion, input.expectedValueVersion),
                isNotNull(storefrontSecrets.ciphertext),
              ),
            )}`,
        ),
        db
          .update(storefrontSecrets)
          .set({ ...sealedColumns, valueVersion })
          .where(
            and(
              eq(storefrontSecrets.id, current.id),
              eq(storefrontSecrets.valueVersion, input.expectedValueVersion),
            ),
          ),
        auditInsert(db, { ...input, action: "replace", valueVersion }),
      ],
      conflictOnRefusal,
    );
    return { valueVersion, action: "replace" };
  }

  if (hasValue) throw new StorefrontSecretConflictError();
  const withValue = firstOrNull(
    await db
      .select({ total: count() })
      .from(storefrontSecrets)
      .where(
        and(
          eq(storefrontSecrets.storefrontId, input.storefrontId),
          eq(storefrontSecrets.environment, input.environment),
          isNotNull(storefrontSecrets.ciphertext),
        ),
      ),
  );
  if ((withValue?.total ?? 0) >= input.maxPerEnvironment) {
    throw new StorefrontSecretLimitError(input.maxPerEnvironment);
  }
  // The limit again inside the batch, so two adds cannot both pass it.
  // drizzle parenthesises the subquery itself (see `batchGuard`).
  const underLimit = sql`${db
    .select({ total: count() })
    .from(storefrontSecrets)
    .where(
      and(
        eq(storefrontSecrets.storefrontId, input.storefrontId),
        eq(storefrontSecrets.environment, input.environment),
        isNotNull(storefrontSecrets.ciphertext),
      ),
    )} < ${input.maxPerEnvironment}`;

  if (current) {
    // A cleared name: the row stays, so its version keeps counting.
    const valueVersion = current.valueVersion + 1;
    await runGuardedBatch(
      db,
      [
        batchGuard(
          db,
          sql`EXISTS ${db
            .select({ one: sql`1` })
            .from(storefrontSecrets)
            .where(
              and(
                eq(storefrontSecrets.id, current.id),
                eq(storefrontSecrets.valueVersion, current.valueVersion),
                isNull(storefrontSecrets.ciphertext),
              ),
            )} AND ${underLimit}`,
        ),
        db
          .update(storefrontSecrets)
          .set({ ...sealedColumns, valueVersion })
          .where(
            and(
              eq(storefrontSecrets.id, current.id),
              eq(storefrontSecrets.valueVersion, current.valueVersion),
            ),
          ),
        auditInsert(db, { ...input, action: "set", valueVersion }),
      ],
      conflictOnRefusal,
    );
    return { valueVersion, action: "set" };
  }

  const valueVersion = 1;
  await runGuardedBatch(
    db,
    [
      batchGuard(
        db,
        sql`NOT EXISTS ${db
          .select({ one: sql`1` })
          .from(storefrontSecrets)
          .where(scope)} AND ${underLimit}`,
      ),
      db.insert(storefrontSecrets).values({
        id: crypto.randomUUID(),
        storefrontId: input.storefrontId,
        environment: input.environment,
        name: input.name,
        ...sealedColumns,
        valueVersion,
        createdAt: input.now,
      }),
      auditInsert(db, { ...input, action: "set", valueVersion }),
    ],
    conflictOnRefusal,
  );
  return { valueVersion, action: "set" };
}

/** Clears a value (row kept, value columns nulled) at the version the editor read. */
async function clearValue(input: {
  storefrontId: string;
  environment: StorefrontSecretEnvironment;
  name: string;
  expectedValueVersion: number;
  actorId: string;
  now: string;
}): Promise<{ valueVersion: number }> {
  const db = await getDb();
  const scope = scopeOf(input.storefrontId, input.environment, input.name);
  const valueVersion = input.expectedValueVersion + 1;
  const atExpected = and(
    scope,
    eq(storefrontSecrets.valueVersion, input.expectedValueVersion),
    isNotNull(storefrontSecrets.ciphertext),
  );
  await runGuardedBatch(
    db,
    [
      batchGuard(
        db,
        sql`EXISTS ${db
          .select({ one: sql`1` })
          .from(storefrontSecrets)
          .where(atExpected)}`,
      ),
      db
        .update(storefrontSecrets)
        .set({
          ciphertext: null,
          iv: null,
          keyVersion: null,
          last4: null,
          previewReadable: false,
          valueVersion,
          updatedBy: input.actorId,
          updatedAt: input.now,
        })
        .where(atExpected),
      auditInsert(db, { ...input, action: "clear", valueVersion }),
    ],
    conflictOnRefusal,
  );
  return { valueVersion };
}

/**
 * Sets whether previews may hand a `site` value to the site's code. The value
 * and its version stay: a deployed Worker is not out of date because of it.
 */
async function setPreviewReadable(input: {
  storefrontId: string;
  environment: StorefrontSecretEnvironment;
  name: string;
  readable: boolean;
  expectedValueVersion: number;
  actorId: string;
  now: string;
}): Promise<void> {
  const db = await getDb();
  const unchanged = and(
    scopeOf(input.storefrontId, input.environment, input.name),
    eq(storefrontSecrets.kind, "site"),
    eq(storefrontSecrets.valueVersion, input.expectedValueVersion),
    eq(storefrontSecrets.previewReadable, !input.readable),
    isNotNull(storefrontSecrets.ciphertext),
  );
  await runGuardedBatch(
    db,
    [
      batchGuard(
        db,
        sql`EXISTS ${db
          .select({ one: sql`1` })
          .from(storefrontSecrets)
          .where(unchanged)}`,
      ),
      db
        .update(storefrontSecrets)
        .set({
          previewReadable: input.readable,
          updatedBy: input.actorId,
          updatedAt: input.now,
        })
        .where(unchanged),
      auditInsert(db, {
        ...input,
        action: input.readable ? "preview-on" : "preview-off",
        valueVersion: input.expectedValueVersion,
      }),
    ],
    conflictOnRefusal,
  );
}

export const storefrontSecretDal = {
  list,
  readSealed,
  readValueVersions,
  writeValue,
  clearValue,
  setPreviewReadable,
};
