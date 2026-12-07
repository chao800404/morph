/** Sums D1 `meta.duration` (ms) across the statements returned by `env.DATABASE.batch()`. */
export function sumD1BatchSqlDurationMs(results: readonly unknown[]): number {
  let total = 0;
  for (const entry of results) {
    const duration = Number(
      (entry as { meta?: { duration?: unknown } } | null | undefined)?.meta
        ?.duration ?? 0,
    );
    if (Number.isFinite(duration) && duration > 0) total += duration;
  }
  return Math.round(total * 100) / 100;
}
