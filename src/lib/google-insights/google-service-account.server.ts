import { z } from "zod";

/**
 * A Google service account's access token, from its JSON key: a signed
 * statement exchanged at Google's token endpoint (RFC 7523). Google's own
 * library needs Node; Web Crypto does the one signature this takes.
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const LIFETIME_SECONDS = 3600;

/**
 * Only the two fields that are used. The key file's own `token_uri` is not:
 * the signed statement goes to Google and nowhere a pasted file says.
 */
const keySchema = z.object({
  type: z.literal("service_account"),
  client_email: z.email(),
  private_key: z.string().includes("BEGIN PRIVATE KEY"),
});
export type GoogleServiceAccountKey = z.infer<typeof keySchema>;

export class GoogleAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleAccessError";
  }
}

export function parseServiceAccountKey(text: string): GoogleServiceAccountKey {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const key = keySchema.safeParse(value);
  if (!key.success) {
    throw new GoogleAccessError(
      "The saved Google key is not a service account's JSON key. Paste the whole downloaded file.",
    );
  }
  return key.data;
}

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};
const encodeJson = (value: unknown) =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

async function signedStatement(
  key: GoogleServiceAccountKey,
  scopes: readonly string[],
  now: Date,
): Promise<string> {
  let signer: CryptoKey;
  try {
    const der = Uint8Array.from(
      atob(key.private_key.replace(/-----[^-]+-----|\s/g, "")),
      (char) => char.charCodeAt(0),
    );
    signer = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    // Its message may quote the key.
    throw new GoogleAccessError(
      "The private key in the saved Google key cannot be read. Create a new key and paste the whole file.",
    );
  }
  const issued = Math.floor(now.getTime() / 1000);
  const statement = [
    encodeJson({ alg: "RS256", typ: "JWT" }),
    encodeJson({
      iss: key.client_email,
      scope: scopes.join(" "),
      aud: TOKEN_URL,
      iat: issued,
      exp: issued + LIFETIME_SECONDS,
    }),
  ].join(".");
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer,
    new TextEncoder().encode(statement),
  );
  return `${statement}.${base64Url(new Uint8Array(signature))}`;
}

export async function googleAccessToken(
  key: GoogleServiceAccountKey,
  scopes: readonly string[],
  deps: { fetch: typeof fetch; now: Date; signal?: AbortSignal },
): Promise<string> {
  const response = await deps.fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await signedStatement(key, scopes, deps.now),
    }).toString(),
    signal: deps.signal,
  });
  const answer = z
    .object({ access_token: z.string().min(1) })
    .safeParse(await response.json().catch(() => null));
  if (response.ok && answer.success) return answer.data.access_token;
  if (response.status === 400 || response.status === 401) {
    throw new GoogleAccessError(
      "Google refused the saved key. It may have been deleted or disabled; create a new key and save it again.",
    );
  }
  throw new Error(`Google token endpoint answered ${response.status}`);
}
