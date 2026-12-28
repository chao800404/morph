import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import {
  calculateThemeSourceSha256,
} from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import { readImageDimensions } from "@/lib/storefront/theme-image-dimensions";
import { checkThemePublicBytes } from "@/lib/storefront/theme-public-bytes";
import {
  EXTERNAL_ASSET_LIMITS,
  canonicalExternalAssetKey,
  maxBytesForExternalAssetKind,
  redactExternalAssetUrlForLog,
  validateExternalAssetUrl,
  type ExternalAssetKind,
  type ThemeExternalAssetManifestEntry,
} from "./external-asset-types";

export type ResolvedPinnedUrl = Readonly<{
  url: URL;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}>;

export type ExternalAssetHttpResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  bytes: Uint8Array;
}>;

export type ExternalAssetTransport = (
  pinned: ResolvedPinnedUrl,
  requestHeaders: Readonly<Record<string, string>>,
  timeoutMs: number,
  maxBytes: number,
) => Promise<ExternalAssetHttpResponse>;

export type DnsRecord = Readonly<{ address: string; family?: number }>;

export function isPublicIpAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map(Number);
    const a = parts[0]!;
    const b = parts[1]!;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && parts[2] === 100) return false;
    if (a === 203 && b === 0 && parts[2] === 113) return false;
    if (a === 192 && b === 88 && parts[2] === 99) return false;
    if (a >= 224) return false;
    return true;
  }
  if (family === 6 && !ip.includes("%")) {
    // Only native global unicast addresses. Canonicalize before checking
    // reserved and transition ranges, including IPv4-mapped forms.
    const normalized = new URL("https://[" + ip + "]/").hostname.slice(1, -1);
    const [first, second] = normalized.split(":");
    const prefix = Number.parseInt(first!, 16);
    const subnet = Number.parseInt(second || "0", 16);
    if (!(prefix >= 0x2000 && prefix <= 0x3fff)) return false;
    if (prefix === 0x2001 && (subnet < 0x200 || subnet === 0xdb8)) return false;
    if (prefix === 0x2002 || prefix === 0x3fff) return false;
    return true;
  }
  return false;
}

/**
 * Validates URL syntax, HTTPS-only, secret/credential refusal, user-confirmed
 * origin authorization, AND resolves DNS checking every returned record is
 * publicly routable. Returns the pinned IP for socket-level DNS rebinding
 * protection on Node/Sandbox.
 */
export async function validateAndPinExternalAssetUrl(
  rawUrl: string,
  options: Readonly<{
    approvedOrigins: ReadonlySet<string>;
    resolver?: (hostname: string) => Promise<readonly DnsRecord[]>;
  }>,
): Promise<ResolvedPinnedUrl> {
  const parsed = validateExternalAssetUrl(rawUrl);
  if (!options.approvedOrigins.has(parsed.origin)) {
    throw new Error(
      `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: origin ${parsed.origin} has not been confirmed by the user (${redactExternalAssetUrlForLog(rawUrl)}).`,
    );
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  const ipLiteralFamily = net.isIP(bareHost);
  if (ipLiteralFamily === 4 || ipLiteralFamily === 6) {
    if (!isPublicIpAddress(bareHost)) {
      throw new Error(
        `EXTERNAL_ASSET_IP_BLOCKED: non-public IP literal ${bareHost}.`,
      );
    }
    return {
      url: parsed,
      pinnedAddress: bareHost,
      pinnedFamily: ipLiteralFamily,
    };
  }
  const resolver =
    options.resolver ?? ((host: string) => dns.lookup(host, { all: true }));
  const records = await resolver(bareHost);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(
      `EXTERNAL_ASSET_DNS_FAILED: no DNS records found for ${bareHost}.`,
    );
  }
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw new Error(
        `EXTERNAL_ASSET_IP_BLOCKED: host ${bareHost} resolved to non-public address.`,
      );
    }
  }
  const chosen = records[0]!;
  const family = net.isIP(chosen.address);
  if (family !== 4 && family !== 6) {
    throw new Error(
      `EXTERNAL_ASSET_DNS_FAILED: invalid IP family returned for ${bareHost}.`,
    );
  }
  return {
    url: parsed,
    pinnedAddress: chosen.address,
    pinnedFamily: family,
  };
}

const startsWithBytes = (
  bytes: Uint8Array,
  signature: readonly number[],
  offset = 0,
): boolean =>
  bytes.byteLength >= offset + signature.length &&
  signature.every((byte, idx) => bytes[offset + idx] === byte);

const asciiBytes = (text: string): number[] =>
  [...text].map((ch) => ch.charCodeAt(0));

export function detectFontFormat(
  bytes: Uint8Array,
): { mimeType: string; ext: string } | null {
  if (startsWithBytes(bytes, asciiBytes("wOF2"))) {
    return { mimeType: "font/woff2", ext: "woff2" };
  }
  if (startsWithBytes(bytes, asciiBytes("wOFF"))) {
    return { mimeType: "font/woff", ext: "woff" };
  }
  if (startsWithBytes(bytes, asciiBytes("OTTO"))) {
    return { mimeType: "font/otf", ext: "otf" };
  }
  if (
    startsWithBytes(bytes, [0x00, 0x01, 0x00, 0x00]) ||
    startsWithBytes(bytes, asciiBytes("true"))
  ) {
    return { mimeType: "font/ttf", ext: "ttf" };
  }
  return null;
}

export function inferExternalAssetKind(
  urlObj: URL,
  contentType: string,
): ExternalAssetKind | null {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (
    mime.startsWith("font/") ||
    /\.(?:woff2|woff|ttf|otf)$/i.test(urlObj.pathname)
  ) {
    return "font";
  }
  if (mime === "text/css" || urlObj.pathname.startsWith("/css")) {
    return "font-stylesheet";
  }
  if (mime.includes("json") || urlObj.pathname.startsWith("/metadata/")) {
    return "font-metadata";
  }
  return null;
}

/**
 * Extracts validated `https://` font URLs referenced inside a CSS stylesheet
 * (such as Google Fonts CSS2 `@font-face` rules) so they can be fetched in
 * the same controlled acquisition round.
 */
export function extractFontUrlsFromCss(
  cssText: string,
  baseUrl: string,
): string[] {
  const urls = new Set<string>();
  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(cssText)) !== null) {
    const raw = (match[2] ?? "").trim();
    if (!raw || raw.startsWith("data:")) continue;
    try {
      const resolved = new URL(raw, baseUrl);
      if (resolved.protocol === "https:") {
        urls.add(resolved.href);
      }
    } catch {
      // Ignore malformed css url().
    }
  }
  return [...urls];
}

const IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/gif": "gif",
};

export function validateExternalAssetBytes(
  kind: ExternalAssetKind,
  rawMimeType: string,
  bytes: Uint8Array,
  finalUrl: URL,
): {
  mimeType: string;
  width?: number;
  height?: number;
} {
  const limit = maxBytesForExternalAssetKind(kind);
  if (bytes.byteLength === 0 || bytes.byteLength > limit) {
    throw new Error(
      `EXTERNAL_ASSET_SIZE_INVALID: ${kind} size ${bytes.byteLength} violates limit ${limit} for ${redactExternalAssetUrlForLog(finalUrl.href)}.`,
    );
  }
  const mime = rawMimeType.split(";")[0]!.trim().toLowerCase();
  if (kind === "image") {
    // Image CDNs can negotiate WebP but retain the original PNG/JPEG
    // Content-Type. Only recognize an intact RIFF envelope, then run the
    // same image signature, dimension and pixel limits as declared WebP.
    const negotiatedWebp =
      (mime === "image/png" || mime === "image/jpeg") &&
      bytes.length >= 20 &&
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        .getUint32(4, true) === bytes.length - 8 &&
      checkThemePublicBytes("src/assets/external-check.webp", bytes).ok;
    const imageMime = negotiatedWebp ? "image/webp" : mime;
    const ext = IMAGE_EXT_BY_MIME[imageMime];
    if (!ext) {
      throw new Error(
        `EXTERNAL_ASSET_MIME_REFUSED: unsupported image MIME "${mime}" for ${redactExternalAssetUrlForLog(finalUrl.href)}.`,
      );
    }
    const verdict = checkThemePublicBytes(
      `src/assets/external-check.${ext}`,
      bytes,
    );
    if (!verdict.ok) {
      throw new Error(
        `EXTERNAL_ASSET_IMAGE_INVALID: ${verdict.message} (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    const dims = readImageDimensions(ext, bytes);
    return {
      mimeType: imageMime,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }
  if (kind === "font") {
    const detected = detectFontFormat(bytes);
    if (!detected) {
      throw new Error(
        `EXTERNAL_ASSET_FONT_INVALID: bytes do not match a supported font signature (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    return { mimeType: detected.mimeType };
  }
  if (kind === "font-metadata") {
    if (bytes.includes(0)) {
      throw new Error(
        `EXTERNAL_ASSET_METADATA_INVALID: null byte in JSON metadata (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(
        `EXTERNAL_ASSET_METADATA_INVALID: invalid UTF-8 (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    if (/^\s*<!doctype|^\s*<html/i.test(text)) {
      throw new Error(
        `EXTERNAL_ASSET_METADATA_INVALID: HTML received instead of JSON (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `EXTERNAL_ASSET_METADATA_INVALID: malformed JSON (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(
        `EXTERNAL_ASSET_METADATA_INVALID: metadata must be a JSON object (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    return { mimeType: "application/json; charset=utf-8" };
  }
  if (kind === "font-stylesheet") {
    if (bytes.includes(0)) {
      throw new Error(
        `EXTERNAL_ASSET_CSS_INVALID: null byte in font stylesheet (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(
        `EXTERNAL_ASSET_CSS_INVALID: invalid UTF-8 (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    if (!text.includes("@font-face") && !text.includes("font-family")) {
      throw new Error(
        `EXTERNAL_ASSET_CSS_INVALID: stylesheet does not contain @font-face rules (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    if (/<html|<script|javascript:/i.test(text)) {
      throw new Error(
        `EXTERNAL_ASSET_CSS_INVALID: forbidden HTML or script token in stylesheet (${redactExternalAssetUrlForLog(finalUrl.href)}).`,
      );
    }
    return { mimeType: "text/css; charset=utf-8" };
  }
  throw new Error(`EXTERNAL_ASSET_KIND_UNSUPPORTED: ${String(kind)}`);
}

function defaultPinnedHttpsTransport(
  pinned: ResolvedPinnedUrl,
  requestHeaders: Readonly<Record<string, string>>,
  timeoutMs: number,
  maxBytes: number,
): Promise<ExternalAssetHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        hostname: pinned.url.hostname.replace(/^\[|\]$/g, ""),
        port: pinned.url.port ? Number(pinned.url.port) : 443,
        path: pinned.url.pathname + pinned.url.search,
        method: "GET",
        headers: { ...requestHeaders },
        timeout: timeoutMs,
        // Pin the socket strictly to the pre-validated public IP (anti DNS rebinding).
        lookup: (_hostname, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [
              { address: pinned.pinnedAddress, family: pinned.pinnedFamily },
            ]);
          } else {
            cb(null, pinned.pinnedAddress, pinned.pinnedFamily);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = res.headers;
        if (
          status === 301 ||
          status === 302 ||
          status === 303 ||
          status === 307 ||
          status === 308
        ) {
          res.destroy();
          resolve({ status, headers, bytes: new Uint8Array(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let aborted = false;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            aborted = true;
            res.destroy();
            req.destroy();
            reject(
              new Error(
                `EXTERNAL_ASSET_SIZE_EXCEEDED: streaming response exceeded ${maxBytes} bytes.`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => {
          if (!aborted) reject(err);
        });
        res.on("end", () => {
          if (!aborted) {
            const buf = Buffer.concat(chunks);
            resolve({
              status,
              headers,
              bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(
        new Error(
          `EXTERNAL_ASSET_TIMEOUT: request timed out after ${timeoutMs}ms.`,
        ),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

export type AcquireExternalAssetRequest = Readonly<{
  url: string;
  expectedKind?: ExternalAssetKind | null;
  varyUserAgent?: string | null;
}>;

export type AcquiredExternalAsset = Readonly<{
  entry: ThemeExternalAssetManifestEntry;
  bytes: Uint8Array;
}>;

export async function acquireSingleExternalAsset(
  request: AcquireExternalAssetRequest,
  options: Readonly<{
    approvedOrigins: ReadonlySet<string>;
    timeoutMs?: number;
    maxRedirects?: number;
    maxBytesOverride?: number;
    resolver?: (hostname: string) => Promise<readonly DnsRecord[]>;
    transport?: ExternalAssetTransport;
    headerObserver?: (headers: Readonly<Record<string, string>>) => void;
    nowIso?: string;
  }>,
): Promise<AcquiredExternalAsset> {
  const timeoutMs =
    options.timeoutMs ?? EXTERNAL_ASSET_LIMITS.requestTimeoutMs;
  const maxRedirects = options.maxRedirects ?? EXTERNAL_ASSET_LIMITS.maxRedirects;
  const transport = options.transport ?? defaultPinnedHttpsTransport;

  // Strict outbound header allowlist: never forward cookies, Authorization,
  // Cloudflare headers, or Morph internal tokens.
  const requestHeaders: Record<string, string> = {
    accept:
      request.expectedKind === "image"
        ? "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5"
        : request.expectedKind === "font-metadata"
          ? "application/json"
          : request.expectedKind === "font-stylesheet"
            ? "text/css,*/*;q=0.5"
            : "*/*",
  };
  const varyUserAgent =
    typeof request.varyUserAgent === "string" && request.varyUserAgent.trim()
      ? request.varyUserAgent
          .trim()
          .slice(0, EXTERNAL_ASSET_LIMITS.maxVaryUserAgentLength)
      : undefined;
  if (varyUserAgent && request.expectedKind === "font-stylesheet") {
    requestHeaders["user-agent"] = varyUserAgent;
  }
  options.headerObserver?.({ ...requestHeaders });

  const normalizedRequestUrl = validateExternalAssetUrl(request.url);
  let currentUrl = normalizedRequestUrl.href;
  let finalResponse: ExternalAssetHttpResponse | null = null;
  let finalUrl = currentUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const pinned = await validateAndPinExternalAssetUrl(currentUrl, {
      approvedOrigins: options.approvedOrigins,
      resolver: options.resolver,
    });
    const maxBytes =
      options.maxBytesOverride ??
      (request.expectedKind
        ? maxBytesForExternalAssetKind(request.expectedKind)
        : EXTERNAL_ASSET_LIMITS.maxSingleImageBytes);
    const res = await transport(pinned, requestHeaders, timeoutMs, maxBytes);
    if (
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308
    ) {
      if (hop === maxRedirects) {
        throw new Error(
          `EXTERNAL_ASSET_REDIRECT_LIMIT: exceeded ${maxRedirects} redirects for ${redactExternalAssetUrlForLog(normalizedRequestUrl.href)}.`,
        );
      }
      const rawLoc = res.headers.location ?? res.headers["Location"];
      const loc = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!loc || typeof loc !== "string") {
        throw new Error(
          `EXTERNAL_ASSET_REDIRECT_INVALID: missing Location header from ${redactExternalAssetUrlForLog(currentUrl)}.`,
        );
      }
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.protocol !== "https:") {
        throw new Error(
          `EXTERNAL_ASSET_PROTOCOL_REFUSED: redirect downgrade to ${nextUrl.protocol} refused (${redactExternalAssetUrlForLog(nextUrl.href)}).`,
        );
      }
      currentUrl = nextUrl.href;
      continue;
    }
    finalResponse = res;
    finalUrl = currentUrl;
    break;
  }

  if (!finalResponse || finalResponse.status < 200 || finalResponse.status >= 300) {
    throw new Error(
      `EXTERNAL_ASSET_HTTP_FAILED: HTTP ${finalResponse?.status ?? 0} for ${redactExternalAssetUrlForLog(finalUrl)}.`,
    );
  }

  const rawContentType = finalResponse.headers["content-type"];
  const contentType = Array.isArray(rawContentType)
    ? rawContentType[0] ?? ""
    : String(rawContentType ?? "");
  const finalUrlObj = new URL(finalUrl);
  const kind =
    request.expectedKind ?? inferExternalAssetKind(finalUrlObj, contentType);
  if (!kind) {
    throw new Error(
      `EXTERNAL_ASSET_KIND_REFUSED: cannot classify content-type "${contentType}" from ${redactExternalAssetUrlForLog(finalUrl)}.`,
    );
  }

  const validated = validateExternalAssetBytes(
    kind,
    contentType,
    finalResponse.bytes,
    finalUrlObj,
  );
  const digest = calculateThemeSourceSha256(finalResponse.bytes);
  const entry: ThemeExternalAssetManifestEntry = {
    requestUrl: normalizedRequestUrl.href,
    finalUrl: finalUrlObj.href,
    kind,
    digest,
    sizeBytes: finalResponse.bytes.byteLength,
    mimeType: validated.mimeType,
    ...(kind === "font-stylesheet" && varyUserAgent ? { varyUserAgent } : {}),
    ...(validated.width !== undefined ? { width: validated.width } : {}),
    ...(validated.height !== undefined ? { height: validated.height } : {}),
    acquiredAt: options.nowIso ?? new Date().toISOString(),
    origin: normalizedRequestUrl.origin,
  };
  return { entry, bytes: finalResponse.bytes };
}

export type ExternalAssetDiff = Readonly<{
  added: readonly ThemeExternalAssetManifestEntry[];
  updated: readonly Readonly<{
    previous: ThemeExternalAssetManifestEntry;
    next: ThemeExternalAssetManifestEntry;
  }>[];
  unchanged: readonly ThemeExternalAssetManifestEntry[];
  removed: readonly ThemeExternalAssetManifestEntry[];
}>;

export function diffExternalAssetManifests(
  previous: readonly ThemeExternalAssetManifestEntry[],
  next: readonly ThemeExternalAssetManifestEntry[],
): ExternalAssetDiff {
  const prevByKey = new Map(
    previous.map((e) => [
      canonicalExternalAssetKey(e.requestUrl, e.varyUserAgent),
      e,
    ]),
  );
  const nextByKey = new Map(
    next.map((e) => [
      canonicalExternalAssetKey(e.requestUrl, e.varyUserAgent),
      e,
    ]),
  );
  const added: ThemeExternalAssetManifestEntry[] = [];
  const updated: {
    previous: ThemeExternalAssetManifestEntry;
    next: ThemeExternalAssetManifestEntry;
  }[] = [];
  const unchanged: ThemeExternalAssetManifestEntry[] = [];
  const removed: ThemeExternalAssetManifestEntry[] = [];

  for (const [key, entry] of nextByKey) {
    const prev = prevByKey.get(key);
    if (!prev) added.push(entry);
    else if (prev.digest !== entry.digest || prev.finalUrl !== entry.finalUrl) {
      updated.push({ previous: prev, next: entry });
    } else {
      unchanged.push(entry);
    }
  }
  for (const [key, prev] of prevByKey) {
    if (!nextByKey.has(key)) removed.push(prev);
  }
  return { added, updated, unchanged, removed };
}

export type AcquireConfirmedExternalAssetsResult = Readonly<{
  entries: ThemeExternalAssetManifestEntry[];
  diff: ExternalAssetDiff;
  r2Ops: Readonly<{
    puts: number;
    gets: number;
    skippedDedup: number;
  }>;
  acquireMs: number;
  discoveredFontUrls: string[];
}>;

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = await fn(items[idx]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () =>
      worker(),
    ),
  );
  return results;
}

/**
 * Acquires explicitly confirmed external assets into the existing R2 source
 * blob store (`theme-source/<sha256>`) with SHA-256 deduplication.
 *
 * When a stylesheet (`font-stylesheet`) is acquired, referenced `https://`
 * font files are extracted and acquired automatically if their origins are in
 * `approvedOrigins` (otherwise listed in `discoveredFontUrls` so the caller
 * can ask the user to confirm the additional origin).
 */
export async function acquireConfirmedExternalAssets(
  requests: readonly AcquireExternalAssetRequest[],
  options: Readonly<{
    approvedOrigins: ReadonlySet<string>;
    blobStore: ThemeSourceBlobStore;
    previousEntries?: readonly ThemeExternalAssetManifestEntry[];
    knownDigests?: ReadonlySet<string>;
    concurrency?: number;
    timeoutMs?: number;
    maxRedirects?: number;
    resolver?: (hostname: string) => Promise<readonly DnsRecord[]>;
    transport?: ExternalAssetTransport;
    nowIso?: string;
    followCssFonts?: boolean;
  }>,
): Promise<AcquireConfirmedExternalAssetsResult> {
  const startedAt = Date.now();
  const known = new Set<string>(options.knownDigests ?? []);
  for (const prev of options.previousEntries ?? []) known.add(prev.digest);

  const uniqueRequests = new Map<string, AcquireExternalAssetRequest>();
  for (const req of requests) {
    const parsed = validateExternalAssetUrl(req.url);
    const varyUa =
      req.expectedKind === "font-stylesheet" && req.varyUserAgent?.trim()
        ? req.varyUserAgent.trim()
        : undefined;
    const key = canonicalExternalAssetKey(parsed.href, varyUa);
    if (!uniqueRequests.has(key)) {
      uniqueRequests.set(key, {
        ...req,
        url: parsed.href,
        varyUserAgent: varyUa,
      });
    }
  }
  if (uniqueRequests.size > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
    throw new Error(
      `EXTERNAL_ASSET_LIMIT_EXCEEDED: ${uniqueRequests.size} requested external assets exceeds ${EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme}.`,
    );
  }

  let r2Puts = 0;
  let r2Gets = 0;
  let skippedDedup = 0;
  let totalBytes = 0;
  const acquiredMap = new Map<string, ThemeExternalAssetManifestEntry>();
  const discoveredFontUrls = new Set<string>();
  const pending = [...uniqueRequests.values()];

  const persistIfNew = async (acquired: AcquiredExternalAsset) => {
    totalBytes += acquired.entry.sizeBytes;
    if (totalBytes > EXTERNAL_ASSET_LIMITS.maxTotalBytes) {
      throw new Error(
        `EXTERNAL_ASSET_LIMIT_EXCEEDED: total external assets (${totalBytes} bytes) exceed ${EXTERNAL_ASSET_LIMITS.maxTotalBytes} bytes.`,
      );
    }
    const key = canonicalExternalAssetKey(
      acquired.entry.requestUrl,
      acquired.entry.varyUserAgent,
    );
    acquiredMap.set(key, acquired.entry);

    if (known.has(acquired.entry.digest)) {
      skippedDedup += 1;
    } else {
      const created = await options.blobStore.putImmutable({
        digest: acquired.entry.digest,
        content: acquired.bytes,
        mimeType: acquired.entry.mimeType,
      });
      if (created) r2Puts += 1;
      else skippedDedup += 1;
      known.add(acquired.entry.digest);
    }

    if (acquired.entry.kind === "font-stylesheet") {
      const cssText = new TextDecoder("utf-8", { fatal: true }).decode(
        acquired.bytes,
      );
      for (const fontUrl of extractFontUrlsFromCss(
        cssText,
        acquired.entry.finalUrl,
      )) {
        discoveredFontUrls.add(fontUrl);
      }
    }
  };

  const firstBatch = await runWithConcurrency(
    pending,
    options.concurrency ?? EXTERNAL_ASSET_LIMITS.maxConcurrency,
    (req) =>
      acquireSingleExternalAsset(req, {
        approvedOrigins: options.approvedOrigins,
        timeoutMs: options.timeoutMs,
        maxRedirects: options.maxRedirects,
        resolver: options.resolver,
        transport: options.transport,
        nowIso: options.nowIso,
      }),
  );
  for (const item of firstBatch) {
    await persistIfNew(item);
  }

  if (options.followCssFonts !== false && discoveredFontUrls.size > 0) {
    const fontReqs: AcquireExternalAssetRequest[] = [];
    for (const url of discoveredFontUrls) {
      let parsed: URL;
      try {
        parsed = validateExternalAssetUrl(url);
      } catch {
        continue;
      }
      if (!options.approvedOrigins.has(parsed.origin)) continue;
      const key = canonicalExternalAssetKey(parsed.href, undefined);
      if (acquiredMap.has(key)) continue;
      fontReqs.push({ url: parsed.href, expectedKind: "font" });
    }
    if (
      acquiredMap.size + fontReqs.length >
      EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme
    ) {
      throw new Error(
        `EXTERNAL_ASSET_LIMIT_EXCEEDED: stylesheet expanded total assets beyond ${EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme}.`,
      );
    }
    if (fontReqs.length > 0) {
      const fontBatch = await runWithConcurrency(
        fontReqs,
        options.concurrency ?? EXTERNAL_ASSET_LIMITS.maxConcurrency,
        (req) =>
          acquireSingleExternalAsset(req, {
            approvedOrigins: options.approvedOrigins,
            timeoutMs: options.timeoutMs,
            maxRedirects: options.maxRedirects,
            resolver: options.resolver,
            transport: options.transport,
            nowIso: options.nowIso,
          }),
      );
      for (const item of fontBatch) {
        await persistIfNew(item);
      }
    }
  }

  const entries = [...acquiredMap.values()].sort((a, b) =>
    canonicalExternalAssetKey(a.requestUrl, a.varyUserAgent).localeCompare(
      canonicalExternalAssetKey(b.requestUrl, b.varyUserAgent),
    ),
  );
  const diff = diffExternalAssetManifests(
    options.previousEntries ?? [],
    entries,
  );
  return {
    entries,
    diff,
    r2Ops: { puts: r2Puts, gets: r2Gets, skippedDedup },
    acquireMs: Date.now() - startedAt,
    discoveredFontUrls: [...discoveredFontUrls].sort(),
  };
}
