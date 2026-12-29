import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
  planAstroPrebuildScripts,
  prebuildOfflinePreloadSource,
} from "./astro-prebuild-scripts";

/**
 * Controlled prebuild generated-asset caching and restoration for Astro Live
 * Preview and Builds.
 *
 * Design principles:
 * - Reuses Morph's existing immutable `ThemeSourceBlobStore` (SHA-256 deduped,
 *   zero new R2 bucket) plus a lightweight manifest/pointer prefix
 *   (`theme-prebuild-cache/v1/<scope>/...`) following `r2-preview-vite-cache-store.ts`.
 * - Never executes unvalidated shell strings or skips invalid `prebuild`.
 * - Runs validated literal `node scripts/<name>.{mjs,cjs,js}` scripts with
 *   `.morph/prebuild-offline-preload.mjs` (blocking network + `child_process`
 *   as defense-in-depth alongside container isolation) and credential-free env.
 * - Conservative cache invalidation:
 *   - If script source text cannot be proven independent of `src/`, ALL text
 *     and binary inputs are included in `cacheKey`.
 *   - If scripts only reference paths outside `src/` (e.g. `public/`, root
 *     data files), ordinary edits inside `src/` keep `cacheKey` intact and
 *     avoid re-running expensive image/OG generators.
 * - Records generated paths in `.morph/prebuild-generated-files.json` so
 *   generated assets never contaminate authored customer source files.
 * - Never enables automatic R2 deletion.
 */

export const PREBUILD_GENERATED_MANIFEST_PATH =
  ".morph/prebuild-generated-files.json";

const PREBUILD_CACHE_PREFIX = "theme-prebuild-cache/v1";
const PREBUILD_CACHE_FORMAT = 1;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const REVISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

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

export type PrebuildGeneratedAssetManifest = Readonly<{
  format: 1;
  cacheKey: string;
  scripts: readonly string[];
  createdAt: string;
  totalBytes: number;
  files: readonly PrebuildGeneratedFileEntry[];
  /** True when script analysis conservatively hashed `src/` too. */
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
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>
  | Readonly<{
      status: "cache-hit";
      cacheKey: string;
      dependsOnSrc: boolean;
      generatedFiles: readonly PrebuildGeneratedFileEntry[];
      restoredCount: number;
      r2Ops: PrebuildR2Ops;
      elapsedMs: number;
    }>
  | Readonly<{
      status: "generated";
      cacheKey: string;
      dependsOnSrc: boolean;
      generatedFiles: readonly PrebuildGeneratedFileEntry[];
      stepTimings: readonly PrebuildStepTiming[];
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
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
};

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

/**
 * R2 adapter storing only small JSON manifests and revision pointers under
 * `theme-prebuild-cache/v1/<scope>/...`. File contents live inside the
 * existing immutable `ThemeSourceBlobStore` (zero duplicate storage, no
 * automatic deletion).
 */
export function r2PrebuildGeneratedAssetCacheStore(
  bucket: unknown,
): PrebuildGeneratedAssetCacheStore {
  const r2 = bucket as R2CacheBucketLike;
  const manifestKey = (scope: string, cacheKey: string) =>
    `${PREBUILD_CACHE_PREFIX}/${assertScope(scope)}/keys/${assertHex64(cacheKey)}/manifest.json`;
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
        const parsed = JSON.parse(await obj.text()) as { cacheKey?: unknown };
        return typeof parsed?.cacheKey === "string" &&
          HEX64_RE.test(parsed.cacheKey)
          ? parsed.cacheKey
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
      const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, target);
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
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(manifest), "utf8");
      await fs.rename(tmp, target);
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
        };
        return typeof parsed?.cacheKey === "string" &&
          HEX64_RE.test(parsed.cacheKey)
          ? parsed.cacheKey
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
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(
        tmp,
        JSON.stringify({
          format: PREBUILD_CACHE_FORMAT,
          cacheKey: assertHex64(cacheKey),
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await fs.rename(tmp, target);
    },
  };

  return { blobStore, cacheStore };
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

/**
 * Returns true if any validated prebuild script references `src/` or uses
 * dynamic filesystem/import patterns that cannot be proven independent of
 * `src/` (e.g. `process.argv`, `eval`, `new Function`, dynamic `readdir(var)`).
 * Conservative by design: when in doubt, returns `true` so `src/` changes
 * invalidate the cache instead of risking stale assets.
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
      /\beval\s*\(|\bnew\s+Function\b/.test(content) ||
      /\bprocess\.argv\b/.test(content) ||
      /\bimport\s*\(/.test(content)
    ) {
      return true;
    }
    // Check direct local imports from `src/` or helper modules that cannot be verified.
    const relImportRe = /\bfrom\s*["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = relImportRe.exec(content)) !== null) {
      const spec = m[1]!;
      if (spec.startsWith("node:") || !spec.startsWith(".")) continue;
      if (spec.includes("/src/") || spec.startsWith("../src")) return true;
      // Local relative helper outside scripts/: conservatively depend on src/.
      return true;
    }
  }
  return false;
}

const LOCKFILE_RE = /^(?:package-lock\.json|pnpm-lock\.yaml|bun\.lockb?)$/;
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

async function listWorkspaceFilesWithStats(
  rootDir: string,
): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const out = new Map<string, { size: number; mtimeMs: number }>();
  const skipTop = new Set(["node_modules", ".git", ".morph", ".wrangler", ".astro", "dist"]);
  async function walk(dir: string, depth: number) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (depth === 0 && skipTop.has(entry.name)) continue;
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

async function restoreFromManifest(args: {
  workspaceRoot: string;
  manifest: PrebuildGeneratedAssetManifest;
  blobStore: ThemeSourceBlobStore;
  authoredPaths: ReadonlySet<string>;
  r2Ops: PrebuildR2Ops;
  onProgress?: (event: PrebuildProgressEvent) => void;
}): Promise<boolean> {
  const rootReal = await fs.realpath(args.workspaceRoot);
  let restored = 0;
  for (const entry of args.manifest.files) {
    if (
      !isSafeGeneratedRelativePath(entry.path) ||
      args.authoredPaths.has(entry.path)
    ) {
      return false;
    }
    const target = path.resolve(rootReal, entry.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const parentReal = await fs.realpath(path.dirname(target));
    if (!isStrictlyInside(rootReal, parentReal) && parentReal !== rootReal) {
      return false;
    }
    args.r2Ops.gets += 1;
    const bytes = await args.blobStore.getImmutable(entry.digest);
    if (!bytes) return false;
    args.r2Ops.getBytes += bytes.byteLength;
    if (
      bytes.byteLength !== entry.sizeBytes ||
      sha256Hex(bytes) !== entry.digest
    ) {
      return false;
    }
    await fs.writeFile(target, bytes);
    restored += 1;
    if (restored % 200 === 0 || restored === args.manifest.files.length) {
      args.onProgress?.({
        phase: "restoring",
        message: `Restored ${restored} / ${args.manifest.files.length} generated preview assets from cache`,
        stepIndex: restored,
        stepTotal: args.manifest.files.length,
      });
    }
  }
  await writeGeneratedMarker(
    args.workspaceRoot,
    args.manifest.cacheKey,
    args.manifest.files,
  );
  return true;
}

/**
 * Ensures validated Astro `prebuild` generated assets are present inside
 * `workspaceRoot` — restoring from cache on hit (0 script runs, 0 PUTs) or
 * executing scripts once offline on miss and storing immutable deduplicated
 * blobs in `blobStore`.
 */
export async function ensurePrebuildGeneratedAssets(args: Readonly<{
  workspaceRoot: string;
  files: readonly PrebuildSourceFile[];
  binaryFiles?: readonly PrebuildBinaryRef[];
  scope: string;
  revisionId?: string;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  blobStore: ThemeSourceBlobStore;
  nodeExecutable?: string;
  timeoutMs?: number;
  onProgress?: (event: PrebuildProgressEvent) => void;
  limits?: Partial<{
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  }>;
}>): Promise<EnsurePrebuildGeneratedAssetsResult> {
  const started = performance.now();
  const r2Ops: PrebuildR2Ops = {
    heads: 0,
    gets: 0,
    puts: 0,
    getBytes: 0,
    putBytes: 0,
  };
  const prebuild = planAstroPrebuildScripts(args.files);
  if (prebuild.kind === "none") {
    return {
      status: "none",
      generatedFiles: [],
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
  const { cacheKey, dependsOnSrc } = computePrebuildGeneratedAssetsCacheKey({
    scripts: prebuild.scripts,
    files: args.files,
    binaryFiles,
  });
  const authoredPaths = new Set<string>([
    ...args.files.map((f) => f.path),
    ...binaryFiles.map((b) => b.path),
  ]);

  args.onProgress?.({
    phase: "checking-cache",
    message: "Checking cached generated assets…",
  });
  r2Ops.gets += 1;
  const cachedManifest = await args.cacheStore.getManifest(args.scope, cacheKey);
  if (cachedManifest) {
    const restoredOk = await restoreFromManifest({
      workspaceRoot: args.workspaceRoot,
      manifest: cachedManifest,
      blobStore: args.blobStore,
      authoredPaths,
      r2Ops,
      onProgress: args.onProgress,
    });
    if (restoredOk) {
      if (args.revisionId) {
        r2Ops.puts += 1;
        await args.cacheStore.putRevisionPointer(
          args.scope,
          args.revisionId,
          cacheKey,
        );
      }
      args.onProgress?.({
        phase: "done",
        message: `Loaded ${cachedManifest.files.length} cached generated assets`,
      });
      return {
        status: "cache-hit",
        cacheKey,
        dependsOnSrc: cachedManifest.dependsOnSrc,
        generatedFiles: cachedManifest.files,
        restoredCount: cachedManifest.files.length,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
  }

  // Cache miss (or incomplete cache) -> snapshot workspace, run validated scripts offline.
  const rootReal = await fs.realpath(args.workspaceRoot);
  const before = await listWorkspaceFilesWithStats(rootReal);
  const preloadPath = path.join(rootReal, ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH);
  await fs.mkdir(path.dirname(preloadPath), { recursive: true });
  await fs.writeFile(preloadPath, prebuildOfflinePreloadSource(), "utf8");

  const nodeExe = args.nodeExecutable ?? process.execPath;
  const stepTimings: PrebuildStepTiming[] = [];
  const deadline = Date.now() + timeoutMs;

  try {
    for (let i = 0; i < prebuild.scripts.length; i += 1) {
      const script = prebuild.scripts[i]!;
      const resolvedScript = path.resolve(rootReal, script);
      if (!isStrictlyInside(rootReal, resolvedScript)) {
        return {
          status: "refused",
          code: "NATIVE_PREBUILD_UNSUPPORTED",
          message: `Prebuild script "${script}" escapes workspace root.`,
          cacheKey,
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
          cacheKey,
          r2Ops,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      args.onProgress?.({
        phase: "running-script",
        message: `Generating preview assets (${i + 1}/${prebuild.scripts.length}): ${script}`,
        stepIndex: i + 1,
        stepTotal: prebuild.scripts.length,
        script,
      });
      const tStep = performance.now();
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
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      stepTimings.push({
        script,
        ms: Math.round(performance.now() - tStep),
      });
    }
  } catch (err) {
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
      code: detail.killed ? "NATIVE_PREBUILD_TIMEOUT" : "NATIVE_PREBUILD_FAILED",
      message: msg || "Prebuild script failed.",
      cacheKey,
      r2Ops,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  // Diff workspace files to isolate generated outputs strictly.
  const after = await listWorkspaceFilesWithStats(rootReal);
  const generatedEntries: PrebuildGeneratedFileEntry[] = [];
  let totalBytes = 0;
  const changedPaths = [...after.entries()]
    .filter(([rel, st]) => {
      const prev = before.get(rel);
      return !prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs;
    })
    .map(([rel]) => rel)
    .sort();

  for (const rel of changedPaths) {
    if (!isSafeGeneratedRelativePath(rel)) {
      return {
        status: "refused",
        code: "PREBUILD_OUTPUT_PATH_REFUSED",
        message: `Prebuild wrote disallowed path "${rel}".`,
        cacheKey,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    if (authoredPaths.has(rel) || rel.startsWith("src/")) {
      return {
        status: "refused",
        code: "PREBUILD_AUTHORED_FILE_OVERWRITE",
        message: `Prebuild modified authored source file "${rel}". Generated assets must stay separate from source files.`,
        cacheKey,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    if (generatedEntries.length >= limits.maxFiles) {
      return {
        status: "refused",
        code: "PREBUILD_OUTPUT_LIMIT_EXCEEDED",
        message: `Prebuild generated more than ${limits.maxFiles} files.`,
        cacheKey,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    const full = path.join(rootReal, rel);
    const fullReal = await fs.realpath(full);
    if (!isStrictlyInside(rootReal, fullReal)) {
      return {
        status: "refused",
        code: "PREBUILD_OUTPUT_PATH_REFUSED",
        message: `Prebuild output "${rel}" escapes workspace root.`,
        cacheKey,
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
        cacheKey,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > limits.maxTotalBytes) {
      return {
        status: "refused",
        code: "PREBUILD_OUTPUT_LIMIT_EXCEEDED",
        message: `Prebuild total generated size exceeds limit ${limits.maxTotalBytes}.`,
        cacheKey,
        r2Ops,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    const digest = sha256Hex(bytes);
    let exists: boolean;
    if (args.blobStore.hasImmutable) {
      r2Ops.heads += 1;
      exists = await args.blobStore.hasImmutable(digest);
    } else {
      r2Ops.gets += 1;
      exists = (await args.blobStore.getImmutable(digest)) !== null;
    }
    if (!exists) {
      const inserted = await args.blobStore.putImmutable({
        digest,
        content: bytes,
        mimeType: "application/octet-stream",
      });
      if (inserted) {
        r2Ops.puts += 1;
        r2Ops.putBytes += bytes.byteLength;
      }
    }
    generatedEntries.push({
      path: rel,
      digest,
      sizeBytes: bytes.byteLength,
    });
  }

  // Publish manifest LAST so any mid-run failure leaves cache clean.
  args.onProgress?.({
    phase: "storing",
    message: `Caching ${generatedEntries.length} generated preview assets…`,
  });
  const manifest: PrebuildGeneratedAssetManifest = {
    format: PREBUILD_CACHE_FORMAT,
    cacheKey,
    scripts: [...prebuild.scripts],
    createdAt: new Date().toISOString(),
    totalBytes,
    files: generatedEntries,
    dependsOnSrc,
  };
  r2Ops.puts += 1;
  await args.cacheStore.putManifest(args.scope, cacheKey, manifest);
  if (args.revisionId) {
    r2Ops.puts += 1;
    await args.cacheStore.putRevisionPointer(
      args.scope,
      args.revisionId,
      cacheKey,
    );
  }
  await writeGeneratedMarker(rootReal, cacheKey, generatedEntries);
  args.onProgress?.({
    phase: "done",
    message: `Generated and cached ${generatedEntries.length} assets`,
  });

  return {
    status: "generated",
    cacheKey,
    dependsOnSrc,
    generatedFiles: generatedEntries,
    stepTimings,
    r2Ops,
    elapsedMs: Math.round(performance.now() - started),
  };
}

/**
 * Restores the exact generated assets associated with an earlier revision
 * without re-running any prebuild scripts.
 */
export async function restorePrebuildGeneratedAssetsForRevision(args: Readonly<{
  workspaceRoot: string;
  scope: string;
  revisionId: string;
  authoredPaths: ReadonlySet<string>;
  cacheStore: PrebuildGeneratedAssetCacheStore;
  blobStore: ThemeSourceBlobStore;
}>): Promise<
  | Readonly<{
      status: "restored";
      cacheKey: string;
      restoredCount: number;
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
  const cacheKey = await args.cacheStore.getRevisionPointer(
    args.scope,
    args.revisionId,
  );
  if (!cacheKey) return { status: "missing", r2Ops };
  r2Ops.gets += 1;
  const manifest = await args.cacheStore.getManifest(args.scope, cacheKey);
  if (!manifest) return { status: "missing", r2Ops };
  const ok = await restoreFromManifest({
    workspaceRoot: args.workspaceRoot,
    manifest,
    blobStore: args.blobStore,
    authoredPaths: args.authoredPaths,
    r2Ops,
  });
  return ok
    ? {
        status: "restored",
        cacheKey,
        restoredCount: manifest.files.length,
        r2Ops,
      }
    : { status: "missing", r2Ops };
}
