import { z } from "zod";

/**
 * What a Cloudflare account used and was charged for, from Cloudflare's
 * Billable Usage API: the figures its own billing page shows. Plan fees with
 * a fixed price are not in it. Client-safe.
 */

/** The name the account's billing token is kept under in Settings > Saved secrets. */
export const CLOUDFLARE_BILLING_TOKEN_NAME = "CLOUDFLARE_BILLING_API_TOKEN";

export const USAGE_PERIODS = ["current", "previous"] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];

export const cloudflareUsageInputSchema = z.object({
  period: z.enum(USAGE_PERIODS).default("current"),
  /** Asks Cloudflare again instead of answering from the kept result. */
  refresh: z.boolean().default(false),
});

/** The columns read here; one row is one product on one day. */
export const usageRowSchema = z.object({
  ServiceName: z.string(),
  ServiceFamilyName: z.string().nullish(),
  ChargePeriodStart: z.string(),
  BillingPeriodStart: z.string(),
  BillingCurrency: z.string(),
  ConsumedQuantity: z.number(),
  ConsumedUnit: z.string().nullish(),
  PricingUnit: z.string().nullish(),
  ContractedCost: z.number(),
});
export type UsageRow = z.infer<typeof usageRowSchema>;

export type UsageProduct = {
  name: string;
  family: string | null;
  quantity: number;
  unit: string;
  cost: number;
};

export type UsageDay = {
  /** `YYYY-MM-DD`, UTC. */
  date: string;
  cost: number;
  /** The products charged for that day, dearest first. */
  charges: { name: string; cost: number }[];
};

export type UsageSummary = {
  currency: string;
  /** Null when Cloudflare has nothing for the period. */
  periodStart: string | null;
  cost: number;
  /** Every day from the period's start to the last one reported. */
  days: UsageDay[];
  /** Dearest first. */
  products: UsageProduct[];
};

export type CloudflareUsage = UsageSummary & {
  period: UsagePeriod;
  /** When Cloudflare was asked. */
  fetchedAt: string;
};

const DAY_MS = 86_400_000;
const dateOf = (time: string) => new Date(time).toISOString().slice(0, 10);

export function summarizeUsage(rows: readonly UsageRow[]): UsageSummary {
  const products = new Map<string, UsageProduct>();
  const charges = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const unit = row.ConsumedUnit || row.PricingUnit || "Count";
    const key = JSON.stringify([row.ServiceName, unit]);
    const product = products.get(key) ?? {
      name: row.ServiceName,
      family: row.ServiceFamilyName || null,
      quantity: 0,
      unit,
      cost: 0,
    };
    product.quantity += row.ConsumedQuantity;
    product.cost += row.ContractedCost;
    products.set(key, product);

    const date = dateOf(row.ChargePeriodStart);
    const day = charges.get(date) ?? new Map<string, number>();
    day.set(
      row.ServiceName,
      (day.get(row.ServiceName) ?? 0) + row.ContractedCost,
    );
    charges.set(date, day);
  }

  const reported = [...charges.keys()].sort();
  const periodStart = rows.map((row) => dateOf(row.BillingPeriodStart)).sort()[0];
  const days: UsageDay[] = [];
  if (reported.length > 0) {
    const first = [periodStart!, reported[0]!].sort()[0]!;
    const last = Date.parse(reported[reported.length - 1]!);
    for (let time = Date.parse(first); time <= last; time += DAY_MS) {
      const date = new Date(time).toISOString().slice(0, 10);
      const charged = [...(charges.get(date) ?? [])]
        .map(([name, cost]) => ({ name, cost }))
        .filter((charge) => charge.cost !== 0)
        .sort((a, b) => b.cost - a.cost);
      days.push({
        date,
        cost: charged.reduce((sum, charge) => sum + charge.cost, 0),
        charges: charged,
      });
    }
  }
  return {
    currency: rows[0]?.BillingCurrency ?? "USD",
    periodStart: periodStart ?? null,
    cost: rows.reduce((sum, row) => sum + row.ContractedCost, 0),
    days,
    products: [...products.values()].sort(
      (a, b) => b.cost - a.cost || a.name.localeCompare(b.name),
    ),
  };
}

/**
 * The billing period before the one `now` is in, as `from` inclusive and `to`
 * exclusive dates. A cycle that starts on the 29th to 31st starts on the last
 * day of a shorter month.
 */
export function previousBillingPeriod(
  anchor: string,
  now: Date,
): { from: string; to: string } {
  const anchorDay = new Date(anchor).getUTCDate();
  const startIn = (year: number, month: number) => {
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(anchorDay, days)));
  };
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const started = startIn(year, month).getTime() <= now.getTime() ? 0 : 1;
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return {
    from: iso(startIn(year, month - started - 1)),
    to: iso(startIn(year, month - started)),
  };
}
