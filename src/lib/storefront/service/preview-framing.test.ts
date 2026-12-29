import { describe, expect, it } from "vitest";
import { framableByMorph } from "./preview-framing";

const EDITOR = "https://admin.example.com";

function framed(headers: HeadersInit, origins = [EDITOR]) {
  return framableByMorph(new Response("page", { headers }), origins);
}

describe("a site's framing rule on an editor preview host", () => {
  it("lets the editor frame a site that refuses every frame", async () => {
    const response = framed({
      "content-security-policy":
        "default-src 'self'; frame-ancestors 'none'; base-uri 'self'",
      "x-frame-options": "DENY",
    });
    expect(response.headers.get("content-security-policy")).toBe(
      `default-src 'self'; frame-ancestors ${EDITOR}; base-uri 'self'`,
    );
    expect(response.headers.has("x-frame-options")).toBe(false);
    expect(await response.text()).toBe("page");
  });

  it("keeps the ancestors the site allows", () => {
    expect(
      framed({
        "content-security-policy":
          "frame-ancestors 'self' https://partner.example",
      }).headers.get("content-security-policy"),
    ).toBe(`frame-ancestors 'self' https://partner.example ${EDITOR}`);
  });

  it("extends each of several policies", () => {
    const headers = new Headers();
    headers.append("content-security-policy", "frame-ancestors 'none'");
    headers.append("content-security-policy", "FRAME-ANCESTORS 'self'");
    expect(framed(headers).headers.get("content-security-policy")).toBe(
      `frame-ancestors ${EDITOR}, FRAME-ANCESTORS 'self' ${EDITOR}`,
    );
  });

  it.each([
    ["DENY", `frame-ancestors ${EDITOR}`],
    ["SAMEORIGIN", `frame-ancestors 'self' ${EDITOR}`],
    ["SAMEORIGIN, DENY", `frame-ancestors ${EDITOR}`],
  ])("still refuses other origins for X-Frame-Options: %s", (value, policy) => {
    const response = framed({ "x-frame-options": value });
    expect(response.headers.get("content-security-policy")).toBe(policy);
    expect(response.headers.has("x-frame-options")).toBe(false);
  });

  it("keeps the site's other policy as written beside the new one", () => {
    expect(
      framed({
        "content-security-policy": "script-src 'self'",
        "x-frame-options": "DENY",
      }).headers.get("content-security-policy"),
    ).toBe(`script-src 'self', frame-ancestors ${EDITOR}`);
  });

  it("leaves a response that says nothing about framing alone", () => {
    const response = new Response("page", {
      headers: { "content-security-policy": "default-src 'self'" },
    });
    expect(framableByMorph(response, [EDITOR])).toBe(response);
  });

  it("changes nothing when no Morph origin is known", () => {
    const response = new Response("page", {
      headers: { "x-frame-options": "DENY" },
    });
    expect(framableByMorph(response, [])).toBe(response);
  });
});
