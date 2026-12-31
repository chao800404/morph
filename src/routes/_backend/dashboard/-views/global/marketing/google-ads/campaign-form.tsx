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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  AD_LANGUAGES,
  AD_TYPES,
  adTextWidth,
  formatMicros,
  MONTH_OF_BUDGETS,
  toMicros,
  type AdsAccount,
  type AdType,
} from "@/lib/google-ads/google-ads";
import {
  createAdsCampaign,
  findAdsPlaces,
  getKeywordIdeas,
} from "@/server/settings/google-ads.serverFn";
import { useMutation } from "@tanstack/react-query";
import { Lightbulb, Search, X } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { AdPictureField } from "./ad-picture-field";
import {
  keywordsOf,
  linesOf,
  readDraft,
  type CampaignDraft,
} from "./campaign-draft";

export const AD_TYPE_NAMES: Record<AdType, { name: string; about: string }> = {
  SEARCH: { name: "Search", about: "Text beside Google's search results" },
  DISPLAY: { name: "Display", about: "Pictures on other sites and apps" },
  DEMAND_GEN: {
    name: "Demand Gen",
    about: "Pictures or a video on YouTube, Discover and Gmail",
  },
  PERFORMANCE_MAX: {
    name: "Performance Max",
    about: "Google chooses among all of its places",
  },
  SHOPPING: {
    name: "Shopping",
    about: "Products with price and picture, from Merchant Center",
  },
};

/** A new campaign. It is made paused, so sending this spends nothing. */
export function CampaignForm({
  account,
  siteUrl,
  merchantId,
  onDone,
}: {
  account: AdsAccount;
  siteUrl: string | null;
  merchantId: string | null;
  /** `made` is the campaign's name, or null when it was given up. */
  onDone: (made: string | null) => void;
}) {
  // Kept until it is made, so sending it again cannot make a second one.
  const [operation] = useState(() => crypto.randomUUID());
  const [problem, setProblem] = useState<string | null>(null);
  const [draft, setDraft] = useState<CampaignDraft>({
    type: "SEARCH",
    name: "",
    dailyBudget: "",
    bidding: "clicks",
    url: siteUrl ?? "",
    places: [],
    languages: [],
    euPolitical: "",
    keywords: "",
    negatives: "",
    headlines: "",
    longHeadline: "",
    descriptions: "",
    businessName: "",
    pictures: [],
    logo: [],
    video: "",
    themes: "",
    merchantId: merchantId ?? "",
  });
  const set = (next: Partial<CampaignDraft>) =>
    setDraft((now) => ({ ...now, ...next }));
  const create = useMutation({
    mutationFn: createAdsCampaign,
    onSuccess: (result) => {
      if (result.success) onDone(result.data.name);
      else setProblem(result.message);
    },
    onError: () =>
      setProblem("Could not send it. Send it again: it cannot be made twice."),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = readDraft(draft, {
      operation,
      customerId: account.customerId,
    });
    setProblem("problem" in read ? read.problem : null);
    if ("input" in read) create.mutate({ data: read.input });
  };
  const { type } = draft;
  const is = (...types: AdType[]) => types.includes(type);
  const headline = type === "DEMAND_GEN" ? 40 : 30;
  const budget = Number(draft.dailyBudget);
  return (
    <Card>
      <CardHeader>
        <CardTitle>New campaign</CardTitle>
        <CardDescription>
          Made paused in Google Ads. It spends nothing until you turn it on.
        </CardDescription>
      </CardHeader>
      <CardContent className="pt-6">
        <form onSubmit={submit} className="space-y-6 text-sm">
          <Field id="ads-type" label="Type" hint={AD_TYPE_NAMES[type].about}>
            <Select
              value={type}
              onValueChange={(next) => set({ type: next as AdType })}
            >
              <SelectTrigger id="ads-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AD_TYPES.map((one) => (
                  <SelectItem key={one} value={one}>
                    {AD_TYPE_NAMES[one].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {type === "SHOPPING" ? (
            <p role="note">
              Google shows products only from a site where they can be bought,
              and suspends accounts that have no checkout. Send the products
              first, and link Merchant Center to this Google Ads account.
            </p>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="ads-name" label="Name">
              <Input
                id="ads-name"
                value={draft.name}
                onChange={(event) => set({ name: event.target.value })}
              />
            </Field>
            <Field
              id="ads-budget"
              label={`Daily budget (${account.currency})`}
              hint={
                budget > 0
                  ? `A day can cost up to twice as much; a month at most ${formatMicros(Number(toMicros(budget)) * MONTH_OF_BUDGETS, account.currency)}.`
                  : undefined
              }
            >
              <Input
                id="ads-budget"
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                value={draft.dailyBudget}
                onChange={(event) => set({ dailyBudget: event.target.value })}
              />
            </Field>
          </div>
          <Places value={draft.places} onChange={(places) => set({ places })} />
          {type === "SEARCH" ? null : (
            <fieldset className="space-y-2">
              <legend className="font-medium">Languages</legend>
              <div className="flex flex-wrap gap-2">
                {AD_LANGUAGES.map(({ id, name }) => {
                  const on = draft.languages.includes(id);
                  return (
                    <Button
                      key={id}
                      type="button"
                      size="sm"
                      variant={on ? "secondary" : "outline"}
                      aria-pressed={on}
                      onClick={() =>
                        set({
                          languages: on
                            ? draft.languages.filter((one) => one !== id)
                            : [...draft.languages, id],
                        })
                      }
                    >
                      {name}
                    </Button>
                  );
                })}
              </div>
              <p className="text-muted-foreground">None is every language.</p>
            </fieldset>
          )}
          {is("SEARCH", "DISPLAY", "DEMAND_GEN") ? (
            <Field
              id="ads-bidding"
              label="Aim for"
              hint={
                draft.bidding === "conversions"
                  ? "Needs a conversion that is counted, or Google has nothing to aim for."
                  : undefined
              }
            >
              <Select
                value={draft.bidding}
                onValueChange={(next) =>
                  set({ bidding: next as CampaignDraft["bidding"] })
                }
              >
                <SelectTrigger id="ads-bidding">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="clicks">Clicks</SelectItem>
                  <SelectItem value="conversions">Conversions</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          {type === "PERFORMANCE_MAX" ? (
            <p className="text-muted-foreground">
              Aims for conversions, so it needs one that is counted.
            </p>
          ) : null}
          {type === "SHOPPING" ? (
            <Field id="ads-merchant" label="Merchant Center ID">
              <Input
                id="ads-merchant"
                inputMode="numeric"
                value={draft.merchantId}
                onChange={(event) =>
                  set({ merchantId: event.target.value.trim() })
                }
              />
            </Field>
          ) : (
            <>
              <Field id="ads-url" label="Page the ad opens">
                <Input
                  id="ads-url"
                  placeholder="https://"
                  value={draft.url}
                  onChange={(event) => set({ url: event.target.value })}
                />
              </Field>
              {is("SEARCH", "DISPLAY") ? (
                <Lines
                  id="ads-keywords"
                  label="Keywords"
                  hint={
                    'One a line. [exact], "phrase", or without marks for anything related.'
                  }
                  value={draft.keywords}
                  onChange={(keywords) => set({ keywords })}
                />
              ) : null}
              {type === "SEARCH" ? (
                <>
                  <Ideas
                    account={account}
                    draft={draft}
                    onAdd={(text) =>
                      setDraft((now) => ({
                        ...now,
                        keywords: [...linesOf(now.keywords), text].join("\n"),
                      }))
                    }
                  />
                  <Lines
                    id="ads-negatives"
                    label="Never show for"
                    hint="One a line, such as free or tutorial."
                    value={draft.negatives}
                    onChange={(negatives) => set({ negatives })}
                  />
                </>
              ) : null}
              <Lines
                id="ads-headlines"
                label="Headlines"
                hint={`One a line, ${is("SEARCH", "PERFORMANCE_MAX") ? "3 to 15" : "1 to 5"}.`}
                limit={headline}
                value={draft.headlines}
                onChange={(headlines) => set({ headlines })}
              />
              {type !== "SEARCH" ? (
                <Lines
                  id="ads-long-headline"
                  label="Long headline"
                  limit={90}
                  rows={2}
                  value={draft.longHeadline}
                  onChange={(longHeadline) => set({ longHeadline })}
                />
              ) : null}
              <Lines
                id="ads-descriptions"
                label="Descriptions"
                hint={`One a line, ${type === "SEARCH" ? "2 to 4" : type === "PERFORMANCE_MAX" ? "2 to 5" : "1 to 5"}.`}
                limit={90}
                value={draft.descriptions}
                onChange={(descriptions) => set({ descriptions })}
              />
              {type !== "SEARCH" ? (
                <>
                  <Lines
                    id="ads-business"
                    label="Business name"
                    limit={25}
                    rows={1}
                    value={draft.businessName}
                    onChange={(businessName) => set({ businessName })}
                  />
                  <AdPictureField
                    label="Pictures"
                    shapes={["landscape", "square"]}
                    most={5}
                    value={draft.pictures}
                    onChange={(pictures) => set({ pictures })}
                  />
                  <AdPictureField
                    label="Logo"
                    shapes={["logo"]}
                    most={1}
                    value={draft.logo}
                    onChange={(logo) => set({ logo })}
                  />
                </>
              ) : null}
              {is("DEMAND_GEN", "PERFORMANCE_MAX") ? (
                <Field
                  id="ads-video"
                  label="YouTube video"
                  hint={
                    type === "DEMAND_GEN"
                      ? "Optional. With one, the ad is the video and not the pictures."
                      : "Optional."
                  }
                >
                  <Input
                    id="ads-video"
                    placeholder="https://www.youtube.com/watch?v=…"
                    value={draft.video}
                    onChange={(event) => set({ video: event.target.value })}
                  />
                </Field>
              ) : null}
              {type === "PERFORMANCE_MAX" ? (
                <Lines
                  id="ads-themes"
                  label="What your customers search for"
                  hint="Optional, one a line."
                  value={draft.themes}
                  onChange={(themes) => set({ themes })}
                />
              ) : null}
            </>
          )}
          <Field
            id="ads-eu"
            label="Are these political ads for the European Union?"
            hint="Google requires every advertiser to declare this."
          >
            <Select
              value={draft.euPolitical}
              onValueChange={(next) =>
                set({ euPolitical: next as CampaignDraft["euPolitical"] })
              }
            >
              <SelectTrigger id="ads-eu">
                <SelectValue placeholder="Choose" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="no">No</SelectItem>
                <SelectItem value="yes">Yes</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {problem ? (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? "Creating…" : "Create paused"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={create.isPending}
              onClick={() => onDone(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** Lines of text, saying which are too long as Google counts them. */
function Lines({
  id,
  label,
  hint,
  limit,
  rows = 4,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  limit?: number;
  rows?: number;
  value: string;
  onChange: (next: string) => void;
}) {
  const over = limit
    ? linesOf(value).filter((line) => adTextWidth(line) > limit)
    : [];
  return (
    <Field
      id={id}
      label={label}
      hint={[
        hint,
        limit
          ? `At most ${limit} characters each; full-width ones count as two.`
          : null,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Textarea
        id={id}
        rows={rows}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {over.map((line) => (
        <p key={line} className="text-destructive">
          {`${adTextWidth(line)}/${limit}: ${line}`}
        </p>
      ))}
    </Field>
  );
}

function Places({
  value,
  onChange,
}: {
  value: CampaignDraft["places"];
  onChange: (next: CampaignDraft["places"]) => void;
}) {
  const [text, setText] = useState("");
  const find = useMutation({
    mutationFn: (asked: string) => findAdsPlaces({ data: { text: asked } }),
    onError: () => toast.error("Google did not answer. Try again later."),
  });
  const found = find.data?.success ? find.data.data : [];
  const search = () => {
    if (text.trim().length > 1) find.mutate(text.trim());
  };
  return (
    <div className="space-y-2">
      <Label htmlFor="ads-places">Show the ads in</Label>
      {value.length ? (
        <ul className="flex flex-wrap gap-2">
          {value.map(({ id, name }) => (
            <li key={id}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label={`Remove ${name}`}
                title="Remove"
                onClick={() => onChange(value.filter((one) => one.id !== id))}
              >
                {name}
                <X className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Input
          id="ads-places"
          placeholder="A country, region or city"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Enter looks for the place and does not send the form.
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            search();
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label="Find places"
          title="Find places"
          disabled={find.isPending}
          onClick={search}
        >
          <Search className="size-4" />
        </Button>
      </div>
      {find.data && !find.data.success ? (
        <p role="alert" className="text-destructive">
          {find.data.message}
        </p>
      ) : null}
      {find.data?.success && found.length === 0 ? (
        <p className="text-muted-foreground">No such place.</p>
      ) : null}
      <ul className="flex flex-wrap gap-2">
        {found
          .filter(({ id }) => !value.some((one) => one.id === id))
          .map(({ id, name, kind }) => (
            <li key={id}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onChange([...value, { id, name }])}
              >
                {`${name} · ${kind}`}
              </Button>
            </li>
          ))}
      </ul>
    </div>
  );
}

function Ideas({
  account,
  draft,
  onAdd,
}: {
  account: AdsAccount;
  draft: CampaignDraft;
  onAdd: (text: string) => void;
}) {
  const ideas = useMutation({
    mutationFn: (seeds: string[]) =>
      getKeywordIdeas({
        data: {
          customerId: account.customerId,
          seeds,
          locations: draft.places.map(({ id }) => id).slice(0, 10),
          language: null,
        },
      }),
    onError: () => toast.error("Google did not answer. Try again later."),
  });
  const written = keywordsOf(draft.keywords).map(({ text }) => text);
  const found = ideas.data?.success ? ideas.data.data : [];
  const money = (micros: number | null) =>
    micros === null ? null : formatMicros(micros, account.currency);
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        disabled={written.length === 0 || ideas.isPending}
        onClick={() => ideas.mutate(written.slice(0, 10))}
      >
        <Lightbulb className="size-4" />
        Ideas from these keywords
      </Button>
      {ideas.data && !ideas.data.success ? (
        <p role="alert" className="text-muted-foreground">
          {ideas.data.message}
        </p>
      ) : null}
      <ul className="flex flex-wrap gap-2">
        {found
          .filter(({ text }) => !written.includes(text))
          .map((idea) => {
            const [low, high] = [
              money(idea.lowBidMicros),
              money(idea.highBidMicros),
            ];
            return (
              <li key={idea.text}>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  title={low && high ? `${low} to ${high} a click` : undefined}
                  onClick={() => onAdd(idea.text)}
                >
                  {idea.monthlySearches === null
                    ? idea.text
                    : `${idea.text} · ${idea.monthlySearches.toLocaleString()} a month`}
                </Button>
              </li>
            );
          })}
      </ul>
    </div>
  );
}
