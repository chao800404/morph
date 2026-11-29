import { getDomain } from "tldts";
import { normalizeStorefrontHostname } from "./storefront-host-resolver";
import { collectPlatformHostnames } from "./storefront-request-routing";
import { isLoopbackPreviewHostname } from "@/lib/storefront/compiler/local-preview-host";

/**
 * Decides whether a Live Preview may run Theme JavaScript, and on what host.
 *
 * Unlike the artifact preview, whose origin is configured outright, a preview
 * server's URL is only known once a container hands one back. So the decision
 * splits: whether a host is configured that Theme code may be served from at
 * all, whether the address that later comes back really is the Sandbox SDK's
 * on that host, and whether the origin the editor is finally told to frame
 * is a preview host and nothing else. All three fail closed. A preview that
 * ends up on Morph's own origin would put Theme code inside the editor's
 * cookie jar, which is the one outcome no convenience is worth.
 */

export type PreviewServerHostRefusal =
  | "MISSING_PREVIEW_HOST"
  | "INVALID_PREVIEW_HOST"
  | "PLATFORM_PREVIEW_HOST";

export type PreviewServerHostConfig =
  | Readonly<{ enabled: true; hostname: string }>
  | Readonly<{ enabled: false; reason: PreviewServerHostRefusal }>;

export type ExposedPreviewUrlRefusal =
  | "INVALID_PREVIEW_URL"
  | "INSECURE_PREVIEW_URL"
  | "PREVIEW_URL_OFF_HOST"
  | "PLATFORM_PREVIEW_HOST"
  | "LOCAL_PREVIEW_OFF_LOOPBACK";

export type ExposedPreviewUrlResult =
  | Readonly<{ ok: true; url: string; origin: string }>
  | Readonly<{ ok: false; reason: ExposedPreviewUrlRefusal }>;

/**
 * Resolves the namespace preview hosts are built under.
 *
 * The namespace must not itself be a platform hostname: every preview host
 * is a label under it, and a preview under the CMS's own name is refused
 * outright. Rejecting any platform hostname is stricter than rejecting the
 * editor's own origin: the dashboard, the API and any configured staging
 * host are Morph's too.
 *
 * It may share a site with the CMS. In the one-domain layout the namespace
 * is the client's zone apex, with the CMS at `admin.<zone>` and previews at
 * `pv-….<zone>`: different origins of one site. SameSite cookies do not
 * separate those, so nothing here relies on them. What separates a preview
 * from the CMS is the origin: `__Host-` session cookies, exact-origin write
 * checks on every state-changing route, the admin host's Fetch Metadata gate
 * (admin-fetch-metadata.ts), exact-origin `postMessage`, and `frame-ancestors`
 * (DEPLOY.md, "One domain: the CMS and previews on one site").
 */
export function resolveThemePreviewServerHost({
  configuredPreviewHostname,
  env,
}: {
  configuredPreviewHostname: string | undefined;
  env: Record<string, unknown> | undefined;
}): PreviewServerHostConfig {
  if (!configuredPreviewHostname?.trim()) {
    return { enabled: false, reason: "MISSING_PREVIEW_HOST" };
  }

  // The configured value is Morph's own setting, so it is held to the
  // platform's ordinary hostname rules.
  const hostname = normalizeStorefrontHostname(configuredPreviewHostname);
  if (!hostname) {
    return { enabled: false, reason: "INVALID_PREVIEW_HOST" };
  }

  if (collectPlatformHostnames(env).has(hostname)) {
    return { enabled: false, reason: "PLATFORM_PREVIEW_HOST" };
  }

  // A name with a registrable part, or a development loopback name: an IP
  // address or a bare public suffix names no site a preview could live on.
  if (!isLoopbackPreviewHostname(hostname) && !registrableDomain(hostname)) {
    return { enabled: false, reason: "INVALID_PREVIEW_HOST" };
  }

  return { enabled: true, hostname };
}

/**
 * The site a hostname belongs to, by the Public Suffix List.
 *
 * The list's private section is included on purpose: it is where hosts such as
 * `workers.dev` are, whose subdomains belong to different owners. `null` for
 * an IP address or a name with no registrable part.
 */
function registrableDomain(hostname: string): string | null {
  return getDomain(hostname, { allowPrivateDomains: true }) ?? null;
}

type ParsedPreviewUrl =
  | Readonly<{ ok: true; parsed: URL; label: string }>
  | Readonly<{ ok: false; reason: ExposedPreviewUrlRefusal }>;

/**
 * The checks every preview URL passes, whichever kind it is: a URL, without
 * userinfo, over https on its default port, whose host is exactly one label
 * under the configured preview host and not a platform hostname.
 *
 * The label is read as written rather than run through
 * `normalizeStorefrontHostname`, because a preview label legitimately carries
 * a shape a storefront hostname may not: an SDK token may contain `_`.
 */
function parsePreviewUrl(
  url: string,
  hostname: string,
  env: Record<string, unknown> | undefined,
): ParsedPreviewUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "INVALID_PREVIEW_URL" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "INVALID_PREVIEW_URL" };
  }
  if (parsed.protocol !== "https:") {
    // Theme code and editor messages travel over this. A downgrade to http
    // would expose the preview capability in the URL to anyone on the path.
    return { ok: false, reason: "INSECURE_PREVIEW_URL" };
  }
  // The SDK builds `https://<label>.<host>` with no port, and the framed
  // origin keeps the SDK's. Any other port is some other server.
  if (parsed.port !== "") {
    return { ok: false, reason: "PREVIEW_URL_OFF_HOST" };
  }

  const namespace = hostname.toLowerCase();
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  // A strict subdomain, never the host itself: the bare host is the Worker,
  // not a sandbox, and framing it would frame Morph.
  if (!host.endsWith(`.${namespace}`) || host.length <= namespace.length + 1) {
    return { ok: false, reason: "PREVIEW_URL_OFF_HOST" };
  }
  if (collectPlatformHostnames(env).has(host)) {
    return { ok: false, reason: "PLATFORM_PREVIEW_HOST" };
  }
  const label = host.slice(0, host.length - namespace.length - 1);
  // One label: `a.pv-….<host>` is not a preview host.
  if (label.includes(".")) {
    return { ok: false, reason: "PREVIEW_URL_OFF_HOST" };
  }
  return { ok: true, parsed, label };
}

/**
 * Checks that an address handed back by a container really is the Sandbox
 * SDK's own address for a Live Preview on the configured host.
 *
 * The runner already refuses to start on the wrong host. This is the second
 * check, on the other side of the boundary. The address is internal: it
 * carries the port token and never reaches a browser (the editor is given
 * the preview's `pv-` origin instead, see `validateFramedPreviewOrigin`).
 *
 * The label must be the SDK's exact shape, `<port>-<sandboxId>-<token>`
 * (`constructPreviewUrl` in @cloudflare/sandbox): the port Morph exposed,
 * the preview id as the sandbox id, and a token of `[a-z0-9_]`. "Any
 * subdomain of the preview host" is not enough once that host is the
 * client's zone apex, where `stg.<zone>` is the live storefront.
 */
export function validateSdkPreviewAddress({
  url,
  hostname,
  port,
  env,
}: {
  url: string;
  hostname: string;
  /** The container port this address must name (THEME_PREVIEW_SERVER_PORT). */
  port: number;
  env: Record<string, unknown> | undefined;
}): ExposedPreviewUrlResult {
  const read = parsePreviewUrl(url, hostname, env);
  if (!read.ok) return read;
  const match = /^(\d{4,5})-([0-9a-f]{32})-([a-z0-9_]{1,63})$/.exec(read.label);
  if (!match || Number(match[1]) !== port) {
    return { ok: false, reason: "PREVIEW_URL_OFF_HOST" };
  }
  return { ok: true, url: read.parsed.toString(), origin: read.parsed.origin };
}

/**
 * Checks the origin the editor is about to frame and trust messages from: a
 * Live Preview's `pv-<32 hex>` host or a Build Preview's `bp-<40 hex>` host,
 * exactly one such label under the configured preview host, over https on
 * the default port.
 *
 * Nothing else under the preview host is a preview. With the namespace at a
 * zone apex that excludes the storefront (`stg.<zone>`), the CMS, the apex,
 * a deeper name, and the SDK's own port host, which carries a token the
 * browser must never be given. `previewId`, when given, must be the one the
 * `pv-` host names.
 */
export function validateFramedPreviewOrigin({
  url,
  hostname,
  env,
  previewId,
}: {
  url: string;
  hostname: string;
  env: Record<string, unknown> | undefined;
  previewId?: string;
}): ExposedPreviewUrlResult {
  const read = parsePreviewUrl(url, hostname, env);
  if (!read.ok) return read;
  const live = /^pv-([0-9a-f]{32})$/.exec(read.label);
  const framed = live
    ? previewId === undefined || live[1] === previewId
    : previewId === undefined && /^bp-[0-9a-f]{40}$/.test(read.label);
  if (!framed) return { ok: false, reason: "PREVIEW_URL_OFF_HOST" };
  return { ok: true, url: read.parsed.toString(), origin: read.parsed.origin };
}

export type LoopbackPreviewUrlRefusal =
  | "INVALID_PREVIEW_URL"
  | "INSECURE_PREVIEW_URL"
  | "LOCAL_PREVIEW_OFF_LOOPBACK";

/**
 * The local transport's version of the check above, and a different question.
 *
 * The sandbox's rule is "the SDK's port host under the configured preview
 * host, over https", because that is what a container's exposed port looks like. A
 * locally-run preview has no proxy and no certificate to offer, and the address
 * it really answers on is `http://127.0.0.1:<port>`.
 *
 * So the rule here is loopback or nothing, and it does not stack with
 * `PLATFORM_PREVIEW_HOST`. It cannot: `collectPlatformHostnames` classifies
 * `localhost` and `127.0.0.1` as platform surface on purpose, so that a request
 * to them resolves to Morph rather than to a merchant's storefront. Applying
 * that classification here would refuse every local preview there can be.
 *
 * That is not a narrowing of the boundary, because the rule it replaces was
 * answering a different question. "Is this a Morph hostname" is about storefront
 * routing. "Could this address be a Morph origin" is the security question, and
 * no platform hostname is ever a loopback literal — which is exactly what the
 * loopback rule states outright.
 *
 * What neither rule can see is whether the preview shares the *editor's* origin.
 * A sidecar pointed at a port the editor also uses would be admitted here. That
 * is `resolveLivePreviewSecurity`'s question, on the side that knows the editor's
 * origin, and it refuses it there; `LocalVitePreviewServer` binds a port the OS
 * picks, so agreeing with the editor by accident is not something it can do.
 */
export function validateLoopbackPreviewUrl({
  url,
}: {
  url: string;
  env?: Record<string, unknown> | undefined;
}): ExposedPreviewUrlResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "INVALID_PREVIEW_URL" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "INVALID_PREVIEW_URL" };
  }
  if (parsed.protocol !== "http:") {
    // A loopback preview has no certificate. `https:` here would be a claim
    // about a name this transport never asked anyone to trust.
    return { ok: false, reason: "INSECURE_PREVIEW_URL" };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!isLoopbackPreviewHostname(host)) {
    return { ok: false, reason: "LOCAL_PREVIEW_OFF_LOOPBACK" };
  }

  return { ok: true, url: parsed.toString(), origin: parsed.origin };
}
