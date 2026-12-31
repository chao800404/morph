import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  GoogleInsights,
  GoogleInsightsAnswer,
} from "@/lib/google-insights/google-insights";
import {
  disconnectGoogle,
  getGoogleInsights,
  startGoogleConnect,
} from "@/server/settings/google-insights.serverFn";
import { googleInsightsQueries } from "@queries/google-insights.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { ENABLE_APIS_URL, GoogleSetup } from "./google-setup";
import { GoogleTagCard } from "./google-tag-card";
import { SearchSiteSetup } from "./search-site-setup";

/** Marketing > Google: connecting it, and what each product answers. */
export default function GoogleView() {
  const client = useQueryClient();
  const query = useQuery(googleInsightsQueries.current());
  const refresh = useMutation({
    mutationFn: () => getGoogleInsights({ data: { refresh: true } }),
    onSuccess: (result) => {
      client.setQueryData(googleInsightsQueries.current().queryKey, result);
    },
    onError: () => toast.error("Could not reach Google. Try again later."),
  });
  const connect = useMutation({
    mutationFn: (more: "analytics" | "search" | null) =>
      startGoogleConnect({ data: { more } }),
    onSuccess: (result) => {
      if (result.success) window.location.assign(result.data.url);
      else toast.error(result.message);
    },
    onError: () => toast.error("Could not start the connection."),
  });
  const disconnect = useMutation({
    mutationFn: () => disconnectGoogle(),
    onSuccess: (result) => {
      if (!result.success) toast.error(result.message);
      return client.invalidateQueries({
        queryKey: googleInsightsQueries.all(),
      });
    },
    onError: () => toast.error("Could not disconnect. Try again later."),
  });

  const result = query.data;
  const answer: GoogleInsightsAnswer | null = result?.success
    ? result.data
    : null;
  const problem = query.isError
    ? "Could not read the connection. Try again later."
    : result && !result.success
      ? result.message
      : (answer?.problem ?? null);
  const connectButton = (label: string, primary: boolean) => (
    <Button
      variant={primary ? "default" : "outline"}
      disabled={connect.isPending || connect.isSuccess}
      onClick={() => connect.mutate(null)}
    >
      {label}
    </Button>
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Google</CardTitle>
          <CardDescription className="col-span-2">
            Visitors from Google Analytics and searches from Search Console, on
            the dashboard&apos;s home page.
          </CardDescription>
          {answer?.email ? (
            <CardAction className="row-span-1">
              <Button
                size="icon"
                variant="outline"
                aria-label="Check again"
                title="Check again"
                disabled={refresh.isPending}
                onClick={() => refresh.mutate()}
              >
                <RefreshCw
                  className={
                    refresh.isPending ? "size-4 animate-spin" : "size-4"
                  }
                />
              </Button>
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-6 pt-6">
          {problem ? (
            <p role="alert" className="text-destructive text-sm">
              {problem}
            </p>
          ) : null}
          {query.isPending ? (
            <p className="text-muted-foreground text-sm">Checking…</p>
          ) : null}
          {answer?.email ? (
            <>
              <dl className="space-y-4 text-sm">
                <Row name="Account">
                  <span className="break-all">{answer.email}</span>
                </Row>
                {answer.insights ? (
                  <Products insights={answer.insights} />
                ) : null}
              </dl>
              {answer.insights?.search.state === "problem" ? (
                <SearchSiteSetup
                  allowed={answer.canAddSite}
                  asking={connect.isPending || connect.isSuccess}
                  onAllow={() => connect.mutate("search")}
                  onDone={() => refresh.mutate()}
                />
              ) : null}
              <div className="flex flex-wrap gap-2">
                {connectButton("Connect again", Boolean(answer.problem))}
                <Button
                  variant="outline"
                  disabled={disconnect.isPending}
                  onClick={() => disconnect.mutate()}
                >
                  Disconnect
                </Button>
              </div>
            </>
          ) : answer?.clientId ? (
            connectButton("Connect Google", true)
          ) : answer ? (
            <p className="text-muted-foreground text-sm">Not set up yet.</p>
          ) : null}
        </CardContent>
      </Card>
      {answer && !answer.email ? (
        <GoogleSetup
          redirectUri={answer.redirectUri}
          clientId={answer.clientId}
        />
      ) : null}
      {answer ? (
        <GoogleTagCard
          connected={answer.email !== null}
          onAllowEditing={() => connect.mutate("analytics")}
        />
      ) : null}
    </div>
  );
}

function Products({ insights }: { insights: GoogleInsights }) {
  const { analytics, search } = insights;
  return (
    <>
      <Row name="Google Analytics" ready={analytics.state === "ready"}>
        {analytics.state === "ready" ? analytics.property : analytics.message}
      </Row>
      <Row name="Search Console" ready={search.state === "ready"}>
        {search.state === "ready"
          ? search.site.replace(/^sc-domain:/, "")
          : search.message}
      </Row>
      {[analytics, search].some(
        (product) =>
          product.state === "problem" &&
          product.message.includes("is not enabled"),
      ) ? (
        <p>
          <a
            href={ENABLE_APIS_URL}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            Enable the four APIs
          </a>{" "}
          in that project, wait a few minutes, then check again.
        </p>
      ) : null}
      <p className="text-muted-foreground">
        Checked {new Date(insights.fetchedAt).toLocaleString()}
      </p>
    </>
  );
}

function Row({
  name,
  ready,
  children,
}: {
  name: string;
  ready?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <dt className="flex items-center gap-2 font-medium">
        {name}
        {ready === undefined ? null : (
          <Badge variant={ready ? "secondary" : "outline"}>
            {ready ? "Connected" : "Needs attention"}
          </Badge>
        )}
      </dt>
      <dd className="text-muted-foreground">{children}</dd>
    </div>
  );
}
