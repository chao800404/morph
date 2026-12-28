import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sha256 } from "@/lib/storefront/compiler/theme-compiler-hasher";
import { calculateThemeSourceSha256 } from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import { planNativeAstroBuild } from "@/lib/storefront/theme-framework/astro-native-build";
import type { ThemeToolchain } from "@/lib/storefront/theme-framework/theme-toolchains";
import {
  acquireConfirmedExternalAssets,
  type AcquireExternalAssetRequest,
  type DnsRecord,
  type ExternalAssetTransport,
} from "./external-asset-acquire";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
  externalAssetDemandProbePreloadSource,
  serializeOfflineExternalAssetsManifest,
} from "./external-asset-offline-replay";
import {
  canonicalExternalAssetKey,
  redactExternalAssetUrlForLog,
  validateExternalAssetUrl,
  EXTERNAL_ASSET_LIMITS,
  validateExternalAssetManifestEntries,
  type ExternalAssetKind,
  type ThemeExternalAssetManifestEntry,
} from "./external-asset-types";

export type SourceFile = Readonly<{ path: string; content: string }>;
export type BinaryFileRef = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
}>;

export const NATIVE_PROBE_DEMANDS_PATH = ".morph/external-asset-demands.json";

const ASTRO_CONFIG_RE = /^astro\.config\.(?:mjs|js|ts|mts)$/;
const REMOTE_IMAGE_CONFIG_RE =
  /\b(?:domains|remotePatterns)\s*:/;
const REMOTE_FONT_CONFIG_RE = /\b(?:fontProviders|fonts)\s*[:.(]/;
const INFER_REMOTE_IMAGE_RE = /\b(?:inferSize|inferRemoteSize)\b/;

// Only recognize a literal prebuild command. Never forward a shell string,
// package-manager lifecycle hooks or flags to the isolated probe.
function startAssetScript(files: readonly SourceFile[]): string | undefined {
  const pkg = files.find((file) => file.path === "package.json");
  if (!pkg || files.some((file) => ASTRO_CONFIG_RE.test(file.path))) return;
  let manifest;
  try {
    manifest = JSON.parse(pkg.content);
  } catch {
    return;
  }
  if (!manifest?.dependencies?.["@tanstack/react-start"]) return;
  const scripts = manifest.scripts;
  if (typeof scripts?.build !== "string") return;
  const name = /^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$/.exec(scripts.build)?.[1];
  if (!name || !Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") return;
  const script = /^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$/.exec(scripts[name])?.[1];
  if (script && files.some((file) =>
    file.path === script && /\bfetch\s*\(\s*['"]https:\/\/fonts\.googleapis\.com\/css2?\?/.test(file.content)
  )) return script;
}

/**
 * Pure fast-path pre-check (`<2ms`) so sites without build-time remote image
 * or font indicators incur zero probe time, zero network calls, and zero R2 ops.
 */
export function mayHaveBuildTimeExternalAssetDemand(
  files: readonly SourceFile[],
): Readonly<{ mayHaveDemand: boolean; reasons: string[]; precheckMs: number }> {
  const start = Date.now();
  const reasons: string[] = [];
  const script = startAssetScript(files);
  if (script) reasons.push(script + ": build-time font request");

  for (const file of files) {
    if (ASTRO_CONFIG_RE.test(file.path)) {
      if (REMOTE_IMAGE_CONFIG_RE.test(file.content)) {
        reasons.push(`${file.path}: image domains/remotePatterns`);
      }
      if (REMOTE_FONT_CONFIG_RE.test(file.content)) {
        reasons.push(`${file.path}: fonts/fontProviders`);
      }
    } else if (
      /\.(?:astro|tsx|ts|jsx|js|mjs|mdx|md)$/i.test(file.path) &&
      INFER_REMOTE_IMAGE_RE.test(file.content)
    ) {
      if (!reasons.includes("source: inferSize/inferRemoteSize")) {
        reasons.push("source: inferSize/inferRemoteSize");
      }
    }
  }

  return {
    mayHaveDemand: reasons.length > 0,
    reasons,
    precheckMs: Date.now() - start,
  };
}

/**
 * Computes a deterministic source hash over the files that can affect
 * build-time external asset demands (text sources + binary refs).
 */
export function computeExternalAssetDemandSourceHash(
  files: readonly SourceFile[],
  binaryFiles: readonly BinaryFileRef[] = [],
): string {
  const normalized = {
    files: [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ path: f.path, sha256: sha256(f.content) })),
    binaries: [...binaryFiles]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((b) => ({ path: b.path, digest: b.digest, sizeBytes: b.sizeBytes })),
  };
  return sha256(JSON.stringify(normalized));
}

/**
 * Checks whether a rebuild can reuse the confirmed external asset lock directly
 * without running a demand probe (0s probe, 0 PUTs, 0 network calls).
 */
export function canReuseConfirmedExternalAssets(args: {
  sourceHash: string;
  confirmedForSourceHash?: string | null;
  confirmedEntries?: readonly ThemeExternalAssetManifestEntry[] | null;
  forceRefresh?: boolean;
}): boolean {
  if (args.forceRefresh) return false;
  if (!args.confirmedEntries || args.confirmedEntries.length === 0) return false;
  if (args.confirmedForSourceHash && args.confirmedForSourceHash === args.sourceHash) {
    return true;
  }
  return false;
}

export type ExternalAssetDemand = Readonly<{
  url: string;
  redactedUrl: string;
  origin: string;
  kind: ExternalAssetKind;
  phase: "build-start" | "prerender";
  varyUserAgent?: string;
}>;

// Only a trusted executor may mount the staged sources. It must enforce
// network isolation outside Node and return bounded output after shutdown.
// A fetch interceptor alone cannot isolate a customer build script.
export type OfflineDemandExecutor = (input: {
  sourceDirectory: string;
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  outputPath: string;
  maxOutputBytes: number;
}) => Promise<string>;

export type DiscoverExternalAssetDemandsResult = Readonly<{
  demands: ExternalAssetDemand[];
  origins: string[];
  precheckMs: number;
  probeMs: number;
  skipped: boolean;
  reasons: string[];
}>;

/**
 * Runs a completely offline, disposable fast demand probe in a temporary copy
 * of the Astro project.
 *
 * Uses `probeImageNoop: true` (`astro/assets/services/noop`) solely during
 * discovery so Astro walks all routes without spending ~60s running `sharp`
 * transcoding on local AVIF/WebP images. Never mutates customer files and
 * never allows outbound network traffic.
 */
export async function discoverBuildTimeExternalAssetDemands(args: {
  files: readonly SourceFile[];
  binaryFiles?: readonly BinaryFileRef[];
  loadBinary?: (digest: string) => Promise<Uint8Array>;
  toolchain: ThemeToolchain;
  runOffline?: OfflineDemandExecutor;
  seedEntries?: readonly ThemeExternalAssetManifestEntry[];
  approvedDependencies?: readonly string[];
  timeoutMs?: number;
  skipPrecheck?: boolean;
}): Promise<DiscoverExternalAssetDemandsResult> {
  const precheck = args.skipPrecheck
    ? { mayHaveDemand: true, reasons: ["forced"], precheckMs: 0 }
    : mayHaveBuildTimeExternalAssetDemand(args.files);

  if (!precheck.mayHaveDemand) {
    return {
      demands: [],
      origins: [],
      precheckMs: precheck.precheckMs,
      probeMs: 0,
      skipped: true,
      reasons: [],
    };
  }

  if (!args.runOffline) throw new Error("EXTERNAL_ASSET_ISOLATION_REQUIRED");
  if (args.seedEntries) validateExternalAssetManifestEntries(args.seedEntries);
  const probeStart = Date.now();
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "morph-external-asset-probe-"),
  );
  try {
    const nonce = crypto.randomBytes(16).toString("hex");
    const hasSeeds =
      Boolean(args.seedEntries && args.seedEntries.length > 0) &&
      Boolean(args.loadBinary);

    const script = startAssetScript(args.files);
    if (script) {
      for (const file of [...args.files, ...(args.binaryFiles ?? [])]) {
        if (file.path.includes("\\") || path.isAbsolute(file.path) ||
          file.path.split("/").some((part) => !part || [".", "..", ".morph", "node_modules"].includes(part))) {
          throw new Error("WORKSPACE_PATH_ESCAPE: " + file.path);
        }
      }
    }
    const plan = script ? {
      ok: true as const,
      workspaceFiles: args.files,
      command: ["tsx", script],
      env: {} as Record<string, string>,
    } : planNativeAstroBuild(args.files, {
      allowedPackages: args.approvedDependencies
        ? [...args.approvedDependencies]
        : undefined,
      nonce,
      toolchain: args.toolchain,
      probeImageNoop: true,
      probeDemandsFile: NATIVE_PROBE_DEMANDS_PATH,
      ...(hasSeeds
        ? {
            externalAssets: {
              manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
              blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
            },
          }
        : {}),
    });
    if (!plan.ok) {
      throw new Error(plan.message);
    }

    for (const file of plan.workspaceFiles) {
      const target = path.resolve(tempDir, file.path);
      const rel = path.relative(tempDir, target);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`WORKSPACE_PATH_ESCAPE: ${file.path}`);
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.content, "utf8");
    }

    if (args.binaryFiles && args.binaryFiles.length > 0 && args.loadBinary) {
      const distinct = new Map<string, Uint8Array>();
      for (const bin of args.binaryFiles) {
        let bytes = distinct.get(bin.digest);
        if (!bytes) {
          bytes = await args.loadBinary(bin.digest);
          if (
            bytes.byteLength !== bin.sizeBytes ||
            calculateThemeSourceSha256(bytes) !== bin.digest
          ) {
            throw new Error(
              `SOURCE_BLOB_CORRUPT: binary ${bin.path} failed verification before demand probe.`,
            );
          }
          distinct.set(bin.digest, bytes);
        }
        const target = path.resolve(tempDir, bin.path);
        const rel = path.relative(tempDir, target);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`WORKSPACE_PATH_ESCAPE: ${bin.path}`);
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, bytes);
      }
    }

    if (hasSeeds && args.seedEntries && args.loadBinary) {
      const blobsRoot = path.join(tempDir, EXTERNAL_ASSET_BLOBS_DIR);
      await fs.mkdir(blobsRoot, { recursive: true });
      const written = new Set<string>();
      for (const entry of args.seedEntries) {
        if (written.has(entry.digest)) continue;
        const bytes = await args.loadBinary(entry.digest);
        if (
          bytes.byteLength !== entry.sizeBytes ||
          calculateThemeSourceSha256(bytes) !== entry.digest
        ) {
          throw new Error(
            `EXTERNAL_ASSET_INTEGRITY_FAILED: seed blob failed verification for ${redactExternalAssetUrlForLog(entry.requestUrl)}.`,
          );
        }
        await fs.writeFile(path.join(blobsRoot, entry.digest), bytes);
        written.add(entry.digest);
      }
      const manifestTarget = path.join(tempDir, EXTERNAL_ASSET_MANIFEST_PATH);
      await fs.mkdir(path.dirname(manifestTarget), { recursive: true });
      await fs.writeFile(
        manifestTarget,
        serializeOfflineExternalAssetsManifest(nonce, args.seedEntries),
        "utf8",
      );
    }

    const preloadPath = path.join(tempDir, EXTERNAL_ASSET_PRELOAD_PATH);
    await fs.mkdir(path.dirname(preloadPath), { recursive: true });
    await fs.writeFile(
      preloadPath,
      externalAssetDemandProbePreloadSource({
        workspaceRoot: "/workspace",
        demandsFile: NATIVE_PROBE_DEMANDS_PATH,
        ...(hasSeeds
          ? {
              seedManifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
              seedBlobsDir: EXTERNAL_ASSET_BLOBS_DIR,
              seedNonce: nonce,
            }
          : {}),
      }),
      "utf8",
    );

    const maxOutputBytes = EXTERNAL_ASSET_LIMITS.maxManifestExternalAssetsBytes;
    const raw = await args.runOffline({
      sourceDirectory: tempDir,
      command: plan.command,
      env: {
        ...plan.env,
        NODE_OPTIONS: [plan.env.NODE_OPTIONS, `--import=./${EXTERNAL_ASSET_PRELOAD_PATH}`]
          .filter(Boolean).join(" "),
        NODE_ENV: "production",
        WRANGLER_SEND_METRICS: "false",
        ASTRO_TELEMETRY_DISABLED: "1",
      },
      timeoutMs: args.timeoutMs ?? 120_000,
      outputPath: NATIVE_PROBE_DEMANDS_PATH,
      maxOutputBytes,
    });
    if (Buffer.byteLength(raw) > maxOutputBytes) {
      throw new Error("EXTERNAL_ASSET_LIMIT_EXCEEDED: probe output");
    }

    const byKey = new Map<string, ExternalAssetDemand>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as {
        url?: string;
        kind?: ExternalAssetKind;
        phase?: "build-start" | "prerender";
        varyUserAgent?: string;
      };
      if (typeof parsed.url !== "string" || !parsed.kind ||
          !["font", "font-stylesheet", "font-metadata", "image"].includes(parsed.kind) ||
          (parsed.varyUserAgent !== undefined && (typeof parsed.varyUserAgent !== "string" ||
            parsed.varyUserAgent.length > EXTERNAL_ASSET_LIMITS.maxVaryUserAgentLength ||
            /[^ -~]/.test(parsed.varyUserAgent)))) {
        throw new Error("EXTERNAL_ASSET_INVALID_DEMAND");
      }
      // Validate URL strictly (rejects credentials, secret query params, private hosts).
      const validUrl = validateExternalAssetUrl(parsed.url);
      // Embed metadata is not an image or font. Leave these calls blocked by
      // the offline runner; never request approval or store them as assets.
      if (
        /(?:^|\/)oembed(?:\.json)?\/?$/i.test(validUrl.pathname) ||
        (validUrl.hostname === "vimeo.com" &&
          /^\/api\/v2\/video\/\d+\.json$/.test(validUrl.pathname))
      ) continue;
      const varyUserAgent =
        parsed.kind === "font-stylesheet" && parsed.varyUserAgent?.trim()
          ? parsed.varyUserAgent.trim()
          : undefined;
      const key = canonicalExternalAssetKey(validUrl.href, varyUserAgent);
      if (!byKey.has(key)) {
        if (byKey.size >= EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme)
          throw new Error("EXTERNAL_ASSET_LIMIT_EXCEEDED: demands");
        byKey.set(key, {
          url: validUrl.href,
          redactedUrl: redactExternalAssetUrlForLog(validUrl.href),
          origin: validUrl.origin,
          kind: parsed.kind,
          phase: parsed.phase === "prerender" ? "prerender" : "build-start",
          ...(varyUserAgent ? { varyUserAgent } : {}),
        });
      }
    }
    const demands = [...byKey.values()].sort((a, b) =>
      canonicalExternalAssetKey(a.url, a.varyUserAgent).localeCompare(
        canonicalExternalAssetKey(b.url, b.varyUserAgent),
      ),
    );
    const origins = [...new Set(demands.map((d) => d.origin))].sort();
    return {
      demands,
      origins,
      precheckMs: precheck.precheckMs,
      probeMs: Date.now() - probeStart,
      skipped: false,
      reasons: precheck.reasons,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export type OrchestrateExternalAssetResult = Readonly<{
  entries: ThemeExternalAssetManifestEntry[];
  demands: ExternalAssetDemand[];
  origins: string[];
  timings: Readonly<{
    precheckMs: number;
    probeMs: number;
    acquireMs: number;
  }>;
  r2Ops: Readonly<{
    puts: number;
    gets: number;
    skippedDedup: number;
  }>;
  rounds: number;
  skippedNoDemand: boolean;
}>;

/**
 * Product orchestration loop:
 * 1. Fast static precheck (0 overhead for sites without remote image/font configs).
 * 2. Offline fast demand discovery (`probeImageNoop`, zero network).
 * 3. Explicit user confirmation callback (`confirmOrigins`) — fails closed if denied.
 * 4. Isolated DNS-pinned HTTPS acquisition into R2 (`theme-source/<sha256>`) with dedup.
 * 5. Follow metadata and stylesheets within the round and revision budgets.
 */
export async function orchestrateControlledExternalAssetAcquisition(args: {
  files: readonly SourceFile[];
  binaryFiles?: readonly BinaryFileRef[];
  loadBinary?: (digest: string) => Promise<Uint8Array>;
  toolchain: ThemeToolchain;
  runOffline?: OfflineDemandExecutor;
  blobStore: ThemeSourceBlobStore;
  previousEntries?: readonly ThemeExternalAssetManifestEntry[];
  confirmedForSourceHash?: string;
  forceRefresh?: boolean;
  knownDigests?: ReadonlySet<string>;
  confirmOrigins: (
    origins: readonly string[],
    demands: readonly ExternalAssetDemand[],
  ) => Promise<boolean>;
  maxRounds?: number;
  approvedDependencies?: readonly string[];
  timeoutMs?: number;
  resolver?: (hostname: string) => Promise<readonly DnsRecord[]>;
  transport?: ExternalAssetTransport;
}): Promise<OrchestrateExternalAssetResult> {
  if (args.previousEntries?.length && args.confirmedForSourceHash &&
      canReuseConfirmedExternalAssets({
        sourceHash: computeExternalAssetDemandSourceHash(args.files, args.binaryFiles),
        confirmedForSourceHash: args.confirmedForSourceHash,
        confirmedEntries: args.previousEntries,
        forceRefresh: args.forceRefresh,
      })) {
    const entries = validateExternalAssetManifestEntries(args.previousEntries);
    return {
      entries, demands: [], origins: [...new Set(entries.map((entry) => entry.origin))].sort(),
      timings: { precheckMs: 0, probeMs: 0, acquireMs: 0 },
      r2Ops: { puts: 0, gets: 0, skippedDedup: 0 },
      rounds: 0, skippedNoDemand: false,
    };
  }
  if (args.maxRounds !== undefined && (!Number.isInteger(args.maxRounds) || args.maxRounds < 1)) {
    throw new Error("EXTERNAL_ASSET_INVALID_ROUNDS");
  }
  // Fontsource resolves catalog → family → variable metadata → font.
  // Google Fonts and image-only sites keep their existing probe budget.
  let maxRounds = Math.min(3, args.maxRounds ?? 3);
  const approvedOrigins = new Set<string>();
  const allEntries = new Map<string, ThemeExternalAssetManifestEntry>();
  const allDemands = new Map<string, ExternalAssetDemand>();
  const knownDigests = new Set<string>(args.knownDigests ?? []);
  const seedBytesCache = new Map<string, Uint8Array>();

  const loadSeedBinary = async (digest: string): Promise<Uint8Array> => {
    const cached = seedBytesCache.get(digest);
    if (cached) return cached;
    if (args.loadBinary) {
      try {
        const bytes = await args.loadBinary(digest);
        seedBytesCache.set(digest, bytes);
        return bytes;
      } catch {
        // Fall through to blobStore.
      }
    }
    const bytes = await args.blobStore.getImmutable(digest);
    if (!bytes) {
      throw new Error(`EXTERNAL_ASSET_INTEGRITY_FAILED: blob ${digest} missing.`);
    }
    seedBytesCache.set(digest, bytes);
    return bytes;
  };

  let precheckMs = 0;
  let probeMs = 0;
  let acquireMs = 0;
  let totalPuts = 0;
  let totalGets = 0;
  let totalSkipped = 0;
  let rounds = 0;

  for (let round = 0; round <= maxRounds; round += 1) {
    const probe = await discoverBuildTimeExternalAssetDemands({
      files: args.files,
      binaryFiles: args.binaryFiles,
      loadBinary: loadSeedBinary,
      toolchain: args.toolchain,
      runOffline: args.runOffline,
      seedEntries: [...allEntries.values()],
      approvedDependencies: args.approvedDependencies,
      timeoutMs: args.timeoutMs,
      skipPrecheck: round > 0,
    });
    if (round === 0) precheckMs = probe.precheckMs;
    probeMs += probe.probeMs;

    if (round === 0 && probe.skipped) {
      return {
        entries: [],
        demands: [],
        origins: [],
        timings: { precheckMs, probeMs: 0, acquireMs: 0 },
        r2Ops: { puts: 0, gets: 0, skippedDedup: 0 },
        rounds: 0,
        skippedNoDemand: true,
      };
    }

    rounds = Math.min(maxRounds, round + 1);
    const newDemands: ExternalAssetDemand[] = [];
    for (const demand of probe.demands) {
      const key = canonicalExternalAssetKey(demand.url, demand.varyUserAgent);
      allDemands.set(key, demand);
      if (!allEntries.has(key)) newDemands.push(demand);
    }
    if (newDemands.length === 0) break;
    if (
      args.maxRounds === undefined && round === 0 &&
      newDemands.some((d) =>
        d.kind === "font-metadata" &&
        d.url === "https://api.fontsource.org/v1/fonts"
      )
    ) maxRounds = 4;
    // Final probe can verify closure but cannot start another download round.
    if (round === maxRounds) {
      throw new Error("EXTERNAL_ASSET_DISCOVERY_INCOMPLETE: unresolved font dependencies");
    }

    if (allEntries.size + newDemands.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
      throw new Error("EXTERNAL_ASSET_LIMIT_EXCEEDED: combined demands");
    }
    const unconfirmedOrigins = [
      ...new Set(
        newDemands
          .map((d) => d.origin)
          .filter((origin) => !approvedOrigins.has(origin)),
      ),
    ].sort();
    if (unconfirmedOrigins.length > 0) {
      const confirmed = await args.confirmOrigins(unconfirmedOrigins, newDemands);
      if (!confirmed) {
        throw new Error(
          `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: user declined external origins (${unconfirmedOrigins.join(", ")}).`,
        );
      }
      for (const origin of unconfirmedOrigins) approvedOrigins.add(origin);
    }

    const reqs: AcquireExternalAssetRequest[] = newDemands.map((d) => ({
      url: d.url,
      expectedKind: d.kind,
      varyUserAgent: d.varyUserAgent,
    }));

    const acquired = await acquireConfirmedExternalAssets(reqs, {
      approvedOrigins,
      blobStore: args.blobStore,
      previousEntries: args.previousEntries,
      knownDigests,
      resolver: args.resolver,
      transport: args.transport,
      timeoutMs: args.timeoutMs,
      followCssFonts: false,
    });
    acquireMs += acquired.acquireMs;
    totalPuts += acquired.r2Ops.puts;
    totalGets += acquired.r2Ops.gets;
    totalSkipped += acquired.r2Ops.skippedDedup;

    for (const entry of acquired.entries) {
      knownDigests.add(entry.digest);
      allEntries.set(
        canonicalExternalAssetKey(entry.requestUrl, entry.varyUserAgent),
        entry,
      );
    }

    // If any acquired stylesheet revealed font URLs whose origins aren't yet
    // approved, confirm and acquire them in the same round.
    const uncachedFontUrls = acquired.discoveredFontUrls.filter((u) => {
      try {
        const parsed = validateExternalAssetUrl(u);
        return !allEntries.has(canonicalExternalAssetKey(parsed.href, undefined));
      } catch {
        return false;
      }
    });
    validateExternalAssetManifestEntries([...allEntries.values()]);
    if (allEntries.size + uncachedFontUrls.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
      throw new Error("EXTERNAL_ASSET_LIMIT_EXCEEDED: combined fonts");
    }
    if (uncachedFontUrls.length > 0) {
      const fontOrigins = [
        ...new Set(
          uncachedFontUrls
            .map((u) => new URL(u).origin)
            .filter((o) => !approvedOrigins.has(o)),
        ),
      ].sort();
      if (fontOrigins.length > 0) {
        const fontDemands: ExternalAssetDemand[] = uncachedFontUrls.map((u) => ({
          url: u,
          redactedUrl: redactExternalAssetUrlForLog(u),
          origin: new URL(u).origin,
          kind: "font",
          phase: "build-start",
        }));
        const ok = await args.confirmOrigins(fontOrigins, fontDemands);
        if (!ok) {
          throw new Error(
            `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: user declined font origins (${fontOrigins.join(", ")}).`,
          );
        }
        for (const o of fontOrigins) approvedOrigins.add(o);
      }
      const fontAcquired = await acquireConfirmedExternalAssets(
        uncachedFontUrls.map((u) => ({ url: u, expectedKind: "font" })),
        {
          approvedOrigins,
          blobStore: args.blobStore,
          previousEntries: args.previousEntries,
          knownDigests,
          resolver: args.resolver,
          transport: args.transport,
          timeoutMs: args.timeoutMs,
          followCssFonts: false,
        },
      );
      acquireMs += fontAcquired.acquireMs;
      totalPuts += fontAcquired.r2Ops.puts;
      totalGets += fontAcquired.r2Ops.gets;
      totalSkipped += fontAcquired.r2Ops.skippedDedup;
      for (const entry of fontAcquired.entries) {
        knownDigests.add(entry.digest);
        allEntries.set(
          canonicalExternalAssetKey(entry.requestUrl, entry.varyUserAgent),
          entry,
        );
      }
    }

    // Only another round is needed if we fetched font metadata/CSS (which may
    // trigger unifont to issue a follow-up request once seeded).
    const needsFollowUp = newDemands.some(
      (d) => d.kind === "font-metadata" || d.kind === "font-stylesheet",
    );
    // Individual downloads and stylesheet dependencies share one revision budget.
    validateExternalAssetManifestEntries([...allEntries.values()]);
    if (!needsFollowUp) break;
  }

  return {
    entries: [...allEntries.values()].sort((a, b) =>
      canonicalExternalAssetKey(a.requestUrl, a.varyUserAgent).localeCompare(
        canonicalExternalAssetKey(b.requestUrl, b.varyUserAgent),
      ),
    ),
    demands: [...allDemands.values()].sort((a, b) =>
      canonicalExternalAssetKey(a.url, a.varyUserAgent).localeCompare(
        canonicalExternalAssetKey(b.url, b.varyUserAgent),
      ),
    ),
    origins: [...approvedOrigins].sort(),
    timings: { precheckMs, probeMs, acquireMs },
    r2Ops: { puts: totalPuts, gets: totalGets, skippedDedup: totalSkipped },
    rounds,
    skippedNoDemand: false,
  };
}
