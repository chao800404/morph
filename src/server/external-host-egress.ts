import { resolve4, resolve6 } from "node:dns/promises";
import {
  answerExternalHost,
  type ExternalHostAnswer,
} from "@/lib/storefront/external-hosts/external-host-policy";
import { readSiteSecretsForHost } from "@/lib/storefront/secrets/storefront-secrets.server";
import { storefrontExternalHostDal } from "@/lib/storefront/external-hosts/storefront-external-host.dal";
import { isReservedPlatformHostname } from "@/lib/storefront/service/platform-hostnames";

/** How long a removed approval may still be used by an isolate that read it. */
const APPROVALS_MS = 5_000;
const ADDRESSES_MS = 60_000;
/** A page asks for the same host many times; it is recorded once a minute. */
const ASKED_MS = 60_000;
const ANSWER_LIMIT_MS = 30_000;
const MAX_KEPT = 500;

/** A value kept for a while, per Worker isolate. */
class Kept<T> {
  private readonly entries = new Map<string, { until: number; value: T }>();

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until > Date.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }

  set(key: string, value: T, ms: number): T {
    if (this.entries.size >= MAX_KEPT) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { until: Date.now() + ms, value });
    return value;
  }

  clear() {
    this.entries.clear();
  }
}

const approvals = new Kept<ReadonlyMap<string, readonly string[]>>();
const addresses = new Kept<readonly string[]>();
const asked = new Kept<true>();
/** A container's site is set before its first process and never changes. */
const sites = new Kept<string>();

/** For tests: forget everything kept. */
export function resetExternalHostEgress() {
  for (const kept of [approvals, addresses, asked, sites]) kept.clear();
}

/**
 * workerd answers with the aliases it followed as well ("site.cdn.net."),
 * which are not addresses. Only a plain name is left out: anything else
 * stays, and is refused if it is no public address.
 */
const ALIAS = /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*\.?$/i;

async function addressesOf(hostname: string): Promise<readonly string[]> {
  const known = addresses.get(hostname);
  if (known) return known;
  // A name with only one kind of address is refused the other: not an error.
  const found = await Promise.allSettled([
    resolve4(hostname),
    resolve6(hostname),
  ]);
  const all = found
    .flatMap((one) => (one.status === "fulfilled" ? one.value : []))
    .filter((address) => !ALIAS.test(address));
  return all.length > 0 ? addresses.set(hostname, all, ADDRESSES_MS) : all;
}

async function fetchWithin(request: Request): Promise<Response> {
  const gaveUp = new AbortController();
  const timer = setTimeout(() => gaveUp.abort(), ANSWER_LIMIT_MS);
  try {
    // Until the answer begins; what it streams afterwards is not cut off.
    return await fetch(request, { signal: gaveUp.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A preview container's request to a host that is not Morph's: answered when
 * an admin allowed that host for the container's site, and recorded for them
 * to allow when nobody did (docs/approved-external-hosts.md).
 */
export async function answerContainerExternalHost(
  request: Request,
  input: Readonly<{
    containerId: string;
    /** The site Core said this container runs, from its Durable Object. */
    readSite(): Promise<string | null>;
    env: Record<string, unknown>;
    waitUntil(work: Promise<unknown>): void;
  }>,
): Promise<ExternalHostAnswer> {
  let site: string | null;
  try {
    site = sites.get(input.containerId) ?? ((await input.readSite()) || null);
  } catch {
    site = null;
  }
  if (!site) return { kind: "refused", reason: "UNAVAILABLE" };
  const storefrontId = sites.set(input.containerId, site, ADDRESSES_MS);

  const approved = async () =>
    approvals.get(storefrontId) ??
    approvals.set(
      storefrontId,
      await storefrontExternalHostDal.approvedOrigins(storefrontId),
      APPROVALS_MS,
    );
  const answer = await answerExternalHost(request, {
    isApproved: async (origin) => (await approved()).has(origin),
    // Read for this one request, and kept nowhere.
    secretsFor: async (origin, names) => {
      const attached = (await approved()).get(origin) ?? [];
      return readSiteSecretsForHost(
        storefrontId,
        names.filter((name) => attached.includes(name)),
      );
    },
    isOwnHost: (hostname) => isReservedPlatformHostname(hostname, input.env),
    resolve: addressesOf,
    fetch: fetchWithin,
  });
  if (answer.kind === "refused" && answer.reason === "NOT_APPROVED") {
    const origin = `https://${new URL(request.url).hostname.replace(/\.$/, "")}`;
    const key = `${storefrontId} ${origin}`;
    if (!asked.get(key)) {
      asked.set(key, true, ASKED_MS);
      input.waitUntil(
        storefrontExternalHostDal
          .recordAsked({
            storefrontId,
            origin,
            now: new Date().toISOString(),
          })
          // The site was refused either way; only the suggestion is lost.
          .catch(() =>
            console.warn("[external-hosts] could not record a host"),
          ),
      );
    }
  }
  return answer;
}
