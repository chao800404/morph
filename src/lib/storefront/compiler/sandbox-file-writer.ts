/**
 * Writing a file into a Cloudflare Sandbox, text or bytes.
 *
 * The SDK's `writeFile` takes a string, which it stores as UTF-8 unless told
 * the string is base64 (`@cloudflare/sandbox` 0.12: `content: string |
 * ReadableStream`, and the stream form only on the RPC transport). Handing it
 * a `Uint8Array` does not fail: the array is turned into a string of
 * comma-separated numbers and written as that, so an image arrives as text
 * and nothing says so. Every byte write therefore goes through here, and the
 * session types in this directory describe `writeFile` as the SDK does —
 * string only — so the compiler refuses one that does not.
 */

import {
  discardStoredArtifactBody,
  storedArtifactChunks,
  type StoredArtifactBody,
} from "./stored-artifact-object";

/** A session's `writeFile`, as the SDK declares it. */
export type SandboxFileWriter = {
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
};

export async function writeSandboxWorkspaceFile(
  session: SandboxFileWriter,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  if (typeof content === "string") {
    await session.writeFile(path, content);
    return;
  }
  await session.writeFile(path, encodeBase64(content), { encoding: "base64" });
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

/**
 * The most of one file a single `writeFile` carries. A call holds the bytes,
 * their base64 (a third larger) and the SDK's own copy of that string in its
 * request, so a 25 MiB file written in one call costs the isolate several
 * times its size out of 128 MB. In parts it costs this much, whatever the
 * file's size. A multiple of 3, so a part's base64 has no padding to spare.
 */
export const SANDBOX_WRITE_PART_BYTES = 3 * 1024 * 1024;

/** A session that can also run a command, to join a file's parts. */
export type SandboxPartsWriter = SandboxFileWriter & {
  exec(
    command: string,
  ): Promise<{ success?: boolean; exitCode?: number; stderr?: string }>;
};

/** A string as one shell word: no character of it is the shell's. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function dirnameOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

/**
 * Writes one stored file into a sandbox without holding it.
 *
 * A file that fits one part is written in one call, as before. A larger one
 * travels as parts under `partsDirectory` (outside the tree being laid out,
 * so a part can never be mistaken for a file of the build), and the sandbox
 * joins them, removes them and — when the file's SHA-256 is known — checks
 * the joined file against it, all in one command whose failure fails the
 * write. The body must be exactly `sizeBytes`.
 */
export async function writeSandboxWorkspaceStream(
  session: SandboxPartsWriter,
  args: Readonly<{
    path: string;
    body: StoredArtifactBody;
    sizeBytes: number;
    /** Checked inside the sandbox once the parts are joined. */
    sha256?: string;
    partsDirectory: string;
    partBytes?: number;
  }>,
): Promise<void> {
  const partBytes = args.partBytes ?? SANDBOX_WRITE_PART_BYTES;
  const wrongSize = (actual: string) =>
    new Error(
      `SANDBOX_FILE_SIZE: "${args.path}" is ${actual}, not the ${args.sizeBytes} bytes it was described as.`,
    );
  const chunks = storedArtifactChunks(args.body, partBytes);

  if (args.sizeBytes <= partBytes) {
    let only: Uint8Array = new Uint8Array(0);
    let pieces = 0;
    try {
      for await (const piece of chunks) {
        pieces += 1;
        if (pieces > 1) throw wrongSize(`over ${partBytes} bytes`);
        only = piece;
      }
    } finally {
      await discardStoredArtifactBody(args.body);
    }
    if (only.byteLength !== args.sizeBytes) {
      throw wrongSize(`${only.byteLength} bytes`);
    }
    await session.writeFile(args.path, encodeBase64(only), {
      encoding: "base64",
    });
    return;
  }

  const parts: string[] = [];
  let written = 0;
  const removeParts = async () => {
    if (parts.length === 0) return;
    await session
      .exec(`rm -f ${parts.map(shellSingleQuote).join(" ")}`)
      .catch(() => undefined);
  };
  try {
    for await (const piece of chunks) {
      written += piece.byteLength;
      if (written > args.sizeBytes) throw wrongSize(`over ${args.sizeBytes} bytes`);
      const part = `${args.partsDirectory}/part-${parts.length}`;
      parts.push(part);
      await session.writeFile(part, encodeBase64(piece), { encoding: "base64" });
    }
    if (written !== args.sizeBytes) throw wrongSize(`${written} bytes`);
  } catch (error) {
    await discardStoredArtifactBody(args.body);
    await removeParts();
    throw error;
  }

  const quotedParts = parts.map(shellSingleQuote).join(" ");
  const target = shellSingleQuote(args.path);
  const check = args.sha256
    ? ` && [ "$(sha256sum < ${target} | head -c 64)" = "${args.sha256.toLowerCase()}" ]`
    : "";
  if (args.sha256 && !/^[0-9a-f]{64}$/i.test(args.sha256)) {
    await removeParts();
    throw new Error(`SANDBOX_FILE_SHA256: "${args.path}" has no usable SHA-256.`);
  }
  const joined = await session.exec(
    `mkdir -p ${shellSingleQuote(dirnameOf(args.path))} && cat ${quotedParts} > ${target} && rm -f ${quotedParts}${check}`,
  );
  if (!(joined.success ?? joined.exitCode === 0)) {
    await removeParts();
    throw new Error(
      `SANDBOX_FILE_NOT_WRITTEN: "${args.path}" was not joined from its ${parts.length} parts into the file it was described as${
        joined.stderr ? `: ${joined.stderr.slice(0, 300)}` : "."
      }`,
    );
  }
}
