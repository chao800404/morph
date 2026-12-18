import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import { readMorphSelfResources, selfResourceMatch } from "@/lib/storefront/site-bindings/morph-self-resources";
import { adoptSiteResource } from "@/lib/storefront/site-bindings/site-binding-adopt";
import { serverSiteBindingDeps } from "@/lib/storefront/site-bindings/site-binding.server";
import type { SiteBindingRecord } from "@/lib/storefront/site-bindings/site-binding-store";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";

/**
 * Settings > Site resources: which Cloudflare resource each of the site's
 * declared bindings is bound to. Admin only: the rows name resources of the
 * deployment account. Publish provisions; here an admin may adopt an existing
 * resource or remove a mapping (the resource itself is never deleted).
 */

export type SiteBindingDTO = Readonly<{
  id: string;
  environment: string;
  bindingName: string;
  type: SiteBindingRecord["type"];
  resourceId: string;
  resourceName: string | null;
  createdByMorph: boolean;
  createdAt: string;
  updatedAt: string;
}>;

const toDTO = (record: SiteBindingRecord): SiteBindingDTO => ({
  id: record.id,
  environment: record.environment,
  bindingName: record.bindingName,
  type: record.type,
  resourceId: record.resourceId,
  resourceName: record.resourceName,
  createdByMorph: record.createdByMorph,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
});

const adoptInputSchema = z.object({
  bindingName: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "Use letters, digits and _ (as in the site's config)"),
  type: z.enum(["d1", "r2", "kv"]),
  identifier: z.string().trim().min(1, "Name the resource").max(200),
});

const removeInputSchema = z.object({ id: z.string().min(1) });
const adoptableInputSchema = z.object({ type: z.enum(["d1", "r2", "kv"]) });

export const listSiteBindings = createServerFn({ method: "POST" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      const storefront = await storefrontDomainDal.activeStorefront();
      if (!storefront) return ok("Site resources fetched", { bindings: [] as SiteBindingDTO[] });
      const deps = serverSiteBindingDeps();
      const rows = await deps.store.list(storefront.id, "publish");
      return ok("Site resources fetched", { bindings: rows.map(toDTO) });
    } catch (error) {
      return failure("List site bindings error", error, "LIST_FAILED", "Failed to fetch site resources");
    }
  });

export const adoptSiteBinding = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(adoptInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontDomainDal.activeStorefront();
      if (!storefront) return fail("Create a storefront before mapping site resources", { error: "NOT_FOUND" });
      const result = await adoptSiteResource(
        {
          storefrontId: storefront.id,
          environment: "publish",
          bindingName: input.data.bindingName,
          type: input.data.type,
          identifier: input.data.identifier,
          actorId: context.user.id,
        },
        serverSiteBindingDeps(),
      );
      if (!result.ok) return fail(result.message, { error: result.code, errors: { identifier: [result.message] } });
      return ok(`Mapped ${input.data.bindingName} to ${result.resourceName}`, {
        resourceId: result.resourceId,
        resourceName: result.resourceName,
      });
    } catch (error) {
      return failure("Adopt site resource error", error, "ADOPT_FAILED", "Failed to adopt the resource");
    }
  });

export const removeSiteBinding = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(removeInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontDomainDal.activeStorefront();
      if (!storefront) return fail("No storefront", { error: "NOT_FOUND" });
      const deps = serverSiteBindingDeps();
      const removed = await deps.store.remove(input.data.id, storefront.id, deps.now());
      if (!removed) return fail("This mapping no longer exists", { error: "NOT_FOUND" });
      return ok("Mapping removed; the resource itself was kept", { id: input.data.id });
    } catch (error) {
      return failure("Remove site binding error", error, "REMOVE_FAILED", "Failed to remove the mapping");
    }
  });

/** Resources of the account an admin may adopt: never Morph's own, never one already mapped. */
export const listAdoptableSiteResources = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(adoptableInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const deps = serverSiteBindingDeps();
      const self = readMorphSelfResources(deps.selfResources);
      if (!self.ok) return fail(`Morph cannot tell its own resources apart (${self.problem})`, { error: "SITE_BINDING_DENIED" });
      if (!deps.cloudflare) return fail("Cloudflare is not configured on this Morph deployment", { error: "NOT_CONFIGURED" });
      const type = input.data.type;
      const all =
        type === "d1"
          ? (await deps.cloudflare.listD1()).map((d) => ({ id: d.id, name: d.name }))
          : type === "kv"
            ? (await deps.cloudflare.listKv()).map((k) => ({ id: k.id, name: k.title }))
            : (await deps.cloudflare.listR2()).map((b) => ({ id: b.name, name: b.name }));
      const mapped = new Set(await deps.store.listMappedResourceIds(type));
      const resources = all.filter(
        (resource) => !mapped.has(resource.id) && !selfResourceMatch(self.resources, resource),
      );
      return ok("Adoptable resources fetched", { resources });
    } catch (error) {
      return failure("List adoptable site resources error", error, "LIST_FAILED", "Failed to read the account's resources");
    }
  });
