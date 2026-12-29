import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { computeThemeInputHash } from "@/lib/storefront/compiler/theme-compiler-hasher";
import type { ThemeExternalAssetManifestEntry } from "@/lib/storefront/external-assets/external-asset-types";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  acquireThemeExternalAssetsCore,
  inspectThemeExternalAssetsCore,
  type ThemeExternalAssetsServiceDeps,
} from "./theme-external-assets.service";

const PNG_1X1 = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);
const PNG_ALT = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR42mP8z8AARAwMDAwACPwBAX5c+2oAAAAASUVORK5CYII=",
    "base64",
  ),
);
const sha256 = (bytes: Uint8Array | string) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

function makeHarness(files: Array<{ path: string; content: string }>, options?: {
  owned?: boolean;
  generation?: number;
  bytesByUrl?: Record<string, { bytes: Uint8Array; contentType: string }>;
}) {
  const blobs = new Map<string, Uint8Array>();
  let putCalls = 0;
  const blobStore: ThemeSourceBlobStore = {
    async putImmutable(blob) {
      if (blobs.has(blob.digest)) return false;
      putCalls += 1;
      const bytes =
        typeof blob.content === "string"
          ? new TextEncoder().encode(blob.content)
          : new Uint8Array(blob.content);
      blobs.set(blob.digest, bytes);
      return true;
    },
    async getImmutable(digest) {
      return blobs.get(digest) ?? null;
    },
    async hasImmutable(digest) {
      return blobs.has(digest);
    },
  };
  let generation = options?.generation ?? 3;
  const revisions: Array<{
    id: string;
    revisionNumber: number;
    externalAssets: ThemeExternalAssetManifestEntry[];
    createdBy?: string;
    message: string;
  }> = [];

  const transport = vi.fn(async (pinned: { url: URL }) => {
    const entry = options?.bytesByUrl?.[pinned.url.href];
    if (!entry) {
      return { status: 404, headers: { "content-type": "text/plain" }, bytes: new Uint8Array() };
    }
    return {
      status: 200,
      headers: { "content-type": entry.contentType },
      bytes: entry.bytes,
    };
  });

  const deps: ThemeExternalAssetsServiceDeps = {
    verifyOwnership: async () => options?.owned ?? true,
    listTextFiles: async () => files,
    getSourceGeneration: async () => generation,
    getLatestRevisionManifestMeta: async () => ({
      revisionId: revisions.at(-1)?.id ?? null,
      digests: [...blobs.keys()],
      externalAssets: revisions.at(-1)?.externalAssets,
    }),
    createRevision: async (_sf, _th, opts) => {
      if (opts.expectedSourceGeneration !== generation) {
        throw new Error("SOURCE_GENERATION_CONFLICT");
      }
      generation += 1;
      const rev = {
        id: `rev-${revisions.length + 1}`,
        revisionNumber: revisions.length + 1,
        externalAssets: [...opts.externalAssets],
        createdBy: opts.createdBy,
        message: opts.message,
      };
      revisions.push(rev);
      return { id: rev.id, revisionNumber: rev.revisionNumber, sourceGeneration: generation };
    },
    blobStore,
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    transport,
    nowIso: "2026-12-29T04:00:00.000Z",
  };

  return {
    deps,
    transport,
    revisions,
    getPutCalls: () => putCalls,
    setBytes: (url: string, bytes: Uint8Array, contentType = "image/png") => {
      if (options?.bytesByUrl) options.bytesByUrl[url] = { bytes, contentType };
    },
  };
}

describe("theme-external-assets.service", () => {
  const imgUrl = "https://images.unsplash.com/photo-1568602471122-7832951cc4c5?w=300";
  const astroFiles = [
    { path: "astro.config.mjs", content: `export default { image: { domains: ['images.unsplash.com'] } };` },
    { path: "src/pages/index.astro", content: `---\nimport { Image } from 'astro:assets';\nconst u = '${imgUrl}';\n---\n<Image src={u} inferSize alt="" />` },
  ];

  it("tells a repeated confirmation from another window's asset change", async () => {
    const run = async (otherDigest?: string) => {
      const h = makeHarness(astroFiles, {
        bytesByUrl: { [imgUrl]: { bytes: PNG_1X1, contentType: "image/png" } },
      });
      const { createRevision } = h.deps;
      const deps: ThemeExternalAssetsServiceDeps = {
        ...h.deps,
        // Another save commits first: the storage guard refuses this one.
        createRevision: async (sf, th, opts) => {
          expect(opts.externalAssetsBaseRevisionId).toBeNull();
          await createRevision(sf, th, {
            ...opts,
            externalAssets: opts.externalAssets.map((entry) => ({
              ...entry,
              digest: otherDigest ?? entry.digest,
            })),
          });
          throw new Error("CONFLICT_EXTERNAL_ASSETS_CHANGED: changed");
        },
      };
      return acquireThemeExternalAssetsCore(deps, {
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 3,
        approvedOrigins: ["https://images.unsplash.com"],
        mode: "confirm_missing",
      });
    };
    expect(await run()).toMatchObject({ status: "unchanged", unchangedCount: 1 });
    await expect(run("c".repeat(64))).rejects.toMatchObject({
      code: "EXTERNAL_ASSETS_CHANGED",
    });
  });

  it("refuses unowned themes and enforces OCC expectedSourceGeneration", async () => {
    const unowned = makeHarness(astroFiles, { owned: false });
    await expect(
      inspectThemeExternalAssetsCore(unowned.deps, { storefrontId: "sf-1", themeId: "th-1" }),
    ).rejects.toMatchObject({ code: "THEME_NOT_FOUND" });

    const stale = makeHarness(astroFiles, { generation: 5 });
    await expect(
      acquireThemeExternalAssetsCore(stale.deps, {
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 4,
        approvedOrigins: ["https://images.unsplash.com"],
        mode: "confirm_missing",
        actorUserId: "u-1",
      }),
    ).rejects.toMatchObject({ code: "SOURCE_GENERATION_CONFLICT" });
  });

  it("incurs zero fetches and zero R2 puts for sites with no build-time external demand", async () => {
    const h = makeHarness([
      { path: "astro.config.mjs", content: "export default {};" },
      { path: "src/pages/index.astro", content: `<img src="https://cdn.example.com/a.jpg" alt="" />` },
    ]);
    const inspected = await inspectThemeExternalAssetsCore(h.deps, { storefrontId: "sf-1", themeId: "th-1" });
    expect(inspected.hasDemand).toBe(false);
    expect(inspected.status).toBe("none");

    const acquired = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: 3,
      approvedOrigins: ["https://cdn.example.com"],
      mode: "confirm_missing",
      actorUserId: "u-1",
    });
    expect(acquired.status).toBe("no_demand");
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.getPutCalls()).toBe(0);
    expect(h.revisions.length).toBe(0);
  });

  it("refuses unapproved origins and never lets clients supply arbitrary URLs", async () => {
    const h = makeHarness(astroFiles, {
      bytesByUrl: { [imgUrl]: { bytes: PNG_1X1, contentType: "image/png" } },
    });
    await expect(
      acquireThemeExternalAssetsCore(h.deps, {
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 3,
        approvedOrigins: ["https://evil.example.org"],
        mode: "confirm_missing",
        actorUserId: "u-1",
      }),
    ).rejects.toMatchObject({ code: "EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED" });
    expect(h.transport).not.toHaveBeenCalled();
  });

  it("commits confirmed assets into an immutable revision, changes inputHash, deduplicates unchanged refreshes (0 PUTs), and creates a new revision when remote bytes change", async () => {
    const bytesByUrl = { [imgUrl]: { bytes: PNG_1X1, contentType: "image/png" } };
    const h = makeHarness(astroFiles, { bytesByUrl });

    const baseHash = computeThemeInputHash({
      framework: "astro",
      files: astroFiles,
      entry: "src/pages/index.astro",
    });

    // 1) First confirm & save
    const first = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: 3,
      approvedOrigins: ["https://images.unsplash.com"],
      mode: "confirm_missing",
      actorUserId: "user-verified",
    });
    expect(first.status).toBe("updated");
    if (first.status !== "updated") return;
    expect(first.r2Puts).toBe(1);
    expect(h.revisions).toHaveLength(1);
    expect(h.revisions[0]!.createdBy).toBe("user-verified");
    const rev1Hash = computeThemeInputHash({
      framework: "astro",
      files: astroFiles,
      entry: "src/pages/index.astro",
      externalAssets: h.revisions[0]!.externalAssets,
    });
    expect(rev1Hash).not.toBe(baseHash);

    // 2) Confirm again when already cached -> 0 fetches, 0 PUTs, no new revision
    const cachedAgain = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: first.sourceGeneration,
      approvedOrigins: ["https://images.unsplash.com"],
      mode: "confirm_missing",
      actorUserId: "user-verified",
    });
    expect(cachedAgain.status).toBe("unchanged");
    expect(cachedAgain.r2Puts).toBe(0);
    expect(h.transport).toHaveBeenCalledTimes(1);

    // 3) Explicit refresh with identical remote bytes -> 0 new PUTs, no new revision
    const refreshSame = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: first.sourceGeneration,
      approvedOrigins: ["https://images.unsplash.com"],
      mode: "refresh_all",
      actorUserId: "user-verified",
    });
    expect(refreshSame.status).toBe("unchanged");
    expect(refreshSame.r2Puts).toBe(0);
    expect(h.revisions).toHaveLength(1);

    // 4) Remote content changes -> explicit refresh commits rev2 with new digest; rev1 keeps old digest!
    h.setBytes(imgUrl, PNG_ALT, "image/png");
    const refreshChanged = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: first.sourceGeneration,
      approvedOrigins: ["https://images.unsplash.com"],
      mode: "refresh_all",
      actorUserId: "user-verified",
    });
    expect(refreshChanged.status).toBe("updated");
    expect(h.revisions).toHaveLength(2);
    expect(h.revisions[0]!.externalAssets[0]!.digest).toBe(sha256(PNG_1X1));
    expect(h.revisions[1]!.externalAssets[0]!.digest).toBe(sha256(PNG_ALT));
  });

  it("stops and returns needs_additional_origins when CSS references an unapproved font host", async () => {
    const cssUrl = "https://fonts.googleapis.com/css2?family=Inter:wght@400";
    const cssBody = new TextEncoder().encode(
      `@font-face { font-family: 'Inter'; src: url(https://cdn-fonts.other.example/inter.woff2) format('woff2'); }`,
    );
    const catalogBody = new TextEncoder().encode(JSON.stringify({ familyMetadataList: [] }));
    const h = makeHarness(
      [
        {
          path: "astro.config.ts",
          content: `import { fontProviders } from "astro/config"; export default { fonts: [{ provider: fontProviders.google(), name: "Inter" }] };`,
        },
      ],
      {
        bytesByUrl: {
          "https://fonts.google.com/metadata/fonts": {
            bytes: catalogBody,
            contentType: "application/json",
          },
          [cssUrl]: { bytes: cssBody, contentType: "text/css" },
        },
      },
    );

    const res = await acquireThemeExternalAssetsCore(h.deps, {
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: 3,
      approvedOrigins: [
        "https://fonts.google.com",
        "https://fonts.googleapis.com",
        "https://fonts.gstatic.com",
      ],
      mode: "confirm_missing",
      actorUserId: "u-1",
    });
    expect(res.status).toBe("needs_additional_origins");
    if (res.status !== "needs_additional_origins") return;
    expect(res.pendingOrigins).toEqual(["https://cdn-fonts.other.example"]);
    expect(h.revisions).toHaveLength(0);
  });

  it("fails closed with EXTERNAL_ASSET_WORKERD_UNVERIFIED when egressRefusal is set", async () => {
    const h = makeHarness(astroFiles, {
      bytesByUrl: { [imgUrl]: { bytes: PNG_1X1, contentType: "image/png" } },
    });
    await expect(
      acquireThemeExternalAssetsCore(
        {
          ...h.deps,
          egressRefusal: {
            code: "EXTERNAL_ASSET_WORKERD_UNVERIFIED",
            message: "DNS-rebinding protection not verified on workerd.",
          },
        },
        {
          storefrontId: "sf-1",
          themeId: "th-1",
          expectedSourceGeneration: 3,
          approvedOrigins: ["https://images.unsplash.com"],
          mode: "confirm_missing",
          actorUserId: "u-1",
        },
      ),
    ).rejects.toMatchObject({ code: "EXTERNAL_ASSET_WORKERD_UNVERIFIED" });
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.getPutCalls()).toBe(0);
    expect(h.revisions).toHaveLength(0);
  });
});
