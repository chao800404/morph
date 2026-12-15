import { env } from "cloudflare:workers";
import { and, eq, gt, lte, asc, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { storefrontAssetUploads as uploads } from "@/db/asset.schema";

export type StaffAsset = typeof uploads.$inferSelect;
type Owner = { storefrontId: string; subject: string };
type Upload = Pick<StaffAsset, "uploadId" | "bytes" | "mime" | "digest">;
export const retentionMs = 30 * 86400000;
const leaseMs = 5 * 60000;
const ownerFilter = (owner: Owner) =>
  and(
    eq(uploads.storefrontId, owner.storefrontId),
    eq(uploads.ownerId, owner.subject),
  );
export const staffStorageDal = {
  // The upload rows are the ledger. A single statement serialized at D1's
  // writer both observes capacity and reserves it. No counter can drift.
  async reserve(owner: Owner, file: Upload, now: number) {
    const generation = crypto.randomUUID();
    const created = await env.DATABASE.prepare(
      `
 INSERT INTO storefront_asset_uploads(id,storefront_id,owner_id,upload_id,generation,bytes,digest,mime,state,deadline)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,'reserved',?9
 WHERE ?6<=COALESCE((SELECT file_limit FROM storefront_storage_limits WHERE storefront_id=?2),50000000)
 AND ?6 + COALESCE((SELECT SUM(bytes) FROM storefront_asset_uploads
 WHERE storefront_id=?2 AND state NOT IN ('released','purged')),0)
 <= COALESCE((SELECT capacity FROM storefront_storage_limits WHERE storefront_id=?2),5000000000)
 ON CONFLICT(storefront_id,owner_id,upload_id) DO UPDATE SET
 generation=excluded.generation,state='reserved',deadline=excluded.deadline,failures=0,lease=NULL
 WHERE state='released' AND bytes=excluded.bytes AND digest=excluded.digest AND mime=excluded.mime
 RETURNING id
 `,
    )
      .bind(
        crypto.randomUUID(),
        owner.storefrontId,
        owner.subject,
        file.uploadId,
        generation,
        file.bytes,
        file.digest,
        file.mime,
        now + 15 * 60000,
      )
      .first<{ id: string }>();
    if (created)
      return { kind: "reserved" as const, id: created.id, generation };
    const db = await getDb();
    const [prior] = await db
      .select()
      .from(uploads)
      .where(and(ownerFilter(owner), eq(uploads.uploadId, file.uploadId)))
      .limit(1);
    if (
      prior &&
      (prior.bytes !== file.bytes ||
        prior.digest !== file.digest ||
        prior.mime !== file.mime)
    )
      return { kind: "conflict" as const };
    if (prior?.state === "ready")
      return { kind: "replay" as const, row: prior };
    return {
      kind:
        !prior || prior.state === "released"
          ? ("quota" as const)
          : ("conflict" as const),
    };
  },
  async commit(id: string, generation: string, now: number) {
    const db = await getDb();
    const [row] = await db
      .update(uploads)
      .set({ state: "ready", deadline: null })
      .where(
        and(
          eq(uploads.id, id),
          eq(uploads.generation, generation),
          eq(uploads.state, "reserved"),
          gt(uploads.deadline, now),
        ),
      )
      .returning();
    return row;
  },
  async get(owner: Owner, id: string) {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(uploads)
      .where(
        and(ownerFilter(owner), eq(uploads.id, id), eq(uploads.state, "ready")),
      )
      .limit(1);
    return row;
  },
  async signedCandidate(site: string, id: string) {
    const db = await getDb();
    const [row] = await db
      .select()
      .from(uploads)
      .where(
        and(
          eq(uploads.id, id),
          eq(uploads.storefrontId, site),
          eq(uploads.state, "ready"),
        ),
      )
      .limit(1);
    return row;
  },
  async list(owner: Owner, after: string, deleted: boolean) {
    const db = await getDb();
    return db
      .select()
      .from(uploads)
      .where(
        and(
          ownerFilter(owner),
          eq(uploads.state, deleted ? "deleted" : "ready"),
          gt(uploads.id, after),
        ),
      )
      .orderBy(asc(uploads.id))
      .limit(51);
  },
  async change(
    owner: Owner,
    id: string,
    restore: boolean,
    now: number,
    version: number,
  ) {
    const db = await getDb();
    const [row] = await db
      .update(uploads)
      .set({
        state: restore ? "ready" : "deleted",
        deadline: restore ? null : now + retentionMs,
        version: sql`${uploads.version}+1`,
      })
      .where(
        and(
          ownerFilter(owner),
          eq(uploads.id, id),
          eq(uploads.state, restore ? "deleted" : "ready"),
          restore ? gt(uploads.deadline, now) : undefined,
          eq(uploads.version, version),
        ),
      )
      .returning({ id: uploads.id });
    return !!row;
  },
  async due(now: number) {
    const db = await getDb();
    return db
      .select({ generation: uploads.generation })
      .from(uploads)
      .where(lte(uploads.deadline, now))
      .orderBy(asc(uploads.deadline))
      .limit(64);
  },
  async claim(generation: string, now: number, abort = false) {
    const db = await getDb();
    const lease = crypto.randomUUID();
    const [row] = await db
      .update(uploads)
      .set({
        state: sql`case when ${uploads.state} in ('deleted','purging') then 'purging' else 'cleaning' end`,
        deadline: now + leaseMs,
        lease,
      })
      .where(
        and(
          eq(uploads.generation, generation),
          abort ? eq(uploads.state, "reserved") : lte(uploads.deadline, now),
        ),
      )
      .returning();
    return row;
  },
  async settle(row: StaffAsset, success: boolean) {
    const db = await getDb();
    if (!row.lease) throw Error("No cleanup lease");
    const next =
      row.state === "purging" ? ("purged" as const) : ("released" as const);
    await db
      .update(uploads)
      .set(
        success
          ? { state: next, lease: null, deadline: null }
          : { failures: sql`${uploads.failures}+1` },
      )
      .where(
        and(
          eq(uploads.generation, row.generation),
          eq(uploads.lease, row.lease),
          eq(uploads.state, row.state),
        ),
      );
  },
};
