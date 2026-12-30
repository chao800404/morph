import ipaddr from "ipaddr.js";
import { fillSecretPlaceholders } from "./site-secret-placeholder";

/**
 * Which other hosts a site may reach from a preview or a build, and how
 * (docs/approved-external-hosts.md). It runs in the Worker, outside the
 * container, where the site's code cannot change it.
 */

export type ExternalHostRefusal =
  | "NOT_HTTPS"
  | "OWN_HOST"
  | "NOT_APPROVED"
  | "NOT_PUBLIC"
  | "UNAVAILABLE"
  | "UNREACHABLE";

export type ExternalHostPolicy = Readonly<{
  /** Whether an admin approved this exact origin for the container's site. */
  isApproved(origin: string): Promise<boolean>;
  /** Morph's own hosts, which no approval opens. */
  isOwnHost(hostname: string): boolean;
  resolve(hostname: string): Promise<readonly string[]>;
  /** The values, of these names, that requests to the origin may carry. */
  secretsFor(
    origin: string,
    names: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  fetch(request: Request): Promise<Response>;
}>;

export type ExternalHostAnswer =
  | Readonly<{ kind: "answered"; response: Response }>
  | Readonly<{ kind: "refused"; reason: ExternalHostRefusal }>;

const LOCAL_NAME = /\.(?:localhost|local|internal|intranet|lan|home\.arpa)$/;
const HOSTNAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The one form an approval and a request are compared in, or null. */
function originOf(url: URL): string | null {
  const hostname = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    return null;
  // `URL` has already turned "0x7f.1" and "2130706433" into dotted addresses.
  if (!HOSTNAME.test(hostname) || LOCAL_NAME.test(hostname)) return null;
  return `https://${hostname}`;
}

/** What an admin typed, as the exact origin it approves; null if it cannot. */
export function parseExternalOrigin(typed: string): string | null {
  const text = typed.trim();
  if (!text || text.length > 2_048) return null;
  try {
    return originOf(
      new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`),
    );
  } catch {
    return null;
  }
}

/** Only global unicast; an IPv4 address dressed as IPv6 is not one. */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%") || !ipaddr.isValid(address)) return false;
  const parsed = ipaddr.parse(address);
  if (parsed.range() !== "unicast") return false;
  if (parsed.kind() === "ipv4") return true;
  const first = (parsed as ipaddr.IPv6).parts[0]!;
  return first >= 0x2000 && first < 0x3fff;
}

const NOT_THE_SITES =
  /^(?:cf-|x-morph-|x-forwarded-|x-real-ip$|true-client-ip$|cloudflare-|cdn-loop$|host$)/;

export async function answerExternalHost(
  request: Request,
  policy: ExternalHostPolicy,
): Promise<ExternalHostAnswer> {
  const refused = (reason: ExternalHostRefusal) =>
    ({ kind: "refused", reason }) as const;
  const url = new URL(request.url);
  const origin = originOf(url);
  if (!origin) return refused("NOT_HTTPS");
  const hostname = origin.slice("https://".length);
  if (policy.isOwnHost(hostname)) return refused("OWN_HOST");
  try {
    if (!(await policy.isApproved(origin))) return refused("NOT_APPROVED");
    const addresses = await policy.resolve(hostname);
    if (addresses.length === 0 || !addresses.every(isPublicAddress))
      return refused("NOT_PUBLIC");
  } catch {
    return refused("UNAVAILABLE");
  }
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()])
    if (NOT_THE_SITES.test(name)) headers.delete(name);
  try {
    // Last, so nothing before this line ever holds a value.
    await fillSecretPlaceholders(headers, (names) =>
      policy.secretsFor(origin, names),
    );
  } catch {
    return refused("UNAVAILABLE");
  }
  try {
    // A redirect goes back to the site: its next request is checked like any.
    const response = await policy.fetch(
      new Request(new Request(request, { headers }), { redirect: "manual" }),
    );
    return { kind: "answered", response };
  } catch {
    return refused("UNREACHABLE");
  }
}
