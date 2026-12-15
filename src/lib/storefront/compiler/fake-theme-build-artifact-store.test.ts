import { describe, expect, it } from "vitest";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import { FakeThemeBuildArtifactStore } from "./fake-theme-build-artifact-store";
import {
  calculateArtifactSha256,
  themeBuildArtifactFromBytes,
} from "./theme-build-artifact-file";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";

const build = {
  id: "build-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  sourceRevisionId: "rev-1",
  status: "building",
  inputHash: "hash-1",
  compilerId: "tailwind-v4-build",
  compilerVersion: "4.1.17",
  artifactPrefix: null,
  startedAt: "2026-12-15T00:00:00.000Z",
  createdAt: "2026-12-15T00:00:00.000Z",
} as StorefrontThemeBuildDTO;

const buildInput: StorefrontThemeBuildInput = {
  buildId: "build-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  sourceRevisionId: "rev-1",
  revisionNumber: 1,
  files: [{ path: "src/index.tsx", content: "export default 1;", isEntry: true }],
  entry: "src/index.tsx",
  inputHash: "hash-1",
  compilerId: "tailwind-v4-build",
  compilerVersion: "4.1.17",
};

const bytesOf = (index: number, size: number) => {
  const bytes = new Uint8Array(size);
  bytes.fill(index % 251);
  new DataView(bytes.buffer).setUint32(0, index);
  return bytes;
};

const lazyFile = (index: number, size: number): ThemeBuildArtifactFile => ({
  path: `assets/file-${index}.bin`,
  mimeType: "application/octet-stream",
  size,
  sha256: calculateArtifactSha256(bytesOf(index, size)),
  read: async () => bytesOf(index, size),
});

describe("FakeThemeBuildArtifactStore", () => {
  it("stores 5000 files holding no more than one file's bytes at a time", async () => {
    const LARGEST = 512 * 1024;
    const artifacts = Array.from({ length: 5000 }, (_, index) =>
      lazyFile(index, index === 4000 ? LARGEST : 256 + (index % 64)),
    );
    const total = artifacts.reduce((sum, file) => sum + file.size, 0);
    const store = new FakeThemeBuildArtifactStore();

    const { manifest } = await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts,
    });

    expect(manifest.filesCount).toBe(5000);
    expect(manifest.totalSizeBytes).toBe(total);
    expect(store.storedObjects.size).toBe(5001);
    expect(total).toBeGreaterThan(3 * LARGEST);
    expect(store.maxHeldBytes).toBe(LARGEST);
    expect(store.maxHeldBytes).toBeLessThanOrEqual(2 * LARGEST);
  });

  it("refuses a file whose bytes are not its sha256, before the manifest", async () => {
    const honest = lazyFile(1, 200);
    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build,
        buildInput,
        artifacts: [
          lazyFile(0, 100),
          { ...honest, read: async () => bytesOf(7, 200) },
        ],
      }),
    ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH/);
    const keys = [...store.storedObjects.keys()];
    expect(keys.some((key) => key.endsWith("file-1.bin"))).toBe(false);
    expect(keys.some((key) => key.endsWith("manifest.json"))).toBe(false);
  });

  it("refuses a file whose bytes are not its declared size", async () => {
    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build,
        buildInput,
        artifacts: [
          {
            ...themeBuildArtifactFromBytes({
              path: "index.html",
              content: "1234567890",
              mimeType: "text/html",
            }),
            size: 5,
          },
        ],
      }),
    ).rejects.toThrow(/ARTIFACT_SIZE_MISMATCH/);
    expect(store.storedObjects.size).toBe(0);
  });

  it("returns a stored file described by its bytes", async () => {
    const store = new FakeThemeBuildArtifactStore();
    await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts: [lazyFile(3, 64)],
    });
    const file = await store.getArtifact({
      storefrontId: "store-1",
      themeId: "theme-1",
      buildId: "build-1",
      path: "assets/file-3.bin",
    });
    expect(file?.size).toBe(64);
    expect(file?.sha256).toBe(calculateArtifactSha256(bytesOf(3, 64)));
    expect(await file!.read()).toEqual(bytesOf(3, 64));
  });
});
