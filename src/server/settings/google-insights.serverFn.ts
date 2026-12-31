import {
  changeGoogleConnection,
  readGoogleConnection,
} from "@/lib/google-insights/google-connection.server";
import {
  finishGoogleConnectInputSchema,
  GOOGLE_CALLBACK_PATH,
  googleClientInputSchema,
  googleInsightsInputSchema,
  startGoogleConnectInputSchema,
  type GoogleInsights,
  type GoogleInsightsAnswer,
} from "@/lib/google-insights/google-insights";
import { readGoogleInsights } from "@/lib/google-insights/google-insights.server";
import { setUpSearchSite } from "@/lib/google-insights/google-search-setup.server";
import {
  finishGoogleSignIn,
  GoogleAccessError,
  googleSignInUrl,
  revokeGoogleAccess,
} from "@/lib/google-insights/google-oauth.server";
import { fail, ok, parseInput } from "@/lib/db/server-result";
import { addTextRecord } from "@/lib/storefront/cloudflare-domain.server";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import {
  StorefrontSecretConflictError,
  StorefrontSecretLimitError,
} from "@/lib/storefront/secrets/secret-errors";
import { createServerFn } from "@tanstack/react-start";
import {
  deleteCookie,
  getCookie,
  getRequest,
  setCookie,
} from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";
import {
  commerceAdminMiddleware,
  secretsAdminMiddleware,
} from "../middleware/auth.middleware";
import {
  DEFAULT_DEV_ORIGIN,
  resolvePublicOrigin,
  type PublicOriginEnv,
} from "../public-origin";

/**
 * Marketing > Google and the dashboard's traffic card. No answer here holds the
 * client secret or a token.
 */

const SIGN_IN_SECONDS = 600;

/** The same address for the sign-in, the exchange and the setup steps. */
function redirectUri(): string {
  const bindings = env as unknown as PublicOriginEnv;
  const origin = resolvePublicOrigin({
    env: bindings,
    configured: bindings.PUBLIC_URL ?? DEFAULT_DEV_ORIGIN,
    requestUrl: getRequest().url,
  });
  return new URL(GOOGLE_CALLBACK_PATH, origin).href;
}

/**
 * Holds the sign-in to the browser that began it, so nobody can have an
 * administrator finish a sign-in to another account. Google sends the browser
 * back to a page, and the page's own request carries the cookie: Strict is
 * enough.
 */
function stateCookie() {
  const secure = new URL(getRequest().url).protocol === "https:";
  return {
    name: secure ? "__Host-google_connect" : "google_connect",
    options: {
      httpOnly: true,
      secure,
      sameSite: "strict" as const,
      path: "/",
    },
  };
}

const noSite = () =>
  fail("Create the site before connecting Google.", { error: "NOT_FOUND" });

/** Anything unexpected is raised beside a secret: only its name is logged. */
function refusal(error: unknown, message: string) {
  if (error instanceof GoogleAccessError) {
    return fail(error.message, { error: "GOOGLE_REFUSED" });
  }
  if (
    error instanceof StorefrontSecretConflictError ||
    error instanceof StorefrontSecretLimitError
  ) {
    return fail(error.message, { error: error.code });
  }
  // By name: the crypto module is imported by the vault's own files only.
  if (error instanceof Error && error.name === "SecretsKeyError") {
    return fail(
      `The secret store has no encryption key, so nothing can be saved. ${error.message}`,
      { error: "SECRETS_KEY" },
    );
  }
  console.error(
    "Google connection error:",
    error instanceof Error ? error.name : "unknown error",
  );
  return fail(message, { error: "FAILED" });
}

export const getGoogleInsights = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(googleInsightsInputSchema, data ?? {}),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const active = await storefrontPageDal.activeStorefront();
      const connection = active && (await readGoogleConnection(active.id));
      let insights: GoogleInsights | null = null;
      let problem: string | null = null;
      if (active && connection?.account) {
        try {
          insights = await readGoogleInsights({
            client: connection,
            refreshToken: connection.account.refreshToken,
            domain: (await storefrontDal.findActive(active.id))?.domain ?? null,
            refresh: input.data.refresh,
          });
        } catch (error) {
          problem = refusal(
            error,
            "Google did not answer. Try again later.",
          ).message;
        }
      }
      const answer: GoogleInsightsAnswer = {
        redirectUri: redirectUri(),
        clientId: connection?.clientId ?? null,
        email: connection?.account?.email ?? null,
        canAddSite: connection?.account?.canAddSite === true,
        insights,
        problem,
      };
      return ok("Google connection fetched", answer);
    } catch (error) {
      return refusal(error, "Could not read the connection. Try again later.");
    }
  });

/** A new client ends the connection: a permission belongs to one client. */
export const saveGoogleClient = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(googleClientInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const active = await storefrontPageDal.activeStorefront();
      if (!active) return noSite();
      await changeGoogleConnection(
        { storefrontId: active.id, actorId: context.user.id },
        () => ({ ...input.data, account: null }),
      );
      return ok("Google client saved", { clientId: input.data.clientId });
    } catch (error) {
      return refusal(error, "Could not save the client. Try again later.");
    }
  });

/** Answers with Google's sign-in page for the browser to go to. */
export const startGoogleConnect = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(startGoogleConnectInputSchema, data ?? {}),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    try {
      const active = await storefrontPageDal.activeStorefront();
      const connection = active && (await readGoogleConnection(active.id));
      if (!connection) {
        return fail("Save the Google client ID and secret first.", {
          error: "NOT_FOUND",
        });
      }
      const state = `s${crypto.randomUUID()}${crypto.randomUUID()}`;
      const cookie = stateCookie();
      setCookie(cookie.name, state, {
        ...cookie.options,
        maxAge: SIGN_IN_SECONDS,
      });
      return ok("Go to Google", {
        url: googleSignInUrl({
          clientId: connection.clientId,
          redirectUri: redirectUri(),
          state,
          more: input.data.more,
        }),
      });
    } catch (error) {
      return refusal(error, "Could not start the connection. Try again later.");
    }
  });

export const finishGoogleConnect = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(finishGoogleConnectInputSchema, data),
  )
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    try {
      const cookie = stateCookie();
      const begun = getCookie(cookie.name);
      deleteCookie(cookie.name, cookie.options);
      if (!begun || begun !== input.data.state) {
        return fail(
          "This Google sign-in was not started here. Connect again.",
          {
            error: "SIGN_IN_NOT_STARTED",
          },
        );
      }
      const active = await storefrontPageDal.activeStorefront();
      if (!active) return noSite();
      let email = "";
      await changeGoogleConnection(
        { storefrontId: active.id, actorId: context.user.id },
        async (current) => {
          if (!current) {
            throw new GoogleAccessError(
              "The Google client was removed. Save it again.",
            );
          }
          const account = await finishGoogleSignIn(
            {
              client: current,
              code: input.data.code,
              redirectUri: redirectUri(),
            },
            { fetch: (...call) => fetch(...call) },
          );
          email = account.email;
          // Another account's choices are not this one's.
          return current.account?.subject === account.subject
            ? { ...current, account }
            : { ...current, account, ads: undefined, feed: undefined };
        },
      );
      return ok("Google connected", { email });
    } catch (error) {
      return refusal(error, "Google did not answer. Connect again.");
    }
  });

/** Proves the domain to Google and adds it to Search Console. */
export const addSiteToSearchConsole = createServerFn({ method: "POST" })
  .middleware([secretsAdminMiddleware])
  .handler(async () => {
    try {
      const active = await storefrontPageDal.activeStorefront();
      if (!active) return noSite();
      const [connection, site] = await Promise.all([
        readGoogleConnection(active.id),
        storefrontDal.findActive(active.id),
      ]);
      if (!connection?.account?.canAddSite) {
        return fail("Allow Morph to add the site first.", {
          error: "NOT_ALLOWED",
        });
      }
      if (!site?.domain) {
        return fail("Give the site a domain first.", { error: "NOT_FOUND" });
      }
      return ok(
        "Search Console asked",
        await setUpSearchSite(
          {
            client: connection,
            refreshToken: connection.account.refreshToken,
            domain: site.domain,
          },
          { addTextRecord },
        ),
      );
    } catch (error) {
      return refusal(error, "Could not add the site. Try again later.");
    }
  });

export const disconnectGoogle = createServerFn({ method: "POST" })
  .middleware([secretsAdminMiddleware])
  .handler(async ({ context }) => {
    try {
      const active = await storefrontPageDal.activeStorefront();
      const connection = active && (await readGoogleConnection(active.id));
      if (!active || !connection?.account) {
        return ok("Google is not connected", {});
      }
      await changeGoogleConnection(
        { storefrontId: active.id, actorId: context.user.id },
        (current) => ({ ...(current ?? connection), account: null }),
      );
      await revokeGoogleAccess(connection.account.refreshToken, {
        fetch: (...call) => fetch(...call),
      });
      return ok("Google disconnected", {});
    } catch (error) {
      return refusal(error, "Could not disconnect. Try again later.");
    }
  });
