import { expect, it, vi } from "vitest";
import { setUpSearchSite } from "./google-search-setup.server";

const TOKEN = "google-site-verification=abc";
const args = {
  client: { clientId: "id", clientSecret: "secret" },
  refreshToken: "refresh",
  domain: "www.example.com",
};

/** `seen`: whether Google finds the record, for each time it looks. */
function google(seen: boolean[]) {
  const calls: { method: string; url: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url });
    if (url.includes("oauth2")) return Response.json({ access_token: "a" });
    if (url.endsWith("/token")) {
      return Response.json({ method: "DNS_TXT", token: TOKEN });
    }
    if (url.includes("/webResource")) {
      return seen.shift()
        ? Response.json({ id: "dns://example.com" })
        : Response.json({ error: { code: 400 } }, { status: 400 });
    }
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const added = (calls: { method: string; url: string }[]) =>
  calls.filter(({ method }) => method === "PUT").map(({ url }) => url);

it("adds the record, proves the domain and adds the site", async () => {
  const { calls, fetcher } = google([false, true]);
  const addTextRecord = vi.fn(async () => true);
  expect(
    await setUpSearchSite(args, { fetch: fetcher, addTextRecord }),
  ).toEqual({ state: "done", site: "example.com" });
  expect(addTextRecord).toHaveBeenCalledWith("example.com", TOKEN);
  expect(added(calls)).toEqual([
    "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com",
  ]);
});

it("leaves the DNS alone when Google finds the record already", async () => {
  const { calls, fetcher } = google([true]);
  const addTextRecord = vi.fn(async () => true);
  const setup = await setUpSearchSite(args, { fetch: fetcher, addTextRecord });
  expect(setup.state).toBe("done");
  expect(addTextRecord).not.toHaveBeenCalled();
  expect(added(calls)).toHaveLength(1);
});

it("does not add the site before Google has seen the record", async () => {
  const { calls, fetcher } = google([false, false]);
  expect(
    await setUpSearchSite(args, {
      fetch: fetcher,
      addTextRecord: async () => true,
    }),
  ).toEqual({ state: "waiting" });
  expect(added(calls)).toEqual([]);
});

it("hands over the record when the DNS is not Morph's", async () => {
  const { calls, fetcher } = google([false]);
  expect(
    await setUpSearchSite(args, {
      fetch: fetcher,
      addTextRecord: async () => false,
    }),
  ).toEqual({ state: "record", name: "example.com", content: TOKEN });
  expect(added(calls)).toEqual([]);
});
