/**
 * Vite's dependency caches of Live Previews in R2 (preview-vite-cache.ts).
 *
 * `theme-preview-cache/v1/<preview>/<key>/<attempt>/part-00000…` are one
 * save's parts; `…/<key>/manifest.json`, written last, names the attempt.
 * One Durable Object, the preview's own, writes under `<preview>/`, one save
 * at a time, so a save may clear what it replaces: the two newest keys stay.
 * A reader that loses a part to that starts without a cache, as before.
 */

export type PreviewViteCacheManifest = Readonly<{
  format: 1;
  attempt: string;
  sizeBytes: number;
  parts: readonly Readonly<{ sha256: string; sizeBytes: number }>[];
}>;

export type PreviewViteCacheReader = Readonly<{
  read(scope: string, key: string): Promise<PreviewViteCacheManifest | null>;
  partKey(
    scope: string,
    key: string,
    manifest: Pick<PreviewViteCacheManifest, "attempt">,
    index: number,
  ): string;
}>;

export type PreviewViteCacheStore = PreviewViteCacheReader &
  Readonly<{
    writePart(objectKey: string, bytes: Uint8Array): Promise<void>;
    writeManifest(
      scope: string,
      key: string,
      manifest: PreviewViteCacheManifest,
    ): Promise<void>;
    /** Removes everything of this preview but its newest keys' own objects. */
    prune(scope: string): Promise<void>;
  }>;

type CacheBucket = {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: Uint8Array | string): Promise<unknown>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: readonly Readonly<{ key: string; uploaded: Date }>[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string[]): Promise<unknown>;
};

const PREFIX = "theme-preview-cache/v1";
const KEPT_KEYS = 2;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ATTEMPT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_PARTS = 200;

function isManifest(value: unknown): value is PreviewViteCacheManifest {
  const manifest = value as PreviewViteCacheManifest | null;
  return (
    manifest?.format === 1 &&
    ATTEMPT.test(manifest.attempt) &&
    Array.isArray(manifest.parts) &&
    manifest.parts.length > 0 &&
    manifest.parts.length <= MAX_PARTS &&
    manifest.parts.every(
      (part) =>
        HEX64.test(part?.sha256) && Number.isSafeInteger(part?.sizeBytes),
    )
  );
}

export function r2PreviewViteCacheStore(
  bucket: unknown,
): PreviewViteCacheStore {
  const r2 = bucket as CacheBucket;
  const directory = (scope: string, key?: string) => {
    if (!SCOPE.test(scope) || (key !== undefined && !HEX64.test(key))) {
      throw new Error("PREVIEW_CACHE_KEY_INVALID");
    }
    return key === undefined
      ? `${PREFIX}/${scope}/`
      : `${PREFIX}/${scope}/${key}/`;
  };
  const read = async (scope: string, key: string) => {
    const object = await r2.get(`${directory(scope, key)}manifest.json`);
    if (!object) return null;
    try {
      const parsed: unknown = JSON.parse(await object.text());
      return isManifest(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  return {
    read,
    partKey: (scope, key, { attempt }, index) =>
      `${directory(scope, key)}${attempt}/part-${String(index).padStart(5, "0")}`,
    async writePart(objectKey, bytes) {
      await r2.put(objectKey, bytes);
    },
    async writeManifest(scope, key, manifest) {
      await r2.put(
        `${directory(scope, key)}manifest.json`,
        JSON.stringify(manifest),
      );
    },
    async prune(scope) {
      const own = directory(scope);
      const listed: { key: string; uploaded: Date }[] = [];
      let cursor: string | undefined;
      do {
        const page = await r2.list({
          prefix: own,
          ...(cursor ? { cursor } : {}),
        });
        listed.push(...page.objects);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      const kept: string[] = [];
      const newest = listed
        .filter(({ key }) => key.endsWith("/manifest.json"))
        .sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())
        .slice(0, KEPT_KEYS);
      for (const { key: manifestKey } of newest) {
        const key = manifestKey.slice(own.length).split("/")[0]!;
        const manifest = await read(scope, key);
        kept.push(manifestKey);
        if (manifest) kept.push(`${own}${key}/${manifest.attempt}/`);
      }
      const gone = listed
        .map(({ key }) => key)
        .filter((key) => !kept.some((keep) => key.startsWith(keep)));
      for (let from = 0; from < gone.length; from += 1000) {
        await r2.delete(gone.slice(from, from + 1000));
      }
    },
  };
}
