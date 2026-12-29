/**
 * Lossless validator for non-`public/` UTF-8 source files stored as `utf8-blob`
 * in R2 (`theme-source/<sha256>`).
 *
 * Why this exists:
 * Legitimate TypeScript/JavaScript source files sometimes embed literal NUL
 * (`\x00`) bytes as string/template separators (e.g., composite key joining).
 * Rewriting `\x00` to `\u0000` alters the file's SHA-256 and breaks upstream
 * integrity checks. Storing those files unmodified in R2 (`encoding = 'utf8-blob'`)
 * preserves exact original bytes while keeping D1 inline text columns and
 * Monaco editors free of unguarded control/binary payloads.
 *
 * Arbitrary binaries, executables, archives, media, invalid UTF-8, and files
 * dense with non-printable control bytes remain strictly refused.
 */

const BINARY_MAGIC_SIGNATURES: ReadonlyArray<Readonly<{ name: string; bytes: readonly number[]; offset?: number }>> = [
  { name: "ELF", bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: "WASM", bytes: [0x00, 0x61, 0x73, 0x6d] },
  { name: "PE", bytes: [0x4d, 0x5a] },
  { name: "ZIP", bytes: [0x50, 0x4b, 0x03, 0x04] },
  { name: "ZIP-empty", bytes: [0x50, 0x4b, 0x05, 0x06] },
  { name: "GZIP", bytes: [0x1f, 0x8b] },
  { name: "PDF", bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { name: "PNG", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { name: "JPEG", bytes: [0xff, 0xd8, 0xff] },
  { name: "GIF87a", bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { name: "GIF89a", bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { name: "WOFF", bytes: [0x77, 0x4f, 0x46, 0x46] },
  { name: "WOFF2", bytes: [0x77, 0x4f, 0x46, 0x32] },
  { name: "SQLite", bytes: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00] },
  { name: "MachO-32", bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { name: "MachO-64", bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { name: "MachO-64-LE", bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: "MachO-32-LE", bytes: [0xce, 0xfa, 0xed, 0xfe] },
];

function startsWithMagic(bytes: Uint8Array, sig: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

export type Utf8SourceValidationResult =
  | Readonly<{ ok: true; containsNul: boolean; nulCount: number }>
  | Readonly<{ ok: false; reason: string }>;

/**
 * Validates that raw bytes are genuine UTF-8 source text. Allows sparse
 * literal NUL (`0x00`) separators when no other unsafe C0 control bytes or
 * binary magic signatures are present.
 */
export function permitsSourceNul(path: string): boolean {
  return !path.startsWith("public/") && /\.[cm]?[jt]sx?$/i.test(path);
}

export function validateLosslessUtf8SourceBytes(
  bytes: Uint8Array,
  path?: string,
): Utf8SourceValidationResult {
  if (bytes.byteLength > 0) {
    for (const sig of BINARY_MAGIC_SIGNATURES) {
      if (startsWithMagic(bytes, sig.bytes, sig.offset ?? 0)) {
        return {
          ok: false,
          reason: `Binary file signature detected (${sig.name}).`,
        };
      }
    }
    if (
      bytes.byteLength >= 12 &&
      startsWithMagic(bytes, [0x52, 0x49, 0x46, 0x46], 0) &&
      startsWithMagic(bytes, [0x57, 0x45, 0x42, 0x50], 8)
    ) {
      return {
        ok: false,
        reason: "Binary file signature detected (WebP).",
      };
    }
    if (
      bytes.byteLength >= 12 &&
      startsWithMagic(bytes, [0x66, 0x74, 0x79, 0x70], 4)
    ) {
      return {
        ok: false,
        reason: "Binary file signature detected (ISOBMFF/AVIF).",
      };
    }
  }

  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      reason: "A valid UTF-8 text file is required.",
    };
  }

  let nulCount = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    if (b === 0) {
      nulCount += 1;
      continue;
    }
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      if (nulCount > 0 || bytes.includes(0)) {
        return {
          ok: false,
          reason:
            "File mixes literal NUL bytes with non-printable control characters and cannot be admitted as UTF-8 source.",
        };
      }
    }
  }

  if (nulCount === 0) {
    return { ok: true, containsNul: false, nulCount: 0 };
  }

  const maxAllowedNuls = Math.max(16, Math.floor(bytes.byteLength * 0.01));
  if (nulCount >= bytes.byteLength || nulCount > maxAllowedNuls) {
    return {
      ok: false,
      reason: `Too many literal NUL bytes (${nulCount}) to safely admit as UTF-8 source text.`,
    };
  }

  if (path !== undefined && !permitsSourceNul(path)) {
    return { ok: false, reason: "A UTF-8 text file without null bytes is required." };
  }
  return { ok: true, containsNul: true, nulCount };
}
