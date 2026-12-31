import { z } from "zod";

/** The Google tag's settings and what Marketing > Google says of it. Client-safe. */

/** The one file Morph writes into a Theme for it. */
export const GOOGLE_TAG_PATH = "src/google-tag.ts";

/** Marks an element whose click is an event of that name. */
export const CLICK_EVENT_ATTRIBUTE = "data-ga-event";

export const googleTagSettingsSchema = z.object({
  /** A GA4 stream's id, or a Tag Manager container's: one, never both. */
  id: z
    .string()
    .trim()
    .toUpperCase()
    .regex(
      /^(?:G-[A-Z0-9]{4,20}|GTM-[A-Z0-9]{4,12})$/,
      "Use a measurement ID (G-…) or a container ID (GTM-…)",
    ),
  /** Off: the site asks in some other way, or does not have to. */
  askFirst: z.boolean(),
  /** Also ties a visit to the ad it came from, for those who agree. */
  ads: z.boolean().default(false),
  message: z.string().trim().min(1, "Enter the question").max(400),
  accept: z.string().trim().min(1, "Enter the button's text").max(40),
  decline: z.string().trim().min(1, "Enter the button's text").max(40),
});
export type GoogleTagSettings = z.infer<typeof googleTagSettingsSchema>;

export const DEFAULT_GOOGLE_TAG_TEXTS = {
  message: "We use Google Analytics to see which pages are useful. Is that OK?",
  accept: "Accept",
  decline: "Decline",
} as const;
/** The question once ads are measured too. */
export const GOOGLE_ADS_QUESTION =
  "We use Google Analytics and Google Ads to see which pages and ads are useful. Is that OK?";

export type GoogleTagChange = Readonly<{
  path: string;
  /** Null for a file that is new. */
  before: string | null;
  /** Null for a file that is removed. */
  after: string | null;
}>;

export type GoogleTagState = Readonly<{
  /** The tag Morph wrote. */
  installed: GoogleTagSettings | null;
  /** The file was changed so its settings cannot be read. */
  edited: boolean;
  /** A tag that is there already, and where. */
  others: readonly Readonly<{
    path: string;
    line: number;
    id: string | null;
  }>[];
  /** Files that limit what a page may load. */
  policies: readonly string[];
  /** The events the source names, by click or by code. */
  events: readonly string[];
  /** Code too large to be read here, which could hold a tag of its own. */
  unread: readonly string[];
}>;

/** Null settings take the tag out. */
export const planGoogleTagInputSchema = z.object({
  settings: googleTagSettingsSchema.nullable(),
});
export const applyGoogleTagInputSchema = planGoogleTagInputSchema.extend({
  /** The source the shown changes were made from. */
  themeId: z.string().min(1).max(128),
  expectedSourceGeneration: z.number().int().nonnegative(),
});

export type GoogleTagPlanAnswer = Readonly<{
  themeId: string;
  sourceGeneration: number;
  changes: readonly GoogleTagChange[];
}>;

export type GoogleStreams = Readonly<{
  accounts: readonly Readonly<{ id: string; name: string }>[];
  streams: readonly Readonly<{
    id: string;
    property: string;
    name: string;
    url: string | null;
  }>[];
  /** Properties without any stream. */
  unfinished: readonly Readonly<{
    property: string;
    name: string;
    account: string;
  }>[];
  /** There are more properties than were read. */
  more: boolean;
}>;

export type GoogleStreamsAnswer = Pick<
  GoogleStreams,
  "accounts" | "streams" | "more"
> &
  Readonly<{
    /** Whether the connected account let Morph create and change. */
    canEdit: boolean;
    /** The site's address, which a new stream needs. */
    url: string | null;
  }>;

export const createGoogleStreamInputSchema = z.object({
  account: z.string().regex(/^accounts\/\d+$/),
  /** The one an attempt that stopped half way made. */
  property: z
    .string()
    .regex(/^properties\/\d+$/)
    .nullable(),
  timeZone: z.string().min(1).max(64),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Use a three-letter currency, such as USD"),
});

export const googleEventNameSchema = z
  .string()
  .regex(/^[A-Za-z]\w{0,39}$/, "Use letters, digits and _, a letter first");

export const keyEventsInputSchema = z.object({
  id: z.string().regex(/^G-[A-Z0-9]{4,20}$/),
});
export const markKeyEventInputSchema = keyEventsInputSchema.extend({
  event: googleEventNameSchema,
});

/** What someone types as an event's name, as Google takes it. */
export const asEventName = (text: string): string =>
  text
    .trim()
    .replace(/\W+/g, "_")
    .replace(/^[^A-Za-z]+|_+$/g, "")
    .slice(0, 40);
