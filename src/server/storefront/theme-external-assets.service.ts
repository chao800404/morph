import {
  acquireConfirmedExternalAssets,
  diffExternalAssetManifests,
  type AcquireConfirmedExternalAssetsResult,
  type AcquireExternalAssetRequest,
  type DnsRecord,
  type ExternalAssetTransport,
} from "@/lib/storefront/external-assets/external-asset-acquire";
import type {
  BuildContainerExternalAssetRequest,
  BuildContainerExternalAssetResult,
} from "@/lib/storefront/external-assets/external-asset-container-runner";
import {
  ASTRO_CONFIG_RE,
  FONTSOURCE_CDN_ORIGIN,
  GOOGLE_FONTS_CSS_ORIGIN,
  parseFontsourceSpecsFromConfig,
  parseGoogleFontSpecsFromConfig,
  resolveFontsourceWoff2UrlsFromMetadata,
  userAgentsForGoogleFontFormats,
} from "@/lib/storefront/external-assets/external-asset-demand-contract";
import {
  analyzeStaticBuildTimeExternalAssets,
  type ExternalAssetOriginSummary,
  type ExternalAssetWarning,
  type StaticExternalAssetPlan,
  type StaticExternalAssetSourceFile,
} from "@/lib/storefront/external-assets/external-asset-static-plan";
import {
  canonicalExternalAssetKey,
  EXTERNAL_ASSET_LIMITS,
  validateExternalAssetManifestEntries,
  validateExternalAssetUrl,
  type ThemeExternalAssetManifestEntry,
} from "@/lib/storefront/external-assets/external-asset-types";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";

export type ThemeExternalAssetsInspectionDTO = Readonly<{
  sourceGeneration: number;
  hasDemand: boolean;
  status: StaticExternalAssetPlan["status"];
  origins: ExternalAssetOriginSummary[];
  requiredOrigins: string[];
  cachedCount: number;
  newCount: number;
  totalCachedBytes: number;
  estimatedAddedBytes: number;
  warnings: ExternalAssetWarning[];
  precheckMs: number;
}>;

export type ThemeExternalAssetsAcquisitionDTO =
  | Readonly<{
      status: "no_demand" | "unchanged";
      sourceGeneration: number;
      acquiredCount: number;
      updatedCount: number;
      unchangedCount: number;
      r2Puts: number;
      skippedDedup: number;
      acquireMs: number;
    }>
  | Readonly<{
      status: "needs_additional_origins";
      sourceGeneration: number;
      pendingOrigins: string[];
      acquiredCount: number;
      updatedCount: number;
      unchangedCount: number;
      r2Puts: number;
      skippedDedup: number;
      acquireMs: number;
    }>
  | Readonly<{
      status: "updated";
      revisionId: string;
      revisionNumber: number;
      sourceGeneration: number;
      acquiredCount: number;
      updatedCount: number;
      unchangedCount: number;
      r2Puts: number;
      skippedDedup: number;
      acquireMs: number;
    }>;

export type ThemeExternalAssetsServiceDeps = Readonly<{
  verifyOwnership(storefrontId: string, themeId: string): Promise<boolean>;
  listTextFiles(
    storefrontId: string,
    themeId: string,
  ): Promise<readonly StaticExternalAssetSourceFile[]>;
  getSourceGeneration(storefrontId: string, themeId: string): Promise<number>;
  getLatestRevisionManifestMeta(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    revisionId: string | null;
    digests: string[] | null;
    externalAssets: ThemeExternalAssetManifestEntry[] | undefined;
  }>;
  createRevision(
    storefrontId: string,
    themeId: string,
    options: {
      expectedSourceGeneration: number;
      message: string;
      source: "manual";
      createdBy?: string;
      externalAssets: ThemeExternalAssetManifestEntry[];
      externalAssetsBaseRevisionId: string | null;
    },
  ): Promise<{ id: string; revisionNumber: number; sourceGeneration?: number | null }>;
  blobStore?: ThemeSourceBlobStore;
  resolver?: (hostname: string) => Promise<readonly DnsRecord[]>;
  transport?: ExternalAssetTransport;
  /** Optional ephemeral `BuildContainer` acquirer used on Cloudflare Workers. */
  acquireViaBuildContainer?: (
    req: BuildContainerExternalAssetRequest,
  ) => Promise<BuildContainerExternalAssetResult>;
  /** Fail-closed guard when the current runtime lacks socket-level IP pinning (e.g. `workerd`). */
  egressRefusal?: Readonly<{ code: string; message: string }>;
  nowIso?: string;
}>;

export class ThemeExternalAssetsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ThemeExternalAssetsError";
  }
}

export async function inspectThemeExternalAssetsCore(
  deps: ThemeExternalAssetsServiceDeps,
  args: Readonly<{ storefrontId: string; themeId: string }>,
): Promise<ThemeExternalAssetsInspectionDTO> {
  const isOwner = await deps.verifyOwnership(args.storefrontId, args.themeId);
  if (!isOwner) {
    throw new ThemeExternalAssetsError(
      "THEME_NOT_FOUND",
      "Theme not found or does not belong to this storefront.",
    );
  }
  const [files, sourceGeneration, latestMeta] = await Promise.all([
    deps.listTextFiles(args.storefrontId, args.themeId),
    deps.getSourceGeneration(args.storefrontId, args.themeId),
    deps.getLatestRevisionManifestMeta(args.storefrontId, args.themeId),
  ]);
  const plan = analyzeStaticBuildTimeExternalAssets(files, {
    cachedEntries: latestMeta.externalAssets ?? [],
  });
  return {
    sourceGeneration,
    hasDemand: plan.hasDemand,
    status: plan.status,
    origins: plan.origins,
    requiredOrigins: plan.requiredOrigins,
    cachedCount: plan.cachedCount,
    newCount: plan.newCount,
    totalCachedBytes: plan.totalCachedBytes,
    estimatedAddedBytes: plan.estimatedAddedBytes,
    warnings: plan.warnings,
    precheckMs: plan.precheckMs,
  };
}

/**
 * Re-derives all build-time external URLs strictly from the Theme's own source
 * files (clients can never inject arbitrary URLs), verifies ownership + OCC +
 * user origin approval, fetches into existing immutable R2 storage with SHA-256
 * deduplication, and creates a new Revision only when external assets changed.
 */
export async function acquireThemeExternalAssetsCore(
  deps: ThemeExternalAssetsServiceDeps,
  args: Readonly<{
    storefrontId: string;
    themeId: string;
    expectedSourceGeneration: number;
    approvedOrigins: readonly string[];
    mode: "confirm_missing" | "refresh_all";
    actorUserId?: string;
  }>,
): Promise<ThemeExternalAssetsAcquisitionDTO> {
  const isOwner = await deps.verifyOwnership(args.storefrontId, args.themeId);
  if (!isOwner) {
    throw new ThemeExternalAssetsError(
      "THEME_NOT_FOUND",
      "Theme not found or does not belong to this storefront.",
    );
  }
  const [files, currentGeneration, latestMeta] = await Promise.all([
    deps.listTextFiles(args.storefrontId, args.themeId),
    deps.getSourceGeneration(args.storefrontId, args.themeId),
    deps.getLatestRevisionManifestMeta(args.storefrontId, args.themeId),
  ]);
  if (currentGeneration !== args.expectedSourceGeneration) {
    throw new ThemeExternalAssetsError(
      "SOURCE_GENERATION_CONFLICT",
      "This theme was updated elsewhere. Reload and try again.",
    );
  }

  const previousEntries = latestMeta.externalAssets ?? [];
  const plan = analyzeStaticBuildTimeExternalAssets(files, {
    cachedEntries: previousEntries,
  });
  if (!plan.hasDemand || plan.candidates.length === 0) {
    return {
      status: "no_demand",
      sourceGeneration: currentGeneration,
      acquiredCount: 0,
      updatedCount: 0,
      unchangedCount: previousEntries.length,
      r2Puts: 0,
      skippedDedup: 0,
      acquireMs: 0,
    };
  }

  const approvedSet = new Set(args.approvedOrigins);
  const missingApproval = plan.requiredOrigins.filter(
    (origin) => !approvedSet.has(origin),
  );
  if (missingApproval.length > 0) {
    throw new ThemeExternalAssetsError(
      "EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED",
      `Please confirm external source(s) before continuing: ${missingApproval.join(", ")}.`,
    );
  }

  if (!deps.blobStore) {
    throw new ThemeExternalAssetsError(
      "STORAGE_UNAVAILABLE",
      "Asset storage is unavailable right now. Try again shortly.",
    );
  }

  const targets =
    args.mode === "refresh_all"
      ? plan.candidates
      : plan.candidates.filter((c) => !c.cached);

  if (targets.length === 0) {
    return {
      status: "unchanged",
      sourceGeneration: currentGeneration,
      acquiredCount: 0,
      updatedCount: 0,
      unchangedCount: previousEntries.length,
      r2Puts: 0,
      skippedDedup: 0,
      acquireMs: 0,
    };
  }

  if (deps.egressRefusal && !deps.acquireViaBuildContainer) {
    throw new ThemeExternalAssetsError(
      deps.egressRefusal.code,
      deps.egressRefusal.message,
    );
  }

  // Expand Google Fonts CSS2 requests using ONLY the User-Agent variants
  // needed for the formats requested in `astro.config.*` (Astro default: woff2).
  const astroConfigFile = files.find((f) => ASTRO_CONFIG_RE.test(f.path));
  const googleSpecs = astroConfigFile
    ? parseGoogleFontSpecsFromConfig(astroConfigFile.content)
    : [];
  const requestedGoogleFormats = new Set(
    googleSpecs.flatMap((s) => s.formats),
  );
  const googleUserAgents = userAgentsForGoogleFontFormats(
    requestedGoogleFormats.size > 0 ? [...requestedGoogleFormats] : ["woff2"],
  );
  const fontsourceSpecs = astroConfigFile
    ? parseFontsourceSpecsFromConfig(astroConfigFile.content)
    : [];

  const requests: AcquireExternalAssetRequest[] = [];
  for (const t of targets) {
    if (
      t.kind === "font-stylesheet" &&
      t.origin === GOOGLE_FONTS_CSS_ORIGIN
    ) {
      for (const ua of t.varyUserAgent ? [{ userAgent: t.varyUserAgent }] : googleUserAgents) {
        requests.push({
          url: t.url,
          expectedKind: t.kind,
          varyUserAgent: ua.userAgent,
        });
      }
    } else {
      requests.push({
        url: t.url,
        expectedKind: t.kind,
      });
    }
  }
  const knownDigests = new Set<string>(latestMeta.digests ?? []);
  for (const prev of previousEntries) knownDigests.add(prev.digest);

  const acquired: Pick<
    AcquireConfirmedExternalAssetsResult,
    "entries" | "discoveredFontUrls" | "acquireMs"
  > & Readonly<{ r2Ops: Readonly<{ puts: number; skippedDedup: number }> }> = deps.acquireViaBuildContainer
    ? await deps.acquireViaBuildContainer({
        storefrontId: args.storefrontId,
        themeId: args.themeId,
        expectedSourceGeneration: args.expectedSourceGeneration,
        approvedOrigins: [...approvedSet].sort(),
        requests,
        previousEntries,
        knownDigests: [...knownDigests],
      })
    : await acquireConfirmedExternalAssets(requests, {
        approvedOrigins: approvedSet,
        blobStore: deps.blobStore,
        previousEntries,
        knownDigests,
        resolver: deps.resolver,
        transport: deps.transport,
        nowIso: deps.nowIso,
        followCssFonts: true,
      });

  // If stylesheets referenced additional font origins that the user hasn't
  // approved yet, stop before committing and ask the user explicitly.
  // Resolve Fontsource woff2 binaries directly from acquired metadata JSONs so
  // offline builds have the complete font set in the same confirmation pass.
  const extraFontsourceUrls = new Set<string>();
  const allMetaEntries = [...previousEntries, ...acquired.entries];
  if (fontsourceSpecs.length > 0) {
    const readJson = async (url: string): Promise<unknown | null> => {
      const entry = allMetaEntries.find((e) => e.requestUrl === url);
      if (!entry) return null;
      const bytes = await deps.blobStore!.getImmutable(entry.digest);
      if (!bytes) return null;
      try {
        return JSON.parse(new TextDecoder("utf-8").decode(bytes));
      } catch {
        return null;
      }
    };
    for (const spec of fontsourceSpecs) {
      const detailJson = await readJson(
        `https://api.fontsource.org/v1/fonts/${spec.slug}`,
      );
      if (!detailJson) continue;
      const variableJson = spec.hasVariableWeight
        ? await readJson(`https://api.fontsource.org/v1/variable/${spec.slug}`)
        : null;
      for (const woffUrl of resolveFontsourceWoff2UrlsFromMetadata({
        spec,
        fontDetailJson: detailJson,
        variableAxesJson: variableJson,
      })) {
        if (!allMetaEntries.some((e) => e.requestUrl === woffUrl)) {
          extraFontsourceUrls.add(woffUrl);
        }
      }
    }
  }

  let extraEntries: ThemeExternalAssetManifestEntry[] = [];
  let extraPuts = 0;
  let extraSkipped = 0;
  let extraAcquireMs = 0;
  const discoveredFontUrls = [
    ...acquired.discoveredFontUrls,
    ...extraFontsourceUrls,
  ];
  if (extraFontsourceUrls.size > 0 && approvedSet.has(FONTSOURCE_CDN_ORIGIN)) {
    const fsFontReqs: AcquireExternalAssetRequest[] = [...extraFontsourceUrls].map(
      (url) => ({ url, expectedKind: "font" as const }),
    );
    const fsAcquired = deps.acquireViaBuildContainer
      ? await deps.acquireViaBuildContainer({
          storefrontId: args.storefrontId,
          themeId: args.themeId,
          expectedSourceGeneration: args.expectedSourceGeneration,
          approvedOrigins: [...approvedSet].sort(),
          requests: fsFontReqs,
          previousEntries: allMetaEntries,
          knownDigests: [...knownDigests],
        })
      : await acquireConfirmedExternalAssets(fsFontReqs, {
          approvedOrigins: approvedSet,
          blobStore: deps.blobStore,
          previousEntries: allMetaEntries,
          knownDigests,
          resolver: deps.resolver,
          transport: deps.transport,
          nowIso: deps.nowIso,
          followCssFonts: false,
        });
    extraEntries = fsAcquired.entries;
    extraPuts = fsAcquired.r2Ops.puts;
    extraSkipped = fsAcquired.r2Ops.skippedDedup;
    extraAcquireMs = fsAcquired.acquireMs;
  }

  const combinedAcquired = [...acquired.entries, ...extraEntries];
  const pendingOrigins = new Set<string>();
  for (const fontUrl of discoveredFontUrls) {
    try {
      const parsed = validateExternalAssetUrl(fontUrl);
      if (!approvedSet.has(parsed.origin)) {
        pendingOrigins.add(parsed.origin);
      }
    } catch {
      // Ignore non-HTTPS or unsafe discovered font URLs.
    }
  }
  const containerDiff = diffExternalAssetManifests(
    previousEntries,
    combinedAcquired,
  );
  if (pendingOrigins.size > 0) {
    return {
      status: "needs_additional_origins",
      sourceGeneration: currentGeneration,
      pendingOrigins: [...pendingOrigins].sort(),
      acquiredCount: containerDiff.added.length,
      updatedCount: containerDiff.updated.length,
      unchangedCount: containerDiff.unchanged.length,
      r2Puts: acquired.r2Ops.puts + extraPuts,
      skippedDedup: acquired.r2Ops.skippedDedup + extraSkipped,
      acquireMs: acquired.acquireMs + extraAcquireMs,
    };
  }

  const mergedByKey = new Map<string, ThemeExternalAssetManifestEntry>();
  if (args.mode === "confirm_missing") {
    for (const prev of previousEntries) {
      mergedByKey.set(
        canonicalExternalAssetKey(prev.requestUrl, prev.varyUserAgent),
        prev,
      );
    }
  }
  for (const entry of combinedAcquired) {
    mergedByKey.set(
      canonicalExternalAssetKey(entry.requestUrl, entry.varyUserAgent),
      entry,
    );
  }
  const mergedEntries = validateExternalAssetManifestEntries(
    [...mergedByKey.values()].sort((a, b) =>
      canonicalExternalAssetKey(a.requestUrl, a.varyUserAgent).localeCompare(
        canonicalExternalAssetKey(b.requestUrl, b.varyUserAgent),
      ),
    ),
  );
  if (mergedEntries.length > EXTERNAL_ASSET_LIMITS.maxAssetsPerTheme) {
    throw new ThemeExternalAssetsError(
      "EXTERNAL_ASSET_LIMIT_EXCEEDED",
      "This theme references more external build assets than the supported limit.",
    );
  }

  const diff = diffExternalAssetManifests(previousEntries, mergedEntries);
  if (
    diff.added.length === 0 &&
    diff.updated.length === 0 &&
    diff.removed.length === 0
  ) {
    return {
      status: "unchanged",
      sourceGeneration: currentGeneration,
      acquiredCount: 0,
      updatedCount: 0,
      unchangedCount: diff.unchanged.length,
      r2Puts: acquired.r2Ops.puts + extraPuts,
      skippedDedup: acquired.r2Ops.skippedDedup + extraSkipped,
      acquireMs: acquired.acquireMs + extraAcquireMs,
    };
  }

  const message =
    args.mode === "refresh_all"
      ? `Refresh external build assets (${diff.added.length} added, ${diff.updated.length} updated)`
      : `Save external build assets (${diff.added.length} added, ${diff.updated.length} updated)`;
  let revision: Awaited<ReturnType<typeof deps.createRevision>>;
  try {
    revision = await deps.createRevision(args.storefrontId, args.themeId, {
      expectedSourceGeneration: args.expectedSourceGeneration,
      message,
      source: "manual",
      createdBy: args.actorUserId,
      externalAssets: mergedEntries,
      externalAssetsBaseRevisionId: latestMeta.revisionId,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason.startsWith("CONFLICT_SOURCE_GENERATION_MISMATCH")) {
      throw new ThemeExternalAssetsError(
        "SOURCE_GENERATION_CONFLICT",
        "This theme was updated elsewhere. Reload and try again.",
      );
    }
    if (!reason.startsWith("CONFLICT_EXTERNAL_ASSETS_CHANGED")) throw error;
    // The same confirmation sent twice: the other one stored these files.
    const stored = diffExternalAssetManifests(
      (await deps.getLatestRevisionManifestMeta(args.storefrontId, args.themeId))
        .externalAssets ?? [],
      mergedEntries,
    );
    if (
      stored.added.length + stored.updated.length + stored.removed.length > 0
    ) {
      throw new ThemeExternalAssetsError(
        "EXTERNAL_ASSETS_CHANGED",
        "External files were saved from another window. Review them and save again.",
      );
    }
    return {
      status: "unchanged",
      sourceGeneration: currentGeneration,
      acquiredCount: 0,
      updatedCount: 0,
      unchangedCount: stored.unchanged.length,
      r2Puts: acquired.r2Ops.puts + extraPuts,
      skippedDedup: acquired.r2Ops.skippedDedup + extraSkipped,
      acquireMs: acquired.acquireMs + extraAcquireMs,
    };
  }

  return {
    status: "updated",
    revisionId: revision.id,
    revisionNumber: revision.revisionNumber,
    sourceGeneration:
      typeof revision.sourceGeneration === "number"
        ? revision.sourceGeneration
        : currentGeneration,
    acquiredCount: diff.added.length,
    updatedCount: diff.updated.length,
    unchangedCount: diff.unchanged.length,
    r2Puts: acquired.r2Ops.puts + extraPuts,
    skippedDedup: acquired.r2Ops.skippedDedup + extraSkipped,
    acquireMs: acquired.acquireMs + extraAcquireMs,
  };
}
