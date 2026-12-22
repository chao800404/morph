// @vitest-environment node
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { calculateArtifactSha256 } from "./theme-build-artifact-file";
import { THEME_PUBLIC_LIMITS } from "../theme-public-files";
import {
  THEME_BUILD_ARTIFACT_MAX_BYTES,
  THEME_BUILD_OUTPUT_LIMITS,
} from "./sandbox-vite-theme-build-runner.types";
import {
  admittedInputCopies,
  heldThemeBuildOutputs,
  outputLimitExceeded,
  workspaceBudgetExceeded,
  parseSandboxListing,
  releaseOnce,
  sandboxListingCommand,
  themeBuildOutputs,
  type ThemeBuildOutputFile,
} from "./theme-build-outputs";
import { sandboxListingAnswerForTest } from "./theme-build-outputs.test-support";

const bytes = (text: string) => new TextEncoder().encode(text);

const listed = (
  path: string,
  content: string,
  read: () => Promise<Uint8Array> = async () => bytes(content),
): ThemeBuildOutputFile => ({
  path,
  size: bytes(content).byteLength,
  sha256: calculateArtifactSha256(content),
  read,
});

describe("a build's outputs as a listing", () => {
  it("answers what exists from the listing, reading nothing", async () => {
    let reads = 0;
    const outputs = themeBuildOutputs([
      listed("dist/a.js", "a", async () => {
        reads += 1;
        return bytes("a");
      }),
    ]);
    expect(outputs.size).toBe(1);
    expect(outputs.has("dist/a.js")).toBe(true);
    expect(outputs.has("dist/b.js")).toBe(false);
    expect([...outputs.keys()]).toEqual(["dist/a.js"]);
    expect(outputs.get("dist/a.js")?.size).toBe(1);
    expect(await outputs.read("dist/b.js")).toBeUndefined();
    expect(reads).toBe(0);
    expect(await outputs.readText("dist/a.js")).toBe("a");
    expect(reads).toBe(1);
  });

  it("refuses a file that is not what the listing says, by hash and by size", async () => {
    const outputs = themeBuildOutputs([
      listed("dist/a.js", "listed", async () => bytes("LISTED")),
      listed("dist/b.js", "listed", async () => bytes("longer than listed")),
    ]);
    await expect(outputs.read("dist/a.js")).rejects.toThrow(
      /ARTIFACT_HASH_MISMATCH/,
    );
    await expect(outputs.readText("dist/b.js")).rejects.toThrow(
      /ARTIFACT_SIZE_MISMATCH/,
    );
  });

  it("refuses to read a file over the single-read limit, without reading it", async () => {
    let reads = 0;
    const outputs = themeBuildOutputs(
      [
        {
          path: "dist/huge.bin",
          size: 1001,
          sha256: "a".repeat(64),
          read: async () => {
            reads += 1;
            return new Uint8Array(1001);
          },
        },
      ],
      { maxReadBytes: 1000 },
    );
    await expect(outputs.read("dist/huge.bin")).rejects.toThrow(
      /^LIMIT_EXCEEDED: dist\/huge\.bin \(1001 bytes\)/,
    );
    expect(reads).toBe(0);
  });

  it("describes files already in memory by their own bytes", async () => {
    const outputs = heldThemeBuildOutputs(
      new Map<string, string | Uint8Array>([
        ["a.txt", "héllo"],
        ["b.bin", new Uint8Array([1, 2, 3])],
      ]),
    );
    expect(outputs.get("a.txt")).toMatchObject({
      size: 6,
      sha256: calculateArtifactSha256("héllo"),
    });
    expect(await outputs.readText("a.txt")).toBe("héllo");
    expect(await outputs.read("b.bin")).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("the container's listing", () => {
  // The command itself, run on a real directory.
  const run = (root: string, prune?: string) =>
    spawnSync("sh", ["-c", sandboxListingCommand(root, prune)], {
      encoding: "utf8",
    });

  it("asks for each file's size and sha256 where it lies, without following links", () => {
    const root = mkdtempSync(join(tmpdir(), "listing-"));
    try {
      const files: Array<[string, Uint8Array]> = [
        ["index.html", bytes("<html>")],
        ["assets/my file's \"photo\" $(x).png", new Uint8Array([0, 255, 10])],
        ["empty.txt", new Uint8Array()],
        // Longer than one read of the file.
        ["large.bin", new Uint8Array(2_500_001).fill(7)],
      ];
      for (const [path, content] of files) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      mkdirSync(join(root, "node_modules"));
      writeFileSync(join(root, "node_modules/left-out.js"), "x");
      symlinkSync("index.html", join(root, "link.html"));

      const answered = run(root, `${root}/node_modules`);
      expect(answered.status).toBe(0);
      const byPath = (x: { path: string }, y: { path: string }) =>
        x.path < y.path ? -1 : 1;
      expect(parseSandboxListing(answered.stdout, root).sort(byPath)).toEqual(
        files
          .map(([path, content]) => ({
            path,
            size: content.byteLength,
            sha256: calculateArtifactSha256(content),
          }))
          .sort(byPath),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts one program for many files, not some for each", () => {
    const command = sandboxListingCommand("/workspace/dist");
    expect(command).toMatch(
      /^find \/workspace\/dist -type f -exec node -e '[^']+' \{\} \+$/,
    );
    expect(
      sandboxListingCommand("/workspace", "/workspace/node_modules"),
    ).toContain(
      "find /workspace -path /workspace/node_modules -prune -o -type f -exec node -e ",
    );
  });

  // Root reads every file, whatever its mode.
  it.skipIf(process.getuid?.() === 0)(
    "fails when a file cannot be read",
    () => {
      const root = mkdtempSync(join(tmpdir(), "listing-"));
      try {
        writeFileSync(join(root, "a.js"), "a", { mode: 0o000 });
        expect(run(root).status).not.toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("fails when there is no such directory", () => {
    expect(run(join(tmpdir(), "listing-that-is-not-there")).status).not.toBe(0);
  });

  it("reads sizes, hashes and relative paths, spaces in names included", () => {
    const stdout = sandboxListingAnswerForTest([
      ["/workspace/dist/index.html", "<html>"],
      ["/workspace/dist/assets/my file.png", new Uint8Array([1, 2])],
    ]);
    expect(parseSandboxListing(`${stdout}\n`, "/workspace/dist")).toEqual([
      {
        path: "index.html",
        size: 6,
        sha256: calculateArtifactSha256("<html>"),
      },
      {
        path: "assets/my file.png",
        size: 2,
        sha256: calculateArtifactSha256(new Uint8Array([1, 2])),
      },
    ]);
    expect(parseSandboxListing("", "/workspace/dist")).toEqual([]);
  });

  it.each([
    ["no sha256", "12 /workspace/dist/a.js"],
    ["a short sha256", `12 ${"a".repeat(63)} /workspace/dist/a.js`],
    ["an uppercase sha256", `12 ${"A".repeat(64)} /workspace/dist/a.js`],
    ["no size", `${"a".repeat(64)} /workspace/dist/a.js`],
    ["a path outside the root", `12 ${"a".repeat(64)} /etc/passwd`],
    ["the root itself", `12 ${"a".repeat(64)} /workspace/dist/`],
    [
      "an error printed into it",
      "sha256sum: /workspace/dist/a.js: Permission denied",
    ],
  ])("refuses a listing holding a line with %s", (_name, line) => {
    const good = `1 ${"b".repeat(64)} /workspace/dist/ok.js`;
    expect(() =>
      parseSandboxListing(`${good}\n${line}\n`, "/workspace/dist"),
    ).toThrow(/^DIST_SCAN_FAILED: /);
  });
});

describe("the output limits, from the listing alone", () => {
  const limits = {
    maxOutputFiles: 3,
    maxOutputSizeBytes: 100,
    maxOutputFileBytes: 60,
  };
  const file = (path: string, size: number) => ({ path, size });

  it("passes a listing inside every limit, at the limits exactly", () => {
    expect(
      outputLimitExceeded([file("a", 60), file("b", 40), file("c", 0)], limits),
    ).toBeNull();
  });

  it("refuses too many files, one file too large, and too many bytes in all", () => {
    expect(
      outputLimitExceeded(
        [file("a", 1), file("b", 1), file("c", 1), file("d", 1)],
        limits,
      ),
    ).toBe(
      "LIMIT_EXCEEDED: Theme dist output file count (4) exceeds limit of 3",
    );
    expect(outputLimitExceeded([file("a", 61)], limits)).toBe(
      "LIMIT_EXCEEDED: Theme dist output file a (61 bytes) exceeds limit of 60 bytes for one file",
    );
    expect(outputLimitExceeded([file("a", 60), file("b", 41)], limits)).toBe(
      "LIMIT_EXCEEDED: Theme dist output (101 bytes) exceeds limit of 100 bytes",
    );
  });

  it("has no per-file limit when none is given", () => {
    expect(
      outputLimitExceeded([file("a", 90)], {
        maxOutputFiles: 3,
        maxOutputSizeBytes: 100,
      }),
    ).toBeNull();
  });
});

/**
 * A build copies its binary inputs into its output: Astro and Vite copy
 * `public/` as it is. Those bytes were admitted when they were uploaded
 * (theme-public-files.ts), so one copy of each does not spend the output's
 * allowance (2026-12-17 trial: 303 MB of public/ models, counted twice).
 */
describe("a build's copies of its admitted binary inputs", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const C = "c".repeat(64);
  const input = (path: string, digest: string, sizeBytes: number) => ({
    path,
    digest,
    sizeBytes,
  });
  const file = (path: string, sha256: string, size: number) => ({
    path,
    sha256,
    size,
  });
  const inputs = [input("public/a.glb", A, 60), input("public/b.glb", B, 30)];

  it("are the files with an input's bytes, one for each input, the input itself apart", () => {
    expect(
      admittedInputCopies(
        [
          file("public/a.glb", A, 60),
          file("public/b.glb", B, 30),
          file("dist/client/a.glb", A, 60),
          file("dist/client/b.glb", B, 30),
          file("dist/client/app.js", C, 10),
        ],
        inputs,
      ),
    ).toEqual({ files: 2, bytes: 90 });
  });

  it("never count a second copy, other bytes of the same size, or the same hash at another size", () => {
    expect(
      admittedInputCopies(
        [
          file("dist/client/a.glb", A, 60),
          file("dist/client/again.glb", A, 60),
          file("dist/client/same-size.glb", C, 30),
          file("dist/client/same-hash.glb", B, 31),
        ],
        inputs,
      ),
    ).toEqual({ files: 1, bytes: 60 });
  });

  it("count one copy for each input where two inputs are the same bytes", () => {
    expect(
      admittedInputCopies(
        [
          file("dist/x.glb", A, 60),
          file("dist/y.glb", A, 60),
          file("dist/z.glb", A, 60),
        ],
        [input("public/a.glb", A, 60), input("src/a.glb", A, 60)],
      ),
    ).toEqual({ files: 2, bytes: 120 });
  });

  it("do not spend the output's bytes or its file count", () => {
    const limits = { maxOutputFiles: 2, maxOutputSizeBytes: 100 };
    const artifact = [
      file("runtime/client/a.glb", A, 60),
      file("runtime/client/b.glb", B, 30),
      file("runtime/client/app.js", C, 100),
      file("runtime/server/index.js", C, 0),
    ];
    expect(outputLimitExceeded(artifact, limits)).toMatch(/^LIMIT_EXCEEDED: /);
    expect(outputLimitExceeded(artifact, limits, inputs)).toBeNull();
  });

  it("leave a Theme no room to write more: one byte over, or one file over, is still refused", () => {
    const limits = { maxOutputFiles: 2, maxOutputSizeBytes: 100 };
    expect(
      outputLimitExceeded(
        [
          file("runtime/client/a.glb", A, 60),
          file("runtime/client/app.js", C, 101),
        ],
        limits,
        inputs,
      ),
    ).toBe("LIMIT_EXCEEDED: Theme dist output (101 bytes) exceeds limit of 100 bytes");
    expect(
      outputLimitExceeded(
        [
          file("runtime/client/a.glb", A, 60),
          file("runtime/client/a-again.glb", A, 60),
          file("runtime/client/app.js", C, 41),
        ],
        limits,
        inputs,
      ),
    ).toBe("LIMIT_EXCEEDED: Theme dist output (101 bytes) exceeds limit of 100 bytes");
    expect(
      outputLimitExceeded(
        [
          file("runtime/client/a.glb", A, 60),
          file("1", C, 0),
          file("2", C, 0),
          file("3", C, 0),
        ],
        limits,
        inputs,
      ),
    ).toBe("LIMIT_EXCEEDED: Theme dist output file count (3) exceeds limit of 2");
  });

  it("are allowed for in the workspace's budget, which already holds the inputs themselves", () => {
    // Sources 5, inputs 90, output 100.
    const budget = { maxFiles: 10, maxBytes: 5 + 90 + 100 };
    const workspace = [
      file("src/pages/index.astro", C, 5),
      file("public/a.glb", A, 60),
      file("public/b.glb", B, 30),
      file("dist/client/a.glb", A, 60),
      file("dist/client/b.glb", B, 30),
      file("dist/client/app.js", C, 100),
    ];
    expect(workspaceBudgetExceeded(workspace, budget, [])).toEqual({
      files: 6,
      bytes: 285,
    });
    expect(workspaceBudgetExceeded(workspace, budget, inputs)).toBeNull();
    expect(
      workspaceBudgetExceeded(
        [...workspace, file("dist/client/extra.bin", C, 1)],
        budget,
        inputs,
      ),
    ).toEqual({ files: 7, bytes: 286 });
  });

  it("bound what a build's artifact can be: its output and one copy of its inputs", () => {
    expect(THEME_BUILD_ARTIFACT_MAX_BYTES).toBe(
      THEME_BUILD_OUTPUT_LIMITS.maxTotalBytes + THEME_PUBLIC_LIMITS.maxTotalBytes,
    );
  });
});

describe("releaseOnce", () => {
  it("runs the cleanup once, however often and however concurrently it is asked", async () => {
    let runs = 0;
    const release = releaseOnce(async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await Promise.all([release(), release()]);
    await release();
    expect(runs).toBe(1);
  });
});
