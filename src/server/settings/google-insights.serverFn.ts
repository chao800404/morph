import {
  GOOGLE_KEY_NAME,
  googleInsightsInputSchema,
  type GoogleInsightsAnswer,
} from "@/lib/google-insights/google-insights";
import { readGoogleInsights } from "@/lib/google-insights/google-insights.server";
import { GoogleAccessError } from "@/lib/google-insights/google-service-account.server";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { readSecretForPlatform } from "@/lib/storefront/secrets/storefront-secrets.server";
import { createServerFn } from "@tanstack/react-start";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";

/** Settings > Google and the dashboard's traffic cards. */
export const getGoogleInsights = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(googleInsightsInputSchema, data ?? {}),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const none: GoogleInsightsAnswer = { insights: null };
    try {
      const active = await storefrontPageDal.activeStorefront();
      if (!active) return ok("No site yet", none);
      const key = await readSecretForPlatform(
        active.id,
        "publish",
        GOOGLE_KEY_NAME,
      );
      if (!key) return ok("No Google key saved", none);
      const storefront = await storefrontDal.findActive(active.id);
      const answer: GoogleInsightsAnswer = {
        insights: await readGoogleInsights({
          key,
          domain: storefront?.domain ?? null,
          refresh: input.data.refresh,
        }),
      };
      return ok("Google figures fetched", answer);
    } catch (error) {
      if (error instanceof GoogleAccessError) {
        return fail(error.message, { error: "GOOGLE_KEY_REFUSED" });
      }
      // Raised beside a secret: its name is logged, never its message.
      console.error(
        "Google insights error:",
        error instanceof Error ? error.name : "unknown error",
      );
      return fail("Google did not answer. Try again later.", {
        error: "GET_FAILED",
      });
    }
  });
