export type SiteBindingType = "d1" | "r2" | "kv" | "analytics_engine" | "send_email" | "ratelimit";
export const SITE_BINDING_TYPES: readonly SiteBindingType[] = ["d1", "r2", "kv", "analytics_engine", "send_email", "ratelimit"];
export const SITE_BINDING_MAX_PER_TYPE = 5;
/** What a build declares, reduced: never carries ids, bucket names or namespaces. */
export type DeclaredSiteBinding =
  | { name: string; type: "d1"; migrationsDir: string | null }
  | { name: string; type: "r2" }
  | { name: string; type: "kv" }
  | { name: string; type: "analytics_engine" }
  | { name: string; type: "send_email"; allowedSenderAddresses: readonly string[]; destinationAddress: string | null }
  | { name: string; type: "ratelimit"; limit: number; period: 10 | 60 };
export type DeclaredSiteSecret = { name: string };
export type SiteBindingDeclaration = { bindings: readonly DeclaredSiteBinding[]; secrets: readonly DeclaredSiteSecret[]; ignoredRoutingKeys: readonly string[] };
/** What publish binds, resolved by Morph for one environment. */
export type ResolvedSiteBinding =
  | { name: string; type: "d1"; databaseId: string; databaseName: string }
  | { name: string; type: "r2"; bucketName: string }
  | { name: string; type: "kv"; namespaceId: string }
  | { name: string; type: "analytics_engine"; dataset: string }
  | { name: string; type: "send_email"; allowedSenderAddresses: readonly string[]; destinationAddress: string | null }
  | { name: string; type: "ratelimit"; namespaceId: string; limit: number; period: 10 | 60 };
export type SiteEnvironment = "publish";
