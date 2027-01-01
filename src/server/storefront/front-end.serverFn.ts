import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { DEFAULT_STORE_ID } from "@/lib/currency/dal/currency.dal";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import {
  FrontEndChangedError,
  storefrontFrontEndDal,
} from "@/lib/storefront/dal/storefront-front-end.dal";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { confirmPassword } from "../auth/confirm-password.server";
import type { AuthWithAdmin } from "../auth/helpers";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";

// These are the CMS's own: signed in as the administrator, in a browser. They
// are not in `@morph/sdk`, and no API key reaches them.

const deleteInputSchema = z.object({
  storefrontId: z.string().min(1),
  /** The front end the administrator was looking at. */
  themeId: z.string().min(1),
  password: z.string().min(1, "Enter your password").max(256),
});
const restoreInputSchema = deleteInputSchema.extend({
  restoreThemeId: z.string().min(1),
});

const CHANGED = "The site changed in the meantime. Reload the page.";

async function refusedPassword(
  context: { auth: AuthWithAdmin; user: { id: string } },
  password: string,
) {
  const check = await confirmPassword({
    auth: context.auth,
    headers: getRequest().headers,
    userId: context.user.id,
    password,
  });
  if (check === "confirmed") return null;
  return check === "locked"
    ? fail("Too many wrong passwords. Try again in 15 minutes.", {
        error: "PASSWORD_LOCKED",
      })
    : fail("The password is not correct", { error: "PASSWORD_WRONG" });
}

/** The change is made by now: a mail that fails does not undo it. */
async function tellAdmin(email: string, change: "deleted" | "restored") {
  try {
    const { sendFrontEndChangedEmail } = await import("@/lib/email");
    const sent = await sendFrontEndChangedEmail({ email, change });
    if (!sent.success) console.error("Front end mail was not sent");
  } catch (error) {
    console.error("Front end mail error:", error);
  }
}

export const listDeletedFrontEnds = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    parseInput(deleteInputSchema.pick({ storefrontId: true }), data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    return ok(
      "Deleted front ends read",
      await storefrontFrontEndDal.listDeleted(input.data.storefrontId),
    );
  });

export const deleteFrontEnd = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(deleteInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, password } = input.data;
    try {
      const refused = await refusedPassword(context, password);
      if (refused) return refused;
      const site = await storefrontDal.findActive(storefrontId);
      if (!site) return fail(CHANGED, { error: "FRONT_END_CHANGED" });
      await storefrontFrontEndDal.remove({
        storefrontId,
        themeId,
        userId: context.user.id,
        storeId: DEFAULT_STORE_ID,
      });
      // The next visit does this too, when it fails here.
      await storefrontDal
        .ensureDefault(site.salesChannelId)
        .catch((error: unknown) => {
          console.error("New front end error:", error);
        });
      await tellAdmin(context.user.email, "deleted");
      return ok("The front end was deleted", null);
    } catch (error) {
      if (error instanceof FrontEndChangedError) {
        return fail(CHANGED, { error: "FRONT_END_CHANGED" });
      }
      return failure(
        "Delete front end error",
        error,
        "FRONT_END_DELETE_FAILED",
        "The front end could not be deleted",
      );
    }
  });

export const restoreFrontEnd = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(restoreInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { password, ...target } = input.data;
    try {
      const refused = await refusedPassword(context, password);
      if (refused) return refused;
      await storefrontFrontEndDal.restore({
        ...target,
        userId: context.user.id,
      });
      await tellAdmin(context.user.email, "restored");
      return ok("The front end was restored", null);
    } catch (error) {
      if (error instanceof FrontEndChangedError) {
        return fail(CHANGED, { error: "FRONT_END_CHANGED" });
      }
      return failure(
        "Restore front end error",
        error,
        "FRONT_END_RESTORE_FAILED",
        "The front end could not be restored",
      );
    }
  });
