import { sandboxPackAware } from "../compiler/sandbox-file-sink.test-support";
import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { computeThemeInputHash } from "@/lib/storefront/compiler/theme-compiler-hasher";
import { materializeThemeBuildInput } from "@/lib/storefront/compiler/theme-build-materializer";
import { planUnreferencedThemeSourceBlobCleanup } from "@/lib/storefront/storage/theme-source-blob-gc";
import { persistThemeSourceRevisionBlobs } from "@/lib/storefront/storage/theme-source-revision-manifest";
import {
  discoverBuildTimeExternalAssetDemands,
  canReuseConfirmedExternalAssets,
  orchestrateControlledExternalAssetAcquisition,
  computeExternalAssetDemandSourceHash,
  mayHaveBuildTimeExternalAssetDemand,
} from "./external-asset-demand";
import type { ThemeExternalAssetManifestEntry } from "./external-asset-types";
import type {
  StorefrontThemeBuildDTO,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type {
  StorefrontThemeRevisionDTO,
  StorefrontThemeWorkspaceEntryDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner";
import { themeToolchainForFramework } from "@/lib/storefront/theme-framework/theme-toolchains";
import { nativeAstroCompilerIdentity } from "@/lib/storefront/theme-framework/astro-native-build";
import { planAstroPreviewWorkspace } from "@/lib/storefront/theme-framework/astro-preview-workspace";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
} from "./external-asset-offline-replay";

const makeDigest = (seed: string) =>
  crypto.createHash("sha256").update(seed).digest("hex");

function makeBlobStore(): ThemeSourceBlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    async putImmutable(blob) {
      const bytes =
        typeof blob.content === "string"
          ? new TextEncoder().encode(blob.content)
          : blob.content;
      if (map.has(blob.digest)) return false;
      map.set(blob.digest, new Uint8Array(bytes));
      return true;
    },
    async getImmutable(digest) {
      return map.get(digest) ?? null;
    },
    async hasImmutable(digest) {
      return map.has(digest);
    },
  };
}

const SAMPLE_ASSET_A: ThemeExternalAssetManifestEntry = {
  requestUrl: "https://images.unsplash.com/photo-a",
  finalUrl: "https://images.unsplash.com/photo-a",
  kind: "image",
  digest: crypto.createHash("sha256").update(new Uint8Array(1234)).digest("hex"),
  sizeBytes: 1234,
  mimeType: "image/jpeg",
  width: 800,
  height: 600,
  acquiredAt: "2026-12-28T00:00:00.000Z",
  origin: "https://images.unsplash.com",
};

const SAMPLE_ASSET_B: ThemeExternalAssetManifestEntry = {
  ...SAMPLE_ASSET_A,
  digest: makeDigest("image-b"),
  sizeBytes: 2345,
};

describe("external-assets manifest backward compatibility & hasher", () => {
  it("omits externalAssets when empty so legacy manifests and inputHash stay byte-identical", async () => {
    const store = makeBlobStore();
    const files: StorefrontThemeWorkspaceEntryDTO[] = [
      {
        id: "f1",
        storefrontId: "sf-1",
        themeId: "th-1",
        path: "astro.config.mjs",
        content: "export default {};",
        mimeType: "text/javascript",
        isEntry: false,
        version: 1,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
      },
    ];
    const legacyManifest = await persistThemeSourceRevisionBlobs(files, store);
    expect("externalAssets" in legacyManifest).toBe(false);

    const withExternal = await persistThemeSourceRevisionBlobs(files, store, {
      externalAssets: [SAMPLE_ASSET_A],
    });
    expect(withExternal.externalAssets).toEqual([SAMPLE_ASSET_A]);

    const hashBase = computeThemeInputHash({
      files: [{ path: "astro.config.mjs", content: "export default {};" }],
      entry: "astro.config.mjs",
    });
    const hashWithEmpty = computeThemeInputHash({
      files: [{ path: "astro.config.mjs", content: "export default {};" }],
      entry: "astro.config.mjs",
      externalAssets: [],
    });
    const hashWithA = computeThemeInputHash({
      files: [{ path: "astro.config.mjs", content: "export default {};" }],
      entry: "astro.config.mjs",
      externalAssets: [SAMPLE_ASSET_A],
    });
    const hashWithB = computeThemeInputHash({
      files: [{ path: "astro.config.mjs", content: "export default {};" }],
      entry: "astro.config.mjs",
      externalAssets: [SAMPLE_ASSET_B],
    });
    expect(hashWithEmpty).toBe(hashBase);
    expect(hashWithA).not.toBe(hashBase);
    expect(hashWithB).not.toBe(hashWithA);
  });

  it("propagates externalAssets through materializeThemeBuildInput for Astro native builds", () => {
    const toolchain = themeToolchainForFramework("astro");
    const files = [
      {
        path: "astro.config.mjs",
        content: "export default { image: { domains: ['images.unsplash.com'] } };",
        mimeType: "text/javascript",
        isEntry: false,
      },
      {
        path: "src/pages/index.astro",
        content: "<html><body>Hello</body></html>",
        mimeType: "text/plain",
        isEntry: true,
      },
    ];
    const revision: StorefrontThemeRevisionDTO = {
      id: "rev-1",
      storefrontId: "sf-1",
      themeId: "th-1",
      revisionNumber: 1,
      message: "with external asset",
      source: "manual",
      sourceManifest: {
        version: 1,
        algorithm: "sha256",
        files: files.map((f) => ({
          path: f.path,
          digest: makeDigest(f.content),
          sizeBytes: f.content.length,
          mimeType: f.mimeType,
          isEntry: f.isEntry,
        })),
        externalAssets: [SAMPLE_ASSET_A],
      },
      snapshot: files,
      createdBy: "u-1",
      createdAt: "2026-12-28T00:00:00.000Z",
    };
    const build: StorefrontThemeBuildDTO = {
      id: "bld-1",
      storefrontId: "sf-1",
      themeId: "th-1",
      sourceRevisionId: "rev-1",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      framework: "astro",
      inputHashFormat: 2,
      toolchainId: toolchain.id,
      artifactPrefix: null,
      manifestJson: null,
      diagnosticsJson: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdBy: "u-1",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    const materialized = materializeThemeBuildInput({
      build,
      revision,
      astroThemes: true,
    });
    expect(materialized.externalAssets).toEqual([SAMPLE_ASSET_A]);
  });
});

describe("GC dry-run protects revision and in-flight build external assets", () => {
  it("never marks externalAssets digests referenced by revisions or active builds as unreferenced", async () => {
    const revDigest = makeDigest("rev-external-asset");
    const buildDigest = makeDigest("inflight-build-external-asset");
    const orphanDigest = makeDigest("orphan-old-blob");
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    const oldUploaded = new Date(nowMs - 48 * 60 * 60 * 1000);

    const report = await planUnreferencedThemeSourceBlobCleanup({
      nowMs,
      d1: {
        prepare(query: string) {
          return {
            async all<T>() {
              if (query.includes("FROM storefront_theme_files")) {
                return { results: [] as T[] };
              }
              if (query.includes("FROM storefront_theme_builds")) {
                return {
                  results: [
                    {
                      sourceManifest: JSON.stringify({
                        version: 1,
                        algorithm: "sha256",
                        files: [],
                        externalAssets: [{ digest: buildDigest }],
                      }),
                    },
                  ] as T[],
                };
              }
              return {
                results: [
                  {
                    sourceManifest: JSON.stringify({
                      version: 1,
                      algorithm: "sha256",
                      files: [],
                      externalAssets: [{ digest: revDigest }],
                    }),
                  },
                ] as T[],
              };
            },
          };
        },
      },
      bucket: {
        async list() {
          return {
            objects: [
              { key: `theme-source/${revDigest}`, size: 100, uploaded: oldUploaded },
              { key: `theme-source/${buildDigest}`, size: 200, uploaded: oldUploaded },
              { key: `theme-source/${orphanDigest}`, size: 300, uploaded: oldUploaded },
            ],
            truncated: false,
          };
        },
      },
    });

    expect(report.dryRun).toBe(true);
    expect(report.referencedObjectCount).toBe(2);
    expect(report.unreferencedCandidates.map((c) => c.digest)).toEqual([
      orphanDigest,
    ]);
  });
});

describe("fast precheck & confirmed lock reuse", () => {
  it("skips demand probe for plain static/SSR/Start sites with zero overhead", () => {
    expect(
      mayHaveBuildTimeExternalAssetDemand([
        { path: "astro.config.mjs", content: "export default {};" },
        { path: "src/pages/index.astro", content: "<img src=\"https://x.com/a.jpg\" />" },
      ]).mayHaveDemand,
    ).toBe(false);

    expect(
      mayHaveBuildTimeExternalAssetDemand([
        {
          path: "astro.config.mjs",
          content: "export default { image: { domains: ['images.unsplash.com'] } };",
        },
      ]).mayHaveDemand,
    ).toBe(true);

    const hash = computeExternalAssetDemandSourceHash([
      { path: "astro.config.mjs", content: "export default {};" },
    ]);
    expect(
      canReuseConfirmedExternalAssets({
        sourceHash: hash,
        confirmedForSourceHash: hash,
        confirmedEntries: [SAMPLE_ASSET_A],
      }),
    ).toBe(true);
    expect(
      canReuseConfirmedExternalAssets({
        sourceHash: hash,
        confirmedForSourceHash: hash,
        confirmedEntries: [SAMPLE_ASSET_A],
        forceRefresh: true,
      }),
    ).toBe(false);
  });
});

describe("CloudflareSandboxViteThemeBuildRunner externalAssets parity", () => {
  it("refuses externalAssets when readBinaryFile is absent and lays out manifest/preload with --import before build", async () => {
    const toolchain = themeToolchainForFramework("astro");
    const identity = nativeAstroCompilerIdentity(toolchain);
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: {
        async getSandbox() {
          throw new Error("should not start container");
        },
      },
      astroThemes: true,
    });
    const baseInput = {
      buildId: "bld-ext-1",
      storefrontId: "sf-1",
      themeId: "th-1",
      sourceRevisionId: "rev-1",
      revisionNumber: 1,
      entry: "src/pages/index.astro",
      inputHash: makeDigest("hash"),
      compilerId: identity.id,
      compilerVersion: identity.version,
      buildMode: "native" as const,
      framework: "astro" as const,
      inputHashFormat: 2 as const,
      toolchainId: toolchain.id,
      files: [
        { path: "astro.config.mjs", content: "export default {};" },
        { path: "src/pages/index.astro", content: "<h1>Hi</h1>" },
      ],
      externalAssets: [SAMPLE_ASSET_A],
    };

    const noLoader = await runner.run(baseInput);
    expect(noLoader.success).toBe(false);
    expect(noLoader.success ? "" : noLoader.errorMessage).toContain(
      "EXTERNAL_ASSET_LOADER_MISSING",
    );

    const writtenPaths: string[] = [];
    const execCalls: Array<{ cmd: string; env?: Record<string, string> }> = [];
    const fakeSession: CloudflareSandboxSession = {
      exec: vi.fn(async (cmd: string, opts?: { env?: Record<string, string> }) => {
        execCalls.push({ cmd, env: opts?.env });
        if (cmd === `sha256sum ${toolchain.manifestPath}`) return { success: true, exitCode: 0, stdout: toolchain.id, stderr: "" };
        if (cmd.includes("astro build")) {
          return { success: false, exitCode: 1, stdout: "", stderr: "stop-after-plan" };
        }
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }),
      writeFile: vi.fn(async (filePath: string) => {
        writtenPaths.push(filePath);
      }),
      mkdir: vi.fn(async () => {}),
      readFile: vi.fn(async () => ({ content: "" })),
      destroy: vi.fn(async () => {}),
      sealFileTransfers: vi.fn(async () => {}),
    };

    const runnerWithSandbox = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(fakeSession, { text: true }) },
      astroThemes: true,
      sourceBlobKey: (digest) => `theme-source/${digest}`,
    });
    const res = await runnerWithSandbox.run({
      ...baseInput,
      readBinaryFile: async () => new Uint8Array(SAMPLE_ASSET_A.sizeBytes),
    });

    expect(res.success).toBe(false);
    const astroExec = execCalls.find((c) => c.cmd.includes("astro build"));
    expect(astroExec, res.success ? "" : res.errorMessage).toBeDefined();
    if (!astroExec) throw new Error("missing Astro build");
    expect(fakeSession.sealFileTransfers).toHaveBeenCalled();
    expect(astroExec.env?.NODE_OPTIONS).toContain(
      `--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`,
    );
    expect(
      writtenPaths.some((p) => p.endsWith(EXTERNAL_ASSET_MANIFEST_PATH)),
    ).toBe(true);
    expect(
      writtenPaths.some((p) => p.endsWith(EXTERNAL_ASSET_PRELOAD_PATH)),
    ).toBe(true);
    expect(
      writtenPaths.some((p) =>
        p.endsWith(`${EXTERNAL_ASSET_BLOBS_DIR}/${SAMPLE_ASSET_A.digest}`),
      ),
    ).toBe(true);
  });
});

describe("planAstroPreviewWorkspace shares confirmed externalAssets with Build", () => {
  it("omits external asset files when absent and emits deduped blobs, manifest, preload, and NODE_OPTIONS when present", () => {
    const basePlanInput = {
      files: [
        { path: "astro.config.mjs", content: "export default {};" },
        { path: "src/pages/index.astro", content: "<h1>Hi</h1>" },
      ],
      entry: null,
      buildId: "prev-ext-1",
      approvedDependencies: new Set<string>(),
      mode: "preview-server" as const,
      hostWorkspaceRoot: "/tmp/morph-preview-ext-test",
    };

    const plain = planAstroPreviewWorkspace(basePlanInput);
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(plain.devServer).toBeUndefined();
    expect(
      plain.workspaceFiles.some((f) =>
        f.path.includes(EXTERNAL_ASSET_MANIFEST_PATH),
      ),
    ).toBe(false);

    const withA = planAstroPreviewWorkspace({
      ...basePlanInput,
      externalAssets: [
        SAMPLE_ASSET_A,
        {
          ...SAMPLE_ASSET_A,
          requestUrl: "https://images.unsplash.com/photo-a-alias",
          finalUrl: "https://images.unsplash.com/photo-a-alias",
        },
      ],
    });
    expect(withA.ok).toBe(true);
    if (!withA.ok) return;
    expect(withA.devServer?.env.NODE_OPTIONS).toContain(
      `--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`,
    );
    expect(
      withA.workspaceFiles.filter((f) =>
        f.path.endsWith(`${EXTERNAL_ASSET_BLOBS_DIR}/${SAMPLE_ASSET_A.digest}`),
      ),
    ).toHaveLength(1);
    expect(
      withA.workspaceFiles.some((f) =>
        f.path.endsWith(EXTERNAL_ASSET_MANIFEST_PATH),
      ),
    ).toBe(true);
    expect(
      withA.workspaceFiles.some((f) =>
        f.path.endsWith(EXTERNAL_ASSET_PRELOAD_PATH),
      ),
    ).toBe(true);
    expect(withA.workspaceFingerprint).not.toBe(plain.workspaceFingerprint);

    const withB = planAstroPreviewWorkspace({
      ...basePlanInput,
      externalAssets: [SAMPLE_ASSET_B],
    });
    expect(withB.ok).toBe(true);
    if (!withB.ok) return;
    expect(withB.workspaceFingerprint).not.toBe(withA.workspaceFingerprint);
  });
});

describe("confirmed offline asset reuse", () => {
  const files = [{ path: "astro.config.ts", content: "export default { fonts: [] }" }];
  const confirmedForSourceHash = computeExternalAssetDemandSourceHash(files);
  const options = () => ({
    files,
    confirmedForSourceHash,
    previousEntries: [SAMPLE_ASSET_A],
    toolchain: themeToolchainForFramework("astro"),
    blobStore: makeBlobStore(),
    confirmOrigins: vi.fn(async () => false),
  });

  it("skips probing, network and R2 on an unchanged confirmed input", async () => {
    const input = options();
    const result = await orchestrateControlledExternalAssetAcquisition(input);
    expect(result.entries).toEqual([SAMPLE_ASSET_A]);
    expect(result.rounds).toBe(0);
    expect(result.r2Ops).toMatchObject({ gets: 0, puts: 0 });
    expect(input.confirmOrigins).not.toHaveBeenCalled();
  });

  it("keeps social embeds offline without asking to cache them as assets", async () => {
    const result = await discoverBuildTimeExternalAssetDemands({
      files,
      toolchain: themeToolchainForFramework("astro"),
      runOffline: async () => [
        { url: "https://publish.twitter.com/oembed?url=x", kind: "image" },
        { url: "https://vimeo.com/api/v2/video/123.json", kind: "font-metadata" },
        { url: SAMPLE_ASSET_A.requestUrl, kind: "image" },
      ].map((item) => JSON.stringify(item)).join("\n"),
    });
    expect(result.origins).toEqual([SAMPLE_ASSET_A.origin]);
    expect(result.demands.map((item) => item.url)).toEqual([SAMPLE_ASSET_A.requestUrl]);
  });

  it("requires isolation on refresh or changed sources, even with a previous lock", async () => {
    for (const change of [{ forceRefresh: true }, { confirmedForSourceHash: "stale" }]) {
      await expect(orchestrateControlledExternalAssetAcquisition({
        ...options(), ...change,
      })).rejects.toThrow("EXTERNAL_ASSET_ISOLATION_REQUIRED");
    }
  });

  it("follows Fontsource catalog dependencies but respects an explicit round limit", async () => {
    const run = (maxRounds?: number) => {
      let calls = 0;
      const paths = ["fonts", "fonts/inter", "variable/inter", "fonts/fallback"];
      return orchestrateControlledExternalAssetAcquisition({
        ...options(),
        forceRefresh: true,
        maxRounds,
        confirmOrigins: async () => true,
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          bytes: new TextEncoder().encode("{}"),
        }),
        runOffline: async () => calls < paths.length ? JSON.stringify({
          url: "https://api.fontsource.org/v1/" + paths[calls++],
          kind: "font-metadata",
        }) : "",
      });
    };
    await expect(run()).resolves.toMatchObject({ rounds: 4 });
    await expect(run(3)).rejects.toThrow("EXTERNAL_ASSET_DISCOVERY_INCOMPLETE");
  });

  it("does not seal an incomplete font discovery as a reusable manifest", async () => {
    let calls = 0;
    const request = {
      ...options(),
      forceRefresh: true,
      confirmOrigins: async () => true,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bytes: new TextEncoder().encode("{}"),
      }),
      runOffline: async () => JSON.stringify({
        url: "https://fonts.google.com/metadata/fonts/" + String(++calls),
        kind: "font-metadata",
      }),
    };
    await expect(orchestrateControlledExternalAssetAcquisition({
      ...request, maxRounds: 1,
    })).rejects.toThrow("EXTERNAL_ASSET_DISCOVERY_INCOMPLETE");
    await expect(orchestrateControlledExternalAssetAcquisition({
      ...request, maxRounds: NaN,
    })).rejects.toThrow("EXTERNAL_ASSET_INVALID_ROUNDS");
  });

  it("rejects corrupted entries even if the source hash matches", async () => {
    await expect(orchestrateControlledExternalAssetAcquisition({
      ...options(), previousEntries: [{ ...SAMPLE_ASSET_A, digest: "bad" }],
    })).rejects.toThrow("CORRUPT_EXTERNAL_ASSET_MANIFEST");
  });
});

it("probes only the literal Start build script in isolation and preserves font variants", async () => {
  const script = "scripts/cards.tsx";
  const url = "https://fonts.googleapis.com/css2?family=Figtree";
  const files = [
    { path: "package.json", content: JSON.stringify({
      dependencies: { "@tanstack/react-start": "1.167.13" },
      scripts: { build: "pnpm run cards && vite build", cards: "tsx " + script },
    }) },
    { path: script, content: `fetch("${url}")` },
  ];
  const toolchain = themeToolchainForFramework("tanstack-start");
  await expect(discoverBuildTimeExternalAssetDemands({ files, toolchain }))
    .rejects.toThrow("EXTERNAL_ASSET_ISOLATION_REQUIRED");
  const runOffline = vi.fn(async () =>
    JSON.stringify({ url, kind: "font-stylesheet", varyUserAgent: "Test UA" }));
  const result = await discoverBuildTimeExternalAssetDemands({ files, toolchain, runOffline });
  expect(runOffline).toHaveBeenCalledWith(expect.objectContaining({ command: ["tsx", script] }));
  expect(result.demands).toMatchObject([{ url, varyUserAgent: "Test UA" }]);
  await expect(discoverBuildTimeExternalAssetDemands({
    files: [...files, { path: "../escape", content: "" }], toolchain, runOffline,
  })).rejects.toThrow("WORKSPACE_PATH_ESCAPE");
  for (const replacement of ["tsx ../cards.tsx", "tsx scripts/cards.tsx && another", "vite build"]) {
    const changed = files.map((file) => ({
      ...file, content: file.content.replace("tsx " + script, replacement),
    }));
    expect(mayHaveBuildTimeExternalAssetDemand(changed).mayHaveDemand).toBe(false);
  }
  expect(runOffline).toHaveBeenCalledTimes(1);
});
