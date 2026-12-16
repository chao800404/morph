// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { storage } from "./index";
afterEach(() => vi.unstubAllGlobals());
it("reuses the caller upload ID and leaves Content-Length to the browser", async () => {
  const fetch = vi.fn(async (_path: string, _options: RequestInit) =>
    Response.json({ id: "image", version: 1, bytes: 16, mime: "image/png" }),
  );
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", fetch);
  const file = new Blob([new Uint8Array(16)], { type: "image/png" });
  const id = storage.uploadId();
  await storage.put(file, id);
  await storage.put(file, id);
  for (const [path, opts] of fetch.mock.calls) {
    expect(path).toBe("/__morph/api/v1/storage/put");
    expect(opts.body).toBe(file);
    const headers = new Headers(opts.headers);
    expect(headers.has("Content-Length")).toBe(false);
    expect(headers.get("X-Morph-Upload-Id")).toBe(id);
    expect(headers.get("X-Morph-Sha256")).toMatch(/^[a-f0-9]{64}$/);
    expect(opts.credentials).toBe("same-origin");
    expect(opts.redirect).toBe("error");
  }
});
it("refuses cross-origin delivery URLs", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ url: "https://other.example/private" })),
  );
  await expect(storage.url("id")).rejects.toMatchObject({
    code: "invalid_response",
  });
});

it("carries the service's refusal code so a retry in progress is told apart from a conflict", async () => {
  vi.stubGlobal("window", {});
  const file = new Blob([new Uint8Array(16)], { type: "image/png" });
  const answer = (body: BodyInit, status: number) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status })),
    );
  for (const reason of ["upload_in_progress", "upload_conflict"]) {
    answer(JSON.stringify({ code: reason, message: "ignored" }), 409);
    await expect(storage.put(file, "same-id")).rejects.toMatchObject({
      code: "store_error",
      status: 409,
      reason,
      // The words stay the SDK's own; nothing is copied from the response.
      message: "The content service reported an error.",
    });
  }
  // Only a plain code is carried; anything else is dropped.
  for (const body of [
    "<html>bad gateway</html>",
    JSON.stringify({ code: "<script>" }),
    JSON.stringify({ code: 409 }),
    JSON.stringify(null),
  ]) {
    answer(body, 502);
    await expect(storage.put(file, "same-id")).rejects.toMatchObject({
      code: "store_error",
      status: 502,
      reason: null,
    });
  }
});
it("carries the refusal code of a signed download as well", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      path.startsWith("/__morph/api/")
        ? Response.json({ url: "/__morph/storage/file?id=a" })
        : Response.json({ code: "not_found" }, { status: 404 }),
    ),
  );
  await expect(storage.get("a")).rejects.toMatchObject({
    code: "store_error",
    status: 404,
    reason: "not_found",
  });
});
