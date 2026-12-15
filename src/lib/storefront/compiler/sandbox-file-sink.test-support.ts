import { createHash } from "node:crypto";
import type { StorageMeter } from "./stored-artifact-object.test-support";

/**
 * A stand-in for a sandbox's file system as `writeFile` and `exec` reach it:
 * it keeps each written file's size and SHA-256 rather than its bytes, joins
 * parts when a command says to (as `cat` in the container does), and records
 * the largest single `writeFile` payload — what the SDK had to carry in one
 * call. Bytes that arrive are counted on the meter as received. Test-only.
 */
export function sandboxFileSink(meter: StorageMeter) {
  const parts = new Map<string, Buffer>();
  const files = new Map<string, { size: number; sha256: string }>();
  const commands: string[] = [];
  const state = { maxWriteChars: 0, writes: 0 };

  const sha = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");

  return {
    files,
    parts,
    commands,
    state,
    async writeFile(
      path: string,
      content: string,
      options?: { encoding?: string },
    ) {
      if (typeof content !== "string") {
        throw new Error("writeFile takes a string, as the SDK does.");
      }
      state.writes += 1;
      state.maxWriteChars = Math.max(state.maxWriteChars, content.length);
      const bytes =
        options?.encoding === "base64"
          ? Buffer.from(content, "base64")
          : Buffer.from(content, "utf8");
      if (options?.encoding === "base64") meter.sink(bytes.byteLength);
      if (/\/part-\d+$/.test(path)) {
        parts.set(path, bytes);
        return;
      }
      files.set(path, { size: bytes.byteLength, sha256: sha(bytes) });
    },
    async exec(command: string) {
      commands.push(command);
      const joined = /cat ((?:'[^']+' )+)> '([^']+)'/.exec(command);
      if (!joined) return { success: true, exitCode: 0, stdout: "", stderr: "" };
      const hash = createHash("sha256");
      let size = 0;
      for (const [, name] of joined[1]!.matchAll(/'([^']+)'/g)) {
        const part = parts.get(name!);
        if (!part) {
          return {
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: `cat: ${name}: No such file`,
          };
        }
        hash.update(part);
        size += part.byteLength;
        if (command.includes(`rm -f`)) parts.delete(name!);
      }
      const sha256 = hash.digest("hex");
      files.set(joined[2]!, { size, sha256 });
      const expected = /= "([0-9a-f]{64})"/.exec(command)?.[1];
      if (expected && expected !== sha256) {
        return { success: false, exitCode: 1, stdout: "", stderr: "" };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
  };
}
