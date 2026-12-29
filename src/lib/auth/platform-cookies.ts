import { RESET_ACCESS_COOKIE } from "./reset-access-token";

/**
 * The cookie prefix Better Auth is configured with (`advanced.cookiePrefix`).
 *
 * It is Better Auth's own default, set explicitly so that code which has to
 * know which cookies are the platform's reads the configured value instead of
 * keeping a copy of the default that could drift from it.
 */
export const AUTH_COOKIE_PREFIX = "better-auth";

/** The stem of Live Preview's grant (`morph-pv-`) and binder (`morph-pvb-`) cookies. */
const PREVIEW_ACCESS_COOKIE_STEM = "morph-pv";

/**
 * Whether a cookie name is one Morph issues as a credential.
 *
 * Every Better Auth cookie is named `<prefix>.<name>` (and read under the
 * older `<prefix>-<name>` too), so the whole prefix is reserved rather than a
 * list of today's names: a plugin that adds a cookie is covered without
 * anyone remembering to add it here. `verify_access` is the password-reset
 * grant, issued as `__Host-verify_access` over https and under the bare name
 * over plain http (`RESET_ACCESS_COOKIE_NAMES`, reset-access-token.ts); both
 * are covered here. The `__Secure-` and `__Host-` forms are the same cookie
 * to the platform, so they are the same name here; browsers match those
 * prefixes without regard to case.
 *
 * `morph-pv-<flow>` and `morph-pvb-<flow>` are Live Preview's own grant and
 * binder cookies (preview-access-cookies.ts). They authorise a preview host,
 * so no Theme code behind it may receive them either.
 */
export function isPlatformCredentialCookieName(name: string): boolean {
  const bare = name.trim().replace(/^__(?:secure|host)-/i, "");
  return (
    bare === "morph-staff" ||
    bare.startsWith("morph-staffb-") ||
    bare === RESET_ACCESS_COOKIE ||
    bare.startsWith(`${AUTH_COOKIE_PREFIX}.`) ||
    bare.startsWith(`${AUTH_COOKIE_PREFIX}-`) ||
    bare.startsWith(`${PREVIEW_ACCESS_COOKIE_STEM}-`) ||
    bare.startsWith(`${PREVIEW_ACCESS_COOKIE_STEM}b-`)
  );
}

/** Whether a request's `Cookie` header holds any platform credential cookie. */
export function carriesPlatformCredentialCookie(headers: Headers): boolean {
  const cookie = headers.get("cookie");
  if (!cookie) return false;
  return cookie.split(";").some((pair) => {
    const equals = pair.indexOf("=");
    return (
      equals !== -1 && isPlatformCredentialCookieName(pair.slice(0, equals))
    );
  });
}

/** What a Theme's own Better Auth cookie is stored under in the browser. */
const THEME_COOKIE_STEM = "theme.";
const COOKIE_PREFIX = /^__(?:secure|host)-/i;

const isBetterAuthName = (bare: string) =>
  bare.startsWith(`${AUTH_COOKIE_PREFIX}.`) ||
  bare.startsWith(`${AUTH_COOKIE_PREFIX}-`);

/**
 * The browser-side name of a cookie a Theme sets under a Better Auth name, or
 * null for any other. `__Secure-` and `__Host-` stay in front, where the
 * browser enforces them. The result is no platform name, so neither side can
 * read or plant the other's.
 */
export function themeCookieName(name: string): string | null {
  const prefix = COOKIE_PREFIX.exec(name.trim())?.[0] ?? "";
  const bare = name.trim().slice(prefix.length);
  return isBetterAuthName(bare) ? `${prefix}${THEME_COOKIE_STEM}${bare}` : null;
}

/** The name the Theme set such a cookie by, or null for any other cookie. */
export function platformNameOfThemeCookie(name: string): string | null {
  const prefix = COOKIE_PREFIX.exec(name.trim())?.[0] ?? "";
  const bare = name.trim().slice(prefix.length);
  if (!bare.startsWith(THEME_COOKIE_STEM)) return null;
  const own = bare.slice(THEME_COOKIE_STEM.length);
  return isBetterAuthName(own) ? prefix + own : null;
}
