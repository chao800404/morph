import { fail, ok, parseInput } from "@/lib/db/server-result";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { SecretsKeyError } from "@/lib/storefront/secrets/secret-crypto";
import {
  StorefrontSecretConflictError,
  StorefrontSecretLimitError,
} from "@/lib/storefront/secrets/secret-errors";
import {
  clearStorefrontSecretValue,
  listStorefrontSecrets as listSecrets,
  setSiteSecretPreviewReadable,
  setStorefrontSecretValue,
} from "@/lib/storefront/secrets/storefront-secrets.server";
import {
  clearStorefrontSecretInputSchema,
  listStorefrontSecretsInputSchema,
  setSecretPreviewReadableInputSchema,
  setStorefrontSecretInputSchema,
} from "@/lib/validations/storefront-secret";
import { createServerFn } from "@tanstack/react-start";
import { secretsAdminMiddleware } from "../middleware/auth.middleware";

/**
 * Settings > 私密金鑰. Write-only: set/replace, clear and a list of names
 * with their last four characters. No function here returns a value, its
 * ciphertext or its IV; `storefront-secrets.serverFn.test.ts` asserts that
 * over every export.
 */

const noStorefront = () =>
  fail("Create the site before setting secrets", { error: "NOT_FOUND" });

/**
 * A refused write as the form renders it. Anything unexpected is logged by
 * its name only and answered generically: an error raised next to a value
 * is not something to echo to the browser.
 */
const refusal = (scope: string, error: unknown, code: string) => {
  if (error instanceof SecretsKeyError) {
    return fail(
      `The secret store has no encryption key, so nothing can be saved. ${error.message}`,
      { error: error.code },
    );
  }
  if (
    error instanceof StorefrontSecretConflictError ||
    error instanceof StorefrontSecretLimitError
  ) {
    return fail(error.message, { error: error.code });
  }
  console.error(
    `${scope}:`,
    error instanceof Error ? error.name : "unknown error",
  );
  return fail("Could not save the secret. Try again later", { error: code });
};

export const listStorefrontSecretsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(listStorefrontSecretsInputSchema, data ?? {}),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      return ok("Secrets fetched", {
        secrets: await listSecrets(storefront.id, input.data.environment),
      });
    } catch (error) {
      return refusal("List storefront secrets error", error, "LIST_FAILED");
    }
  });

export const setStorefrontSecretFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(setStorefrontSecretInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const saved = await setStorefrontSecretValue({
        storefrontId: storefront.id,
        actorId: context.user.id,
        input: input.data,
      });
      return ok(saved.action === "replace" ? "Secret replaced" : "Secret added", {
        name: saved.name,
        valueVersion: saved.valueVersion,
      });
    } catch (error) {
      return refusal("Set storefront secret error", error, "SAVE_FAILED");
    }
  });

export const clearStorefrontSecretFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(clearStorefrontSecretInputSchema, data),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const cleared = await clearStorefrontSecretValue({
        storefrontId: storefront.id,
        actorId: context.user.id,
        input: input.data,
      });
      return ok("Secret cleared", {
        name: cleared.name,
        valueVersion: cleared.valueVersion,
      });
    } catch (error) {
      return refusal("Clear storefront secret error", error, "CLEAR_FAILED");
    }
  });

/** Whether previews hand a site secret's value to the site's own code. */
export const setSecretPreviewReadableFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(setSecretPreviewReadableInputSchema, data),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      await setSiteSecretPreviewReadable({
        storefrontId: storefront.id,
        actorId: context.user.id,
        input: input.data,
      });
      return ok(
        input.data.readable
          ? "Previews started from now on can read it"
          : "Previews started from now on cannot read it",
        { name: input.data.name },
      );
    } catch (error) {
      return refusal("Set secret preview access error", error, "SAVE_FAILED");
    }
  });
