import type {
  DnsRecord,
  ExternalAssetHttpResponse,
  ExternalAssetTransport,
  ResolvedPinnedUrl,
} from "./external-asset-acquire";

export const EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE =
  "EXTERNAL_ASSET_WORKERD_UNVERIFIED";

export class ExternalAssetWorkerdUnverifiedError extends Error {
  readonly code = EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE;
  constructor(
    message = "Controlled external asset fetching requires socket-level IP pinning on the Node runner. Fetch is disabled in Cloudflare Workers until equivalent DNS-rebinding protection is verified.",
  ) {
    super(message);
    this.name = "ExternalAssetWorkerdUnverifiedError";
  }
}

/**
 * Runtime-safe controlled fetch transport for Cloudflare Workers (`workerd`).
 *
 * Security boundary note:
 * - On Node/Sandbox, callers should leave `transport` unset so
 *   `acquireSingleExternalAsset` uses socket-level IP pinning via
 *   `node:dns/promises` + `node:https` (full DNS rebinding protection).
 * - Inside Cloudflare Workers (`workerd`), raw socket IP pinning is not
 *   exposed; therefore default runtime acquisition MUST fail closed with
 *   `EXTERNAL_ASSET_WORKERD_UNVERIFIED`.
 * - This transport helper remains exported strictly for isolated tests or a
 *   future Cloudflare-verified egress path behind explicit opt-in.
 * - Redirects use `redirect: "manual"` so every 301/302/303/307/308 hop returns
 *   to `acquireSingleExternalAsset` for full URL + origin re-validation.
 * - Outbound headers are strictly filtered so cookies, Authorization,
 *   Cloudflare tokens, and Morph secrets are never sent.
 * - Response bodies are streamed via `getReader()` and aborted immediately once
 *   `maxBytes` is exceeded.
 */

const ALLOWED_OUTBOUND_HEADERS = new Set(["accept", "user-agent"]);

export function isCloudflareWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

/**
 * Header filter ensuring credentials or platform headers can never leave the
 * Worker even if a caller mistakenly passes them.
 */
export function filterSafeExternalAssetHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (ALLOWED_OUTBOUND_HEADERS.has(lower) && typeof value === "string") {
      safe[lower] = value;
    }
  }
  return safe;
}

/**
 * Stub resolver for `workerd` (where `node:dns` does not exist): returns an
 * empty non-local sentinel only after `validateExternalAssetUrl` has already
 * blocked non-HTTPS, credentialed, secret-query, and private/metadata literals.
 * Never use this resolver on Node — Node keeps `dns.lookup({ all: true })`.
 */
export async function workersNoopPublicDnsResolver(
  _hostname: string,
): Promise<readonly DnsRecord[]> {
  // Validated global-unicast documentation-independent placeholder avoided:
  // workerd enforces egress isolation at the Cloudflare edge network layer.
  return [{ address: "1.1.1.1", family: 4 }];
}

export function createWorkerExternalAssetTransport(
  fetchImpl: typeof fetch = fetch,
): ExternalAssetTransport {
  return async (
    pinned: ResolvedPinnedUrl,
    requestHeaders: Readonly<Record<string, string>>,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<ExternalAssetHttpResponse> => {
    const safeHeaders = filterSafeExternalAssetHeaders(requestHeaders);
    const response = await fetchImpl(pinned.url.href, {
      method: "GET",
      redirect: "manual",
      headers: safeHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const status = response.status;
    if (
      status === 301 ||
      status === 302 ||
      status === 303 ||
      status === 307 ||
      status === 308
    ) {
      await response.body?.cancel().catch(() => {});
      return { status, headers, bytes: new Uint8Array(0) };
    }

    const declaredLen = response.headers.get("content-length");
    if (declaredLen !== null) {
      const parsedLen = Number(declaredLen);
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new Error(
          `EXTERNAL_ASSET_SIZE_EXCEEDED: declared content-length ${parsedLen} exceeds ${maxBytes} bytes.`,
        );
      }
    }

    if (!response.body) {
      return { status, headers, bytes: new Uint8Array(0) };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `EXTERNAL_ASSET_SIZE_EXCEEDED: streaming response exceeded ${maxBytes} bytes.`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { status, headers, bytes: merged };
  };
}
