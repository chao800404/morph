// @vitest-environment node
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { calculateArtifactSha256 } from "../compiler/theme-build-artifact-file";
import {
  DIRECT_UPLOAD_SHA256_ASSET_HASH_VERSION,
  extractDirectUploadAssetExtension,
  isValidDirectUploadAssetHash,
  sha256DerivedAssetHasher,
} from "./cloudflare-direct-upload-asset-hash";

describe("cloudflare-direct-upload-asset-hash", () => {
  it("validates even-length lowercase hex digests of 2..32 characters", () => {
    expect(isValidDirectUploadAssetHash("ab")).toBe(true);
    expect(isValidDirectUploadAssetHash("0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isValidDirectUploadAssetHash("")).toBe(false);
    expect(isValidDirectUploadAssetHash("a")).toBe(false);
    expect(isValidDirectUploadAssetHash("abc")).toBe(false);
    expect(isValidDirectUploadAssetHash("0123456789abcdef0123456789abcdef00")).toBe(false);
    expect(isValidDirectUploadAssetHash("0123456789ABCDEF")).toBe(false);
    expect(isValidDirectUploadAssetHash("zzzz")).toBe(false);
    expect(isValidDirectUploadAssetHash(null)).toBe(false);
  });

  it.each([
    "",
    "README",
    ".gitignore",
    "dir/.gitignore",
    "dir.v1/file",
    "dir/trailing.",
    "/assets/app.min.js",
    "/logo.PNG",
    "/models/stone.glb",
    "/assets/file.js/",
  ])("extracts extension matching path.posix.extname for %j", (filePath) => {
    expect(extractDirectUploadAssetExtension(filePath)).toBe(
      posix.extname(filePath).slice(1),
    );
  });

  it("derives deterministic versioned 32-hex identifiers and separates MIME and extension", () => {
    const sha256 = calculateArtifactSha256("same-bytes");
    const js = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/file.js",
      contentType: "application/javascript; charset=utf-8",
      sizeBytes: 10,
      sha256,
    });
    const jsRepeat = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/other/name.js",
      contentType: "application/javascript",
      sizeBytes: 10,
      sha256,
    });
    const textSameExt = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/file.js",
      contentType: "text/plain",
      sizeBytes: 10,
      sha256,
    });
    const txtExt = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/file.txt",
      contentType: "application/javascript",
      sizeBytes: 10,
      sha256,
    });

    expect(sha256DerivedAssetHasher.id).toBe(DIRECT_UPLOAD_SHA256_ASSET_HASH_VERSION);
    expect(isValidDirectUploadAssetHash(js)).toBe(true);
    expect(js).toHaveLength(32);
    expect(js).toBe(jsRepeat);
    expect(js).not.toBe(textSameExt);
    expect(js).not.toBe(txtExt);
    expect(textSameExt).not.toBe(txtExt);
  });

  it("fails closed on invalid full SHA-256 values", () => {
    for (const bad of ["", "abc", "A".repeat(64), "g".repeat(64)]) {
      expect(() =>
        sha256DerivedAssetHasher.deriveAssetHash({
          servedPath: "/a.js",
          contentType: "application/javascript",
          sizeBytes: 1,
          sha256: bad,
        }),
      ).toThrow(/INVALID_ASSET_SHA256/);
    }
  });
});
