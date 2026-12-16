import { z } from "zod";
import {
  mappedRoutePathProblem,
  normalizeMappedRoutePath,
} from "@/lib/storefront/subdomain-mapping";
import { idSchema, idsSchema, listParamsSchema } from "./commerce";

export const normalizeHostname = (value: string) =>
  value.trim().toLowerCase().replace(/\.$/, "");

const hostnamePattern =
  /^(?=.{1,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const hostnameSchema = z
  .string()
  .transform(normalizeHostname)
  .refine((value) => hostnamePattern.test(value), {
    message: "Enter a hostname such as shop.example.com",
  });

export const listStorefrontDomainsInputSchema = listParamsSchema(
  ["hostname", "createdAt", "updatedAt"],
  { sortBy: "createdAt" },
);
/**
 * The Theme route a hostname serves as its root (a page subdomain): a fixed
 * page path, never the home page or one of Core's own paths
 * (`mappedRoutePathProblem`).
 */
export const mappedRoutePathSchema = z
  .string()
  .transform(normalizeMappedRoutePath)
  .superRefine((value, context) => {
    const problem = mappedRoutePathProblem(value);
    if (problem) context.addIssue({ code: "custom", message: problem });
  });

/** A form's empty choice is "no route", the same as leaving it out. */
const emptyAs = <T>(empty: T) => (value: unknown) =>
  value === "" || value === null || value === undefined ? empty : value;

export const createStorefrontDomainInputSchema = z.object({
  hostname: hostnameSchema,
  routePath: z.preprocess(emptyAs(undefined), mappedRoutePathSchema.optional()),
});
/**
 * Assigns a connected hostname to a page (`routePath`), moves it to another,
 * or clears it (null). `expectedUpdatedAt` is the row's `updatedAt` as the
 * caller read it: a row changed since then is refused, not overwritten.
 */
export const updateStorefrontDomainRouteInputSchema = z.object({
  id: idSchema("storefront domain"),
  routePath: z.preprocess(
    (value) => (value === "" ? null : value),
    mappedRoutePathSchema.nullable(),
  ),
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
});
export const setPrimaryStorefrontDomainInputSchema = z.object({
  id: idSchema("storefront domain"),
});
export const deleteStorefrontDomainsInputSchema =
  idsSchema("storefront domain");
