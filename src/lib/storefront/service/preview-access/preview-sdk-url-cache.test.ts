import { describe, expect, it } from "vitest";
import {
  forwardThroughCachedSdkUrl,
  PreviewSdkUrlCache,
} from "./preview-sdk-url-cache";

const PARENT = "preview.example.test";
const OTHER_PARENT = "preview.other.test";
const PREVIEW_ID = "0123456789abcdef0123456789abcdef";
const SDK_A = `https://5173-${PREVIEW_ID}-tokena.${PARENT}`;
const SDK_B = `https://5173-${PREVIEW_ID}-tokenb.${PARENT}`;
const PV = `https://pv-${PREVIEW_ID}.${PARENT}`;

function sdkRefusal(status: 404 | 410, code: string): Response {
  return new Response(JSON.stringify({ error: "refused", code }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A resolver and a sandbox whose answers the test decides, counting calls. */
function harness(
  options: {
    addresses?: Array<string | null>;
    answer?: (request: Request, attempt: number) => Response | null;
    now?: () => number;
  } = {},
) {
  const addresses = [...(options.addresses ?? [SDK_A])];
  const resolved: string[] = [];
  const sent: Request[] = [];
  const cache = new PreviewSdkUrlCache({
    maxEntries: 4,
    maxAgeMs: 60_000,
    now: options.now ?? (() => 0),
  });
  const forward = (request: Request, parent = PARENT) =>
    forwardThroughCachedSdkUrl({
      cache,
      previewId: PREVIEW_ID,
      previewParentHostname: parent,
      request,
      resolve: async () => {
        resolved.push(parent);
        const next = addresses.length > 1 ? addresses.shift()! : addresses[0]!;
        return next ?? null;
      },
      send: async (request) => {
        sent.push(request);
        return (
          options.answer?.(request, sent.length) ??
          new Response(`module ${sent.length}`, {
            headers: { "content-type": "text/javascript" },
          })
        );
      },
    });
  return { cache, forward, resolved, sent };
}

describe("the pv- proxy's SDK address cache", () => {
  it("asks for the SDK address once, then serves later requests from the cache", async () => {
    const { forward, resolved, sent } = harness();

    const first = await forward(new Request(`${PV}/src/a.tsx?t=1`));
    const second = await forward(new Request(`${PV}/src/b.tsx`));

    expect(first!.status).toBe(200);
    expect(second!.status).toBe(200);
    expect(resolved).toHaveLength(1);
    // Both reach the SDK host, path and query unchanged.
    expect(sent.map((request) => request.url)).toEqual([
      `${SDK_A}/src/a.tsx?t=1`,
      `${SDK_A}/src/b.tsx`,
    ]);
  });

  it("keeps a separate entry per preview parent hostname", async () => {
    const { forward, resolved } = harness();

    await forward(new Request(`${PV}/a`), PARENT);
    await forward(new Request(`${PV}/a`), OTHER_PARENT);
    await forward(new Request(`${PV}/b`), OTHER_PARENT);

    expect(resolved).toEqual([PARENT, OTHER_PARENT]);
  });

  it("never caches an absent address", async () => {
    const { forward, resolved, sent } = harness({ addresses: [null] });

    expect(await forward(new Request(`${PV}/a`))).toBeNull();
    expect(await forward(new Request(`${PV}/a`))).toBeNull();

    expect(resolved).toHaveLength(2);
    expect(sent).toHaveLength(0);
  });

  it("asks again once an entry is older than its maximum age", async () => {
    let now = 0;
    const { forward, resolved } = harness({ now: () => now });

    await forward(new Request(`${PV}/a`));
    now = 59_999;
    await forward(new Request(`${PV}/a`));
    expect(resolved).toHaveLength(1);
    now = 60_000;
    await forward(new Request(`${PV}/a`));
    expect(resolved).toHaveLength(2);
  });

  it("holds a bounded number of entries, dropping the least recently used", () => {
    const cache = new PreviewSdkUrlCache({
      maxEntries: 2,
      maxAgeMs: 60_000,
      now: () => 0,
    });
    cache.set("a", PARENT, SDK_A);
    cache.set("b", PARENT, SDK_A);
    expect(cache.get("a", PARENT)).toBe(SDK_A);
    cache.set("c", PARENT, SDK_A);

    expect(cache.get("b", PARENT)).toBeNull();
    expect(cache.get("a", PARENT)).toBe(SDK_A);
    expect(cache.get("c", PARENT)).toBe(SDK_A);
  });

  it("forgets every entry of one preview when it is started or stopped here", () => {
    const cache = new PreviewSdkUrlCache({
      maxEntries: 4,
      maxAgeMs: 60_000,
      now: () => 0,
    });
    cache.set(PREVIEW_ID, PARENT, SDK_A);
    cache.set(PREVIEW_ID, OTHER_PARENT, SDK_A);
    cache.set("other", PARENT, SDK_B);

    cache.forgetPreview(PREVIEW_ID);

    expect(cache.get(PREVIEW_ID, PARENT)).toBeNull();
    expect(cache.get(PREVIEW_ID, OTHER_PARENT)).toBeNull();
    expect(cache.get("other", PARENT)).toBe(SDK_B);
  });

  for (const [status, code] of [
    [410, "STALE_PREVIEW_URL"],
    [404, "INVALID_TOKEN"],
  ] as const) {
    it(`re-resolves and retries a GET once when a cached address answers ${status} ${code}`, async () => {
      const { forward, resolved, sent } = harness({
        addresses: [SDK_A, SDK_B],
        answer: (request) =>
          request.url.startsWith(SDK_A) && sent.length > 1
            ? sdkRefusal(status, code)
            : null,
      });

      await forward(new Request(`${PV}/warm`));
      const response = await forward(new Request(`${PV}/src/a.tsx`));

      expect(response!.status).toBe(200);
      expect(resolved).toHaveLength(2);
      expect(sent.map((request) => request.url)).toEqual([
        `${SDK_A}/warm`,
        `${SDK_A}/src/a.tsx`,
        `${SDK_B}/src/a.tsx`,
      ]);

      // The fresh address is the one kept.
      await forward(new Request(`${PV}/src/b.tsx`));
      expect(resolved).toHaveLength(2);
      expect(sent.at(-1)!.url).toBe(`${SDK_B}/src/b.tsx`);
    });
  }

  it("retries a HEAD the same way, and only once even if the fresh address is refused too", async () => {
    const { forward, resolved, sent } = harness({
      addresses: [SDK_A, SDK_B],
      answer: (_request, attempt) =>
        attempt > 1 ? sdkRefusal(410, "STALE_PREVIEW_URL") : null,
    });

    await forward(new Request(`${PV}/warm`));
    const response = await forward(
      new Request(`${PV}/src/a.tsx`, { method: "HEAD" }),
    );

    expect(response!.status).toBe(410);
    expect(resolved).toHaveLength(2);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.method).toBe("HEAD");
    expect(sent[2]!.url).toBe(`${SDK_B}/src/a.tsx`);
  });

  for (const [status, body, contentType] of [
    [404, "Not found in the Theme", "text/plain"],
    [500, "Theme crashed", "text/plain"],
    [404, JSON.stringify({ code: "NOT_FOUND" }), "application/json"],
    [410, JSON.stringify({ code: "GONE" }), "application/json"],
  ] as const) {
    it(`leaves a Theme's own ${status} (${body}) alone: no evict, no retry, body intact`, async () => {
      const { forward, resolved, sent } = harness({
        answer: (_request, attempt) =>
          attempt > 1
            ? new Response(body, {
                status,
                headers: { "content-type": contentType },
              })
            : null,
      });

      await forward(new Request(`${PV}/warm`));
      const response = await forward(new Request(`${PV}/missing`));

      expect(response!.status).toBe(status);
      expect(await response!.text()).toBe(body);
      expect(sent).toHaveLength(2);
      await forward(new Request(`${PV}/again`));
      expect(resolved).toHaveLength(1);
    });
  }

  it("does not retry a POST refused at a cached address, but stops using that address", async () => {
    const { forward, resolved, sent } = harness({
      addresses: [SDK_A, SDK_B],
      answer: (request, attempt) =>
        request.method === "POST" && attempt === 2
          ? sdkRefusal(410, "STALE_PREVIEW_URL")
          : null,
    });

    await forward(new Request(`${PV}/warm`));
    const response = await forward(
      new Request(`${PV}/_serverFn/x`, { method: "POST", body: "payload" }),
    );

    expect(response!.status).toBe(410);
    expect(sent).toHaveLength(2);
    expect(resolved).toHaveLength(1);

    await forward(new Request(`${PV}/next`));
    expect(resolved).toHaveLength(2);
    expect(sent.at(-1)!.url).toBe(`${SDK_B}/next`);
  });

  it("does not retry a WebSocket upgrade refused at a cached address", async () => {
    const { forward, resolved, sent } = harness({
      addresses: [SDK_A, SDK_B],
      answer: (_request, attempt) =>
        attempt === 2 ? sdkRefusal(404, "INVALID_TOKEN") : null,
    });

    await forward(new Request(`${PV}/warm`));
    const response = await forward(
      new Request(`${PV}/`, { headers: { upgrade: "websocket" } }),
    );

    expect(response!.status).toBe(404);
    expect(sent).toHaveLength(2);
    expect(resolved).toHaveLength(1);
  });

  it("answers not running when the fresh lookup after a refusal finds no address", async () => {
    const { forward, resolved, sent } = harness({
      addresses: [SDK_A, null],
      answer: (_request, attempt) =>
        attempt === 2 ? sdkRefusal(410, "STALE_PREVIEW_URL") : null,
    });

    await forward(new Request(`${PV}/warm`));
    const response = await forward(new Request(`${PV}/src/a.tsx`));

    expect(response).toBeNull();
    expect(resolved).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });
});
