import { z } from "zod";

/**
 * Signing in with Google for an administrator who lets Morph read the site's
 * figures (OAuth 2.0 for web server apps). The merchant's own OAuth client is
 * used, so there is no Morph service in between.
 */

const SIGN_IN_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const LIMIT_MS = 15_000;

/** What more an administrator can allow, each asked for only when it is used. */
const MORE_SCOPES = {
  /** Creating a property and marking key events. */
  analytics: "https://www.googleapis.com/auth/analytics.edit",
  ads: "https://www.googleapis.com/auth/adwords",
  products: "https://www.googleapis.com/auth/content",
  /** Adding the site to Search Console, and proving whose it is. */
  search:
    "https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/siteverification.verify_only",
} as const;

/** Reading only; `email` names the account that is connected. */
const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/webmasters.readonly",
];

export type GoogleClient = { clientId: string; clientSecret: string };

/** Says to an administrator what is wrong, in words that hold no secret. */
export class GoogleAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleAccessError";
  }
}

export function googleSignInUrl(args: {
  clientId: string;
  redirectUri: string;
  state: string;
  more?: keyof typeof MORE_SCOPES | null;
}): string {
  const url = new URL(SIGN_IN_URL);
  url.search = new URLSearchParams({
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    response_type: "code",
    scope: [...SCOPES, ...(args.more ? [MORE_SCOPES[args.more]] : [])].join(" "),
    state: args.state,
    // A refresh token is given with offline access, and again only on consent.
    access_type: "offline",
    // Asking for more keeps what was allowed before.
    include_granted_scopes: "true",
    prompt: "consent select_account",
  }).toString();
  return url.href;
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().optional(),
  scope: z.string().optional(),
});
const refusalSchema = z.object({ error: z.string() });

async function askForTokens(
  client: GoogleClient,
  body: Record<string, string>,
  refused: string,
  deps: { fetch: typeof fetch; signal?: AbortSignal },
) {
  const response = await deps.fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...body,
    }).toString(),
    signal: deps.signal ?? AbortSignal.timeout(LIMIT_MS),
  });
  const said: unknown = await response.json().catch(() => null);
  const answer = tokenSchema.safeParse(said);
  if (response.ok && answer.success) return answer.data;
  const error = refusalSchema.safeParse(said).data?.error;
  if (error === "invalid_client" || error === "unauthorized_client") {
    throw new GoogleAccessError(
      "Google refused the client ID or client secret. Save them again from the OAuth client's page.",
    );
  }
  if (error === "invalid_grant" || error === "redirect_uri_mismatch") {
    throw new GoogleAccessError(refused);
  }
  throw new Error(`Google token endpoint answered ${response.status}`);
}

/** Trades the code Google sent back for a lasting permission. */
export async function finishGoogleSignIn(
  args: { client: GoogleClient; code: string; redirectUri: string },
  deps: { fetch: typeof fetch },
): Promise<{
  /** Google's own name for the account; an address can change hands. */
  subject: string;
  email: string;
  refreshToken: string;
  canEdit: boolean;
  canAdvertise: boolean;
  canSell: boolean;
  canAddSite: boolean;
}> {
  const tokens = await askForTokens(
    args.client,
    {
      grant_type: "authorization_code",
      code: args.code,
      redirect_uri: args.redirectUri,
    },
    "The Google sign-in has expired. Connect again.",
    deps,
  );
  const person = personOf(tokens.id_token);
  if (!tokens.refresh_token || !person) {
    throw new GoogleAccessError(
      "Google did not give lasting access. Connect again and allow what Morph asks for.",
    );
  }
  const allowed = new Set((tokens.scope ?? "").split(" "));
  return {
    ...person,
    refreshToken: tokens.refresh_token,
    // What was allowed, which can be less than what was asked.
    canEdit: allowed.has(MORE_SCOPES.analytics),
    canAdvertise: allowed.has(MORE_SCOPES.ads),
    canSell: allowed.has(MORE_SCOPES.products),
    canAddSite: MORE_SCOPES.search
      .split(" ")
      .every((scope) => allowed.has(scope)),
  };
}

/** The token came from Google itself over TLS, so its claims need no check. */
function personOf(
  idToken: string | undefined,
): { subject: string; email: string } | null {
  try {
    const claims = idToken!
      .split(".")[1]!
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const { sub, email } = z
      .object({ sub: z.string().min(1), email: z.email() })
      .parse(JSON.parse(atob(claims)));
    return { subject: sub, email };
  } catch {
    return null;
  }
}

export async function googleAccessToken(
  client: GoogleClient,
  refreshToken: string,
  deps: { fetch: typeof fetch; signal?: AbortSignal },
): Promise<string> {
  const tokens = await askForTokens(
    client,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    "Google's permission has ended. Connect again.",
    deps,
  );
  return tokens.access_token;
}

/** Best effort: the permission is forgotten here whatever Google answers. */
export async function revokeGoogleAccess(
  refreshToken: string,
  deps: { fetch: typeof fetch },
): Promise<void> {
  try {
    await deps.fetch(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken }).toString(),
      signal: AbortSignal.timeout(LIMIT_MS),
    });
  } catch {
    // It can still be ended in the Google account's own settings.
  }
}
