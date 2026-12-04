import { classifyPreviewAddressProbe } from "../preview-address-probe";

/**
 * The Sandbox SDK's own address for a `pv-` preview, kept in isolate memory.
 *
 * Every verified `pv-` request used to ask the preview's Durable Object for
 * that address (`getExposedPorts`, ~230 ms on staging 2026-12-04) before it
 * could be forwarded; a page's ~35-hop module import chain paid it on the
 * critical path each time. The address only changes when the port is exposed
 * again, so it is kept here for a short while.
 *
 * This holds an address, never a decision: the grant is verified on every
 * request before the address is looked at (preview-access-request.ts), and
 * nothing that reaches the browser changes. Only a present address is kept,
 * keyed by preview and preview parent host; an entry is dropped when it ages
 * out, when this isolate starts, stops or re-exposes that preview, and when
 * the SDK refuses it as stale (`410 STALE_PREVIEW_URL`) or revoked
 * (`404 INVALID_TOKEN`). A Theme's own 4xx/5xx says nothing about the
 * address and drops nothing.
 */

export const PREVIEW_SDK_URL_CACHE_MAX_ENTRIES = 256;
export const PREVIEW_SDK_URL_CACHE_MAX_AGE_MS = 60_000;

type Entry = Readonly<{ previewId: string; url: string; storedAt: number }>;

export class PreviewSdkUrlCache {
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #maxAgeMs: number;
  readonly #now: () => number;

  constructor(
    options: {
      maxEntries?: number;
      maxAgeMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.#maxEntries = options.maxEntries ?? PREVIEW_SDK_URL_CACHE_MAX_ENTRIES;
    this.#maxAgeMs = options.maxAgeMs ?? PREVIEW_SDK_URL_CACHE_MAX_AGE_MS;
    this.#now = options.now ?? Date.now;
  }

  get(previewId: string, previewParentHostname: string): string | null {
    const key = cacheKey(previewId, previewParentHostname);
    const entry = this.#entries.get(key);
    if (!entry) return null;
    if (this.#now() - entry.storedAt >= this.#maxAgeMs) {
      this.#entries.delete(key);
      return null;
    }
    // Most recently used last, so the oldest use is the first evicted.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.url;
  }

  set(previewId: string, previewParentHostname: string, url: string): void {
    const key = cacheKey(previewId, previewParentHostname);
    this.#entries.delete(key);
    this.#entries.set(key, { previewId, url, storedAt: this.#now() });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  forget(previewId: string, previewParentHostname: string): void {
    this.#entries.delete(cacheKey(previewId, previewParentHostname));
  }

  /** Drops every entry of one preview, whatever its parent host. */
  forgetPreview(previewId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.previewId === previewId) this.#entries.delete(key);
    }
  }
}

function cacheKey(previewId: string, previewParentHostname: string): string {
  return JSON.stringify([previewId, previewParentHostname]);
}

/** The SDK's refusal bodies are a short JSON object; read no more than this. */
const REFUSAL_BODY_LIMIT = 1024;
const REFUSAL_READ_TIMEOUT_MS = 250;

/**
 * Whether a response is the SDK refusing the address itself, read from a
 * copy so the response sent on keeps its body. Anything that is not exactly
 * one of the two refusals, a slow or long body included, is not one.
 */
async function isSdkAddressRefusal(response: Response): Promise<boolean> {
  if (response.status !== 404 && response.status !== 410) return false;
  if (!response.headers.get("content-type")?.includes("application/json")) {
    return false;
  }
  const reader = response.clone().body?.getReader();
  if (!reader) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([
    (async (): Promise<string | null> => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > REFUSAL_BODY_LIMIT) return null;
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      return body &&
        typeof body === "object" &&
        typeof (body as { code?: unknown }).code === "string"
        ? (body as { code: string }).code
        : null;
    })(),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REFUSAL_READ_TIMEOUT_MS);
    }),
  ])
    .catch((): null => null)
    .finally(() => {
      clearTimeout(timer);
      void reader.cancel().catch(() => {});
    });
  return classifyPreviewAddressProbe(response.status, code) === "stale";
}

/** The verified request, sent to the SDK address instead of the `pv-` one. */
function addressedTo(request: Request, sdkUrl: string): Request {
  const target = new URL(request.url);
  const internal = new URL(sdkUrl);
  target.protocol = internal.protocol;
  target.host = internal.host;
  return new Request(target, request);
}

/**
 * Sends an already verified `pv-` request to its preview's SDK address,
 * looked up once and then served from `cache`. Null when the preview has no
 * exposed address (not running).
 *
 * When a cached address is refused by the SDK as stale or revoked, it is
 * dropped, looked up again and the request sent once more, only for a GET or
 * HEAD that is not a WebSocket upgrade: those carry no body and change
 * nothing, so sending one twice is safe. Anything else gets the refusal as
 * it came, and the next request looks the address up afresh.
 */
export async function forwardThroughCachedSdkUrl(args: {
  cache: PreviewSdkUrlCache;
  previewId: string;
  previewParentHostname: string;
  /** The verified request, already stripped of platform credentials. */
  request: Request;
  /** The preview's current SDK address, from its Durable Object. */
  resolve: () => Promise<string | null>;
  /** Sends a request addressed to the SDK host into its container. */
  send: (request: Request) => Promise<Response | null>;
}): Promise<Response | null> {
  const { cache, previewId, previewParentHostname, request } = args;
  const lookUp = async (): Promise<string | null> => {
    const url = await args.resolve();
    if (url) cache.set(previewId, previewParentHostname, url);
    return url;
  };

  const cached = cache.get(previewId, previewParentHostname);
  const sdkUrl = cached ?? (await lookUp());
  if (!sdkUrl) return null;
  const response = await args.send(addressedTo(request, sdkUrl));
  if (!response || !(await isSdkAddressRefusal(response))) return response;

  cache.forget(previewId, previewParentHostname);
  const replayable =
    cached !== null &&
    (request.method === "GET" || request.method === "HEAD") &&
    request.headers.get("upgrade")?.toLowerCase() !== "websocket";
  if (!replayable) return response;

  void response.body?.cancel().catch(() => {});
  const fresh = await lookUp();
  if (!fresh) return null;
  const retried = await args.send(addressedTo(request, fresh));
  if (retried && (await isSdkAddressRefusal(retried))) {
    cache.forget(previewId, previewParentHostname);
  }
  return retried;
}
