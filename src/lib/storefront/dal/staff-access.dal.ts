import { and, eq, gt, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions, users } from "@/db/auth.schema";
import {
  staffExchanges as codes,
  staffGrants as grants,
  storefrontDomains as domains,
  storefronts,
} from "@/db/storefront.schema";

type Binding = { sessionId: string; userId: string; hostname: string };

const activeDomain = and(
  eq(domains.status, "active"),
  isNull(domains.deletedAt),
  eq(storefronts.status, "published"),
  isNull(storefronts.deletedAt),
);
const sessionUser = eq(users.id, sessions.userId);
const authority = {
  role: users.role,
  banned: users.banned,
  name: users.name,
  sessionExpiry: sessions.expiresAt,
  domainId: domains.id,
  storefrontId: domains.storefrontId,
};

export const staffAccessDal = {
  async authority(binding: Binding, now: number) {
    const db = await getDb();
    const [row] = await db
      .select(authority)
      .from(sessions)
      .innerJoin(users, sessionUser)
      .innerJoin(domains, eq(domains.hostname, binding.hostname))
      .innerJoin(storefronts, eq(storefronts.id, domains.storefrontId))
      .where(
        and(
          activeDomain,
          eq(sessions.id, binding.sessionId),
          eq(users.id, binding.userId),
          gt(sessions.expiresAt, new Date(now)),
        ),
      )
      .limit(1);
    return row;
  },
  async issue(exchange: typeof codes.$inferInsert) {
    const db = await getDb();
    const [row] = await db
      .insert(codes)
      .values(exchange)
      .onConflictDoNothing()
      .returning({ flow: codes.flow });
    return !!row;
  },
  async consume(hash: string, now: number) {
    // The first presentation consumes the code, even on the wrong host
    // or with a bad binder. Preview exchanges intentionally bind before use.
    const db = await getDb();
    const [row] = await db
      .update(codes)
      .set({ consumedAt: now })
      .where(
        and(
          eq(codes.codeHash, hash),
          isNull(codes.consumedAt),
          isNull(codes.revokedAt),
          gt(codes.expiresAt, now),
        ),
      )
      .returning();
    return row;
  },
  async issueGrant(grant: typeof grants.$inferInsert) {
    const db = await getDb();
    const [row] = await db
      .insert(grants)
      .values(grant)
      .onConflictDoNothing()
      .returning({ id: grants.id });
    return !!row;
  },
  async verify(hash: string, site: string, host: string, now: number) {
    const db = await getDb();
    const [row] = await db
      .select({
        ...authority,
        subject: users.id,
        credentialId: grants.id,
        expiresAt: grants.expiresAt,
      })
      .from(grants)
      .innerJoin(codes, eq(grants.flow, codes.flow))
      .innerJoin(
        sessions,
        and(
          eq(sessions.id, codes.sessionId),
          eq(sessions.id, grants.sessionId),
        ),
      )
      .innerJoin(users, and(sessionUser, eq(users.id, codes.userId)))
      .innerJoin(
        domains,
        and(
          eq(domains.id, codes.domainId),
          eq(domains.hostname, codes.hostname),
          eq(domains.storefrontId, codes.storefrontId),
        ),
      )
      .innerJoin(storefronts, eq(storefronts.id, domains.storefrontId))
      .where(
        and(
          eq(grants.tokenHash, hash),
          eq(codes.storefrontId, site),
          eq(codes.hostname, host),
          activeDomain,
          isNull(grants.revokedAt),
          isNull(codes.revokedAt),
          gt(grants.expiresAt, now),
          gt(sessions.expiresAt, new Date(now)),
        ),
      )
      .limit(1);
    return row;
  },
  async signOut(id: string) {
    const db = await getDb();
    await db
      .update(grants)
      .set({ revokedAt: Date.now() })
      .where(and(eq(grants.id, id), isNull(grants.revokedAt)));
  },
  async revoke(by: { sessionId: string } | { userId: string }) {
    const db = await getDb();
    // Both unused codes and existing grants are gated by this row.
    await db
      .update(codes)
      .set({ revokedAt: Date.now() })
      .where(
        and(
          isNull(codes.revokedAt),
          "userId" in by
            ? eq(codes.userId, by.userId)
            : eq(codes.sessionId, by.sessionId),
        ),
      );
  },
};
