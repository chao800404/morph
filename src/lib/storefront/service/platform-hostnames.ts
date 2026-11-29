import { normalizeStorefrontHostname } from "./storefront-hostname";

/**
 * Morph Core's own hostnames, read from the Worker vars.
 *
 * One reading for two consumers: the request path (routing, storefront
 * admission) and the Core deploy tooling that binds these hostnames to the
 * Worker (`src/lib/core-deploy/platform-manifest.ts`). This module has no
 * runtime dependencies so that both can import it; a second copy of these
 * rules in the deploy tooling could bind a hostname the runtime does not
 * reserve, or reserve one nothing binds.
 */

/** The Worker vars `collectPlatformHostnames` reads, and no others. */
const PLATFORM_HOSTNAME_ENV_KEYS = [
  "PUBLIC_URL",
  "MORPH_PLATFORM_HOSTNAMES",
  "MORPH_CMS_HOSTNAME",
] as const;

export type PlatformHostnameEnv = Readonly<
  Partial<Record<(typeof PLATFORM_HOSTNAME_ENV_KEYS)[number], string>>
>;

/**
 * The part of a Worker env that names Morph's own hostnames, copied out by
 * key. Anything that must decide platform hostnames somewhere the env should
 * not go — another process, a container — is handed this instead, so secrets
 * and bindings never travel with it.
 */
export function pickPlatformHostnameEnv(
  env: Record<string, unknown> | undefined,
): PlatformHostnameEnv {
  const picked: Partial<Record<keyof PlatformHostnameEnv, string>> = {};
  for (const key of PLATFORM_HOSTNAME_ENV_KEYS) {
    const value = env?.[key];
    if (typeof value === "string") picked[key] = value;
  }
  return picked;
}

/**
 * Hostnames that always belong to Morph Core (dashboard, editor, server
 * functions) and must never be resolved as a customer storefront.
 *
 * Membership is decided by exact hostname, not by suffix matching: a suffix
 * rule would let a merchant attach `evil-morph.example.com` and have it treated
 * as platform surface.
 */
export function collectPlatformHostnames(
  env: Record<string, unknown> | undefined,
): ReadonlySet<string> {
  // Loopback names: local development. `[::1]` as a URL writes it.
  const hosts = new Set<string>(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

  const publicUrl = typeof env?.PUBLIC_URL === "string" ? env.PUBLIC_URL : null;
  if (publicUrl) {
    try {
      const parsedHost = new URL(publicUrl).hostname;
      const canonical =
        normalizeStorefrontHostname(parsedHost) ??
        parsedHost.toLowerCase().replace(/\.$/, "");
      if (canonical) hosts.add(canonical);
    } catch {
      // A malformed PUBLIC_URL must not widen storefront routing.
    }
  }

  const extra =
    typeof env?.MORPH_PLATFORM_HOSTNAMES === "string"
      ? env.MORPH_PLATFORM_HOSTNAMES
      : null;
  addConfiguredPlatformHostnames(hosts, extra);

  // A single CMS hostname is convenient for the common split-domain setup;
  // keep the plural variable above for deployments with staging/admin hosts.
  addConfiguredPlatformHostnames(hosts, env?.MORPH_CMS_HOSTNAME);

  return hosts;
}

/**
 * Whether a host must be kept away from the storefront plane: a configured
 * platform hostname, or anything that is not a hostname at all.
 *
 * This is the reading for "may a storefront be served or registered here",
 * and it fails toward "no": a missing or malformed host is never guessed
 * into a storefront. It is NOT the reading for "may the CMS answer here";
 * that is `isConfiguredPlatformHostname`, which fails the other way.
 */
export function isPlatformHostname(
  rawHostname: string | null,
  platformHostnames: ReadonlySet<string>,
): boolean {
  if (!rawHostname) return true;

  // Use the same canonicalizer for configured values and request headers. In
  // particular, this handles a trailing dot and an explicit port consistently
  // so `shop.example.com.` cannot bypass the platform-host check.
  const normalized = normalizeStorefrontHostname(rawHostname);
  if (!normalized) {
    // Local development and malformed hosts are never storefront traffic.
    return true;
  }

  if (platformHostnames.has(normalized)) return true;
  // Deploy previews and the default Workers domain are platform surface.
  if (normalized.endsWith(".workers.dev")) return true;
  return false;
}

/**
 * A request's host as it is compared: lowercased, without its port or a
 * trailing dot. Nothing is validated here, so a name a storefront hostname
 * may not have (`localhost`, one with `_`) comes back as written. Null when
 * there is no host or its port is not a number.
 */
function comparableHost(rawHostname: string | null): string | null {
  if (!rawHostname) return null;
  let value = rawHostname.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith("[")) {
    // A bracketed IPv6 literal, with or without a port.
    const end = value.indexOf("]");
    if (end === -1) return null;
    const rest = value.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return null;
    return value.slice(0, end + 1);
  }
  const colon = value.lastIndexOf(":");
  if (colon !== -1) {
    if (!/^\d+$/.test(value.slice(colon + 1))) return null;
    value = value.slice(0, colon);
  }
  value = value.replace(/\.$/, "");
  return value === "" ? null : value;
}

/**
 * Whether the CMS (the Start app and Morph's own static files) may answer on
 * a host: only on an exact platform hostname.
 *
 * A positive list, and it fails closed. With a wildcard Route
 * (`*.<zone>/*`) the Worker receives every proxied host under the zone,
 * including names no rule above recognises: one with an underscore, an
 * unparseable one. Those are not platform hosts merely because they are not
 * storefronts; they are answered 404 (see `resolveRequestPlane`).
 *
 * `*.workers.dev` stays platform surface as it was: a Worker only receives
 * its own workers.dev addresses, never a name under someone's zone.
 */
export function isConfiguredPlatformHostname(
  rawHostname: string | null,
  platformHostnames: ReadonlySet<string>,
): boolean {
  const host = comparableHost(rawHostname);
  if (!host) return false;
  if (platformHostnames.has(host)) return true;
  return (
    normalizeStorefrontHostname(host) !== null && host.endsWith(".workers.dev")
  );
}

/**
 * Accept a platform hostname in either the form operators usually use in
 * environment variables (`admin.example.com`) or a full origin
 * (`https://admin.example.com`). Invalid entries are ignored so a typo cannot
 * turn an arbitrary request host into platform traffic.
 */
function normalizeConfiguredPlatformHostname(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;

  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return normalizeStorefrontHostname(parsed.hostname);
    }
  } catch {
    // Treat the entry as a hostname below. Invalid values are rejected there.
  }

  return normalizeStorefrontHostname(value);
}

function addConfiguredPlatformHostnames(
  hosts: Set<string>,
  raw: unknown,
): void {
  if (typeof raw !== "string") return;
  for (const entry of raw.split(",")) {
    const normalized = normalizeConfiguredPlatformHostname(entry);
    if (normalized) hosts.add(normalized);
  }
}

/**
 * The container port a Live Preview's dev server is exposed on. The Sandbox
 * SDK writes it into its own preview host (`<port>-<sandboxId>-<token>`).
 * Equal to `THEME_PREVIEW_SERVER_PORT`, which lives beside the runner and is
 * not importable here (this module has no runtime dependencies); a test
 * holds the two together.
 */
export const SANDBOX_PREVIEW_PORT = 5173;

/**
 * The first label of each kind of preview host, directly under
 * `THEME_PREVIEW_HOSTNAME`:
 *
 * - `live`: a Live Preview, `pv-<previewId>` (preview-access-request.ts);
 * - `build`: a Build Preview, `bp-<token>` (build-preview-capability.ts);
 * - `sandbox-port`: the Sandbox SDK's own address for a Live Preview,
 *   `<port>-<sandboxId>-<token>` exactly as the SDK builds and parses it
 *   (`constructPreviewUrl`, `extractSandboxRoute` in @cloudflare/sandbox):
 *   the one port Morph exposes, the preview id as sandbox id (32 hex,
 *   theme-preview-session-id.ts), and a token of `[a-z0-9_]`.
 *
 * Exact shapes, because the namespace may be the client's own zone apex: a
 * loose `<digits>-...` rule would claim a storefront such as `2026-sale`.
 */
export type PreviewHostKind = "live" | "build" | "sandbox-port";

const SANDBOX_PORT_SUFFIX = /^[0-9a-f]{32}-[a-z0-9_]{1,63}$/;

/**
 * Exact Sandbox SDK preview label matcher: `<literal port>-<32hex>-<token>`.
 * Compares the literal decimal port prefix so leading-zero forms like `05173`
 * are refused consistently by both admission and request routing.
 */
export function isSandboxPreviewPortLabel(
  label: string,
  port: number = SANDBOX_PREVIEW_PORT,
): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const prefix = `${port}-`;
  return (
    label.startsWith(prefix) &&
    SANDBOX_PORT_SUFFIX.test(label.slice(prefix.length))
  );
}

const PREVIEW_HOST_LABELS: ReadonlyArray<readonly [PreviewHostKind, RegExp]> = [
  ["live", /^pv-[0-9a-f]{32}$/],
  ["build", /^bp-[0-9a-f]{40}$/],
  [
    "sandbox-port",
    new RegExp(`^${SANDBOX_PREVIEW_PORT}-[0-9a-f]{32}-[a-z0-9_]{1,63}$`),
  ],
];

/**
 * Any `pv-` or `bp-` label under the namespace. The Worker answers every
 * `pv-` label there itself, whatever its id (a 404 for one that names no
 * preview), so a storefront on one would be unreachable; `bp-` is refused the
 * same way so that the two prefixes stay the preview's.
 */
const PREVIEW_PREFIX_LABEL = /^(pv|bp)-[^.]*$/;

/** `THEME_PREVIEW_HOSTNAME`, normalised, or null when unset or not a hostname. */
export function configuredPreviewNamespace(
  env: Record<string, unknown> | undefined,
): string | null {
  return typeof env?.THEME_PREVIEW_HOSTNAME === "string"
    ? normalizeStorefrontHostname(env.THEME_PREVIEW_HOSTNAME)
    : null;
}

/**
 * The single label of a host directly under the preview namespace, or null.
 *
 * Read from the host as written rather than through
 * `normalizeStorefrontHostname`: an SDK token may contain `_`, which a
 * storefront hostname may not.
 */
function labelUnderPreviewNamespace(
  rawHostname: string | null,
  env: Record<string, unknown> | undefined,
): string | null {
  const namespace = configuredPreviewNamespace(env);
  const host = comparableHost(rawHostname);
  if (!namespace || !host || !host.endsWith(`.${namespace}`)) return null;
  const label = host.slice(0, host.length - namespace.length - 1);
  return label !== "" && !label.includes(".") ? label : null;
}

/** Which kind of preview host this is, or null when it is not one. */
export function previewHostKind(
  rawHostname: string | null,
  env?: Record<string, unknown>,
): PreviewHostKind | null {
  const label = labelUnderPreviewNamespace(rawHostname, env);
  if (label === null) return null;
  for (const [kind, form] of PREVIEW_HOST_LABELS) {
    if (form.test(label)) return kind;
  }
  return null;
}

/**
 * Whether a host is a preview host: exactly one preview label (`pv-<32 hex>`,
 * `bp-<40 hex>`, the SDK's port host) directly under the configured
 * `THEME_PREVIEW_HOSTNAME`.
 *
 * Only those, and only under the configured namespace: `preview.localhost`
 * is a preview namespace when it is the one configured (local development),
 * not on its own account. The namespace may be the client's own zone apex,
 * so the apex itself and every other subdomain (`stg.`, `www.`,
 * `2026-sale.`) are not preview hosts.
 */
export function isPreviewHostname(
  rawHostname: string | null,
  env?: Record<string, unknown>,
): boolean {
  return previewHostKind(rawHostname, env) !== null;
}

/**
 * Whether a host is in the preview's part of the namespace: a preview host,
 * or any `pv-`/`bp-` label directly under the namespace. What Settings must
 * refuse and the inventory must report as a storefront domain.
 */
export function isPreviewReservedHostname(
  rawHostname: string | null,
  env?: Record<string, unknown>,
): boolean {
  if (isPreviewHostname(rawHostname, env)) return true;
  const label = labelUnderPreviewNamespace(rawHostname, env);
  return label !== null && PREVIEW_PREFIX_LABEL.test(label);
}

/**
 * Hostnames that must never be connected as a storefront domain.
 *
 * Routing classifies preview and platform hosts first, so a storefront
 * registered on either would be silently unreachable while the dashboard
 * reports it as connected. Refusing at creation keeps that contradiction
 * impossible — and keeps a merchant from claiming a hostname that the Core
 * deploy tooling binds to the Worker as platform surface.
 */
export function isReservedPlatformHostname(
  hostname: string,
  env: Record<string, unknown> | undefined,
): boolean {
  return (
    isPlatformHostname(hostname, collectPlatformHostnames(env)) ||
    isPreviewReservedHostname(hostname, env)
  );
}

/**
 * What the Core deploy tooling binds to the Worker, from the same vars the
 * request path reads above.
 *
 * - `customDomainHostnames`: every configured platform hostname — the
 *   `PUBLIC_URL` host, `MORPH_CMS_HOSTNAME` and each `MORPH_PLATFORM_HOSTNAMES`
 *   entry — in that order, without repeats. Each one is a hostname
 *   `collectPlatformHostnames` reserves.
 * - `previewHostname`: the configured preview namespace, when it is a public
 *   DNS name (not loopback, an IP address or `*.localhost`). The preview
 *   labels directly under it are what `isPreviewHostname` reserves; it may
 *   be the client's zone apex, with the CMS and the storefront beside it.
 * - `problems`: configured values the request path silently ignores. Ignoring
 *   them is right at runtime (a typo must not widen routing) and wrong at
 *   deploy time, where the operator meant something by them.
 */
export type PlatformBindingHostnames = Readonly<{
  customDomainHostnames: readonly string[];
  previewHostname: string | null;
  problems: readonly string[];
}>;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function isPublicDnsName(hostname: string): boolean {
  return (
    !IPV4.test(hostname) &&
    hostname !== "localhost" &&
    !hostname.endsWith(".localhost")
  );
}

export function readPlatformBindingHostnames(
  env: Record<string, unknown> | undefined,
): PlatformBindingHostnames {
  const hostnames: string[] = [];
  const problems: string[] = [];
  const add = (hostname: string) => {
    if (!hostnames.includes(hostname)) hostnames.push(hostname);
  };

  const publicUrl = env?.PUBLIC_URL;
  if (typeof publicUrl !== "string" || publicUrl.trim() === "") {
    problems.push("PUBLIC_URL is not set.");
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(publicUrl);
    } catch {
      problems.push(`PUBLIC_URL is not a URL: ${publicUrl}`);
    }
    if (parsed) {
      const hostname = normalizeStorefrontHostname(parsed.hostname);
      if (parsed.protocol !== "https:") {
        problems.push(`PUBLIC_URL must be an https origin: ${publicUrl}`);
      } else if (!hostname || !isPublicDnsName(hostname)) {
        problems.push(`PUBLIC_URL does not name a public hostname: ${publicUrl}`);
      } else if (hostname.endsWith(".workers.dev")) {
        problems.push(
          `PUBLIC_URL is a workers.dev address (${hostname}); with workers_dev off it is unreachable. Name the CMS Custom Domain.`,
        );
      } else {
        add(hostname);
      }
    }
  }

  for (const key of ["MORPH_CMS_HOSTNAME", "MORPH_PLATFORM_HOSTNAMES"] as const) {
    const raw = env?.[key];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      problems.push(`${key} is not a string.`);
      continue;
    }
    for (const entry of raw.split(",")) {
      if (entry.trim() === "") continue;
      const hostname = normalizeConfiguredPlatformHostname(entry);
      if (!hostname || !isPublicDnsName(hostname)) {
        problems.push(`${key} entry is not a public hostname: ${entry.trim()}`);
      } else if (hostname.endsWith(".workers.dev")) {
        problems.push(`${key} entry is a workers.dev address: ${hostname}`);
      } else {
        add(hostname);
      }
    }
  }

  let previewHostname: string | null = null;
  const rawPreview = env?.THEME_PREVIEW_HOSTNAME;
  if (typeof rawPreview === "string" && rawPreview.trim() !== "") {
    const normalized = normalizeStorefrontHostname(rawPreview);
    if (!normalized) {
      // `isPreviewHostname` also refuses it, so the runtime serves no preview
      // namespace from it; nothing to bind, but the operator should know.
      if (!IPV4.test(rawPreview.trim())) {
        problems.push(`THEME_PREVIEW_HOSTNAME is not a hostname: ${rawPreview}`);
      }
    } else if (isPublicDnsName(normalized)) {
      previewHostname = normalized;
    }
  }

  // A CMS hostname that is the preview namespace itself would make every
  // preview host a subdomain of the CMS and is refused at runtime
  // (PLATFORM_PREVIEW_HOST); one with a preview label is routed as a preview.
  // A CMS hostname merely under the namespace (`admin.<zone>` beside
  // `pv-….<zone>`) is the one-domain layout and is allowed: the two are
  // different origins of one site, which the CMS defends as such (DEPLOY.md).
  const namespace = configuredPreviewNamespace(env);
  for (const hostname of hostnames) {
    if (namespace !== null && hostname === namespace) {
      problems.push(
        `${hostname} is a platform hostname and also the preview namespace (THEME_PREVIEW_HOSTNAME); the namespace must not be a Morph hostname itself.`,
      );
    } else if (isPreviewReservedHostname(hostname, env)) {
      problems.push(
        `${hostname} is a platform hostname with a preview host's label under the preview namespace (THEME_PREVIEW_HOSTNAME); routing would treat it as a preview host.`,
      );
    }
  }
  return { customDomainHostnames: hostnames, previewHostname, problems };
}
