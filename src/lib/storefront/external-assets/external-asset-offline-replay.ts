import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_MARKER,
  EXTERNAL_ASSET_PRELOAD_PATH,
  type ThemeExternalAssetManifestEntry,
} from "./external-asset-types";

export {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_MARKER,
  EXTERNAL_ASSET_PRELOAD_PATH,
};

export type OfflineExternalAssetsManifestFile = Readonly<{
  version: 1;
  nonce: string;
  entries: readonly ThemeExternalAssetManifestEntry[];
}>;

/**
 * Shared read-only, fail-closed offline cache reader used by BOTH:
 * 1. The `NODE_OPTIONS` preload (`.morph/external-assets-preload.mjs`) during
 *    `buildStart` (`unifont` Google Fonts metadata/CSS2/woff2) & Start builds.
 * 2. `morphPrerenderFetch` inside `astro-native-prerender.ts` during prerender.
 *
 * Self-contained for `.toString()` embedding inside generated runtime modules.
 */
export function tryReadCachedExternalAsset(input: {
  expectedDigest?: string;
  request: Request;
  url: URL;
  workspaceRoot: string;
  manifestFile: string;
  blobsDir: string;
  nonce: string;
  fs: Pick<
    typeof import("node:fs"),
    "realpathSync" | "readFileSync" | "statSync"
  >;
  path: Pick<
    typeof import("node:path"),
    "join" | "relative" | "isAbsolute" | "sep"
  >;
  crypto: Pick<typeof import("node:crypto"), "createHash">;
}): Response {
  const {
    request,
    url,
    workspaceRoot,
    manifestFile,
    blobsDir,
    nonce,
    fs,
    path,
    crypto,
  } = input;

  const redact = (rawUrl: string): string => {
    try {
      const u = new URL(rawUrl);
      u.username = "";
      u.password = "";
      u.hash = "";
      if (u.search) {
        const sp = new URLSearchParams();
        for (const k of u.searchParams.keys()) sp.append(k, "[REDACTED]");
        u.search = sp.toString();
      }
      return u.toString();
    } catch {
      const q = rawUrl.indexOf("?");
      return q >= 0 ? rawUrl.slice(0, q) + "?[REDACTED]" : rawUrl;
    }
  };

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(
      `EXTERNAL_ASSET_METHOD_REFUSED: method ${method} is not allowed for ${redact(request.url)}.`,
    );
  }
  if (url.protocol !== "https:") {
    throw new Error(
      `EXTERNAL_ASSET_NOT_CACHED: non-HTTPS external request to ${redact(request.url)} is not allowed while building.`,
    );
  }

  const isStrictlyInside = (parentDir: string, candidate: string): boolean => {
    const rel = path.relative(parentDir, candidate);
    return (
      rel !== "" &&
      rel.split(path.sep)[0] !== ".." &&
      !path.isAbsolute(rel)
    );
  };

  let rootReal: string;
  let manifestReal: string;
  let blobsReal: string;
  let manifest: {
    version?: unknown;
    nonce?: unknown;
    entries?: unknown;
  };
  try {
    rootReal = fs.realpathSync(workspaceRoot);
    manifestReal = fs.realpathSync(path.join(rootReal, manifestFile));
    blobsReal = fs.realpathSync(path.join(rootReal, blobsDir));
    if (
      !isStrictlyInside(rootReal, manifestReal) ||
      !isStrictlyInside(rootReal, blobsReal)
    ) {
      throw new Error("path escape");
    }
    manifest = JSON.parse(fs.readFileSync(manifestReal, "utf8")) as {
      version?: unknown;
      nonce?: unknown;
      entries?: unknown;
    };
  } catch {
    throw new Error(
      "EXTERNAL_ASSET_MANIFEST_INVALID: offline external asset manifest is missing or unreadable.",
    );
  }

  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.version !== 1 ||
    manifest.nonce !== nonce ||
    !Array.isArray(manifest.entries)
  ) {
    throw new Error(
      "EXTERNAL_ASSET_MANIFEST_INVALID: offline external asset manifest schema or nonce mismatch.",
    );
  }

  const reqUa = (request.headers.get("user-agent") || "").trim();
  const entries = manifest.entries as Array<{
    requestUrl?: unknown;
    finalUrl?: unknown;
    digest?: unknown;
    sizeBytes?: unknown;
    mimeType?: unknown;
    varyUserAgent?: unknown;
  }>;

  const exactMatch = entries.find(
    (entry) =>
      entry &&
      entry.requestUrl === request.url &&
      typeof entry.varyUserAgent === "string" &&
      entry.varyUserAgent.trim() === reqUa,
  );
  const invariantMatch =
    exactMatch ??
    entries.find(
      (entry) =>
        entry &&
        entry.requestUrl === request.url &&
        (entry.varyUserAgent === undefined ||
          entry.varyUserAgent === null ||
          entry.varyUserAgent === ""),
    );
  if (!invariantMatch) {
    throw new Error(
      `EXTERNAL_ASSET_NOT_CACHED: Build requested uncached external asset ${redact(request.url)}. Approve and cache it before building; builds never access the internet.`,
    );
  }

  const sha256Re = /^[a-f0-9]{64}$/;
  if (
    typeof invariantMatch.digest !== "string" ||
    !sha256Re.test(invariantMatch.digest) ||
    typeof invariantMatch.sizeBytes !== "number" ||
    !Number.isSafeInteger(invariantMatch.sizeBytes) ||
    invariantMatch.sizeBytes < 0 ||
    typeof invariantMatch.finalUrl !== "string" ||
    !invariantMatch.finalUrl.startsWith("https://")
  ) {
    throw new Error(
      `EXTERNAL_ASSET_INTEGRITY_FAILED: malformed manifest entry for ${redact(request.url)}.`,
    );
  }

  let fileReal: string;
  let bytes: Buffer;
  try {
    fileReal = fs.realpathSync(path.join(blobsReal, invariantMatch.digest));
    if (!isStrictlyInside(blobsReal, fileReal)) {
      throw new Error("symlink escape");
    }
    if (!fs.statSync(fileReal).isFile()) {
      throw new Error("not a file");
    }
    bytes = fs.readFileSync(fileReal);
  } catch {
    throw new Error(
      `EXTERNAL_ASSET_INTEGRITY_FAILED: cached blob missing or outside blobs directory for ${redact(request.url)}.`,
    );
  }

  if (bytes.byteLength !== invariantMatch.sizeBytes) {
    throw new Error(
      `EXTERNAL_ASSET_INTEGRITY_FAILED: size mismatch for ${redact(request.url)} (expected ${invariantMatch.sizeBytes}, actual ${bytes.byteLength}).`,
    );
  }
  const actualDigest = crypto
    .createHash("sha256")
    .update(bytes)
    .digest("hex");
  if (actualDigest !== invariantMatch.digest ||
      (input.expectedDigest !== undefined && actualDigest !== input.expectedDigest)) {
    throw new Error(
      `EXTERNAL_ASSET_INTEGRITY_FAILED: SHA-256 mismatch for ${redact(request.url)}.`,
    );
  }

  const response = new Response(
    method === "HEAD" ? null : new Uint8Array(bytes),
    {
      status: 200,
      headers: {
        "content-type":
          typeof invariantMatch.mimeType === "string" &&
          invariantMatch.mimeType.trim()
            ? invariantMatch.mimeType.trim()
            : "application/octet-stream",
        "content-length": String(invariantMatch.sizeBytes),
        "x-morph-external-asset-cache": "hit",
        "x-morph-external-asset-sha256": actualDigest,
      },
    },
  );
  // Astro's inferRemoteSize validates response.url against image.domains.
  Object.defineProperty(response, "url", {
    value: invariantMatch.finalUrl,
    configurable: true,
    enumerable: true,
  });
  return response;
}

export function serializeOfflineExternalAssetsManifest(
  nonce: string,
  entries: readonly ThemeExternalAssetManifestEntry[],
): string {
  const payload: OfflineExternalAssetsManifestFile = {
    version: 1,
    nonce,
    entries,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Generates `.morph/external-assets-preload.mjs` loaded via
 * `NODE_OPTIONS="--import ./..."`. Intercepts non-loopback `http:`/`https:`
 * fetches across all build phases (including `buildStart` unifont fetches and
 * TanStack Start builds) and serves ONLY nonce-bound, SHA-256-verified blobs.
 */
export function externalAssetPreloadSource(options: {
  workspaceRoot: string;
  manifestFile?: string;
  blobsDir?: string;
  nonce: string;
}): string {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(options.nonce)) {
    throw new Error("EXTERNAL_ASSET_NONCE_INVALID");
  }
  const manifestFile = options.manifestFile ?? EXTERNAL_ASSET_MANIFEST_PATH;
  const blobsDir = options.blobsDir ?? EXTERNAL_ASSET_BLOBS_DIR;
  return `// Written by Morph for this offline build (external-asset-offline-replay.ts).
// Marker: ${EXTERNAL_ASSET_PRELOAD_MARKER}
import nodeCrypto from "node:crypto";
import nodeFs from "node:fs";
import nodePath from "node:path";

const INSTALLED = Symbol.for("morph.externalAssets.preloadInstalled");
const WORKSPACE_ROOT = ${JSON.stringify(options.workspaceRoot)};
const MANIFEST_FILE = ${JSON.stringify(manifestFile)};
const BLOBS_DIR = ${JSON.stringify(blobsDir)};
const NONCE = ${JSON.stringify(options.nonce)};
const tryReadCachedExternalAsset = (${tryReadCachedExternalAsset.toString()});

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "::" || h === "[::]";
}

if (!globalThis[INSTALLED]) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async function morphExternalAssetOfflineFetch(input, init) {
    const request = new Request(input, init);
    let url;
    try {
      url = new URL(request.url);
    } catch {
      throw new Error("EXTERNAL_ASSET_URL_INVALID: invalid URL in offline build fetch.");
    }
    if (url.protocol === "data:" || url.protocol === "blob:") {
      return realFetch(request);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("EXTERNAL_ASSET_NOT_CACHED: disallowed protocol " + url.protocol);
    }
    if (isLoopbackHost(url.hostname)) {
      return realFetch(request);
    }
    return readOfflineAsset(request);
  };
  globalThis[INSTALLED] = true;
}

export function readOfflineAsset(input, expectedDigest) {
  const request = input instanceof Request ? input : new Request(input);
  const res = tryReadCachedExternalAsset({
    request,
    expectedDigest,
    url: new URL(request.url),
    workspaceRoot: WORKSPACE_ROOT,
    manifestFile: MANIFEST_FILE,
    blobsDir: BLOBS_DIR,
    nonce: NONCE,
    fs: nodeFs,
    path: nodePath,
    crypto: nodeCrypto,
  });
  const hitsFile = process.env.MORPH_EXTERNAL_ASSET_HITS_FILE;
  if (hitsFile) {
    try {
      nodeFs.mkdirSync(nodePath.dirname(hitsFile), { recursive: true });
      nodeFs.appendFileSync(
        hitsFile,
        JSON.stringify({
          digest: res.headers.get("x-morph-external-asset-sha256"),
          requestUrl: request.url,
          varyUserAgent: (request.headers.get("user-agent") || "").trim() || undefined,
        }) + "\\n",
        "utf8",
      );
    } catch {}
  }
  return res;
}
`;
}

/**
 * Generates a disposable probe-only preload (NEVER used in real builds) that
 * records outbound `https://` build demands into `.morph/external-asset-demands.json`
 * with zero outbound network access.
 */
export function externalAssetDemandProbePreloadSource(options: {
  workspaceRoot: string;
  demandsFile: string;
  seedManifestFile?: string;
  seedBlobsDir?: string;
  seedNonce?: string;
}): string {
  return `// Written by Morph for disposable offline demand probe (NEVER used in builds).
import nodeCrypto from "node:crypto";
import nodeFs from "node:fs";
import nodePath from "node:path";

const INSTALLED = Symbol.for("morph.externalAssets.probeInstalled");
const WORKSPACE_ROOT = ${JSON.stringify(options.workspaceRoot)};
const DEMANDS_FILE = ${JSON.stringify(options.demandsFile)};
const SEED_MANIFEST = ${JSON.stringify(options.seedManifestFile ?? null)};
const SEED_BLOBS = ${JSON.stringify(options.seedBlobsDir ?? null)};
const SEED_NONCE = ${JSON.stringify(options.seedNonce ?? null)};
const tryReadCachedExternalAsset = (${tryReadCachedExternalAsset.toString()});
const STUB_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "::" || h === "[::]";
}

function redactUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.hash = "";
    if (u.search) {
      const sp = new URLSearchParams();
      for (const k of u.searchParams.keys()) sp.append(k, "[REDACTED]");
      u.search = sp.toString();
    }
    return u.toString();
  } catch {
    const q = rawUrl.indexOf("?");
    return q >= 0 ? rawUrl.slice(0, q) + "?[REDACTED]" : rawUrl;
  }
}

function recordDemand(entry) {
  const target = nodePath.join(WORKSPACE_ROOT, DEMANDS_FILE);
  nodeFs.mkdirSync(nodePath.dirname(target), { recursive: true });
  nodeFs.appendFileSync(target, JSON.stringify(entry) + "\\n", "utf8");
}

function classifyKind(urlObj) {
  const p = urlObj.pathname.toLowerCase();
  if (urlObj.hostname === "api.fontsource.org" &&
      (p === "/v1/fonts" || /^[/]v1[/](?:fonts|variable)[/][a-z0-9-]+$/.test(p))) return "font-metadata";
  if (p.includes("/metadata/") || p.endsWith(".json")) return "font-metadata";
  if (p.startsWith("/css") || p.endsWith(".css")) return "font-stylesheet";
  if (/\\.(?:woff2|woff|ttf|otf)$/i.test(p) || urlObj.hostname === "fonts.gstatic.com") return "font";
  return "image";
}

function isOptionalEmbed(urlObj) {
  const h = urlObj.hostname.toLowerCase();
  const p = urlObj.pathname.toLowerCase();
  return (
    /(?:^|[/])oembed(?:[.]json)?[/]?$/.test(p) ||
    (h === "vimeo.com" && /^[/]api[/]v2[/]video[/][0-9]+[.]json$/.test(p))
  );
}

if (!globalThis[INSTALLED]) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async function morphExternalAssetProbeFetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol === "data:" || url.protocol === "blob:") return realFetch(request);
    if (isLoopbackHost(url.hostname)) return realFetch(request);
    if (isOptionalEmbed(url)) {
      recordDemand({
        method: request.method.toUpperCase(),
        url: request.url,
        redactedUrl: redactUrl(request.url),
        origin: url.origin,
        category: "optional-third-party-embed",
        phase: "build-start",
      });
      throw new Error("MORPH_PROBE_OPTIONAL_EMBED_SKIPPED: " + redactUrl(request.url));
    }
    const kind = classifyKind(url);
    const varyUserAgent = (request.headers.get("user-agent") || "").trim() || undefined;
    recordDemand({
      method: request.method.toUpperCase(),
      url: request.url,
      redactedUrl: redactUrl(request.url),
      origin: url.origin,
      kind,
      phase: "build-start",
      ...(kind === "font-stylesheet" && varyUserAgent ? { varyUserAgent } : {}),
    });
    if (SEED_MANIFEST && SEED_BLOBS && SEED_NONCE) {
      try {
        return tryReadCachedExternalAsset({
          request,
          url,
          workspaceRoot: WORKSPACE_ROOT,
          manifestFile: SEED_MANIFEST,
          blobsDir: SEED_BLOBS,
          nonce: SEED_NONCE,
          fs: nodeFs,
          path: nodePath,
          crypto: nodeCrypto,
        });
      } catch {
        // Fall through to stub / probe-stop below.
      }
    }
    if (kind === "image") {
      const res = new Response(request.method.toUpperCase() === "HEAD" ? null : STUB_1X1_PNG, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(STUB_1X1_PNG.byteLength),
          "x-morph-demand-probe": "stub",
        },
      });
      Object.defineProperty(res, "url", { value: request.url, configurable: true, enumerable: true });
      return res;
    }
    throw new Error("MORPH_PROBE_DEMAND_RECORDED: " + redactUrl(request.url));
  };
  globalThis[INSTALLED] = true;
}
`;
}
