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
  read(names: string[]): Promise<Map<string, string>>;
}

/** The secret source of one storefront, for the publish environment. */
export type SiteSecretSourceFactory = (storefrontId: string) => SiteSecretSource;
