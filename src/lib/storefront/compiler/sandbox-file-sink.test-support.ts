import { createHash } from "node:crypto";
import type { StorageMeter } from "./stored-artifact-object.test-support";

const UNPACK_STEP =
  /tail -c \+(\d+) '([^']+)' \| head -c (\d+) > '([^']+)' && \[ "\$\(sha256sum < '[^']+' \| head -c 64\)" = "([0-9a-f]{64})" \]/g;

/**
 * What a `sandboxUnpackCommand` says to do, or null for any other command:
 * the pack, and each file as the bytes of the pack it is. Test-only; the
 * command itself is run by a real shell in `sandbox-file-writer.pack.test.ts`.
 */
export function readSandboxUnpackCommand(command: string): {
  pack: string;
  files: Array<{ offset: number; size: number; path: string; sha256: string }>;
} | null {
  const steps = [...command.matchAll(UNPACK_STEP)];
  if (steps.length === 0) return null;
  return {
    pack: steps[0]![2]!,
    files: steps.map((step) => ({
      offset: Number(step[1]) - 1,
      size: Number(step[3]),
      path: step[4]!,
      sha256: step[5]!,
    })),
  };
}

type PackAwareSession = {
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  exec(command: string, ...rest: any[]): Promise<any>;
};

/**
 * Puts a container's side of a pack in front of a stand-in session that
 * records `writeFile` calls: a pack is held instead of recorded, and the
 * command that cuts it is answered by writing each of its files to the
 * stand-in as base64, as if each had been written alone. The stand-in's own
 * `exec` never sees that command. Test-only.
 */
export function sandboxPackAware<T extends PackAwareSession>(session: T): T {
  const packs = new Map<string, Buffer>();
  return {
    ...session,
    async writeFile(
      path: string,
      content: string,
      options?: { encoding?: string },
    ) {
      if (/\/pack-\d+$/.test(path) && options?.encoding === "base64") {
        packs.set(path, Buffer.from(content, "base64"));
        return undefined;
      }
      return session.writeFile(path, content, options);
    },
    async exec(command: string, ...rest: any[]) {
      const unpack = readSandboxUnpackCommand(command);
      if (!unpack) return session.exec(command, ...rest);
      const pack = packs.get(unpack.pack);
      packs.delete(unpack.pack);
      if (!pack) return { success: false, exitCode: 1, stdout: "", stderr: "" };
      let ok = true;
      for (const file of unpack.files) {
        const bytes = pack.subarray(file.offset, file.offset + file.size);
        await session.writeFile(file.path, bytes.toString("base64"), {
          encoding: "base64",
        });
        if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
          ok = false;
        }
      }
      return { success: ok, exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
    },
  };
}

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
  const state = { maxWriteChars: 0, writes: 0, execs: 0 };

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
      if (/\/(?:part|pack)-\d+$/.test(path)) {
        parts.set(path, bytes);
        return;
      }
      files.set(path, { size: bytes.byteLength, sha256: sha(bytes) });
    },
    async exec(command: string) {
      commands.push(command);
      state.execs += 1;
      const unpack = readSandboxUnpackCommand(command);
      if (unpack) {
        const pack = parts.get(unpack.pack);
        parts.delete(unpack.pack);
        if (!pack) {
          return { success: false, exitCode: 1, stdout: "", stderr: "" };
        }
        let ok = true;
        for (const file of unpack.files) {
          const bytes = pack.subarray(file.offset, file.offset + file.size);
          const sha256 = sha(bytes);
          files.set(file.path, { size: bytes.byteLength, sha256 });
          if (sha256 !== file.sha256) ok = false;
        }
        return { success: ok, exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
      }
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
