import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  changeKeywordsInputSchema,
  formatMicros,
  MICROS,
  MONTH_OF_BUDGETS,
  toMicros,
  type AdsAccount,
  type AdsCampaign,
  type AdsCampaignDetail,
  type ChangeCampaignInput,
} from "@/lib/google-ads/google-ads";
import {
  changeAdsCampaign,
  changeAdsKeywords,
  getGoogleAds,
} from "@/server/settings/google-ads.serverFn";
import { googleAdsQueries } from "@queries/google-ads.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pause, Play, Trash2, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { keywordsOf, writtenKeyword } from "./campaign-draft";

const words = (code: string) => code.toLowerCase().replaceAll("_", " ");

type Asking = "enable" | "budget" | "remove" | null;

/** One campaign: on or off, what it may spend, and what it is shown for. */
export function CampaignDialog({
  open,
  onOpenChange,
  account,
  campaign,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: AdsAccount;
  campaign: AdsCampaign;
}) {
  const client = useQueryClient();
  const { customerId, currency } = account;
  const ref = { customerId, campaignId: campaign.id };
  const [asking, setAsking] = useState<Asking>(null);
  const [budget, setBudget] = useState("");
  const query = useQuery({
    ...googleAdsQueries.campaign(customerId, campaign.id),
    enabled: open,
  });
  const change = useMutation({
    mutationFn: (data: ChangeCampaignInput) => changeAdsCampaign({ data }),
    onSuccess: (result, { change: made }) => {
      setAsking(null);
      if (!result.success) toast.error(result.message);
      else if (made === "remove") onOpenChange(false);
    },
    onError: () =>
      toast.error("No answer, so it may or may not be changed. Check again."),
    // Shown as Google has it now, whether it worked or not.
    onSettled: async () => {
      const fresh = await getGoogleAds({ data: { refresh: true } });
      client.setQueryData(googleAdsQueries.current().queryKey, fresh);
    },
  });
  const money = (micros: number | string) => formatMicros(micros, currency);
  const on = campaign.status === "ENABLED";
  const seen = campaign.budgetMicros;
  const wanted = Number(budget);
  const monthly = (micros: number) =>
    `A day can cost up to ${money(micros * 2)}; a month at most about ${money(micros * MONTH_OF_BUDGETS)}.`;
  const detail = query.data?.success ? query.data.data : null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (change.isPending) return;
        setAsking(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{campaign.name}</DialogTitle>
          <DialogDescription>
            {[words(campaign.serving), ...campaign.reasons.map(words)].join(
              " · ",
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-6 overflow-auto text-sm">
          {asking === null ? (
            <div className="flex flex-wrap gap-2">
              {on ? (
                <Button
                  disabled={change.isPending}
                  onClick={() => change.mutate({ ...ref, change: "pause" })}
                >
                  <Pause className="size-4" />
                  Pause
                </Button>
              ) : (
                <Button
                  disabled={change.isPending || !seen || !detail}
                  onClick={() => setAsking("enable")}
                >
                  <Play className="size-4" />
                  Turn on
                </Button>
              )}
              <Button
                variant="outline"
                disabled={change.isPending || !seen}
                onClick={() => {
                  setBudget(String(Number(seen) / MICROS));
                  setAsking("budget");
                }}
              >
                {seen ? `Budget: ${money(seen)} a day` : "Set in Google Ads"}
              </Button>
              <Button
                size="icon"
                variant="outline"
                aria-label="Remove the campaign"
                title="Remove the campaign"
                disabled={change.isPending}
                onClick={() => setAsking("remove")}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ) : null}
          {asking === "enable" && seen ? (
            <Confirm
              label="Start spending"
              pending={change.isPending}
              onCancel={() => setAsking(null)}
              onConfirm={() =>
                change.mutate({
                  ...ref,
                  change: "enable",
                  seenBudgetMicros: seen,
                })
              }
            >
              <p>{`Google charges you for this campaign: ${money(seen)} a day on average. ${monthly(Number(seen))}`}</p>
              <p>
                {detail?.places.length
                  ? `Shown in: ${detail.places.join("; ")}.`
                  : "No place is chosen, so it is shown everywhere in the world."}
              </p>
            </Confirm>
          ) : null}
          {asking === "budget" && seen ? (
            <Confirm
              label="Change the budget"
              pending={change.isPending}
              disabled={!(wanted > 0) || toMicros(wanted) === seen}
              onCancel={() => setAsking(null)}
              onConfirm={() =>
                change.mutate({
                  ...ref,
                  change: "budget",
                  seenBudgetMicros: seen,
                  dailyBudget: wanted,
                })
              }
            >
              <Label htmlFor="ads-new-budget">{`Daily budget (${currency})`}</Label>
              <Input
                id="ads-new-budget"
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                value={budget}
                onChange={(event) => setBudget(event.target.value)}
              />
              {wanted > 0 ? (
                <p className="text-muted-foreground">
                  {`${money(seen)} now. ${monthly(Number(toMicros(wanted)))} What was spent this month comes on top, and today's limit follows the highest budget of the day.`}
                </p>
              ) : null}
            </Confirm>
          ) : null}
          {asking === "remove" ? (
            <Confirm
              label="Remove"
              pending={change.isPending}
              onCancel={() => setAsking(null)}
              onConfirm={() => change.mutate({ ...ref, change: "remove" })}
            >
              <p>
                It stops for good: Google cannot turn a removed campaign on
                again. Its figures stay in Google Ads.
              </p>
            </Confirm>
          ) : null}
          {query.isPending ? (
            <p className="text-muted-foreground">Reading the campaign…</p>
          ) : !detail ? (
            <p role="alert" className="text-destructive">
              {query.data && !query.data.success
                ? query.data.message
                : "Google did not answer. Try again later."}
            </p>
          ) : (
            <Detail
              detail={detail}
              money={money}
              reference={ref}
              editable={campaign.type === "SEARCH"}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Confirm({
  label,
  pending,
  disabled = false,
  onCancel,
  onConfirm,
  children,
}: {
  label: string;
  pending: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-3 rounded-md border p-4">
      {children}
      <div className="flex gap-2">
        <Button disabled={pending || disabled} onClick={onConfirm}>
          {label}
        </Button>
        <Button variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Detail({
  detail,
  money,
  reference,
  editable,
}: {
  detail: AdsCampaignDetail;
  money: (micros: number) => string;
  reference: { customerId: string; campaignId: string };
  editable: boolean;
}) {
  const client = useQueryClient();
  const [add, setAdd] = useState("");
  const [negatives, setNegatives] = useState("");
  const change = useMutation({
    mutationFn: async (remove: string[]) => {
      const read = changeKeywordsInputSchema.safeParse({
        ...reference,
        add: remove.length ? [] : keywordsOf(add),
        addNegatives: remove.length ? [] : keywordsOf(negatives),
        remove,
      });
      if (!read.success) {
        return { success: false, message: read.error.issues[0]!.message };
      }
      return changeAdsKeywords({ data: read.data });
    },
    onSuccess: (result, remove) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      if (remove.length === 0) {
        setAdd("");
        setNegatives("");
      }
      return client.invalidateQueries({
        queryKey: googleAdsQueries.campaign(
          reference.customerId,
          reference.campaignId,
        ).queryKey,
      });
    },
    onError: () => toast.error("Google did not answer. Look again."),
  });
  const refused = detail.ads.filter(({ approval }) =>
    ["DISAPPROVED", "AREA_OF_INTEREST_ONLY"].includes(approval),
  );
  const list = (negative: boolean) =>
    detail.keywords.filter((keyword) => keyword.negative === negative);
  return (
    <>
      {refused.map(({ id, topics }) => (
        <p key={id} role="alert" className="text-destructive">
          {`Google does not show one of the ads${topics.length ? `: ${topics.map(words).join(", ")}` : ""}.`}
        </p>
      ))}
      <p className="text-muted-foreground">
        {detail.places.length
          ? `Shown in: ${detail.places.join("; ")}.`
          : "Shown everywhere in the world."}
      </p>
      {([false, true] as const).map((negative) => {
        const keywords = list(negative);
        if (!editable && keywords.length === 0) return null;
        const label = negative ? "Never show for" : "Keywords";
        const id = negative ? "ads-add-negatives" : "ads-add-keywords";
        return (
          <section key={label} className="space-y-2">
            <h3 className="font-medium">{label}</h3>
            <ul className="space-y-1">
              {keywords.map((keyword) => (
                <li
                  key={keyword.resource}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="break-all">{writtenKeyword(keyword)}</span>
                  <span className="flex items-center gap-2">
                    {negative ? null : (
                      <span className="text-muted-foreground">
                        {`${keyword.clicks} clicks · ${money(keyword.costMicros)}`}
                      </span>
                    )}
                    {editable ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Remove ${keyword.text}`}
                        title="Remove"
                        disabled={change.isPending}
                        onClick={() => change.mutate([keyword.resource])}
                      >
                        <X className="size-4" />
                      </Button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
            {editable ? (
              <Textarea
                id={id}
                rows={2}
                aria-label={`Add: ${label}`}
                placeholder={'One a line: [exact], "phrase" or broad'}
                value={negative ? negatives : add}
                onChange={(event) =>
                  (negative ? setNegatives : setAdd)(event.target.value)
                }
              />
            ) : null}
          </section>
        );
      })}
      {editable ? (
        <Button
          variant="outline"
          disabled={change.isPending || !(add.trim() || negatives.trim())}
          onClick={() => change.mutate([])}
        >
          Add
        </Button>
      ) : null}
      {detail.searches.length ? (
        <section className="space-y-2">
          <h3 className="font-medium">What people searched for</h3>
          <ul className="space-y-1">
            {detail.searches.map(({ text, clicks, costMicros }) => (
              <li key={text} className="flex justify-between gap-2">
                <span className="break-all">{text}</span>
                <span className="text-muted-foreground">
                  {`${clicks} clicks · ${money(costMicros)}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
