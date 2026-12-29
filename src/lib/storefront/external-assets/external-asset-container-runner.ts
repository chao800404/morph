import { calculateThemeSourceSha256 } from "../storage/cloudflare-r2-theme-source-blob-store";
import type { AcquireExternalAssetRequest } from "./external-asset-acquire";
import {
  EXTERNAL_ASSET_LIMITS,
  canonicalExternalAssetKey,
  validateExternalAssetManifestEntries,
  validateExternalAssetUrl,
  type ThemeExternalAssetManifestEntry,
} from "./external-asset-types";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";

/**
 * Deployable Cloudflare Workers -> ephemeral `BuildContainer` delegation
 * bridge for Option A1 controlled external asset acquisition.
 *
 * Why this exists:
 * - Cloudflare Workers (`workerd`) does not expose raw socket-level DNS IP
 *   pinning, so direct egress from `workerd` stays fail-closed
 *   (`EXTERNAL_ASSET_WORKERD_UNVERIFIED`).
 * - Morph's existing ephemeral `BuildContainer` (`src/server/build-container.ts`)
 *   already runs Node.js with `enableInternet: true`, zero always-on cost
 *   (destroyed right after the job), and zero new R2 buckets.
 *
 * Security invariants:
 * - Runs ONLY Morph's own controlled Node acquisition payload (never customer
 *   scripts) with zero Morph cookies, tokens, or secrets passed in env or args.
 * - Container acquisition enforces `approvedOrigins`, socket-level DNS IP
 *   pinning on every redirect hop, streaming byte caps, MIME/image/font
 *   validation, and SHA-256 verification.
 * - The Worker re-validates EVERY returned manifest entry (`approvedOrigins`,
 *   HTTPS URL safety, digest format, size bounds, and actual blob presence in
 *   `ThemeSourceBlobStore`) before committing an immutable Revision.
 */

export type BuildContainerExecResult = Readonly<{
  success?: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}>;

export type BuildContainerAcquisitionSession = Readonly<{
  writeFile(path: string, content: string): Promise<unknown>;
  exec(
    command: string,
    options?: Readonly<{
      cwd?: string;
      timeoutMs?: number;
      env?: Readonly<Record<string, string>>;
    }>,
  ): Promise<BuildContainerExecResult>;
  readFile(path: string): Promise<Readonly<{ content: string | Uint8Array }>>;
  destroy?(): Promise<unknown>;
}>;

export type BuildContainerExternalAssetRequest = Readonly<{
  storefrontId: string;
  themeId: string;
  expectedSourceGeneration: number;
  approvedOrigins: readonly string[];
  requests: readonly AcquireExternalAssetRequest[];
  previousEntries: readonly ThemeExternalAssetManifestEntry[];
  knownDigests: readonly string[];
}>;

export type BuildContainerExternalAssetResult = Readonly<{
  entries: ThemeExternalAssetManifestEntry[];
  discoveredFontUrls: string[];
  r2Ops: Readonly<{
    puts: number;
    skippedDedup: number;
    heads: number;
    putBytes: number;
  }>;
  acquireMs: number;
  containerExecMs: number;
}>;

export const CONTAINER_ACQUIRE_JOB_PATH = "/tmp/morph-external-assets-job.json";
export const CONTAINER_ACQUIRE_RESULT_PATH =
  "/tmp/morph-external-assets-result.json";
export const CONTAINER_ACQUIRE_TIMEOUT_MS = 120_000;

/**
 * Re-validates container-returned entries inside the Worker trust boundary
 * before committing any immutable Revision. Fails closed on any mismatch.
 */
export async function verifyContainerAcquiredEntries(args: Readonly<{
  rawEntries: unknown;
  approvedOrigins: ReadonlySet<string>;
  blobStore: ThemeSourceBlobStore;
  transfer?: (entry: ThemeExternalAssetManifestEntry) => Promise<void>;
}>): Promise<ThemeExternalAssetManifestEntry[]> {
  if (!Array.isArray(args.rawEntries)) {
    throw new Error(
      "EXTERNAL_ASSET_CONTAINER_RESULT_INVALID: entries must be an array.",
    );
  }
  const entries = validateExternalAssetManifestEntries(
    args.rawEntries as ThemeExternalAssetManifestEntry[],
  );
  if (entries.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
    throw new Error(
      "EXTERNAL_ASSET_LIMIT_EXCEEDED: container returned more assets than permitted.",
    );
  }
  for (const entry of entries) {
    const reqUrl = validateExternalAssetUrl(entry.requestUrl);
    const finUrl = validateExternalAssetUrl(entry.finalUrl);
    if (!args.approvedOrigins.has(reqUrl.origin)) {
      throw new Error(
        `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: unapproved request origin ${reqUrl.origin}.`,
      );
    }
    if (!args.approvedOrigins.has(finUrl.origin)) {
      throw new Error(
        `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: unapproved final origin ${finUrl.origin}.`,
      );
    }
    if (args.transfer) {
      await args.transfer(entry);
      continue;
    }
    const exists = args.blobStore.hasImmutable
      ? await args.blobStore.hasImmutable(entry.digest)
      : (await args.blobStore.getImmutable(entry.digest)) !== null;
    if (!exists) {
      throw new Error(
        `EXTERNAL_ASSET_INTEGRITY_FAILED: blob ${entry.digest} missing from R2 after container acquisition.`,
      );
    }
  }
  return entries;
}

/**
 * Creates a controlled acquirer bound to Morph's ephemeral `BuildContainer`
 * runtime. Always destroys the session in `finally` so no container stays
 * idle or accumulates cost.
 */
export function createBuildContainerExternalAssetAcquirer(options: Readonly<{
  openSession: () => Promise<BuildContainerAcquisitionSession>;
  blobStore: ThemeSourceBlobStore;
  runnerCommand?: string;
  timeoutMs?: number;
  /**
   * Keeps the container's teardown running after the answer (`waitUntil`).
   * It is started either way; without this the answer waits for it, which is
   * about two seconds of a stopping container.
   */
  keepAlive?: (work: Promise<unknown>) => void;
}>): (
  req: BuildContainerExternalAssetRequest,
) => Promise<BuildContainerExternalAssetResult> {
  const runnerCommand =
    options.runnerCommand ??
    `env -i PATH=/usr/local/bin:/usr/bin:/bin node /opt/morph-platform/acquire-external-assets.cjs ${CONTAINER_ACQUIRE_JOB_PATH} ${CONTAINER_ACQUIRE_RESULT_PATH}`;
  const timeoutMs = options.timeoutMs ?? CONTAINER_ACQUIRE_TIMEOUT_MS;

  return async (req) => {
    const approvedSet = new Set(req.approvedOrigins);
    if (!req.requests.length || req.requests.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
      throw new Error("EXTERNAL_ASSET_CONTAINER_RESULT_INVALID: invalid request count.");
    }
    // Validate outbound URLs inside the Worker BEFORE starting any container
    // (zero container boot cost for malformed/unauthorized requests).
    for (const r of req.requests) {
      const parsed = validateExternalAssetUrl(r.url);
      if (!approvedSet.has(parsed.origin)) {
        throw new Error(
          `EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED: ${parsed.origin} is not approved.`,
        );
      }
    }

    const session = await options.openSession();
    const execStart = Date.now();
    try {
      await session.writeFile(
        CONTAINER_ACQUIRE_JOB_PATH,
        JSON.stringify({
          approvedOrigins: [...approvedSet].sort(),
          requests: req.requests,
          // No workspace history or storage credentials cross the boundary.
          // The Worker verifies returned bytes before its conditional R2 put.
        }),
      );
      const execRes = await session.exec(runnerCommand, {
        cwd: "/tmp",
        timeoutMs,
        // Strictly credential-free environment: zero Morph secrets or tokens.
        env: {
          NODE_ENV: "production",
          PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        },
      });
      const containerExecMs = Date.now() - execStart;
      if (!(execRes.success ?? execRes.exitCode === 0)) {
        throw new Error(
          `EXTERNAL_ASSET_CONTAINER_FAILED: ${(execRes.stderr || execRes.stdout || "container acquisition exited non-zero").slice(0, 600)}`,
        );
      }
      const rawOut = await session.readFile(CONTAINER_ACQUIRE_RESULT_PATH);
      const rawText =
        typeof rawOut.content === "string"
          ? rawOut.content
          : new TextDecoder("utf-8").decode(rawOut.content);
      const parsed = JSON.parse(rawText) as {
        localBlobs?: boolean;
        entries?: unknown;
        discoveredFontUrls?: unknown;
        r2Ops?: Partial<BuildContainerExternalAssetResult["r2Ops"]>;
        acquireMs?: number;
      };
      let puts = 0;
      let putBytes = 0;
      const seen = new Set<string>();
      const verifiedEntries = await verifyContainerAcquiredEntries({
        rawEntries: parsed.entries,
        approvedOrigins: approvedSet,
        blobStore: options.blobStore,
        transfer: parsed.localBlobs === true ? async (entry) => {
          if (seen.has(entry.digest)) return;
          const file = await session.readFile("/tmp/morph-acquired-" + entry.digest);
          const content = file.content;
          if (typeof content === "string" || content.length !== entry.sizeBytes ||
              calculateThemeSourceSha256(content) !== entry.digest) {
            throw new Error("EXTERNAL_ASSET_INTEGRITY_FAILED: invalid container bytes.");
          }
          if (await options.blobStore.putImmutable({ digest: entry.digest, content, mimeType: entry.mimeType }) !== false) {
            puts++;
            putBytes += content.length;
          }
          seen.add(entry.digest);
        } : undefined,
      });
      for (const request of req.requests) {
        const key = canonicalExternalAssetKey(validateExternalAssetUrl(request.url).href, request.varyUserAgent ?? undefined);
        if (!verifiedEntries.some(entry =>
          canonicalExternalAssetKey(entry.requestUrl, entry.varyUserAgent) === key &&
          (!request.expectedKind || entry.kind === request.expectedKind)
        )) throw new Error("EXTERNAL_ASSET_CONTAINER_RESULT_INVALID: requested asset missing.");
      }
      const discoveredFontUrls = Array.isArray(parsed.discoveredFontUrls)
        ? parsed.discoveredFontUrls.filter(
            (u): u is string => typeof u === "string",
          )
        : [];
      return {
        entries: verifiedEntries,
        discoveredFontUrls,
        r2Ops: {
          puts: parsed.localBlobs ? puts : Number(parsed.r2Ops?.puts ?? 0),
          skippedDedup: parsed.localBlobs ? verifiedEntries.length - puts : Number(parsed.r2Ops?.skippedDedup ?? 0),
          heads: Number(parsed.r2Ops?.heads ?? 0),
          putBytes: parsed.localBlobs ? putBytes : Number(parsed.r2Ops?.putBytes ?? 0),
        },
        acquireMs: Number(parsed.acquireMs ?? containerExecMs),
        containerExecMs,
      };
    } finally {
      // A teardown that fails is asked once more and never decides the
      // answer. Past that the container's own idle alarm stops it
      // (container-object.ts).
      const destroy = async () => session.destroy?.();
      const teardown = destroy()
        .catch(destroy)
        .catch((error: unknown) =>
          console.error(
            JSON.stringify({
              scope: "storefront.external-assets.container",
              action: "teardown-failed",
              themeId: req.themeId,
              reason: error instanceof Error ? error.message : String(error),
            }),
          ),
        );
      if (options.keepAlive) options.keepAlive(teardown);
      else await teardown;
    }
  };
}
