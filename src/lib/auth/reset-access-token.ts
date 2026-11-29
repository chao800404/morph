export const RESET_ACCESS_COOKIE = "verify_access";
/** The same cookie over https; see `resetAccessCookieName`. */
export const RESET_ACCESS_HOST_COOKIE = `__Host-${RESET_ACCESS_COOKIE}`;
/** Every name the reset grant is ever issued under. */
export const RESET_ACCESS_COOKIE_NAMES = [
  RESET_ACCESS_COOKIE,
  RESET_ACCESS_HOST_COOKIE,
] as const;
export const RESET_ACCESS_PREFIX = "reset-access:";
export const RESET_ACCESS_MAX_AGE_SECONDS = 300;

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const createResetAccessToken = () => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
};

export const hashResetAccessToken = async (token: string) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return toHex(new Uint8Array(digest));
};

export const resetAccessIdentifier = (tokenHash: string) =>
  `${RESET_ACCESS_PREFIX}${tokenHash}`;

/**
 * The cookie's name on a request of this security.
 *
 * Over https it is a `__Host-` cookie, as the session cookies are
 * (`authCookieOptions`, src/auth/index.ts): a browser accepts that prefix
 * only with `Secure`, `Path=/` and no `Domain`, so no sibling host of the
 * same site (a preview, the storefront) can set one for the CMS and steer a
 * reset at a record of its own choosing. Over plain http (local
 * development) a browser refuses the prefix, so the bare name stays.
 */
export const resetAccessCookieName = (secure: boolean) =>
  secure ? RESET_ACCESS_HOST_COOKIE : RESET_ACCESS_COOKIE;

/**
 * Reads the cookie under the one name this request's security uses. Over
 * https the bare `verify_access` is never read, whatever set it.
 */
export const readResetAccessCookie = (
  cookieHeader: string | null,
  secure: boolean,
) => {
  if (!cookieHeader) return null;
  const wanted = resetAccessCookieName(secure);
  for (const segment of cookieHeader.split(";")) {
    const [name, ...valueParts] = segment.trim().split("=");
    if (name !== wanted) continue;
    const value = valueParts.join("=");
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  }
  return null;
};

// `__Host-` requires `Path=/`; the bare cookie keeps its narrower path.
const resetAccessCookiePath = (secure: boolean) =>
  secure ? "Path=/" : "Path=/reset-password";

export const resetAccessCookieHeader = (token: string, secure: boolean) =>
  [
    `${resetAccessCookieName(secure)}=${token}`,
    resetAccessCookiePath(secure),
    `Max-Age=${RESET_ACCESS_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Strict",
    secure ? "Secure" : null,
  ]
    .filter(Boolean)
    .join("; ");

export const clearResetAccessCookieHeader = (secure: boolean) =>
  [
    `${resetAccessCookieName(secure)}=`,
    resetAccessCookiePath(secure),
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Strict",
    secure ? "Secure" : null,
  ]
    .filter(Boolean)
    .join("; ");
