import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import nodeFs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  serializeOfflineExternalAssetsManifest,
  tryReadCachedExternalAsset,
} from "./external-asset-offline-replay";
import type { ThemeExternalAssetManifestEntry } from "./external-asset-types";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_DIGEST = crypto.createHash("sha256").update(PNG_1X1).digest("hex");

const tempDirs: string[] = [];

async function makeWorkspace(nonce: string, entries: ThemeExternalAssetManifestEntry[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morph-ext-replay-test-"));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, EXTERNAL_ASSET_BLOBS_DIR), { recursive: true });
  await fs.writeFile(
    path.join(dir, EXTERNAL_ASSET_MANIFEST_PATH),
    serializeOfflineExternalAssetsManifest(nonce, entries),
    "utf8",
  );
  await fs.writeFile(path.join(dir, EXTERNAL_ASSET_BLOBS_DIR, PNG_DIGEST), PNG_1X1);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
  );
});

describe("tryReadCachedExternalAsset", () => {
  const nonce = "a1b2c3d4e5f60718a1b2c3d4e5f60718";
  const baseEntry: ThemeExternalAssetManifestEntry = {
    requestUrl: "https://images.unsplash.com/photo-123",
    finalUrl: "https://images.unsplash.com/photo-123?auto=format",
    kind: "image",
    digest: PNG_DIGEST,
    sizeBytes: PNG_1X1.byteLength,
    mimeType: "image/png",
    acquiredAt: "2026-12-28T00:00:00.000Z",
    origin: "https://images.unsplash.com",
  };

  it("serves verified cached asset with exact bytes, content-type, and finalUrl", async () => {
    const root = await makeWorkspace(nonce, [baseEntry]);
    const req = new Request(baseEntry.requestUrl, { method: "GET" });
    const res = tryReadCachedExternalAsset({
      request: req,
      url: new URL(req.url),
      workspaceRoot: root,
      manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
      blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
      nonce,
      fs: nodeFs,
      path,
      crypto,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-morph-external-asset-sha256")).toBe(PNG_DIGEST);
    expect(res.url).toBe(baseEntry.finalUrl);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(PNG_1X1)).toBe(true);
  });

  it("fails closed on uncached URL, wrong method, wrong nonce, corrupted blob, missing blob, and symlink escape", async () => {
    const root = await makeWorkspace(nonce, [baseEntry]);

    // An otherwise valid blob for a different revision is not the requested image.
    expect(() =>
      tryReadCachedExternalAsset({
        expectedDigest: "b".repeat(64),
        request: new Request(baseEntry.requestUrl),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/SHA-256 mismatch/);

    // Uncached URL
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request("https://evil.example.com/x.png?token=TOPSECRET"),
        url: new URL("https://evil.example.com/x.png?token=TOPSECRET"),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_NOT_CACHED/);

    // Ensure secret query parameter was redacted from thrown message
    try {
      tryReadCachedExternalAsset({
        request: new Request("https://evil.example.com/x.png?token=TOPSECRET"),
        url: new URL("https://evil.example.com/x.png?token=TOPSECRET"),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      });
    } catch (err) {
      expect(String(err)).not.toContain("TOPSECRET");
    }

    // Wrong method
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request(baseEntry.requestUrl, { method: "POST" }),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_METHOD_REFUSED/);

    // Wrong nonce
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request(baseEntry.requestUrl),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce: "ffffffffffffffffffffffffffffffff",
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_MANIFEST_INVALID/);

    // Corrupted blob bytes (same length, different bytes)
    const tampered = Buffer.from(PNG_1X1);
    tampered[tampered.length - 1] ^= 0xff;
    await fs.writeFile(path.join(root, EXTERNAL_ASSET_BLOBS_DIR, PNG_DIGEST), tampered);
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request(baseEntry.requestUrl),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_INTEGRITY_FAILED/);

    // Missing blob
    await fs.rm(path.join(root, EXTERNAL_ASSET_BLOBS_DIR, PNG_DIGEST));
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request(baseEntry.requestUrl),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_INTEGRITY_FAILED/);

    // Symlink escape outside blobs dir
    const outsideFile = path.join(root, "outside-secret.png");
    await fs.writeFile(outsideFile, PNG_1X1);
    await fs.symlink(
      outsideFile,
      path.join(root, EXTERNAL_ASSET_BLOBS_DIR, PNG_DIGEST),
    );
    expect(() =>
      tryReadCachedExternalAsset({
        request: new Request(baseEntry.requestUrl),
        url: new URL(baseEntry.requestUrl),
        workspaceRoot: root,
        manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
        blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
        nonce,
        fs: nodeFs,
        path,
        crypto,
      }),
    ).toThrow(/EXTERNAL_ASSET_INTEGRITY_FAILED/);
  });
});
