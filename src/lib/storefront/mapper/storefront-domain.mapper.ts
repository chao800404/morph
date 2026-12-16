import type { storefrontDomains } from "@/db/storefront.schema";
import type { StorefrontDomainDTO } from "../dto/storefront-domain.dto";

export const toStorefrontDomainDTO = (
  row: typeof storefrontDomains.$inferSelect,
): StorefrontDomainDTO => ({
  id: row.id,
  hostname: row.hostname,
  isPrimary: row.isPrimary,
  status: row.status,
  errorMessage: row.errorMessage,
  routePath: row.routePath ?? null,
  routeState: row.routeState ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});
