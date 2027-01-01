import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { fieldControlVariants } from "@/components/ui/field-control";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { findCountry } from "@/lib/region/countries";
import {
  pricesUsuallyIncludeTax,
  suggestedTaxRate,
} from "@/lib/tax/suggested-tax-rate";
import { cn } from "@/lib/utils";

/** What was typed, by country; one that is not in it collects no tax. */
export type TaxDraft = Record<
  string,
  { rate: string; includedInPrice: boolean }
>;

/** Null for anything that is not a percentage. */
export function taxRateOf(typed: string): number | null {
  const rate = typed.trim() === "" ? Number.NaN : Number(typed);
  return rate >= 0 && rate <= 100 ? rate : null;
}

/** What the answers do to a price, for a rate that is one. */
function priceExample({ rate: typed, includedInPrice }: TaxDraft[string]) {
  const rate = taxRateOf(typed);
  if (rate === null) return null;
  return includedInPrice
    ? "A price of 100 stays 100, tax included."
    : `A price of 100 becomes ${Number((100 + rate).toFixed(3))} at checkout.`;
}

/** Whether to collect tax in each country, starting from its standard rate. */
export function SetupTaxes({
  countryCodes,
  taxes,
  onTaxes,
  showIssues,
}: {
  countryCodes: string[];
  taxes: TaxDraft;
  onTaxes: (taxes: TaxDraft) => void;
  showIssues: boolean;
}) {
  return (
    <section aria-label="Taxes" className="space-y-3">
      <div>
        <p className="text-sm font-medium">
          Taxes{" "}
          <span className="font-normal text-muted-foreground">(Optional)</span>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Turn on the countries where you are registered to collect tax. The
          rates are suggestions: check them. You can change this later in
          Settings.
        </p>
      </div>
      <ul
        className={cn(
          fieldControlVariants({ variant: "card" }),
          "divide-y divide-border/60",
        )}
      >
        {countryCodes.map((code) => {
          const name = findCountry(code)?.name ?? code.toUpperCase();
          const suggested = suggestedTaxRate(code);
          const typed = taxes[code];
          const example = typed === undefined ? null : priceExample(typed);
          const invalid =
            showIssues && typed !== undefined && taxRateOf(typed.rate) === null;
          return (
            <li key={code} className="px-4 py-2.5">
              <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2">
                <Switch
                  aria-label={`Collect tax in ${name}`}
                  checked={typed !== undefined}
                  onCheckedChange={(on) => {
                    const { [code]: _, ...rest } = taxes;
                    onTaxes(
                      on
                        ? {
                            ...rest,
                            [code]: {
                              rate: String(suggested.rate ?? ""),
                              includedInPrice: pricesUsuallyIncludeTax(code),
                            },
                          }
                        : rest,
                    );
                  }}
                />
                <span className="min-w-0 flex-1 text-sm">
                  {name}
                  {suggested.byState || example ? (
                    <span className="block text-xs text-muted-foreground">
                      {suggested.byState
                        ? "States and provinces have their own rates: add them in Settings > Tax Regions. "
                        : null}
                      {example}
                    </span>
                  ) : null}
                </span>
                {typed === undefined ? null : (
                  <>
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox
                        aria-label={`Tax included in prices in ${name}`}
                        checked={typed.includedInPrice}
                        onCheckedChange={(on) =>
                          onTaxes({
                            ...taxes,
                            [code]: { ...typed, includedInPrice: on === true },
                          })
                        }
                      />
                      Included in price
                    </label>
                    <InputGroup className="w-28">
                      <InputGroupInput
                        inputMode="decimal"
                        aria-label={`Tax rate in ${name}`}
                        aria-invalid={invalid || undefined}
                        value={typed.rate}
                        onChange={(event) =>
                          onTaxes({
                            ...taxes,
                            [code]: { ...typed, rate: event.target.value },
                          })
                        }
                      />
                      <InputGroupAddon align="inline-end">%</InputGroupAddon>
                    </InputGroup>
                  </>
                )}
              </div>
              {invalid ? (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  Enter a rate from 0 to 100
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
