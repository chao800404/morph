import type { SiteEnvironment } from "./site-binding-types";

/** Every resource Morph provisions for a site starts with this; nothing else is created. */
export const SITE_RESOURCE_PREFIX = "morph-site-";

/** R2 bucket names are the strictest of the three: 3-63 of [a-z0-9-], no leading/trailing hyphen. */
const MAX_NAME_LENGTH = 63;
const STOREFRONT_SEGMENT_LENGTH = 12;

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The storefront's part of a resource name: its id's first 12 letters and
 * digits. One deployment serves one merchant, so the segment only has to keep
 * a later second storefront's resources apart, and the full id would leave a
 * binding name no room under R2's 63 characters.
 */
export function siteStorefrontSegment(storefrontId: string): string {
  const segment = storefrontId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, STOREFRONT_SEGMENT_LENGTH);
  if (segment.length < 4) {
    throw new Error(`Storefront id "${storefrontId}" cannot form a site resource name`);
  }
  return segment;
}

/**
 * `morph-site-<storefront>-<env>-<binding>`, deterministic, so a publish that
 * created a resource and then failed finds the same one next time. A binding
 * part too long to fit is cut and suffixed with a hash of the full binding
 * name, so two long names never collide.
 */
export function siteResourceName(
  storefrontId: string,
  environment: SiteEnvironment,
  bindingName: string,
): string {
  const head = `${SITE_RESOURCE_PREFIX}${siteStorefrontSegment(storefrontId)}-${environment}-`;
  const binding = slug(bindingName);
  if (!binding) throw new Error(`Binding name "${bindingName}" cannot form a site resource name`);
  if (head.length + binding.length <= MAX_NAME_LENGTH) return `${head}${binding}`;
  const hash = fnv1a(bindingName);
  const room = MAX_NAME_LENGTH - head.length - hash.length - 1;
  const cut = binding.slice(0, room).replace(/-+$/g, "");
  return `${head}${cut}-${hash}`;
}

/** Whether a name is one Morph could have provisioned (the only names provisioning creates). */
export function isSiteResourceName(name: string): boolean {
  return (
    name.startsWith(SITE_RESOURCE_PREFIX) &&
    name.length <= MAX_NAME_LENGTH &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
  );
}
