// @vitest-environment node
import { posix } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, it } from "vitest";
import {
  calculateCloudflareAssetHash,
  extractCloudflareAssetExtension,
  isValidCloudflareAssetHash,
} from "./cloudflare-asset-hash";

function referenceHash(bytes: Uint8Array, path: string): string {
  const ext = posix.extname(path).slice(1);
  const input = Buffer.from(Buffer.from(bytes).toString("base64") + ext, "utf8");
  return Buffer.from(blake3(input)).toString("hex").slice(0, 32);
}

function deterministicBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 131 + 17) & 0xff;
  }
  return bytes;
}

describe("cloudflare-asset-hash", () => {
  it.each([
    "",
    "README",
    ".gitignore",
    "dir/.gitignore",
    "dir.v1/file",
    "dir/trailing.",
    "runtime/client/app.min.js",
    "runtime/client/logo.PNG",
    "runtime/client/models/stone.glb",
    "runtime/client/file.js/",
  ])("extracts extension matching path.posix.extname for %j", (filePath) => {
    expect(extractCloudflareAssetExtension(filePath)).toBe(
      posix.extname(filePath).slice(1),
    );
  });

  it.each([0, 1, 2, 3, 4, 5, 49_151, 49_152, 49_153, 150_000])(
    "matches whole-buffer BLAKE3 reference at length %d",
    (length) => {
      const bytes = deterministicBytes(length);
      for (const filePath of [
        "runtime/client/noext",
        "runtime/client/.gitignore",
        "runtime/client/app.min.js",
        "runtime/client/logo.PNG",
        "runtime/client/models/stone.glb",
      ]) {
        const hash = calculateCloudflareAssetHash(bytes, filePath);
        expect(hash).toBe(referenceHash(bytes, filePath));
        expect(isValidCloudflareAssetHash(hash)).toBe(true);
      }
    },
  );

  it("validates 32-char lowercase hex digests strictly", () => {
    expect(isValidCloudflareAssetHash("0123456789abcdef0123456789abcdef")).toBe(
      true,
    );
    expect(isValidCloudflareAssetHash("0123456789ABCDEF0123456789abcdef")).toBe(
      false,
    );
    expect(isValidCloudflareAssetHash("0123456789abcdef")).toBe(false);
    expect(isValidCloudflareAssetHash("0123456789abcdef0123456789abcdef0")).toBe(
      false,
    );
    expect(isValidCloudflareAssetHash(null)).toBe(false);
    expect(isValidCloudflareAssetHash(undefined)).toBe(false);
  });
});
