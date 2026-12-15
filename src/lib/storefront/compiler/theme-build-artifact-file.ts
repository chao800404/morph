import crypto from "node:crypto";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";

/**
 * Calculates deterministic SHA-256 hexadecimal hash for artifact contents.
 */
export function calculateArtifactSha256(content: string | Uint8Array): string {
  const hash = crypto.createHash("sha256");
  if (typeof content === "string") {
    hash.update(content, "utf8");
  } else {
    hash.update(content);
  }
  return hash.digest("hex");
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Refuses a file whose description cannot be checked later: a size that is
 * not a byte count, or a sha256 that is not one. Nothing is read.
 */
export function assertThemeBuildArtifactDescription(
  file: ThemeBuildArtifactFile,
): void {
  if (!Number.isSafeInteger(file.size) || file.size < 0) {
    throw new Error(
      `ARTIFACT_SIZE_MISMATCH: Artifact "${file.path}" declares no usable size (${String(file.size)}).`,
    );
  }
  if (typeof file.sha256 !== "string" || !SHA256_HEX.test(file.sha256)) {
    throw new Error(
      `ARTIFACT_HASH_MISMATCH: Artifact "${file.path}" declares no usable sha256.`,
    );
  }
  if (typeof file.read !== "function") {
    throw new Error(
      `ARTIFACT_UNREADABLE: Artifact "${file.path}" cannot be read.`,
    );
  }
}

/**
 * One file's bytes, checked against what the file says of itself: the byte
 * count, then the sha256. Bytes that are not the declared ones are refused
 * here, before any caller can store or serve them. The caller holds the
 * returned bytes; nothing else does.
 */
export async function readVerifiedThemeBuildArtifact(
  file: Pick<ThemeBuildArtifactFile, "path" | "size" | "sha256" | "read">,
): Promise<Uint8Array> {
  const bytes = await file.read();
  // Not `instanceof`: bytes from another realm are bytes all the same.
  if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1) {
    throw new Error(
      `ARTIFACT_UNREADABLE: Artifact "${file.path}" did not read as bytes.`,
    );
  }
  if (bytes.byteLength !== file.size) {
    throw new Error(
      `ARTIFACT_SIZE_MISMATCH: Declared size (${file.size}) does not match actual byte count (${bytes.byteLength}) for artifact "${file.path}".`,
    );
  }
  const actual = calculateArtifactSha256(bytes);
  if (actual !== file.sha256) {
    throw new Error(
      `ARTIFACT_HASH_MISMATCH: Artifact "${file.path}" read as sha256 ${actual}, not the declared ${file.sha256}.`,
    );
  }
  return bytes;
}

/** One file's verified bytes as UTF-8 text, for the few callers that scan text. */
export async function readThemeBuildArtifactText(
  file: ThemeBuildArtifactFile,
): Promise<string> {
  return new TextDecoder().decode(await readVerifiedThemeBuildArtifact(file));
}

/**
 * A file whose bytes are already in memory, described from those bytes: for
 * tests, the fake runner and store, and the one file Core writes itself. It
 * keeps the bytes alive for as long as the file is; a runner never describes
 * its outputs this way: it lists them where they were produced and reads
 * each on demand (theme-build-outputs.ts).
 */
export function themeBuildArtifactFromBytes(file: {
  path: string;
  content: string | Uint8Array;
  mimeType: string;
}): ThemeBuildArtifactFile {
  const bytes =
    typeof file.content === "string"
      ? new TextEncoder().encode(file.content)
      : file.content;
  return {
    path: file.path,
    mimeType: file.mimeType,
    size: bytes.byteLength,
    sha256: calculateArtifactSha256(bytes),
    read: async () => bytes,
  };
}
