import { calculateArtifactSha256 } from "./theme-build-artifact-file";

/**
 * What a container answers to `sandboxListingCommand`: one
 * `<size> <sha256> <path>` line per file, the size and hash of the bytes as
 * they lie there. `size` overrides the size a file is listed with, for a
 * test of a listing that does not match its file.
 */
export function sandboxListingAnswerForTest(
  files: Iterable<readonly [string, string | Uint8Array]>,
  options: Readonly<{ size?: (path: string, size: number) => number }> = {},
): string {
  const lines: string[] = [];
  for (const [path, content] of files) {
    const bytes =
      typeof content === "string" ? new TextEncoder().encode(content) : content;
    const size = options.size?.(path, bytes.byteLength) ?? bytes.byteLength;
    lines.push(`${size} ${calculateArtifactSha256(bytes)} ${path}`);
  }
  return lines.join("\n");
}
