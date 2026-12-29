// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseSecretApiKeyAuthorization } from "@/server/admin-api/secret-api-key-auth";
import {
  isSandboxPreviewRequest,
  previewRequestFor,
  previewRequestHeaders,
  withoutClearSiteData,
  withoutPlatformCookies,
} from "./preview-proxy-credentials";
import { finishPreviewResponse } from "./preview-proxy-response";

const ENV = { THEME_PREVIEW_HOSTNAME: "preview.example.net" };
// The SDK's own shape: the exposed port, the preview id, a token with `_`.
const SANDBOX_ID = "0123456789abcdef".repeat(2);
const PREVIEW_URL = `https://5173-${SANDBOX_ID}-tok_en.preview.example.net/page`;

describe("which requests go to a preview container", () => {
  it("is a <port>- label directly under the configured preview host", () => {
    expect(isSandboxPreviewRequest(new URL(PREVIEW_URL), ENV)).toBe(true);
  });

  it("is nothing else, so Morph's own requests keep their body", () => {
    for (const url of [
      "https://preview.example.net/",
      "https://admin.example.com/api/thing",
      "https://5173-abc-tok.admin.example.com/",
      "https://www.preview.example.net/",
      "https://5173-abc-tok.x.preview.example.net/",
      // Digit-led names that are not the SDK's shape: a storefront could be
      // called any of these once the preview host is a zone apex.
      "https://2026-sale.preview.example.net/",
      "https://5173-abc123-tok_en.preview.example.net/",
      `https://8080-${SANDBOX_ID}-tok.preview.example.net/`,
      "http://localhost:3000/",
    ]) {
      expect(isSandboxPreviewRequest(new URL(url), ENV)).toBe(false);
    }
  });

  it("is nothing at all when no preview host is configured", () => {
    expect(isSandboxPreviewRequest(new URL(PREVIEW_URL), {})).toBe(false);
  });
});

describe("what of a request reaches Theme code", () => {
  it("removes the platform's credential cookies and keeps the Theme's", () => {
    const headers = previewRequestHeaders(
      new Headers({
        cookie:
          "cart=3; better-auth.session_token=secret; __Secure-better-auth.session_data=x; theme_session=abc; verify_access=y",
      }),
    );
    expect(headers.get("cookie")).toBe("cart=3; theme_session=abc");
  });

  it("drops the Cookie header when nothing in it is the Theme's", () => {
    const headers = previewRequestHeaders(
      new Headers({ cookie: "better-auth.session_token=secret" }),
    );
    expect(headers.has("cookie")).toBe(false);
  });

  it("removes x-morph- headers and keeps Authorization and the rest", () => {
    const headers = previewRequestHeaders(
      new Headers({
        authorization: "Bearer theme-token",
        "x-morph-storefront-id": "forged",
        "X-Morph-Release-Id": "forged",
        accept: "text/html",
      }),
    );
    expect(headers.get("authorization")).toBe("Bearer theme-token");
    expect(headers.get("accept")).toBe("text/html");
    expect(headers.has("x-morph-storefront-id")).toBe(false);
    expect(headers.has("x-morph-release-id")).toBe(false);
  });

  describe("Authorization", () => {
    const morphKey = `sk_123e4567-e89b-12d3-a456-426614174000_${"a".repeat(48)}`;
    const forwardedAuthorization = (value: string | null) =>
      previewRequestHeaders(
        new Headers(value === null ? {} : { authorization: value }),
      ).get("authorization");

    it("removes a Morph secret API key in each form the Admin API reads", () => {
      expect(forwardedAuthorization(`Basic ${morphKey}`)).toBeNull();
      expect(forwardedAuthorization(`Basic ${btoa(morphKey)}`)).toBeNull();
      expect(forwardedAuthorization(`Basic ${btoa(`${morphKey}:`)}`)).toBeNull();
    });

    it("matches the scheme case-insensitively, as the Admin API does", () => {
      expect(forwardedAuthorization(`basic ${morphKey}`)).toBeNull();
      expect(forwardedAuthorization(`BASIC ${morphKey}`)).toBeNull();
    });

    it("keeps a Theme's Bearer, even one carrying a Morph-shaped key", () => {
      expect(forwardedAuthorization("Bearer theme-token")).toBe(
        "Bearer theme-token",
      );
      expect(forwardedAuthorization(`Bearer ${morphKey}`)).toBe(
        `Bearer ${morphKey}`,
      );
    });

    it("keeps any other Basic credential", () => {
      const themeBasic = `Basic ${btoa("shopper:hunter2")}`;
      expect(forwardedAuthorization(themeBasic)).toBe(themeBasic);
    });

    it("keeps a malformed Basic value", () => {
      for (const value of [
        "Basic",
        "Basic not-a-key",
        `Basic ${morphKey}x`,
        "Basic %%%",
      ]) {
        expect(forwardedAuthorization(value)).toBe(value);
      }
    });

    it("adds none when the request had none", () => {
      expect(forwardedAuthorization(null)).toBeNull();
    });

    it("removes it from a whole forwarded request too", () => {
      const forwarded = previewRequestFor(
        new Request(PREVIEW_URL, {
          headers: { authorization: `Basic ${morphKey}`, accept: "text/html" },
        }),
      );
      expect(forwarded.headers.has("authorization")).toBe(false);
      expect(forwarded.headers.get("accept")).toBe("text/html");
    });

    // The filter removes exactly what the Admin API would authenticate, no
    // more and no less. `admitted` pins which forms the parser accepts today;
    // the forms it rejects reach Theme code with the key intact, by decision.
    const unpadded = (value: string) => btoa(value).replace(/=+$/, "");
    it.each<readonly [string, HeadersInit, boolean]>([
      ["a raw Basic key", { authorization: `Basic ${morphKey}` }, true],
      ["a base64 key", { authorization: `Basic ${btoa(morphKey)}` }, true],
      ["a base64 `key:`", { authorization: `Basic ${btoa(`${morphKey}:`)}` }, true],
      ["a lowercase scheme", { authorization: `basic ${morphKey}` }, true],
      ["an uppercase scheme", { authorization: `BASIC ${morphKey}` }, true],
      ["a mixed-case scheme", { authorization: `bAsIc ${morphKey}` }, true],
      ["two spaces after the scheme", { authorization: `Basic  ${morphKey}` }, true],
      ["a tab after the scheme", { authorization: `Basic\t${morphKey}` }, true],
      ["whitespace around the value", { authorization: `  Basic ${morphKey} \t` }, true],
      ["an unpadded base64 key", { authorization: `Basic ${unpadded(morphKey)}` }, true],
      [
        "an unpadded base64 `key:`",
        { authorization: `Basic ${unpadded(`${morphKey}:`)}` },
        true,
      ],
      ["over-padded base64", { authorization: `Basic ${btoa(morphKey)}=` }, false],
      [
        "the key as a Basic password",
        { authorization: `Basic ${btoa(`user:${morphKey}`)}` },
        false,
      ],
      [
        "the key as a password with no user",
        { authorization: `Basic ${btoa(`:${morphKey}`)}` },
        false,
      ],
      ["a Bearer key", { authorization: `Bearer ${morphKey}` }, false],
      ["a raw key with a trailing `:`", { authorization: `Basic ${morphKey}:` }, false],
      [
        "comma-joined, the key first",
        { authorization: `Basic ${morphKey}, Bearer x` },
        false,
      ],
      [
        "comma-joined, the key second",
        { authorization: `Bearer x, Basic ${morphKey}` },
        false,
      ],
      [
        "two Authorization headers",
        [
          ["authorization", `Basic ${morphKey}`],
          ["authorization", "Bearer x"],
        ],
        false,
      ],
      ["an empty value", { authorization: "" }, false],
      ["the scheme alone", { authorization: "Basic" }, false],
      ["a non-key credential", { authorization: "Basic not-a-key" }, false],
      ["a key with a trailing character", { authorization: `Basic ${morphKey}x` }, false],
      ["invalid base64", { authorization: "Basic %%%" }, false],
      ["an uppercased key", { authorization: `Basic ${morphKey.toUpperCase()}` }, false],
    ])(
      "drops exactly when the Admin API would accept it, given %s",
      (_case, init, admitted) => {
        const value = new Headers(init).get("authorization");
        const accepted = parseSecretApiKeyAuthorization(value) !== null;
        const dropped = !previewRequestHeaders(new Headers(init)).has(
          "authorization",
        );
        expect(dropped).toBe(accepted);
        expect(accepted).toBe(admitted);
        if (!dropped) {
          expect(previewRequestHeaders(new Headers(init)).get("authorization")).toBe(
            value,
          );
        }
      },
    );
  });

  it("carries the method and body of a Theme request", async () => {
    const forwarded = previewRequestFor(
      new Request(PREVIEW_URL, {
        method: "POST",
        headers: { cookie: "better-auth.session_token=s; cart=1" },
        body: "form=1",
      }),
    );
    expect(forwarded.method).toBe("POST");
    expect(forwarded.url).toBe(PREVIEW_URL);
    expect(forwarded.headers.get("cookie")).toBe("cart=1");
    expect(await forwarded.text()).toBe("form=1");
  });
});

describe("what of a response reaches the browser", () => {
  const response = (setCookies: string[], init: ResponseInit = {}) => {
    const headers = new Headers(init.headers);
    for (const value of setCookies) headers.append("set-cookie", value);
    return new Response("body", { ...init, headers });
  };

  it("removes a Set-Cookie under a platform credential's name, or keeps a Better Auth one apart", () => {
    const result = withoutPlatformCookies(
      response([
        "better-auth.session_token=planted; Path=/",
        "__Host-better-auth.session_data=planted; Path=/; Secure",
        "verify_access=planted",
      ]),
    );
    expect(result.headers.getSetCookie()).toEqual([
      "theme.better-auth.session_token=planted; Path=/",
      "__Host-theme.better-auth.session_data=planted; Path=/; Secure",
    ]);
  });

  it("keeps every other Set-Cookie, separately and in order", () => {
    const theme = [
      "a=1; Path=/; HttpOnly",
      "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
      "c=3; SameSite=None; Secure",
    ];
    const result = withoutPlatformCookies(
      response([theme[0], "verify_access=x", theme[1], theme[2]]),
    );
    expect(result.headers.getSetCookie()).toEqual(theme);
  });

  it("removes a nameless Set-Cookie whose value would come back under a platform name", () => {
    // A cookie with no name is sent back as its bare value, which a server
    // reads as the name-value pair it spells out.
    for (const value of [
      "=better-auth.session_token=planted; Path=/",
      " =better-auth.session_token=planted; Path=/",
      "=__Secure-better-auth.session_token=planted; Secure",
      "=verify_access=planted",
      "==better-auth.session_token=planted",
      "= =better-auth.session_token=planted; Path=/",
      // Whitespace is stripped as `\s`, not only SP and HTAB as browsers trim:
      // better-call trims names with String.prototype.trim, NBSP included.
      "\u00a0=better-auth.session_token=planted; Path=/",
      "=\u00a0=better-auth.session_token=planted; Path=/",
      "=\t=better-auth.session_token=planted; Path=/",
      "better-auth.session_token",
      "better-auth.session_token; Path=/",
    ]) {
      const result = withoutPlatformCookies(response([value, "a=1"]));
      expect(result.headers.getSetCookie(), value).toEqual(["a=1"]);
    }
  });

  it("keeps a nameless Set-Cookie of the Theme's own", () => {
    const original = response([
      "=theme_pref=1; Path=/",
      "==theme_pref=1",
      "= =theme_pref=1",
      "theme_flag",
    ]);
    expect(withoutPlatformCookies(original)).toBe(original);
  });

  it("returns a response with nothing to remove as it is", () => {
    const original = response(["a=1", "b=2"]);
    expect(withoutPlatformCookies(original)).toBe(original);
  });

  it("keeps the Theme's cookies through the whole proxy finish", () => {
    // The finish rebuilds a response for errors and for SVG; neither may
    // join or lose a Set-Cookie.
    const theme = ["a=1; Path=/", "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"];
    for (const init of [
      { status: 500 },
      { status: 200, headers: { "content-type": "image/svg+xml" } },
      { status: 200 },
    ]) {
      const result = finishPreviewResponse(
        response([...theme, "verify_access=x"], init),
      );
      expect(result.headers.getSetCookie()).toEqual(theme);
    }
  });
});

describe("Clear-Site-Data from a preview container", () => {
  // Its "cookies" directive clears the whole registrable domain, host-only
  // cookies of sibling hosts included: on a shared site, the CMS session.
  it.each(['"cookies"', '"*"', '"cache", "cookies", "storage"', '"storage"'])(
    "is removed from a Live Preview response: %s",
    (value) => {
      const result = finishPreviewResponse(
        new Response("<p>page</p>", {
          status: 200,
          headers: {
            "content-type": "text/html",
            "Clear-Site-Data": value,
            "x-theme": "kept",
            "set-cookie": "cart=1; Path=/",
          },
        }),
      );
      expect(result.headers.has("clear-site-data")).toBe(false);
      expect(result.headers.get("x-theme")).toBe("kept");
      expect(result.headers.getSetCookie()).toEqual(["cart=1; Path=/"]);
      expect(result.status).toBe(200);
    },
  );

  it("is removed from an error response and a redirect as well", () => {
    for (const status of [302, 404, 500]) {
      const result = finishPreviewResponse(
        new Response(null, { status, headers: { "clear-site-data": '"cookies"' } }),
      );
      expect(result.status).toBe(status);
      expect(result.headers.has("clear-site-data")).toBe(false);
    }
  });

  it("keeps the body and status, and returns an untouched response as it is", async () => {
    const stripped = withoutClearSiteData(
      new Response("body", { status: 201, headers: { "clear-site-data": '"cookies"' } }),
    );
    expect(stripped.status).toBe(201);
    expect(await stripped.text()).toBe("body");
    const plain = new Response("body");
    expect(withoutClearSiteData(plain)).toBe(plain);
  });
});
