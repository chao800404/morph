/**
 * Page caching (ISR) for a Theme Worker, on Cloudflare's own Worker cache.
 *
 * An author turns it on the way Cloudflare documents (`cache.enabled` in the
 * project's Worker config, or Astro's `cacheCloudflare()` provider) and says
 * per page how long with the response's cache headers. Cloudflare then keeps
 * the answers in front of the Theme Worker and refreshes them in the
 * background. Morph adds the three things that cache does not know:
 *
 * - **Which release and content a page belongs to.** A publish that changes
 *   content only keeps the Worker version, which is all the default key
 *   separates, so Core names the key (`cf.cacheKey`): release, build, content
 *   publication and full URL. A rollback changes the key back, and nothing
 *   the newer release cached is served again. The key replaces the path and
 *   query in Cloudflare's, so both must be in it.
 * - **Who is asking.** Cloudflare serves one visitor's page to another with a
 *   different cookie. Core has the callee's cache skipped for every request
 *   that carries a cookie or a credential.
 * - **What the author did not mark.** Cloudflare keeps an answer without
 *   cache headers for two hours. A Morph-owned module in front of the build's
 *   entry marks such an answer `no-store`, as Astro's adapter does itself.
 *
 * Measured against service bindings on 2026-12-23. What the shopper's browser
 * and the zone's cache are told is unchanged (`THEME_RESPONSE_CACHE_CONTROL`).
 */

/**
 * The module's path in the deployed Worker's module graph. A build output
 * holding a file at this path is refused rather than overwritten.
 */
export const THEME_PAGE_CACHE_MODULE = "__morph_page_cache.mjs";

/** Whether a build's Worker config turns the Worker's own cache on. */
export function workerConfigCachesPages(
  workerConfig: Readonly<Record<string, unknown>>,
): boolean {
  const cache = workerConfig.cache;
  return (
    typeof cache === "object" &&
    cache !== null &&
    (cache as { enabled?: unknown }).enabled === true
  );
}

/** Request headers that make an answer one visitor's, or part of one. */
const PERSONAL_REQUEST_HEADERS = ["cookie", "authorization", "range"] as const;

/**
 * How Core's call to a Theme Worker uses that Worker's cache.
 *
 * Asked for every Theme, whether or not its build caches: during a deploy
 * swap the Worker that answers can be another release's, one that does.
 *
 * `request` is the request as the Theme will see it, after Core dropped its
 * own credentials from it: a visitor who carries only those is anonymous to
 * the Theme.
 */
export function themeWorkerCacheInit(
  request: Request,
  resolved: Readonly<{
    storefrontId: string;
    releaseId: string;
    themeBuildId: string;
    contentPublicationId?: string | null;
  }>,
): RequestInit | undefined {
  // Never answered from the cache, and an upgrade's request must stay as it is.
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.has("upgrade")
  ) {
    return undefined;
  }
  if (
    request.method === "HEAD" ||
    PERSONAL_REQUEST_HEADERS.some((name) => request.headers.has(name))
  ) {
    return { cache: "no-store" };
  }
  const cf = (request as { cf?: Record<string, unknown> }).cf;
  return {
    // `cf` in an init replaces the request's, whose place and device a Theme
    // may read.
    cf: {
      ...cf,
      cacheKey: JSON.stringify([
        "morph-page-v1",
        resolved.storefrontId,
        resolved.releaseId,
        resolved.themeBuildId,
        resolved.contentPublicationId ?? null,
        request.url,
      ]),
    },
  } as RequestInit;
}

/**
 * Source of the Morph-owned Worker entry in front of a caching build's own.
 * Platform code, constant but for the entry's path. It changes one thing: an
 * answer that says nothing about caching is marked `no-store`. The body is
 * handed on unread, so a streamed render stays streamed.
 */
export function themePageCacheModuleSource(mainModule: string): string {
  return `// Morph page cache default. Written by Morph's deployer; not Theme code.
import theme from ${JSON.stringify(`./${mainModule}`)};

const DECLARES = ["Cloudflare-CDN-Cache-Control", "CDN-Cache-Control", "Cache-Control"];

export default {
  async fetch(request, env, ctx) {
    // A class (WorkerEntrypoint style) is constructed with (ctx, env).
    const response =
      typeof theme === "function"
        ? await new theme(ctx, env).fetch(request)
        : await theme.fetch(request, env, ctx);
    if (
      response.status === 101 ||
      response.webSocket ||
      DECLARES.some((name) => response.headers.has(name))
    ) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
`;
}

/** The entry a deployed Worker starts at, before any build match module. */
export function themeWorkerEntryModule(
  plan: Readonly<{ mainModule: string; cachePages?: true }>,
): string {
  return plan.cachePages ? THEME_PAGE_CACHE_MODULE : plan.mainModule;
}
