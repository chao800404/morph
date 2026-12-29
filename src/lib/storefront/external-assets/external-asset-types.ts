import { isSafeThemeMediaUrl } from "../theme-media";

export type ExternalAssetKind =
  | "image"
  | "font"
  | "font-metadata"
  | "font-stylesheet";

/**
 * Immutable, revision-bound record of a build-time external asset cached in R2
 * under `theme-source/<digest>`.
 *
 * Plain `<img>`, CSS `background-image`, and browser-runtime URLs are NOT
 * stored here — only assets a build itself must fetch (e.g., Astro `<Image>`
 * optimization / `inferSize` or `astro:fonts` Google Fonts metadata/CSS/woff2).
 */
export type ThemeExternalAssetManifestEntry = {
  requestUrl: string;
  finalUrl: string;
  kind: ExternalAssetKind;
  /** Lowercase 64-hex SHA-256 of the verified bytes in `theme-source/<digest>`. */
  digest: string;
  sizeBytes: number;
  mimeType: string;
  /**
   * Normalized `User-Agent` header when the origin varies its response by UA
   * (e.g., Google Fonts CSS2 returning woff2 vs ttf). Omitted when invariant.
   */
  varyUserAgent?: string;
  width?: number;
  height?: number;
  /** ISO-8601 timestamp recorded when the controlled acquisition verified it. */
  acquiredAt: string;
  /** Normalized `https://host[:port]` origin explicitly approved by the user. */
  origin: string;
};

export const EXTERNAL_ASSET_LIMITS = {
  maxAssetsPerTheme: 200,
  maxSingleImageBytes: 10 * 1024 * 1024,
  maxSingleFontBytes: 5 * 1024 * 1024,
  maxSingleMetadataBytes: 2 * 1024 * 1024,
  maxFontCatalogBytes: 3 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxRedirects: 5,
  requestTimeoutMs: 15_000,
  maxConcurrency: 4,
  maxManifestExternalAssetsBytes: 256 * 1024,
  maxVaryUserAgentLength: 256,
} as const;

export const EXTERNAL_ASSET_MANIFEST_PATH =
  ".morph/external-assets/manifest.json";
export const EXTERNAL_ASSET_BLOBS_DIR = ".morph/external-assets/blobs";
export const EXTERNAL_ASSET_PRELOAD_PATH =
  ".morph/external-assets-preload.mjs";
export const EXTERNAL_ASSET_PRELOAD_MARKER =
  "__MORPH_EXTERNAL_ASSETS_PRELOAD__";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const VALID_KINDS = new Set<ExternalAssetKind>([
  "image",
  "font",
  "font-metadata",
  "font-stylesheet",
]);

/**
 * Query parameter names likely to carry credentials, bearer tokens, or signed
 * URL secrets. URLs containing any matching key are refused outright so
 * secrets can never enter revision manifests, build inputs, or logs.
 */
export const SECRET_QUERY_PARAM_PATTERN =
  /^(?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth|authorization|key|api[_-]?key|apikey|secret|client[_-]?secret|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|password|passwd|pwd|jwt|session|session[_-]?id|cookie|bearer|private[_-]?key|shared[_-]?secret)$/i;

const PRIVATE_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
]);

/**
 * Redacts credentials, fragments, and every query parameter value from a URL
 * so logs, error messages, and diagnostics can never leak secrets.
 */
export function redactExternalAssetUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    if (parsed.search) {
      const redacted = new URLSearchParams();
      for (const key of parsed.searchParams.keys()) {
        redacted.append(key, "[REDACTED]");
      }
      parsed.search = redacted.toString();
    }
    return parsed.toString();
  } catch {
    const qIdx = rawUrl.indexOf("?");
    const base = qIdx >= 0 ? `${rawUrl.slice(0, qIdx)}?[REDACTED]` : rawUrl;
    const hIdx = base.indexOf("#");
    const noHash = hIdx >= 0 ? base.slice(0, hIdx) : base;
    return noHash.replace(/\/\/[^/@]+@/, "//[REDACTED]@");
  }
}

export function canonicalExternalAssetKey(
  requestUrl: string,
  varyUserAgent?: string,
): string {
  const ua = typeof varyUserAgent === "string" ? varyUserAgent.trim() : "";
  return `${requestUrl}\0${ua}`;
}

export function maxBytesForExternalAssetKind(kind: ExternalAssetKind): number {
  switch (kind) {
    case "image":
      return EXTERNAL_ASSET_LIMITS.maxSingleImageBytes;
    case "font":
      return EXTERNAL_ASSET_LIMITS.maxSingleFontBytes;
    case "font-metadata":
      // A full Google Fonts catalog exceeds 2 MiB. Keep the CSS cap separate.
      return EXTERNAL_ASSET_LIMITS.maxFontCatalogBytes;
    case "font-stylesheet":
      return EXTERNAL_ASSET_LIMITS.maxSingleMetadataBytes;
  }
}

function isDisallowedHostnameLiteral(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (PRIVATE_HOSTNAMES.has(lower) || lower.endsWith(".localhost")) {
    return true;
  }
  if (lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }
  // Quick literal checks for IPv4 private/loopback/link-local/metadata ranges.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && (b === 0 || b === 168)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
  }
  // Quick literal checks for IPv6 loopback, unspecified, ULA, link-local, multicast, v4-mapped.
  if (lower.includes(":")) {
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    ) {
      return true;
    }
    if (lower.startsWith("ff")) return true;
    if (lower.startsWith("::ffff:")) return true;
  }
  return false;
}

/**
 * Pure structural validator for external build-time asset URLs. Safe to call
 * in both browser and server contexts; does NOT perform DNS lookup.
 */
export function validateExternalAssetUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("EXTERNAL_ASSET_URL_INVALID: URL must be a non-empty string.");
  }
  if (!isSafeThemeMediaUrl(rawUrl)) {
    throw new Error(
      `EXTERNAL_ASSET_URL_INVALID: unsafe URL ${redactExternalAssetUrlForLog(rawUrl)}.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `EXTERNAL_ASSET_URL_INVALID: cannot parse URL ${redactExternalAssetUrlForLog(rawUrl)}.`,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `EXTERNAL_ASSET_PROTOCOL_REFUSED: only https:// is allowed (${parsed.protocol}) for ${redactExternalAssetUrlForLog(rawUrl)}.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `EXTERNAL_ASSET_CREDENTIALS_REFUSED: URL must not embed credentials (${redactExternalAssetUrlForLog(rawUrl)}).`,
    );
  }
  for (const key of parsed.searchParams.keys()) {
    if (SECRET_QUERY_PARAM_PATTERN.test(key)) {
      throw new Error(
        `EXTERNAL_ASSET_SECRET_URL_REFUSED: query parameter "${key}" is refused for build-time caching (${redactExternalAssetUrlForLog(rawUrl)}).`,
      );
    }
  }
  if (isDisallowedHostnameLiteral(parsed.hostname)) {
    throw new Error(
      `EXTERNAL_ASSET_HOST_REFUSED: private, loopback, or metadata host is refused (${redactExternalAssetUrlForLog(rawUrl)}).`,
    );
  }
  return parsed;
}

/**
 * Fail-closed validator for `ThemeSourceRevisionManifest.externalAssets`.
 */
export function validateExternalAssetManifestEntries(
  entries: unknown,
): ThemeExternalAssetManifestEntry[] {
  if (!Array.isArray(entries)) {
    throw new Error(
      "CORRUPT_EXTERNAL_ASSET_MANIFEST: externalAssets must be an array.",
    );
  }
  if (entries.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
    throw new Error(
      `EXTERNAL_ASSET_LIMIT_EXCEEDED: ${entries.length} external assets exceeds limit of ${EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme}.`,
    );
  }
  const seenKeys = new Set<string>();
  const normalized: ThemeExternalAssetManifestEntry[] = [];
  let totalBytes = 0;

  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(
        "CORRUPT_EXTERNAL_ASSET_MANIFEST: entry must be an object.",
      );
    }
    const entry = raw as Partial<ThemeExternalAssetManifestEntry>;
    if (
      typeof entry.requestUrl !== "string" ||
      typeof entry.finalUrl !== "string" ||
      typeof entry.kind !== "string" ||
      !VALID_KINDS.has(entry.kind as ExternalAssetKind) ||
      typeof entry.digest !== "string" ||
      !SHA256_HEX_RE.test(entry.digest) ||
      typeof entry.sizeBytes !== "number" ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      typeof entry.mimeType !== "string" ||
      !entry.mimeType.trim() ||
      typeof entry.acquiredAt !== "string" ||
      !Number.isFinite(Date.parse(entry.acquiredAt)) ||
      typeof entry.origin !== "string"
    ) {
      throw new Error(
        "CORRUPT_EXTERNAL_ASSET_MANIFEST: external asset entry is missing required fields or has invalid types.",
      );
    }
    const reqUrl = validateExternalAssetUrl(entry.requestUrl);
    const finUrl = validateExternalAssetUrl(entry.finalUrl);
    if (entry.origin !== reqUrl.origin) {
      throw new Error(
        `CORRUPT_EXTERNAL_ASSET_MANIFEST: origin mismatch for ${redactExternalAssetUrlForLog(entry.requestUrl)}.`,
      );
    }
    const kind = entry.kind as ExternalAssetKind;
    const singleLimit = maxBytesForExternalAssetKind(kind);
    if (entry.sizeBytes > singleLimit) {
      throw new Error(
        `EXTERNAL_ASSET_LIMIT_EXCEEDED: ${redactExternalAssetUrlForLog(entry.requestUrl)} (${entry.sizeBytes} bytes) exceeds ${singleLimit} bytes.`,
      );
    }
    const varyUserAgent =
      entry.varyUserAgent === undefined
        ? undefined
        : typeof entry.varyUserAgent === "string"
          ? entry.varyUserAgent.trim()
          : null;
    if (varyUserAgent === null) {
      throw new Error(
        "CORRUPT_EXTERNAL_ASSET_MANIFEST: varyUserAgent must be a string when present.",
      );
    }
    if (
      varyUserAgent &&
      varyUserAgent.length > EXTERNAL_ASSET_LIMITS.maxVaryUserAgentLength
    ) {
      throw new Error(
        "CORRUPT_EXTERNAL_ASSET_MANIFEST: varyUserAgent exceeds maximum length.",
      );
    }
    const key = canonicalExternalAssetKey(reqUrl.href, varyUserAgent);
    if (seenKeys.has(key)) {
      throw new Error(
        `CORRUPT_EXTERNAL_ASSET_MANIFEST: duplicate entry for ${redactExternalAssetUrlForLog(reqUrl.href)}.`,
      );
    }
    seenKeys.add(key);

    if (
      entry.width !== undefined &&
      (!Number.isInteger(entry.width) || entry.width <= 0)
    ) {
      throw new Error("CORRUPT_EXTERNAL_ASSET_MANIFEST: invalid width.");
    }
    if (
      entry.height !== undefined &&
      (!Number.isInteger(entry.height) || entry.height <= 0)
    ) {
      throw new Error("CORRUPT_EXTERNAL_ASSET_MANIFEST: invalid height.");
    }
    totalBytes += entry.sizeBytes;
    if (totalBytes > EXTERNAL_ASSET_LIMITS.maxTotalBytes) {
      throw new Error(
        `EXTERNAL_ASSET_LIMIT_EXCEEDED: total external assets (${totalBytes} bytes) exceed ${EXTERNAL_ASSET_LIMITS.maxTotalBytes} bytes.`,
      );
    }
    normalized.push({
      requestUrl: reqUrl.href,
      finalUrl: finUrl.href,
      kind,
      digest: entry.digest,
      sizeBytes: entry.sizeBytes,
      mimeType: entry.mimeType.trim(),
      ...(varyUserAgent ? { varyUserAgent } : {}),
      ...(entry.width !== undefined ? { width: entry.width } : {}),
      ...(entry.height !== undefined ? { height: entry.height } : {}),
      acquiredAt: entry.acquiredAt,
      origin: reqUrl.origin,
    });
  }

  normalized.sort((a, b) =>
    canonicalExternalAssetKey(a.requestUrl, a.varyUserAgent).localeCompare(
      canonicalExternalAssetKey(b.requestUrl, b.varyUserAgent),
    ),
  );
  const encodedBytes = new TextEncoder().encode(
    JSON.stringify(normalized),
  ).byteLength;
  if (encodedBytes > EXTERNAL_ASSET_LIMITS.maxManifestExternalAssetsBytes) {
    throw new Error(
      `EXTERNAL_ASSET_MANIFEST_TOO_LARGE: serialized externalAssets (${encodedBytes} bytes) exceeds ${EXTERNAL_ASSET_LIMITS.maxManifestExternalAssetsBytes} bytes.`,
    );
  }
  return normalized;
}
