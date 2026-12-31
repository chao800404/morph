import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  saveFeedInputSchema,
  type FeedAnswer,
  type FeedSettings,
  type SyncProgress,
} from "@/lib/google-ads/google-merchant";
import {
  saveProductFeed,
  syncProductsStep,
} from "@/server/settings/google-ads.serverFn";
import { googleAdsQueries } from "@queries/google-ads.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

type Sent = { sent: number; taken: number; skipped: SyncProgress["skipped"] };

/** The shop's products at Merchant Center, for shopping ads. */
export function ProductFeedCard({ onAllow }: { onAllow: () => void }) {
  const query = useQuery(googleAdsQueries.products());
  const answer = query.data?.success ? query.data.data : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Products</CardTitle>
        <CardDescription>
          Sends the shop&apos;s products to Merchant Center, for shopping ads.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-6 text-sm">
        <p role="note">
          Google accepts products only from a site where they can be bought. It
          refuses them, and can suspend the account, when there is no checkout.
        </p>
        {query.isPending ? (
          <p className="text-muted-foreground">Checking…</p>
        ) : !answer ? (
          <p role="alert" className="text-destructive">
            {query.data && !query.data.success
              ? query.data.message
              : "Google did not answer. Try again later."}
          </p>
        ) : !answer.allowed ? (
          <Button variant="outline" onClick={onAllow}>
            Allow Merchant Center
          </Button>
        ) : (
          <Feed answer={answer} />
        )}
      </CardContent>
    </Card>
  );
}

function Feed({ answer }: { answer: FeedAnswer }) {
  const client = useQueryClient();
  const { saved, accounts } = answer;
  const [editing, setEditing] = useState(saved === null);
  const [draft, setDraft] = useState({
    accountId: saved?.accountId ?? accounts[0]?.id ?? "",
    country: saved?.country ?? "",
    language: saved?.language ?? "",
    address: saved?.address ?? "/products/{handle}",
    hasCheckout: false,
  });
  const set = (next: Partial<typeof draft>) =>
    setDraft((now) => ({ ...now, ...next }));
  const [problem, setProblem] = useState<string | null>(null);
  const [progress, setProgress] = useState<Sent | null>(null);
  const save = useMutation({
    mutationFn: saveProductFeed,
    onSuccess: async (result) => {
      if (!result.success) {
        setProblem(result.message);
        return;
      }
      await client.invalidateQueries({
        queryKey: googleAdsQueries.products().queryKey,
      });
      setEditing(false);
    },
    onError: () => setProblem("Google did not answer. Try again later."),
  });
  const sync = useMutation({
    mutationFn: async (settings: FeedSettings) => {
      const now: Sent = { sent: 0, taken: 0, skipped: [] };
      let step: SyncProgress["next"] = { kind: "send", page: 1 };
      setProgress(now);
      while (step) {
        const result: Awaited<ReturnType<typeof syncProductsStep>> =
          await syncProductsStep({ data: { settings, step } });
        if (!result.success) throw new Error(result.message);
        const { done, skipped, next }: SyncProgress = result.data;
        if (step.kind === "send") now.sent += done;
        else now.taken += done;
        now.skipped = [...now.skipped, ...skipped];
        setProgress({ ...now });
        step = next;
      }
    },
    onSuccess: () => toast.success("Products sent. Google reviews them next."),
    onError: (error) =>
      toast.error(error.message || "Google did not answer. Send them again."),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = saveFeedInputSchema.safeParse(draft);
    setProblem(read.success ? null : read.error.issues[0]!.message);
    if (read.success) save.mutate({ data: read.data });
  };
  return (
    <>
      {answer.problem && saved ? (
        <p role="alert" className="text-destructive">
          {answer.problem}
        </p>
      ) : null}
      {saved && !editing ? (
        <>
          <p>{`Account ${saved.accountId} · ${saved.country} · ${saved.language} · ${saved.address}`}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={sync.isPending || !answer.siteUrl}
              onClick={() => sync.mutate(saved)}
            >
              {sync.isPending ? "Sending…" : "Send products"}
            </Button>
            <Button
              variant="outline"
              disabled={sync.isPending}
              onClick={() => setEditing(true)}
            >
              Change
            </Button>
          </div>
          <p className="text-muted-foreground">
            {answer.siteUrl
              ? "Send them again after a change, and at least every 30 days: Google drops older ones."
              : "Give the site a domain first."}
          </p>
        </>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="feed-account">Merchant Center ID</Label>
            <Input
              id="feed-account"
              inputMode="numeric"
              list="feed-accounts"
              value={draft.accountId}
              onChange={(event) =>
                set({ accountId: event.target.value.trim() })
              }
            />
            <datalist id="feed-accounts">
              {accounts.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </datalist>
            <p className="text-muted-foreground">
              The number beside your name in Merchant Center. The first save
              registers your Google Cloud project there.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="feed-country">Country</Label>
              <Input
                id="feed-country"
                placeholder="TW"
                maxLength={2}
                value={draft.country}
                onChange={(event) => set({ country: event.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="feed-language">Language</Label>
              <Input
                id="feed-language"
                placeholder="zh"
                maxLength={2}
                value={draft.language}
                onChange={(event) => set({ language: event.target.value })}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="feed-address">A product&apos;s address</Label>
            <Input
              id="feed-address"
              value={draft.address}
              onChange={(event) => set({ address: event.target.value })}
            />
            <p className="text-muted-foreground">
              {
                "With {handle}, and {variant} where the page opens one of several."
              }
            </p>
          </div>
          {/* The switch's hidden checkbox is placed within this. */}
          <div className="relative flex items-center gap-2">
            <Switch
              id="feed-checkout"
              checked={draft.hasCheckout}
              onCheckedChange={(hasCheckout) => set({ hasCheckout })}
            />
            <Label htmlFor="feed-checkout">
              Visitors can buy these products on the site
            </Label>
          </div>
          {problem ? (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              Save
            </Button>
            {saved ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => setEditing(false)}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      )}
      {progress ? (
        <div className="space-y-2">
          <p role="status">
            {`${progress.sent} sent, ${progress.taken} taken away, ${progress.skipped.length} left out.`}
          </p>
          <ul className="text-muted-foreground">
            {progress.skipped.slice(0, 20).map(({ name, reason }, index) => (
              <li key={`${index} ${name}`}>{`${name}: ${reason}`}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
