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

/**
 * A property and its web stream for the site. One of the same name without a
 * stream is an earlier attempt that stopped half way, and is finished.
 */
export async function createGoogleStream(
  args: Access & {
    account: string;
    name: string;
    url: string;
    timeZone: string;
    currency: string;
  },
  deps: Deps = {},
): Promise<{ id: string }> {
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
  const property =
    unfinished.find(
      ({ name, account }) => name === args.name && account === args.account,
    )?.property ??
    (
      await ask(PRODUCT, `${ANALYTICS_ADMIN}/properties`, propertySchema, {
        parent: args.account,
        displayName: args.name,
        timeZone: args.timeZone,
        currencyCode: args.currency,
      })
    ).name;
  const stream = await ask(
    PRODUCT,
    `${ANALYTICS_ADMIN}/${property}/dataStreams`,
    streamSchema,
    {
      type: "WEB_DATA_STREAM",
      displayName: args.name,
      webStreamData: { defaultUri: args.url },
    },
  );
  const id = stream.webStreamData?.measurementId;
  if (!id) throw new Error("answered without a measurement ID");
  try {
    // Pages a router opens without loading are counted by this setting.
    await ask(
      PRODUCT,
      `${ADMIN_ALPHA}/${stream.name}/enhancedMeasurementSettings?updateMask=streamEnabled,pageChangesEnabled`,
      z.unknown(),
      { streamEnabled: true, pageChangesEnabled: true },
      "PATCH",
    );
  } catch {
    // The stream works without it; it can be turned on in Google Analytics.
  }
  return { id };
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
