import {
  createCampaignInputSchema,
  youtubeId,
  type AdKeyword,
  type AdType,
  type CreateCampaignInput,
} from "@/lib/google-ads/google-ads";
import type { CutPicture } from "./ad-picture-field";

/** What the form holds, whatever the type; only the type's part is sent. */
export type CampaignDraft = {
  type: AdType;
  name: string;
  dailyBudget: string;
  bidding: "clicks" | "conversions";
  url: string;
  places: { id: string; name: string }[];
  languages: string[];
  euPolitical: "" | "yes" | "no";
  keywords: string;
  negatives: string;
  headlines: string;
  longHeadline: string;
  descriptions: string;
  businessName: string;
  pictures: CutPicture[];
  logo: CutPicture[];
  video: string;
  themes: string;
  merchantId: string;
};

export const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** As Google Ads writes them: [exact], "phrase", and broad without marks. */
export function keywordsOf(text: string): AdKeyword[] {
  return linesOf(text).map((line) => {
    const exact = /^\[(.+)\]$/.exec(line);
    if (exact) return { text: exact[1]!.trim(), match: "EXACT" };
    const phrase = /^["“](.+)["”]$/.exec(line);
    if (phrase) return { text: phrase[1]!.trim(), match: "PHRASE" };
    return { text: line, match: "BROAD" };
  });
}

export const writtenKeyword = ({ text, match }: AdKeyword): string =>
  match === "EXACT" ? `[${text}]` : match === "PHRASE" ? `"${text}"` : text;

export function readDraft(
  draft: CampaignDraft,
  sent: { operation: string; customerId: string },
): { input: CreateCampaignInput } | { problem: string } {
  const video = draft.video.trim();
  if (video && !youtubeId(video)) return { problem: "Use a YouTube address" };
  const cuts = (shape: "landscape" | "square") =>
    draft.pictures.flatMap((picture) => picture.cuts[shape] ?? []);
  const read = createCampaignInputSchema.safeParse({
    ...sent,
    type: draft.type,
    name: draft.name,
    dailyBudget: draft.dailyBudget.trim()
      ? Number(draft.dailyBudget)
      : undefined,
    bidding: draft.bidding,
    url: draft.url.trim(),
    locations: draft.places.map(({ id }) => id),
    languages: draft.languages,
    euPolitical: draft.euPolitical ? draft.euPolitical === "yes" : undefined,
    keywords: keywordsOf(draft.keywords),
    negatives: keywordsOf(draft.negatives),
    headlines: linesOf(draft.headlines),
    longHeadline: draft.longHeadline,
    descriptions: linesOf(draft.descriptions),
    businessName: draft.businessName,
    pictures: {
      landscape: cuts("landscape"),
      square: cuts("square"),
      logo: draft.logo[0]?.cuts.logo ?? null,
    },
    video: video ? youtubeId(video) : null,
    themes: linesOf(draft.themes),
    merchantId: draft.merchantId,
  });
  return read.success
    ? { input: read.data }
    : { problem: read.error.issues[0]!.message };
}
