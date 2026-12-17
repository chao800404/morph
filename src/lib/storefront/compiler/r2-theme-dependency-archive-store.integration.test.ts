// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { r2ThemeDependencyArchiveStore } from "./r2-theme-dependency-archive-store";
import type { ThemeDependencyArchiveManifest } from "./sandbox-toolchain";

/**
 * The store against a real R2 bucket (workerd's, through Miniflare): the
 * conditions the store's one-manifest rule rests on are R2's own, and a fake
 * bucket can only repeat what its author believed of them.
 */
const KEY = "b".repeat(64);
const OLD_KEY = "c".repeat(64);
const ATTEMPT_1 = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_2 = "22222222-2222-4222-8222-222222222222";

let bucket: R2Bucket;
let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "theme-deps-r2-"));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "theme-deps-r2-test",
      compatibility_date: "2025-09-02",
      r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "theme-deps-r2" }],
    }),
  );
  proxy = await getPlatformProxy({
    configPath: join(dir, "wrangler.json"),
    persist: { path: join(dir, "state") },
  });
  bucket = (proxy.env as { R2_BUCKET: R2Bucket }).R2_BUCKET;
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const manifest = (attempt: string, digit: string): ThemeDependencyArchiveManifest => ({
  format: 1,
  installKey: KEY,
  attempt,
  sha256: digit.repeat(64),
  sizeBytes: 3,
  parts: [{ sha256: digit.repeat(64), sizeBytes: 3 }],
});

describe("the dependency archive store on a real R2 bucket", () => {
  it("puts a manifest where none is stored, and is answered null by R2 where one is", async () => {
    const path = `theme-deps/v1/${KEY}/manifest.json`;
    // R2 itself, as the store asks it.
    const absent = await bucket.put(path, "{}", {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    expect(absent).not.toBeNull();
    const existing = await bucket.put(path, "{}", {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    expect(existing).toBeNull();
    await bucket.delete(path);

    // And through the store: the first writer's manifest stands.
    const store = r2ThemeDependencyArchiveStore(bucket);
    const first = await store.writeManifest(KEY, manifest(ATTEMPT_1, "1"));
    expect(first.manifest).toEqual(manifest(ATTEMPT_1, "1"));
    expect(await store.writeManifest(KEY, manifest(ATTEMPT_2, "2"))).toEqual(first);
    expect(await store.readManifest(KEY)).toEqual(first);
  });

  it("replaces a manifest only by the etag it was read with", async () => {
    const store = r2ThemeDependencyArchiveStore(bucket);
    const standing = await store.readManifest(KEY);
    expect(standing?.manifest?.attempt).toBe(ATTEMPT_1);
    // A stale etag replaces nothing.
    expect(
      await store.writeManifest(KEY, manifest(ATTEMPT_2, "2"), {
        etag: "0".repeat(32),
      }),
    ).toEqual(standing);
    const replaced = await store.writeManifest(KEY, manifest(ATTEMPT_2, "2"), {
      etag: standing!.etag,
    });
    expect(replaced.manifest?.attempt).toBe(ATTEMPT_2);
    expect(replaced.etag).not.toBe(standing!.etag);
    expect(await store.readManifest(KEY)).toEqual(replaced);
  });

  it("reads an archive stored in the old layout: no attempt, parts directly under the key", async () => {
    const old = {
      format: 1,
      installKey: OLD_KEY,
      sha256: "3".repeat(64),
      sizeBytes: 3,
      parts: [{ sha256: "3".repeat(64), sizeBytes: 3 }],
    };
    await bucket.put(`theme-deps/v1/${OLD_KEY}/manifest.json`, JSON.stringify(old));
    await bucket.put(`theme-deps/v1/${OLD_KEY}/part-00000`, new Uint8Array([7, 8, 9]));
    const store = r2ThemeDependencyArchiveStore(bucket);
    const stored = await store.readManifest(OLD_KEY);
    expect(stored?.manifest).toEqual(old);
    expect(stored?.manifest?.attempt).toBeUndefined();
    expect(await store.readPart(OLD_KEY, 0, stored?.manifest?.attempt)).toEqual(
      new Uint8Array([7, 8, 9]),
    );
  });

  it("answers an unreadable manifest as stored, with the etag to replace it by", async () => {
    const key = "d".repeat(64);
    await bucket.put(`theme-deps/v1/${key}/manifest.json`, "not json");
    const store = r2ThemeDependencyArchiveStore(bucket);
    const stored = await store.readManifest(key);
    expect(stored?.manifest).toBeNull();
    const replaced = await store.writeManifest(
      key,
      { ...manifest(ATTEMPT_1, "1"), installKey: key },
      { etag: stored!.etag },
    );
    expect(replaced.manifest?.attempt).toBe(ATTEMPT_1);
  });
});
