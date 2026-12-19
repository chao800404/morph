/**
 * Where the deployer reads the values of the secrets a build declares
 * (theme-owned-bindings plan §3 d). The secrets vault (PR-A) backs it in
 * production; tests use a stand-in.
 *
 * `read` returns only the names it holds a value for; a declared name it
 * does not return is a missing secret, and the deployment is refused before
 * anything is uploaded. Values are never logged, stored or returned by the
 * deployer.
 */
export interface SiteSecretSource {
  read(names: string[]): Promise<Map<string, SiteSecretValue>>;
}

/**
 * One declared secret's value and the vault `value_version` it was read at.
 * The deployer reports the versions it injected (never the values), and the
 * release records them so Morph can tell when the vault is newer than what
 * the Worker runs (`site-secret-deployment-state.ts`).
 */
export type SiteSecretValue = Readonly<{ value: string; valueVersion: number }>;

/** The secret source of one storefront, for the publish environment. */
export type SiteSecretSourceFactory = (storefrontId: string) => SiteSecretSource;
