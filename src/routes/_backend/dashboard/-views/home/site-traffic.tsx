import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  INSIGHT_DAYS,
  type GoogleInsights,
} from "@/lib/google-insights/google-insights";
import { DailyBars } from "@/routes/_backend/dashboard/-components/daily-bars";
import { googleInsightsQueries } from "@queries/google-insights.queries";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

const count = (value: number) => value.toLocaleString("en-US");
const day = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

function changeFrom(before: number, now: number): string | null {
  if (before === 0) return null;
  const percent = Math.round(((now - before) / before) * 100);
  return `${percent > 0 ? "+" : ""}${percent}% vs previous ${INSIGHT_DAYS} days`;
}

/**
 * Visitors and Google searches on the dashboard's first page. It waits for
 * nothing and holds nothing up: until a Google key is saved, or if the figures
 * cannot be read, there is no card. Settings > Google says why.
 */
export function SiteTraffic() {
  const { data } = useQuery(googleInsightsQueries.current());
  const insights = data?.success ? data.data.insights : null;
  if (
    !insights ||
    (insights.analytics.state === "problem" &&
      insights.search.state === "problem")
  ) {
    return null;
  }
  return <SiteTrafficCard insights={insights} />;
}

export function SiteTrafficCard({ insights }: { insights: GoogleInsights }) {
  const { analytics, search } = insights;
  return (
    <Card role="region" aria-label="Site traffic" className="w-full">
      <CardHeader>
        <CardTitle>Site traffic</CardTitle>
        <CardDescription className="col-span-2">
          Last {INSIGHT_DAYS} days, from Google.{" "}
          <Link
            to="/dashboard/settings/$slug"
            params={{ slug: "google" }}
            className="underline underline-offset-4"
          >
            Google settings
          </Link>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-6">
        {analytics.state === "ready" ? (
          <>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Figure
                label="Visitors"
                value={count(analytics.visitors)}
                note={changeFrom(
                  analytics.previousVisitors,
                  analytics.visitors,
                )}
              />
              <Figure label="Page views" value={count(analytics.views)} />
              <Figure
                label="Active now"
                value={count(analytics.activeNow)}
                note="Last 30 minutes"
              />
            </dl>
            <DailyBars
              label="Visitors per day"
              days={analytics.days}
              valueOf={(entry) => entry.visitors}
              format={count}
              formatDate={day}
              emptyMessage="No visitors in this period."
              details={(entry) => (
                <div className="tabular-nums">
                  {count(entry.visitors)}{" "}
                  {entry.visitors === 1 ? "visitor" : "visitors"}
                </div>
              )}
            />
          </>
        ) : (
          <Problem name="Google Analytics" message={analytics.message} />
        )}
        {search.state === "ready" ? (
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Figure label="Search clicks" value={count(search.clicks)} />
            <Figure
              label="Search impressions"
              value={count(search.impressions)}
            />
          </dl>
        ) : (
          <Problem name="Search Console" message={search.message} />
        )}
        <div className="grid gap-6 sm:grid-cols-2">
          {analytics.state === "ready" ? (
            <Ranking
              title="Top pages"
              unit="Views"
              rows={analytics.pages.map((page) => ({
                name: page.path,
                value: page.views,
              }))}
            />
          ) : null}
          {search.state === "ready" ? (
            <Ranking
              title="Top searches"
              unit="Clicks"
              rows={search.queries.map((entry) => ({
                name: entry.query,
                value: entry.clicks,
              }))}
            />
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function Figure({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string | null;
}) {
  return (
    <div>
      <dt className="text-muted-foreground text-sm">{label}</dt>
      <dd>
        <div className="text-2xl font-semibold">{value}</div>
        {note ? (
          <div className="text-muted-foreground text-xs">{note}</div>
        ) : null}
      </dd>
    </div>
  );
}

const Problem = ({ name, message }: { name: string; message: string }) => (
  <p className="text-muted-foreground text-sm">
    <span className="text-foreground font-medium">{name}:</span> {message}
  </p>
);

function Ranking({
  title,
  unit,
  rows,
}: {
  title: string;
  unit: string;
  rows: { name: string; value: number }[];
}) {
  return (
    <section aria-label={title} className="min-w-0 space-y-2">
      <div className="flex justify-between text-sm">
        <h2 className="font-medium">{title}</h2>
        <span className="text-muted-foreground">{unit}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">Nothing yet.</p>
      ) : (
        <ol className="space-y-1.5 text-sm">
          {rows.map((row) => (
            <li key={row.name} className="flex justify-between gap-4">
              <span className="truncate" title={row.name}>
                {row.name}
              </span>
              <span className="tabular-nums">{count(row.value)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
