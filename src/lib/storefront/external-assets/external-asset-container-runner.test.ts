import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  CONTAINER_ACQUIRE_RESULT_PATH,
  createBuildContainerExternalAssetAcquirer,
  verifyContainerAcquiredEntries,
  type BuildContainerAcquisitionSession,
} from "./external-asset-container-runner";

const sha256 = (s: string | Uint8Array) =>
  crypto.createHash("sha256").update(s).digest("hex");

function makeBlobStore(initialDigests: string[] = []): ThemeSourceBlobStore {
  const set = new Set(initialDigests);
  return {
    async putImmutable(b) {
      if (set.has(b.digest)) return false;
      set.add(b.digest);
      return true;
    },
    async getImmutable() {
      return null;
    },
    async hasImmutable(d) {
      return set.has(d);
    },
  };
}

describe("external-asset-container-runner", () => {
  const validDigest = sha256("image-bytes");
  const validEntry = {
    requestUrl: "https://images.unsplash.com/photo-1?w=300",
    finalUrl: "https://images.unsplash.com/photo-1?w=300",
    kind: "image" as const,
    digest: validDigest,
    sizeBytes: 11,
    mimeType: "image/jpeg",
    acquiredAt: "2026-12-29T05:00:00.000Z",
    origin: "https://images.unsplash.com",
  };

  it.each([true, false])("checks container bytes before persistence (intact %s)", async intact => {
    const destroy = vi.fn(async () => {});
    const blobStore = makeBlobStore();
    const acquire = createBuildContainerExternalAssetAcquirer({
      blobStore,
      openSession: async () => ({
        writeFile: async () => {},
        exec: async () => ({ success: true }),
        readFile: async path => ({
          content: path === CONTAINER_ACQUIRE_RESULT_PATH
            ? JSON.stringify({ entries: [validEntry], localBlobs: true })
            : new TextEncoder().encode(intact ? "image-bytes" : "wrong-bytes"),
        }),
        destroy,
      }),
    });
    const result = acquire({
      storefrontId: "sf", themeId: "th", expectedSourceGeneration: 1,
      requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
      approvedOrigins: [validEntry.origin], previousEntries: [], knownDigests: [],
    });
    if (intact) expect((await result).r2Ops.putBytes).toBe(11);
    else await expect(result).rejects.toThrow("EXTERNAL_ASSET_INTEGRITY_FAILED");
    expect(await blobStore.hasImmutable!(validDigest)).toBe(intact);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses unapproved request origins BEFORE starting any container", async () => {
    const openSession = vi.fn();
    const acquire = createBuildContainerExternalAssetAcquirer({
      openSession,
      blobStore: makeBlobStore(),
    });
    await expect(
      acquire({
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 1,
        approvedOrigins: ["https://images.unsplash.com"],
        requests: [{ url: "https://evil.example.org/a.png", expectedKind: "image" }],
        previousEntries: [],
        knownDigests: [],
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("passes credential-free env, re-validates returned entries + R2 existence, and always destroys session", async () => {
    const destroy = vi.fn(async () => {});
    const exec = vi.fn(async () => ({ success: true, exitCode: 0 }));
    const writeFile = vi.fn(async () => {});
    const readFile = vi.fn(async (p: string) => {
      expect(p).toBe(CONTAINER_ACQUIRE_RESULT_PATH);
      return {
        content: JSON.stringify({
          entries: [validEntry],
          discoveredFontUrls: [],
          r2Ops: { puts: 1, skippedDedup: 0, heads: 1, putBytes: 11 },
          acquireMs: 420,
        }),
      };
    });
    const session: BuildContainerAcquisitionSession = {
      writeFile,
      exec,
      readFile,
      destroy,
    };

    const acquire = createBuildContainerExternalAssetAcquirer({
      openSession: async () => session,
      blobStore: makeBlobStore([validDigest]),
    });

    const result = await acquire({
      storefrontId: "sf-1",
      themeId: "th-1",
      expectedSourceGeneration: 1,
      approvedOrigins: ["https://images.unsplash.com"],
      requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
      previousEntries: [],
      knownDigests: [],
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.digest).toBe(validDigest);
    expect(exec).toHaveBeenCalledTimes(1);
    const execEnv = (exec.mock.calls[0] as unknown as [string, { env?: Record<string, string> }])[1]?.env ?? {};
    expect(Object.keys(execEnv).sort()).toEqual(["NODE_ENV", "PATH"]);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("fails closed if container claims a blob missing from R2 or returns an unapproved final origin", async () => {
    await expect(
      verifyContainerAcquiredEntries({
        rawEntries: [validEntry],
        approvedOrigins: new Set(["https://images.unsplash.com"]),
        blobStore: makeBlobStore([]),
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_INTEGRITY_FAILED/);

    await expect(
      verifyContainerAcquiredEntries({
        rawEntries: [
          {
            ...validEntry,
            finalUrl: "https://evil.example.org/redirected.jpg",
          },
        ],
        approvedOrigins: new Set(["https://images.unsplash.com"]),
        blobStore: makeBlobStore([validDigest]),
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);
  });

  it("destroys container session even when acquisition fails", async () => {
    const destroy = vi.fn(async () => {});
    const acquire = createBuildContainerExternalAssetAcquirer({
      openSession: async () => ({
        writeFile: async () => {},
        exec: async () => ({ success: false, exitCode: 1, stderr: "boom" }),
        readFile: async () => ({ content: "" }),
        destroy,
      }),
      blobStore: makeBlobStore(),
    });
    await expect(
      acquire({
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 1,
        approvedOrigins: ["https://images.unsplash.com"],
        requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
        previousEntries: [],
        knownDigests: [],
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_CONTAINER_FAILED/);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("a teardown that fails is retried once, logged, and does not lose the answer (keepAlive %s)", async (background) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const destroy = vi.fn(async () => {
      throw new Error("container is stuck");
    });
    const work: Promise<unknown>[] = [];
    const acquire = createBuildContainerExternalAssetAcquirer({
      blobStore: makeBlobStore([validDigest]),
      ...(background ? { keepAlive: (promise) => void work.push(promise) } : {}),
      openSession: async () => ({
        writeFile: async () => {},
        exec: async () => ({ success: true }),
        readFile: async () => ({ content: JSON.stringify({ entries: [validEntry] }) }),
        destroy,
      }),
    });
    const result = await acquire({
      storefrontId: "sf", themeId: "th", expectedSourceGeneration: 1,
      requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
      approvedOrigins: [validEntry.origin], previousEntries: [], knownDigests: [],
    });
    expect(result.entries).toHaveLength(1);
    await Promise.all(work);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]![0]).toContain("container is stuck");
    logged.mockRestore();
  });

  it("answers without waiting for the teardown it hands to keepAlive", async () => {
    const destroy = vi.fn(() => new Promise<void>(() => {}));
    const keepAlive = vi.fn();
    const acquire = createBuildContainerExternalAssetAcquirer({
      openSession: async () => ({
        writeFile: async () => {},
        exec: async () => ({ success: false, exitCode: 1, stderr: "boom" }),
        readFile: async () => ({ content: "" }),
        destroy,
      }),
      blobStore: makeBlobStore(),
      keepAlive,
    });
    await expect(
      acquire({
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 1,
        approvedOrigins: ["https://images.unsplash.com"],
        requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
        previousEntries: [],
        knownDigests: [],
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_CONTAINER_FAILED/);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(keepAlive).toHaveBeenCalledTimes(1);
  });

  it("refuses empty/non-https origins and corrupt container result JSON while destroying session", async () => {
    const openSession = vi.fn();
    const acquireNoOrigin = createBuildContainerExternalAssetAcquirer({
      openSession,
      blobStore: makeBlobStore(),
    });
    await expect(
      acquireNoOrigin({
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 1,
        approvedOrigins: [],
        requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
        previousEntries: [],
        knownDigests: [],
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);
    expect(openSession).not.toHaveBeenCalled();

    const destroy = vi.fn(async () => {});
    const acquireCorrupt = createBuildContainerExternalAssetAcquirer({
      openSession: async () => ({
        writeFile: async () => {},
        exec: async () => ({ success: true, exitCode: 0 }),
        readFile: async () => ({ content: "{not-json" }),
        destroy,
      }),
      blobStore: makeBlobStore(),
    });
    await expect(
      acquireCorrupt({
        storefrontId: "sf-1",
        themeId: "th-1",
        expectedSourceGeneration: 1,
        approvedOrigins: ["https://images.unsplash.com"],
        requests: [{ url: validEntry.requestUrl, expectedKind: "image" }],
        previousEntries: [],
        knownDigests: [],
      }),
    ).rejects.toThrow(/EXTERNAL_ASSET_CONTAINER_RESULT_INVALID|JSON|SyntaxError/i);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
