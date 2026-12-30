import { fail, ok, parseInput } from "@/lib/db/server-result";
import { readGoogleConnection } from "@/lib/google-insights/google-connection.server";
import { GoogleAccessError } from "@/lib/google-insights/google-oauth.server";
import {
  addKeyEvent,
  createGoogleStream as createStream,
  readGoogleStreams,
  readKeyEvents,
} from "@/lib/google-insights/google-streams.server";
import {
  applyGoogleTagInputSchema,
  createGoogleStreamInputSchema,
  keyEventsInputSchema,
  markKeyEventInputSchema,
  planGoogleTagInputSchema,
  type GoogleStreamsAnswer,
} from "@/lib/google-insights/google-tag-settings";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import { createServerFn } from "@tanstack/react-start";
import {
  commerceAdminMiddleware,
  secretsAdminMiddleware,
} from "../middleware/auth.middleware";
import {
  applyGoogleTagCore,
  GoogleTagError,
  planGoogleTagCore,
  readGoogleTagCore,
  type GoogleTagDeps,
} from "./google-tag.service";

/** Marketing > Google: the tag in the site's source, and its GA4 property. */

const deps: GoogleTagDeps = {
  target: async () => {
    const site = await storefrontDal.findActive();
    return site?.activeThemeId
      ? { storefrontId: site.id, themeId: site.activeThemeId }
      : null;
  },
  readSource: async (storefrontId, themeId) => {
    const [source, workspace] = await Promise.all([
      themeSourceStore.getSourceSnapshot(storefrontId, themeId),
      themeSourceStore.getWorkspaceSnapshotWithGeneration(
        storefrontId,
        themeId,
      ),
    ]);
    if (!source || !workspace) return null;
    const read = new Set(source.files.map(({ path }) => path));
    return {
      ...source,
      unread: workspace.entries.flatMap(({ path }) =>
        read.has(path) ? [] : [path],
      ),
    };
  },
  save: (storefrontId, themeId, files, options) =>
    themeSourceStore.saveFilesBatch(storefrontId, themeId, files, options),
};

function refusal(error: unknown, message: string) {
  if (error instanceof GoogleTagError) {
    return fail(error.message, { error: error.code });
  }
  if (error instanceof GoogleAccessError) {
    return fail(error.message, { error: "GOOGLE_REFUSED" });
  }
  if (
    error instanceof Error &&
    /CONFLICT_(?:SOURCE_GENERATION|VERSION)_MISMATCH/.test(error.message)
  ) {
    return fail(
      "The site's code changed meanwhile, so nothing was written. Review the changes again.",
      { error: "SOURCE_GENERATION_CONFLICT" },
    );
  }
  // A Google error may be raised beside a token: only its name is logged.
  console.error(
    "Google tag error:",
    error instanceof Error ? error.name : "unknown error",
  );
  return fail(message, { error: "FAILED" });
}

export const getGoogleTag = createServerFn({ method: "GET" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      return ok("Google tag read", await readGoogleTagCore(deps));
    } catch (error) {
      return refusal(error, "Could not read the site's code. Try again later.");
    }
  });

export const planGoogleTag = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(planGoogleTagInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      return ok(
        "Changes ready",
        await planGoogleTagCore(deps, input.data.settings),
      );
    } catch (error) {
      return refusal(error, "Could not read the site's code. Try again later.");
    }
  });

export const applyGoogleTag = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(applyGoogleTagInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      await applyGoogleTagCore(deps, {
        ...input.data,
        actorUserId: context.session?.user?.id,
      });
      return ok("Saved to the draft", {});
    } catch (error) {
      return refusal(error, "Could not save. Nothing was changed.");
    }
  });

async function access() {
  const site = await storefrontDal.findActive();
  const connection = site && (await readGoogleConnection(site.id));
  if (!site || !connection?.account) {
    throw new GoogleAccessError("Connect Google first.");
  }
  const { account, ...client } = connection;
  return {
    site,
    account,
    google: { client, refreshToken: account.refreshToken },
  };
}

const siteUrl = (domain: string | null) =>
  domain ? `https://${domain}` : null;

export const getGoogleStreams = createServerFn({ method: "GET" })
  .middleware([commerceAdminMiddleware])
  .handler(async () => {
    try {
      const { site, account, google } = await access();
      const { accounts, streams, more } = await readGoogleStreams(google);
      const answer: GoogleStreamsAnswer = {
        accounts,
        streams,
        more,
        canEdit: account.canEdit === true,
        url: siteUrl(site.domain),
      };
      return ok("Google Analytics streams read", answer);
    } catch (error) {
      return refusal(error, "Google did not answer. Try again later.");
    }
  });

/** Changes the merchant's Google account, so it is held to the same few. */
export const createGoogleStream = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(createGoogleStreamInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { site, google } = await access();
      const url = siteUrl(site.domain);
      if (!url) {
        return fail("Give the site a domain first: a stream is for one.", {
          error: "NO_DOMAIN",
        });
      }
      return ok(
        "Property created",
        await createStream({ ...google, ...input.data, name: site.name, url }),
      );
    } catch (error) {
      return refusal(error, "Google did not answer. Try again later.");
    }
  });

export const getKeyEvents = createServerFn({ method: "GET" })
  .validator((data: unknown) => parseInput(keyEventsInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { google } = await access();
      return ok(
        "Key events read",
        await readKeyEvents({ ...google, id: input.data.id }),
      );
    } catch (error) {
      return refusal(error, "Google did not answer. Try again later.");
    }
  });

export const markKeyEvent = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(markKeyEventInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const { google } = await access();
      return ok(
        "Key event added",
        await addKeyEvent({ ...google, ...input.data }),
      );
    } catch (error) {
      return refusal(error, "Google did not answer. Try again later.");
    }
  });
