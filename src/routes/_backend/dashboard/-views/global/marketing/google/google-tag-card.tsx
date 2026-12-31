import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  DEFAULT_GOOGLE_TAG_TEXTS,
  GOOGLE_ADS_QUESTION,
  googleTagSettingsSchema,
  type GoogleTagChange,
  type GoogleTagPlanAnswer,
  type GoogleTagSettings,
  type GoogleTagState,
} from "@/lib/google-insights/google-tag-settings";
import { diffLines, type LineDiffRow } from "@/lib/text/line-diff";
import { cn } from "@/lib/utils";
import {
  applyGoogleTag,
  createGoogleStream,
  markKeyEvent,
  planGoogleTag,
} from "@/server/settings/google-tag.serverFn";
import { currencyQueries } from "@queries/currency.queries";
import { googleTagQueries } from "@queries/google-tag.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

type Review = GoogleTagPlanAnswer & { settings: GoogleTagSettings | null };

/** Marketing > Google: the tag that measures the site's visitors. */
export function GoogleTagCard({
  connected,
  onAllowEditing,
}: {
  connected: boolean;
  /** Goes to Google to let Morph create properties and key events. */
  onAllowEditing: () => void;
}) {
  const client = useQueryClient();
  const query = useQuery(googleTagQueries.current());
  const [editing, setEditing] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  // Apart from what is shown, so closing does not empty it first.
  const [reviewing, setReviewing] = useState(false);
  const plan = useMutation({
    mutationFn: (settings: GoogleTagSettings | null) =>
      planGoogleTag({ data: { settings } }),
    onSuccess: (result, settings) => {
      if (!result.success) toast.error(result.message);
      else if (result.data.changes.length === 0)
        toast.info("Nothing to change.");
      else {
        setReview({ ...result.data, settings });
        setReviewing(true);
      }
    },
    onError: () => toast.error("Could not read the site's code."),
  });
  const apply = useMutation({
    mutationFn: ({ settings, themeId, sourceGeneration }: Review) =>
      applyGoogleTag({
        data: { settings, themeId, expectedSourceGeneration: sourceGeneration },
      }),
    onSuccess: (result) => {
      setReviewing(false);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      setEditing(false);
      toast.success("Saved to the draft. Publish the site to apply it.");
      return client.invalidateQueries({ queryKey: googleTagQueries.all() });
    },
    onError: () => toast.error("Could not save. Try again later."),
  });

  const result = query.data;
  const state: GoogleTagState | null = result?.success ? result.data : null;
  const other = state?.others[0];
  const installed = state?.installed ?? null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Visitor measurement</CardTitle>
        <CardDescription>
          Adds the Google tag to your site&apos;s own code. Previews are never
          measured.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-6 text-sm">
        {query.isPending ? (
          <p className="text-muted-foreground">Checking…</p>
        ) : !state ? (
          <p role="alert" className="text-destructive">
            {result && !result.success
              ? result.message
              : "Could not read the site's code. Try again later."}
          </p>
        ) : null}
        {other ? (
          <p>
            {`This site already has a Google tag${other.id ? ` (${other.id})` : ""} in `}
            <code className="break-all">{`${other.path}:${other.line}`}</code>.
            {installed
              ? " Visits are counted twice: remove one of them."
              : " To manage it here, remove that one first."}
          </p>
        ) : null}
        {state?.edited ? (
          <p>
            <code>src/google-tag.ts</code> was changed in Code, so its settings
            cannot be read here.
          </p>
        ) : null}
        {state?.policies.length ? (
          <p className="text-muted-foreground">
            {`${state.policies.join(", ")} sets a Content-Security-Policy. If it is for pages, it must allow https://www.googletagmanager.com and https://*.google-analytics.com, or browsers block the tag.`}
          </p>
        ) : null}
        {state?.unread.length ? (
          <p className="text-muted-foreground">
            {`Too large to check for a tag of its own: ${state.unread.join(", ")}.`}
          </p>
        ) : null}
        {installed && !editing ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <code>{installed.id}</code>
              <Badge variant="secondary">In the draft</Badge>
              <span className="text-muted-foreground">
                {installed.askFirst
                  ? "Asks visitors first"
                  : "Does not ask visitors"}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setEditing(true)}>
                Change
              </Button>
              <Button
                variant="outline"
                disabled={plan.isPending}
                onClick={() => plan.mutate(null)}
              >
                Remove
              </Button>
            </div>
            <Events
              id={installed.id}
              events={state!.events}
              connected={connected}
            />
          </>
        ) : null}
        {state && !state.edited && (editing || (!installed && !other)) ? (
          <TagForm
            saved={installed}
            connected={connected}
            pending={plan.isPending}
            onAllowEditing={onAllowEditing}
            onReview={(settings) => plan.mutate(settings)}
            onCancel={installed ? () => setEditing(false) : null}
          />
        ) : null}
      </CardContent>
      <Dialog
        open={reviewing}
        onOpenChange={(open) => {
          if (!open && !apply.isPending) setReviewing(false);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Review the changes</DialogTitle>
            <DialogDescription>
              Saved to the draft as one revision. Nothing is published.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-3 overflow-auto text-xs">
            {[...(review?.changes ?? [])]
              // The author's own files first.
              .sort((a, b) => Number(!a.before) - Number(!b.before))
              .map((change) => (
                <Change key={change.path} change={change} />
              ))}
          </div>
          <div className="flex justify-end gap-2 pt-4">
            <Button
              variant="outline"
              disabled={apply.isPending}
              onClick={() => setReviewing(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={apply.isPending}
              onClick={() => review && apply.mutate(review)}
            >
              Save to draft
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function TagForm({
  saved,
  connected,
  pending,
  onAllowEditing,
  onReview,
  onCancel,
}: {
  saved: GoogleTagSettings | null;
  connected: boolean;
  pending: boolean;
  onAllowEditing: () => void;
  onReview: (settings: GoogleTagSettings) => void;
  onCancel: (() => void) | null;
}) {
  const [draft, setDraft] = useState<GoogleTagSettings>(
    saved ?? { id: "", askFirst: true, ads: false, ...DEFAULT_GOOGLE_TAG_TEXTS },
  );
  const [problem, setProblem] = useState<string | null>(null);
  const set = (next: Partial<GoogleTagSettings>) =>
    setDraft((now) => ({ ...now, ...next }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = googleTagSettingsSchema.safeParse(draft);
    setProblem(read.success ? null : read.error.issues[0]!.message);
    if (read.success) onReview(read.data);
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      {connected ? (
        <Streams
          chosen={draft.id}
          onChoose={(id) => set({ id })}
          onAllowEditing={onAllowEditing}
        />
      ) : null}
      <div className="space-y-2">
        <Label htmlFor="google-tag-id">Measurement or container ID</Label>
        <Input
          id="google-tag-id"
          autoComplete="off"
          placeholder="G-… or GTM-…"
          value={draft.id}
          onChange={(event) => set({ id: event.target.value })}
        />
      </div>
      {/* The switch's hidden checkbox is placed within this. */}
      <div className="relative flex items-center gap-2">
        <Switch
          id="google-tag-ask"
          checked={draft.askFirst}
          onCheckedChange={(askFirst) => set({ askFirst })}
        />
        <Label htmlFor="google-tag-ask">Ask visitors before measuring</Label>
      </div>
      {draft.askFirst ? (
        <>
          <div className="relative flex items-center gap-2">
            <Switch
              id="google-tag-ads"
              checked={draft.ads}
              onCheckedChange={(ads) => {
                const [from, to] = ads
                  ? [DEFAULT_GOOGLE_TAG_TEXTS.message, GOOGLE_ADS_QUESTION]
                  : [GOOGLE_ADS_QUESTION, DEFAULT_GOOGLE_TAG_TEXTS.message];
                // A question of the administrator's own is left as it is.
                set({
                  ads,
                  ...(draft.message === from ? { message: to } : {}),
                });
              }}
            />
            <Label htmlFor="google-tag-ads">Also measure Google Ads</Label>
          </div>
          {draft.ads ? (
            <p className="text-muted-foreground">
              The question must say that ads are measured too. Visitors are
              asked again whenever it changes.
            </p>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="google-tag-message">Question</Label>
            <Textarea
              id="google-tag-message"
              rows={2}
              value={draft.message}
              onChange={(event) => set({ message: event.target.value })}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="google-tag-accept">Accept button</Label>
              <Input
                id="google-tag-accept"
                value={draft.accept}
                onChange={(event) => set({ accept: event.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="google-tag-decline">Decline button</Label>
              <Input
                id="google-tag-decline"
                value={draft.decline}
                onChange={(event) => set({ decline: event.target.value })}
              />
            </div>
          </div>
          <p className="text-muted-foreground">
            Give a link the attribute <code>data-consent-settings</code> to let
            visitors change their answer.
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">
          Many countries require consent. Turn this off only when another tool
          asks for it.
        </p>
      )}
      {problem ? (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          Review changes
        </Button>
        {onCancel ? (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** The connected account's web streams, and a new one for the site. */
function Streams({
  chosen,
  onChoose,
  onAllowEditing,
}: {
  chosen: string;
  onChoose: (id: string) => void;
  onAllowEditing: () => void;
}) {
  const client = useQueryClient();
  const query = useQuery(googleTagQueries.streams());
  const [account, setAccount] = useState("");
  const shop = useQuery(currencyQueries.store()).data?.data.supportedCurrencies;
  const available = useQuery(currencyQueries.available()).data;
  const [picked, setPicked] = useState<string | null>(null);
  // The shop's own currency, until another one is picked.
  const currency =
    picked ??
    shop?.find(({ isDefault }) => isDefault)?.code.toUpperCase() ??
    "";
  // The shop's currencies first, then every other one.
  const currencies = [
    ...new Map(
      [...(shop ?? []), ...(available?.success ? available.data : [])].map(
        ({ code, name }) => [code.toUpperCase(), name] as const,
      ),
    ),
  ];
  const [begun, setBegun] = useState<{
    account: string;
    property: string;
  } | null>(null);
  const create = useMutation({
    mutationFn: (from: string) =>
      createGoogleStream({
        data: {
          account: from,
          property: begun?.account === from ? begun.property : null,
          currency,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      }),
    onSuccess: (result, from) => {
      if (!result.success) {
        setBegun(null);
        toast.error(result.message);
        return;
      }
      if (result.data.id === null) {
        setBegun({ account: from, property: result.data.property });
        toast.error(
          "Google made the property but not its web stream. Create again to finish it.",
        );
        return;
      }
      setBegun(null);
      onChoose(result.data.id);
      if (result.data.pages) toast.success("Property created");
      else {
        toast.warning(
          "Property created. Turn on Enhanced measurement for its stream in Google Analytics, so every page is counted.",
        );
      }
      return client.invalidateQueries({
        queryKey: googleTagQueries.streams().queryKey,
      });
    },
    onError: () => toast.error("Google did not answer. Try again later."),
  });
  const result = query.data;
  if (query.isPending) {
    return <p className="text-muted-foreground">Reading Google Analytics…</p>;
  }
  if (!result?.success) {
    return (
      <p className="text-muted-foreground">
        {result?.message ?? "Google did not answer. Enter the ID instead."}
      </p>
    );
  }
  const { accounts, streams, more, canEdit, url } = result.data;
  const from = account || accounts[0]?.id;
  const known = streams.some(({ id }) => id === chosen);
  return (
    <div className="space-y-4">
      {streams.length > 0 ? (
        <div className="space-y-2">
          <Label htmlFor="google-tag-stream">Google Analytics property</Label>
          <Select
            value={known ? chosen : ""}
            onValueChange={onChoose}
          >
            <SelectTrigger id="google-tag-stream">
              <SelectValue placeholder="Choose a property" />
            </SelectTrigger>
            <SelectContent>
              {streams.map(({ id, name, url: address }) => (
                <SelectItem key={id} value={id}>
                  {[name, address, id].filter(Boolean).join(" · ")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {more ? (
            <p className="text-muted-foreground">
              Not every property is listed. Enter the ID of another one.
            </p>
          ) : null}
        </div>
      ) : null}
      {known ? null : accounts.length === 0 ? (
        <p>
          No Google Analytics account yet.{" "}
          <a
            href="https://analytics.google.com/analytics/web/provision/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            Create one at Google
          </a>
          , then come back.
        </p>
      ) : !canEdit ? (
        <Button type="button" variant="outline" onClick={onAllowEditing}>
          Allow creating a property
        </Button>
      ) : !url ? (
        <p className="text-muted-foreground">
          To create a property, give the site a domain first.
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          {accounts.length > 1 ? (
            <div className="min-w-48 flex-1 space-y-2">
              <Label htmlFor="google-tag-account">Account</Label>
              <Select value={from} onValueChange={setAccount}>
                <SelectTrigger id="google-tag-account">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map(({ id, name }) => (
                    <SelectItem key={id} value={id}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="min-w-48 flex-1 space-y-2">
            <Label htmlFor="google-tag-currency">Currency</Label>
            <Select value={currency} onValueChange={setPicked}>
              <SelectTrigger id="google-tag-currency">
                <SelectValue placeholder="Choose a currency" />
              </SelectTrigger>
              <SelectContent>
                {currencies.map(([code, name]) => (
                  <SelectItem key={code} value={code}>
                    {`${code} · ${name}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={create.isPending || !from || !currency}
            onClick={() => from && create.mutate(from)}
          >
            Create a property
          </Button>
        </div>
      )}
    </div>
  );
}

/** The events the site sends, and which of them are goals. */
function Events({
  id,
  events,
  connected,
}: {
  id: string;
  events: readonly string[];
  connected: boolean;
}) {
  const client = useQueryClient();
  const measured = connected && id.startsWith("G-") && events.length > 0;
  const query = useQuery({
    ...googleTagQueries.keyEvents(id),
    enabled: measured,
  });
  const mark = useMutation({
    mutationFn: (event: string) => markKeyEvent({ data: { id, event } }),
    onSuccess: (result) => {
      if (result.success) {
        client.setQueryData(googleTagQueries.keyEvents(id).queryKey, result);
      } else toast.error(result.message);
    },
    onError: () => toast.error("Google did not answer. Try again later."),
  });
  const keys = query.data?.success ? query.data.data : null;
  return (
    <div className="space-y-2">
      <h3 className="font-medium">Events</h3>
      {events.length === 0 ? null : (
        <ul className="space-y-1">
          {events.map((event) => {
            const isKey = keys?.includes(event) ?? false;
            const label = isKey
              ? `${event} is a key event`
              : `Mark ${event} as a key event`;
            return (
              <li key={event} className="flex items-center gap-2">
                <code>{event}</code>
                {keys ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={label}
                    title={label}
                    disabled={isKey || mark.isPending}
                    onClick={() => mark.mutate(event)}
                  >
                    <Star className={cn("size-4", isKey && "fill-current")} />
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-muted-foreground">
        Page views are counted by themselves. To count a click, select the
        button or link in the editor and fill in &quot;Track click as&quot;. For
        an order, call <code>trackEvent</code> from{" "}
        <code>src/google-tag.ts</code> once it is paid.
      </p>
    </div>
  );
}

const CONTEXT = 3;

/** The changed lines with a few around them; null marks lines left out. */
function near(rows: readonly LineDiffRow[]): (LineDiffRow | null)[] {
  const shown: (LineDiffRow | null)[] = [];
  rows.forEach((row, index) => {
    const isNear = rows
      .slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1)
      .some(({ kind }) => kind !== "same");
    if (isNear) shown.push(row);
    else if (shown.length === 0 || shown.at(-1) !== null) shown.push(null);
  });
  return shown;
}

/** Compared without the lines both begin and end with, however long. */
function changedLines(before: string, after: string): LineDiffRow[] | null {
  const a = before.split("\n");
  const b = after.split("\n");
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < most - head && a.at(-1 - tail) === b.at(-1 - tail)) tail += 1;
  head = Math.max(0, head - CONTEXT - 1);
  tail = Math.max(0, tail - CONTEXT - 1);
  const part = (lines: string[]) =>
    lines.slice(head, lines.length - tail).join("\n");
  return diffLines(part(a), part(b));
}

function Change({ change }: { change: GoogleTagChange }) {
  const { path, before, after } = change;
  const rows = changedLines(before ?? "", after ?? "");
  const what =
    before === null ? "new file" : after === null ? "removed" : "changed";
  return (
    <details open={what === "changed"} className="rounded-md border">
      <summary className="cursor-pointer px-3 py-2 font-medium">
        {path} <span className="text-muted-foreground">({what})</span>
      </summary>
      <div className="overflow-auto border-t py-2 font-mono">
        {rows ? (
          near(rows).map((row, index) =>
            row === null ? (
              <div key={index} className="text-muted-foreground px-2">
                …
              </div>
            ) : (
              <div
                key={index}
                className={cn(
                  "px-2 whitespace-pre",
                  row.kind === "added" &&
                    "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                  row.kind === "removed" &&
                    "bg-red-500/10 text-red-700 dark:text-red-300",
                )}
              >
                {row.kind === "added"
                  ? "+ "
                  : row.kind === "removed"
                    ? "- "
                    : "  "}
                {row.text}
              </div>
            ),
          )
        ) : (
          <p className="px-3">This file is too long to compare here.</p>
        )}
      </div>
    </details>
  );
}
