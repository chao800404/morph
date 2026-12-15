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
