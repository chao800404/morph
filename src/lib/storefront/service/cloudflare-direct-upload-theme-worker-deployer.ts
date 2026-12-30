import { runWithConcurrency } from "../compiler/run-with-concurrency";
import crypto from "node:crypto";
import { artifactStorageKey } from "../compiler/artifact-storage-key.mjs";
import {
  calculateArtifactSha256,
  type R2BucketLike,
} from "../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  discardStoredArtifactBody,
  storedObjectSha256,
  type StoredArtifactBody,
} from "../compiler/stored-artifact-object";
import type { SiteSecretSourceFactory, SiteSecretValue } from "../site-bindings/site-secret-source";
import { svgIsolationHeadersFile } from "../theme-svg-isolation";
import {
  derivePagesAccessHandoffKey,
  MORPH_ACCESS_HANDOFF_KEY_VAR,
} from "../pages-access-guard";
import { composeStaticHeadersFile } from "../theme-framework/pages-routing-config";
import {
  isValidDirectUploadAssetHash,
  sha256DerivedAssetHasher,
  type DirectUploadAssetHasher,
} from "./cloudflare-direct-upload-asset-hash";
import {
  CLOUDFLARE_API_BASE_URL,
  scrubDeploymentSecrets,
  type ThemeDeploymentCredentials,
  type WranglerDeployBuildMatch,
} from "./sandbox-wrangler-theme-worker-deployer";
import {
  THEME_BUILD_ID_VAR,
  THEME_BUILD_MATCH_MODULE,
  themeBuildMatchModuleSource,
} from "./theme-worker-build-match";
import {
  THEME_PAGE_CACHE_MODULE,
  themePageCacheModuleSource,
  themeWorkerEntryModule,
} from "./theme-worker-page-cache";
import type {
  ThemeWorkerDeployer,
  ThemeWorkerDeploymentFailureReason,
  ThemeWorkerDeploymentRequest,
  PreparedThemeWorkerDeployment,
  ThemeWorkerDeploymentResult,
  ThemeWorkerTrial,
} from "./theme-worker-deployer.types";
import type {
  ThemeWorkerAsset,
  ThemeWorkerDeploymentPlan,
} from "./theme-worker-deployment-plan";

const DEFAULT_MAX_DURATION_MS = 180_000;
const BASE64_CHUNK_BYTES = 49_152;
const BASE64_ASCII = new TextEncoder().encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
);
const BASE64_PAD = 61; // "="
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const utf8Encoder = new TextEncoder();

export type DirectUploadWorkerBinding =
  | { type: "plain_text"; name: string; text: string }
  | { type: "json"; name: string; json: unknown }
  | { type: "secret_text"; name: string; text: string }
  | { type: "assets"; name: string }
  | { type: "images"; name: string }
  | { type: "d1"; name: string; database_id: string }
  | { type: "r2_bucket"; name: string; bucket_name: string }
  | { type: "kv_namespace"; name: string; namespace_id: string }
  | { type: "analytics_engine"; name: string; dataset: string }
  | {
      type: "send_email";
      name: string;
      allowed_sender_addresses: string[];
      destination_address?: string;
    }
  | {
      type: "ratelimit";
      name: string;
      namespace_id: string;
      simple: { limit: number; period: number };
    };

export type DirectUploadActualBinding = Readonly<{
  name: string;
  type: string;
  id?: string;
  database_id?: string;
  bucket_name?: string;
  namespace_id?: string;
  dataset?: string;
  text?: string;
  json?: unknown;
  allowed_sender_addresses?: readonly string[];
  destination_address?: string;
  simple?: { limit?: number; period?: number };
}>;

export type DirectUploadWorkerMetadata = Readonly<{
  main_module: string;
  compatibility_date: string;
  compatibility_flags: string[];
  keep_bindings: [];
  bindings: DirectUploadWorkerBinding[];
  observability?: { enabled: boolean };
  limits?: Readonly<Record<string, unknown>>;
  placement?: Readonly<Record<string, unknown>>;
  /** Wrangler's `cache`, by the name the upload API gives it. */
  cache_options?: { enabled: true };
  assets?: {
    jwt?: string;
    config: {
      _headers: string;
      _redirects?: string;
      not_found_handling?: "404-page";
      run_worker_first?: true | string[];
    };
  };
}>;

export type StreamingMultipartPart = Readonly<{
  name: string;
  filename?: string;
  contentType: string;
  sizeBytes: number;
  expectedSha256?: string;
  openBody: () => Promise<StoredArtifactBody>;
}>;

export type CloudflareDirectUploadDeployerOptions = Readonly<{
  r2Bucket?: R2BucketLike;
  credentials?: ThemeDeploymentCredentials;
  maxDurationMs?: number;
  releaseWorkerMatch?: boolean;
  siteSecrets?: SiteSecretSourceFactory;
  /** Master secret used to derive per-build `MORPH_ACCESS_HANDOFF_KEY` Worker secrets. */
  accessHandoffSecret?: string;
  /** Pluggable hash strategy (defaults to versioned SHA-256 derivation). */
  assetHasher?: DirectUploadAssetHasher;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}>;

class DeployFailureError extends Error {
  constructor(
    readonly reason: ThemeWorkerDeploymentFailureReason,
    message: string,
    readonly diagnostics?: readonly string[],
  ) {
    super(message);
  }
}

type CanonicalManifestFileHint = {
  sizeBytes: number;
  sha256?: string;
};

type CloudflareEnvelope<T> = {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
};

/** Waits between reads that still answer from before a write Cloudflare took. */
const STALE_READ_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000];

type DeploymentRecord = {
  versions?: Array<{ version_id?: unknown; percentage?: unknown }>;
};

function sanitizeHeaderParam(value: string): string {
  return value.replace(/[\r\n"]/g, "");
}

function encodeBase64Triples(
  input: Uint8Array,
  output: Uint8Array,
  final: boolean,
): Uint8Array {
  let out = 0;
  for (let i = 0; i < input.length; i += 3) {
    const a = input[i]!;
    const hasB = i + 1 < input.length;
    const hasC = i + 2 < input.length;
    const b = hasB ? input[i + 1]! : 0;
    const c = hasC ? input[i + 2]! : 0;
    output[out++] = BASE64_ASCII[a >> 2]!;
    output[out++] = BASE64_ASCII[((a & 0x03) << 4) | (b >> 4)]!;
    output[out++] = hasB
      ? BASE64_ASCII[((b & 0x0f) << 2) | (c >> 6)]!
      : BASE64_PAD;
    output[out++] = hasC ? BASE64_ASCII[c & 0x3f]! : BASE64_PAD;
  }
  if (!final && input.length % 3 !== 0) {
    throw new Error("BASE64_STREAM_ALIGNMENT_ERROR");
  }
  return output.subarray(0, out);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

/**
 * With the upload itself, as many requests as one invocation may have
 * waiting for an answer (six).
 */
const ASSET_LOOK_AHEAD = { parts: 5, bytes: 4 * 1024 * 1024 };

/**
 * Pull-based, backpressure-aware multipart/form-data stream that Base64-encodes
 * each part lazily in bounded 48 KiB input chunks (~64 KiB output), verifies
 * byte length and full SHA-256 on the streamed bytes, and computes exact
 * `Content-Length` upfront.
 *
 * With `lookAhead`, reaching a part also asks for the ones after it: at most
 * `parts` at once, the part reached included, holding at most `bytes` of
 * them. These are read whole, so no opened body waits unread; a part that
 * does not fit is opened when it is reached. Every part is still checked as
 * it is sent, in its place.
 */
export function createStreamingBase64MultipartBody(
  parts: readonly StreamingMultipartPart[],
  boundary: string,
  lookAhead: Readonly<{ parts: number; bytes: number }> = { parts: 1, bytes: 0 },
): {
  body: ReadableStream<Uint8Array>;
  contentLength: number;
  contentType: string;
} {
  const safeBoundary = sanitizeHeaderParam(boundary);
  const prepared = parts.map((part) => {
    const name = sanitizeHeaderParam(part.name);
    const filename = sanitizeHeaderParam(part.filename ?? part.name);
    const contentType = sanitizeHeaderParam(
      part.contentType || "application/octet-stream",
    );
    const header = utf8Encoder.encode(
      `--${safeBoundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    );
    const encodedSize = 4 * Math.ceil(part.sizeBytes / 3);
    return { part, header, encodedSize };
  });
  const partFooter = utf8Encoder.encode("\r\n");
  const closing = utf8Encoder.encode(`--${safeBoundary}--\r\n`);
  const contentLength =
    prepared.reduce(
      (sum, entry) =>
        sum + entry.header.byteLength + entry.encodedSize + partFooter.byteLength,
      0,
    ) + closing.byteLength;

  let cancelled = false;
  let partIndex = 0;
  let phase:
    | "part-header"
    | "opening"
    | "reading"
    | "part-flush"
    | "part-footer"
    | "done" = "part-header";
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let currentBuffer: Uint8Array = new Uint8Array(0);
  let currentOffset = 0;
  let remainder: Uint8Array = new Uint8Array(0);
  let upstreamEof = false;
  let bytesRead = 0;
  let partHasher: crypto.Hash | null = null;

  type Ahead = Promise<{ bytes: Uint8Array } | { error: unknown }>;
  const ahead = new Map<number, Ahead>();
  let nextAhead = 0;
  let aheadBytes = 0;
  const askAhead = () => {
    nextAhead = Math.max(nextAhead, partIndex + 1);
    while (nextAhead < Math.min(partIndex + lookAhead.parts, prepared.length)) {
      const { part } = prepared[nextAhead]!;
      if (part.sizeBytes > lookAhead.bytes) {
        nextAhead += 1;
        continue;
      }
      if (aheadBytes + part.sizeBytes > lookAhead.bytes) return;
      aheadBytes += part.sizeBytes;
      // Settled either way: one that failed fails the stream at its place.
      ahead.set(
        nextAhead,
        Promise.resolve()
          .then(() => part.openBody())
          .then(async (opened) => ({
            bytes:
              opened instanceof Uint8Array
                ? opened
                : new Uint8Array(await new Response(opened).arrayBuffer()),
          }))
          .catch((error: unknown) => ({ error })),
      );
      nextAhead += 1;
    }
  };

  const releaseReader = () => {
    if (activeReader) {
      const reader = activeReader;
      activeReader = null;
      try {
        reader.releaseLock();
      } catch {}
    }
  };

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (!cancelled && phase !== "done") {
          const entry = prepared[partIndex];
          if (!entry) {
            phase = "done";
            controller.enqueue(closing);
            controller.close();
            return;
          }

          if (phase === "part-header") {
            currentBuffer = new Uint8Array(0);
            currentOffset = 0;
            remainder = new Uint8Array(0);
            upstreamEof = false;
            bytesRead = 0;
            partHasher = entry.part.expectedSha256
              ? crypto.createHash("sha256")
              : null;
            phase = "opening";
            controller.enqueue(entry.header);
            return;
          }

          if (phase === "opening") {
            const early = ahead.get(partIndex);
            if (early) {
              ahead.delete(partIndex);
              aheadBytes -= entry.part.sizeBytes;
            }
            askAhead();
            let opened: Uint8Array | ReadableStream<Uint8Array>;
            if (early) {
              const settled = await early;
              if (cancelled) return;
              if ("error" in settled) throw settled.error;
              opened = settled.bytes;
            } else {
              opened = await entry.part.openBody();
              if (cancelled) return;
            }
            if (opened instanceof Uint8Array) {
              currentBuffer = opened;
              currentOffset = 0;
              upstreamEof = true;
            } else {
              activeReader = opened.getReader();
              currentBuffer = new Uint8Array(0);
              currentOffset = 0;
              upstreamEof = false;
            }
            phase = "reading";
            continue;
          }

          if (phase === "reading") {
            if (currentOffset < currentBuffer.byteLength) {
              const slice = currentBuffer.subarray(
                currentOffset,
                Math.min(
                  currentOffset + BASE64_CHUNK_BYTES,
                  currentBuffer.byteLength,
                ),
              );
              currentOffset += slice.byteLength;
              bytesRead += slice.byteLength;
              partHasher?.update(slice);
              const combined = concatBytes(remainder, slice);
              const aligned = Math.floor(combined.byteLength / 3) * 3;
              if (aligned > 0) {
                const outBuf = new Uint8Array((aligned / 3) * 4);
                remainder = combined.slice(aligned);
                controller.enqueue(
                  encodeBase64Triples(combined.subarray(0, aligned), outBuf, false),
                );
                return;
              }
              remainder = combined;
              continue;
            }

            if (upstreamEof) {
              phase = "part-flush";
              continue;
            }

            const reader = activeReader;
            if (!reader) {
              upstreamEof = true;
              phase = "part-flush";
              continue;
            }
            const { done, value } = await reader.read();
            if (cancelled) {
              releaseReader();
              return;
            }
            if (done) {
              releaseReader();
              upstreamEof = true;
              phase = "part-flush";
              continue;
            }
            if (value && value.byteLength > 0) {
              currentBuffer = value;
              currentOffset = 0;
            }
            continue;
          }

          if (phase === "part-flush") {
            if (bytesRead !== entry.part.sizeBytes) {
              throw new Error(
                `ARTIFACT_SIZE_MISMATCH: Expected ${entry.part.sizeBytes} bytes for "${entry.part.name}", got ${bytesRead}.`,
              );
            }
            if (partHasher && entry.part.expectedSha256) {
              const actualSha = partHasher.digest("hex");
              partHasher = null;
              if (actualSha !== entry.part.expectedSha256) {
                throw new Error(
                  `ARTIFACT_HASH_MISMATCH: Streamed bytes for "${entry.part.name}" failed SHA-256 verification.`,
                );
              }
            }
            phase = "part-footer";
            if (remainder.byteLength > 0) {
              const toFlush = remainder;
              remainder = new Uint8Array(0);
              const outBuf = new Uint8Array(4);
              controller.enqueue(encodeBase64Triples(toFlush, outBuf, true));
              return;
            }
            continue;
          }

          if (phase === "part-footer") {
            partIndex += 1;
            phase = "part-header";
            controller.enqueue(partFooter);
            return;
          }
        }
      },
      async cancel(reason) {
        cancelled = true;
        phase = "done";
        partHasher = null;
        ahead.clear();
        if (activeReader) {
          const reader = activeReader;
          activeReader = null;
          try {
            await reader.cancel(reason);
          } catch {}
          try {
            reader.releaseLock();
          } catch {}
        }
      },
    },
    new CountQueuingStrategy({ highWaterMark: 1 }),
  );

  return {
    body,
    contentLength,
    contentType: `multipart/form-data; boundary=${safeBoundary}`,
  };
}

/**
 * Builds Cloudflare Workers API upload metadata matching `wranglerDeployConfig`
 * and always sets `keep_bindings: []` so removed secrets/vars never persist.
 */
/** A config's `placement` in the upload API's form, as Wrangler writes it. */
function uploadPlacement(
  placement: Readonly<Record<string, unknown>> | undefined,
): Pick<DirectUploadWorkerMetadata, "placement"> {
  if (!placement || (placement.mode === "off" && !placement.hint)) return {};
  const { mode: _mode, ...place } = placement;
  const targeted = ["region", "host", "hostname"].some((field) => field in place);
  return { placement: { mode: targeted ? "targeted" : "smart", ...place } };
}

/** Under it, each version serves one file at its own build's name. */
const VERSION_PROOF_ROOT = "/__morph_version/";

export function buildDirectUploadWorkerMetadata(
  plan: ThemeWorkerDeploymentPlan,
  options: {
    buildMatch?: WranglerDeployBuildMatch;
    assetsJwt?: string;
    /** Answered by the asset layer even where the Worker runs first. */
    versionProofPath?: string;
    secretValues?: ReadonlyMap<string, string> | null;
  } = {},
): {
  metadata: DirectUploadWorkerMetadata;
  expectedBindings: DirectUploadWorkerBinding[];
} {
  const bindings: DirectUploadWorkerBinding[] = [];

  for (const [name, value] of Object.entries(plan.native?.vars ?? {})) {
    if (typeof value === "string") {
      bindings.push({ type: "plain_text", name, text: value });
    } else {
      bindings.push({ type: "json", name, json: value });
    }
  }

  if (plan.imagesBinding) {
    bindings.push({ type: "images", name: plan.imagesBinding });
  }

  if (options.buildMatch) {
    bindings.push({
      type: "plain_text",
      name: THEME_BUILD_ID_VAR,
      text: options.buildMatch.themeBuildId,
    });
  }

  if (plan.assetsBinding) {
    bindings.push({ type: "assets", name: plan.assetsBinding });
  }

  for (const binding of plan.site?.bindings ?? []) {
    switch (binding.type) {
      case "d1":
        bindings.push({
          type: "d1",
          name: binding.name,
          database_id: binding.databaseId,
        });
        break;
      case "r2":
        bindings.push({
          type: "r2_bucket",
          name: binding.name,
          bucket_name: binding.bucketName,
        });
        break;
      case "kv":
        bindings.push({
          type: "kv_namespace",
          name: binding.name,
          namespace_id: binding.namespaceId,
        });
        break;
      case "analytics_engine":
        bindings.push({
          type: "analytics_engine",
          name: binding.name,
          dataset: binding.dataset,
        });
        break;
      case "send_email":
        bindings.push({
          type: "send_email",
          name: binding.name,
          allowed_sender_addresses: [...binding.allowedSenderAddresses],
          ...(binding.destinationAddress
            ? { destination_address: binding.destinationAddress }
            : {}),
        });
        break;
      case "ratelimit":
        bindings.push({
          type: "ratelimit",
          name: binding.name,
          namespace_id: binding.namespaceId,
          simple: { limit: binding.limit, period: binding.period },
        });
        break;
    }
  }

  for (const [name, value] of options.secretValues ?? []) {
    bindings.push({ type: "secret_text", name, text: value });
  }

  const compatibilityFlags = plan.platformCompatibilityFlags
    ? [...new Set([...plan.compatibilityFlags, ...plan.platformCompatibilityFlags])]
    : [...plan.compatibilityFlags];

  const includeAssets = Boolean(
    options.assetsJwt || options.buildMatch || plan.runWorkerFirst || plan.assetsBinding || plan.assets.length > 0,
  );

  const metadata: DirectUploadWorkerMetadata = {
    main_module: options.buildMatch
      ? THEME_BUILD_MATCH_MODULE
      : themeWorkerEntryModule(plan),
    compatibility_date: plan.compatibilityDate,
    compatibility_flags: compatibilityFlags,
    keep_bindings: [],
    bindings,
    ...(plan.native
      ? {
          observability: { enabled: plan.native.observabilityEnabled },
          ...(plan.native.limits ? { limits: plan.native.limits } : {}),
          ...uploadPlacement(plan.native.placement),
        }
      : {}),
    ...(plan.cachePages ? { cache_options: { enabled: true as const } } : {}),
    ...(includeAssets
      ? {
          assets: {
            ...(options.assetsJwt ? { jwt: options.assetsJwt } : {}),
            config: {
              _headers: plan.staticHeaders
                ? composeStaticHeadersFile(plan.staticHeaders)
                : svgIsolationHeadersFile(),
              ...(plan.staticRedirects ? { _redirects: plan.staticRedirects } : {}),
              ...(plan.notFoundHandling ? { not_found_handling: plan.notFoundHandling } : {}),
              ...(options.buildMatch ? { run_worker_first: true } : plan.runWorkerFirst ? {
                    run_worker_first: options.versionProofPath
                      ? [...plan.runWorkerFirst, `!${options.versionProofPath}`]
                      : plan.runWorkerFirst,
                  } : {}),
            },
          },
        }
      : {}),
  };

  const expectedBindings = [...bindings].sort((a, b) =>
    `${a.name}/${a.type}`.localeCompare(`${b.name}/${b.type}`),
  );

  return { metadata, expectedBindings };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Verifies a Worker version carries the exact binding names, types, and
 * non-secret resource identities declared in the plan before traffic moves.
 * Secret values are never compared or surfaced.
 */
export function verifyCandidateVersionBindings(
  actualBindings: readonly DirectUploadActualBinding[],
  expectedBindings: readonly DirectUploadWorkerBinding[],
):
  | { ok: true }
  | { ok: false; missing: string[]; unexpected: string[]; mismatched: string[] } {
  const actualByKey = new Map<string, DirectUploadActualBinding>();
  const unexpected: string[] = [];
  const expectedByKey = new Map(
    expectedBindings.map((binding) => [`${binding.name}/${binding.type}`, binding]),
  );

  for (const actual of actualBindings) {
    const key = `${actual.name}/${actual.type}`;
    if (actualByKey.has(key)) {
      unexpected.push(`${key}:duplicate`);
      continue;
    }
    actualByKey.set(key, actual);
    if (!expectedByKey.has(key)) {
      unexpected.push(key);
    }
  }

  const missing: string[] = [];
  const mismatched: string[] = [];

  for (const [key, expected] of expectedByKey) {
    const actual = actualByKey.get(key);
    if (!actual) {
      missing.push(key);
      continue;
    }
    switch (expected.type) {
      case "d1": {
        const actualId = actual.id ?? actual.database_id;
        if (actualId !== expected.database_id) {
          mismatched.push(`${key}:database_id`);
        }
        break;
      }
      case "r2_bucket": {
        if (actual.bucket_name !== expected.bucket_name) {
          mismatched.push(`${key}:bucket_name`);
        }
        break;
      }
      case "kv_namespace": {
        if (actual.namespace_id !== expected.namespace_id) {
          mismatched.push(`${key}:namespace_id`);
        }
        break;
      }
      case "analytics_engine": {
        if (actual.dataset !== expected.dataset) {
          mismatched.push(`${key}:dataset`);
        }
        break;
      }
      case "ratelimit": {
        if (actual.namespace_id !== expected.namespace_id) {
          mismatched.push(`${key}:namespace_id`);
        } else if (
          actual.simple &&
          (actual.simple.limit !== expected.simple.limit ||
            actual.simple.period !== expected.simple.period)
        ) {
          mismatched.push(`${key}:simple`);
        }
        break;
      }
      case "send_email": {
        if (
          (actual.destination_address !== undefined ||
            expected.destination_address !== undefined) &&
          actual.destination_address !== expected.destination_address
        ) {
          mismatched.push(`${key}:destination_address`);
        } else if (actual.allowed_sender_addresses !== undefined) {
          const actualSenders = [...actual.allowed_sender_addresses].sort();
          const expectedSenders = [...expected.allowed_sender_addresses].sort();
          if (stableJson(actualSenders) !== stableJson(expectedSenders)) {
            mismatched.push(`${key}:allowed_sender_addresses`);
          }
        }
        break;
      }
      case "plain_text": {
        if (actual.text !== undefined && actual.text !== expected.text) {
          mismatched.push(`${key}:text`);
        }
        break;
      }
      case "json": {
        if (
          actual.json !== undefined &&
          stableJson(actual.json) !== stableJson(expected.json)
        ) {
          mismatched.push(`${key}:json`);
        }
        break;
      }
      case "assets":
      case "images":
      case "secret_text":
        break;
    }
  }

  missing.sort();
  unexpected.sort();
  mismatched.sort();
  if (missing.length === 0 && unexpected.length === 0 && mismatched.length === 0) {
    return { ok: true };
  }
  return { ok: false, missing, unexpected, mismatched };
}

/**
 * The type a file of the server output is uploaded as, or null for one that is
 * no Worker module: a stylesheet, an image or a source map the build left
 * beside the code. Cloudflare refuses a version that holds one (10162). The
 * types are those Wrangler uploads, and JSON. A file left out that the code
 * does import is refused by name when the version is uploaded.
 */
function moduleContentType(modulePath: string): string | null {
  const extension = /\.([a-z]+)$/.exec(modulePath.toLowerCase())?.[1];
  switch (extension) {
    case "js":
    case "mjs":
      return "application/javascript+module";
    case "cjs":
      return "application/javascript";
    case "wasm":
      return "application/wasm";
    case "json":
      return "application/json";
    case "txt":
    case "html":
    case "sql":
      return "text/plain";
    case "bin":
      return "application/octet-stream";
    default:
      return null;
  }
}

function deploymentVarValues(plan: ThemeWorkerDeploymentPlan): string[] {
  return Object.values(plan.native?.vars ?? {})
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .filter((value): value is string => typeof value === "string" && value.length >= 4);
}

function randomBoundary(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return (
    "morph-" +
    Array.from(bytes)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  );
}

function isValidServedAssetPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").some((segment) => segment === "..")
  );
}

function extractTrustedManifestHints(
  rawManifest: unknown,
  storefrontId: string,
  themeBuildId: string,
): Map<string, CanonicalManifestFileHint> {
  const hints = new Map<string, CanonicalManifestFileHint>();
  if (
    typeof rawManifest !== "object" ||
    rawManifest === null ||
    (rawManifest as { buildId?: unknown }).buildId !== themeBuildId ||
    (rawManifest as { storefrontId?: unknown }).storefrontId !== storefrontId ||
    !Array.isArray((rawManifest as { files?: unknown }).files)
  ) {
    return hints;
  }
  for (const entry of (rawManifest as { files: unknown[] }).files) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as {
      path?: unknown;
      sizeBytes?: unknown;
      sha256?: unknown;
    };
    if (
      typeof record.path !== "string" ||
      !Number.isSafeInteger(record.sizeBytes) ||
      (record.sizeBytes as number) < 0
    ) {
      continue;
    }
    hints.set(record.path, {
      sizeBytes: record.sizeBytes as number,
      ...(typeof record.sha256 === "string" && SHA256_HEX_PATTERN.test(record.sha256)
        ? { sha256: record.sha256 }
        : {}),
    });
  }
  return hints;
}

async function resolveManifestHints(
  request: ThemeWorkerDeploymentRequest,
  r2Bucket: R2BucketLike,
): Promise<{ hints: Map<string, CanonicalManifestFileHint>; r2Reads: number }> {
  if (request.manifest) {
    return {
      hints: extractTrustedManifestHints(
        request.manifest,
        request.storefrontId,
        request.themeBuildId,
      ),
      r2Reads: 0,
    };
  }
  const object = await r2Bucket.get(`${request.artifactPrefix}/manifest.json`);
  if (!object || typeof object.text !== "function") {
    return { hints: new Map(), r2Reads: 1 };
  }
  try {
    return {
      hints: extractTrustedManifestHints(
        JSON.parse(await object.text()),
        request.storefrontId,
        request.themeBuildId,
      ),
      r2Reads: 1,
    };
  } catch {
    return { hints: new Map(), r2Reads: 1 };
  }
}

async function readArtifactBytes(
  r2Bucket: R2BucketLike,
  key: string,
  expectedSize?: number,
): Promise<{ bytes: Uint8Array; sha256?: string } | null> {
  const object = await r2Bucket.get(key);
  if (!object) return null;
  // Check metadata before allocating several buffers. The caller also checks
  // the length and both digests of the bytes actually returned.
  if (expectedSize !== undefined && object.size !== undefined && object.size !== expectedSize) {
    await discardStoredArtifactBody(object.body);
    throw new DeployFailureError("ARTIFACT_UNREADABLE", "Worker module size differs from the manifest.");
  }
  const sha256 = storedObjectSha256(object) ?? undefined;
  if (typeof object.arrayBuffer === "function") {
    return { bytes: new Uint8Array(await object.arrayBuffer()), sha256 };
  }
  if (object.body) {
    const bytes = new Uint8Array(await new Response(object.body as BodyInit).arrayBuffer());
    return { bytes, sha256 };
  }
  return null;
}

async function openAssetBody(
  r2Bucket: R2BucketLike,
  key: string,
  expectedSize: number,
  expectedSha256?: string,
): Promise<StoredArtifactBody> {
  const object = await r2Bucket.get(key);
  if (!object) {
    throw new DeployFailureError(
      "ARTIFACT_UNREADABLE",
      `Client asset object "${key}" is missing from storage.`,
    );
  }
  const recordedSha = storedObjectSha256(object);
  if (expectedSha256 && recordedSha && recordedSha !== expectedSha256) {
    throw new DeployFailureError(
      "ARTIFACT_UNREADABLE",
      `Client asset "${key}" checksum does not match manifest.`,
    );
  }
  if (object.body && typeof object.size === "number") {
    if (object.size !== expectedSize) {
      throw new DeployFailureError(
        "ARTIFACT_UNREADABLE",
        `Client asset "${key}" size (${object.size}) does not match manifest (${expectedSize}).`,
      );
    }
    return object.body as ReadableStream<Uint8Array>;
  }
  if (typeof object.arrayBuffer === "function") {
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== expectedSize) {
      throw new DeployFailureError(
        "ARTIFACT_UNREADABLE",
        `Client asset "${key}" size (${bytes.byteLength}) does not match manifest (${expectedSize}).`,
      );
    }
    if (expectedSha256 && calculateArtifactSha256(bytes) !== expectedSha256) {
      throw new DeployFailureError(
        "ARTIFACT_UNREADABLE",
        `Client asset "${key}" SHA-256 does not match manifest.`,
      );
    }
    return bytes;
  }
  throw new DeployFailureError(
    "ARTIFACT_UNREADABLE",
    `Client asset "${key}" could not be read from storage.`,
  );
}

/**
 * Deploys a Theme Worker directly through Cloudflare's Static Assets Direct
 * Upload + Workers Versions/Deployments APIs without booting a deploy Sandbox.
 *
 * - Verifies all Worker modules against manifest SHA-256 and size locally
 *   before making any Cloudflare API call.
 * - Reuses `request.manifest` (falling back to one R2 `manifest.json` GET).
 * - Uses a pluggable asset hasher (default: versioned SHA-256 derivation
 *   `morph-cf-asset-v1`) while keeping full 64-char SHA-256 verification.
 * - Initializes first deploys with an inert 404 stub (zero bindings, secrets,
 *   or assets) and disables `workers.dev` and Preview URLs before uploading
 *   any real Theme Worker code, assets, bindings, or secrets.
 * - Streams missing assets via pull-based backpressure Base64 multipart.
 * - Enforces private-only status before `POST /versions`, before
 *   `POST /deployments`, and after activation, and verifies candidate version
 *   ID, binding identity, and active deployment before returning success.
 * - `prepare` stops once the version is uploaded and verified; it serves
 *   nobody until its `activate`, which asks for private-only status again.
 */
export class CloudflareDirectUploadThemeWorkerDeployer
  implements ThemeWorkerDeployer
{
  readonly kind = "cloudflare-api" as const;

  constructor(private readonly options: CloudflareDirectUploadDeployerOptions) {}

  async deploy(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<ThemeWorkerDeploymentResult> {
    const uploaded = await this.upload(request);
    return uploaded.success ? uploaded.activate({ justChecked: true }) : uploaded;
  }

  async prepare(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<PreparedThemeWorkerDeployment> {
    const uploaded = await this.upload(request);
    return uploaded.success
      ? {
          success: true,
          activate: () => uploaded.activate({ justChecked: false }),
          openTrial: uploaded.openTrial,
        }
      : uploaded;
  }

  private async upload(request: ThemeWorkerDeploymentRequest): Promise<
    | {
        success: true;
        activate(options: {
          /** The upload's own private-only check has only just passed. */
          justChecked: boolean;
        }): Promise<ThemeWorkerDeploymentResult>;
        openTrial(): Promise<ThemeWorkerTrial | null>;
      }
    | Extract<ThemeWorkerDeploymentResult, { success: false }>
  > {
    const startedAt = Date.now();
    const apiToken = this.options.credentials?.apiToken;
    const accountId = this.options.credentials?.accountId;

    if (!apiToken || !accountId) {
      return {
        success: false,
        reason: "CREDENTIALS_MISSING",
        message:
          "Cloudflare deployment credentials are not configured. Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID as Worker secrets.",
      };
    }

    const r2Bucket = this.options.r2Bucket;
    if (!r2Bucket) {
      return {
        success: false,
        reason: "ARTIFACT_UNREADABLE",
        message: "R2 storage bucket binding is not configured.",
      };
    }

    let buildMatch: WranglerDeployBuildMatch | undefined;
    if (this.options.releaseWorkerMatch) {
      if (
        typeof request.themeBuildId !== "string" ||
        request.themeBuildId.trim() === ""
      ) {
        return {
          success: false,
          reason: "DEPLOY_ERROR",
          message:
            "Theme Worker deployment names no build id for the release/Worker build match.",
        };
      }
      if (
        request.plan.modules.some(
          (module) => module.modulePath === THEME_BUILD_MATCH_MODULE,
        )
      ) {
        return {
          success: false,
          reason: "DEPLOY_ERROR",
          message: `The build wrote "${THEME_BUILD_MATCH_MODULE}", a path Morph reserves for its own Worker entry.`,
        };
      }
      buildMatch = { themeBuildId: request.themeBuildId };
    }

    if (
      request.plan.cachePages &&
      request.plan.modules.some(
        (module) => module.modulePath === THEME_PAGE_CACHE_MODULE,
      )
    ) {
      return {
        success: false,
        reason: "DEPLOY_ERROR",
        message: `The build wrote "${THEME_PAGE_CACHE_MODULE}", a path Morph reserves for its own Worker entry.`,
      };
    }

    const secretNames = request.plan.site?.secretNames ?? [];
    let secretValues: Map<string, string> | null = null;
    let secretVersions: Record<string, number> = {};
    if (secretNames.length > 0) {
      const source = this.options.siteSecrets?.(request.storefrontId);
      if (!source) {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: `SITE_SECRET_MISSING: The build declares the secrets ${secretNames.join(", ")}, and no secret store is configured for this deployment. Nothing was deployed.`,
        };
      }
      let read: Map<string, SiteSecretValue>;
      try {
        read = await source.read([...secretNames]);
      } catch {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message:
            "SITE_SECRET_MISSING: The site's secrets could not be read. Nothing was deployed.",
        };
      }
      const missing = secretNames.filter((name) => {
        const entry = read.get(name);
        return (
          typeof entry?.value !== "string" ||
          entry.value.length === 0 ||
          !Number.isInteger(entry.valueVersion)
        );
      });
      if (missing.length > 0) {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: `SITE_SECRET_MISSING: The build declares ${missing.join(", ")}, which ${missing.length === 1 ? "has" : "have"} no value. Set ${missing.length === 1 ? "it" : "them"} in Settings and publish again. Nothing was deployed.`,
        };
      }
      secretValues = new Map(secretNames.map((name) => [name, read.get(name)!.value]));
      secretVersions = Object.fromEntries(
        secretNames.map((name) => [name, read.get(name)!.valueVersion]),
      );
    }
    if (request.plan.accessGatedByCore) {
      const master = this.options.accessHandoffSecret?.trim();
      if (!master) {
        return {
          success: false,
          reason: "MISSING_ACCESS_HANDOFF_SECRET",
          message:
            "MISSING_ACCESS_HANDOFF_SECRET: Protected Pages Functions routes require THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET) for cryptographic handoff. Nothing was deployed.",
        };
      }
      const subkey = await derivePagesAccessHandoffKey(
        master,
        request.storefrontId,
        request.themeBuildId,
      );
      secretValues = secretValues ? new Map(secretValues) : new Map();
      secretValues.set(MORPH_ACCESS_HANDOFF_KEY_VAR, subkey);
    }

    const varValues = deploymentVarValues(request.plan);
    const siteSecretValues = secretValues ? [...secretValues.values()] : [];
    const scrub = (text: string) =>
      siteSecretValues.reduce(
        (scrubbed, value) => scrubbed.split(value).join("[secret]"),
        varValues.reduce(
          (scrubbed, value) => scrubbed.split(value).join("[var]"),
          scrubDeploymentSecrets(text, [apiToken, accountId]),
        ),
      );

    const assetHasher = this.options.assetHasher ?? sha256DerivedAssetHasher;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const baseUrl = (this.options.apiBaseUrl ?? CLOUDFLARE_API_BASE_URL).replace(
      /\/+$/,
      "",
    );
    const workersBase = `${baseUrl}/accounts/${accountId}/workers`;
    const scriptName = request.plan.scriptName;
    const scriptPath = `/scripts/${scriptName}`;
    const maxDurationMs = this.options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;

    const CF_NOT_FOUND = Symbol("CF_NOT_FOUND");

    const apiCall = async <T>(
      route: string,
      options: {
        method?: "GET" | "POST" | "PUT";
        body?: BodyInit | null;
        headers?: Record<string, string>;
        authToken?: string;
        allowNotFound?: boolean;
        /** Cloudflare's error codes that mean "not found" for this read. */
        notFoundCodes?: readonly number[];
        duplex?: "half";
      } = {},
    ): Promise<T | typeof CF_NOT_FOUND> => {
      const method = options.method ?? "GET";
      const headers: Record<string, string> = {
        Authorization: `Bearer ${options.authToken ?? apiToken}`,
        ...options.headers,
      };
      const init: RequestInit & { duplex?: "half" } = {
        method,
        headers,
        body: options.body ?? undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(maxDurationMs),
        ...(options.duplex ? { duplex: options.duplex } : {}),
      };
      const response = await fetchImpl(`${workersBase}${route}`, init);
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Cloudflare API ${method} ${route} returned an unexpected HTTP redirect (HTTP ${response.status}).`,
        );
      }
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Cloudflare API ${method} ${route} returned non-JSON response (HTTP ${response.status}).`,
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Cloudflare API ${method} ${route} returned an invalid response envelope (HTTP ${response.status}).`,
        );
      }
      const payload = parsed as CloudflareEnvelope<T>;
      const errorCodes = Array.isArray(payload.errors)
        ? payload.errors
            .map((e) => (typeof e === "object" && e !== null ? e.code : undefined))
            .filter((code): code is number => typeof code === "number")
        : [];
      if (
        options.allowNotFound &&
        method === "GET" &&
        response.status === 404 &&
        payload.success === false &&
        errorCodes.some((code) =>
          (options.notFoundCodes ?? [10090, 10007]).includes(code),
        )
      ) {
        return CF_NOT_FOUND;
      }
      if (!response.ok || payload.success !== true) {
        const msg = Array.isArray(payload.errors)
          ? payload.errors
              .map((e) =>
                typeof e === "object" && e !== null
                  ? `${e.code ?? ""}:${e.message ?? ""}`
                  : "",
              )
              .filter(Boolean)
              .join("; ")
          : "";
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Cloudflare API ${method} ${route} failed with HTTP ${response.status}: ${msg || text.slice(0, 300)}`,
        );
      }
      if (
        !Object.prototype.hasOwnProperty.call(payload, "result") ||
        payload.result === undefined
      ) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Cloudflare API ${method} ${route} returned a response without a result field.`,
        );
      }
      return payload.result as T;
    };

    const verifyVersion = async (
      versionId: string,
      expectedBindings: readonly DirectUploadWorkerBinding[],
      phaseLabel: string,
    ) => {
      const read = () =>
        apiCall<{
          id?: unknown;
          resources?: { bindings?: DirectUploadActualBinding[] };
        }>(`${scriptPath}/versions/${versionId}`, {
          allowNotFound: true,
          notFoundCodes: [100146],
        });
      let candidate = await read();
      // Cloudflare gave this id for the upload just now, and can still answer
      // that it has no such version for a moment.
      for (const delayMs of STALE_READ_DELAYS_MS) {
        if (candidate !== CF_NOT_FOUND) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        candidate = await read();
      }
      if (candidate === CF_NOT_FOUND || candidate?.id !== versionId) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `${phaseLabel} version identity mismatch (expected ${versionId}, received ${candidate === CF_NOT_FOUND ? "not_found" : String(candidate?.id ?? "")}).`,
        );
      }
      const actualBindings = Array.isArray(candidate.resources?.bindings)
        ? candidate.resources.bindings.filter(
            (b): b is DirectUploadActualBinding =>
              typeof b?.name === "string" && typeof b?.type === "string",
          )
        : [];
      const bindingCheck = verifyCandidateVersionBindings(
        actualBindings,
        expectedBindings,
      );
      if (!bindingCheck.ok) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `${phaseLabel} binding check failed (missing: [${bindingCheck.missing.join(", ")}], unexpected: [${bindingCheck.unexpected.join(", ")}], mismatched: [${bindingCheck.mismatched.join(", ")}]). Version was not activated.`,
        );
      }
    };

    const parseSubdomainStatus = (
      raw: unknown,
    ): { enabled: boolean; previews_enabled: boolean } => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw) ||
        typeof (raw as { enabled?: unknown }).enabled !== "boolean" ||
        typeof (raw as { previews_enabled?: unknown }).previews_enabled !== "boolean"
      ) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          "Cloudflare subdomain status response had an invalid format.",
        );
      }
      return raw as { enabled: boolean; previews_enabled: boolean };
    };

    const ensureNoCustomDomains = async () => {
      const domains = await apiCall<unknown[]>(
        `/domains?service=${encodeURIComponent(scriptName)}`,
      );
      if (!Array.isArray(domains) || domains.length > 0) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          "Theme Worker has unexpected custom domain attachments.",
        );
      }
    };

    const ensureSubdomainOff = async () => {
      let subdomain = parseSubdomainStatus(
        await apiCall<unknown>(`${scriptPath}/subdomain`),
      );
      if (subdomain.enabled !== false || subdomain.previews_enabled !== false) {
        await apiCall(`${scriptPath}/subdomain`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: false, previews_enabled: false }),
        });
        subdomain = parseSubdomainStatus(
          await apiCall<unknown>(`${scriptPath}/subdomain`),
        );
        if (subdomain.enabled !== false || subdomain.previews_enabled !== false) {
          throw new DeployFailureError(
            "UPLOAD_REJECTED",
            "Theme Worker subdomain or preview URLs remained enabled after disabling.",
          );
        }
      }
    };

    // Two independent questions, asked together; both must hold.
    const enforcePrivateOnly = async () => {
      await Promise.all([ensureSubdomainOff(), ensureNoCustomDomains()]);
    };

    const verifyActiveDeployment = async (
      expectedVersionId: string | null,
    ): Promise<string> => {
      const list = async (): Promise<DeploymentRecord[]> => {
        const listed = await apiCall<{ deployments?: DeploymentRecord[] }>(
          `${scriptPath}/deployments`,
        );
        return listed !== CF_NOT_FOUND && Array.isArray(listed?.deployments)
          ? listed.deployments
          : [];
      };
      let deployments = await list();
      // Cloudflare accepted this deployment, and its list can still answer
      // from before it for a moment. A list without the version is that one
      // and is read again; one that has it under a newer deployment is
      // another writer's, and is refused below at once.
      for (const delayMs of STALE_READ_DELAYS_MS) {
        if (
          expectedVersionId === null ||
          deployments.some((deployment) =>
            deployment?.versions?.some(
              (version) => version?.version_id === expectedVersionId,
            ),
          )
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        deployments = await list();
      }
      const versions = deployments[0]?.versions;
      if (
        !Array.isArray(versions) ||
        versions.length !== 1 ||
        versions[0]?.percentage !== 100 ||
        typeof versions[0]?.version_id !== "string" ||
        !versions[0].version_id
      ) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          "Active deployment verification failed: expected a single version at 100%.",
        );
      }
      const activeVersionId = versions[0].version_id;
      if (expectedVersionId !== null && activeVersionId !== expectedVersionId) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          `Active deployment version mismatch (expected ${expectedVersionId}, got ${activeVersionId}).`,
        );
      }
      return activeVersionId;
    };

    const failed = (
      error: unknown,
    ): Extract<ThemeWorkerDeploymentResult, { success: false }> => {
      if (error instanceof DeployFailureError) {
        const message = scrub(error.message).slice(0, 500);
        return {
          success: false,
          reason: error.reason,
          message,
          ...(error.diagnostics
            ? { diagnostics: error.diagnostics.map((d) => scrub(d).slice(0, 2000)) }
            : {}),
        };
      }
      const message = scrub(
        error instanceof Error ? error.message : String(error),
      );
      return {
        success: false,
        reason: /timed? ?out|abort/i.test(message)
          ? "DEPLOY_TIMEOUT"
          : "DEPLOY_ERROR",
        message: `Theme Worker direct upload error: ${message.slice(0, 500)}`,
      };
    };

    try {
      let r2Reads = 0;
      let uploadedAssets = 0;
      let uploadedBytes = 0;
      let initMs = 0;
      let assetsSessionMs = 0;
      let assetsUploadMs = 0;
      let versionUploadMs = 0;

      const resolvedManifest = await resolveManifestHints(request, r2Bucket);
      const manifestHints = resolvedManifest.hints;
      r2Reads += resolvedManifest.r2Reads;

      // Verify every Worker module locally before making any Cloudflare API call.
      const verifiedModules: Array<{
        module: ThemeWorkerDeploymentPlan["modules"][number];
        type: string;
        bytes: Uint8Array;
      }> = [];
      // Preserve plan order in the multipart body. Drain outstanding reads
      // on failure before returning, with no requests to the deployment API.
      const moduleStart = Date.now();
      const indexed = request.plan.modules
        .flatMap((module) => {
          const type = moduleContentType(module.modulePath);
          return type ? [{ module, type }] : [];
        })
        .map((entry, index) => ({ ...entry, index }));
      await runWithConcurrency(indexed, 4, async ({ module, type, index }) => {
        const hint = manifestHints.get(module.artifactPath);
        if (!hint?.sha256) {
          throw new DeployFailureError(
            "ARTIFACT_UNREADABLE",
            `Worker module "${module.modulePath}" is missing a valid SHA-256 manifest entry.`,
          );
        }
        r2Reads += 1;
        const loaded = await readArtifactBytes(
          r2Bucket,
          artifactStorageKey(
            request.artifactPrefix,
            module.artifactPath,
            module.storedBuildId,
          ),
          hint.sizeBytes,
        );
        if (!loaded) {
          throw new DeployFailureError(
            "ARTIFACT_UNREADABLE",
            `Worker module "${module.modulePath}" is missing from the immutable artifact.`,
          );
        }
        if (loaded.bytes.byteLength !== hint.sizeBytes) {
          throw new DeployFailureError(
            "ARTIFACT_UNREADABLE",
            `Worker module "${module.modulePath}" size (${loaded.bytes.byteLength}) does not match manifest (${hint.sizeBytes}).`,
          );
        }
        const actualSha256 = calculateArtifactSha256(loaded.bytes);
        if (actualSha256 !== hint.sha256) {
          throw new DeployFailureError(
            "ARTIFACT_UNREADABLE",
            `Worker module "${module.modulePath}" SHA-256 does not match manifest.`,
          );
        }
        if (loaded.sha256 && loaded.sha256 !== actualSha256) {
          throw new DeployFailureError(
            "ARTIFACT_UNREADABLE",
            `Worker module "${module.modulePath}" SHA-256 does not match stored checksum.`,
          );
        }
        verifiedModules[index] = { module, type, bytes: loaded.bytes };
      });
      const moduleVerifyMs = Date.now() - moduleStart;

      // Check deployments before assets-upload-session so first deploys are
      // initialized with an inert private 404 stub before any real Theme code,
      // assets, bindings, or secrets are uploaded.
      const initStart = Date.now();
      const priorDeployments = await apiCall<{ deployments?: DeploymentRecord[] }>(
        `${scriptPath}/deployments`,
        { allowNotFound: true },
      );
      let isFirstDeploy = false;
      let liveVersionId: string | null = null;
      if (priorDeployments === CF_NOT_FOUND) {
        isFirstDeploy = true;
      } else if (
        typeof priorDeployments === "object" &&
        priorDeployments !== null &&
        !Array.isArray(priorDeployments) &&
        Array.isArray(priorDeployments.deployments)
      ) {
        if (priorDeployments.deployments.length === 0) {
          isFirstDeploy = true;
        }
        const live = priorDeployments.deployments[0]?.versions?.find(
          (deployed) => deployed?.percentage === 100,
        );
        if (typeof live?.version_id === "string") {
          liveVersionId = live.version_id;
        }
      } else {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          "Cloudflare deployments listing returned an invalid response.",
        );
      }

      if (isFirstDeploy) {
        await ensureNoCustomDomains();
        // The stub goes live at once. Whoever took this deployment's lease
        // over may have put a real site there since the listing above.
        await request.beginSwitch?.();
        const stubForm = new FormData();
        stubForm.set(
          "metadata",
          JSON.stringify({
            main_module: "index.js",
            compatibility_date: request.plan.compatibilityDate,
            compatibility_flags: [],
            keep_bindings: [],
            bindings: [],
          }),
        );
        stubForm.set(
          "index.js",
          new Blob(
            ['export default { fetch() { return new Response(null, { status: 404 }); } };'],
            { type: "application/javascript+module" },
          ),
          "index.js",
        );
        await apiCall<{ id?: string }>(scriptPath, {
          method: "PUT",
          body: stubForm,
        });
        await enforcePrivateOnly();
      }
      initMs = Date.now() - initStart;

      let assetsJwt: string | undefined;
      let versionProofPath: string | undefined;
      if (request.plan.assets.length > 0) {
        const cfManifest: Record<string, { hash: string; size: number }> =
          Object.create(null);
        const byHash = new Map<
          string,
          { asset: ThemeWorkerAsset; key: string; sizeBytes: number; sha256: string }
        >();

        for (const asset of request.plan.assets) {
          if (!isValidServedAssetPath(asset.servedPath) || asset.servedPath in cfManifest) {
            throw new DeployFailureError(
              "UPLOAD_REJECTED",
              `Invalid or duplicate planned asset path "${asset.servedPath}".`,
            );
          }
          const key = artifactStorageKey(
            request.artifactPrefix,
            asset.artifactPath,
            asset.storedBuildId,
          );
          const hint = manifestHints.get(asset.artifactPath);
          let sizeBytes: number;
          let sha256: string;

          if (hint?.sha256) {
            sizeBytes = hint.sizeBytes;
            sha256 = hint.sha256;
          } else {
            r2Reads += 1;
            const loaded = await readArtifactBytes(r2Bucket, key);
            if (!loaded) {
              throw new DeployFailureError(
                "ARTIFACT_UNREADABLE",
                `Client asset "${asset.servedPath}" is missing from the immutable artifact.`,
              );
            }
            sizeBytes = loaded.bytes.byteLength;
            sha256 = calculateArtifactSha256(loaded.bytes);
            if (loaded.sha256 && loaded.sha256 !== sha256) {
              throw new DeployFailureError(
                "ARTIFACT_UNREADABLE",
                `Client asset "${asset.servedPath}" SHA-256 does not match stored checksum.`,
              );
            }
          }

          const hash = assetHasher.deriveAssetHash({
            servedPath: asset.servedPath,
            contentType: asset.contentType,
            sizeBytes,
            sha256,
          });
          if (!isValidDirectUploadAssetHash(hash)) {
            throw new DeployFailureError(
              "UPLOAD_REJECTED",
              `Asset hash for "${asset.servedPath}" is not a valid Cloudflare Direct Upload hash.`,
            );
          }

          const prior = byHash.get(hash);
          if (
            prior &&
            (prior.sha256 !== sha256 ||
              prior.asset.contentType !== asset.contentType)
          ) {
            throw new DeployFailureError(
              "UPLOAD_REJECTED",
              `Ambiguous asset hash collision for "${asset.servedPath}".`,
            );
          }
          cfManifest[asset.servedPath] = { hash, size: sizeBytes };
          if (!prior) {
            byHash.set(hash, { asset, key, sizeBytes, sha256 });
          }
        }

        // The build's own path for a file it already has, so nothing more is
        // uploaded. Not HTML, which a site may answer an unknown address with.
        // The build match module must see every request, so it takes none.
        const proof = `${VERSION_PROOF_ROOT}${request.themeBuildId}`;
        const proofFile = buildMatch
          ? undefined
          : request.plan.assets.find(
              (asset) => !/^text\/html\b/i.test(asset.contentType),
            );
        if (proofFile && isValidServedAssetPath(proof) && !(proof in cfManifest)) {
          cfManifest[proof] = cfManifest[proofFile.servedPath]!;
          versionProofPath = proof;
        }

        const sessionStart = Date.now();
        const session = await apiCall<{ jwt?: unknown; buckets?: unknown }>(
          `${scriptPath}/assets-upload-session`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ manifest: cfManifest }),
          },
        );
        assetsSessionMs = Date.now() - sessionStart;
        if (
          session === CF_NOT_FOUND ||
          typeof session?.jwt !== "string" ||
          !session.jwt ||
          !Array.isArray(session.buckets)
        ) {
          throw new DeployFailureError(
            "UPLOAD_REJECTED",
            "Cloudflare assets upload session returned an invalid response.",
          );
        }

        if (session.buckets.length === 0) {
          assetsJwt = session.jwt;
        } else {
          const seen = new Set<string>();
          const buckets: string[][] = [];
          for (const bucket of session.buckets) {
            if (!Array.isArray(bucket) || bucket.length === 0) {
              throw new DeployFailureError(
                "UPLOAD_REJECTED",
                "Cloudflare assets upload session returned an empty bucket.",
              );
            }
            const hashes: string[] = [];
            for (const hash of bucket) {
              if (typeof hash !== "string" || !byHash.has(hash) || seen.has(hash)) {
                throw new DeployFailureError(
                  "UPLOAD_REJECTED",
                  "Cloudflare assets upload session requested an unknown or duplicate asset hash.",
                );
              }
              seen.add(hash);
              hashes.push(hash);
            }
            buckets.push(hashes);
          }

          const uploadStart = Date.now();
          let completionJwt: string | undefined;
          for (let i = 0; i < buckets.length; i += 1) {
            const hashes = buckets[i]!;
            const multipart = createStreamingBase64MultipartBody(
              hashes.map((hash) => {
                const entry = byHash.get(hash)!;
                return {
                  name: hash,
                  filename: hash,
                  contentType: entry.asset.contentType || "application/octet-stream",
                  sizeBytes: entry.sizeBytes,
                  expectedSha256: entry.sha256,
                  openBody: () => {
                    r2Reads += 1;
                    return openAssetBody(
                      r2Bucket,
                      entry.key,
                      entry.sizeBytes,
                      entry.sha256,
                    );
                  },
                };
              }),
              randomBoundary(),
              ASSET_LOOK_AHEAD,
            );
            const uploaded = await apiCall<{ jwt?: unknown }>(
              "/assets/upload?base64=true",
              {
                method: "POST",
                authToken: session.jwt,
                headers: {
                  "Content-Type": multipart.contentType,
                  "Content-Length": String(multipart.contentLength),
                },
                body: multipart.body,
                duplex: "half",
              },
            );
            for (const hash of hashes) {
              const entry = byHash.get(hash)!;
              uploadedAssets += 1;
              uploadedBytes += entry.sizeBytes;
            }
            const isLast = i === buckets.length - 1;
            const uploadedJwt =
              uploaded !== CF_NOT_FOUND && uploaded !== null ? uploaded.jwt : undefined;
            if (isLast) {
              if (typeof uploadedJwt !== "string" || !uploadedJwt) {
                throw new DeployFailureError(
                  "UPLOAD_REJECTED",
                  "Cloudflare assets upload did not return a completion token.",
                );
              }
              completionJwt = uploadedJwt;
            } else if (uploadedJwt) {
              throw new DeployFailureError(
                "UPLOAD_REJECTED",
                "Cloudflare assets upload returned a premature completion token.",
              );
            }
          }
          assetsUploadMs = Date.now() - uploadStart;
          assetsJwt = completionJwt;
        }
      }

      const { metadata, expectedBindings } = buildDirectUploadWorkerMetadata(
        request.plan,
        {
          buildMatch,
          assetsJwt,
          versionProofPath,
          secretValues,
        },
      );

      const form = new FormData();
      form.set("metadata", JSON.stringify(metadata));

      if (buildMatch) {
        form.set(
          THEME_BUILD_MATCH_MODULE,
          new Blob(
            [themeBuildMatchModuleSource(themeWorkerEntryModule(request.plan))],
            { type: "application/javascript+module" },
          ),
          THEME_BUILD_MATCH_MODULE,
        );
      }
      if (request.plan.cachePages) {
        form.set(
          THEME_PAGE_CACHE_MODULE,
          new Blob([themePageCacheModuleSource(request.plan.mainModule)], {
            type: "application/javascript+module",
          }),
          THEME_PAGE_CACHE_MODULE,
        );
      }

      for (const { module, type, bytes } of verifiedModules) {
        form.set(
          module.modulePath,
          new Blob([bytes.slice().buffer], { type }),
          module.modulePath,
        );
      }

      // Unified candidate-version upload & activation for both first deploys
      // (onto the private inert stub) and subsequent deploys. Verify
      // private-only status BEFORE uploading any candidate version, BEFORE
      // activating traffic, and AFTER activation.
      const versionStart = Date.now();
      await enforcePrivateOnly();
      const version = await apiCall<{ id?: unknown }>(`${scriptPath}/versions`, {
        method: "POST",
        body: form,
      });
      if (
        version === CF_NOT_FOUND ||
        typeof version?.id !== "string" ||
        !version.id
      ) {
        throw new DeployFailureError(
          "UPLOAD_REJECTED",
          "Cloudflare Worker version upload did not return a version id.",
        );
      }
      await Promise.all([
        verifyVersion(version.id, expectedBindings, "Candidate"),
        enforcePrivateOnly(),
      ]);
      versionUploadMs = Date.now() - versionStart;

      const versionId = version.id;
      const uploadMs = Date.now() - startedAt;

      const deployVersions = (
        versions: { version_id: string; percentage: number }[],
      ) =>
        apiCall(`${scriptPath}/deployments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ strategy: "percentage", versions }),
        });

      return {
        success: true,
        // At 0% no visitor is ever sent to it; only a request naming it is,
        // and only Core can reach this Worker at all.
        openTrial: async () => {
          if (liveVersionId === null) return null;
          const live = { version_id: liveVersionId, percentage: 100 };
          try {
            await enforcePrivateOnly();
            await deployVersions([live, { version_id: versionId, percentage: 0 }]);
          } catch (error) {
            console.warn("Theme Worker trial not opened:", failed(error).message);
            return null;
          }
          return {
            headers: {
              "Cloudflare-Workers-Version-Overrides": `${scriptName}="${versionId}"`,
            },
            ...(versionProofPath ? { proofPath: versionProofPath } : {}),
            close: async () => {
              try {
                await deployVersions([live]);
              } catch (error) {
                // Left at 0%: it still serves nobody.
                console.warn("Theme Worker trial not closed:", failed(error).message);
              }
            },
          };
        },
        activate: async ({ justChecked }) => {
          const activateStart = Date.now();
          try {
            // Time has passed since the upload checked it: a site migration
            // and the release's own switch may lie between.
            if (!justChecked) await enforcePrivateOnly();
            await deployVersions([{ version_id: versionId, percentage: 100 }]);
            const [deploymentId] = await Promise.all([
              verifyActiveDeployment(versionId),
              enforcePrivateOnly(),
            ]);
            const activateMs = Date.now() - activateStart;
            // The deployer's own work, not what its caller did in between.
            const durationMs = uploadMs + activateMs;
            console.info(
              JSON.stringify({
                event: "theme_worker_direct_upload",
                scriptName,
                themeBuildId: request.themeBuildId,
                isFirstDeploy,
                plannedAssets: request.plan.assets.length,
                uploadedAssets,
                uploadedBytes,
                r2Reads,
                moduleVerifyMs,
                initMs,
                assetsSessionMs,
                assetsUploadMs,
                versionUploadMs,
                activateMs,
                durationMs,
              }),
            );
            return {
              success: true,
              scriptName,
              deploymentId,
              durationMs,
              ...(request.plan.site ? { siteSecretVersions: secretVersions } : {}),
            };
          } catch (error) {
            return failed(error);
          }
        },
      };
    } catch (error) {
      return failed(error);
    }
  }
}
