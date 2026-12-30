import { z } from "zod";

/**
 * Input rules for the secrets vault (Settings > 私密金鑰).
 *
 * Client-safe: the form and the server functions read the same schema. The
 * name becomes a Worker environment variable in PR-B, so it follows the
 * shell/Workers shape, and `MORPH_*` is reserved for values Morph injects
 * itself.
 */

/** The environments a vault value can belong to. Preview has none, by decision. */
export const STOREFRONT_SECRET_ENVIRONMENTS = ["publish"] as const;

/** The kinds an administrator may write. `morph-server-key` is Morph's own (PR-D). */
export const STOREFRONT_SECRET_WRITABLE_KINDS = ["site", "platform"] as const;

export const STOREFRONT_SECRET_NAME_MAX = 64;
/** Cloudflare's per-secret limit is 5 KiB; values are capped in characters below it. */
export const STOREFRONT_SECRET_VALUE_MAX = 4096;
/** A storefront environment holds at most this many secrets (bounded list). */
export const STOREFRONT_SECRET_MAX_PER_ENVIRONMENT = 100;
export const STOREFRONT_SECRET_RESERVED_PREFIX = "MORPH_";

const NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

export const isReservedStorefrontSecretName = (name: string): boolean =>
  name.toUpperCase().startsWith(STOREFRONT_SECRET_RESERVED_PREFIX);

export const storefrontSecretNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(STOREFRONT_SECRET_NAME_MAX, `A name can be at most ${STOREFRONT_SECRET_NAME_MAX} characters`)
  .regex(NAME_PATTERN, "A name can only use uppercase letters, digits and underscores, and cannot start with a digit")
  .refine(
    (name) => !isReservedStorefrontSecretName(name),
    `Names starting with ${STOREFRONT_SECRET_RESERVED_PREFIX} are reserved for Morph`,
  );

export const storefrontSecretEnvironmentSchema = z.enum(
  STOREFRONT_SECRET_ENVIRONMENTS,
);

/**
 * `expectedValueVersion` is the OCC basis: `null` means "this name has no
 * value now" (adding), a number is the `valueVersion` the editor last saw
 * (replacing). Either way a write that finds anything else is refused.
 */
export const setStorefrontSecretInputSchema = z.object({
  name: storefrontSecretNameSchema,
  environment: storefrontSecretEnvironmentSchema.default("publish"),
  kind: z.enum(STOREFRONT_SECRET_WRITABLE_KINDS).default("site"),
  value: z
    .string()
    .min(1, "Enter a value")
    .max(STOREFRONT_SECRET_VALUE_MAX, `A value can be at most ${STOREFRONT_SECRET_VALUE_MAX} characters`),
  expectedValueVersion: z.number().int().positive().nullable(),
});

/** The switch keeps the value, so it names the value the admin was shown. */
export const setSecretPreviewReadableInputSchema = z.object({
  name: storefrontSecretNameSchema,
  readable: z.boolean(),
  expectedValueVersion: z.number().int().positive(),
});
export type SetSecretPreviewReadableInput = z.infer<
  typeof setSecretPreviewReadableInputSchema
>;

export const clearStorefrontSecretInputSchema = z.object({
  name: storefrontSecretNameSchema,
  environment: storefrontSecretEnvironmentSchema.default("publish"),
  expectedValueVersion: z.number().int().positive(),
});

export const listStorefrontSecretsInputSchema = z.object({
  environment: storefrontSecretEnvironmentSchema.default("publish"),
});

export type SetStorefrontSecretInput = z.infer<
  typeof setStorefrontSecretInputSchema
>;
export type ClearStorefrontSecretInput = z.infer<
  typeof clearStorefrontSecretInputSchema
>;

/**
 * "Redeploy the site to apply secrets": the live release the admin saw. A
 * release that is no longer live refuses the redeploy (the activation CAS),
 * so a redeploy can never put back a release a publish replaced.
 */
export const redeploySiteForSecretsInputSchema = z.object({
  expectedActiveReleaseId: z.string().uuid(),
});
