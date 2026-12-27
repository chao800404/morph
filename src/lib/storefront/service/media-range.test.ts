// @vitest-environment node
import { expect, it } from "vitest";
import { mediaRange } from "./media-range";

function get(range: string, ifRange?: string, method = "GET") {
  const headers = new Headers({ range });
  if (ifRange) headers.set("If-Range", ifRange);
  return mediaRange(
    new Request("https://example.org/video", {
      headers: Object.fromEntries(headers.entries()),
      method,
    }),
    new Response("0123456789", {
      headers: { "content-type": "video/webm", etag: '"abc"' },
    }),
    10,
  );
}
it.each([
  ["bytes=1-3", "123"],
  ["bytes=7-", "789"],
  ["bytes=-3", "789"],
  ["bytes=8-12", "89"],
])("serves %s", async (range, text) => {
  const r = get(range, '"abc"');
  expect(r.status).toBe(206);
  expect(r.headers.get("content-range")).toBe(
    "bytes " + text[0] + "-" + text.at(-1) + "/10",
  );
  expect(await r.text()).toBe(text);
});
it("ignores malformed, multipart and stale ranges", async () => {
  for (const r of [
    get("bytes=3-2"),
    get("bytes=0-1,3-4"),
    get("bytes=0-1", 'W/"abc"'),
    get("bytes=0-1", '"old"'),
  ]) {
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("0123456789");
  }
  expect(get("bytes=0-2", undefined, "HEAD").status).toBe(200);
});
it("reports unsatisfied ranges", () => {
  for (const range of ["bytes=-0", "bytes=10-"]) {
    const r = get(range);
    expect(r.status).toBe(416);
    expect(r.headers.get("content-range")).toBe("bytes */10");
    expect(r.body).toBeNull();
  }
});

it("cancels upstream as soon as a range spanning two chunks is complete", async () => {
  let cancelled = false;
  const chunks = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
      controller.enqueue(Uint8Array.of(3, 4));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = mediaRange(
    new Request("https://example.org/audio", {
      headers: { range: "bytes=1-2" },
    }),
    new Response(chunks, { headers: { "content-type": "audio/ogg" } }),
    100,
  );
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    Uint8Array.of(2, 3),
  );
  expect(cancelled).toBe(true);
});
