import {
  THEME_DEPENDENCY_ARCHIVE_ATTEMPT,
  THEME_INSTALL_CLAIM_TTL_MS,
  type ThemeDependencyArchiveManifest,
  type ThemeDependencyArchiveStore,
  type ThemeDependencyStoredManifest,
} from "./sandbox-toolchain";

/**
 * Installed dependency sets in R2, by `installKey`
 * (sandbox-toolchain.ts, `installThemeDependencies`).
 *
 * `theme-deps/v1/<installKey>/<attempt>/part-00000…` are one store attempt's
 * parts, and `theme-deps/v1/<installKey>/manifest.json`, written last,
 * records them and names the attempt.
 *
 * Two builds of one lockfile can store at once, and their archives are not
 * the same bytes. So a part's key holds the attempt's own id, which no other
 * writer has, and the manifest is put only where none exists
 * (`onlyIf: { etagDoesNotMatch: "*" }`): the first manifest stands, with the
 * parts it was written for, and a later writer is answered with it. Before
 * 2026-12-17 parts were written at `<installKey>/part-N` and the manifest
 * unconditionally, so one build's manifest could end over another's parts
 * and every restore of that key be refused. A manifest without an attempt is
 * of that time and still read from there. A reader checks every part
 * against the manifest it read. The parts of an attempt whose manifest did
 * not stand are left where they are; nothing reads them
 * (docs/astro-theme-plan.md 2.2.3 says what may clear them).
 *
 * A manifest that fails its check is replaced by the build that checked it,
 * with `onlyIf: { etagMatches }` of the version it read: R2 writes only if
 * that version still stands, so a manifest another build already replaced is
 * never written over. Both conditions are run on a real bucket in
 * r2-theme-dependency-archive-store.integration.test.ts.
 *
 * `theme-deps/v1/<installKey>/installing` is who installs the key now and
 * when it last said so. It is not part of an archive: it keeps two containers
 * from installing one lockfile side by side, and goes when the install ends.
 */
type DependencyArchiveBucket = {
  get(key: string): Promise<{
    etag: string;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
  } | null>;
  /** R2 answers null when `onlyIf` does not hold. */
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: { onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string } },
  ): Promise<{ etag: string } | null>;
  delete(key: string): Promise<unknown>;
};

const PREFIX = "theme-deps/v1";
const KEY = /^[0-9a-f]{64}$/;

const partKey = (installKey: string, index: number, attempt?: string) =>
  `${PREFIX}/${installKey}/${attempt ? `${attempt}/` : ""}part-${String(index).padStart(5, "0")}`;

function assertKey(installKey: string, attempt?: string): void {
  if (!KEY.test(installKey)) {
    throw new Error("THEME_DEPS_KEY_INVALID: not an install key.");
  }
  if (attempt !== undefined && !THEME_DEPENDENCY_ARCHIVE_ATTEMPT.test(attempt)) {
    throw new Error("THEME_DEPS_KEY_INVALID: not a store attempt id.");
  }
}

export function r2ThemeDependencyArchiveStore(
  bucket: unknown,
): ThemeDependencyArchiveStore {
  const r2 = bucket as DependencyArchiveBucket;
  const readManifest = async (
    installKey: string,
  ): Promise<ThemeDependencyStoredManifest | null> => {
    assertKey(installKey);
    const object = await r2.get(`${PREFIX}/${installKey}/manifest.json`);
    if (!object) return null;
    let manifest: ThemeDependencyArchiveManifest | null = null;
    try {
      const parsed = JSON.parse(await object.text()) as ThemeDependencyArchiveManifest;
      manifest = parsed && Array.isArray(parsed.parts) ? parsed : null;
    } catch {
      // Stored, and not a manifest: answered as such, so it can be replaced.
    }
    return { etag: object.etag, manifest };
  };
  const claimKey = (installKey: string) =>
    `${PREFIX}/${installKey}/installing`;
  const readClaim = async (installKey: string) => {
    assertKey(installKey);
    const object = await r2.get(claimKey(installKey));
    if (!object) return null;
    let claim: { owner?: unknown; at?: unknown; yields?: unknown } = {};
    try {
      claim = JSON.parse(await object.text()) ?? {};
    } catch {
      // Nobody's: taken over.
    }
    return {
      etag: object.etag,
      owner: claim.owner,
      at: claim.at,
      yields: claim.yields === true,
    };
  };
  const stands = (at: unknown) =>
    typeof at === "number" && Date.now() - at < THEME_INSTALL_CLAIM_TTL_MS;
  return {
    async isInstalling(installKey) {
      return stands((await readClaim(installKey))?.at);
    },
    async claimInstall(installKey, owner, yields = false) {
      // Asked again where another write came between: the owner's own renewal
      // may be on the way, and losing to it is not losing the claim.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const standing = await readClaim(installKey);
        if (
          standing &&
          standing.owner !== owner &&
          !(standing.yields && !yields) &&
          stands(standing.at)
        ) {
          return false;
        }
        const written = await r2.put(
          claimKey(installKey),
          JSON.stringify({ owner, at: Date.now(), yields }),
          {
            onlyIf: standing
              ? { etagMatches: standing.etag }
              : { etagDoesNotMatch: "*" },
          },
        );
        if (written !== null) return true;
      }
      return false;
    },
    async releaseInstall(installKey, owner) {
      const standing = await readClaim(installKey);
      if (standing?.owner === owner) await r2.delete(claimKey(installKey));
    },
    readManifest,
    partKey(installKey, index, attempt) {
      assertKey(installKey, attempt);
      return partKey(installKey, index, attempt);
    },
    async readPart(installKey, index, attempt) {
      assertKey(installKey, attempt);
      const object = await r2.get(partKey(installKey, index, attempt));
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    async writePart(installKey, attempt, index, bytes) {
      assertKey(installKey, attempt);
      await r2.put(partKey(installKey, index, attempt), bytes);
    },
    async writeManifest(installKey, manifest, replace) {
      assertKey(installKey, manifest.attempt);
      const written = await r2.put(
        `${PREFIX}/${installKey}/manifest.json`,
        JSON.stringify(manifest),
        {
          onlyIf: replace
            ? { etagMatches: replace.etag }
            : { etagDoesNotMatch: "*" },
        },
      );
      if (written) return { etag: written.etag, manifest };
      // Not written: another writer's manifest stands.
      const standing = await readManifest(installKey);
      if (!standing) {
        throw new Error(
          "the dependency archive's manifest was not written, and no manifest stands in its place",
        );
      }
      return standing;
    },
  };
}
