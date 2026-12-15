import type { StorefrontDomainStatus } from "@/db/storefront.schema";

export interface StorefrontDomainDTO {
  id: string;
  hostname: string;
  isPrimary: boolean;
  status: StorefrontDomainStatus;
  errorMessage: string | null;
  /** The Theme route this hostname serves as its root; null for the whole storefront. */
  routePath: string | null;
  createdAt: string;
  updatedAt: string;
}
