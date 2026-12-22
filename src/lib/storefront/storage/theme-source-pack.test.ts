// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { R2BucketLike } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import {
  calculateThemeSourceSha256,
  CloudflareR2ThemeSourceBlobStore,
  sourceBlobKey,
  themeSourcePackKey,
} from "./cloudflare-r2-theme-source-blob-store";
import { materializeR2SourceRevision } from "./d1-theme-storage";
import {
  decodeSourcePack,
  encodeSourcePack,
  SOURCE_PACK_MAX_BYTES,
} from "./theme-source-pack";

type Revision = Parameters<typeof materializeR2SourceRevision>[0];

const scope = { storefrontId: "store-1", themeId: "theme-1" };
const packKey = themeSourcePackKey(scope);
const encode = (text: string) => new TextEncoder().encode(text);

function bucketWith(objects: Map<string, Uint8Array>) {
  const gets: string[] = [];
  const bucket = {
    async get(key: string) {
      gets.push(key);
      const bytes = objects.get(key);
      return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
    },
    put: vi.fn(async (key: string, value: Uint8Array) => {
      objects.set(key, value.slice());
      return {};
    }),
    async head(key: string) {
      return objects.has(key) ? {} : null;
    },
  } as unknown as R2BucketLike;
  return { bucket, gets };
}

/** A revision of `texts`, every file stored as its own blob. */
function revisionOf(
  texts: Record<string, string>,
  objects: Map<string, Uint8Array>,
): Revision {
  const files = Object.entries(texts).map(([path, text]) => {
    const bytes = encode(text);
    const digest = calculateThemeSourceSha256(bytes);
    objects.set(sourceBlobKey(digest), bytes);
    return {
      path,
      digest,
      sizeBytes: bytes.byteLength,
      mimeType: "text/typescript",
      isEntry: false,
    };
  });
  return {
    id: "rev-1",
    ...scope,
    snapshot: [],
    sourceManifest: { version: 1, algorithm: "sha256", files },
  } as unknown as Revision;
}

const texts = (count: number, changed: Record<number, string> = {}) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `src/f${String(i).padStart(3, "0")}.ts`,
      changed[i] ?? `export const n = ${i};`,
    ]),
  );
const contents = (revision: Revision) =>
  Object.fromEntries(
    revision.snapshot.map((file) => [
      file.path,
      (file as { content?: string }).content,
    ]),
  );
const load = (
  revision: Revision,
  bucket: R2BucketLike,
  needed?: (path: string) => boolean,
) =>
  materializeR2SourceRevision(
    revision,
    new CloudflareR2ThemeSourceBlobStore(bucket),
    "reference",
    needed,
  );

describe("a Theme's source pack", () => {
  it("round-trips its files, empty ones and any byte included", () => {
    const files = new Map([
      ["a", encode("héllo\n")],
      ["b", new Uint8Array(0)],
      ["c", new Uint8Array([0, 255, 10])],
    ]);
    const decoded = decodeSourcePack(encodeSourcePack(files)!);
    expect([...decoded].map(([k, v]) => [k, [...v]])).toEqual(
      [...files].map(([k, v]) => [k, [...v]]),
    );
  });

  it("reads anything that is not a whole pack as empty", () => {
    const pack = encodeSourcePack(new Map([["a", encode("text")]]))!;
    for (const broken of [
      new Uint8Array(0),
      encode("not a pack at all"),
      pack.subarray(0, pack.byteLength - 1),
      pack.subarray(0, 10),
    ]) {
      expect(decodeSourcePack(broken).size).toBe(0);
    }
  });

  it("is not made from more than it may hold", () => {
    expect(
      encodeSourcePack(new Map([["a", new Uint8Array(SOURCE_PACK_MAX_BYTES)]])),
    ).toBeNull();
  });
});

describe("loading a revision", () => {
  it("takes one read once an earlier load has left a pack", async () => {
    const objects = new Map<string, Uint8Array>();
    const revision = revisionOf(texts(40), objects);
    const { bucket, gets } = bucketWith(objects);

    expect(contents(await load(revision, bucket))).toEqual(texts(40));
    expect(gets.filter((key) => key !== packKey)).toHaveLength(40);

    gets.length = 0;
    expect(contents(await load(revision, bucket))).toEqual(texts(40));
    expect(gets).toEqual([packKey]);
  });

  it("reads only the changed files of the next revision, and keeps the pack", async () => {
    const objects = new Map<string, Uint8Array>();
    const { bucket, gets } = bucketWith(objects);
    await load(revisionOf(texts(40), objects), bucket);
    vi.mocked(bucket.put).mockClear();
    gets.length = 0;

    const next = texts(40, { 7: "export const n = 'new';" });
    expect(contents(await load(revisionOf(next, objects), bucket))).toEqual(next);
    expect(gets).toHaveLength(2);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("replaces a pack that has fallen behind", async () => {
    const objects = new Map<string, Uint8Array>();
    const { bucket, gets } = bucketWith(objects);
    await load(revisionOf(texts(40), objects), bucket);
    const changed = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [i, `export const m = ${i};`]),
    );
    const revision = revisionOf(texts(40, changed), objects);
    await load(revision, bucket);
    gets.length = 0;
    await load(revision, bucket);
    expect(gets).toEqual([packKey]);
  });

  it("takes nothing from the pack that does not hash to what the revision names", async () => {
    const objects = new Map<string, Uint8Array>();
    const revision = revisionOf(texts(40), objects);
    const { bucket, gets } = bucketWith(objects);
    const digests = (
      revision.sourceManifest as { files: { digest: string }[] }
    ).files.map((file) => file.digest);
    objects.set(
      packKey,
      encodeSourcePack(new Map(digests.map((d) => [d, encode("tampered")])))!,
    );
    expect(contents(await load(revision, bucket))).toEqual(texts(40));
    expect(gets.filter((key) => key !== packKey)).toHaveLength(40);
  });

  it("still refuses a revision whose blob is missing", async () => {
    const objects = new Map<string, Uint8Array>();
    const revision = revisionOf(texts(40), objects);
    const [first] = (revision.sourceManifest as { files: { digest: string }[] })
      .files;
    objects.delete(sourceBlobKey(first!.digest));
    await expect(load(revision, bucketWith(objects).bucket)).rejects.toThrow(
      "SOURCE_BLOB_NOT_FOUND",
    );
  });

  it("loads all the same when the pack can be neither read nor written", async () => {
    const objects = new Map<string, Uint8Array>();
    const revision = revisionOf(texts(40), objects);
    const { bucket } = bucketWith(objects);
    const get = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      if (key === packKey) throw new Error("R2 is unwell");
      return get(key);
    };
    bucket.put = async () => {
      throw new Error("R2 is unwell");
    };
    expect(contents(await load(revision, bucket))).toEqual(texts(40));
  });

  it("never makes a pack of part of a revision", async () => {
    const objects = new Map<string, Uint8Array>();
    const revision = revisionOf(texts(40), objects);
    const { bucket } = bucketWith(objects);
    await load(revision, bucket, (path) => path < "src/f030");
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("asks for no pack when only a few files are wanted", async () => {
    const objects = new Map<string, Uint8Array>();
    const { bucket, gets } = bucketWith(objects);
    await load(revisionOf(texts(5), objects), bucket);
    expect(gets).toHaveLength(5);
    expect(bucket.put).not.toHaveBeenCalled();
  });
});
