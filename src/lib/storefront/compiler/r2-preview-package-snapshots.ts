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
 *
 * `…/<image>/sites/<container>.json` is the same for one preview alone, by
 * the id of its container object: those packages, and beside them the site's
 * files and its Vite cache (`PREVIEW_KEPT_SITE`). `<container>.plan.json` is
 * what its last cold start read, for the next snapshot to hold. The cache was
 * written beside running Theme code, so it is never in the packages' own
 * snapshot, which other previews start from.
 */
export type PreviewPackageSnapshot = Readonly<{
  format: 1;
  id: string;
  sizeBytes: number;
  archiveSha256: string;
  createdAt: string;
}>;

export type PreviewSiteSnapshot = PreviewPackageSnapshot &
  Readonly<{
    installKey: string;
    /** The digests of the files it holds. */
    files: readonly string[];
    /** Which save of the Vite cache it holds, if any. */
    viteCacheAttempt: string | null;
  }>;

/** What a cold start of one preview reads from storage. */
export type PreviewSitePlan = Readonly<{
  format: 1;
  installKey: string;
  files: readonly Readonly<{
    key: string;
    sizeBytes: number;
    sha256: string;
  }>[];
  viteCache: Readonly<{ scope: string; key: string }> | null;
}>;

/**
 * Where a preview's snapshot holds them: each file under its digest, checked
 * when it was read, and the unpacked cache under the save it is of.
 */
export const PREVIEW_KEPT_SITE = {
  files: "/opt/morph-site/files",
  viteCache: "/opt/morph-site/vite",
} as const;

type SnapshotBucket = {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

const SHA256 = /^[0-9a-f]{64}$/;
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

async function imagePrefix(image: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(image),
  );
  const name = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `theme-snapshots/v1/${name}`;
}

async function recordKey(image: string, installKey: string): Promise<string> {
  if (!SHA256.test(installKey)) throw new Error("THEME_DEPS_KEY_INVALID");
  return `${await imagePrefix(image)}/${installKey}.json`;
}

async function siteKey(
  image: string,
  container: string,
  kind: "json" | "plan.json",
): Promise<string> {
  if (!CONTAINER.test(container)) throw new Error("PREVIEW_CONTAINER_INVALID");
  return `${await imagePrefix(image)}/sites/${container}.${kind}`;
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

function parseSite(text: string): PreviewSiteSnapshot | null {
  const record = parseRecord(text) as Partial<PreviewSiteSnapshot> | null;
  return record &&
    SHA256.test(record.installKey ?? "") &&
    Array.isArray(record.files) &&
    (record.viteCacheAttempt === null ||
      typeof record.viteCacheAttempt === "string")
    ? (record as PreviewSiteSnapshot)
    : null;
}

export function r2PreviewSiteSnapshots(bucket: unknown, image: string) {
  const r2 = bucket as SnapshotBucket;
  return {
    async read(container: string): Promise<PreviewSiteSnapshot | null> {
      const object = await r2.get(await siteKey(image, container, "json"));
      return object ? parseSite(await object.text()) : null;
    },
    async write(container: string, record: PreviewSiteSnapshot): Promise<void> {
      await r2.put(
        await siteKey(image, container, "json"),
        JSON.stringify(record),
      );
    },
    async forget(container: string): Promise<void> {
      await r2.delete(await siteKey(image, container, "json"));
    },
    async readPlan(container: string): Promise<PreviewSitePlan | null> {
      const object = await r2.get(await siteKey(image, container, "plan.json"));
      if (!object) return null;
      const plan = JSON.parse(await object.text()) as PreviewSitePlan;
      return plan.format === 1 ? plan : null;
    },
    async writePlan(container: string, plan: PreviewSitePlan): Promise<void> {
      await r2.put(
        await siteKey(image, container, "plan.json"),
        JSON.stringify(plan),
      );
    },
  };
}
