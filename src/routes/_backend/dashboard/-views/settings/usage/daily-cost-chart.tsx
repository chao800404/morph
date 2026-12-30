import type { UsageDay } from "@/lib/cloudflare-usage/cloudflare-usage";
import { DailyBars } from "@/routes/_backend/dashboard/-components/daily-bars";
import { formatCost, formatDay } from "./usage-format";

/** Products named in a day's tooltip; the rest are added up. */
const NAMED_CHARGES = 5;

/** One bar a day, all products together; the table has them apart. */
export function DailyCostChart({
  days,
  currency,
}: {
  days: readonly UsageDay[];
  currency: string;
}) {
  return (
    <DailyBars
      label="Cost per day"
      days={days}
      valueOf={(day) => day.cost}
      format={(cost) => formatCost(cost, currency)}
      formatDate={formatDay}
      emptyMessage="No usage charges in this period."
      details={(day) => {
        const rest = day.charges.slice(NAMED_CHARGES);
        return (
          <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-4 tabular-nums">
            {day.charges.slice(0, NAMED_CHARGES).map((charge) => (
              <div key={charge.name} className="contents">
                <dt>{charge.name}</dt>
                <dd className="text-right">
                  {formatCost(charge.cost, currency)}
                </dd>
              </div>
            ))}
            {rest.length > 0 ? (
              <div className="contents">
                <dt>{rest.length} more</dt>
                <dd className="text-right">
                  {formatCost(
                    rest.reduce((sum, charge) => sum + charge.cost, 0),
                    currency,
                  )}
                </dd>
              </div>
            ) : null}
            <div className="contents font-medium">
              <dt>Total</dt>
              <dd className="text-right">{formatCost(day.cost, currency)}</dd>
            </div>
          </dl>
        );
      }}
    />
  );
}
