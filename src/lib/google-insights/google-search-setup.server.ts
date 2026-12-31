import { z } from "zod";
import { bareHost, type SearchSetup } from "./google-insights";
import { GoogleAnswerError, googleAsk } from "./google-insights.server";
import type { GoogleClient } from "./google-oauth.server";

/**
 * Adds the site to the connected account's Search Console. Google asks for a
 * DNS record as proof of whose the domain is; Morph adds it where it manages
 * the DNS.
 */

const PRODUCT = "Search Console";
const VERIFICATION = "https://www.googleapis.com/siteVerification/v1";
const SITES = "https://www.googleapis.com/webmasters/v3/sites";

const tokenSchema = z.object({ token: z.string().min(1).max(500) });

export async function setUpSearchSite(
  args: { client: GoogleClient; refreshToken: string; domain: string },
  deps: {
    fetch?: typeof fetch;
    /** `false` when the domain's DNS is not Morph's to write. */
    addTextRecord: (name: string, content: string) => Promise<boolean>;
  },
): Promise<SearchSetup> {
  const host = bareHost(args.domain);
  const site = { type: "INET_DOMAIN", identifier: host };
  const ask = await googleAsk(args, deps);
  const verify = async () => {
    try {
      await ask(
        PRODUCT,
        `${VERIFICATION}/webResource?verificationMethod=DNS_TXT`,
        z.unknown(),
        { site },
      );
      return true;
    } catch (error) {
      // What Google answers while it does not find the record.
      if (error instanceof GoogleAnswerError && error.status === 400) {
        return false;
      }
      throw error;
    }
  };

  // Always the same for one account and domain, so asking again is harmless.
  const { token } = await ask(PRODUCT, `${VERIFICATION}/token`, tokenSchema, {
    site,
    verificationMethod: "DNS_TXT",
  });
  // First, for a record that was added by hand.
  if (!(await verify())) {
    if (!(await deps.addTextRecord(host, token))) {
      return { state: "record", name: host, content: token };
    }
    if (!(await verify())) return { state: "waiting" };
  }
  const property = `sc-domain:${host}`;
  await ask(
    PRODUCT,
    `${SITES}/${encodeURIComponent(property)}`,
    z.unknown(),
    undefined,
    "PUT",
  );
  return { state: "done", site: host };
}
