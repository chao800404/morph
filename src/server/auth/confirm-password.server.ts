import { env } from "cloudflare:workers";
import { isAPIError } from "better-auth/api";
import type { AuthWithAdmin } from "./helpers";

const WINDOW_MS = 15 * 60_000;
const MAX_TRIES = 5;

export type PasswordCheck = "confirmed" | "wrong" | "locked";

/**
 * Asks a signed-in member of staff for their own password again, before
 * something that is hard to undo. The password is only compared, and never
 * stored or logged.
 *
 * A try is counted before it is checked, so tries sent at once are counted
 * too. The fifth wrong one within a quarter of an hour is the last.
 */
export async function confirmPassword(input: {
  auth: AuthWithAdmin;
  headers: Headers;
  userId: string;
  password: string;
}): Promise<PasswordCheck> {
  const key = `confirm-password:${input.userId}`;
  const now = Date.now();
  const tries = await env.DATABASE.prepare(
    `INSERT INTO rate_limits (id, key, count, last_request) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN last_request <= ?4 THEN 1 ELSE count + 1 END,
       last_request = CASE WHEN last_request <= ?4 THEN ?3 ELSE last_request END
     RETURNING count`,
  )
    .bind(crypto.randomUUID(), key, now, now - WINDOW_MS)
    .first<{ count: number }>();
  if (!tries || tries.count > MAX_TRIES) return "locked";
  try {
    await input.auth.api.verifyPassword({
      body: { password: input.password },
      headers: input.headers,
    });
  } catch (error) {
    if (isAPIError(error) && error.body?.code === "INVALID_PASSWORD") {
      return "wrong";
    }
    throw error;
  }
  await env.DATABASE.prepare("DELETE FROM rate_limits WHERE key = ?1")
    .bind(key)
    .run();
  return "confirmed";
}
