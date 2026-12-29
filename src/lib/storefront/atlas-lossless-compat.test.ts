import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateLosslessUtf8SourceBytes } from "./utf8-source-validation";
import {
  checkThemePublicFiles,
  maxBinaryFileBytesForPath,
  THEME_PUBLIC_LIMITS,
  THEME_SOURCE_ASSET_LIMITS,
} from "./theme-public-files";
import { planImport, reviewImport, zipEntries } from "./source-import";
import { STAGED_BATCH_MAX_STREAMED_VERIFY_BYTES } from "./source-import-client-plan";
import { themePreviewWorkspaceInput } from "./service/theme-preview-workspace-files";
import { planUnreferencedThemeSourceBlobCleanup } from "./storage/theme-source-blob-gc";
import { persistThemeSourceRevisionBlobs } from "./storage/theme-source-revision-manifest";
import type { ThemeSourceBlobStore } from "./storage/theme-storage.types";

const sha256 = (bytes: Uint8Array | string) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

function makeMemoryBlobStore(): ThemeSourceBlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    async putImmutable(blob) {
      const bytes =
        typeof blob.content === "string"
          ? new TextEncoder().encode(blob.content)
          : blob.content;
      if (map.has(blob.digest)) return false;
      map.set(blob.digest, new Uint8Array(bytes));
      return true;
    },
    async getImmutable(digest) {
      return map.get(digest) ?? null;
    },
    async hasImmutable(digest) {
      return map.has(digest);
    },
  };
}

describe("separated src/ build-input limit vs Cloudflare 25 MiB public/ limit", () => {
  it("allows up to 64 MiB under src/ while keeping public/ strictly at 25 MiB", () => {
    expect(THEME_PUBLIC_LIMITS.maxFileBytes).toBe(25 * 1024 * 1024);
    expect(THEME_SOURCE_ASSET_LIMITS.maxFileBytes).toBe(64 * 1024 * 1024);
    expect(STAGED_BATCH_MAX_STREAMED_VERIFY_BYTES).toBe(25 * 1024 * 1024);
    expect(maxBinaryFileBytesForPath("src/assets/players/trae-young.jpg")).toBe(
      64 * 1024 * 1024,
    );
    expect(maxBinaryFileBytesForPath("public/images/trae-young.jpg")).toBe(
      25 * 1024 * 1024,
    );

    const okSet = checkThemePublicFiles([
      { path: "src/assets/players/trae-young.jpg", size: 39_619_306 },
      { path: "public/images/ok.jpg", size: 25 * 1024 * 1024 },
    ]);
    expect(okSet.ok).toBe(true);

    const badPublic = checkThemePublicFiles([
      { path: "public/images/huge.jpg", size: 25 * 1024 * 1024 + 1 },
    ]);
    expect(badPublic.ok).toBe(false);
    if (!badPublic.ok) {
      expect(badPublic.problems[0]?.reason).toBe("file-too-large");
    }

    const badSrc = checkThemePublicFiles([
      { path: "src/assets/players/too-huge.jpg", size: 64 * 1024 * 1024 + 1 },
    ]);
    expect(badSrc.ok).toBe(false);
    if (!badSrc.ok) {
      expect(badSrc.problems[0]?.reason).toBe("source-file-too-large");
    }
  });

  it("allows 38 MiB valid JPEG in src/ during ZIP import while refusing >25 MiB in public/", async () => {
    const JSZip = (await import("jszip")).default;
    // Build a valid minimal JPEG header padded to 26 MiB (exceeds 25 MiB public cap, under 64 MiB src cap).
    const size26MiB = 26 * 1024 * 1024;
    const jpeg26 = new Uint8Array(size26MiB);
    // SOI + SOF0 marker declaring 16x16 JPEG
    jpeg26.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    jpeg26[jpeg26.length - 2] = 0xff;
    jpeg26[jpeg26.length - 1] = 0xd9;

    const srcZip = new JSZip();
    srcZip.file("pkg/package.json", JSON.stringify({ name: "demo" }));
    srcZip.file("pkg/src/assets/hero.jpg", jpeg26);
    const srcBuf = await srcZip.generateAsync({ type: "arraybuffer", compression: "STORE" });
    const srcEntries = await zipEntries(srcBuf);
    const planned = await planImport(srcEntries);
    const hero = planned.files.find((f) => f.path === "src/assets/hero.jpg");
    expect(hero).toBeDefined();
    if (!hero || !("read" in hero)) throw Error("expected binary reader");
    expect(hero.size).toBe(size26MiB);
    const readBack = await hero.read();
    expect(sha256(readBack)).toBe(sha256(jpeg26));

    const pubZip = new JSZip();
    pubZip.file("pkg/package.json", JSON.stringify({ name: "demo" }));
    pubZip.file("pkg/public/images/hero.jpg", jpeg26);
    const pubBuf = await pubZip.generateAsync({ type: "arraybuffer", compression: "STORE" });
    const pubEntries = await zipEntries(pubBuf);
    await expect(planImport(pubEntries)).rejects.toThrow(/25\.00 MiB/);
  });
});

describe("lossless preservation of UTF-8 source files with sparse literal NUL bytes", () => {
  it("accepts genuine UTF-8 source with sparse NUL separators and refuses binaries/executables/dense NULs", () => {
    const validTs = new TextEncoder().encode(
      'export const key = (a: string, b: string) => [a, b].join("\0");\n',
    );
    const ok = validateLosslessUtf8SourceBytes(validTs);
    expect(ok).toEqual({ ok: true, containsNul: true, nulCount: 1 });

    // ELF binary
    expect(
      validateLosslessUtf8SourceBytes(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]))
        .ok,
    ).toBe(false);
    // WASM binary
    expect(
      validateLosslessUtf8SourceBytes(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00]))
        .ok,
    ).toBe(false);
    // SQLite DB header
    expect(
      validateLosslessUtf8SourceBytes(
        new TextEncoder().encode("SQLite format 3\0"),
      ).ok,
    ).toBe(false);
    // Mixed unsafe C0 control bytes + NUL
    expect(
      validateLosslessUtf8SourceBytes(new Uint8Array([0x61, 0x00, 0x07, 0x62])).ok,
    ).toBe(false);
    // Dense NUL payload
    expect(validateLosslessUtf8SourceBytes(new Uint8Array(200)).ok).toBe(false);
  });

  it("imports NUL-containing TS losslessly into utf8-blob without altering SHA-256 and passes exact bytes to preview", async () => {
    const original = new TextEncoder().encode(
      'export function k(a: string, b: string) { return `${a}\0${b}`; }\n',
    );
    const originalSha = sha256(original);

    const review = await reviewImport([
      {
        path: "src/lib/key.ts",
        read: async () => original,
      },
    ]);
    expect("issues" in review).toBe(false);
    if ("issues" in review) return;

    expect(review.textStoragePlan?.textBlobPaths.has("src/lib/key.ts")).toBe(true);
    expect(review.textStoragePlan?.nulPreservedPaths?.has("src/lib/key.ts")).toBe(
      true,
    );
    const plannedFile = review.files[0]!;
    if (!("read" in plannedFile)) throw Error("expected utf8-blob reader");
    const readBytes = await plannedFile.read();
    expect(sha256(readBytes)).toBe(originalSha);

    // Live Preview receives the exact blob reference & reads back identical bytes.
    const store = makeMemoryBlobStore();
    await store.putImmutable({
      digest: originalSha,
      content: original,
      mimeType: "text/typescript",
    });
    const previewInput = themePreviewWorkspaceInput(
      [
        {
          id: "f-nul",
          storefrontId: "sf-1",
          themeId: "th-1",
          path: "src/lib/key.ts",
          encoding: "utf8-blob",
          blobDigest: originalSha,
          sizeBytes: original.byteLength,
          mimeType: "text/typescript",
          isEntry: false,
          version: 1,
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
      async (d) => {
        const b = await store.getImmutable(d);
        if (!b) throw new Error("missing");
        return b;
      },
    );
    const previewEntry = previewInput.files[0]!;
    expect("binary" in previewEntry).toBe(true);
    if ("binary" in previewEntry) {
      const previewBytes = await previewInput.loadBinary(
        previewEntry.binary,
        previewEntry.path,
      );
      expect(sha256(previewBytes)).toBe(originalSha);
    }
  });
});

describe("revision externalAssets commit & GC dry-run protection", () => {
  it("preserves externalAssets in manifest and protects their digests during dry-run GC", async () => {
    const store = makeMemoryBlobStore();
    const assetDigest = sha256("external-asset-bytes");
    const rev1 = await persistThemeSourceRevisionBlobs(
      [
        {
          id: "f1",
          storefrontId: "sf-1",
          themeId: "th-1",
          path: "src/pages/index.astro",
          content: "<h1>Hello</h1>",
          mimeType: "text/plain",
          isEntry: true,
          version: 1,
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
      store,
      {
        externalAssets: [
          {
            requestUrl: "https://images.unsplash.com/photo-demo",
            finalUrl: "https://images.unsplash.com/photo-demo",
            kind: "image",
            digest: assetDigest,
            sizeBytes: 512,
            mimeType: "image/jpeg",
            acquiredAt: "2026-12-29T00:00:00.000Z",
            origin: "https://images.unsplash.com",
          },
        ],
      },
    );
    expect(rev1.externalAssets?.[0]?.digest).toBe(assetDigest);

    const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    const oldUploaded = new Date(nowMs - 72 * 60 * 60 * 1000);
    const report = await planUnreferencedThemeSourceBlobCleanup({
      nowMs,
      d1: {
        prepare(query: string) {
          return {
            async all<T>() {
              if (query.includes("FROM storefront_theme_revisions")) {
                return { results: [{ sourceManifest: JSON.stringify(rev1) }] as T[] };
              }
              return { results: [] as T[] };
            },
          };
        },
      },
      bucket: {
        async list() {
          return {
            objects: [
              { key: `theme-source/${assetDigest}`, size: 512, uploaded: oldUploaded },
            ],
            truncated: false,
          };
        },
      },
    });
    expect(report.dryRun).toBe(true);
    expect(report.referencedObjectCount).toBe(1);
    expect(report.unreferencedCandidates).toHaveLength(0);
  });
});
