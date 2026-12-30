import { env } from "cloudflare:workers";
import {
  CLOUDFLARE_BILLING_TOKEN_NAME,
  cloudflareUsageInputSchema,
  type CloudflareUsage,
} from "@/lib/cloudflare-usage/cloudflare-usage";
import {
  CloudflareUsageError,
  readCloudflareUsage,
} from "@/lib/cloudflare-usage/cloudflare-usage.server";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { readSecretForPlatform } from "@/lib/storefront/secrets/storefront-secrets.server";
import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";

/** Settings > Usage & costs. `usage` is null until a billing token is saved. */
export const getCloudflareUsage = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(cloudflareUsageInputSchema, data ?? {}),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const none: { usage: CloudflareUsage | null } = { usage: null };
    try {
      const accountId = (env as unknown as Record<string, unknown>)
        .CLOUDFLARE_ACCOUNT_ID;
      if (typeof accountId !== "string" || !accountId) {
        return fail("This deployment has no Cloudflare account ID set.", {
          error: "ACCOUNT_NOT_CONFIGURED",
        });
      }
      const storefront = await storefrontPageDal.activeStorefront();
      const token =
        storefront &&
        (await readSecretForPlatform(
          storefront.id,
          "publish",
          CLOUDFLARE_BILLING_TOKEN_NAME,
        ));
      if (!token) return ok("No billing token saved", none);
      const usage: CloudflareUsage | null = await readCloudflareUsage({
        accountId,
        token,
        ...input.data,
      });
      return ok("Usage fetched", { usage });
    } catch (error) {
      if (error instanceof CloudflareUsageError) {
        return fail(error.message, { error: error.code });
      }
      // Raised beside a secret: its name is logged, never its message.
      console.error(
        "Cloudflare usage error:",
        error instanceof Error ? error.name : "unknown error",
      );
      return fail("Could not read the usage. Try again later.", {
        error: "GET_FAILED",
      });
    }
  });
