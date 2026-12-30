import { z } from "zod";
import {
  previousBillingPeriod,
  summarizeUsage,
  usageRowSchema,
  type CloudflareUsage,
  type UsagePeriod,
} from "./cloudflare-usage";

/**
 * Reads an account's usage and charges from Cloudflare, and keeps each result
 * for a few hours: Cloudflare updates the figures once a day, so a page that
 * is opened often asks no more often than that needs. Nothing runs while
 * nobody opens the page.
 */

const API = "https://api.cloudflare.com/client/v4";
const REQUEST_LIMIT_MS = 15_000;
const KEPT_SECONDS = 6 * 60 * 60;
/** A refresh within this long of the last answer gets that answer. */
const REFRESH_MIN_MS = 60_000;

export type CloudflareUsageErrorCode =
  | "TOKEN_REFUSED"
  | "ACCOUNT_NOT_COVERED"
  | "UNAVAILABLE";

export class CloudflareUsageError extends Error {
  constructor(
    readonly code: CloudflareUsageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CloudflareUsageError";
  }
}

type KeptAnswers = Pick<Cache, "match" | "put">;

export type CloudflareUsageDeps = {
  fetch?: typeof fetch;
  cache?: KeptAnswers | null;
  now?: () => Date;
};

const infoSchema = z.object({
  covered: z.boolean(),
  subscriptions: z.array(
    z.object({
      billing_cycle_anchor_timestamp: z.string(),
      end_timestamp: z.string().nullish(),
    }),
  ),
});

export async function readCloudflareUsage(
  args: {
    accountId: string;
    token: string;
    period: UsagePeriod;
    refresh: boolean;
  },
  deps: CloudflareUsageDeps = {},
): Promise<CloudflareUsage> {
  const now = deps.now ?? (() => new Date());
  const cache =
    deps.cache === undefined
      ? (caches as unknown as { default: KeptAnswers }).default
      : deps.cache;
  // Never sent anywhere: the cache is keyed by URL. A replaced token has
  // answers of its own, so a wrong one shows as soon as it is saved.
  const key = `https://cloudflare-usage.morph.internal/${args.accountId}/${args.period}/${await fingerprint(args.token)}`;
  const kept = await cache
    ?.match(key)
    .then((response) => response?.json() as Promise<CloudflareUsage> | undefined)
    .catch(() => undefined);
  if (
    kept &&
    (!args.refresh ||
      now().getTime() - Date.parse(kept.fetchedAt) < REFRESH_MIN_MS)
  ) {
    return kept;
  }

  const ask = <T>(path: string, schema: z.ZodType<T>) =>
    request(deps.fetch ?? fetch, args, path, schema);
  let range = "";
  if (args.period === "previous") {
    const info = await ask("billable-usage/info", infoSchema);
    const subscription =
      info.subscriptions.find((entry) => !entry.end_timestamp) ??
      info.subscriptions[0];
    if (!info.covered || !subscription) {
      throw new CloudflareUsageError(
        "ACCOUNT_NOT_COVERED",
        "Cloudflare reports no pay-as-you-go usage for this account.",
      );
    }
    const { from, to } = previousBillingPeriod(
      subscription.billing_cycle_anchor_timestamp,
      now(),
    );
    range = `?from=${from}&to=${to}`;
    const rows = await ask(`billable-usage${range}`, z.array(usageRowSchema));
    return keep(rows.filter((row) => row.ChargePeriodStart.slice(0, 10) < to));
  }
  return keep(await ask("billable-usage", z.array(usageRowSchema)));

  async function keep(rows: z.infer<typeof usageRowSchema>[]) {
    const usage: CloudflareUsage = {
      ...summarizeUsage(rows),
      period: args.period,
      fetchedAt: now().toISOString(),
    };
    await cache
      ?.put(
        key,
        new Response(JSON.stringify(usage), {
          headers: {
            "content-type": "application/json",
            "cache-control": `max-age=${KEPT_SECONDS}`,
          },
        }),
      )
      .catch(() => undefined);
    return usage;
  }
}

async function fingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest).slice(0, 12)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function request<T>(
  fetcher: typeof fetch,
  account: { accountId: string; token: string },
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const unavailable = (detail: string) => {
    console.warn(`Cloudflare usage unavailable: ${detail}`);
    return new CloudflareUsageError(
      "UNAVAILABLE",
      "Cloudflare did not return the usage. Try again later.",
    );
  };
  let response: Response;
  let body: unknown;
  try {
    response = await fetcher(`${API}/accounts/${account.accountId}/${path}`, {
      headers: { authorization: `Bearer ${account.token}` },
      signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    throw unavailable(error instanceof Error ? error.name : "no answer");
  }
  const codes = z
    .object({ errors: z.array(z.object({ code: z.number() })) })
    .safeParse(body);
  const said = codes.success
    ? codes.data.errors.map((error) => error.code).join(", ")
    : "";
  if (response.status === 401 || response.status === 403) {
    console.warn(`Cloudflare usage refused: ${response.status} (${said})`);
    throw new CloudflareUsageError(
      "TOKEN_REFUSED",
      "Cloudflare refused the token. It needs the Billing Read permission on this account.",
    );
  }
  const answer = z.object({ success: z.literal(true), result: schema }).safeParse(body);
  if (!response.ok || !answer.success) {
    throw unavailable(
      `${response.status} (${said || (response.ok ? "unreadable answer" : "no code")})`,
    );
  }
  return answer.data.result as T;
}
