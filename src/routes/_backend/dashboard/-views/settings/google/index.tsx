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
import {
  GOOGLE_KEY_NAME,
  type GoogleInsights,
} from "@/lib/google-insights/google-insights";
import { getGoogleInsights } from "@/server/settings/google-insights.serverFn";
import { googleInsightsQueries } from "@queries/google-insights.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";

/** Settings > Google: how to connect it, and what each product answers. */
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
  const result = query.data;
  const insights = result?.success ? result.data.insights : null;
  const problem = query.isError
    ? "Could not read the connection. Try again later."
    : result && !result.success
      ? result.message
      : null;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Google</CardTitle>
          <CardDescription className="col-span-2">
            Visitors from Google Analytics and searches from Search Console, on
            the dashboard&apos;s home page. Morph can only read them.
          </CardDescription>
          <CardAction className="row-span-1">
            <Button
              size="icon"
              variant="outline"
              aria-label="Check again"
              title="Check again"
              disabled={refresh.isPending || query.isPending}
              onClick={() => refresh.mutate()}
            >
              <RefreshCw
                className={refresh.isPending ? "size-4 animate-spin" : "size-4"}
              />
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="pt-6">
          {problem ? (
            <p role="alert" className="text-destructive text-sm">
              {problem}
            </p>
          ) : query.isPending ? (
            <p className="text-muted-foreground text-sm">Checking…</p>
          ) : insights ? (
            <Connections insights={insights} />
          ) : (
            <p className="text-muted-foreground text-sm">Not connected yet.</p>
          )}
        </CardContent>
      </Card>
      {insights || query.isPending ? null : <SetupSteps />}
    </div>
  );
}

function Connections({ insights }: { insights: GoogleInsights }) {
  const { analytics, search } = insights;
  return (
    <dl className="space-y-4 text-sm">
      <Row name="Service account">
        <span className="break-all">{insights.serviceAccount}</span>
      </Row>
      <Row name="Google Analytics" ready={analytics.state === "ready"}>
        {analytics.state === "ready" ? analytics.property : analytics.message}
      </Row>
      <Row name="Search Console" ready={search.state === "ready"}>
        {search.state === "ready"
          ? search.site.replace(/^sc-domain:/, "")
          : search.message}
      </Row>
      <p className="text-muted-foreground">
        Checked {new Date(insights.fetchedAt).toLocaleString()}
      </p>
    </dl>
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

const Outside = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="underline underline-offset-4"
  >
    {children}
  </a>
);

const SetupSteps = () => (
  <Card>
    <CardHeader>
      <CardTitle>Connect Google</CardTitle>
      <CardDescription>Once, in your own Google Cloud project.</CardDescription>
    </CardHeader>
    <CardContent className="pt-6">
      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>
          In{" "}
          <Outside href="https://console.cloud.google.com/projectcreate">
            Google Cloud
          </Outside>
          , create a project and enable three APIs:{" "}
          <Outside href="https://console.cloud.google.com/apis/library/analyticsadmin.googleapis.com">
            Google Analytics Admin
          </Outside>
          ,{" "}
          <Outside href="https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com">
            Google Analytics Data
          </Outside>{" "}
          and{" "}
          <Outside href="https://console.cloud.google.com/apis/library/searchconsole.googleapis.com">
            Google Search Console
          </Outside>
          .
        </li>
        <li>
          Create a{" "}
          <Outside href="https://console.cloud.google.com/iam-admin/serviceaccounts">
            service account
          </Outside>{" "}
          without any role, then add a JSON key to it. A file is downloaded.
        </li>
        <li>
          In{" "}
          <Outside href="https://analytics.google.com/">
            Google Analytics
          </Outside>
          , open Admin &gt; Property access management and add the service
          account&apos;s email as a <strong>Viewer</strong>.
        </li>
        <li>
          In{" "}
          <Outside href="https://search.google.com/search-console">
            Search Console
          </Outside>
          , open Settings &gt; Users and permissions and add the same email as a{" "}
          <strong>Restricted</strong> user.
        </li>
        <li>
          In{" "}
          <Link
            to="/dashboard/settings/$slug"
            params={{ slug: "secrets" }}
            className="underline underline-offset-4"
          >
            Saved secrets
          </Link>
          , add the whole content of the file as <code>{GOOGLE_KEY_NAME}</code>,
          used by Morph.
        </li>
      </ol>
    </CardContent>
  </Card>
);
