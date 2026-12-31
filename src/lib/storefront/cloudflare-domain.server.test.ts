import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { addTextRecord } from "./cloudflare-domain.server";

beforeEach(() => {
  Object.assign(env, {
    CLOUDFLARE_API_TOKEN: "token",
    CLOUDFLARE_ZONE_ID: "zone",
  });
});

function cloudflare(records: { content: string }[], status = 200) {
  const writes: unknown[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ success: status === 200, result: {} }, { status });
    }
    return Response.json({
      success: true,
      result: url.includes("dns_records") ? records : { name: "example.com" },
    });
  }) as unknown as typeof fetch;
  return { writes, fetcher };
}

it("adds one TXT record beside the ones there are", async () => {
  const { writes, fetcher } = cloudflare([{ content: '"v=spf1 ~all"' }]);
  expect(await addTextRecord("shop.example.com", "proof", fetcher)).toBe(true);
  expect(writes).toEqual([
    expect.objectContaining({
      type: "TXT",
      name: "shop.example.com",
      content: '"proof"',
    }),
  ]);
});

it("writes nothing when the record is there", async () => {
  const { writes, fetcher } = cloudflare([{ content: '"proof"' }]);
  expect(await addTextRecord("example.com", "proof", fetcher)).toBe(true);
  expect(writes).toEqual([]);
});

it("says no for a name outside the zone, and for a token that may not write", async () => {
  const other = cloudflare([]);
  expect(await addTextRecord("notexample.com", "proof", other.fetcher)).toBe(
    false,
  );
  expect(other.writes).toEqual([]);
  expect(
    await addTextRecord("example.com", "proof", cloudflare([], 403).fetcher),
  ).toBe(false);
});
