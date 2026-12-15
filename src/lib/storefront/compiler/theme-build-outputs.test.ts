// @vitest-environment node
import { describe, expect, it } from "vitest";
import { calculateArtifactSha256 } from "./theme-build-artifact-file";
import {
  heldThemeBuildOutputs,
  outputLimitExceeded,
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
  it("asks for each file's size and sha256 where it lies, without following links", () => {
    expect(sandboxListingCommand("/workspace/dist")).toBe(
      `find /workspace/dist -type f -exec sh -c 'for f; do printf "%s %s %s\\n" "$(stat -c %s "$f")" "$(sha256sum < "$f" | cut -c1-64)" "$f"; done' sh {} +`,
    );
    expect(
      sandboxListingCommand("/workspace", "/workspace/node_modules"),
    ).toContain(
      "find /workspace -path /workspace/node_modules -prune -o -type f -exec sh -c",
    );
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
