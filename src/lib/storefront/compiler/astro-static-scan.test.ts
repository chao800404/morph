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
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { it, expect } from "vitest";
import {
  listStaticFiles,
  staticCollectionFailure,
  staticScan,
  StaticWorkspaceLimitError,
} from "./astro-static-scan";
import { readVerifiedThemeBuildOutput } from "./theme-build-outputs";

const HASH = "a".repeat(64);

it("reports a workspace over budget as a limit, with counts, reading nothing", async () => {
  let reads = 0;
  const files = listStaticFiles({
    scan: async () =>
      JSON.stringify([
        ["a.js", 60, "1", "1", HASH],
        ["b.js", 60, "2", "1", HASH],
      ]),
    read: async () => {
      reads += 1;
      return new Uint8Array();
    },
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
  expect(reads).toBe(0);
});

it("does not count one copy of each admitted binary input against the budget", async () => {
  const MODEL = "b".repeat(64);
  const scan = async () =>
    JSON.stringify([
      ["public/model.glb", 60, "1", "1", MODEL],
      ["dist/model.glb", 60, "2", "1", MODEL],
      ["dist/index.html", 40, "3", "1", HASH],
    ]);
  const read = async () => new Uint8Array();
  // Sources and output 40, the input itself 60.
  const budget = { maxBytes: 100, maxFiles: 5 };
  await expect(listStaticFiles({ scan, read, ...budget })).rejects.toBeInstanceOf(
    StaticWorkspaceLimitError,
  );
  const files = await listStaticFiles({
    scan,
    read,
    ...budget,
    admittedInputs: [{ path: "public/model.glb", digest: MODEL, sizeBytes: 60 }],
  });
  expect(files.map((file) => file.path)).toEqual([
    "public/model.glb",
    "dist/model.glb",
    "dist/index.html",
  ]);
});

it("refuses a scan row without a sha256", async () => {
  await expect(
    listStaticFiles({
      scan: async () => JSON.stringify([["a.js", 60, "1", "1"]]),
      read: async () => new Uint8Array(),
      maxBytes: 100,
      maxFiles: 5,
    }),
  ).rejects.toThrow("invalid file");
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
      let reads = 0;
      const listing = listStaticFiles({
        scan: async () =>
          execFileSync(process.execPath, ["-e", staticScan, root], {
            cwd: root,
            encoding: "utf8",
            stdio: "pipe",
          }),
        read: async (relative) => {
          reads += 1;
          return new Uint8Array(readFileSync(join(root, relative)));
        },
        maxBytes: 100,
        maxFiles: 5,
      });
      if (mode === "ok" || mode === "replacement") {
        const files = await listing;
        // Listing reads nothing: the sha256 is the scan's own.
        expect(reads).toBe(0);
        expect(
          files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
        ).toEqual([
          {
            path: "index.html",
            size: 1,
            sha256: createHash("sha256").update("a").digest("hex"),
          },
        ]);
        if (mode === "ok") {
          expect(await readVerifiedThemeBuildOutput(files[0]!)).toEqual(
            new Uint8Array([97]),
          );
        } else {
          // Replaced after the scan: the read is held to the scan's size and
          // sha256, so the new bytes are refused, same length or not.
          writeFileSync(path, "b");
          await expect(readVerifiedThemeBuildOutput(files[0]!)).rejects.toThrow(
            /ARTIFACT_HASH_MISMATCH/,
          );
          writeFileSync(path, "changed");
          await expect(readVerifiedThemeBuildOutput(files[0]!)).rejects.toThrow(
            /ARTIFACT_SIZE_MISMATCH/,
          );
        }
      } else await expect(listing).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
