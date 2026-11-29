import { describe, expect, it } from "vitest";
import {
  RESET_ACCESS_COOKIE_NAMES,
  clearResetAccessCookieHeader,
  resetAccessCookieName,
  createResetAccessToken,
  hashResetAccessToken,
  readResetAccessCookie,
  resetAccessCookieHeader,
} from "./reset-access-token";

describe("reset access token", () => {
  it("creates opaque high-entropy tokens and stores a different stable hash", async () => {
    const first = createResetAccessToken();
    const second = createResetAccessToken();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(await hashResetAccessToken(first)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashResetAccessToken(first)).not.toBe(first);
    expect(await hashResetAccessToken(first)).toBe(
      await hashResetAccessToken(first),
    );
  });

  it("only accepts a correctly shaped bearer cookie", () => {
    const token = "a".repeat(64);
    expect(
      readResetAccessCookie(`other=1; verify_access=${token}`, false),
    ).toBe(token);
    expect(
      readResetAccessCookie("verify_access=user@example.com|999999", false),
    ).toBeNull();
    expect(readResetAccessCookie("verify_access=abc", false)).toBeNull();
  });

  it("is a __Host- cookie over https: Secure, Path=/, no Domain", () => {
    // Was `verify_access; Path=/reset-password`. A bare name can be set for
    // the whole site by any sibling host; a `__Host-` one cannot, and the
    // prefix requires `Path=/`.
    const issued = resetAccessCookieHeader("a".repeat(64), true);
    expect(issued.startsWith(`__Host-verify_access=${"a".repeat(64)}`)).toBe(true);
    expect(issued.split("; ")).toContain("Path=/");
    expect(issued).toContain("HttpOnly");
    expect(issued).toContain("SameSite=Strict");
    expect(issued).toContain("Secure");
    expect(issued).not.toMatch(/domain=/i);
    const cleared = clearResetAccessCookieHeader(true);
    expect(cleared.startsWith("__Host-verify_access=;")).toBe(true);
    expect(cleared.split("; ")).toContain("Path=/");
    expect(cleared).toContain("Max-Age=0");
  });

  it("keeps the bare name and its narrow path over plain http, where a browser refuses __Host-", () => {
    const issued = resetAccessCookieHeader("a".repeat(64), false);
    expect(issued.startsWith("verify_access=")).toBe(true);
    expect(issued).toContain("Path=/reset-password");
    expect(issued).not.toContain("Secure");
    expect(clearResetAccessCookieHeader(false).startsWith("verify_access=;")).toBe(true);
  });

  it("over https reads only the __Host- cookie, so a tossed bare cookie is never the grant", () => {
    const real = "a".repeat(64);
    const tossed = "b".repeat(64);
    expect(
      readResetAccessCookie(`verify_access=${tossed}; __Host-verify_access=${real}`, true),
    ).toBe(real);
    expect(readResetAccessCookie(`verify_access=${tossed}`, true)).toBeNull();
    // And over http the prefixed name is not this request's cookie.
    expect(readResetAccessCookie(`__Host-verify_access=${real}`, false)).toBeNull();
  });

  it("names every form the cookie is issued under", () => {
    expect([...RESET_ACCESS_COOKIE_NAMES]).toEqual(["verify_access", "__Host-verify_access"]);
    expect(resetAccessCookieName(true)).toBe("__Host-verify_access");
    expect(resetAccessCookieName(false)).toBe("verify_access");
  });
});
