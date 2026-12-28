import {
  readMorphSelfResources,
  selfResourceMatch,
  type MorphSelfResources,
} from "./morph-self-resources";
import {
  SITE_BINDING_MAX_PER_TYPE,
  SITE_BINDING_TYPES,
  type DeclaredSiteBinding,
  type ResolvedSiteBinding,
  type SiteBindingDeclaration,
  type SiteEnvironment,
} from "./site-binding-types";
import type { SiteBindingRecord, SiteBindingStore } from "./site-binding-store";
import type { SiteResourceCloudflareApi } from "./site-resource-cloudflare-api";
import { isSiteResourceName, siteResourceName } from "./site-resource-naming";

/**
 * Declaration → resolved bindings for one storefront and environment
 * (theme-owned-bindings plan §3a/§3b).
 *
 * The Theme's config names no resource; the plan binds only rows of
 * `storefront_site_bindings` (the allow lock), each checked against Morph's own
 * resources and against Cloudflare's live answer (the deny lock). Everything
 * that can refuse without creating anything is checked first, so a declaration
 * that will be refused provisions nothing. Any lookup that fails refuses.
 */

export type SiteBindingRefusalCode =
  | "SITE_BINDING_INVALID"
  | "SITE_BINDING_DENIED"
  | "SITE_BINDING_UNMAPPED"
  | "SITE_EMAIL_DOMAIN_NOT_ONBOARDED";

export type SiteBindingRefusal = Readonly<{
  ok: false;
  code: SiteBindingRefusalCode;
  message: string;
  bindingName: string | null;
}>;

export type ProvisionedSiteResource = Readonly<{
  bindingName: string;
  type: "d1" | "r2" | "kv" | "analytics_engine" | "ratelimit";
  resourceId: string;
  resourceName: string | null;
  /** False when a resource bearing the deterministic name already existed (an earlier attempt's). */
  created: boolean;
}>;

export type SiteBindingResolution =
  | Readonly<{ ok: true; bindings: readonly ResolvedSiteBinding[]; provisioned: readonly ProvisionedSiteResource[] }>
  | SiteBindingRefusal;

export type SiteBindingResolverDeps = Readonly<{
  store: SiteBindingStore;
  /** Null when this deployment has no Cloudflare credentials. */
  cloudflare: SiteResourceCloudflareApi | null;
  /** The raw `MORPH_SELF_RESOURCES` var. */
  selfResources: unknown;
  now: () => string;
  newId: () => string;
}>;

export type ResolveSiteBindingsInput = Readonly<{
  storefrontId: string;
  environment: SiteEnvironment;
  declaration: Pick<SiteBindingDeclaration, "bindings">;
  /**
   * Publish passes true: a declared binding with no row is provisioned. False
   * only checks (a binding with no row refuses `SITE_BINDING_UNMAPPED`).
   */
  provision: boolean;
}>;

/** Ratelimit namespace ids Morph allocates: far from the small numbers Themes and people pick. */
export const RATELIMIT_NAMESPACE_FIRST = 900_001;
export const RATELIMIT_NAMESPACE_LAST = 999_999;
const RATELIMIT_ALLOCATION_ATTEMPTS = 5;

const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const EMAIL = /^[^\s@<>()"',;:]+@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

function refuse(code: SiteBindingRefusalCode, message: string, bindingName: string | null = null): SiteBindingRefusal {
  return { ok: false, code, message, bindingName };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function emailDomain(address: string): string | null {
  const match = EMAIL.exec(address.trim());
  return match ? match[1]!.toLowerCase() : null;
}

/** The declaration, checked without any I/O. */
export function validateSiteBindingDeclaration(
  bindings: readonly DeclaredSiteBinding[],
): SiteBindingRefusal | null {
  const seen = new Set<string>();
  const perType = new Map<string, number>();
  for (const binding of bindings) {
    const name = binding.name;
    if (!BINDING_NAME.test(name)) {
      return refuse("SITE_BINDING_INVALID", `Binding name "${name}" is not a valid identifier`, name);
    }
    if (name.toUpperCase().startsWith("MORPH_")) {
      return refuse("SITE_BINDING_INVALID", `Binding name "${name}" is reserved: MORPH_* names belong to Morph`, name);
    }
    if (seen.has(name)) return refuse("SITE_BINDING_INVALID", `Binding "${name}" is declared twice`, name);
    seen.add(name);
    if (!SITE_BINDING_TYPES.includes(binding.type)) {
      return refuse("SITE_BINDING_INVALID", `Binding "${name}" has a type Morph does not bind (${String((binding as { type: unknown }).type)})`, name);
    }
    const count = (perType.get(binding.type) ?? 0) + 1;
    perType.set(binding.type, count);
    if (count > SITE_BINDING_MAX_PER_TYPE) {
      return refuse(
        "SITE_BINDING_INVALID",
        `More than ${SITE_BINDING_MAX_PER_TYPE} ${binding.type} bindings are declared; a site may bind at most ${SITE_BINDING_MAX_PER_TYPE} of each type`,
        name,
      );
    }
    if (binding.type === "ratelimit") {
      if (!Number.isSafeInteger(binding.limit) || binding.limit <= 0) {
        return refuse("SITE_BINDING_INVALID", `Rate limit "${name}": limit must be a positive integer`, name);
      }
      if (binding.period !== 10 && binding.period !== 60) {
        return refuse("SITE_BINDING_INVALID", `Rate limit "${name}": period must be 10 or 60 seconds`, name);
      }
    }
    if (binding.type === "send_email") {
      if (!Array.isArray(binding.allowedSenderAddresses) || binding.allowedSenderAddresses.length === 0) {
        return refuse(
          "SITE_BINDING_INVALID",
          `Email binding "${name}" must list allowedSenderAddresses; an unrestricted sender is not bound`,
          name,
        );
      }
      for (const address of binding.allowedSenderAddresses) {
        if (typeof address !== "string" || !emailDomain(address)) {
          return refuse("SITE_BINDING_INVALID", `Email binding "${name}": "${String(address)}" is not an e-mail address`, name);
        }
      }
      if (binding.destinationAddress !== null && !emailDomain(binding.destinationAddress)) {
        return refuse("SITE_BINDING_INVALID", `Email binding "${name}": destinationAddress is not an e-mail address`, name);
      }
    }
  }
  return null;
}

function denied(self: MorphSelfResources, record: { id?: string | null; name?: string | null }, bindingName: string): SiteBindingRefusal | null {
  const match = selfResourceMatch(self, record);
  return match
    ? refuse("SITE_BINDING_DENIED", `Binding "${bindingName}" points at one of Morph's own resources (${match}); it is not bound`, bindingName)
    : null;
}

/**
 * A mapping row checked against Morph's own resources and Cloudflare's live
 * answer: the resource must still exist under the recorded id with the
 * recorded name (a name match with another id is refused), and a resource
 * Morph created must carry a name provisioning could have given it.
 */
async function verifyRecord(
  record: SiteBindingRecord,
  self: MorphSelfResources,
  cloudflare: SiteResourceCloudflareApi | null,
): Promise<SiteBindingRefusal | ResolvedSiteBinding> {
  const name = record.bindingName;
  const deny = denied(self, { id: record.resourceId, name: record.resourceName }, name);
  if (deny) return deny;
  if (record.type === "ratelimit") {
    if (!/^[1-9][0-9]{0,9}$/.test(record.resourceId)) {
      return refuse("SITE_BINDING_DENIED", `Rate limit "${name}" is mapped to a malformed namespace id`, name);
    }
    // Options come from the declaration; the caller fills them in.
    return { name, type: "ratelimit", namespaceId: record.resourceId, limit: 0, period: 60 };
  }
  if (record.type === "analytics_engine") {
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(record.resourceId)) {
      return refuse("SITE_BINDING_DENIED", `Analytics Engine binding "${name}" is mapped to a malformed dataset name`, name);
    }
    if (record.createdByMorph && !isSiteResourceName(record.resourceId)) {
      return refuse("SITE_BINDING_DENIED", `Binding "${name}" is recorded as created by Morph but its dataset name is not a Morph site name`, name);
    }
    return { name, type: "analytics_engine", dataset: record.resourceId };
  }
  if (record.createdByMorph && !(record.resourceName && isSiteResourceName(record.resourceName))) {
    return refuse("SITE_BINDING_DENIED", `Binding "${name}" is recorded as created by Morph but its resource name is not a Morph site name`, name);
  }
  if (!cloudflare) {
    return refuse("SITE_BINDING_UNMAPPED", "Cloudflare is not configured on this Morph deployment; site resources cannot be checked", name);
  }
  try {
    if (record.type === "d1") {
      const live = await cloudflare.getD1(record.resourceId);
      if (!live) return refuse("SITE_BINDING_UNMAPPED", `D1 database for "${name}" no longer exists; remove the mapping in Settings > Site resources`, name);
      if (live.name !== record.resourceName) {
        return refuse("SITE_BINDING_DENIED", `D1 database ${record.resourceId} for "${name}" is now named ${live.name}, not ${record.resourceName ?? "(none)"}`, name);
      }
      const liveDeny = denied(self, { id: live.id, name: live.name }, name);
      if (liveDeny) return liveDeny;
      return { name, type: "d1", databaseId: live.id, databaseName: live.name };
    }
    if (record.type === "kv") {
      const live = await cloudflare.getKv(record.resourceId);
      if (!live) return refuse("SITE_BINDING_UNMAPPED", `KV namespace for "${name}" no longer exists; remove the mapping in Settings > Site resources`, name);
      if (live.title !== record.resourceName) {
        return refuse("SITE_BINDING_DENIED", `KV namespace ${record.resourceId} for "${name}" is now titled ${live.title}, not ${record.resourceName ?? "(none)"}`, name);
      }
      const liveDeny = denied(self, { id: live.id, name: live.title }, name);
      if (liveDeny) return liveDeny;
      return { name, type: "kv", namespaceId: live.id };
    }
    const live = await cloudflare.getR2(record.resourceId);
    if (!live) return refuse("SITE_BINDING_UNMAPPED", `R2 bucket for "${name}" no longer exists; remove the mapping in Settings > Site resources`, name);
    if (live.name !== record.resourceId) {
      return refuse("SITE_BINDING_DENIED", `R2 bucket ${record.resourceId} for "${name}" answered as ${live.name}`, name);
    }
    return { name, type: "r2", bucketName: live.name };
  } catch (error) {
    return refuse("SITE_BINDING_DENIED", `Binding "${name}": Cloudflare could not confirm its resource (${errorText(error)}); not bound`, name);
  }
}

async function checkEmailDomains(
  binding: Extract<DeclaredSiteBinding, { type: "send_email" }>,
  cloudflare: SiteResourceCloudflareApi | null,
): Promise<SiteBindingRefusal | null> {
  const name = binding.name;
  if (!cloudflare) {
    return refuse("SITE_EMAIL_DOMAIN_NOT_ONBOARDED", "Cloudflare is not configured on this Morph deployment; Email Sending cannot be checked", name);
  }
  const addresses = [...binding.allowedSenderAddresses, ...(binding.destinationAddress ? [binding.destinationAddress] : [])];
  const domains = [...new Set(addresses.map((address) => emailDomain(address)).filter((domain): domain is string => !!domain))];
  for (const domain of domains) {
    let state: Awaited<ReturnType<SiteResourceCloudflareApi["emailSendingDomainState"]>>;
    try {
      state = await cloudflare.emailSendingDomainState(domain);
    } catch (error) {
      return refuse(
        "SITE_EMAIL_DOMAIN_NOT_ONBOARDED",
        `Email binding "${name}": could not confirm Email Sending for ${domain} (${errorText(error)}); not published`,
        name,
      );
    }
    if (state !== "enabled") {
      return refuse(
        "SITE_EMAIL_DOMAIN_NOT_ONBOARDED",
        `Email binding "${name}": ${domain} is not onboarded to Cloudflare Email Sending in this account. ` +
          `In the Cloudflare dashboard open Compute > Email Service > Email Sending, onboard ${domain}, add the DNS records it lists, then publish again.`,
        name,
      );
    }
  }
  return null;
}

async function provisionResource(
  input: ResolveSiteBindingsInput,
  binding: Extract<DeclaredSiteBinding, { type: "d1" | "r2" | "kv" }>,
  self: MorphSelfResources,
  cloudflare: SiteResourceCloudflareApi,
): Promise<SiteBindingRefusal | { resourceId: string; resourceName: string; created: boolean }> {
  const name = binding.name;
  let resourceName: string;
  try {
    resourceName = siteResourceName(input.storefrontId, input.environment, name);
  } catch (error) {
    return refuse("SITE_BINDING_UNMAPPED", errorText(error), name);
  }
  if (!isSiteResourceName(resourceName)) {
    return refuse("SITE_BINDING_DENIED", `Refusing to create ${resourceName}: not a Morph site resource name`, name);
  }
  const deny = denied(self, { name: resourceName }, name);
  if (deny) return deny;
  const find = async () => {
    if (binding.type === "d1") {
      const found = await cloudflare.findD1ByName(resourceName);
      return found ? { resourceId: found.id, resourceName: found.name } : null;
    }
    if (binding.type === "kv") {
      const found = await cloudflare.findKvByTitle(resourceName);
      return found ? { resourceId: found.id, resourceName: found.title } : null;
    }
    const found = await cloudflare.getR2(resourceName);
    return found ? { resourceId: found.name, resourceName: found.name } : null;
  };
  try {
    const existing = await find();
    if (existing) return { ...existing, created: false };
  } catch (error) {
    return refuse("SITE_BINDING_UNMAPPED", `Binding "${name}": could not look up ${resourceName} (${errorText(error)})`, name);
  }
  try {
    if (binding.type === "d1") {
      const made = await cloudflare.createD1(resourceName);
      return { resourceId: made.id, resourceName: made.name, created: true };
    }
    if (binding.type === "kv") {
      const made = await cloudflare.createKv(resourceName);
      return { resourceId: made.id, resourceName: made.title, created: true };
    }
    const made = await cloudflare.createR2(resourceName);
    return { resourceId: made.name, resourceName: made.name, created: true };
  } catch (createError) {
    // A create that may have landed (or a concurrent publish's) is found by its name.
    try {
      const existing = await find();
      if (existing) return { ...existing, created: false };
    } catch {
      // Reported below with the create's own error.
    }
    return refuse("SITE_BINDING_UNMAPPED", `Binding "${name}": could not create ${resourceName} (${errorText(createError)})`, name);
  }
}

async function allocateRatelimitNamespace(
  input: ResolveSiteBindingsInput,
  binding: Extract<DeclaredSiteBinding, { type: "ratelimit" }>,
  self: MorphSelfResources,
  deps: SiteBindingResolverDeps,
): Promise<SiteBindingRefusal | "binding-taken" | { namespaceId: string }> {
  for (let attempt = 0; attempt < RATELIMIT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const used = new Set(await deps.store.listRatelimitNamespaceIds());
    let candidate: string | null = null;
    for (let id = RATELIMIT_NAMESPACE_FIRST; id <= RATELIMIT_NAMESPACE_LAST; id += 1) {
      const value = String(id);
      if (used.has(value) || selfResourceMatch(self, { id: value })) continue;
      candidate = value;
      break;
    }
    if (!candidate) return refuse("SITE_BINDING_UNMAPPED", "No ratelimit namespace id is left in Morph's range", binding.name);
    const result = await deps.store.insert({
      id: deps.newId(),
      storefrontId: input.storefrontId,
      environment: input.environment,
      bindingName: binding.name,
      type: "ratelimit",
      resourceId: candidate,
      resourceName: null,
      createdByMorph: true,
      createdBy: null,
      createdAt: deps.now(),
    });
    if (result === "inserted") return { namespaceId: candidate };
    if (result === "binding-taken") return "binding-taken";
    // resource-taken: another storefront took that id in between; try the next.
  }
  return refuse("SITE_BINDING_UNMAPPED", `Rate limit "${binding.name}": could not allocate a namespace id`, binding.name);
}

function withDeclaredOptions(resolved: ResolvedSiteBinding, declared: DeclaredSiteBinding): ResolvedSiteBinding {
  if (resolved.type === "ratelimit" && declared.type === "ratelimit") {
    return { ...resolved, limit: declared.limit, period: declared.period };
  }
  return resolved;
}

export async function resolveSiteBindings(
  input: ResolveSiteBindingsInput,
  deps: SiteBindingResolverDeps,
): Promise<SiteBindingResolution> {
  const declared = input.declaration.bindings;
  const invalid = validateSiteBindingDeclaration(declared);
  if (invalid) return invalid;
  if (declared.length === 0) return { ok: true, bindings: [], provisioned: [] };

  const parsedSelf = readMorphSelfResources(deps.selfResources);
  if (!parsedSelf.ok) {
    return refuse("SITE_BINDING_DENIED", `Morph cannot tell its own resources apart (${parsedSelf.problem}); nothing is bound`);
  }
  const self = parsedSelf.resources;

  let rows: readonly SiteBindingRecord[];
  try {
    rows = await deps.store.list(input.storefrontId, input.environment);
  } catch (error) {
    return refuse("SITE_BINDING_UNMAPPED", `Could not read the site's resource mappings (${errorText(error)})`);
  }
  const byName = new Map(rows.map((row) => [row.bindingName, row]));

  // 1. Everything that refuses without creating anything.
  const resolved = new Map<string, ResolvedSiteBinding>();
  const missing: DeclaredSiteBinding[] = [];
  for (const binding of declared) {
    if (binding.type === "send_email") {
      const problem = await checkEmailDomains(binding, deps.cloudflare);
      if (problem) return problem;
      resolved.set(binding.name, {
        name: binding.name,
        type: "send_email",
        allowedSenderAddresses: [...binding.allowedSenderAddresses],
        destinationAddress: binding.destinationAddress,
      });
      continue;
    }
    const row = byName.get(binding.name);
    if (!row) {
      missing.push(binding);
      continue;
    }
    if (row.type !== binding.type) {
      return refuse(
        "SITE_BINDING_UNMAPPED",
        `Binding "${binding.name}" is declared as ${binding.type} but mapped to a ${row.type}; remove the mapping in Settings > Site resources first`,
        binding.name,
      );
    }
    const verified = await verifyRecord(row, self, deps.cloudflare);
    if ("ok" in verified) return verified;
    resolved.set(binding.name, withDeclaredOptions(verified, binding));
  }
  if (missing.length > 0 && !input.provision) {
    return refuse(
      "SITE_BINDING_UNMAPPED",
      `No resource is mapped for ${missing.map((binding) => `"${binding.name}"`).join(", ")}`,
      missing[0]!.name,
    );
  }
  if (missing.some((binding) => binding.type !== "ratelimit" && binding.type !== "analytics_engine") && !deps.cloudflare) {
    return refuse("SITE_BINDING_UNMAPPED", "Cloudflare is not configured on this Morph deployment; site resources cannot be provisioned", missing[0]!.name);
  }

  // 2. Provision what has no row.
  const provisioned: ProvisionedSiteResource[] = [];
  for (const binding of missing) {
    if (binding.type === "send_email") continue;
    if (binding.type === "analytics_engine") {
      let dataset: string;
      try {
        dataset = siteResourceName(input.storefrontId, input.environment, binding.name);
      } catch (error) {
        return refuse("SITE_BINDING_UNMAPPED", errorText(error), binding.name);
      }
      if (!isSiteResourceName(dataset)) {
        return refuse("SITE_BINDING_DENIED", `Refusing to allocate ${dataset}: not a Morph site resource name`, binding.name);
      }
      const deny = denied(self, { name: dataset }, binding.name);
      if (deny) return deny;
      const inserted = await deps.store.insert({
        id: deps.newId(),
        storefrontId: input.storefrontId,
        environment: input.environment,
        bindingName: binding.name,
        type: "analytics_engine",
        resourceId: dataset,
        resourceName: dataset,
        createdByMorph: true,
        createdBy: null,
        createdAt: deps.now(),
      });
      if (inserted === "resource-taken") {
        return refuse("SITE_BINDING_UNMAPPED", `Binding "${binding.name}": ${dataset} is already mapped to another binding`, binding.name);
      }
      if (inserted === "inserted") {
        provisioned.push({ bindingName: binding.name, type: "analytics_engine", resourceId: dataset, resourceName: dataset, created: true });
        resolved.set(binding.name, { name: binding.name, type: "analytics_engine", dataset });
        continue;
      }
    } else if (binding.type === "ratelimit") {
      const allocated = await allocateRatelimitNamespace(input, binding, self, deps);
      if (allocated !== "binding-taken") {
        if ("ok" in allocated) return allocated;
        provisioned.push({ bindingName: binding.name, type: "ratelimit", resourceId: allocated.namespaceId, resourceName: null, created: true });
        resolved.set(binding.name, { name: binding.name, type: "ratelimit", namespaceId: allocated.namespaceId, limit: binding.limit, period: binding.period });
        continue;
      }
    } else {
      const made = await provisionResource(input, binding, self, deps.cloudflare!);
      if ("ok" in made) return made;
      const inserted = await deps.store.insert({
        id: deps.newId(),
        storefrontId: input.storefrontId,
        environment: input.environment,
        bindingName: binding.name,
        type: binding.type,
        resourceId: made.resourceId,
        resourceName: made.resourceName,
        createdByMorph: true,
        createdBy: null,
        createdAt: deps.now(),
      });
      if (inserted === "resource-taken") {
        return refuse("SITE_BINDING_UNMAPPED", `Binding "${binding.name}": ${made.resourceName} is already mapped to another binding`, binding.name);
      }
      if (inserted === "inserted") {
        provisioned.push({ bindingName: binding.name, type: binding.type, ...made });
        const verified = await verifyRecord(
          {
            id: "",
            storefrontId: input.storefrontId,
            environment: input.environment,
            bindingName: binding.name,
            type: binding.type,
            resourceId: made.resourceId,
            resourceName: made.resourceName,
            createdByMorph: true,
            createdBy: null,
            createdAt: "",
            updatedAt: "",
          },
          self,
          deps.cloudflare,
        );
        if ("ok" in verified) return verified;
        resolved.set(binding.name, verified);
        continue;
      }
    }
    // binding-taken: a concurrent publish or adopt mapped it first; bind the winner's row.
    const winner = (await deps.store.list(input.storefrontId, input.environment)).find((row) => row.bindingName === binding.name);
    if (!winner || winner.type !== binding.type) {
      return refuse("SITE_BINDING_UNMAPPED", `Binding "${binding.name}" changed while it was being provisioned; publish again`, binding.name);
    }
    const verified = await verifyRecord(winner, self, deps.cloudflare);
    if ("ok" in verified) return verified;
    resolved.set(binding.name, withDeclaredOptions(verified, binding));
  }

  return {
    ok: true,
    bindings: declared.map((binding) => resolved.get(binding.name)!),
    provisioned,
  };
}

/**
 * The deny lock again, on what a deployment plan is about to bind: for the
 * plan layer, so a row edited to point at Core's resources is refused at
 * deploy even if it got past everything else. Synchronous, no I/O.
 */
export function checkResolvedSiteBindingsAllowed(
  bindings: readonly ResolvedSiteBinding[],
  selfResourcesRaw: unknown,
): SiteBindingRefusal | null {
  const needsSelf = bindings.some((binding) => binding.type !== "send_email");
  if (!needsSelf) return null;
  const parsed = readMorphSelfResources(selfResourcesRaw);
  if (!parsed.ok) {
    return refuse("SITE_BINDING_DENIED", `Morph cannot tell its own resources apart (${parsed.problem}); nothing is bound`);
  }
  for (const binding of bindings) {
    const candidate =
      binding.type === "d1"
        ? { id: binding.databaseId, name: binding.databaseName }
        : binding.type === "r2"
          ? { name: binding.bucketName }
          : binding.type === "kv"
            ? { id: binding.namespaceId }
            : binding.type === "analytics_engine"
              ? { name: binding.dataset }
              : binding.type === "ratelimit"
                ? { id: binding.namespaceId }
                : null;
    if (!candidate) continue;
    const deny = denied(parsed.resources, candidate, binding.name);
    if (deny) return deny;
  }
  return null;
}
