/**
 * A page's request to another host while Astro prerenders it, asked through
 * the build's content server (which passes it to external-host-gateway.ts).
 * Its source is written into the prerender bundle, so it uses nothing outside
 * itself.
 *
 * It answers as `fetch` does: a status is the host's own, and only a host
 * that is not allowed or cannot be reached throws. Redirects are followed
 * here, one checked request at a time, because the next address may be
 * another host.
 */
export async function fetchPrerenderExternal(input: {
  request: Request;
  /** Where the build's own server passes requests on. */
  forwardUrl: string;
  send: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<Response> {
  const { request, forwardUrl, send } = input;
  const headers = new Headers(request.headers);
  let method = request.method;
  let body =
    request.body === null ? undefined : await request.clone().arrayBuffer();
  let url = new URL(request.url);
  for (let redirects = 0; ; redirects += 1) {
    url.hash = "";
    headers.set("x-morph-external-url", url.href);
    const response = await send(forwardUrl, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: request.signal,
    });
    const refused = response.headers.get("x-morph-external-refused");
    if (refused) {
      throw new TypeError(
        refused === "NOT_APPROVED"
          ? `morph prerender: a request to ${url.origin} is not allowed while prerendering. An admin can allow it in Settings > External hosts, then publish again.`
          : `morph prerender: a request to ${url.origin} failed while prerendering (${refused}).`,
      );
    }
    const location = response.headers.get("location");
    if (
      ![301, 302, 303, 307, 308].includes(response.status) ||
      location === null ||
      request.redirect === "manual"
    ) {
      Object.defineProperties(response, {
        url: { value: url.href, configurable: true, enumerable: true },
        redirected: {
          value: redirects > 0,
          configurable: true,
          enumerable: true,
        },
      });
      return response;
    }
    await response.body?.cancel();
    if (request.redirect === "error" || redirects === 20) {
      throw new TypeError(
        `morph prerender: ${url.origin} redirected${redirects ? " too many times" : ""}.`,
      );
    }
    const next = new URL(location, url);
    if (
      (response.status === 303 && method !== "GET" && method !== "HEAD") ||
      (response.status < 303 && method === "POST")
    ) {
      method = "GET";
      body = undefined;
      for (const name of [...headers.keys()])
        if (name.startsWith("content-")) headers.delete(name);
    }
    if (next.origin !== url.origin)
      for (const name of ["authorization", "cookie", "proxy-authorization"])
        headers.delete(name);
    url = next;
  }
}

/**
 * The build's own `fetch`, for a content loader that sends one of the site's
 * secrets: its code holds a placeholder, and only Morph's gateway puts the
 * value in its place. Every other request leaves as it always did. Written
 * into the build by source too.
 */
export function fetchWithSiteSecrets(input: {
  fetch: typeof fetch;
  forwardUrl: string;
  forward: typeof fetchPrerenderExternal;
  read(origin: string, method: string, response: Response): void;
}): typeof fetch {
  const carriesPlaceholder = (headers: Headers) =>
    [...headers.values()].some((value) => {
      const basic = /^basic\s+([a-z0-9+/=]+)$/i.exec(value)?.[1];
      try {
        return /morph-secret-\w+-end/.test(basic ? atob(basic) : value);
      } catch {
        return false;
      }
    });
  return async (target, init) => {
    const headers = new Headers(
      init?.headers ?? (target instanceof Request ? target.headers : undefined),
    );
    if (headers.has("x-morph-external-url") || !carriesPlaceholder(headers))
      return input.fetch(target, init);
    return input.forward({
      request: new Request(target, init),
      forwardUrl: input.forwardUrl,
      send: async (url, options) => {
        const response = await input.fetch(url, options);
        const asked = new Headers(options.headers).get("x-morph-external-url");
        input.read(new URL(asked!).origin, options.method!, response);
        return response;
      },
    });
  };
}
