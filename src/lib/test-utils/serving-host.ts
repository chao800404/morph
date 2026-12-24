import type {
  ServedRouteMapping,
  ServingHostRecord,
  StorefrontHostResolverDeps,
} from "@/lib/storefront/service/storefront-host-resolver";

/**
 * What a hostname leads to, given part by part: how a test says which domain,
 * storefront, release and build it stands on. `null` is a missing row.
 */
export type ServingHostParts = Readonly<{
  domainDal?: Readonly<{
    findByHostname(
      hostname: string,
    ): Promise<ServingHostRecord["domain"] | null>;
    listServedRouteMappings?(
      hostname: string,
    ): Promise<readonly ServedRouteMapping[]>;
  }>;
  storefrontDalRef?: Readonly<{
    findActive(id?: string): Promise<ServingHostRecord["storefront"]>;
  }>;
  releaseDal?: Readonly<{
    getActive(storefrontId: string): Promise<ServingHostRecord["release"]>;
  }>;
  buildDal?: Readonly<{
    getBuildById(buildId: string): Promise<ServingHostRecord["build"]>;
  }>;
}>;

/** The parts as the one record the resolver reads (`findServingHost`). */
export function servingHostDeps(
  parts: ServingHostParts,
): StorefrontHostResolverDeps {
  return {
    domainDal: {
      findServingHost: async (hostname) => {
        const domain =
          (await parts.domainDal?.findByHostname(hostname)) ?? null;
        if (!domain) return null;
        const storefront =
          (await parts.storefrontDalRef?.findActive(domain.storefrontId)) ??
          null;
        const release =
          (storefront && (await parts.releaseDal?.getActive(storefront.id))) ??
          null;
        const build =
          (release &&
            (await parts.buildDal?.getBuildById(release.themeBuildId))) ??
          null;
        const routeMappings =
          (await parts.domainDal?.listServedRouteMappings?.(hostname)) ?? [];
        return { domain, storefront, release, build, routeMappings };
      },
    },
  };
}
