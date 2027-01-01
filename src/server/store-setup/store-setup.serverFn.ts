import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import {
  chooseSiteInputSchema,
  finishStoreSetupInputSchema,
  skipSetupTaskInputSchema,
} from "@/lib/store-setup/store-setup";
import { storeSetupDal } from "@/lib/store-setup/store-setup.dal";
import {
  finishStoreSetup as finish,
  readSetupTasks,
  StoreSetupError,
} from "@/lib/store-setup/store-setup.service";
import {
  commerceAdminMiddleware,
  commerceReadMiddleware,
} from "../middleware/auth.middleware";

/** Also asked by staff who may not finish it: the menu depends on it. */
export const getStoreSetup = createServerFn({ method: "GET" })
  .middleware([commerceReadMiddleware])
  .handler(async () => ok("Store setup read", await storeSetupDal.read()));

export const getSetupTasks = createServerFn({ method: "GET" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => ok("Setup tasks read", await readSetupTasks()));

export const finishStoreSetup = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(finishStoreSetupInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      await finish(input.data);
      return ok("Your site is set up", null);
    } catch (error) {
      if (error instanceof StoreSetupError) {
        return fail(error.message, { error: "SETUP_REFUSED" });
      }
      return failure(
        "Finish store setup error",
        error,
        "SETUP_FAILED",
        "The setup could not be saved",
      );
    }
  });

export const chooseSite = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(chooseSiteInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const { siteSource, siteFramework } = input.data;
    await storeSetupDal.finishSite({
      siteSource,
      siteFramework: siteSource === "template" ? siteFramework : null,
    });
    return ok("Your new site is ready to edit", null);
  });

export const skipSetupTask = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(skipSetupTaskInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    await storeSetupDal.setTaskSkipped(input.data.id, input.data.skipped);
    return ok(input.data.skipped ? "Task removed" : "Task put back", null);
  });

const leaveInputSchema = z.object({ stage: z.enum(["guide", "site", "checklist"]) });

export const leaveStoreSetup = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(leaveInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    await storeSetupDal.leave(input.data.stage);
    return ok("Closed", null);
  });

export const showSetupList = createServerFn({ method: "POST" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    await storeSetupDal.showList();
    return ok("The setup list is back", null);
  });
