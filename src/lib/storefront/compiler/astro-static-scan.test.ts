import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { collectStaticFiles, staticScan } from "./astro-static-scan";

it.each(["link", "symlink", "newline", "replacement", "ok"])(
  "static output scan %s",
  async (mode) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "static-scan-")));
    try {
      const path = join(root, "index.html");
      writeFileSync(path, "a");
      if (mode === "link") linkSync(path, join(root, "alias"));
      if (mode === "symlink") symlinkSync(root, join(root, "dist"));
      if (mode === "newline") writeFileSync(join(root, "a\nb"), "b");
      const files = collectStaticFiles({
        scan: async () =>
          execFileSync(process.execPath, ["-e", staticScan, root], {
            cwd: root,
            encoding: "utf8",
            stdio: "pipe",
          }),
        read: async () => {
          if (mode === "replacement") writeFileSync(path, "changed");
          return new Uint8Array([97]);
        },
        maxBytes: 100,
        maxFiles: 5,
      });
      if (mode === "ok")
        expect((await files).get("index.html")).toEqual(new Uint8Array([97]));
      else await expect(files).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
