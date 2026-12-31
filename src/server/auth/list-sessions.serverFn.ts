import { sessionDal } from "@/lib/user/dal/session.dal";
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "../middleware/auth.middleware";

/**
 * The signed-in user's own active sessions.
 *
 * Read through the DAL, not `auth.api.listSessions`: Better Auth refuses that
 * one with "Session is not fresh" once the caller signed in more than a day
 * ago, while a Morph session lasts seven. The one-day rule stays on for the
 * Better Auth endpoints that carry it.
 */
export const listSessions = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { session, user } = context.session;
    return {
      sessions: await sessionDal.listActiveByUserId(user.id),
      currentSessionId: session.id,
    };
  });
