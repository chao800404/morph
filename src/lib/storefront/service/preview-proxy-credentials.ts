import {
  isPlatformCredentialCookieName,
  platformNameOfThemeCookie,
  themeCookieName,
} from "@/lib/auth/platform-cookies";
import { parseSecretApiKeyAuthorization } from "@/server/admin-api/secret-api-key-auth";
import { previewHostKind } from "./platform-hostnames";

/**
 * What of a browser's request reaches a Live Preview container, and what of
 * the container's response reaches the browser.
 *
 * Theme code runs in the container, so whatever is forwarded there is handed
 * to it. Most of a request is the Theme's own business — its cookies, its
 * `Authorization`, whatever its routes read — and passes untouched, because a
 * preview that runs real TanStack Start has to see what a deployed one would.
 * Three things are not the Theme's:
 *
 * - cookies Morph issues as credentials. A preview on a site of its own never
 *   receives them from a browser; removing them here means that staying true
 *   does not rest on configuration alone.
 * - `x-morph-*` headers. Core uses them to tell a Theme Worker what it has
 *   resolved, so a browser must not be able to assert them to Theme code.
 * - an `Authorization` that is a Morph secret API key, as the Admin API
 *   reads one (`parseSecretApiKeyAuthorization`). A client that sends its
 *   admin key to the wrong host must not hand it to Theme code. The check is
 *   syntactic, with no lookup, so a value that only looks like a Morph key
 *   is removed too.
 *
 * Every other `Authorization`, Basic or Bearer, is the Theme's and passes
 * unchanged: Morph never places one on a browser, so what reaches a preview
 * host is what the Theme's own code sent.
 *
 * In the other direction a container's `Set-Cookie` may not carry a platform
 * credential's name, nor a nameless value that would come back under one. This
 * is defence in depth for server-set cookies only: Theme code in the browser
 * can still write `document.cookie`.
 *
 * A preview response may not carry `Clear-Site-Data` either
 * (`withoutClearSiteData`): its `"cookies"` directive clears the cookies of
 * the whole registrable domain, host-only ones of sibling hosts included, so
 * a preview on the CMS's site could sign the CMS out with one header.
 *
 * Not covered, and not coverable here: Theme code in the browser can write
 * `document.cookie` with a `Domain` of the preview host's parent, which then
 * reaches every other preview under it. Previews are not isolated from each
 * other in that respect; it is a known limit, not a solved one.
 */

/**
 * Whether a request is addressed to a sandbox preview: the Sandbox SDK's own
 * port host directly under the configured preview host, in the exact shape
 * the SDK builds (`previewHostKind`, platform-hostnames.ts).
 *
 * Asked before the request is rewritten, because rewriting it takes its body.
 * A request this says no to is left exactly as it arrived for Morph to handle.
 * The label is only read for its shape here; the Sandbox SDK parses it.
 */
export function isSandboxPreviewRequest(
  url: URL,
  env: Record<string, unknown> | undefined,
): boolean {
  return previewHostKind(url.hostname, env) === "sandbox-port";
}

/** The request as it may reach Theme code. Takes the original's body. */
export function previewRequestFor(request: Request): Request {
  return new Request(request, {
    headers: previewRequestHeaders(request.headers),
  });
}

export function previewRequestHeaders(headers: Headers): Headers {
  const forwarded = new Headers(headers);
  for (const name of [...forwarded.keys()]) {
    if (name.startsWith("x-morph-")) forwarded.delete(name);
  }
  if (parseSecretApiKeyAuthorization(forwarded.get("authorization"))) {
    forwarded.delete("authorization");
  }
  const cookie = forwarded.get("cookie");
  if (cookie !== null) {
    const kept = cookie
      .split(";")
      .map((pair) => pair.trim())
      .filter(
        (pair) => pair !== "" && !isPlatformCredentialCookieName(cookieName(pair)),
      )
      .map((pair) => {
        const own = platformNameOfThemeCookie(cookieName(pair));
        return own ? own + pair.slice(pair.indexOf("=")) : pair;
      });
    if (kept.length > 0) forwarded.set("cookie", kept.join("; "));
    else forwarded.delete("cookie");
  }
  return forwarded;
}

/**
 * The response without any `Set-Cookie` under a platform credential's name,
 * including a nameless one whose value would come back under such a name.
 *
 * A Better Auth name is not dropped but stored under the Theme's own
 * (`themeCookieName`), and given back under the name the Theme set it by: a
 * site may run Better Auth itself, whose default names are the platform's.
 *
 * Every other `Set-Cookie` is kept, each as its own header, in order: they
 * are never joined, since a joined `Set-Cookie` is not one a browser can read
 * back apart. A response with nothing to remove is returned as it is.
 *
 * Applied where a Theme's server response reaches a browser: Live Preview,
 * Build Preview and the public storefront. Defence in depth for server-set
 * cookies; it does not stop Theme code in the browser.
 */
export function withoutPlatformCookies(response: Response): Response {
  const setCookies = response.headers.getSetCookie();
  const kept = setCookies.flatMap((value) => {
    if (!isPlatformCredentialCookieName(setCookieSentName(value))) return [value];
    const stored = themeCookieName(cookieName(value.split(";")[0]!));
    return stored ? [stored + value.slice(value.indexOf("="))] : [];
  });
  if (kept.every((value, index) => value === setCookies[index]) &&
      kept.length === setCookies.length) return response;

  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const value of kept) headers.append("set-cookie", value);
  // A WebSocket upgrade is answered with its socket; a rebuilt response has
  // to carry it on, or the upgrade would be lost.
  const webSocket = (response as { webSocket?: unknown }).webSocket;
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    ...(webSocket ? { webSocket } : {}),
  } as ResponseInit);
}

/**
 * The response without `Clear-Site-Data`.
 *
 * Applied to what a Live Preview or Build Preview container answers. The
 * header is the only way Theme code can clear cookies it cannot see: its
 * `"cookies"` (and `"*"`) directive covers the response origin's registrable
 * domain and every subdomain (Clear Site Data, "clear cookies"), which on a
 * shared site includes the CMS's `__Host-` session. A preview has no use for
 * it that outweighs that, so it is removed whatever it names. A response
 * without it is returned as it is.
 */
export function withoutClearSiteData(response: Response): Response {
  if (
    !response.headers.has("clear-site-data") &&
    !response.headers.has("service-worker-allowed")
  ) return response;
  const headers = new Headers(response.headers);
  headers.delete("clear-site-data");
  headers.delete("service-worker-allowed");
  // A WebSocket upgrade is answered with its socket; see above.
  const webSocket = (response as { webSocket?: unknown }).webSocket;
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    ...(webSocket ? { webSocket } : {}),
  } as ResponseInit);
}

/**
 * A cookie's name: what precedes the first `=`. A pair without one has an
 * empty name, as browsers read it. In a `Cookie` header that makes it no
 * platform cookie; a `Set-Cookie` goes through `setCookieSentName` instead.
 */
function cookieName(pair: string): string {
  const equals = pair.indexOf("=");
  return equals === -1 ? "" : pair.slice(0, equals).trim();
}

/**
 * The name a `Set-Cookie` would come back under in a later `Cookie` header.
 *
 * Usually its own name. A nameless one (`=a=b`, or `a` with no `=` at all) is
 * sent back as its bare value, which a server then reads as `a=b` or `a`; so
 * for those the value's own leading name is what is checked. Without this,
 * `=better-auth.session_token=<t>` would pass as a cookie with no name and
 * could come back as the platform's session.
 *
 * Every leading `=` and whitespace is stripped first, so `==a=b` and `= =a=b`
 * are checked as `a` too. That is not a known server-side read (better-call
 * does not read them as `a`); it is margin around a reserved namespace, and
 * such forms are dropped to be safe. `\s` rather than SP and HTAB alone:
 * browsers trim only those two, but better-call trims cookie names with
 * `String.prototype.trim`, which also removes NBSP and other whitespace.
 */
function setCookieSentName(setCookie: string): string {
  const semicolon = setCookie.indexOf(";");
  const pair = semicolon === -1 ? setCookie : setCookie.slice(0, semicolon);
  const name = cookieName(pair);
  if (name !== "") return name;
  const value = pair.replace(/^[\s=]+/, "");
  const equals = value.indexOf("=");
  return (equals === -1 ? value : value.slice(0, equals)).trim();
}
