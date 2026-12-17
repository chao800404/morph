import type { StorefrontSiteBindingResourceType } from "@/db/storefront-site-binding.schema";
import type { SiteEnvironment } from "./site-binding-types";

/** One mapping row, as the resolver and the admin page see it. */
export type SiteBindingRecord = Readonly<{
  id: string;
  storefrontId: string;
  environment: SiteEnvironment;
  bindingName: string;
  type: StorefrontSiteBindingResourceType;
  /** D1 uuid, KV id, ratelimit namespace id, or the R2 bucket name. */
  resourceId: string;
  resourceName: string | null;
  createdByMorph: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type SiteBindingInsert = Omit<SiteBindingRecord, "updatedAt">;

/**
 * - `inserted`: the row is live;
 * - `binding-taken`: this storefront/environment already maps the binding
 *   (a concurrent publish or adopt won);
 * - `resource-taken`: the resource is already mapped to another binding.
 */
export type SiteBindingInsertResult = "inserted" | "binding-taken" | "resource-taken";

/** The storage port of `storefront_site_bindings` (DAL in `site-binding.dal.ts`). */
export type SiteBindingStore = Readonly<{
  list(storefrontId: string, environment: SiteEnvironment): Promise<readonly SiteBindingRecord[]>;
  /** Every live ratelimit namespace id in the account (all storefronts). */
  listRatelimitNamespaceIds(): Promise<readonly string[]>;
  /** Every live mapped resource id of a type (all storefronts). */
  listMappedResourceIds(type: StorefrontSiteBindingResourceType): Promise<readonly string[]>;
  insert(record: SiteBindingInsert): Promise<SiteBindingInsertResult>;
  /** Soft-deletes a live row of this storefront; false when there is none. */
  remove(id: string, storefrontId: string, now: string): Promise<boolean>;
}>;
