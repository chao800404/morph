import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { ReactNode } from "react";

/** One bar a day in a single colour, with the day's figure on hover or focus. */
export function DailyBars<T extends { date: string }>({
  label,
  days,
  valueOf,
  format,
  formatDate,
  emptyMessage,
  details,
}: {
  label: string;
  days: readonly T[];
  valueOf: (day: T) => number;
  format: (value: number) => string;
  formatDate: (date: string) => string;
  emptyMessage: string;
  /** What the tooltip says under the day. */
  details: (day: T) => ReactNode;
}) {
  const highest = Math.max(0, ...days.map(valueOf));
  if (highest === 0) {
    return (
      <p className="text-muted-foreground py-10 text-center text-sm">
        {emptyMessage}
      </p>
    );
  }
  return (
    <figure aria-label={label} className="space-y-2">
      <div className="text-muted-foreground text-xs tabular-nums">
        Highest day {format(highest)}
      </div>
      <div className="flex h-40 items-stretch gap-0.5 border-t border-b">
        {days.map((day) => (
          <Tooltip key={day.date}>
            <TooltipTrigger asChild>
              <div
                role="img"
                tabIndex={0}
                aria-label={`${formatDate(day.date)}: ${format(valueOf(day))}`}
                className="group focus-visible:ring-ring flex min-w-0 flex-1 items-end justify-center rounded-sm outline-none focus-visible:ring-2"
              >
                <div
                  className="w-full max-w-6 rounded-t bg-blue-600 group-hover:bg-blue-700 dark:bg-blue-500 dark:group-hover:bg-blue-400"
                  style={{
                    height: `${(Math.max(0, valueOf(day)) / highest) * 100}%`,
                  }}
                />
              </div>
            </TooltipTrigger>
            <TooltipContent>
              <div className="font-medium">{formatDate(day.date)}</div>
              {details(day)}
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
      <div className="text-muted-foreground flex justify-between text-xs">
        <span>{formatDate(days[0]!.date)}</span>
        {days.length > 1 ? (
          <span>{formatDate(days[days.length - 1]!.date)}</span>
        ) : null}
      </div>
    </figure>
  );
}
