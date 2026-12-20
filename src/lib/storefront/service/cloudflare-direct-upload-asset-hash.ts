import { calculateArtifactSha256 } from "../compiler/theme-build-artifact-file";

export const DIRECT_UPLOAD_SHA256_ASSET_HASH_VERSION = "morph-cf-asset-v1";

const DIRECT_UPLOAD_ASSET_HASH_PATTERN = /^(?:[a-f0-9]{2}){1,16}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export type DirectUploadAssetHashInput = Readonly<{
  servedPath: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}>;

/**
 * Pluggable digest strategy for Cloudflare Static Assets Direct Upload
 * manifest keys. Keeping this behind a small interface lets the deployer
 * swap between derived SHA-256 keys and BLAKE3 keys without duplicating the
 * upload or verification pipeline.
 */
export interface DirectUploadAssetHasher {
  readonly id: string;
  deriveAssetHash(input: DirectUploadAssetHashInput): string;
}

/**
 * Validates Cloudflare's Direct Upload manifest hash requirement: an
 * even-length lowercase hexadecimal string of 2..32 characters.
 */
export function isValidDirectUploadAssetHash(value: unknown): value is string {
  return typeof value === "string" && DIRECT_UPLOAD_ASSET_HASH_PATTERN.test(value);
}

/**
 * Pure JS equivalent of `path.posix.extname(path).slice(1)` so Workers and
 * Node derive identical extension suffixes.
 */
export function extractDirectUploadAssetExtension(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47 /* "/" */) {
    end -= 1;
  }
  if (end === 0) return "";
  const slash = path.lastIndexOf("/", end - 1);
  const start = slash + 1;
  const dot = path.lastIndexOf(".", end - 1);
  if (dot <= start) return "";
  return path.slice(dot + 1, end);
}

function normalizeMimeEssence(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
}

/**
 * Derives a versioned 32-char lowercase hex identifier from Morph's existing
 * full SHA-256 digest plus extension and normalized MIME essence. The full
 * 64-char SHA-256 stays authoritative for integrity verification; this compact
 * key is only for Cloudflare Direct Upload deduplication.
 */
export const sha256DerivedAssetHasher: DirectUploadAssetHasher = {
  id: DIRECT_UPLOAD_SHA256_ASSET_HASH_VERSION,
  deriveAssetHash(input: DirectUploadAssetHashInput): string {
    if (typeof input.sha256 !== "string" || !SHA256_HEX_PATTERN.test(input.sha256)) {
      throw new Error(
        `INVALID_ASSET_SHA256: Cannot derive Direct Upload asset hash for "${input.servedPath}".`,
      );
    }
    const ext = extractDirectUploadAssetExtension(input.servedPath);
    const mime = normalizeMimeEssence(input.contentType);
    const derived = calculateArtifactSha256(
      `${DIRECT_UPLOAD_SHA256_ASSET_HASH_VERSION}\0${input.sha256}\0${ext}\0${mime}`,
    ).slice(0, 32);
    if (!isValidDirectUploadAssetHash(derived)) {
      throw new Error(
        `INVALID_DIRECT_UPLOAD_ASSET_HASH: Derived key for "${input.servedPath}" failed format validation.`,
      );
    }
    return derived;
  },
};
