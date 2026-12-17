// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CloudflareReadError, CloudflareWriteError } from "@/lib/core-deploy/cloudflare-api";
import { createSiteResourceCloudflareApi } from "./site-resource-cloudflare-api";

type Route = (url: URL, init: RequestInit) => { status: number; body: unknown } | undefined;

/** A fetch that answers from routes and records every request. Never reaches the network. */
function fakeFetch(routes: Route[]) {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const doFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    requests.push({ method: init.method ?? "GET", url: url.pathname + url.search, body: init.body ? JSON.parse(String(init.body)) : undefined });
    for (const route of routes) {
      const answer = route(url, init);
      if (answer) return new Response(JSON.stringify(answer.body), { status: answer.status });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "No route" }] }), { status: 404 });
  }) as typeof fetch;
  return { doFetch, requests };
}

const ok = (result: unknown, result_info?: unknown) => ({ status: 200, body: { success: true, errors: [], result, ...(result_info ? { result_info } : {}) } });

function api(routes: Route[]) {
  const fake = fakeFetch(routes);
  return {
    api: createSiteResourceCloudflareApi({ baseUrl: "https://api.test/client/v4", token: "test-token", accountId: "acct", fetch: fake.doFetch }),
    requests: fake.requests,
  };
}

describe("createSiteResourceCloudflareApi", () => {
  it("reads a D1 by id and answers null for 404", async () => {
    const { api: client } = api([
      (url) => (url.pathname.endsWith("/d1/database/known") ? ok({ uuid: "known", name: "db" }) : undefined),
    ]);
    expect(await client.getD1("known")).toEqual({ id: "known", name: "db" });
    expect(await client.getD1("missing")).toBeNull();
  });

  it("throws on an unreadable answer rather than reporting 'not there'", async () => {
    const { api: client } = api([() => ({ status: 500, body: { success: false } })]);
    await expect(client.getKv("x")).rejects.toBeInstanceOf(CloudflareReadError);
    await expect(client.findD1ByName("x")).rejects.toBeInstanceOf(CloudflareReadError);
  });

  it("creates a D1 by POST with only the name, and reports a refusal as a write error", async () => {
    const { api: client, requests } = api([
      (url, init) => (init.method === "POST" && url.pathname === "/client/v4/accounts/acct/d1/database" ? ok({ uuid: "new", name: "morph-site-x" }) : undefined),
    ]);
    expect(await client.createD1("morph-site-x")).toEqual({ id: "new", name: "morph-site-x" });
    expect(requests).toEqual([{ method: "POST", url: "/client/v4/accounts/acct/d1/database", body: { name: "morph-site-x" } }]);
    const refused = api([() => ({ status: 400, body: { success: false, errors: [{ code: 7502, message: "exists" }] } })]).api;
    await expect(refused.createKv("t")).rejects.toBeInstanceOf(CloudflareWriteError);
  });

  it("finds a D1 by exact name through the complete paged list", async () => {
    const { api: client } = api([
      (url) =>
        url.pathname.endsWith("/d1/database")
          ? ok([{ uuid: "1", name: "morph-site-a" }, { uuid: "2", name: "morph-site-ab" }], { page: 1, per_page: 1000, count: 2, total_count: 2 })
          : undefined,
    ]);
    expect(await client.findD1ByName("morph-site-a")).toEqual({ id: "1", name: "morph-site-a" });
    expect(await client.findD1ByName("nope")).toBeNull();
  });

  it("refuses an R2 list split over pages", async () => {
    const { api: client } = api([() => ok({ buckets: [{ name: "a" }] }, { cursor: "next", per_page: 1000 })]);
    await expect(client.listR2()).rejects.toBeInstanceOf(CloudflareReadError);
  });

  describe("emailSendingDomainState", () => {
    const zones: Route = (url) =>
      url.pathname === "/client/v4/zones"
        ? url.searchParams.get("name") === "showtrue.com.tw"
          ? ok([{ id: "zone-1", name: "showtrue.com.tw" }], { page: 1, per_page: 50, count: 1, total_count: 1 })
          : ok([], { page: 1, per_page: 50, count: 0, total_count: 0 })
        : undefined;
    const subdomains = (entries: unknown[]): Route => (url) =>
      url.pathname === "/client/v4/zones/zone-1/email/sending/subdomains" ? ok(entries) : undefined;

    it("is enabled for an onboarded subdomain, looked up in the zone that holds it", async () => {
      const { api: client, requests } = api([zones, subdomains([{ name: "mail.showtrue.com.tw", tag: "t", enabled: true }])]);
      expect(await client.emailSendingDomainState("Mail.Showtrue.com.tw")).toBe("enabled");
      expect(requests.map((request) => request.url)).toEqual([
        "/client/v4/zones?name=mail.showtrue.com.tw&account.id=acct&per_page=50",
        "/client/v4/zones?name=showtrue.com.tw&account.id=acct&per_page=50",
        "/client/v4/zones/zone-1/email/sending/subdomains",
      ]);
    });

    it("covers one label under a wildcard entry", async () => {
      const { api: client } = api([zones, subdomains([{ name: "*.showtrue.com.tw", tag: "t", enabled: true }])]);
      expect(await client.emailSendingDomainState("mail.showtrue.com.tw")).toBe("enabled");
      expect(await client.emailSendingDomainState("a.mail.showtrue.com.tw")).toBe("not-onboarded");
    });

    it("is not onboarded when disabled, absent, or the zone is not in the account", async () => {
      expect(await api([zones, subdomains([{ name: "mail.showtrue.com.tw", tag: "t", enabled: false }])]).api.emailSendingDomainState("mail.showtrue.com.tw")).toBe("not-onboarded");
      expect(await api([zones, subdomains([])]).api.emailSendingDomainState("mail.showtrue.com.tw")).toBe("not-onboarded");
      expect(await api([zones]).api.emailSendingDomainState("noreply.elsewhere.example")).toBe("not-onboarded");
    });

    it("throws when the subdomain list cannot be read or an entry is malformed", async () => {
      await expect(api([zones, () => ({ status: 403, body: { success: false } })]).api.emailSendingDomainState("mail.showtrue.com.tw")).rejects.toBeInstanceOf(CloudflareReadError);
      await expect(api([zones, subdomains([{ name: "mail.showtrue.com.tw" }])]).api.emailSendingDomainState("mail.showtrue.com.tw")).rejects.toBeInstanceOf(CloudflareReadError);
    });
  });
});
