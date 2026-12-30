// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  answerExternalHost,
  type ExternalHostPolicy,
  isPublicAddress,
  parseExternalOrigin,
} from "./external-host-policy";

const policy = (over: Partial<ExternalHostPolicy> = {}) => {
  const fetch = vi.fn(
    async (_request: Request) => new Response("data", { status: 200 }),
  );
  const value: ExternalHostPolicy = {
    isApproved: async (origin) => origin === "https://api.example.com",
    isOwnHost: (hostname) => hostname.endsWith("cms.example"),
    resolve: async () => ["93.184.215.14"],
    secretsFor: async () => new Map(),
    fetch,
    ...over,
  };
  return { value, fetch };
};
const ask = (url: string, init: RequestInit = {}) => new Request(url, init);

describe("an origin an admin can approve", () => {
  it("is an exact HTTPS origin, however it was typed", () => {
    for (const typed of [
      "api.example.com",
      " https://API.example.com/v1?x=1 ",
      "https://api.example.com:443",
      "api.example.com.",
    ]) {
      expect(parseExternalOrigin(typed)).toBe("https://api.example.com");
    }
  });

  it.each([
    "http://api.example.com",
    "https://api.example.com:8443",
    "https://user:pw@api.example.com",
    "*.example.com",
    "127.0.0.1",
    "https://[::1]",
    "2130706433",
    "0x7f.1",
    "localhost",
    "db.internal",
    "printer.local",
    "example",
    "",
    "ftp://example.com",
  ])("is not %s", (typed) => {
    expect(parseExternalOrigin(typed)).toBeNull();
  });
});

describe("a public address", () => {
  it.each(["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111"])(
    "includes %s",
    (ip) => expect(isPublicAddress(ip)).toBe(true),
  );
  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:10.0.0.1",
    "::ffff:1.1.1.1",
    "64:ff9b::a00:1",
    "2001::1",
    "2001:db8::1",
    "2002:a00:1::",
    "3fff::1",
    "fc00::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "not an address",
  ])("excludes %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
});

describe("a site's request to another host", () => {
  it("reaches an approved host, with its method, headers and body", async () => {
    const { value, fetch } = policy();
    const answer = await answerExternalHost(
      ask("https://api.example.com/items?q=1", {
        method: "POST",
        headers: { "content-type": "application/json", "x-site": "1" },
        body: '{"a":1}',
      }),
      value,
    );
    expect(answer).toMatchObject({ kind: "answered" });
    const sent = fetch.mock.calls[0]![0];
    expect(sent.url).toBe("https://api.example.com/items?q=1");
    expect(sent.method).toBe("POST");
    expect(sent.headers.get("x-site")).toBe("1");
    expect(await sent.text()).toBe('{"a":1}');
  });

  it.each([
    ["an origin nobody approved", "https://other.example.com/", "NOT_APPROVED"],
    ["plain HTTP on an approved name", "http://api.example.com/", "NOT_HTTPS"],
    ["another port", "https://api.example.com:8443/", "NOT_HTTPS"],
    ["an address", "https://93.184.215.14/", "NOT_HTTPS"],
  ])("refuses %s", async (_name, url, reason) => {
    const { value, fetch } = policy();
    expect(await answerExternalHost(ask(url), value)).toEqual({
      kind: "refused",
      reason,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses Morph's own hosts even when one was approved", async () => {
    const { value, fetch } = policy({ isApproved: async () => true });
    expect(
      await answerExternalHost(ask("https://admin.cms.example/"), value),
    ).toEqual({ kind: "refused", reason: "OWN_HOST" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["any address is not public", ["93.184.215.14", "10.0.0.1"]],
    ["it has no address", []],
  ])("refuses an approved name when %s", async (_name, addresses) => {
    const { value, fetch } = policy({ resolve: async () => addresses });
    expect(
      await answerExternalHost(ask("https://api.example.com/"), value),
    ).toEqual({ kind: "refused", reason: "NOT_PUBLIC" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses when the list or the name cannot be read", async () => {
    const broken = async () => {
      throw new Error("down");
    };
    for (const over of [{ isApproved: broken }, { resolve: broken }]) {
      const { value, fetch } = policy(over);
      expect(
        await answerExternalHost(ask("https://api.example.com/"), value),
      ).toEqual({ kind: "refused", reason: "UNAVAILABLE" });
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("hands a redirect back instead of following it", async () => {
    const { value, fetch } = policy();
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/" },
      }),
    );
    const answer = await answerExternalHost(
      ask("https://api.example.com/"),
      value,
    );
    expect(fetch.mock.calls[0]![0].redirect).toBe("manual");
    expect(answer.kind === "answered" && answer.response.status).toBe(302);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not pass on headers that speak for Cloudflare or Morph", async () => {
    const { value, fetch } = policy();
    await answerExternalHost(
      ask("https://api.example.com/", {
        headers: {
          "cf-connecting-ip": "1.2.3.4",
          "x-forwarded-for": "1.2.3.4",
          "x-morph-preview": "token",
          "Cloudflare-Workers-Version-Overrides": 'a="b"',
          authorization: "Bearer the-sites-own",
        },
      }),
      value,
    );
    const sent = [...fetch.mock.calls[0]![0].headers.keys()];
    expect(sent).toEqual(["authorization"]);
  });

  it("answers a host that fails without its error text", async () => {
    const { value } = policy({
      fetch: async () => {
        throw new Error("connect https://api.example.com/?key=secret");
      },
    });
    expect(
      await answerExternalHost(ask("https://api.example.com/"), value),
    ).toEqual({ kind: "refused", reason: "UNREACHABLE" });
  });
});
