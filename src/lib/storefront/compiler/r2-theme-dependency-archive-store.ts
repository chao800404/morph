import type {
  ThemeDependencyArchiveManifest,
  ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";

/**
 * Installed dependency sets in R2, by `installKey`
 * (sandbox-toolchain.ts, `installThemeDependencies`).
 *
 * `theme-deps/v1/<installKey>/part-00000…` are the archive's parts and
 * `manifest.json`, written last, records them. An object is never
 * overwritten with different content: a key names one lockfile on one
 * toolchain under one install policy, so two writers write the same set, and
 * a reader checks every part against the manifest it read.
 */
type DependencyArchiveBucket = {
  get(key: string): Promise<{
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
  } | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string): Promise<unknown>;
};

const PREFIX = "theme-deps/v1";
const KEY = /^[0-9a-f]{64}$/;

const partKey = (installKey: string, index: number) =>
  `${PREFIX}/${installKey}/part-${String(index).padStart(5, "0")}`;

function assertKey(installKey: string): void {
  if (!KEY.test(installKey)) {
    throw new Error("THEME_DEPS_KEY_INVALID: not an install key.");
  }
}

export function r2ThemeDependencyArchiveStore(
  bucket: unknown,
): ThemeDependencyArchiveStore {
  const r2 = bucket as DependencyArchiveBucket;
  return {
    async readManifest(installKey) {
      assertKey(installKey);
      const object = await r2.get(`${PREFIX}/${installKey}/manifest.json`);
      if (!object) return null;
      try {
        const parsed = JSON.parse(await object.text()) as ThemeDependencyArchiveManifest;
        return parsed && Array.isArray(parsed.parts) ? parsed : null;
      } catch {
        return null;
      }
    },
    async readPart(installKey, index) {
      assertKey(installKey);
      const object = await r2.get(partKey(installKey, index));
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    async writePart(installKey, index, bytes) {
      assertKey(installKey);
      await r2.put(partKey(installKey, index), bytes);
    },
    async writeManifest(installKey, manifest) {
      assertKey(installKey);
      await r2.put(
        `${PREFIX}/${installKey}/manifest.json`,
        JSON.stringify(manifest),
      );
    },
  };
}
