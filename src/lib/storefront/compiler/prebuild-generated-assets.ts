import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  decodeSourcePack,
  encodeSourcePack,
  SOURCE_PACK_MIN_FILES,
} from "@/lib/storefront/storage/theme-source-pack";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
  planAstroPrebuildScripts,
  prebuildOfflinePreloadSource,
  previewPrebuildSteps,
} from "../theme-framework/astro-prebuild-scripts";
import {
  runLocalAstroPrebuildStep,
  type LocalPrebuildTools,
} from "./local-astro-prebuild-step";

/**
 * Controlled per-step prebuild generated-asset caching and restoration for
 * Astro Live Preview and Builds.
 *
 * Design principles:
 * - Reuses Morph's existing immutable `ThemeSourceBlobStore` (SHA-256 deduped,
 *   zero new R2 bucket) and existing `MSP1` pack encoder/decoder
 *   (`theme-source-pack.ts`) under `theme-prebuild-cache/v1/<scope>/...`.
 * - Never executes unvalidated shell strings or skips invalid `prebuild`.
 * - Executes validated literal `node scripts/<name>.{mjs,cjs,js}` scripts
 *   sequentially with `.morph/prebuild-offline-preload.mjs` (blocking network +
 *   `child_process` as defense-in-depth, plus FS read/dir tracing).
 * - Per-step recorded dependency caching:
 *   - `stepBaseKey` hashes node major, lockfiles, `package.json`, script source,
 *     and static relative imports.
 *   - Recorded `tracedFiles` + `tracedDirs` (complete sorted listings + digests,
 *     catching add/delete/rename/modify) + `priorOutputPaths` compute each step's
 *     exact `stepCacheKey`. Unrelated `src/` or CSS edits stay cache hits.
 *   - Falls back conservatively to hashing all workspace files when a script uses
 *     `eval`, `new Function`, dynamic `import()`, or writes outputs with zero
 *     observed FS reads.
 * - Chunked MSP1 packs (`<= 8 MiB` per pack, single files `<= 2 MiB`):
 *   - Restores sequentially one pack at a time (bounded memory), verifying
 *     every file's SHA-256 and falling back per-file to immutable blobs if a
 *     pack is missing or corrupt.
 * - Atomic publication: step manifests/traces publish only after exit 0 and
 *   validation; composite revision records publish only after ALL steps pass.
 * - Never enables automatic R2 deletion.
 */

export const PREBUILD_GENERATED_MANIFEST_PATH =
  ".morph/prebuild-generated-files.json";

const PREBUILD_CACHE_PREFIX = "theme-prebuild-cache/v1";
// 2: 1 could hold a step whose output under `dist/` it did not record.
const PREBUILD_CACHE_FORMAT = 2;
const PREBUILD_TRACE_FORMAT = 3;
const PREBUILD_REVISION_FORMAT = 2;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const REVISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const BLOB_PUT_CONCURRENCY = 8;
const BLOB_GET_CONCURRENCY = 8;

/** Keep each MSP1 pack <= 8 MiB (half of `SOURCE_PACK_MAX_BYTES = 16 MiB`). */
export const PREBUILD_PACK_MAX_BYTES = 8 * 1024 * 1024;
/** Files larger than 2 MiB stay individual immutable blobs outside packs. */
export const PREBUILD_PACK_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;

export const DEFAULT_PREBUILD_GENERATED_LIMITS = Object.freeze({
  maxFiles: 3_000,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
  defaultTimeoutMs: 180_000,
});

export type PrebuildSourceFile = Readonly<{ path: string; content: string }>;
export type PrebuildBinaryRef = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
}>;

export type PrebuildGeneratedFileEntry = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
}>;

export type PrebuildPackRef = Readonly<{
  digest: string;
  sizeBytes: number;
  fileCount: number;
}>;

export type PrebuildTracedDir = Readonly<{
  path: string;
  recursive: boolean;
}>;

export type PrebuildStepTrace = Readonly<{
  format: 3;
  stepBaseKey: string;
  tracedFiles: readonly string[];
  tracedDirs: readonly PrebuildTracedDir[];
  conservativeAll: boolean;
  updatedAt: string;
}>;

export type PrebuildRevisionRecord = Readonly<{
  format: 2;
  compositeCacheKey: string;
  steps: readonly Readonly<{ script: string; cacheKey: string }>[];
  updatedAt: string;
}>;

export type PrebuildGeneratedAssetManifest = Readonly<{
  format: 2;
  cacheKey: string;
  stepBaseKey?: string;
  script?: string;
  scripts: readonly string[];
  createdAt: string;
  totalBytes: number;
  files: readonly PrebuildGeneratedFileEntry[];
  packs?: readonly PrebuildPackRef[];
  /** True when dependency analysis conservatively hashed `src/` too. */
  dependsOnSrc: boolean;
}>;

export type PrebuildGeneratedAssetCacheStore = Readonly<{
  getManifest(
    scope: string,
    cacheKey: string,
  ): Promise<PrebuildGeneratedAssetManifest | null>;
  putManifest(
    scope: string,
    cacheKey: string,
    manifest: PrebuildGeneratedAssetManifest,
  ): Promise<void>;
  getRevisionPointer(scope: string, revisionId: string): Promise<string | null>;
  putRevisionPointer(
    scope: string,
    revisionId: string,
    cacheKey: string,
  ): Promise<void>;
  getStepTrace?(
    scope: string,
    stepBaseKey: string,
  ): Promise<PrebuildStepTrace | null>;
  putStepTrace?(
    scope: string,
    stepBaseKey: string,
    trace: PrebuildStepTrace,
  ): Promise<void>;
  getPack?(scope: string, packDigest: string): Promise<Uint8Array | null>;
  putPack?(
    scope: string,
    packDigest: string,
    bytes: Uint8Array,
  ): Promise<void>;
  getRevisionRecord?(
    scope: string,
    revisionId: string,
  ): Promise<PrebuildRevisionRecord | null>;
  putRevisionRecord?(
    scope: string,
    revisionId: string,
    record: PrebuildRevisionRecord,
  ): Promise<void>;
}>;

export type PrebuildR2Ops = {
  heads: number;
  gets: number;
  puts: number;
  getBytes: number;
  putBytes: number;
};

export type PrebuildStepTiming = Readonly<{
  script: string;
  ms: number;
}>;

export type PrebuildStepResult = Readonly<{
  script: string;
  status: "cache-hit" | "generated";
  cacheKey: string;
  ms: number;
  fileCount: number;
  packCount: number;
  tracedFileCount: number;
  tracedDirCount: number;
  conservativeAll: boolean;
}>;

export type PrebuildProgressEvent = Readonly<{
  phase: "checking-cache" | "restoring" | "running-script" | "storing" | "done";
  message: string;
  stepIndex?: number;
  stepTotal?: number;
  script?: string;
}>;

export type EnsurePrebuildGeneratedAssetsResult =
  | Readonly<{
      status: "none";
      generatedFiles: readonly PrebuildGeneratedFileEntry[];
      stepResults: readonly PrebuildStepResult[];
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>
  | Readonly<{
      status: "cache-hit";
      cacheKey: string;
      dependsOnSrc: boolean;
      generatedFiles: readonly PrebuildGeneratedFileEntry[];
      restoredCount: number;
      stepResults: readonly PrebuildStepResult[];
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>
  | Readonly<{
      status: "generated";
      cacheKey: string;
      dependsOnSrc: boolean;
      generatedFiles: readonly PrebuildGeneratedFileEntry[];
      stepTimings: readonly PrebuildStepTiming[];
      stepResults: readonly PrebuildStepResult[];
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>
  | Readonly<{
      status: "refused" | "failed";
      code: string;
      message: string;
      cacheKey?: string;
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>;

type R2CacheBucketLike = {
  get(
    key: string,
  ): Promise<{ text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: string | Uint8Array): Promise<unknown>;
};

const LOCKFILE_RE = /^(?:package-lock\.json|pnpm-lock\.yaml|bun\.lockb?)$/;
const IGNORED_TOP_DIRS = new Set([
  "node_modules",
  ".git",
  ".morph",
  ".wrangler",
  ".astro",
  "dist",
]);

function assertScope(scope: string): string {
  if (!SCOPE_RE.test(scope)) {
    throw new Error("PREBUILD_CACHE_SCOPE_INVALID");
  }
  return scope;
}

function assertHex64(value: string): string {
  if (!HEX64_RE.test(value)) {
    throw new Error("PREBUILD_CACHE_KEY_INVALID");
  }
  return value;
}

function assertRevisionId(revisionId: string): string {
  if (!REVISION_ID_RE.test(revisionId)) {
    throw new Error("PREBUILD_REVISION_ID_INVALID");
  }
  return revisionId;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function isSafeGeneratedRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized.endsWith("/")
  ) {
    return false;
  }
  const segs = normalized.split("/");
  if (
    segs.some(
      (seg) =>
        seg === "" ||
        seg === "." ||
        seg === ".." ||
        seg === "node_modules" ||
        seg === ".git" ||
        seg === ".morph" ||
        seg === ".wrangler",
    )
  ) {
    return false;
  }
  return true;
}

function isSafeTracedPath(relPath: string, allowRoot: boolean): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (allowRoot && normalized === ".") return true;
  return isSafeGeneratedRelativePath(normalized);
}

function isValidPackRef(p: unknown): p is PrebuildPackRef {
  const r = p as Partial<PrebuildPackRef> | null;
  return Boolean(
    r &&
      typeof r.digest === "string" &&
      HEX64_RE.test(r.digest) &&
      typeof r.sizeBytes === "number" &&
      Number.isSafeInteger(r.sizeBytes) &&
      r.sizeBytes >= 8 &&
      r.sizeBytes <= PREBUILD_PACK_MAX_BYTES &&
      typeof r.fileCount === "number" &&
      Number.isSafeInteger(r.fileCount) &&
      r.fileCount > 0,
  );
}

function isValidManifest(
  value: unknown,
  expectedCacheKey?: string,
): value is PrebuildGeneratedAssetManifest {
  const m = value as Partial<PrebuildGeneratedAssetManifest> | null;
  if (
    !m ||
    m.format !== PREBUILD_CACHE_FORMAT ||
    typeof m.cacheKey !== "string" ||
    !HEX64_RE.test(m.cacheKey) ||
    (expectedCacheKey !== undefined && m.cacheKey !== expectedCacheKey) ||
    !Array.isArray(m.scripts) ||
    !Array.isArray(m.files) ||
    typeof m.totalBytes !== "number" ||
    !Number.isSafeInteger(m.totalBytes) ||
    m.totalBytes < 0 ||
    typeof m.dependsOnSrc !== "boolean"
  ) {
    return false;
  }
  if (m.packs !== undefined && (!Array.isArray(m.packs) || !m.packs.every(isValidPackRef))) {
    return false;
  }
  return m.files.every(
    (f) =>
      f &&
      typeof f.path === "string" &&
      isSafeGeneratedRelativePath(f.path) &&
      typeof f.digest === "string" &&
      HEX64_RE.test(f.digest) &&
      typeof f.sizeBytes === "number" &&
      Number.isSafeInteger(f.sizeBytes) &&
      f.sizeBytes >= 0,
  );
}

function isValidStepTrace(
  value: unknown,
  expectedBaseKey?: string,
): value is PrebuildStepTrace {
  const t = value as Partial<PrebuildStepTrace> | null;
  if (
    !t ||
    t.format !== PREBUILD_TRACE_FORMAT ||
    typeof t.stepBaseKey !== "string" ||
    !HEX64_RE.test(t.stepBaseKey) ||
    (expectedBaseKey !== undefined && t.stepBaseKey !== expectedBaseKey) ||
    !Array.isArray(t.tracedFiles) ||
    !Array.isArray(t.tracedDirs) ||
    typeof t.conservativeAll !== "boolean"
  ) {
    return false;
  }
  if (
    !t.tracedFiles.every(
      (p) => typeof p === "string" && isSafeTracedPath(p, false),
    )
  ) {
    return false;
  }
  return t.tracedDirs.every(
    (d) =>
      d &&
      typeof d.path === "string" &&
      isSafeTracedPath(d.path, true) &&
      typeof d.recursive === "boolean",
  );
}

function isValidRevisionRecord(value: unknown): value is PrebuildRevisionRecord {
  const r = value as Partial<PrebuildRevisionRecord> | null;
  return Boolean(
    r &&
      r.format === PREBUILD_REVISION_FORMAT &&
      typeof r.compositeCacheKey === "string" &&
      HEX64_RE.test(r.compositeCacheKey) &&
      Array.isArray(r.steps) &&
      r.steps.length > 0 &&
      r.steps.every(
        (s) =>
          s &&
          typeof s.script === "string" &&
          s.script.length > 0 &&
          typeof s.cacheKey === "string" &&
          HEX64_RE.test(s.cacheKey),
      ),
  );
}

/**
 * R2 adapter storing small manifests, step dependency traces, revision records,
 * and chunked MSP1 packs under `theme-prebuild-cache/v1/<scope>/...`. Single
 * immutable blobs live inside the existing `ThemeSourceBlobStore` (zero new
 * bucket, zero duplicate storage across revisions, no automatic deletion).
 */
export function r2PrebuildGeneratedAssetCacheStore(
  bucket: unknown,
): PrebuildGeneratedAssetCacheStore {
  const r2 = bucket as R2CacheBucketLike;
  const manifestKey = (scope: string, cacheKey: string) =>
    `${PREBUILD_CACHE_PREFIX}/${assertScope(scope)}/keys/${assertHex64(cacheKey)}/manifest.json`;
  const traceKey = (scope: string, stepBaseKey: string) =>
    `${PREBUILD_CACHE_PREFIX}/${assertScope(scope)}/steps/${assertHex64(stepBaseKey)}/trace.json`;
  const packKey = (scope: string, packDigest: string) =>
    `${PREBUILD_CACHE_PREFIX}/${assertScope(scope)}/packs/${assertHex64(packDigest)}.msp1`;
  const revKey = (scope: string, revisionId: string) =>
    `${PREBUILD_CACHE_PREFIX}/${assertScope(scope)}/revisions/${assertRevisionId(revisionId)}.json`;

  return {
    async getManifest(scope, cacheKey) {
      const obj = await r2.get(manifestKey(scope, cacheKey));
      if (!obj) return null;
      try {
        const parsed: unknown = JSON.parse(await obj.text());
        return isValidManifest(parsed, cacheKey) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putManifest(scope, cacheKey, manifest) {
      if (!isValidManifest(manifest, cacheKey)) {
        throw new Error("PREBUILD_CACHE_MANIFEST_INVALID");
      }
      await r2.put(manifestKey(scope, cacheKey), JSON.stringify(manifest));
    },
    async getRevisionPointer(scope, revisionId) {
      const obj = await r2.get(revKey(scope, revisionId));
      if (!obj) return null;
      try {
        const parsed = JSON.parse(await obj.text()) as {
          cacheKey?: unknown;
          compositeCacheKey?: unknown;
        };
        const candidate = parsed?.compositeCacheKey ?? parsed?.cacheKey;
        return typeof candidate === "string" && HEX64_RE.test(candidate)
          ? candidate
          : null;
      } catch {
        return null;
      }
    },
    async putRevisionPointer(scope, revisionId, cacheKey) {
      await r2.put(
        revKey(scope, revisionId),
        JSON.stringify({
          format: PREBUILD_CACHE_FORMAT,
          cacheKey: assertHex64(cacheKey),
          updatedAt: new Date().toISOString(),
        }),
      );
    },
    async getStepTrace(scope, stepBaseKey) {
      const obj = await r2.get(traceKey(scope, stepBaseKey));
      if (!obj) return null;
      try {
        const parsed: unknown = JSON.parse(await obj.text());
        return isValidStepTrace(parsed, stepBaseKey) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putStepTrace(scope, stepBaseKey, trace) {
      if (!isValidStepTrace(trace, stepBaseKey)) {
        throw new Error("PREBUILD_STEP_TRACE_INVALID");
      }
      await r2.put(traceKey(scope, stepBaseKey), JSON.stringify(trace));
    },
    async getPack(scope, packDigest) {
      const obj = await r2.get(packKey(scope, packDigest));
      if (!obj) return null;
      try {
        return new Uint8Array(await obj.arrayBuffer());
      } catch {
        return null;
      }
    },
    async putPack(scope, packDigest, bytes) {
      assertHex64(packDigest);
      if (bytes.byteLength > PREBUILD_PACK_MAX_BYTES) {
        throw new Error("PREBUILD_PACK_SIZE_EXCEEDED");
      }
      if (sha256Hex(bytes) !== packDigest) {
        throw new Error("PREBUILD_PACK_DIGEST_MISMATCH");
      }
      await r2.put(packKey(scope, packDigest), bytes);
    },
    async getRevisionRecord(scope, revisionId) {
      const obj = await r2.get(revKey(scope, revisionId));
      if (!obj) return null;
      try {
        const parsed: unknown = JSON.parse(await obj.text());
        return isValidRevisionRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putRevisionRecord(scope, revisionId, record) {
      if (!isValidRevisionRecord(record)) {
        throw new Error("PREBUILD_REVISION_RECORD_INVALID");
      }
      await r2.put(revKey(scope, revisionId), JSON.stringify(record));
    },
  };
}

/**
 * Local disk-backed `PrebuildGeneratedAssetCacheStore` + `ThemeSourceBlobStore`
 * for `LocalVitePreviewServer` and isolated tests.
 */
export function createDiskPrebuildStores(rootDir: string): {
  blobStore: ThemeSourceBlobStore;
  cacheStore: PrebuildGeneratedAssetCacheStore;
} {
  const blobsDir = path.join(rootDir, "blobs");
  const metaDir = path.join(rootDir, "meta");

  const atomicWrite = async (target: string, data: string | Uint8Array) => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    if (typeof data === "string") await fs.writeFile(tmp, data, "utf8");
    else await fs.writeFile(tmp, data);
    await fs.rename(tmp, target);
  };

  const blobStore: ThemeSourceBlobStore = {
    async putImmutable(blob) {
      await fs.mkdir(blobsDir, { recursive: true });
      const target = path.join(blobsDir, assertHex64(blob.digest));
      try {
        await fs.access(target);
        return false;
      } catch {
        // missing -> write
      }
      const bytes =
        typeof blob.content === "string"
          ? new TextEncoder().encode(blob.content)
          : new Uint8Array(blob.content);
      const actual = sha256Hex(bytes);
      if (actual !== blob.digest) {
        throw new Error(`PREBUILD_BLOB_DIGEST_MISMATCH: ${blob.digest}`);
      }
      await atomicWrite(target, bytes);
      return true;
    },
    async getImmutable(digest) {
      const target = path.join(blobsDir, assertHex64(digest));
      try {
        return new Uint8Array(await fs.readFile(target));
      } catch {
        return null;
      }
    },
    async hasImmutable(digest) {
      const target = path.join(blobsDir, assertHex64(digest));
      try {
        await fs.access(target);
        return true;
      } catch {
        return false;
      }
    },
  };

  const cacheStore: PrebuildGeneratedAssetCacheStore = {
    async getManifest(scope, cacheKey) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "keys",
        `${assertHex64(cacheKey)}.json`,
      );
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(target, "utf8"));
        return isValidManifest(parsed, cacheKey) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putManifest(scope, cacheKey, manifest) {
      if (!isValidManifest(manifest, cacheKey)) {
        throw new Error("PREBUILD_CACHE_MANIFEST_INVALID");
      }
      const target = path.join(
        metaDir,
        assertScope(scope),
        "keys",
        `${assertHex64(cacheKey)}.json`,
      );
      await atomicWrite(target, JSON.stringify(manifest));
    },
    async getRevisionPointer(scope, revisionId) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "revisions",
        `${assertRevisionId(revisionId)}.json`,
      );
      try {
        const parsed = JSON.parse(await fs.readFile(target, "utf8")) as {
          cacheKey?: unknown;
          compositeCacheKey?: unknown;
        };
        const candidate = parsed?.compositeCacheKey ?? parsed?.cacheKey;
        return typeof candidate === "string" && HEX64_RE.test(candidate)
          ? candidate
          : null;
      } catch {
        return null;
      }
    },
    async putRevisionPointer(scope, revisionId, cacheKey) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "revisions",
        `${assertRevisionId(revisionId)}.json`,
      );
      await atomicWrite(
        target,
        JSON.stringify({
          format: PREBUILD_CACHE_FORMAT,
          cacheKey: assertHex64(cacheKey),
          updatedAt: new Date().toISOString(),
        }),
      );
    },
    async getStepTrace(scope, stepBaseKey) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "steps",
        `${assertHex64(stepBaseKey)}.trace.json`,
      );
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(target, "utf8"));
        return isValidStepTrace(parsed, stepBaseKey) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putStepTrace(scope, stepBaseKey, trace) {
      if (!isValidStepTrace(trace, stepBaseKey)) {
        throw new Error("PREBUILD_STEP_TRACE_INVALID");
      }
      const target = path.join(
        metaDir,
        assertScope(scope),
        "steps",
        `${assertHex64(stepBaseKey)}.trace.json`,
      );
      await atomicWrite(target, JSON.stringify(trace));
    },
    async getPack(scope, packDigest) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "packs",
        `${assertHex64(packDigest)}.msp1`,
      );
      try {
        return new Uint8Array(await fs.readFile(target));
      } catch {
        return null;
      }
    },
    async putPack(scope, packDigest, bytes) {
      assertHex64(packDigest);
      if (bytes.byteLength > PREBUILD_PACK_MAX_BYTES) {
        throw new Error("PREBUILD_PACK_SIZE_EXCEEDED");
      }
      if (sha256Hex(bytes) !== packDigest) {
        throw new Error("PREBUILD_PACK_DIGEST_MISMATCH");
      }
      const target = path.join(
        metaDir,
        assertScope(scope),
        "packs",
        `${packDigest}.msp1`,
      );
      await atomicWrite(target, bytes);
    },
    async getRevisionRecord(scope, revisionId) {
      const target = path.join(
        metaDir,
        assertScope(scope),
        "revisions",
        `${assertRevisionId(revisionId)}.json`,
      );
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(target, "utf8"));
        return isValidRevisionRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    async putRevisionRecord(scope, revisionId, record) {
      if (!isValidRevisionRecord(record)) {
        throw new Error("PREBUILD_REVISION_RECORD_INVALID");
      }
      const target = path.join(
        metaDir,
        assertScope(scope),
        "revisions",
        `${assertRevisionId(revisionId)}.json`,
      );
      await atomicWrite(target, JSON.stringify(record));
    },
  };

  return { blobStore, cacheStore };
}

function scriptUsesDynamicCode(scriptContent: string): boolean {
  return (
    /\beval\s*\(/.test(scriptContent) ||
    /\bnew\s+Function\b/.test(scriptContent) ||
    /\bimport\s*\(/.test(scriptContent)
  );
}

/**
 * Legacy coarse-grained static dependency check (kept exported for existing
 * callers and tests). Per-step runtime caching uses `stepBaseKey` + recorded
 * FS traces (`PrebuildStepTrace`) for precision without sacrificing safety.
 */
function scriptsDependOnSrc(
  scripts: readonly string[],
  filesByPath: ReadonlyMap<string, string>,
): boolean {
  for (const scriptPath of scripts) {
    const content = filesByPath.get(scriptPath);
    if (content === undefined) return true;
    if (
      /['"`]\.?\/?src(?:\/|['"`])/.test(content) ||
      /,\s*['"`]src['"`]/.test(content) ||
      scriptUsesDynamicCode(content) ||
      /\bprocess\.argv\b/.test(content)
    ) {
      return true;
    }
    const relImportRe = /\bfrom\s*["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = relImportRe.exec(content)) !== null) {
      const spec = m[1]!;
      if (spec.startsWith("node:") || !spec.startsWith(".")) continue;
      if (spec.includes("/src/") || spec.startsWith("../src")) return true;
      return true;
    }
  }
  return false;
}

function collectStaticRelativeImports(
  scriptPath: string,
  filesByPath: ReadonlyMap<string, string>,
): string[] {
  const visited = new Set<string>();
  const queue = [scriptPath];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const content = filesByPath.get(cur);
    if (content === undefined) continue;
    const relImportRe = /\bfrom\s*["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = relImportRe.exec(content)) !== null) {
      const spec = m[1]!;
      if (spec.startsWith("node:") || !spec.startsWith(".")) continue;
      const dir = path.posix.dirname(cur);
      const base = path.posix.normalize(dir === "." ? spec : `${dir}/${spec}`);
      for (const cand of [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`]) {
        if (filesByPath.has(cand) && !visited.has(cand)) {
          queue.push(cand);
          break;
        }
      }
    }
  }
  return [...visited].sort();
}

function extractStaticLiteralWorkspacePaths(
  scriptContent: string,
  knownPaths: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const litRe = /["'`]([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = litRe.exec(scriptContent)) !== null) {
    const p = m[1]!.replace(/^\.\//, "");
    if (knownPaths.has(p)) found.add(p);
  }
  return [...found].sort();
}

const CONFIG_FILE_RE =
  /^(?:package\.json|tsconfig\.json|astro\.config\.(?:mjs|js|ts|mts)|wrangler\.(?:jsonc|json|toml))$/;

export function computePrebuildGeneratedAssetsCacheKey(args: Readonly<{
  scripts: readonly string[];
  files: readonly PrebuildSourceFile[];
  binaryFiles: readonly PrebuildBinaryRef[];
  nodeVersion?: string;
}>): { cacheKey: string; dependsOnSrc: boolean } {
  const filesByPath = new Map(args.files.map((f) => [f.path, f.content]));
  const dependsOnSrc = scriptsDependOnSrc(args.scripts, filesByPath);

  const includePath = (p: string) => {
    if (dependsOnSrc) return true;
    if (p.startsWith("src/")) return false;
    return true;
  };

  const textEntries = args.files
    .filter(
      (f) =>
        includePath(f.path) ||
        CONFIG_FILE_RE.test(f.path) ||
        LOCKFILE_RE.test(f.path) ||
        args.scripts.includes(f.path),
    )
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => [f.path, sha256Hex(f.content)] as const);

  const binaryEntries = args.binaryFiles
    .filter((b) => includePath(b.path) || LOCKFILE_RE.test(b.path))
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((b) => [b.path, b.digest, b.sizeBytes] as const);

  const payload = {
    format: PREBUILD_CACHE_FORMAT,
    nodeMajor: (args.nodeVersion ?? process.versions.node).split(".")[0],
    scripts: [...args.scripts],
    dependsOnSrc,
    textEntries,
    binaryEntries,
  };
  return {
    cacheKey: sha256Hex(JSON.stringify(payload)),
    dependsOnSrc,
  };
}

function computeStepBaseKey(args: {
  script: string;
  filesByPath: ReadonlyMap<string, string>;
  binaryByPath: ReadonlyMap<string, PrebuildBinaryRef>;
  nodeVersion?: string;
}): string {
  const importClosure = collectStaticRelativeImports(args.script, args.filesByPath);
  const metaPaths = new Set<string>(importClosure);
  for (const p of args.filesByPath.keys()) {
    if (p === "package.json" || LOCKFILE_RE.test(p)) metaPaths.add(p);
  }
  const textMeta = [...metaPaths]
    .sort()
    .map((p) => [p, args.filesByPath.has(p) ? sha256Hex(args.filesByPath.get(p)!) : "missing"] as const);
  const binLockMeta = [...args.binaryByPath.keys()]
    .filter((p) => LOCKFILE_RE.test(p))
    .sort()
    .map((p) => {
      const b = args.binaryByPath.get(p)!;
      return [p, b.digest, b.sizeBytes] as const;
    });
  return sha256Hex(
    JSON.stringify({
      format: PREBUILD_TRACE_FORMAT,
      nodeMajor: (args.nodeVersion ?? process.versions.node).split(".")[0],
      script: args.script,
      textMeta,
      binLockMeta,
    }),
  );
}

async function listDirectSubdirsExcluding(
  rootReal: string,
  dirRel: string,
  excludedDirs: ReadonlySet<string>,
): Promise<string[]> {
  const abs = dirRel === "." ? rootReal : path.join(rootReal, dirRel);
  try {
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const out: string[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (dirRel === "." && IGNORED_TOP_DIRS.has(ent.name)) continue;
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const childRel = dirRel === "." ? ent.name : `${dirRel}/${ent.name}`;
      if (excludedDirs.has(childRel)) continue;
      out.push(childRel);
    }
    return out.sort();
  } catch {
    return [];
  }
}

async function computeStepCacheKeyFromTrace(args: {
  rootReal: string;
  stepBaseKey: string;
  trace: PrebuildStepTrace;
  textDigests: ReadonlyMap<string, string>;
  binaryDigests: ReadonlyMap<string, string>;
  priorOutputs: ReadonlyMap<string, string>;
  excludedGeneratedPaths: ReadonlySet<string>;
}): Promise<{ cacheKey: string; dependsOnSrc: boolean }> {
  const lookupDigest = (p: string): string | null =>
    args.textDigests.get(p) ??
    args.binaryDigests.get(p) ??
    args.priorOutputs.get(p) ??
    null;

  if (args.trace.conservativeAll) {
    const allTexts = [...args.textDigests.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const allBins = [...args.binaryDigests.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const allPriors = [...args.priorOutputs.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return {
      cacheKey: sha256Hex(
        JSON.stringify({
          format: PREBUILD_TRACE_FORMAT,
          stepBaseKey: args.stepBaseKey,
          conservativeAll: true,
          allTexts,
          allBins,
          allPriors,
        }),
      ),
      dependsOnSrc: true,
    };
  }

  let dependsOnSrc = false;
  const fileEntries: Array<readonly [string, string]> = [];
  for (const p of [...new Set(args.trace.tracedFiles)].sort()) {
    if (args.excludedGeneratedPaths.has(p)) continue;
    if (p.startsWith("src/")) dependsOnSrc = true;
    fileEntries.push([p, lookupDigest(p) ?? "missing"]);
  }

  const allKnownInputPaths = new Map<string, string>();
  for (const [p, d] of args.textDigests) allKnownInputPaths.set(p, d);
  for (const [p, d] of args.binaryDigests) allKnownInputPaths.set(p, d);
  for (const [p, d] of args.priorOutputs) allKnownInputPaths.set(p, d);

  const dirEntries: Array<{
    path: string;
    recursive: boolean;
    entries: Array<readonly [string, string]>;
  }> = [];
  const excludedGenDirs = new Set<string>();
  for (const genPath of args.excludedGeneratedPaths) {
    let cur = path.posix.dirname(genPath);
    while (cur && cur !== ".") {
      excludedGenDirs.add(cur);
      cur = path.posix.dirname(cur);
    }
  }
  // A dir is only excluded from empty-subdir fingerprinting if it holds NO authored/prior inputs.
  for (const p of allKnownInputPaths.keys()) {
    let cur = path.posix.dirname(p);
    while (cur && cur !== ".") {
      excludedGenDirs.delete(cur);
      cur = path.posix.dirname(cur);
    }
  }

  for (const dir of args.trace.tracedDirs) {
    if (dir.path.startsWith("src/")) dependsOnSrc = true;
    const prefix = dir.path === "." ? "" : `${dir.path}/`;
    const items: Array<readonly [string, string]> = [];
    for (const [p, d] of allKnownInputPaths) {
      if (args.excludedGeneratedPaths.has(p)) continue;
      if (prefix && !p.startsWith(prefix)) continue;
      const rest = prefix ? p.slice(prefix.length) : p;
      if (!dir.recursive && rest.includes("/")) continue;
      items.push([p, d]);
    }
    // Also include direct subdirectory names (catches added/renamed/empty subdirs).
    const subdirs = await listDirectSubdirsExcluding(
      args.rootReal,
      dir.path,
      excludedGenDirs,
    );
    for (const sub of subdirs) {
      items.push([sub, "dir"]);
    }
    items.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    dirEntries.push({
      path: dir.path,
      recursive: dir.recursive,
      entries: items,
    });
  }
  dirEntries.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      Number(a.recursive) - Number(b.recursive),
  );

  return {
    cacheKey: sha256Hex(
      JSON.stringify({
        format: PREBUILD_TRACE_FORMAT,
        stepBaseKey: args.stepBaseKey,
        conservativeAll: false,
        fileEntries,
        dirEntries,
      }),
    ),
    dependsOnSrc,
  };
}

async function listWorkspaceFilesWithStats(
  rootDir: string,
): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const out = new Map<string, { size: number; mtimeMs: number }>();
  async function walk(dir: string, depth: number) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (depth === 0 && IGNORED_TOP_DIRS.has(entry.name)) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        out.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  await walk(rootDir, 0);
  return out;
}

function isStrictlyInside(parentReal: string, candidateReal: string): boolean {
  const rel = path.relative(parentReal, candidateReal);
  return rel !== "" && rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel);
}

async function writeGeneratedMarker(
  workspaceRoot: string,
  cacheKey: string,
  files: readonly PrebuildGeneratedFileEntry[],
): Promise<void> {
  const markerPath = path.join(workspaceRoot, PREBUILD_GENERATED_MANIFEST_PATH);
  await fs.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.writeFile(
    markerPath,
    JSON.stringify(
      {
        format: PREBUILD_CACHE_FORMAT,
        cacheKey,
        files: files.map((f) => f.path),
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

/**
 * Reads `.morph/prebuild-generated-files.json` from a workspace so sync/import
 * helpers can skip generated assets without contaminating customer source files.
 */
export async function readGeneratedPrebuildPaths(
  workspaceRoot: string,
): Promise<Set<string>> {
  try {
    const raw = await fs.readFile(
      path.join(workspaceRoot, PREBUILD_GENERATED_MANIFEST_PATH),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { files?: unknown };
    if (!Array.isArray(parsed?.files)) return new Set();
    return new Set(
      parsed.files.filter((p): p is string => typeof p === "string"),
    );
  } catch {
    return new Set();
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const run = async () => {
    while (!failed && next < items.length) {
      const idx = next;
      next += 1;
      try {
        await worker(items[idx]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run),
  );
}

async function writeVerifiedTarget(
  rootReal: string,
  entry: PrebuildGeneratedFileEntry,
  bytes: Uint8Array,
): Promise<boolean> {
  if (bytes.byteLength !== entry.sizeBytes || sha256Hex(bytes) !== entry.digest) {
    return false;
  }
  const target = path.resolve(rootReal, entry.path);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const parentReal = await fs.realpath(path.dirname(target));
  if (!isStrictlyInside(rootReal, parentReal) && parentReal !== rootReal) {
    return false;
  }
  await fs.writeFile(target, bytes);
  return true;
}

async function restoreFromManifest(args: {
  workspaceRoot: string;
  manifest: PrebuildGeneratedAssetManifest;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  scope: string;
  blobStore: ThemeSourceBlobStore;
  authoredPaths: ReadonlySet<string>;
  r2Ops: PrebuildR2Ops;
  disablePacks?: boolean;
  onProgress?: (event: PrebuildProgressEvent) => void;
  writeMarker?: boolean;
}): Promise<{ ok: boolean; packsUsed: number; blobFallbacks: number }> {
  const rootReal = await fs.realpath(args.workspaceRoot);
  for (const entry of args.manifest.files) {
    if (
      !isSafeGeneratedRelativePath(entry.path) ||
      args.authoredPaths.has(entry.path)
    ) {
      return { ok: false, packsUsed: 0, blobFallbacks: 0 };
    }
  }

  const entriesByDigest = new Map<string, PrebuildGeneratedFileEntry[]>();
  for (const entry of args.manifest.files) {
    let list = entriesByDigest.get(entry.digest);
    if (!list) {
      list = [];
      entriesByDigest.set(entry.digest, list);
    }
    list.push(entry);
  }
  const satisfiedPaths = new Set<string>();
  let packsUsed = 0;

  // 1) Restore sequentially one chunked MSP1 pack (<= 8 MiB) at a time.
  if (
    !args.disablePacks &&
    args.manifest.packs &&
    args.manifest.packs.length > 0 &&
    args.cacheStore.getPack
  ) {
    for (const packRef of args.manifest.packs) {
      args.r2Ops.gets += 1;
      const packBytes = await args.cacheStore.getPack(args.scope, packRef.digest);
      if (!packBytes) continue;
      args.r2Ops.getBytes += packBytes.byteLength;
      if (
        packBytes.byteLength !== packRef.sizeBytes ||
        sha256Hex(packBytes) !== packRef.digest
      ) {
        // Corrupt pack -> transparently fall back to single immutable blobs below.
        continue;
      }
      const decoded = decodeSourcePack(packBytes);
      if (decoded.size === 0) continue;
      let packContributed = false;
      for (const [digest, bytes] of decoded) {
        const targets = entriesByDigest.get(digest);
        if (!targets) continue;
        for (const entry of targets) {
          if (satisfiedPaths.has(entry.path)) continue;
          if (await writeVerifiedTarget(rootReal, entry, bytes)) {
            satisfiedPaths.add(entry.path);
            packContributed = true;
          }
        }
      }
      if (packContributed) packsUsed += 1;
      args.onProgress?.({
        phase: "restoring",
        message: `Restored ${satisfiedPaths.size} / ${args.manifest.files.length} generated preview assets from pack cache`,
        stepIndex: satisfiedPaths.size,
        stepTotal: args.manifest.files.length,
      });
    }
  }

  // 2) Fallback per-file for large files (> 2 MiB) or missing/corrupt packs.
  const remaining = args.manifest.files.filter(
    (entry) => !satisfiedPaths.has(entry.path),
  );
  let blobFallbacks = 0;
  if (remaining.length > 0) {
    const remainingByDigest = new Map<string, PrebuildGeneratedFileEntry[]>();
    for (const entry of remaining) {
      let list = remainingByDigest.get(entry.digest);
      if (!list) {
        list = [];
        remainingByDigest.set(entry.digest, list);
      }
      list.push(entry);
    }
    let failed = false;
    await runWithConcurrency(
      [...remainingByDigest.entries()],
      BLOB_GET_CONCURRENCY,
      async ([digest, targets]) => {
        args.r2Ops.gets += 1;
        const bytes = await args.blobStore.getImmutable(digest);
        if (!bytes) {
          failed = true;
          return;
        }
        args.r2Ops.getBytes += bytes.byteLength;
        for (const entry of targets) {
          if (!(await writeVerifiedTarget(rootReal, entry, bytes))) {
            failed = true;
            return;
          }
          satisfiedPaths.add(entry.path);
          blobFallbacks += 1;
        }
      },
    );
    if (failed || satisfiedPaths.size !== args.manifest.files.length) {
      return { ok: false, packsUsed, blobFallbacks };
    }
  }

  if (args.writeMarker !== false) {
    await writeGeneratedMarker(
      args.workspaceRoot,
      args.manifest.cacheKey,
      args.manifest.files,
    );
  }
  return { ok: true, packsUsed, blobFallbacks };
}

function parseStepTraceJsonl(
  raw: string,
  selfOutputs: ReadonlySet<string>,
  stepBaseKey: string,
  scriptContent: string,
  knownInputPaths: ReadonlySet<string>,
): PrebuildStepTrace {
  const tracedFiles = new Set<string>();
  const tracedDirs = new Map<string, PrebuildTracedDir>();

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as {
        kind?: unknown;
        path?: unknown;
        recursive?: unknown;
      };
      if (typeof parsed.path !== "string") continue;
      if (parsed.kind === "file") {
        if (!isSafeTracedPath(parsed.path, false)) continue;
        if (selfOutputs.has(parsed.path)) continue;
        tracedFiles.add(parsed.path);
      } else if (parsed.kind === "dir") {
        if (!isSafeTracedPath(parsed.path, true)) continue;
        const recursive = parsed.recursive === true;
        const existing = tracedDirs.get(parsed.path);
        tracedDirs.set(parsed.path, {
          path: parsed.path,
          recursive: Boolean(existing?.recursive || recursive),
        });
      }
    } catch {
      // Ignore malformed trailing line.
    }
  }

  // Merge literal workspace paths referenced in script (protects C++ native
  // addons such as sharp/libvips that read files outside Node's fs module).
  for (const lit of extractStaticLiteralWorkspacePaths(
    scriptContent,
    knownInputPaths,
  )) {
    if (!selfOutputs.has(lit)) tracedFiles.add(lit);
  }

  // Conservative fallback: dynamic eval/import OR outputs written with zero observed reads.
  const hasObservedReads = tracedFiles.size > 0 || tracedDirs.size > 0;
  const conservativeAll =
    scriptUsesDynamicCode(scriptContent) || !hasObservedReads;

  return {
    format: PREBUILD_TRACE_FORMAT,
    stepBaseKey,
    tracedFiles: [...tracedFiles].sort(),
    tracedDirs: [...tracedDirs.values()].sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        Number(a.recursive) - Number(b.recursive),
    ),
    conservativeAll,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Greedily packs distinct small generated blobs (`<= 2 MiB`) into chunked
 * `MSP1` packs (`<= 8 MiB` each) using Morph's existing `encodeSourcePack`.
 */
async function storeChunkedPacks(args: {
  scope: string;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  uniqueBlobs: ReadonlyMap<string, Uint8Array>;
  r2Ops: PrebuildR2Ops;
}): Promise<PrebuildPackRef[]> {
  if (!args.cacheStore.putPack) return [];
  const smallEntries = [...args.uniqueBlobs.entries()]
    .filter(([, bytes]) => bytes.byteLength <= PREBUILD_PACK_MAX_SINGLE_FILE_BYTES)
    .sort(([a], [b]) => a.localeCompare(b));
  if (smallEntries.length < SOURCE_PACK_MIN_FILES) return [];

  const refs: PrebuildPackRef[] = [];
  let bucket = new Map<string, Uint8Array>();
  let bucketBytes = 0;

  const flush = async () => {
    if (bucket.size === 0) return;
    const encoded = encodeSourcePack(bucket);
    if (!encoded) {
      bucket = new Map();
      bucketBytes = 0;
      return;
    }
    const digest = sha256Hex(encoded);
    await args.cacheStore.putPack!(args.scope, digest, encoded);
    args.r2Ops.puts += 1;
    args.r2Ops.putBytes += encoded.byteLength;
    refs.push({ digest, sizeBytes: encoded.byteLength, fileCount: bucket.size });
    bucket = new Map();
    bucketBytes = 0;
  };

  for (const [digest, bytes] of smallEntries) {
    // Reserve generous room for MSP1 header + JSON index entry (~90 bytes/file).
    const projected = bucketBytes + bytes.byteLength + 128;
    if (bucket.size > 0 && projected > PREBUILD_PACK_MAX_BYTES) {
      await flush();
    }
    bucket.set(digest, bytes);
    bucketBytes += bytes.byteLength + 128;
  }
  await flush();
  return refs;
}

/** Not part of a workspace a script may be judged by, or put back after. */
const BASELINE_IGNORED = new Set(["node_modules", ".git", ".wrangler"]);

async function copyWorkspace(from: string, to: string): Promise<void> {
  for (const name of await fs.readdir(from)) {
    if (BASELINE_IGNORED.has(name)) continue;
    await fs.cp(path.join(from, name), path.join(to, name), {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      mode: fsConstants.COPYFILE_FICLONE,
    });
  }
}

/** Size and time of each file below `dir`, and the target of each link. */
async function fileSignatures(
  root: string,
  dir: string,
  pick: (rel: string, link: boolean) => boolean,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (current: string) => {
    const entries = await fs
      .readdir(current, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!BASELINE_IGNORED.has(entry.name)) await walk(full);
      } else if (pick(rel, entry.isSymbolicLink())) {
        const stat = await fs.lstat(full);
        found.set(
          rel,
          entry.isSymbolicLink()
            ? `link:${await fs.readlink(full)}`
            : `${stat.size}:${stat.mtimeMs}`,
        );
      }
    }
  };
  await walk(path.join(root, dir));
  return found;
}

/** Morph's own files and every link: no step may add to or change these. */
const guardedFiles = (root: string) =>
  fileSignatures(
    root,
    ".",
    (rel, link) =>
      link || (rel.startsWith(".morph/") && !rel.startsWith(".morph/prebuild-")),
  );

/** What the asset cache does not record: the build's own output directories. */
const buildOutput = async (root: string) =>
  JSON.stringify(
    await Promise.all(
      ["dist", ".astro"].map(async (dir) => [
        ...(await fileSignatures(root, dir, () => true)),
      ]),
    ),
  );

/**
 * Prepares the files `scripts.prebuild` generates for a preview, and leaves a
 * workspace with either all of them or none: a run that was refused, failed or
 * no longer applies takes away what this and earlier runs generated, and puts
 * back whatever its scripts changed.
 */
export async function ensurePrebuildGeneratedAssets(
  args: GeneratePrebuildAssetsArgs,
): Promise<EnsurePrebuildGeneratedAssetsResult> {
  const root = await fs.realpath(args.workspaceRoot);
  const authored = new Set(
    [...args.files, ...(args.binaryFiles ?? [])].map((file) => file.path),
  );
  const managed = await readGeneratedPrebuildPaths(root);
  let baseline: string | null = null;
  const discard = async () => {
    if (baseline) {
      for (const name of await fs.readdir(root)) {
        if (!BASELINE_IGNORED.has(name)) {
          await fs.rm(path.join(root, name), { recursive: true, force: true });
        }
      }
      await copyWorkspace(baseline, root);
    }
    for (const rel of managed) {
      if (authored.has(rel) || !isSafeGeneratedRelativePath(rel)) continue;
      const target = path.join(root, rel);
      const parent = await fs.realpath(path.dirname(target)).catch(() => null);
      if (parent && (parent === root || isStrictlyInside(root, parent))) {
        await fs.rm(target, { force: true });
      }
    }
    await fs.rm(path.join(root, PREBUILD_GENERATED_MANIFEST_PATH), {
      force: true,
    });
  };
  try {
    const result = await generatePrebuildAssets(args, {
      restored: (rel) => managed.add(rel),
      beforeFirstRun: async () => {
        if (baseline) return;
        baseline = await fs.mkdtemp(path.join(os.tmpdir(), "morph-prebuild-base-"));
        await copyWorkspace(root, baseline);
      },
    });
    if (result.status !== "generated" && result.status !== "cache-hit") {
      await discard();
    }
    return result;
  } catch (error) {
    await discard();
    throw error;
  } finally {
    if (baseline) await fs.rm(baseline, { recursive: true, force: true });
  }
}

/**
 * Ensures validated Astro `prebuild` generated assets are present inside
 * `workspaceRoot` using per-step recorded-dependency caching and chunked MSP1
 * packs. Preserves exact script execution order and fails closed without
 * polluting previous revisions on any failure or refusal.
 */
type GeneratePrebuildAssetsArgs = Readonly<{
  workspaceRoot: string;
  files: readonly PrebuildSourceFile[];
  binaryFiles?: readonly PrebuildBinaryRef[];
  scope: string;
  revisionId?: string;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  blobStore: ThemeSourceBlobStore;
  knownDigests?: ReadonlySet<string>;
  disablePacks?: boolean;
  nodeExecutable?: string;
  /** What `astro sync` between two scripts runs with. */
  tools?: LocalPrebuildTools;
  timeoutMs?: number;
  onProgress?: (event: PrebuildProgressEvent) => void;
  limits?: Partial<{
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  }>;
}>;

async function generatePrebuildAssets(
  args: GeneratePrebuildAssetsArgs,
  workspace: Readonly<{
    /** A cached file is about to be written to the workspace. */
    restored(path: string): void;
    /** A step is about to run in the workspace. */
    beforeFirstRun(): Promise<void>;
  }>,
): Promise<EnsurePrebuildGeneratedAssetsResult> {
  const started = performance.now();
  const r2Ops: PrebuildR2Ops = {
    heads: 0,
    gets: 0,
    puts: 0,
    getBytes: 0,
    putBytes: 0,
  };
  const prebuild = planAstroPrebuildScripts(args.files);
  const steps =
    prebuild.kind === "steps" ? previewPrebuildSteps(prebuild.steps) : [];
  if (prebuild.kind !== "refused" && steps.length === 0) {
    return {
      status: "none",
      generatedFiles: [],
      stepResults: [],
      r2Ops,
      elapsedMs: Math.round(performance.now() - started),
    };
  }
  if (prebuild.kind === "refused") {
    return {
      status: "refused",
      code: prebuild.refusal.code,
      message: prebuild.refusal.message,
      r2Ops,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const limits = {
    maxFiles: args.limits?.maxFiles ?? DEFAULT_PREBUILD_GENERATED_LIMITS.maxFiles,
    maxFileBytes:
      args.limits?.maxFileBytes ?? DEFAULT_PREBUILD_GENERATED_LIMITS.maxFileBytes,
    maxTotalBytes:
      args.limits?.maxTotalBytes ??
      DEFAULT_PREBUILD_GENERATED_LIMITS.maxTotalBytes,
  };
  const timeoutMs =
    args.timeoutMs ?? DEFAULT_PREBUILD_GENERATED_LIMITS.defaultTimeoutMs;
  const binaryFiles = args.binaryFiles ?? [];
  const rootReal = await fs.realpath(args.workspaceRoot);

  const filesByPath = new Map(args.files.map((f) => [f.path, f.content]));
  const textDigests = new Map<string, string>();
  for (const f of args.files) textDigests.set(f.path, sha256Hex(f.content));
  const binaryByPath = new Map(binaryFiles.map((b) => [b.path, b]));
  const binaryDigests = new Map(binaryFiles.map((b) => [b.path, b.digest]));
  const authoredPaths = new Set<string>([
    ...filesByPath.keys(),
    ...binaryByPath.keys(),
  ]);
  const knownDigests = new Set<string>(args.knownDigests ?? []);

  const priorOutputs = new Map<string, string>();
  const allGeneratedByPath = new Map<string, PrebuildGeneratedFileEntry>();
  const stepResults: PrebuildStepResult[] = [];
  const stepTimings: PrebuildStepTiming[] = [];
  const revisionSteps: Array<{ script: string; cacheKey: string }> = [];
  let totalGeneratedBytes = 0;
  let anyDependsOnSrc = false;
  let anyGenerated = false;
  let totalRestoredCount = 0;
  const deadline = Date.now() + timeoutMs;
  const nodeExe = args.nodeExecutable ?? process.execPath;

  const prevMarkerPaths = await readGeneratedPrebuildPaths(rootReal);
  /**
   * What an earlier run left in this workspace that no step of this run has
   * produced yet. An earlier step's output is an input of the next one, so it
   * stops being stale (and starts counting in cache keys) once written.
   */
  const stalePaths = () =>
    new Set(
      [...prevMarkerPaths].filter(
        (rel) =>
          !priorOutputs.has(rel) &&
          !authoredPaths.has(rel) &&
          isSafeGeneratedRelativePath(rel),
      ),
    );
  const removeStaleOutputs = async () => {
    for (const rel of stalePaths()) {
      const target = path.join(rootReal, rel);
      const parentReal = await fs.realpath(path.dirname(target)).catch(() => null);
      if (
        parentReal &&
        (parentReal === rootReal || isStrictlyInside(rootReal, parentReal))
      ) {
        await fs.rm(target, { force: true });
      }
    }
  };

  const scriptTotal = steps.filter((step) => step.kind === "script").length;
  // Once a step wrote where the cache does not look, no later step's result
  // can be told from its recorded inputs: each runs again every time.
  let uncached = false;
  let i = -1;
  for (const step of steps) {
    if (step.kind !== "script") {
      try {
        await workspace.beforeFirstRun();
        await runLocalAstroPrebuildStep(
          step,
          rootReal,
          args.tools,
          deadline - Date.now(),
        );
      } catch (error) {
        const detail = error as { stderr?: string; message?: string };
        return {
          status: "failed",
          code: "NATIVE_PREBUILD_FAILED",
          message: [detail.stderr, detail.message]
            .filter(Boolean)
            .join("\n")
            .slice(0, 1200),
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      if (step.kind === "sync") uncached = true;
      continue;
    }
    i += 1;
    const script = step.path;
    const stepStarted = performance.now();
    const stepBaseKey = computeStepBaseKey({
      script,
      filesByPath,
      binaryByPath,
    });

    args.onProgress?.({
      phase: "checking-cache",
      message: `Checking cache (${i + 1}/${scriptTotal}): ${script}`,
      stepIndex: i + 1,
      stepTotal: scriptTotal,
      script,
    });

    // 1) Try per-step recorded-dependency cache hit first.
    let trace: PrebuildStepTrace | null = null;
    if (!uncached && args.cacheStore.getStepTrace) {
      r2Ops.gets += 1;
      trace = await args.cacheStore.getStepTrace(args.scope, stepBaseKey);
    }
    let stepCacheKey: string | null = null;
    let stepDependsOnSrc = true;
    if (trace) {
      const computed = await computeStepCacheKeyFromTrace({
        rootReal,
        stepBaseKey,
        trace,
        textDigests,
        binaryDigests,
        priorOutputs,
        excludedGeneratedPaths: stalePaths(),
      });
      stepCacheKey = computed.cacheKey;
      stepDependsOnSrc = computed.dependsOnSrc;
      r2Ops.gets += 1;
      const manifest = await args.cacheStore.getManifest(
        args.scope,
        stepCacheKey,
      );
      if (manifest) {
        for (const entry of manifest.files) workspace.restored(entry.path);
        const restored = await restoreFromManifest({
          workspaceRoot: rootReal,
          manifest,
          cacheStore: args.cacheStore,
          scope: args.scope,
          blobStore: args.blobStore,
          authoredPaths,
          r2Ops,
          disablePacks: args.disablePacks,
          onProgress: args.onProgress,
          writeMarker: false,
        });
        if (restored.ok) {
          for (const entry of manifest.files) {
            allGeneratedByPath.set(entry.path, entry);
            priorOutputs.set(entry.path, entry.digest);
            knownDigests.add(entry.digest);
            totalGeneratedBytes += entry.sizeBytes;
          }
          totalRestoredCount += manifest.files.length;
          anyDependsOnSrc = anyDependsOnSrc || manifest.dependsOnSrc;
          revisionSteps.push({ script, cacheKey: stepCacheKey });
          stepResults.push({
            script,
            status: "cache-hit",
            cacheKey: stepCacheKey,
            ms: Math.round(performance.now() - stepStarted),
            fileCount: manifest.files.length,
            packCount: restored.packsUsed,
            tracedFileCount: trace.tracedFiles.length,
            tracedDirCount: trace.tracedDirs.length,
            conservativeAll: trace.conservativeAll,
          });
          continue;
        }
      }
    }

    // 2) Cache miss -> execute ONLY this step offline with FS read/dir tracing.
    const resolvedScript = path.resolve(rootReal, script);
    if (!isStrictlyInside(rootReal, resolvedScript)) {
      return {
        status: "refused",
        code: "NATIVE_PREBUILD_UNSUPPORTED",
        message: `Prebuild script "${script}" escapes workspace root.`,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        status: "failed",
        code: "NATIVE_PREBUILD_TIMEOUT",
        message: `Prebuild exceeded ${timeoutMs} ms timeout before running ${script}.`,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }

    await workspace.beforeFirstRun();
    // A script that skips outputs it finds would leave them out of the cache.
    await removeStaleOutputs();
    const before = await listWorkspaceFilesWithStats(rootReal);
    const guardedBefore = await guardedFiles(rootReal);
    const outputBefore = await buildOutput(rootReal);
    const traceFilePath = path.join(
      rootReal,
      `.morph/prebuild-trace-${i}.jsonl`,
    );
    const preloadPath = path.join(rootReal, ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH);
    await fs.mkdir(path.dirname(preloadPath), { recursive: true });
    await fs.rm(traceFilePath, { force: true });
    await fs.writeFile(
      preloadPath,
      prebuildOfflinePreloadSource({
        workspaceRoot: rootReal,
        traceFile: traceFilePath,
      }),
      "utf8",
    );

    args.onProgress?.({
      phase: "running-script",
      message: `Generating preview assets (${i + 1}/${scriptTotal}): ${script}`,
      stepIndex: i + 1,
      stepTotal: scriptTotal,
      script,
    });

    const tExec = performance.now();
    try {
      await promisify(execFile)(
        nodeExe,
        ["--unhandled-rejections=strict", "--import", preloadPath, script],
        {
          cwd: rootReal,
          env: {
            PATH: process.env.PATH,
            HOME: rootReal,
            NODE_ENV: "production",
            ASTRO_TELEMETRY_DISABLED: "1",
            WRANGLER_SEND_METRICS: "false",
            ...(process.platform === "win32"
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
          },
          timeout: Math.max(1, remaining),
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    } catch (err) {
      await fs.rm(traceFilePath, { force: true }).catch(() => {});
      const detail = err as {
        stderr?: string;
        stdout?: string;
        message?: string;
        killed?: boolean;
      };
      const msg = [detail.stderr, detail.stdout, detail.message]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1200);
      return {
        status: "failed",
        code: detail.killed
          ? "NATIVE_PREBUILD_TIMEOUT"
          : "NATIVE_PREBUILD_FAILED",
        message: msg || `Prebuild script "${script}" failed.`,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    const execMs = Math.round(performance.now() - tExec);
    stepTimings.push({ script, ms: execMs });

    const rawTrace = await fs.readFile(traceFilePath, "utf8").catch(() => "");
    await fs.rm(traceFilePath, { force: true }).catch(() => {});

    // Diff workspace strictly for files written by THIS step.
    const after = await listWorkspaceFilesWithStats(rootReal);
    const changedPaths = [...after.entries()]
      .filter(([rel, st]) => {
        const prev = before.get(rel);
        return !prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs;
      })
      .map(([rel]) => rel)
      .sort();

    if ((await buildOutput(rootReal)) !== outputBefore) uncached = true;
    const guardedAfter = await guardedFiles(rootReal);
    const touched = [
      ...[...guardedAfter]
        .filter(([rel, is]) => guardedBefore.get(rel) !== is)
        .map(([rel]) => rel),
      ...[...guardedBefore.keys()].filter((rel) => !guardedAfter.has(rel)),
    ];
    if (touched.length > 0) {
      return {
        status: "refused",
        code: "PREBUILD_OUTPUT_PATH_REFUSED",
        message: `Prebuild wrote disallowed path "${touched[0]}".`,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    const removed = [...before.keys()].find(
      (rel) => !after.has(rel) && authoredPaths.has(rel),
    );
    if (removed) {
      return {
        status: "refused",
        code: "PREBUILD_AUTHORED_FILE_OVERWRITE",
        message: `Prebuild removed authored source file "${removed}". Generated assets must stay separate from source files.`,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }

    const stepGeneratedEntries: PrebuildGeneratedFileEntry[] = [];
    const stepUniqueBlobs = new Map<string, Uint8Array>();
    let stepBytes = 0;

    for (const rel of changedPaths) {
      if (!isSafeGeneratedRelativePath(rel)) {
        return {
          status: "refused",
          code: "PREBUILD_OUTPUT_PATH_REFUSED",
          message: `Prebuild wrote disallowed path "${rel}".`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      if (authoredPaths.has(rel) || rel.startsWith("src/")) {
        return {
          status: "refused",
          code: "PREBUILD_AUTHORED_FILE_OVERWRITE",
          message: `Prebuild modified authored source file "${rel}". Generated assets must stay separate from source files.`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      if (allGeneratedByPath.size + stepGeneratedEntries.length >= limits.maxFiles) {
        return {
          status: "refused",
          code: "PREBUILD_OUTPUT_LIMIT_EXCEEDED",
          message: `Prebuild generated more than ${limits.maxFiles} files.`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      const fullReal = await fs.realpath(path.join(rootReal, rel));
      if (!isStrictlyInside(rootReal, fullReal)) {
        return {
          status: "refused",
          code: "PREBUILD_OUTPUT_PATH_REFUSED",
          message: `Prebuild output "${rel}" escapes workspace root.`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      const bytes = new Uint8Array(await fs.readFile(fullReal));
      if (bytes.byteLength > limits.maxFileBytes) {
        return {
          status: "refused",
          code: "PREBUILD_OUTPUT_LIMIT_EXCEEDED",
          message: `Prebuild output "${rel}" (${bytes.byteLength} bytes) exceeds per-file limit ${limits.maxFileBytes}.`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      stepBytes += bytes.byteLength;
      if (totalGeneratedBytes + stepBytes > limits.maxTotalBytes) {
        return {
          status: "refused",
          code: "PREBUILD_OUTPUT_LIMIT_EXCEEDED",
          message: `Prebuild total generated size exceeds limit ${limits.maxTotalBytes}.`,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      const digest = sha256Hex(bytes);
      stepGeneratedEntries.push({ path: rel, digest, sizeBytes: bytes.byteLength });
      if (!stepUniqueBlobs.has(digest)) {
        stepUniqueBlobs.set(digest, bytes);
      }
    }

    const selfOutputSet = new Set(stepGeneratedEntries.map((e) => e.path));
    const knownInputPaths = new Set<string>([
      ...authoredPaths,
      ...priorOutputs.keys(),
    ]);
    const newTrace = parseStepTraceJsonl(
      rawTrace,
      selfOutputSet,
      stepBaseKey,
      filesByPath.get(script) ?? "",
      knownInputPaths,
    );
    const computedNew = await computeStepCacheKeyFromTrace({
      rootReal,
      stepBaseKey,
      trace: newTrace,
      textDigests,
      binaryDigests,
      priorOutputs,
      excludedGeneratedPaths: new Set([...stalePaths(), ...selfOutputSet]),
    });
    stepCacheKey = computedNew.cacheKey;
    stepDependsOnSrc = computedNew.dependsOnSrc;

    // Store single immutable blobs WITHOUT redundant HEADs (putImmutable uses
    // conditional create `onlyIf: { etagDoesNotMatch: "*" }`).
    args.onProgress?.({
      phase: "storing",
      message: `Caching ${stepGeneratedEntries.length} generated preview assets for ${script}…`,
      stepIndex: i + 1,
      stepTotal: scriptTotal,
      script,
    });
    const toUpload = uncached
      ? []
      : [...stepUniqueBlobs.entries()].filter(
          ([digest]) => !knownDigests.has(digest),
        );
    await runWithConcurrency(toUpload, BLOB_PUT_CONCURRENCY, async ([digest, bytes]) => {
      const inserted = await args.blobStore.putImmutable({
        digest,
        content: bytes,
        mimeType: "application/octet-stream",
      });
      if (inserted) {
        r2Ops.puts += 1;
        r2Ops.putBytes += bytes.byteLength;
      }
      knownDigests.add(digest);
    });

    // Store chunked MSP1 packs (<= 8 MiB) when enabled and step has >= 12 small files.
    const packs = args.disablePacks || uncached
      ? []
      : await storeChunkedPacks({
          scope: args.scope,
          cacheStore: args.cacheStore,
          uniqueBlobs: stepUniqueBlobs,
          r2Ops,
        });

    // Publish step manifest and trace LAST (atomic: mid-step errors never pollute cache).
    const manifest: PrebuildGeneratedAssetManifest = {
      format: PREBUILD_CACHE_FORMAT,
      cacheKey: stepCacheKey,
      stepBaseKey,
      script,
      scripts: [script],
      createdAt: new Date().toISOString(),
      totalBytes: stepBytes,
      files: stepGeneratedEntries,
      ...(packs.length > 0 ? { packs } : {}),
      dependsOnSrc: stepDependsOnSrc,
    };
    if (!uncached) {
      r2Ops.puts += 1;
      await args.cacheStore.putManifest(args.scope, stepCacheKey, manifest);
    }
    if (!uncached && args.cacheStore.putStepTrace) {
      r2Ops.puts += 1;
      await args.cacheStore.putStepTrace(args.scope, stepBaseKey, newTrace);
    }

    for (const entry of stepGeneratedEntries) {
      allGeneratedByPath.set(entry.path, entry);
      priorOutputs.set(entry.path, entry.digest);
    }
    totalGeneratedBytes += stepBytes;
    anyDependsOnSrc = anyDependsOnSrc || stepDependsOnSrc;
    anyGenerated = true;
    revisionSteps.push({ script, cacheKey: stepCacheKey });
    stepResults.push({
      script,
      status: "generated",
      cacheKey: stepCacheKey,
      ms: Math.round(performance.now() - stepStarted),
      fileCount: stepGeneratedEntries.length,
      packCount: packs.length,
      tracedFileCount: newTrace.tracedFiles.length,
      tracedDirCount: newTrace.tracedDirs.length,
      conservativeAll: newTrace.conservativeAll,
    });
  }

  const allGeneratedFiles = [...allGeneratedByPath.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const compositeCacheKey = sha256Hex(
    JSON.stringify({
      format: PREBUILD_REVISION_FORMAT,
      steps: revisionSteps,
    }),
  );

  // Publish composite revision record only after ALL steps succeed.
  if (args.revisionId && !uncached) {
    if (args.cacheStore.putRevisionRecord) {
      r2Ops.puts += 1;
      await args.cacheStore.putRevisionRecord(args.scope, args.revisionId, {
        format: PREBUILD_REVISION_FORMAT,
        compositeCacheKey,
        steps: revisionSteps,
        updatedAt: new Date().toISOString(),
      });
    } else {
      r2Ops.puts += 1;
      await args.cacheStore.putRevisionPointer(
        args.scope,
        args.revisionId,
        compositeCacheKey,
      );
    }
  }
  await removeStaleOutputs();
  await writeGeneratedMarker(rootReal, compositeCacheKey, allGeneratedFiles);
  args.onProgress?.({
    phase: "done",
    message: anyGenerated
      ? `Prepared ${allGeneratedFiles.length} generated preview assets`
      : `Loaded ${allGeneratedFiles.length} cached generated assets`,
  });

  if (!anyGenerated) {
    return {
      status: "cache-hit",
      cacheKey: compositeCacheKey,
      dependsOnSrc: anyDependsOnSrc,
      generatedFiles: allGeneratedFiles,
      restoredCount: totalRestoredCount,
      stepResults,
      r2Ops,
      elapsedMs: Math.round(performance.now() - started),
    };
  }
  return {
    status: "generated",
    cacheKey: compositeCacheKey,
    dependsOnSrc: anyDependsOnSrc,
    generatedFiles: allGeneratedFiles,
    stepTimings,
    stepResults,
    r2Ops,
    elapsedMs: Math.round(performance.now() - started),
  };
}

/**
 * Restores the exact generated assets associated with an earlier revision
 * (supporting both format 2 per-step composite records with MSP1 packs and
 * legacy format 1 single-manifest pointers) without re-running scripts.
 */
export async function restorePrebuildGeneratedAssetsForRevision(args: Readonly<{
  workspaceRoot: string;
  scope: string;
  revisionId: string;
  authoredPaths: ReadonlySet<string>;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  blobStore: ThemeSourceBlobStore;
  disablePacks?: boolean;
}>): Promise<
  | Readonly<{
      status: "restored";
      cacheKey: string;
      restoredCount: number;
      packsUsed: number;
      blobFallbacks: number;
      r2Ops: PrebuildR2Ops;
    }>
  | Readonly<{ status: "missing"; r2Ops: PrebuildR2Ops }>
> {
  const r2Ops: PrebuildR2Ops = {
    heads: 0,
    gets: 1,
    puts: 0,
    getBytes: 0,
    putBytes: 0,
  };

  if (args.cacheStore.getRevisionRecord) {
    const rec = await args.cacheStore.getRevisionRecord(
      args.scope,
      args.revisionId,
    );
    if (rec) {
      const allFiles: PrebuildGeneratedFileEntry[] = [];
      let totalPacks = 0;
      let totalFallbacks = 0;
      for (const step of rec.steps) {
        r2Ops.gets += 1;
        const manifest = await args.cacheStore.getManifest(
          args.scope,
          step.cacheKey,
        );
        if (!manifest) return { status: "missing", r2Ops };
        const res = await restoreFromManifest({
          workspaceRoot: args.workspaceRoot,
          manifest,
          cacheStore: args.cacheStore,
          scope: args.scope,
          blobStore: args.blobStore,
          authoredPaths: args.authoredPaths,
          r2Ops,
          disablePacks: args.disablePacks,
          writeMarker: false,
        });
        if (!res.ok) return { status: "missing", r2Ops };
        totalPacks += res.packsUsed;
        totalFallbacks += res.blobFallbacks;
        allFiles.push(...manifest.files);
      }
      await writeGeneratedMarker(
        args.workspaceRoot,
        rec.compositeCacheKey,
        allFiles,
      );
      return {
        status: "restored",
        cacheKey: rec.compositeCacheKey,
        restoredCount: allFiles.length,
        packsUsed: totalPacks,
        blobFallbacks: totalFallbacks,
        r2Ops,
      };
    }
  }

  // Legacy format 1 fallback.
  const cacheKey = await args.cacheStore.getRevisionPointer(
    args.scope,
    args.revisionId,
  );
  if (!cacheKey) return { status: "missing", r2Ops };
  r2Ops.gets += 1;
  const manifest = await args.cacheStore.getManifest(args.scope, cacheKey);
  if (!manifest) return { status: "missing", r2Ops };
  const res = await restoreFromManifest({
    workspaceRoot: args.workspaceRoot,
    manifest,
    cacheStore: args.cacheStore,
    scope: args.scope,
    blobStore: args.blobStore,
    authoredPaths: args.authoredPaths,
    r2Ops,
    disablePacks: args.disablePacks,
  });
  return res.ok
    ? {
        status: "restored",
        cacheKey,
        restoredCount: manifest.files.length,
        packsUsed: res.packsUsed,
        blobFallbacks: res.blobFallbacks,
        r2Ops,
      }
    : { status: "missing", r2Ops };
}
