import { Button } from "@/components/ui/button";
import {
  Card,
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
import type { AdsOverview } from "@/lib/google-ads/google-ads";
import {
  countAdsConversion,
  linkAnalyticsToAds,
} from "@/server/settings/google-ads.serverFn";
import { googleAdsQueries } from "@queries/google-ads.queries";
import { googleTagQueries } from "@queries/google-tag.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

/** Which of the site's key events tell Google that an ad worked. */
export function AdsConversionsCard({
  account,
  onAllow,
}: {
  account: AdsOverview["account"];
  /** Goes to Google to let Morph change Analytics. */
  onAllow: () => void;
}) {
  const client = useQueryClient();
  const { customerId } = account;
  const query = useQuery(googleAdsQueries.conversions(customerId));
  const streams = useQuery(googleTagQueries.streams());
  const [chosen, setChosen] = useState("");
  const again = () =>
    client.invalidateQueries({ queryKey: googleAdsQueries.all() });
  const noAnswer = () => toast.error("Google did not answer. Try again later.");
  const link = useMutation({
    mutationFn: (property: string) =>
      linkAnalyticsToAds({ data: { customerId, property } }),
    onSuccess: (result) => {
      if (!result.success) toast.error(result.message);
      else {
        toast.success(
          "Linked. Google can take a day to offer the key events here.",
        );
      }
      return again();
    },
    onError: noAnswer,
  });
  const count = useMutation({
    mutationFn: (data: {
      conversionId: string;
      use: "primary" | "secondary";
    }) => countAdsConversion({ data: { customerId, ...data } }),
    onSuccess: (result) => {
      if (!result.success) toast.error(result.message);
      return again();
    },
    onError: noAnswer,
  });
  const conversions = query.data?.success ? query.data.data : null;
  const analytics = streams.data?.success ? streams.data.data : null;
  const properties = [
    ...new Map(
      (analytics?.streams ?? []).map((stream) => [stream.property, stream]),
    ).values(),
  ];
  const property =
    chosen || (properties.length === 1 ? properties[0]!.property : "");
  return (
    <Card>
      <CardHeader>
        <CardTitle>Conversions</CardTitle>
        <CardDescription>
          Key events of Google Analytics that say an ad worked. The site&apos;s
          tag must measure Google Ads, on the Google page.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-6 text-sm">
        {query.isPending ? (
          <p className="text-muted-foreground">Checking…</p>
        ) : !conversions ? (
          <p role="alert" className="text-destructive">
            {query.data && !query.data.success
              ? query.data.message
              : "Google did not answer. Try again later."}
          </p>
        ) : null}
        {conversions && !conversions.own ? (
          <p>A manager account keeps these. Change them there.</p>
        ) : null}
        {conversions?.actions.map(({ id, name, counted, primary }) => (
          <div
            key={id}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <span className="break-all">{name}</span>
            <Select
              value={counted ? (primary ? "primary" : "secondary") : ""}
              disabled={!conversions.own || count.isPending}
              onValueChange={(use) =>
                count.mutate({
                  conversionId: id,
                  use: use as "primary" | "secondary",
                })
              }
            >
              <SelectTrigger aria-label={name} className="w-56">
                <SelectValue placeholder="Not counted" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="secondary">Counted only</SelectItem>
                <SelectItem value="primary">Google aims for it</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ))}
        {conversions?.own && conversions.actions.length === 0 ? (
          <p className="text-muted-foreground">
            No key events here yet. Link Google Analytics, and mark key events
            on the Google page.
          </p>
        ) : null}
        {!account.autoTagging ? (
          <p>
            Visits are not tied to their ads yet. Linking turns that on, for the
            whole Google Ads account.
          </p>
        ) : null}
        {analytics && !analytics.canEdit ? (
          <Button variant="outline" onClick={onAllow}>
            Allow linking Analytics
          </Button>
        ) : properties.length ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1 space-y-2">
              <Label htmlFor="ads-property">Google Analytics property</Label>
              <Select value={property} onValueChange={setChosen}>
                <SelectTrigger id="ads-property">
                  <SelectValue placeholder="Choose a property" />
                </SelectTrigger>
                <SelectContent>
                  {properties.map((stream) => (
                    <SelectItem key={stream.property} value={stream.property}>
                      {[stream.name, stream.url].filter(Boolean).join(" · ")}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              variant="outline"
              disabled={!property || link.isPending}
              onClick={() => link.mutate(property)}
            >
              Link
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
