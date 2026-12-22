/**
 * Which container snapshot holds which installed packages, in R2.
 *
 * A Live Preview container that starts from one has its Theme's packages in
 * place already. The snapshot is a shortcut and never the only copy: the
 * packages' archive stays what they are restored from
 * (r2-theme-dependency-archive-store.ts), and any doubt about a record here
 * is a start without it.
 *
 * `theme-snapshots/v1/<image>/<installKey>.json`: a snapshot can only start
 * on the image it was taken on, so the image is part of the key. The record
 * names the archive the packages were restored from; one that names another
 * archive than the store's is not used, and is replaced.
 */
export type PreviewPackageSnapshot = Readonly<{
  format: 1;
  id: string;
  sizeBytes: number;
  archiveSha256: string;
  createdAt: string;
}>;

type SnapshotBucket = {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

const SHA256 = /^[0-9a-f]{64}$/;

async function recordKey(image: string, installKey: string): Promise<string> {
  if (!SHA256.test(installKey)) throw new Error("THEME_DEPS_KEY_INVALID");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(image),
  );
  const name = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `theme-snapshots/v1/${name}/${installKey}.json`;
}

function parseRecord(text: string): PreviewPackageSnapshot | null {
  try {
    const record = JSON.parse(text) as Partial<PreviewPackageSnapshot> | null;
    return record?.format === 1 &&
      typeof record.id === "string" &&
      record.id !== "" &&
      SHA256.test(record.archiveSha256 ?? "")
      ? (record as PreviewPackageSnapshot)
      : null;
  } catch {
    return null;
  }
}

export function r2PreviewPackageSnapshots(bucket: unknown, image: string) {
  const r2 = bucket as SnapshotBucket;
  return {
    async read(installKey: string): Promise<PreviewPackageSnapshot | null> {
      const object = await r2.get(await recordKey(image, installKey));
      return object ? parseRecord(await object.text()) : null;
    },
    async write(
      installKey: string,
      record: PreviewPackageSnapshot,
    ): Promise<void> {
      await r2.put(await recordKey(image, installKey), JSON.stringify(record));
    },
    /** A snapshot that did not start: expired, deleted, or never whole. */
    async forget(installKey: string): Promise<void> {
      await r2.delete(await recordKey(image, installKey));
    },
  };
}
