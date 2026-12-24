// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { r2ThemeDependencyArchiveStore } from "./r2-theme-dependency-archive-store";
import type { ThemeDependencyArchiveManifest } from "./sandbox-toolchain";

/**
 * Where the R2 store puts an installed set's archive, that a manifest is
 * written once, and that one which fails its check can be replaced, by the
 * version of it that was checked. The conditions themselves are R2's
 * (r2-theme-dependency-archive-store.integration.test.ts runs them on a real
 * bucket).
 */
const KEY = "a".repeat(64);
const ATTEMPT_1 = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_2 = "22222222-2222-4222-8222-222222222222";
const MANIFEST_KEY = `theme-deps/v1/${KEY}/manifest.json`;

type Condition = { etagDoesNotMatch?: string; etagMatches?: string };

/** A bucket that honours `onlyIf` on a put and gives every write an etag. */
function bucket() {
  const objects = new Map<string, { value: Uint8Array | string; etag: string }>();
  const puts: { key: string; onlyIf?: Condition }[] = [];
  let written = 0;
  return {
    objects,
    puts,
    seed(key: string, value: Uint8Array | string) {
      written += 1;
      const etag = `etag-${written}`;
      objects.set(key, { value, etag });
      return etag;
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async get(key: string) {
      const object = objects.get(key);
      if (object === undefined) return null;
      const bytes =
        typeof object.value === "string"
          ? new TextEncoder().encode(object.value)
          : object.value;
      return {
        etag: object.etag,
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        text: async () => new TextDecoder().decode(bytes),
      };
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: { onlyIf?: Condition },
    ) {
      puts.push({ key, ...(options?.onlyIf ? { onlyIf: options.onlyIf } : {}) });
      const standing = objects.get(key);
      const onlyIf = options?.onlyIf;
      if (onlyIf?.etagDoesNotMatch === "*" && standing) return null;
      if (onlyIf?.etagMatches !== undefined && standing?.etag !== onlyIf.etagMatches) {
        return null;
      }
      written += 1;
      const etag = `etag-${written}`;
      objects.set(key, {
        value: value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        etag,
      });
      return { key, etag };
    },
  };
}

const manifest = (attempt: string, digit: string): ThemeDependencyArchiveManifest => ({
  format: 1,
  installKey: KEY,
  attempt,
  sha256: digit.repeat(64),
  sizeBytes: 3,
  parts: [{ sha256: digit.repeat(64), sizeBytes: 3 }],
});

describe("who installs a lockfile now", () => {
  afterEach(() => vi.useRealTimers());

  it("is one at a time, as long as it goes on saying so", async () => {
    vi.useFakeTimers();
    const r2 = bucket();
    const store = r2ThemeDependencyArchiveStore(r2);
    expect(await store.claimInstall!(KEY, "build")).toBe(true);
    vi.advanceTimersByTime(50_000);
    expect(await store.claimInstall!(KEY, "ahead")).toBe(false);
    expect(await store.claimInstall!(KEY, "build")).toBe(true);
    vi.advanceTimersByTime(50_000);
    expect(await store.claimInstall!(KEY, "ahead")).toBe(false);
    // It died without a word.
    vi.advanceTimersByTime(10_000);
    expect(await store.claimInstall!(KEY, "ahead")).toBe(true);
    // Back late, it neither renews nor ends the other's.
    expect(await store.claimInstall!(KEY, "build")).toBe(false);
    await store.releaseInstall!(KEY, "build");
    expect(await store.claimInstall!(KEY, "build")).toBe(false);
    await store.releaseInstall!(KEY, "ahead");
    expect(r2.objects.size).toBe(0);
  });

  it("is a build, over an install that yields to it, and never the other way round", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket());
    expect(await store.claimInstall!(KEY, "ahead", true)).toBe(true);
    // Two that yield do not yield to each other.
    expect(await store.claimInstall!(KEY, "ahead again", true)).toBe(false);
    expect(await store.claimInstall!(KEY, "build")).toBe(true);
    expect(await store.claimInstall!(KEY, "ahead", true)).toBe(false);
    expect(await store.claimInstall!(KEY, "ahead")).toBe(false);
    expect(await store.claimInstall!(KEY, "another build")).toBe(false);
  });

  it("yields no more once it says so", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket());
    expect(await store.claimInstall!(KEY, "ahead", true)).toBe(true);
    // Said while its own renewal is on the way: one write loses, not the claim.
    expect(
      await Promise.all([
        store.claimInstall!(KEY, "ahead"),
        store.claimInstall!(KEY, "ahead"),
      ]),
    ).toEqual([true, true]);
    expect(await store.claimInstall!(KEY, "build")).toBe(false);
  });

  it("is the one R2 wrote, of two that asked at once", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket());
    const answers = await Promise.all([
      store.claimInstall!(KEY, "one"),
      store.claimInstall!(KEY, "two"),
    ]);
    expect(answers.filter(Boolean)).toHaveLength(1);
  });
});

describe("the R2 dependency archive store", () => {
  it("keeps each attempt's parts under the attempt, so two writers never share a key", async () => {
    const r2 = bucket();
    const store = r2ThemeDependencyArchiveStore(r2);
    await store.writePart(KEY, ATTEMPT_1, 0, new Uint8Array([1, 1, 1]));
    await store.writePart(KEY, ATTEMPT_2, 0, new Uint8Array([2, 2, 2]));
    expect([...r2.objects.keys()].sort()).toEqual([
      `theme-deps/v1/${KEY}/${ATTEMPT_1}/part-00000`,
      `theme-deps/v1/${KEY}/${ATTEMPT_2}/part-00000`,
    ]);
    expect(await store.readPart(KEY, 0, ATTEMPT_1)).toEqual(new Uint8Array([1, 1, 1]));
    expect(await store.readPart(KEY, 0, ATTEMPT_2)).toEqual(new Uint8Array([2, 2, 2]));
  });

  it("writes a manifest only where none is stored, and answers the one that stands with its etag", async () => {
    const r2 = bucket();
    const store = r2ThemeDependencyArchiveStore(r2);
    const first = manifest(ATTEMPT_1, "1");
    const second = manifest(ATTEMPT_2, "2");
    const written = await store.writeManifest(KEY, first);
    expect(written.manifest).toEqual(first);
    expect(written.etag).toBe(r2.objects.get(MANIFEST_KEY)!.etag);
    // The second writer is told of the first, and nothing is overwritten.
    expect(await store.writeManifest(KEY, second)).toEqual(written);
    expect(await store.readManifest(KEY)).toEqual(written);
    expect(r2.puts.filter((put) => put.key === MANIFEST_KEY)).toEqual([
      { key: MANIFEST_KEY, onlyIf: { etagDoesNotMatch: "*" } },
      { key: MANIFEST_KEY, onlyIf: { etagDoesNotMatch: "*" } },
    ]);
  });

  it("answers a stored manifest it cannot read as stored and unreadable, never as absent", async () => {
    const r2 = bucket();
    const etag = r2.seed(MANIFEST_KEY, "not json");
    const store = r2ThemeDependencyArchiveStore(r2);
    expect(await store.readManifest(KEY)).toEqual({ etag, manifest: null });
    // Not written over by a writer that only writes where none is stored.
    expect(await store.writeManifest(KEY, manifest(ATTEMPT_1, "1"))).toEqual({
      etag,
      manifest: null,
    });
  });

  it("replaces the manifest that was checked, by its etag, and no other", async () => {
    const r2 = bucket();
    const bad = r2.seed(MANIFEST_KEY, "not json");
    const store = r2ThemeDependencyArchiveStore(r2);
    const first = manifest(ATTEMPT_1, "1");
    const replaced = await store.writeManifest(KEY, first, { etag: bad });
    expect(replaced.manifest).toEqual(first);
    expect(replaced.etag).not.toBe(bad);
    expect(r2.puts.at(-1)).toEqual({ key: MANIFEST_KEY, onlyIf: { etagMatches: bad } });
    // A second writer that checked the same bad manifest loses: it is told
    // of the one that stands now.
    expect(
      await store.writeManifest(KEY, manifest(ATTEMPT_2, "2"), { etag: bad }),
    ).toEqual(replaced);
    expect((await store.readManifest(KEY))?.manifest).toEqual(first);
  });

  it("fails when its manifest was not written and none stands in its place", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket());
    await expect(
      store.writeManifest(KEY, manifest(ATTEMPT_1, "1"), { etag: "gone" }),
    ).rejects.toThrow(/manifest/);
  });

  it("reads the parts of an archive stored before attempts, directly under the key", async () => {
    const r2 = bucket();
    r2.seed(`theme-deps/v1/${KEY}/part-00000`, new Uint8Array([9]));
    const store = r2ThemeDependencyArchiveStore(r2);
    expect(await store.readPart(KEY, 0)).toEqual(new Uint8Array([9]));
    expect(await store.readPart(KEY, 0, ATTEMPT_1)).toBeNull();
  });

  it("refuses a key or an attempt that is not one Morph made", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket());
    await expect(store.readManifest("../x")).rejects.toThrow(/THEME_DEPS_KEY_INVALID/);
    await expect(
      store.writePart(KEY, "../../other", 0, new Uint8Array([1])),
    ).rejects.toThrow(/THEME_DEPS_KEY_INVALID/);
    await expect(store.readPart(KEY, 0, "x/y")).rejects.toThrow(/THEME_DEPS_KEY_INVALID/);
  });
});
