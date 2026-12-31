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
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ADS_DAYS,
  AD_TYPES,
  formatMicros,
  type AdsAccount,
  type AdsAnswer,
  type AdsOverview,
  type AdType,
} from "@/lib/google-ads/google-ads";
import { rememberGoogleReturn } from "@/lib/google-insights/google-return";
import {
  chooseAdsAccount,
  getGoogleAds,
} from "@/server/settings/google-ads.serverFn";
import { startGoogleConnect } from "@/server/settings/google-insights.serverFn";
import { googleAdsQueries } from "@queries/google-ads.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { AdsConversionsCard } from "./ads-conversions-card";
import { CampaignDialog } from "./campaign-dialog";
import { AD_TYPE_NAMES, CampaignForm } from "./campaign-form";
import { ProductFeedCard } from "./product-feed-card";

/** Marketing > Google Ads: the merchant's own account, managed from here. */
export default function GoogleAdsView() {
  const client = useQueryClient();
  const query = useQuery(googleAdsQueries.current());
  const [creating, setCreating] = useState(false);
  const [changingAccount, setChangingAccount] = useState(false);
  const refresh = useMutation({
    mutationFn: () => getGoogleAds({ data: { refresh: true } }),
    onSuccess: (result) => {
      client.setQueryData(googleAdsQueries.current().queryKey, result);
    },
    onError: () => toast.error("Could not reach Google. Try again later."),
  });
  const allow = useMutation({
    mutationFn: (more: "ads" | "products" | "analytics") =>
      startGoogleConnect({ data: { more } }),
    onSuccess: (result) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      rememberGoogleReturn("google-ads");
      window.location.assign(result.data.url);
    },
    onError: () => toast.error("Could not start the connection."),
  });

  const result = query.data;
  const answer: AdsAnswer | null = result?.success ? result.data : null;
  const problem = query.isError
    ? "Could not read the connection. Try again later."
    : result && !result.success
      ? result.message
      : (answer?.problem ?? null);
  const chosen = answer?.chosen ?? null;

  if (creating && chosen) {
    return (
      <CampaignForm
        account={chosen}
        siteUrl={answer!.siteUrl}
        merchantId={answer!.merchantId}
        onDone={(made) => {
          setCreating(false);
          if (made === null) return;
          toast.success(`${made} is made, and paused.`);
          refresh.mutate();
        }}
      />
    );
  }
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Google Ads</CardTitle>
          <CardDescription className="col-span-2">
            {chosen
              ? `${chosen.name} · ${chosen.customerId} · ${chosen.currency}`
              : "Advertise with your own Google Ads account."}
          </CardDescription>
          {chosen ? (
            <CardAction className="row-span-1 flex gap-2">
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
              <Button
                size="icon"
                aria-label="New campaign"
                title="New campaign"
                disabled={!answer?.overview}
                onClick={() => setCreating(true)}
              >
                <Plus className="size-4" />
              </Button>
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-6 pt-6 text-sm">
          {query.isPending ? (
            <p className="text-muted-foreground">Checking…</p>
          ) : null}
          {problem ? (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          ) : null}
          {answer && !answer.connected ? (
            <p>
              Connect Google first, on the{" "}
              <Link
                to="/dashboard/$slug"
                params={{ slug: "google" }}
                className="underline underline-offset-4"
              >
                Google page
              </Link>
              .
            </p>
          ) : null}
          {answer?.connected && !answer.allowed ? (
            <>
              <ol className="list-decimal space-y-2 pl-5">
                <li>
                  In the Google Cloud project of the saved client, enable the{" "}
                  <Out href="https://console.cloud.google.com/apis/library/googleads.googleapis.com">
                    Google Ads API
                  </Out>{" "}
                  and ask for Explorer access on its page.
                </li>
                <li>
                  Have a{" "}
                  <Out href="https://ads.google.com/">Google Ads account</Out>{" "}
                  with a way to pay. Morph never handles the payment.
                </li>
                <li>Allow Morph to manage it.</li>
              </ol>
              <Button
                disabled={allow.isPending || allow.isSuccess}
                onClick={() => allow.mutate("ads")}
              >
                Allow Google Ads
              </Button>
            </>
          ) : null}
          {answer?.allowed && (!chosen || changingAccount) ? (
            <Accounts
              given={chosen ? null : answer.accounts}
              onChosen={() => setChangingAccount(false)}
            />
          ) : null}
          {answer?.overview ? <Overview overview={answer.overview} /> : null}
          {chosen ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" asChild>
                <a
                  href="https://ads.google.com/aw/billing/summary"
                  target="_blank"
                  rel="noreferrer"
                >
                  Payments at Google
                  <ExternalLink className="size-4" />
                </a>
              </Button>
              {changingAccount ? null : (
                <Button
                  variant="outline"
                  onClick={() => setChangingAccount(true)}
                >
                  Change account
                </Button>
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>
      {answer?.overview ? (
        <AdsConversionsCard
          account={answer.overview.account}
          onAllow={() => allow.mutate("analytics")}
        />
      ) : null}
      {answer?.connected ? (
        <ProductFeedCard onAllow={() => allow.mutate("products")} />
      ) : null}
    </div>
  );
}

function Out({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline underline-offset-4"
    >
      {children}
    </a>
  );
}

function Accounts({
  given,
  onChosen,
}: {
  /** Null to ask for them. */
  given: readonly AdsAccount[] | null;
  onChosen: () => void;
}) {
  const client = useQueryClient();
  const query = useQuery({
    ...googleAdsQueries.accounts(),
    enabled: given === null,
  });
  const choose = useMutation({
    mutationFn: (customerId: string) =>
      chooseAdsAccount({ data: { customerId } }),
    onSuccess: (result) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      onChosen();
      return client.invalidateQueries({ queryKey: googleAdsQueries.all() });
    },
    onError: () => toast.error("Google did not answer. Try again later."),
  });
  const accounts = given ?? (query.data?.success ? query.data.data : []);
  if (given === null && query.isPending) {
    return <p className="text-muted-foreground">Reading the accounts…</p>;
  }
  if (accounts.length === 0) {
    return (
      <p className="text-muted-foreground">
        No active Google Ads account was found.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <Label htmlFor="ads-account">Account</Label>
      <Select
        disabled={choose.isPending}
        onValueChange={(customerId) => choose.mutate(customerId)}
      >
        <SelectTrigger id="ads-account">
          <SelectValue placeholder="Choose an account" />
        </SelectTrigger>
        <SelectContent>
          {accounts.map(({ customerId, name, currency }) => (
            <SelectItem key={customerId} value={customerId}>
              {`${name} · ${customerId} · ${currency}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Google's code as words: `CAMPAIGN_PAUSED` is "campaign paused". */
export const asWords = (code: string) =>
  code.toLowerCase().replaceAll("_", " ");

const typeName = (type: string) =>
  AD_TYPES.includes(type as AdType)
    ? AD_TYPE_NAMES[type as AdType].name
    : asWords(type);

function Overview({ overview }: { overview: AdsOverview }) {
  const { account, campaigns } = overview;
  const [opened, setOpened] = useState<string | null>(null);
  // Apart from what is shown, so closing does not empty it first.
  const [open, setOpen] = useState(false);
  const campaign = campaigns.find(({ id }) => id === opened) ?? null;
  return (
    <>
      {account.testAccount ? (
        <p role="note">A test account: its ads are never shown.</p>
      ) : null}
      {campaigns.length === 0 ? (
        <p className="text-muted-foreground">No campaigns yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Campaign</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Daily budget</TableHead>
                <TableHead className="text-right">Shown</TableHead>
                <TableHead className="text-right">Clicks</TableHead>
                <TableHead className="text-right">Spent</TableHead>
                <TableHead className="text-right">Conversions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaigns.map((one) => (
                <TableRow key={one.id}>
                  <TableCell>
                    <button
                      type="button"
                      className="text-left underline-offset-4 hover:underline"
                      onClick={() => {
                        setOpened(one.id);
                        setOpen(true);
                      }}
                    >
                      {one.name}
                    </button>
                    <div className="text-muted-foreground">
                      {typeName(one.type)}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        one.status === "ENABLED" ? "secondary" : "outline"
                      }
                    >
                      {one.status === "ENABLED" ? "On" : "Paused"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    {one.budgetMicros
                      ? formatMicros(one.budgetMicros, account.currency)
                      : "Set in Google Ads"}
                  </TableCell>
                  <TableCell className="text-right">
                    {one.impressions.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right">
                    {one.clicks.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right">
                    {formatMicros(one.costMicros, account.currency)}
                  </TableCell>
                  <TableCell className="text-right">
                    {one.conversions.toLocaleString()}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="text-muted-foreground">
        {`The last ${ADS_DAYS} days. Checked ${new Date(overview.fetchedAt).toLocaleString()}.`}
      </p>
      {campaign ? (
        <CampaignDialog
          key={campaign.id}
          open={open}
          onOpenChange={setOpen}
          account={account}
          campaign={campaign}
        />
      ) : null}
    </>
  );
}
