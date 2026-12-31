import { z } from "zod";
import {
  ANALYTICS_ADMIN,
  googleAsk,
  type GoogleAsk,
} from "./google-insights.server";
import { GoogleAccessError, type GoogleClient } from "./google-oauth.server";
import type { GoogleStreams } from "./google-tag-settings";

/**
 * Google Analytics properties for the tag: the web streams there are, a new
 * one for the site, and which events count as key events.
 */

const PRODUCT = "Google Analytics";
const ADMIN_ALPHA = ANALYTICS_ADMIN.replace(/v1beta$/, "v1alpha");
/** Properties whose streams are read. */
const PROPERTIES_READ = 30;

const accountsSchema = z.object({
  accountSummaries: z
    .array(
      z.object({
        account: z.string(),
        displayName: z.string().default(""),
        propertySummaries: z
          .array(
            z.object({
              property: z.string(),
              displayName: z.string().default(""),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});
const streamSchema = z.object({
  name: z.string(),
  webStreamData: z
    .object({
      measurementId: z.string().optional(),
      defaultUri: z.string().optional(),
    })
    .optional(),
});
const streamsSchema = z.object({
  dataStreams: z.array(streamSchema).default([]),
});
const keyEventsSchema = z.object({
  keyEvents: z.array(z.object({ eventName: z.string() })).default([]),
});
const propertySchema = z.object({ name: z.string() });

type Access = { client: GoogleClient; refreshToken: string };
type Deps = { fetch?: typeof fetch };

const streamsOf = async (ask: GoogleAsk, property: string) =>
  (
    await ask(
      PRODUCT,
      `${ANALYTICS_ADMIN}/${property}/dataStreams?pageSize=200`,
      streamsSchema,
    )
  ).dataStreams;

async function read(ask: GoogleAsk): Promise<GoogleStreams> {
  const { accountSummaries } = await ask(
    PRODUCT,
    `${ANALYTICS_ADMIN}/accountSummaries?pageSize=200`,
    accountsSchema,
  );
  const properties = accountSummaries.flatMap((entry) =>
    entry.propertySummaries.map((property) => ({
      ...property,
      account: entry.account,
    })),
  );
  const listed = await Promise.all(
    properties
      .slice(0, PROPERTIES_READ)
      .map(async ({ property, displayName, account }) => ({
        property,
        displayName,
        account,
        streams: await streamsOf(ask, property),
      })),
  );
  return {
    accounts: accountSummaries.map(({ account, displayName }) => ({
      id: account,
      name: displayName || account,
    })),
    streams: listed.flatMap(({ property, displayName, streams }) =>
      streams.flatMap(({ webStreamData: web }) =>
        web?.measurementId
          ? [
              {
                id: web.measurementId,
                property,
                name: displayName || property,
                url: web.defaultUri ?? null,
              },
            ]
          : [],
      ),
    ),
    unfinished: listed
      .filter(({ streams }) => streams.length === 0)
      .map(({ property, displayName, account }) => ({
        property,
        name: displayName,
        account,
      })),
    more: properties.length > PROPERTIES_READ,
  };
}

export async function readGoogleStreams(
  access: Access,
  deps: Deps = {},
): Promise<GoogleStreams> {
  return read(await googleAsk(access, deps));
}

export type CreatedStream =
  /** `pages`: whether pages a router opens without loading are counted. */
  | { id: string; pages: boolean }
  /** The property is there and its stream is not: to be passed again. */
  | { id: null; property: string };

/** A property and its web stream for the site. */
export async function createGoogleStream(
  args: Access & {
    account: string;
    property: string | null;
    name: string;
    url: string;
    timeZone: string;
    currency: string;
  },
  deps: Deps = {},
): Promise<CreatedStream> {
  const ask = await googleAsk(args, deps);
  const { accounts, streams, unfinished } = await read(ask);
  if (!accounts.some(({ id }) => id === args.account)) {
    throw new GoogleAccessError(
      "The connected Google account has no such Analytics account.",
    );
  }
  const same = streams.find(
    ({ url }) => url && hostOf(url) === hostOf(args.url),
  );
  if (same) {
    throw new GoogleAccessError(
      `${same.name} already has a stream for this site. Use ${same.id}.`,
    );
  }
  if (
    args.property &&
    !unfinished.some(
      ({ property, account }) =>
        property === args.property && account === args.account,
    )
  ) {
    throw new GoogleAccessError(
      "The property begun before is not there any more. Try again.",
    );
  }
  const property =
    args.property ??
    (
      await ask(PRODUCT, `${ANALYTICS_ADMIN}/properties`, propertySchema, {
        parent: args.account,
        displayName: args.name,
        timeZone: args.timeZone,
        currencyCode: args.currency,
      })
    ).name;
  let stream: z.infer<typeof streamSchema>;
  try {
    stream = await ask(
      PRODUCT,
      `${ANALYTICS_ADMIN}/${property}/dataStreams`,
      streamSchema,
      {
        type: "WEB_DATA_STREAM",
        displayName: args.name,
        webStreamData: { defaultUri: args.url },
      },
    );
  } catch {
    return { id: null, property };
  }
  const id = stream.webStreamData?.measurementId;
  if (!id) throw new Error("answered without a measurement ID");
  try {
    await ask(
      PRODUCT,
      `${ADMIN_ALPHA}/${stream.name}/enhancedMeasurementSettings?updateMask=stream_enabled,page_changes_enabled`,
      z.unknown(),
      { streamEnabled: true, pageChangesEnabled: true },
      "PATCH",
    );
    return { id, pages: true };
  } catch {
    return { id, pages: false };
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
};

async function propertyOf(ask: GoogleAsk, id: string): Promise<string> {
  const found = (await read(ask)).streams.find((stream) => stream.id === id);
  if (!found) {
    throw new GoogleAccessError(
      `The connected account has no property with ${id}.`,
    );
  }
  return found.property;
}

const keyEventsOf = async (ask: GoogleAsk, property: string) =>
  (
    await ask(
      PRODUCT,
      `${ANALYTICS_ADMIN}/${property}/keyEvents?pageSize=200`,
      keyEventsSchema,
    )
  ).keyEvents.map(({ eventName }) => eventName);

export async function readKeyEvents(
  args: Access & { id: string },
  deps: Deps = {},
): Promise<string[]> {
  const ask = await googleAsk(args, deps);
  return keyEventsOf(ask, await propertyOf(ask, args.id));
}

export async function addKeyEvent(
  args: Access & { id: string; event: string },
  deps: Deps = {},
): Promise<string[]> {
  const ask = await googleAsk(args, deps);
  const property = await propertyOf(ask, args.id);
  const now = await keyEventsOf(ask, property);
  if (now.includes(args.event)) return now;
  await ask(PRODUCT, `${ANALYTICS_ADMIN}/${property}/keyEvents`, z.unknown(), {
    eventName: args.event,
    countingMethod: "ONCE_PER_EVENT",
  });
  return [...now, args.event];
}

/**
 * Offers the property's key events to a Google Ads account. Without audiences:
 * measuring an ad does not need a visitor to be followed by more of them.
 */
export async function linkGoogleAds(
  args: Access & { property: string; customerId: string },
  deps: Deps = {},
): Promise<void> {
  const ask = await googleAsk(args, deps);
  const links = `${ANALYTICS_ADMIN}/${args.property}/googleAdsLinks`;
  const { googleAdsLinks } = await ask(
    PRODUCT,
    `${links}?pageSize=200`,
    z.object({
      googleAdsLinks: z
        .array(z.object({ customerId: z.string() }))
        .default([]),
    }),
  );
  if (googleAdsLinks.some(({ customerId }) => customerId === args.customerId)) {
    return;
  }
  await ask(PRODUCT, links, z.unknown(), {
    customerId: args.customerId,
    adsPersonalizationEnabled: false,
  });
}
