// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { persistThemeSourceRevisionBlobs } from "./theme-source-revision-manifest";
import type { ThemeSourceBlob, ThemeSourceBlobStore } from "./theme-storage.types";

/**
 * A revision is written on every page add and delete, and used to put every
 * file of the workspace, one after another, even when the blob was already
 * there: a failed conditional put, a GET and a rehash per file. Blobs the
 * Theme's last committed manifest already names are not put again, and the
 * rest are put a few at a time, without changing what the manifest says.
 */

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function sourceFile(path: string, content: string): StorefrontThemeFileDTO {
  return {
    id: `id-${path}`,
    storefrontId: "s",
    themeId: "t",
    path,
    content,
    mimeType: "text/typescript",
    isEntry: path === "src/pages/index.tsx",
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
}

/** A blob store that records every put and how many ran at once. */
function instrumentedStore(options: { failOn?: string } = {}) {
  const puts: ThemeSourceBlob[] = [];
  let running = 0;
  let maxRunning = 0;
  const store: ThemeSourceBlobStore = {
    async putImmutable(blob) {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      try {
        // Yield a few turns so overlapping puts actually overlap.
        for (let turn = 0; turn < 3; turn += 1) await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (options.failOn && blob.digest === options.failOn) {
          throw new Error("R2_PUT_FAILED");
        }
        puts.push(blob);
      } finally {
        running -= 1;
      }
    },
    async getImmutable() {
      return null;
    },
  };
  return {
    store,
    puts,
    maxRunning: () => maxRunning,
  };
}

const files = Array.from({ length: 30 }, (_, index) =>
  sourceFile(
    `src/components/C${String(index).padStart(2, "0")}.tsx`,
    `export const c${index} = ${index};`,
  ),
);

describe("persisting a revision's source blobs", () => {
  it("does not put again a blob the Theme's last committed manifest names", async () => {
    const { store, puts } = instrumentedStore();
    const known = new Set(files.slice(0, 25).map((file) => sha256(file.content)));

    const manifest = await persistThemeSourceRevisionBlobs(files, store, {
      knownDigests: known,
    });

    expect(puts.map((blob) => blob.digest).sort()).toEqual(
      files
        .slice(25)
        .map((file) => sha256(file.content))
        .sort(),
    );
    // Every file is still in the manifest, reused or not.
    expect(manifest.files).toHaveLength(30);
    expect(manifest.files.map((file) => file.digest)).toEqual(
      files.map((file) => sha256(file.content)),
    );
  });

  it("puts every blob when there is no previous manifest", async () => {
    const { store, puts } = instrumentedStore();

    await persistThemeSourceRevisionBlobs(files, store);

    expect(puts).toHaveLength(30);
  });

  it("puts identical content once, however many files hold it", async () => {
    const { store, puts } = instrumentedStore();
    const twins = [
      sourceFile("src/a.tsx", "export {};"),
      sourceFile("src/b.tsx", "export {};"),
    ];

    const manifest = await persistThemeSourceRevisionBlobs(twins, store);

    expect(puts).toHaveLength(1);
    expect(manifest.files.map((file) => file.path)).toEqual([
      "src/a.tsx",
      "src/b.tsx",
    ]);
  });

  it("never runs more than 8 puts at once, and keeps the manifest sorted by path", async () => {
    const { store, maxRunning } = instrumentedStore();
    const shuffled = [...files].reverse();

    const manifest = await persistThemeSourceRevisionBlobs(shuffled, store);

    expect(maxRunning()).toBeGreaterThan(1);
    expect(maxRunning()).toBeLessThanOrEqual(8);
    expect(manifest).toEqual({
      version: 1,
      algorithm: "sha256",
      files: files.map((file) => ({
        path: file.path,
        digest: sha256(file.content),
        sizeBytes: new TextEncoder().encode(file.content).byteLength,
        mimeType: "text/typescript",
        isEntry: false,
      })),
    });
  });

  it("fails the whole revision when any put fails", async () => {
    const failing = sha256(files[17]!.content);
    const { store } = instrumentedStore({ failOn: failing });

    await expect(persistThemeSourceRevisionBlobs(files, store)).rejects.toThrow(
      "R2_PUT_FAILED",
    );
  });
});
