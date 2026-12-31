import { getDb } from "@/db";
import { sessions } from "@/db/auth.schema";
import { and, desc, eq, gt } from "drizzle-orm";

export interface RevocableSessionDTO {
  userId: string;
  token: string;
}

/** What the profile page shows of a session. Never carries its token. */
export interface ActiveSessionDTO {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  city: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const sessionDal = {
  async listActiveByUserId(userId: string): Promise<ActiveSessionDTO[]> {
    const db = await getDb();
    return db
      .select({
        id: sessions.id,
        ipAddress: sessions.ipAddress,
        userAgent: sessions.userAgent,
        city: sessions.city,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
      })
      .from(sessions)
      .where(
        and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())),
      )
      .orderBy(desc(sessions.updatedAt));
  },

  async findRevocableById(id: string): Promise<RevocableSessionDTO | null> {
    const db = await getDb();
    const row = await db
      .select({ userId: sessions.userId, token: sessions.token })
      .from(sessions)
      .where(eq(sessions.id, id))
      .get();

    return row ?? null;
  },
};
