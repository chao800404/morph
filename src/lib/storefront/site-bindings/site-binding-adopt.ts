import { readMorphSelfResources, selfResourceMatch } from "./morph-self-resources";
import type { SiteEnvironment } from "./site-binding-types";
import type { SiteBindingStore } from "./site-binding-store";
import type { SiteResourceCloudflareApi } from "./site-resource-cloudflare-api";

/**
 * An admin maps an existing resource of the deployment account to a site
 * binding instead of letting publish create one (plan §3a "adopt"). The deny
 * lock runs before any lookup (on what was typed) and again on what Cloudflare
 * answered; a failed lookup or a missing self list refuses.
 */

export type AdoptableType = "d1" | "r2" | "kv";

export type AdoptSiteResourceInput = Readonly<{
  storefrontId: string;
  environment: SiteEnvironment;
  bindingName: string;
  type: AdoptableType;
  /** D1: database id or name; KV: namespace id; R2: bucket name. */
  identifier: string;
  actorId: string;
}>;

export type AdoptSiteResourceResult =
  | Readonly<{ ok: true; resourceId: string; resourceName: string }>
  | Readonly<{
      ok: false;
      code: "SITE_BINDING_INVALID" | "SITE_BINDING_DENIED" | "NOT_FOUND" | "CONFLICT" | "NOT_CONFIGURED";
      message: string;
    }>;

export type AdoptSiteResourceDeps = Readonly<{
  store: SiteBindingStore;
  cloudflare: SiteResourceCloudflareApi | null;
  selfResources: unknown;
  now: () => string;
  newId: () => string;
}>;

const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function adoptSiteResource(
  input: AdoptSiteResourceInput,
  deps: AdoptSiteResourceDeps,
): Promise<AdoptSiteResourceResult> {
  const identifier = input.identifier.trim();
  if (!BINDING_NAME.test(input.bindingName) || input.bindingName.toUpperCase().startsWith("MORPH_")) {
    return { ok: false, code: "SITE_BINDING_INVALID", message: `"${input.bindingName}" is not a binding name a site may use` };
  }
  if (!identifier) return { ok: false, code: "SITE_BINDING_INVALID", message: "Name the resource to adopt" };
  const self = readMorphSelfResources(deps.selfResources);
  if (!self.ok) {
    return { ok: false, code: "SITE_BINDING_DENIED", message: `Morph cannot tell its own resources apart (${self.problem}); nothing can be adopted` };
  }
  const typed = selfResourceMatch(self.resources, { id: identifier, name: identifier });
  if (typed) return { ok: false, code: "SITE_BINDING_DENIED", message: `Refused: ${typed}` };
  if (!deps.cloudflare) {
    return { ok: false, code: "NOT_CONFIGURED", message: "Cloudflare is not configured on this Morph deployment" };
  }

  let found: { resourceId: string; resourceName: string } | null;
  try {
    if (input.type === "d1") {
      const database = UUID.test(identifier) ? await deps.cloudflare.getD1(identifier) : await deps.cloudflare.findD1ByName(identifier);
      found = database ? { resourceId: database.id, resourceName: database.name } : null;
    } else if (input.type === "kv") {
      const namespace = await deps.cloudflare.getKv(identifier);
      found = namespace ? { resourceId: namespace.id, resourceName: namespace.title } : null;
    } else {
      const bucket = await deps.cloudflare.getR2(identifier);
      found = bucket ? { resourceId: bucket.name, resourceName: bucket.name } : null;
    }
  } catch (error) {
    return {
      ok: false,
      code: "SITE_BINDING_DENIED",
      message: `Cloudflare could not confirm the resource (${error instanceof Error ? error.message : String(error)}); nothing was adopted`,
    };
  }
  if (!found) return { ok: false, code: "NOT_FOUND", message: `No ${input.type.toUpperCase()} resource "${identifier}" in this account` };
  const live = selfResourceMatch(self.resources, { id: found.resourceId, name: found.resourceName });
  if (live) return { ok: false, code: "SITE_BINDING_DENIED", message: `Refused: ${live}` };

  const inserted = await deps.store.insert({
    id: deps.newId(),
    storefrontId: input.storefrontId,
    environment: input.environment,
    bindingName: input.bindingName,
    type: input.type,
    resourceId: found.resourceId,
    resourceName: found.resourceName,
    createdByMorph: false,
    createdBy: input.actorId,
    createdAt: deps.now(),
  });
  if (inserted === "binding-taken") {
    return { ok: false, code: "CONFLICT", message: `"${input.bindingName}" is already mapped; remove that mapping first` };
  }
  if (inserted === "resource-taken") {
    return { ok: false, code: "CONFLICT", message: `${found.resourceName} is already mapped to another binding` };
  }
  return { ok: true, ...found };
}
