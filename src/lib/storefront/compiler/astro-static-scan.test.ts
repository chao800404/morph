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
import {
  collectStaticFiles,
  staticCollectionFailure,
  staticScan,
  StaticWorkspaceLimitError,
} from "./astro-static-scan";

it("reports a workspace over budget as a limit, with counts", async () => {
  const files = collectStaticFiles({
    scan: async () =>
      JSON.stringify([
        ["a.js", 60, "1", "1"],
        ["b.js", 60, "2", "1"],
      ]),
    read: async () => new Uint8Array(),
    maxBytes: 100,
    maxFiles: 5,
  });
  const error = await files.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(StaticWorkspaceLimitError);
  expect(staticCollectionFailure(error)).toEqual({
    stage: "output-limits",
    message:
      "LIMIT_EXCEEDED: The native build left 2 files (120 bytes) in the workspace.",
  });
});

it("still fails closed on other collection errors, naming the reason", () => {
  expect(staticCollectionFailure(new Error("workspace changed"))).toEqual({
    stage: "output-collection",
    message:
      "DIST_SCAN_FAILED: the static workspace could not be collected (workspace changed).",
  });
});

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
