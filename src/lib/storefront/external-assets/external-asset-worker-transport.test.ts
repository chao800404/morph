import { describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE,
  ExternalAssetWorkerdUnverifiedError,
  createWorkerExternalAssetTransport,
  filterSafeExternalAssetHeaders,
} from "./external-asset-worker-transport";
import { acquireSingleExternalAsset } from "./external-asset-acquire";

describe("external-asset-worker-transport", () => {
  it("strips Cookie, Authorization, and platform headers before egress", () => {
    const safe = filterSafeExternalAssetHeaders({
      Accept: "image/webp",
      "User-Agent": "Mozilla/5.0",
      Cookie: "session=secret",
      Authorization: "Bearer tok",
      "cf-access-jwt-assertion": "jwt",
      "x-morph-access-proof": "proof",
    });
    expect(safe).toEqual({
      accept: "image/webp",
      "user-agent": "Mozilla/5.0",
    });
  });

  it("uses redirect:manual and re-validates redirect target origins on every hop", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url === "https://cdn-a.example.com/start.png") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.org/payload.png" },
        });
      }
      throw new Error("Should not follow unapproved redirect");
    });

    const transport = createWorkerExternalAssetTransport(
      fetchMock as unknown as typeof fetch,
    );
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn-a.example.com/start.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn-a.example.com"]),
          resolver: async () => [{ address: "93.184.216.34", family: 4 }],
          transport,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts streaming responses that exceed maxBytes", async () => {
    const bigChunk = new Uint8Array(64);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bigChunk);
        controller.enqueue(bigChunk);
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const transport = createWorkerExternalAssetTransport(
      fetchMock as unknown as typeof fetch,
    );
    await expect(
      transport(
        {
          url: new URL("https://cdn.example.com/huge.png"),
          pinnedAddress: "93.184.216.34",
          pinnedFamily: 4,
        },
        { accept: "image/png" },
        5000,
        100,
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_SIZE_EXCEEDED/);
  });

  it("rejects declared content-length exceeding maxBytes before reading body", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": "999999999",
        },
      }),
    );
    const transport = createWorkerExternalAssetTransport(
      fetchMock as unknown as typeof fetch,
    );
    await expect(
      transport(
        {
          url: new URL("https://cdn.example.com/huge.png"),
          pinnedAddress: "93.184.216.34",
          pinnedFamily: 4,
        },
        { accept: "image/png" },
        5000,
        1000,
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_SIZE_EXCEEDED/);
  });

  it("exposes explicit fail-closed error code for unverified workerd runtime", () => {
    const err = new ExternalAssetWorkerdUnverifiedError();
    expect(err.code).toBe(EXTERNAL_ASSET_WORKERD_UNVERIFIED_CODE);
    expect(err.message).toMatch(/DNS-rebinding/);
  });
});
