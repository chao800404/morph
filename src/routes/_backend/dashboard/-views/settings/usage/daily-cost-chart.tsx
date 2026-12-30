import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { UsageDay } from "@/lib/cloudflare-usage/cloudflare-usage";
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
  const highest = Math.max(0, ...days.map((day) => day.cost));
  if (highest === 0) {
    return (
      <p className="text-muted-foreground py-10 text-center text-sm">
        No usage charges in this period.
      </p>
    );
  }
  return (
    <figure aria-label="Cost per day" className="space-y-2">
      <div className="text-muted-foreground text-xs tabular-nums">
        Highest day {formatCost(highest, currency)}
      </div>
      <div className="flex h-40 items-stretch gap-0.5 border-t border-b">
        {days.map((day) => {
          const rest = day.charges.slice(NAMED_CHARGES);
          return (
            <Tooltip key={day.date}>
              <TooltipTrigger asChild>
                <div
                  role="img"
                  tabIndex={0}
                  aria-label={`${formatDay(day.date)}: ${formatCost(day.cost, currency)}`}
                  className="group focus-visible:ring-ring flex min-w-0 flex-1 items-end justify-center rounded-sm outline-none focus-visible:ring-2"
                >
                  <div
                    className="w-full max-w-6 rounded-t bg-blue-600 group-hover:bg-blue-700 dark:bg-blue-500 dark:group-hover:bg-blue-400"
                    style={{
                      height: `${(Math.max(0, day.cost) / highest) * 100}%`,
                    }}
                  />
                </div>
              </TooltipTrigger>
              <TooltipContent>
                <div className="font-medium">{formatDay(day.date)}</div>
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
                    <dd className="text-right">
                      {formatCost(day.cost, currency)}
                    </dd>
                  </div>
                </dl>
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <div className="text-muted-foreground flex justify-between text-xs">
        <span>{formatDay(days[0]!.date)}</span>
        {days.length > 1 ? (
          <span>{formatDay(days[days.length - 1]!.date)}</span>
        ) : null}
      </div>
    </figure>
  );
}
