import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { createOfflineImageHandler } from "./astro-preview-offline-images";

const image = {
  requestUrl: "https://example.org/a?x=2",
  finalUrl: "https://cdn.example.org/a",
  digest: "a".repeat(64),
  mimeType: "image/jpeg",
};
const raw = "/_image?href=" + encodeURIComponent(image.requestUrl) + "&w=80";
const local = "/__morph_preview_image/" + image.digest;
function response() {
  return new ServerResponse(new IncomingMessage(new Socket()));
}

it("keeps Cloudflare transforms and replays only the confirmed revision image", async () => {
  const read = vi.fn(() => new Response("bytes"));
  const handler = createOfflineImageHandler([image], () => true, read);
  const req = { url: raw, originalUrl: raw, method: "GET" };
  const next = vi.fn();
  await handler(req, response(), next);
  expect(req.url).toBe("/_image?href=" + encodeURIComponent(local) + "&w=80");
  expect(req.originalUrl).toBe(req.url);
  expect(read).not.toHaveBeenCalled();
  const res = response();
  const headers = vi.spyOn(res, "writeHead");
  await handler({ url: local, method: "GET" }, res, next);
  expect(read).toHaveBeenCalledWith(image.requestUrl, image.digest);
  expect(res.statusCode).toBe(200);
  expect(headers).toHaveBeenCalledWith(
    200,
    expect.objectContaining({ "Content-Type": "image/jpeg" }),
  );
  expect(next).toHaveBeenCalledTimes(1);
});

it("leaves unapproved URLs alone and never falls back on corrupt bytes", async () => {
  const read = vi.fn(() => {
    throw new Error("bad digest");
  });
  for (const denied of [image.requestUrl, image.finalUrl]) {
    const handler = createOfflineImageHandler(
      [image],
      (url) => url !== denied,
      read,
    );
    const req = { url: raw, method: "GET" };
    await handler(req, response(), vi.fn());
    expect(req.url).toBe(raw);
    await handler({ url: local, method: "GET" }, response(), vi.fn());
  }
  const handler = createOfflineImageHandler([image], () => true, read);
  const next = vi.fn();
  const req = { url: raw.replace("x%3D2", "x%3D3"), method: "GET" };
  await handler(req, response(), next);
  expect(req.url).toContain("x%3D3");
  await handler({ url: local, method: "POST" }, response(), next);
  expect(read).not.toHaveBeenCalled();
  const res = response();
  await handler({ url: local, method: "GET" }, res, next);
  expect(res.statusCode).toBe(502);
  expect(next).toHaveBeenCalledTimes(2);
});
