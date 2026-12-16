import type { BatchItem } from "drizzle-orm/batch";

import type { getDb } from "@/db";

type Db = Awaited<ReturnType<typeof getDb>>;

/**
 * Why a guarded draft batch was refused, read from the failure D1 raised.
 *
 * A draft write is one batch: its guards (`batchGuard`), a new revision and
 * the pointer move. Two things in it mean "someone else got there first":
 *
 * - a guard that did not hold. It evaluates `json('')`, which D1 reports as
 *   "malformed JSON";
 * - a unique index two writers meet, such as (owner, version) when both
 *   allocated the same next version.
 *
 * `guard` is the first; otherwise the first of `uniqueConstraints` the
 * failure names (written as SQLite reports it, `table.col, table.col`); null
 * for any other failure, which stays the failure it is.
 */
export function guardedBatchRefusal(
  error: unknown,
  uniqueConstraints: readonly string[],
): "guard" | string | null {
  const messages: string[] = [];
  for (
    let current: unknown = error, depth = 0;
    current instanceof Error && depth < 4;
    current = (current as { cause?: unknown }).cause, depth += 1
  ) {
    messages.push(current.message);
  }
  if (messages.some((message) => message.includes("malformed JSON"))) {
    return "guard";
  }
  return (
    uniqueConstraints.find((constraint) =>
      messages.some((message) =>
        message.includes(`UNIQUE constraint failed: ${constraint}`),
      ),
    ) ?? null
  );
}

/**
 * Runs a guarded draft batch. A refusal (`guardedBatchRefusal`) is rethrown
 * as what `onRefusal` makes of it; anything else is rethrown untouched. A
 * batch is one transaction, so a refused one wrote nothing.
 */
export async function runGuardedBatch(
  db: Db,
  statements: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
  options: {
    uniqueConstraints: readonly string[];
    onRefusal: (refusal: "guard" | string) => Error | Promise<Error>;
  },
): Promise<void> {
  try {
    await db.batch(statements);
  } catch (error) {
    const refusal = guardedBatchRefusal(error, options.uniqueConstraints);
    if (refusal === null) throw error;
    throw await options.onRefusal(refusal);
  }
}
