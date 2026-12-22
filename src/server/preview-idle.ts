export const DEFAULT_PREVIEW_SLEEP_AFTER_MS = 10 * 60_000;

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parses `@cloudflare/containers` `sleepAfter` values into milliseconds.
 * Numeric values are seconds (matching `parseTimeExpression`); invalid or
 * non-positive values fall back to `fallbackMs`.
 */
export function parseSleepAfterMs(
  value: string | number | undefined,
  fallbackMs = DEFAULT_PREVIEW_SLEEP_AFTER_MS,
): number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value * 1000 : fallbackMs;
  }
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!match) return fallbackMs;
  const amount = Number.parseFloat(match[1]!);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackMs;
  return amount * UNIT_MS[match[2]!.toLowerCase()]!;
}
