import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ThemeBuildOutputFile } from "./theme-build-outputs";

/**
 * A file's byte count and sha256, taken from the disk a bounded buffer at a
 * time: the file is never held whole. The two describe the same pass over
 * the file, so a file that changes afterwards matches neither.
 */
export async function describeLocalFile(
  fullPath: string,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of nodeFs.createReadStream(fullPath)) {
    const bytes = chunk as Buffer;
    size += bytes.byteLength;
    hash.update(bytes);
  }
  return { size, sha256: hash.digest("hex") };
}

/**
 * Every regular file under `root`, by its `root`-relative path, described
 * where it lies and read only when asked. Directories named in
 * `skipDirectories` (any depth) are not entered. Links and special files are
 * not files of the build and are left out, as `find -type f` leaves them out
 * in a container.
 */
export async function listLocalFiles(
  root: string,
  options: Readonly<{ skipDirectories?: readonly string[] }> = {},
): Promise<ThemeBuildOutputFile[]> {
  const skipped = new Set(options.skipDirectories ?? []);
  const listed: ThemeBuildOutputFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipped.has(entry.name)) await walk(full);
      } else if (entry.isFile()) {
        listed.push({
          path: path.relative(root, full).split(path.sep).join("/"),
          ...(await describeLocalFile(full)),
          read: async () => new Uint8Array(await fs.readFile(full)),
        });
      }
    }
  };
  await walk(root);
  return listed;
}
