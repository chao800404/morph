import { env } from "cloudflare:workers";

type DomainEnv = typeof env & {
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ZONE_ID?: string;
  CLOUDFLARE_WORKER_SERVICE?: string;
};

const configuration = () => {
  const values = env as DomainEnv;
  const token = values.CLOUDFLARE_API_TOKEN;
  const accountId = values.CLOUDFLARE_ACCOUNT_ID;
  const zoneId = values.CLOUDFLARE_ZONE_ID;
  const service = values.CLOUDFLARE_WORKER_SERVICE;
  if (!token || !accountId || !zoneId || !service) {
    throw new Error("Cloudflare domain management is not configured");
  }
  return { token, accountId, zoneId, service };
};

const request = async (
  url: string,
  init: RequestInit,
  options: { allowNotFound?: boolean } = {},
) => {
  const { token } = configuration();
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
  const payload = (await response.json()) as {
    success?: boolean;
    result?: { id?: string };
    errors?: Array<{ message?: string }>;
  };
  if (options.allowNotFound && response.status === 404) return undefined;
  if (!response.ok || !payload.success) {
    throw new Error(
      payload.errors?.[0]?.message ?? "Cloudflare rejected the domain request",
    );
  }
  return payload.result;
};

export const cloudflareDomainProvider = {
  async attach(hostname: string): Promise<string | null> {
    const { accountId, zoneId, service } = configuration();
    const result = await request(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains`,
      {
        method: "PUT",
        body: JSON.stringify({ hostname, service, zone_id: zoneId }),
      },
    );
    return result?.id ?? null;
  },
  async detach(domainId: string): Promise<void> {
    const { accountId } = configuration();
    await request(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains/${domainId}`,
      { method: "DELETE" },
      { allowNotFound: true },
    );
  },
};

type DnsAnswer = {
  success?: boolean;
  result?: unknown;
};

/**
 * Adds a TXT record to the platform's zone, unless it is there. Nothing else in
 * the DNS is changed. `false` when the name is not in that zone, or the token
 * may not write its DNS: the record is then someone else's to add.
 */
export async function addTextRecord(
  name: string,
  content: string,
  fetcher: typeof fetch = (...call) => fetch(...call),
): Promise<boolean> {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ZONE_ID: zoneId } =
    env as DomainEnv;
  if (!token || !zoneId) return false;
  const zone = `https://api.cloudflare.com/client/v4/zones/${zoneId}`;
  const ask = async (url: string, body?: object) => {
    const response = await fetcher(url, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) return null;
    const answer = (await response.json().catch(() => null)) as DnsAnswer | null;
    if (!response.ok || !answer?.success) {
      throw new Error(`Cloudflare DNS answered ${response.status}`);
    }
    return answer.result;
  };
  const found = (await ask(zone)) as { name?: string } | null;
  const root = found?.name;
  if (!root || (name !== root && !name.endsWith(`.${root}`))) return false;
  const records = (await ask(
    `${zone}/dns_records?${new URLSearchParams({ type: "TXT", name, per_page: "100" })}`,
  )) as { content?: string }[] | null;
  if (!records) return false;
  const bare = (text = "") => text.replace(/^"|"$/g, "");
  if (records.some((record) => bare(record.content) === content)) return true;
  const added = await ask(`${zone}/dns_records`, {
    type: "TXT",
    name,
    content: `"${content}"`,
    ttl: 1,
    comment: "Google Search Console, added by Morph. Keep it.",
  });
  return added !== null;
}
