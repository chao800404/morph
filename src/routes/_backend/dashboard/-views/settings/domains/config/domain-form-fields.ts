import type { FormField } from "@/lib/validations/form";

/**
 * The published pages a hostname can serve, as
 * `listStorefrontDomainRouteOptions` answers: each with the hostname that
 * already serves it, or null.
 */
export type DomainRouteOptions = {
  available: boolean;
  reason: string | null;
  routes: ReadonlyArray<{ path: string; hostname: string | null }>;
};

/**
 * The select's value for "no single page". A select option cannot be empty,
 * and this can never be a route path: those start with "/".
 */
export const WHOLE_STOREFRONT_CHOICE = "whole-storefront";

/** The route path a form's choice names, or null for the whole storefront. */
export const routePathFromChoice = (
  value: FormDataEntryValue | null,
): string | null => {
  const choice = typeof value === "string" ? value : "";
  return choice === "" || choice === WHOLE_STOREFRONT_CHOICE ? null : choice;
};

/** The shared select accepts at most this many options. */
const MAX_OPTIONS = 100;

const ROUTE_DESCRIPTION =
  "Serve one published page, and every page under it, at this hostname. The page moves there: its address on the primary domain redirects to the subdomain. Customers sign in separately on each hostname.";

/**
 * The page choice: the whole storefront, then every published page no other
 * hostname serves. `own` is the hostname being edited, whose pages stay
 * offered, and `current` its route, kept selectable even when the live
 * release no longer has it.
 */
const routeField = (
  routes: DomainRouteOptions | undefined,
  own: string | null,
  current: string | null,
): FormField => {
  const free = (routes?.available ? routes.routes : [])
    .filter((route) => route.hostname === null || route.hostname === own)
    .map((route) => route.path)
    .filter((path) => path !== current);
  const paths = [...(current ? [current] : []), ...free]
    .slice(0, MAX_OPTIONS - 1)
    .sort();
  return {
    type: "select",
    name: "routePath",
    label: "Serves",
    description:
      routes && !routes.available && routes.reason
        ? `${routes.reason}.`
        : ROUTE_DESCRIPTION,
    value: current ?? WHOLE_STOREFRONT_CHOICE,
    options: [
      { label: "Whole storefront", value: WHOLE_STOREFRONT_CHOICE },
      ...paths.map((path) => ({ label: path, value: path })),
    ],
  };
};

export const domainFormFields = (routes?: DomainRouteOptions): FormField[] => [
  {
    type: "input",
    name: "hostname",
    label: "Domain",
    placeholder: "shop.example.com",
    description: "Enter the hostname only, without https:// or a path.",
    required: true,
    autoFocus: true,
  },
  // Offered once there is a published page to choose; until then a new
  // hostname serves the whole storefront, as it always has.
  ...(routes?.available && routes.routes.some((route) => !route.hostname)
    ? [routeField(routes, null, null)]
    : []),
];

/** The fields of "Assign page" for a connected hostname. */
export const domainRouteFormFields = (
  domain: {
    id: string;
    hostname: string;
    routePath: string | null;
    updatedAt: string;
  },
  routes?: DomainRouteOptions,
): FormField[] => [
  { type: "hidden", name: "id", value: domain.id },
  // The version this dialog was opened on: a row changed since is refused.
  { type: "hidden", name: "expectedUpdatedAt", value: domain.updatedAt },
  routeField(routes, domain.hostname, domain.routePath),
];
