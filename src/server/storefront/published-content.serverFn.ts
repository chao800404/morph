import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";
import { getThemeFileInputSchema } from "@/lib/validations/storefront-theme-file";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const readPublishedFileInputSchema = getThemeFileInputSchema.extend({
  releaseId: z.string().min(1).max(200),
});
const readPublishedSectionInputSchema = z.object({
  storefrontId: z.string().min(1).max(200),
  themeId: z.string().min(1).max(200),
  releaseId: z.string().min(1).max(200),
  templateId: z.string().min(1).max(200),
  sectionId: z.string().min(1).max(200),
});

/** The release the site serves, if it is the one asked for. */
async function liveRelease(asked: {
  storefrontId: string;
  themeId: string;
  releaseId: string;
}) {
  const release = await storefrontReleaseDal.getActive(asked.storefrontId);
  return release?.id === asked.releaseId && release.themeId === asked.themeId
    ? release
    : null;
}

const notLive = () =>
  fail("This is no longer the published version", { error: "NOT_FOUND" });

/** One file's text as the live release was made from it. Writes nothing. */
export const readPublishedThemeFile = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(readPublishedFileInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { storefrontId, themeId, path } = input.data;
      const release = await liveRelease(input.data);
      if (!release) return notLive();
      return ok("Published file read", {
        content: await themeRevisionStore.readRevisionTextFile(
          storefrontId,
          themeId,
          release.sourceRevisionId,
          path,
        ),
      });
    } catch (error) {
      return failure(
        "Read published file error",
        error,
        "GET_FAILED",
        "Failed to read the published file",
      );
    }
  });

/** One section's values as the live release shows them. Writes nothing. */
export const readPublishedSection = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(readPublishedSectionInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { themeId, templateId, sectionId } = input.data;
      const release = await liveRelease(input.data);
      if (!release) return notLive();
      const props = release.contentPublicationId
        ? await storefrontContentPublicationDal.readPublishedSectionProps({
            publicationId: release.contentPublicationId,
            themeId,
            templateId,
            sectionId,
          })
        : null;
      // As text: what a section holds is any JSON.
      return ok("Published section read", {
        props: props === null ? null : JSON.stringify(props),
      });
    } catch (error) {
      return failure(
        "Read published section error",
        error,
        "GET_FAILED",
        "Failed to read the published content",
      );
    }
  });
