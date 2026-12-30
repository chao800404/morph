/**
 * Answers of an outside service kept for a while in the Worker's own cache,
 * so a page that is opened often does not ask each time. Costs nothing and
 * needs no table; a lost entry is asked for again.
 */

export type AnswerCache = Pick<Cache, "match" | "put">;

export const workerAnswerCache = (): AnswerCache =>
  (caches as unknown as { default: AnswerCache }).default;

/** Names a credential in a cache key without holding it. */
export async function fingerprint(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return [...new Uint8Array(digest).slice(0, 12)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The cache is keyed by URL; this one is never requested. */
export const answerKey = (kind: string, ...parts: string[]): string =>
  `https://kept-answers.morph.internal/${[kind, ...parts].map(encodeURIComponent).join("/")}`;

export async function readKept<T>(
  cache: AnswerCache | null,
  key: string,
): Promise<T | null> {
  try {
    const response = await cache?.match(key);
    return response ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function keep(
  cache: AnswerCache | null,
  key: string,
  answer: unknown,
  seconds: number,
): Promise<void> {
  try {
    await cache?.put(
      key,
      new Response(JSON.stringify(answer), {
        headers: {
          "content-type": "application/json",
          "cache-control": `max-age=${seconds}`,
        },
      }),
    );
  } catch {
    // Asked for again next time.
  }
}
