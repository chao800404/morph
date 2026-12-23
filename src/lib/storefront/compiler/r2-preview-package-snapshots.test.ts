// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  r2PreviewPackageSnapshots,
  r2PreviewSiteSnapshots,
} from "./r2-preview-package-snapshots";

const KEY = "a".repeat(64);
const RECORD = {
  format: 1 as const,
  id: "snapshot-1",
  sizeBytes: 10,
  archiveSha256: "b".repeat(64),
  createdAt: "2026-12-23T00:00:00.000Z",
};

function bucket() {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => {
      const value = values.get(key);
      return value === undefined ? null : { text: async () => value };
    },
    put: async (key: string, value: string) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  };
}

describe("the record of which snapshot holds which packages", () => {
  it("is read back for the image it was written for, and no other", async () => {
    const store = bucket();
    const one = r2PreviewPackageSnapshots(store, "image-1");
    await one.write(KEY, RECORD);
    expect(await one.read(KEY)).toEqual(RECORD);
    // A snapshot starts only on the image it was taken on.
    expect(
      await r2PreviewPackageSnapshots(store, "image-2").read(KEY),
    ).toBeNull();
    await one.forget(KEY);
    expect(await one.read(KEY)).toBeNull();
  });

  it("is no record when it is not whole", async () => {
    const store = bucket();
    const records = r2PreviewPackageSnapshots(store, "image-1");
    await records.write(KEY, RECORD);
    const [key] = store.values.keys();
    for (const value of [
      "",
      "null",
      "{",
      JSON.stringify({ ...RECORD, format: 2 }),
      JSON.stringify({ ...RECORD, id: "" }),
      JSON.stringify({ ...RECORD, archiveSha256: "x" }),
    ]) {
      store.values.set(key!, value);
      expect(await records.read(KEY)).toBeNull();
    }
  });

  it("takes no key that is not an install key", async () => {
    const records = r2PreviewPackageSnapshots(bucket(), "image-1");
    await expect(records.read("../x")).rejects.toThrow(
      "THEME_DEPS_KEY_INVALID",
    );
  });
});

describe("the record of one preview's own snapshot", () => {
  const SITE = {
    ...RECORD,
    installKey: KEY,
    files: ["c".repeat(64)],
    viteCacheAttempt: null,
  };

  it("is that preview's and that image's alone, beside the packages'", async () => {
    const store = bucket();
    const sites = r2PreviewSiteSnapshots(store, "image-1");
    await sites.write("one", SITE);
    expect(await sites.read("one")).toEqual(SITE);
    expect(await sites.read("two")).toBeNull();
    expect(
      await r2PreviewSiteSnapshots(store, "image-2").read("one"),
    ).toBeNull();
    expect(
      await r2PreviewPackageSnapshots(store, "image-1").read(KEY),
    ).toBeNull();
    await sites.forget("one");
    expect(await sites.read("one")).toBeNull();
  });

  it("is no record when it does not say what it holds", async () => {
    const store = bucket();
    const sites = r2PreviewSiteSnapshots(store, "image-1");
    await sites.write("one", SITE);
    const [key] = store.values.keys();
    for (const part of [
      { installKey: undefined },
      { files: undefined },
      { viteCacheAttempt: undefined },
      { archiveSha256: "x" },
    ]) {
      store.values.set(key!, JSON.stringify({ ...SITE, ...part }));
      expect(await sites.read("one")).toBeNull();
    }
    await expect(sites.read("../one")).rejects.toThrow();
  });
});
