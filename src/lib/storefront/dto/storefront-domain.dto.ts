import type {
  StorefrontDomainRouteState,
  StorefrontDomainStatus,
} from "@/db/storefront.schema";

export interface StorefrontDomainDTO {
  id: string;
  hostname: string;
  isPrimary: boolean;
  status: StorefrontDomainStatus;
  errorMessage: string | null;
  /** The Theme route this hostname serves as its root; null for the whole storefront. */
  routePath: string | null;
  /** Whether the active release serves `routePath` ("ok" | "missing" | "unverified"). */
  routeState: StorefrontDomainRouteState | null;
  createdAt: string;
  updatedAt: string;
}
