// The data alone: the package's code also asks VAT services over the network.
import rates from "sales-tax/res/sales_tax_rates.json";

type Entry = {
  type: string;
  rate: number;
  states?: object;
  /** What applied until each date; one may lie ahead of a known change. */
  before?: Record<string, { type: string; rate: number }>;
};

export type SuggestedTaxRate = {
  /** A percentage, or null when there is no one rate for the country. */
  rate: number | null;
  name: string;
  /** Its states or provinces have rates of their own. */
  byState: boolean;
};

/**
 * A country's standard rate, to start from. It is open data that may be late or
 * wrong, so a person confirms it, and nothing saved ever follows it.
 */
export function suggestedTaxRate(
  iso2: string,
  now = Date.now(),
): SuggestedTaxRate {
  const entry = Object.entries(rates as Record<string, Entry>).find(
    ([country]) => country === iso2.toUpperCase(),
  )?.[1];
  if (!entry) return { rate: null, name: "Tax", byState: false };
  const ahead = Object.keys(entry.before ?? {})
    .filter((until) => Date.parse(until) > now)
    .sort()[0];
  const { rate, type } = (ahead && entry.before?.[ahead]) || entry;
  return {
    rate: type === "none" ? null : Math.round(rate * 1e6) / 1e4,
    name: type === "none" ? "Tax" : type.toUpperCase(),
    byState: Object.keys(entry.states ?? {}).length > 0,
  };
}

/** Where a shelf price leaves the tax out; elsewhere it is in the price. */
export const pricesUsuallyIncludeTax = (iso2: string) =>
  !["us", "ca"].includes(iso2.toLowerCase());
