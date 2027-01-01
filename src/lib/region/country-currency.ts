import countryToCurrency from "country-to-currency";
import { findCurrency } from "@/lib/currency/catalog";

/** A country's own currency, or null when Morph has none for it. */
export function countryCurrency(iso2: string): string | null {
  const code = Object.entries(countryToCurrency).find(
    ([country]) => country === iso2.toUpperCase(),
  )?.[1];
  return code && findCurrency(code) ? code.toLowerCase() : null;
}

/**
 * The countries by the currency they pay in: their own, where Morph has it,
 * or else the store's for all of them.
 */
export function countriesByCurrency(
  countryCodes: Iterable<string>,
  storeCurrency: string,
  ownCurrencies: boolean,
): Map<string, string[]> {
  const byCurrency = new Map<string, string[]>();
  for (const country of new Set(countryCodes)) {
    const code = (ownCurrencies && countryCurrency(country)) || storeCurrency;
    byCurrency.set(code, [...(byCurrency.get(code) ?? []), country]);
  }
  return byCurrency;
}
