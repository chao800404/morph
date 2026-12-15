import { fail, failure, ok, paginationOf, parseInput } from "@/lib/db/server-result";
import { cloudflareDomainProvider } from "@/lib/storefront/cloudflare-domain.server";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import {
  createStorefrontDomainInputSchema,
  deleteStorefrontDomainsInputSchema,
  listStorefrontDomainsInputSchema,
  setPrimaryStorefrontDomainInputSchema,
  updateStorefrontDomainRouteInputSchema,
} from "@/lib/validations/storefront-domain";
import { routePathsOverlap } from "@/lib/storefront/subdomain-mapping";
import { readPublishedPagePaths } from "@/lib/storefront/service/storefront-published-routes.server";
import { createServerFn } from "@tanstack/react-start";
import { DB_FANOUT_CONCURRENCY } from "@/lib/db/concurrency";
import pLimit from "p-limit";
import { provisionStorefrontDomain } from "@/lib/storefront/domain-provisioning.server";
import { isReservedPlatformHostname } from "@/lib/storefront/service/storefront-request-routing";
import { selectStorefrontDomainProvider } from "@/lib/storefront/service/storefront-domain-provider";
import { env as cloudflareEnv } from "cloudflare:workers";
import {
  commerceAdminMiddleware,
  commerceReadMiddleware,
} from "../middleware/auth.middleware";

/**
 * Why a hostname cannot take `routePath`, as the failure to return, or null
 * when it can: another hostname already serves that route or one inside or
 * around it, or it is not a page of the live release. `domainId` is the row
 * being changed, whose own route is no conflict with itself.
 *
 * A read, so two requests can both pass it; the table's unique index then
 * refuses the second write (`routePathTaken`).
 */
const routeAssignmentProblem = async (
  storefrontId: string,
  routePath: string,
  domainId: string | null,
) => {
  const taken = (await storefrontDomainDal.listRouteMappings(storefrontId)).find(
    (mapping) =>
      mapping.id !== domainId && routePathsOverlap(mapping.routePath, routePath),
  );
  if (taken) {
    const message =
      taken.routePath === routePath
        ? `${routePath} is already served by ${taken.hostname}`
        : `${routePath} overlaps ${taken.routePath}, which ${taken.hostname} already serves`;
    return fail(message, { errors: { routePath: [message] } });
  }
  const published = await readPublishedPagePaths(storefrontId);
  if (!published.available) {
    return fail(published.reason, { error: "ROUTES_UNAVAILABLE" });
  }
  if (!published.paths.includes(routePath)) {
    const message = `${routePath} is not a page of the published storefront`;
    return fail(message, { errors: { routePath: [message] } });
  }
  return null;
};

/** The unique index on (storefront, route) refusing a second hostname. */
const routePathTaken = (error: unknown): boolean => {
  for (
    let current: unknown = error, depth = 0;
    current instanceof Error && depth < 5;
    current = current.cause, depth += 1
  ) {
    if (
      current.message.includes("UNIQUE constraint failed") &&
      current.message.includes("storefront_domains.route_path")
    ) {
      return true;
    }
  }
  return false;
};

const routePathTakenFailure = (routePath: string) => {
  const message = `${routePath} was just assigned to another hostname`;
  return fail(message, { errors: { routePath: [message] } });
};

export const listStorefrontDomains = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(listStorefrontDomainsInputSchema, data ?? {}))
  .middleware([commerceReadMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const page = await storefrontDomainDal.listPage(data);
      return ok("Domains fetched", {
        domains: page.domains,
        pagination: paginationOf(page.total, data.page, data.limit),
      });
    } catch (error) {
      return failure(
        "List storefront domains error",
        error,
        "LIST_FAILED",
        "Failed to fetch domains",
      );
    }
  });

export const createStorefrontDomain = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(createStorefrontDomainInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const storefront = await storefrontDomainDal.activeStorefront();
      if (!storefront)
        return fail(
          "Create a storefront sales channel before connecting a domain",
          { error: "NOT_FOUND" },
        );
      if (
        isReservedPlatformHostname(
          data.hostname,
          cloudflareEnv as unknown as Record<string, unknown>,
        )
      ) {
        // Routing classifies platform hosts first, so connecting one would
        // produce a domain that reports as active yet can never be reached.
        return fail("This domain is reserved for the Morph dashboard", {
          errors: {
            hostname: [
              "This hostname serves the Morph dashboard and cannot be used as a storefront domain",
            ],
          },
        });
      }
      if (await storefrontDomainDal.findByHostname(data.hostname)) {
        return fail("This domain is already connected", {
          errors: { hostname: ["This domain is already connected"] },
        });
      }
      const existing = await storefrontDomainDal.listPage({
        sortBy: "createdAt",
        sortOrder: "asc",
        page: 1,
        limit: 1,
      });
      // Selected before any row is written so an unconfigured environment does
      // not leave a permanently failed domain record behind.
      if (data.routePath) {
        if (existing.total === 0) {
          // The first domain becomes the primary one, which serves the
          // whole storefront and never a single page.
          const message =
            "Connect the storefront's primary domain before assigning a subdomain to a page";
          return fail(message, { errors: { routePath: [message] } });
        }
        const problem = await routeAssignmentProblem(
          storefront.id,
          data.routePath,
          null,
        );
        if (problem) return problem;
      }
      const selection = selectStorefrontDomainProvider({
        env: cloudflareEnv as unknown as Record<string, unknown>,
        cloudflareProvider: {
          kind: "cloudflare",
          attach: cloudflareDomainProvider.attach,
          detach: cloudflareDomainProvider.detach,
        },
      });
      if (!selection.available) {
        return fail(selection.reason, { error: "NOT_CONFIGURED" });
      }

      const id = crypto.randomUUID();
      try {
        await storefrontDomainDal.createPending({
          id,
          storefrontId: storefront.id,
          hostname: data.hostname,
          routePath: data.routePath ?? null,
        });
      } catch (error) {
        // Nothing was attached yet: the row is written before the provider
        // is asked.
        if (data.routePath && routePathTaken(error)) {
          return routePathTakenFailure(data.routePath);
        }
        throw error;
      }
      await provisionStorefrontDomain(data.hostname, {
        attach: (hostname) => selection.provider.attach(hostname),
        detach: (domainId) => selection.provider.detach(domainId),
        activate: (cloudflareDomainId) =>
          storefrontDomainDal.activate(
            id,
            storefront.id,
            data.hostname,
            cloudflareDomainId,
            existing.total === 0,
          ),
        markFailed: (message) => storefrontDomainDal.markFailed(id, message),
      });
      return ok(`Domain "${data.hostname}" connected`, { id });
    } catch (error) {
      return failure(
        "Create storefront domain error",
        error,
        "CREATE_FAILED",
        error instanceof Error ? error.message : "Failed to connect domain",
      );
    }
  });

export const setPrimaryStorefrontDomain = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(setPrimaryStorefrontDomainInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const domain = await storefrontDomainDal.findById(data.id);
      if (!domain) return fail("Domain not found", { error: "NOT_FOUND" });
      if (domain.status !== "active")
        return fail("Only an active domain can be primary", {
          error: "INVALID_STATE",
        });
      if (domain.routePath)
        // The primary domain serves the whole storefront; a page subdomain
        // serves one route of it.
        return fail(
          `"${domain.hostname}" serves ${domain.routePath}. Remove its page before making it the primary domain.`,
          { error: "INVALID_STATE" },
        );
      await storefrontDomainDal.setPrimary(
        domain.id,
        domain.storefrontId,
        domain.hostname,
      );
      return ok(`"${domain.hostname}" is now the primary domain`, {
        id: domain.id,
      });
    } catch (error) {
      return failure(
        "Set primary storefront domain error",
        error,
        "UPDATE_FAILED",
        "Failed to set primary domain",
      );
    }
  });

/**
 * The pages of the live release a subdomain can be assigned to, each with
 * the hostname that already serves it (its own, or one whose subtree it is
 * in). `available` is false, with the reason, while there is no published
 * release to read pages from.
 */
export const listStorefrontDomainRouteOptions = createServerFn({
  method: "POST",
})
  .middleware([commerceReadMiddleware])
  .handler(async () => {
    try {
      const storefront = await storefrontDomainDal.activeStorefront();
      if (!storefront) {
        return ok("Pages fetched", {
          available: false as const,
          reason: "Create a storefront sales channel before connecting a domain",
          routes: [] as Array<{ path: string; hostname: string | null }>,
        });
      }
      const [published, mappings] = await Promise.all([
        readPublishedPagePaths(storefront.id),
        storefrontDomainDal.listRouteMappings(storefront.id),
      ]);
      if (!published.available) {
        return ok("Pages fetched", {
          available: false as const,
          reason: published.reason,
          routes: [] as Array<{ path: string; hostname: string | null }>,
        });
      }
      return ok("Pages fetched", {
        available: true as const,
        reason: null,
        routes: published.paths.map((path) => ({
          path,
          hostname:
            mappings.find((mapping) =>
              routePathsOverlap(mapping.routePath, path),
            )?.hostname ?? null,
        })),
      });
    } catch (error) {
      return failure(
        "List storefront domain route options error",
        error,
        "LIST_FAILED",
        "Failed to fetch the storefront's pages",
      );
    }
  });

/**
 * Assigns a connected hostname to a page, moves it to another, or clears it.
 *
 * Only the row changes: the hostname stays attached to the same Worker, so
 * the provider is not called. The write is made against the version of the
 * row the caller read (`expectedUpdatedAt`), and never lands on the primary
 * domain.
 */
export const updateStorefrontDomainRoute = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(updateStorefrontDomainRouteInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const domain = await storefrontDomainDal.findById(data.id);
      if (!domain) return fail("Domain not found", { error: "NOT_FOUND" });
      if (domain.isPrimary && data.routePath !== null)
        return fail(
          "The primary domain serves the whole storefront and cannot be assigned to a page",
          { error: "INVALID_STATE" },
        );
      if (data.routePath !== null) {
        const problem = await routeAssignmentProblem(
          domain.storefrontId,
          data.routePath,
          domain.id,
        );
        if (problem) return problem;
      }
      let written: boolean;
      try {
        written = await storefrontDomainDal.setRoutePath({
          id: domain.id,
          routePath: data.routePath,
          expectedUpdatedAt: data.expectedUpdatedAt,
        });
      } catch (error) {
        if (data.routePath !== null && routePathTaken(error)) {
          return routePathTakenFailure(data.routePath);
        }
        throw error;
      }
      if (!written)
        return fail(
          "This domain changed after you opened it. Refresh the list and try again.",
          { error: "CONFLICT" },
        );
      console.info(
        JSON.stringify({
          event: "storefront_domain_route_updated",
          domainId: domain.id,
          hostname: domain.hostname,
          previousRoutePath: domain.routePath ?? null,
          routePath: data.routePath,
        }),
      );
      return ok(
        data.routePath === null
          ? `"${domain.hostname}" no longer serves a single page`
          : `"${domain.hostname}" now serves ${data.routePath}`,
        { id: domain.id },
      );
    } catch (error) {
      return failure(
        "Update storefront domain route error",
        error,
        "UPDATE_FAILED",
        "Failed to update the domain's page",
      );
    }
  });

export const deleteStorefrontDomains = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(deleteStorefrontDomainsInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      const lookup = pLimit(DB_FANOUT_CONCURRENCY);
      const domains = (
        await Promise.all(
          data.ids.map((id) => lookup(() => storefrontDomainDal.findById(id))),
        )
      ).filter((value) => value !== null);
      if (!domains.length)
        return fail("Domain not found", { error: "NOT_FOUND" });
      if (domains.some((domain) => domain.isPrimary))
        return fail("Choose another primary domain before removing this one", {
          error: "INVALID_STATE",
        });
      const detach = pLimit(DB_FANOUT_CONCURRENCY);
      await Promise.all(
        domains.map((domain) =>
          domain.cloudflareDomainId
            ? detach(() =>
                cloudflareDomainProvider.detach(domain.cloudflareDomainId!),
              )
            : Promise.resolve(),
        ),
      );
      await storefrontDomainDal.softDelete(domains.map((domain) => domain.id));
      return ok(
        `${domains.length} domain${domains.length === 1 ? "" : "s"} removed`,
        { deleted: domains.length },
      );
    } catch (error) {
      return failure(
        "Delete storefront domains error",
        error,
        "DELETE_FAILED",
        error instanceof Error ? error.message : "Failed to remove domain",
      );
    }
  });
