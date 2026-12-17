import { env } from "cloudflare:workers";
import { CLOUDFLARE_API_BASE_URL } from "@/lib/core-deploy/deploy-invocation";
import { MORPH_SELF_RESOURCES_VAR } from "./morph-self-resources";
import { siteBindingDal } from "./site-binding.dal";
import {
  resolveSiteBindings,
  type ResolveSiteBindingsInput,
  type SiteBindingResolution,
  type SiteBindingResolverDeps,
} from "./site-binding-resolver";
import {
  createSiteResourceCloudflareApi,
  type SiteResourceCloudflareApi,
} from "./site-resource-cloudflare-api";

/**
 * Server composition root for site bindings: the D1 store, the Cloudflare
 * client of the deployment account (the same credentials Theme Workers are
 * deployed with), and Core's generated self list. Missing credentials give a
 * null client, which the resolver and adopt turn into refusals.
 */
export function serverSiteResourceCloudflareApi(): SiteResourceCloudflareApi | null {
  const values = env as unknown as Record<string, unknown>;
  const token = values.CLOUDFLARE_API_TOKEN;
  const accountId = values.CLOUDFLARE_ACCOUNT_ID;
  if (typeof token !== "string" || token === "" || typeof accountId !== "string" || accountId === "") return null;
  return createSiteResourceCloudflareApi({ baseUrl: CLOUDFLARE_API_BASE_URL, token, accountId });
}

export function serverSiteBindingDeps(): SiteBindingResolverDeps {
  return {
    store: siteBindingDal,
    cloudflare: serverSiteResourceCloudflareApi(),
    selfResources: (env as unknown as Record<string, unknown>)[MORPH_SELF_RESOURCES_VAR],
    now: () => new Date().toISOString(),
    newId: () => crypto.randomUUID(),
  };
}

/** What publish calls: declaration → resolved bindings, provisioning what is missing. */
export function resolveServerSiteBindings(input: ResolveSiteBindingsInput): Promise<SiteBindingResolution> {
  return resolveSiteBindings(input, serverSiteBindingDeps());
}
