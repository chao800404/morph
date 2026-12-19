import { readManifestSiteBindings } from "../site-bindings/site-binding-admission";

/**
 * Which site secret values the live Theme Worker was deployed with, as
 * opposed to what the vault holds now.
 *
 * A Theme Worker receives its `site` secrets only when it is deployed
 * (the vault's deploy reader fills the deployer's secrets file). A value set,
 * replaced or cleared afterwards reaches the Worker only through another
 * deploy, so the release a deploy made live records the vault's
 * `value_version` of every secret it injected — names and version numbers,
 * never a value, its ciphertext or its last four characters — and Morph
 * compares that record with the vault to say when the live site is behind.
 *
 * Recorded beside the deployed build id in the release's metadata
 * (`storefrontReleaseDal.recordDeployedThemeBuild`), by the same single
 * UPDATE, so the two can never disagree about which deploy they describe.
 */

/** Key the injected secrets' `{ name: valueVersion }` is stored under. */
export const DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY =
  "deployedSiteSecretVersions";

/** The vault `value_version` of each secret a deploy injected. */
export type SiteSecretVersions = Readonly<Record<string, number>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The versions the live Worker was deployed with, or `null` when none is
 * recorded or the record is not one Morph writes. `null` counts every
 * declared secret as stale: a deploy from before the record existed, or by
 * a deployer that injected nothing, says nothing about which values the
 * Worker holds.
 */
export function readDeployedSiteSecretVersions(
  metadata: Record<string, unknown> | null | undefined,
): SiteSecretVersions | null {
  const value = metadata?.[DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY];
  if (!isRecord(value)) return null;
  const versions: Record<string, number> = {};
  for (const [name, version] of Object.entries(value)) {
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0
    ) {
      return null;
    }
    versions[name] = version;
  }
  return versions;
}

/**
 * The secret names a build's manifest declares; empty when it declares
 * none, or when its declaration is unreadable (the deployment plan refuses
 * such a build itself, so it is never live with secrets).
 */
export function declaredSiteSecretNames(manifest: unknown): string[] {
  const declared = readManifestSiteBindings(
    isRecord(manifest) ? (manifest as { siteBindings?: unknown }) : null,
  );
  if (!declared || "ok" in declared) return [];
  return declared.secrets.map((secret) => secret.name);
}

/**
 * The declared secrets the live Worker holds an older value of (or none at
 * all), sorted: a declared name whose vault version is not the one the
 * deploy recorded, including one cleared since (no current version). Only
 * declared names count; a vault change to any other name never reaches
 * this Worker, so it is not stale here.
 */
export function staleSiteSecretNames(args: {
  declared: readonly string[];
  deployed: SiteSecretVersions | null;
  /** The vault's version of each name that holds a `site` value now. */
  current: ReadonlyMap<string, number>;
}): string[] {
  const stale = new Set<string>();
  for (const name of args.declared) {
    const deployed = args.deployed ? args.deployed[name] : undefined;
    if (deployed === undefined || args.current.get(name) !== deployed) {
      stale.add(name);
    }
  }
  return [...stale].sort();
}
