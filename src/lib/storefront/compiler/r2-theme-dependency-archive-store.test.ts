// @vitest-environment node
import { describe, expect, it } from "vitest";
import { r2ThemeDependencyArchiveStore } from "./r2-theme-dependency-archive-store";
import type { ThemeDependencyArchiveManifest } from "./sandbox-toolchain";

/**
 * Where the R2 store puts an installed set's archive, and that a manifest is
 * written once: two builds of one lockfile can store at the same time, and
 * their archives are not the same bytes.
 */
const KEY = "a".repeat(64);
const ATTEMPT_1 = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_2 = "22222222-2222-4222-8222-222222222222";

/** A bucket that honours `onlyIf: { etagDoesNotMatch: "*" }`, as R2 does. */
function bucket() {
  const objects = new Map<string, Uint8Array | string>();
  const puts: { key: string; conditional: boolean }[] = [];
  return {
    objects,
    puts,
    async get(key: string) {
      const value = objects.get(key);
      if (value === undefined) return null;
      const bytes =
        typeof value === "string" ? new TextEncoder().encode(value) : value;
      return {
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        text: async () => new TextDecoder().decode(bytes),
      };
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: { onlyIf?: { etagDoesNotMatch?: string } },
    ) {
      const conditional = options?.onlyIf?.etagDoesNotMatch === "*";
      puts.push({ key, conditional });
      if (conditional && objects.has(key)) return null;
      objects.set(
        key,
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      );
      return { key };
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

  it("writes a manifest only where none is stored, and answers the one that stands", async () => {
    const r2 = bucket();
    const store = r2ThemeDependencyArchiveStore(r2);
    const first = manifest(ATTEMPT_1, "1");
    const second = manifest(ATTEMPT_2, "2");
    expect(await store.writeManifest(KEY, first)).toEqual(first);
    // The second writer is told of the first, and nothing is overwritten.
    expect(await store.writeManifest(KEY, second)).toEqual(first);
    expect(await store.readManifest(KEY)).toEqual(first);
    expect(r2.puts.filter((put) => put.key.endsWith("/manifest.json"))).toEqual([
      { key: `theme-deps/v1/${KEY}/manifest.json`, conditional: true },
      { key: `theme-deps/v1/${KEY}/manifest.json`, conditional: true },
    ]);
  });

  it("fails rather than answer a manifest it cannot read when its own was not written", async () => {
    const r2 = bucket();
    r2.objects.set(`theme-deps/v1/${KEY}/manifest.json`, "not json");
    const store = r2ThemeDependencyArchiveStore(r2);
    await expect(store.writeManifest(KEY, manifest(ATTEMPT_1, "1"))).rejects.toThrow(
      /manifest/,
    );
  });

  it("reads the parts of an archive stored before attempts, directly under the key", async () => {
    const r2 = bucket();
    r2.objects.set(`theme-deps/v1/${KEY}/part-00000`, new Uint8Array([9]));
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
