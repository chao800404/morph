import { describe, expect, it, vi } from "vitest";
import {
  validateExternalAssetBytes,
  acquireConfirmedExternalAssets,
  acquireSingleExternalAsset,
  diffExternalAssetManifests,
  extractFontUrlsFromCss,
  isPublicIpAddress,
  type ExternalAssetTransport,
} from "./external-asset-acquire";
import {
  redactExternalAssetUrlForLog,
  maxBytesForExternalAssetKind,
  validateExternalAssetUrl,
} from "./external-asset-types";
import { calculateThemeSourceSha256 } from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import type { ThemeSourceBlobStore } from "@/lib/storefront/storage/theme-storage.types";

const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const WOFF2_STUB = Uint8Array.from([
  0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
]);

function makeMemoryBlobStore() {
  const blobs = new Map<string, Uint8Array>();
  let puts = 0;
  let gets = 0;
  const store: ThemeSourceBlobStore = {
    async putImmutable(blob) {
      const bytes =
        typeof blob.content === "string"
          ? new TextEncoder().encode(blob.content)
          : blob.content;
      if (blobs.has(blob.digest)) return false;
      blobs.set(blob.digest, new Uint8Array(bytes));
      puts += 1;
      return true;
    },
    async getImmutable(digest) {
      gets += 1;
      const found = blobs.get(digest);
      return found ? new Uint8Array(found) : null;
    },
    async hasImmutable(digest) {
      return blobs.has(digest);
    },
  };
  return { store, blobs, getPuts: () => puts, getGets: () => gets };
}

const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];

describe("external-asset URL security & redaction", () => {
  it("refuses HTTP, embedded credentials, non-public host literals, and secret query params", () => {
    expect(() => validateExternalAssetUrl("http://images.example.com/a.png")).toThrow(
      /EXTERNAL_ASSET_PROTOCOL_REFUSED/,
    );
    expect(() =>
      validateExternalAssetUrl("https://user:supersecret@images.example.com/a.png"),
    ).toThrow(/EXTERNAL_ASSET_CREDENTIALS_REFUSED/);
    for (const secretUrl of [
      "https://images.example.com/a.png?token=abc123SECRET",
      "https://images.example.com/a.png?api_key=MYKEY999",
      "https://images.example.com/a.png?X-Amz-Signature=deadbeef",
    ]) {
      let message = "";
      try {
        validateExternalAssetUrl(secretUrl);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("EXTERNAL_ASSET_SECRET_URL_REFUSED");
      expect(message).not.toContain("abc123SECRET");
      expect(message).not.toContain("MYKEY999");
      expect(message).not.toContain("deadbeef");
    }
    for (const privateUrl of [
      "https://localhost/a.png",
      "https://sub.localhost/a.png",
      "https://127.0.0.1/a.png",
      "https://169.254.169.254/latest/meta-data/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://10.0.0.5/a.png",
      "https://172.16.0.1/a.png",
      "https://192.168.1.10/a.png",
      "https://[::1]/a.png",
      "https://[::ffff:127.0.0.1]/a.png",
    ]) {
      expect(() => validateExternalAssetUrl(privateUrl)).toThrow(
        /EXTERNAL_ASSET_HOST_REFUSED/,
      );
    }
  });

  it("redacts credentials, fragments, and query values for logs", () => {
    const redacted = redactExternalAssetUrlForLog(
      "https://admin:pass@fonts.example.com/css2?family=Inter&token=xyz#hash",
    );
    expect(redacted).not.toContain("admin");
    expect(redacted).not.toContain("pass");
    expect(redacted).not.toContain("xyz");
    expect(redacted).not.toContain("hash");
    expect(redacted).toContain("%5BREDACTED%5D");
  });

  it("classifies public vs non-public IPv4 and IPv6 addresses", () => {
    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
    expect(isPublicIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    expect(isPublicIpAddress("127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("100.64.0.1")).toBe(false);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("192.168.0.1")).toBe(false);
    for (const ip of ["0:0:0:0:0:0:0:1", "0:0:0:0:0:ffff:7f00:1", "2001:db8::1", "203.0.113.1", "198.51.100.1"]) {
      expect(isPublicIpAddress(ip)).toBe(false);
    }
    expect(isPublicIpAddress("fc00::1")).toBe(false);
    expect(isPublicIpAddress("fe80::1")).toBe(false);
    expect(isPublicIpAddress("::ffff:7f00:1")).toBe(false);
    expect(isPublicIpAddress("::ffff:10.0.0.1")).toBe(false);
  });
});

describe("acquireSingleExternalAsset", () => {
  it("refuses unapproved origins, private DNS results, and non-public IP literals", async () => {
    await expect(
      acquireSingleExternalAsset(
        { url: "https://images.unsplash.com/photo-1", expectedKind: "image" },
        {
          approvedOrigins: new Set(),
          resolver: publicResolver,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);

    await expect(
      acquireSingleExternalAsset(
        { url: "https://evil.example.com/photo.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://evil.example.com"]),
          resolver: async () => [{ address: "169.254.169.254", family: 4 }],
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_IP_BLOCKED/);
  });

  it("enforces redirect limit, blocks HTTPS->HTTP downgrade, and blocks redirect to unapproved origin", async () => {
    const loopTransport: ExternalAssetTransport = async () => ({
      status: 302,
      headers: { location: "https://cdn.example.com/next.png" },
      bytes: new Uint8Array(0),
    });
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn.example.com/start.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn.example.com"]),
          resolver: publicResolver,
          transport: loopTransport,
          maxRedirects: 2,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_REDIRECT_LIMIT/);

    const downgradeTransport: ExternalAssetTransport = async () => ({
      status: 302,
      headers: { location: "http://cdn.example.com/insecure.png" },
      bytes: new Uint8Array(0),
    });
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn.example.com/start.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn.example.com"]),
          resolver: publicResolver,
          transport: downgradeTransport,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_PROTOCOL_REFUSED/);

    const unapprovedRedirectTransport: ExternalAssetTransport = async () => ({
      status: 302,
      headers: { location: "https://other.example.com/x.png" },
      bytes: new Uint8Array(0),
    });
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn.example.com/start.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn.example.com"]),
          resolver: publicResolver,
          transport: unapprovedRedirectTransport,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_ORIGIN_UNAUTHORIZED/);
  });

  it("strips auth/cookie headers and refuses SVG/HTML disguised as PNG", async () => {
    const observedHeaders: Readonly<Record<string, string>>[] = [];
    const pngTransport: ExternalAssetTransport = async () => ({
      status: 200,
      headers: { "content-type": "image/png" },
      bytes: PNG_1X1,
    });
    const ok = await acquireSingleExternalAsset(
      { url: "https://cdn.example.com/ok.png", expectedKind: "image" },
      {
        approvedOrigins: new Set(["https://cdn.example.com"]),
        resolver: publicResolver,
        transport: pngTransport,
        headerObserver: (h) => observedHeaders.push(h),
      },
    );
    expect(ok.entry.width).toBe(1);
    expect(ok.entry.height).toBe(1);
    expect(observedHeaders[0]).not.toHaveProperty("cookie");
    expect(observedHeaders[0]).not.toHaveProperty("authorization");

    const svgTransport: ExternalAssetTransport = async () => ({
      status: 200,
      headers: { "content-type": "image/png" },
      bytes: new TextEncoder().encode("<svg><script>alert(1)</script></svg>"),
    });
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn.example.com/bad.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn.example.com"]),
          resolver: publicResolver,
          transport: svgTransport,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_IMAGE_INVALID/);

    const oversizeTransport: ExternalAssetTransport = async (
      _pinned,
      _headers,
      _timeout,
      maxBytes,
    ) => {
      throw new Error(`EXTERNAL_ASSET_SIZE_EXCEEDED: ${maxBytes}`);
    };
    await expect(
      acquireSingleExternalAsset(
        { url: "https://cdn.example.com/big.png", expectedKind: "image" },
        {
          approvedOrigins: new Set(["https://cdn.example.com"]),
          resolver: publicResolver,
          transport: oversizeTransport,
          maxBytesOverride: 10,
        },
      ),
    ).rejects.toThrow(/EXTERNAL_ASSET_SIZE_EXCEEDED/);
  });
});

describe("acquireConfirmedExternalAssets dedup & CSS font extraction", () => {
  it("extracts HTTPS font URLs from CSS2 and deduplicates R2 puts", async () => {
    const css = `
      @font-face {
        font-family: "Demo";
        src: url(https://fonts.gstatic.com/s/demo/v1/abc.woff2) format("woff2"),
             url(http://insecure.example.com/ignored.woff2) format("woff2"),
             url(data:font/woff2;base64,AAAA) format("woff2");
      }
    `;
    expect(
      extractFontUrlsFromCss(css, "https://fonts.googleapis.com/css2?family=Demo"),
    ).toEqual(["https://fonts.gstatic.com/s/demo/v1/abc.woff2"]);

    const mem = makeMemoryBlobStore();
    const transport: ExternalAssetTransport = async (pinned) => {
      if (pinned.url.hostname === "fonts.googleapis.com") {
        return {
          status: 200,
          headers: { "content-type": "text/css; charset=utf-8" },
          bytes: new TextEncoder().encode(css),
        };
      }
      if (pinned.url.hostname === "fonts.gstatic.com") {
        return {
          status: 200,
          headers: { "content-type": "font/woff2" },
          bytes: WOFF2_STUB,
        };
      }
      return {
        status: 200,
        headers: { "content-type": "image/png" },
        bytes: PNG_1X1,
      };
    };

    const resolver = vi.fn(publicResolver);
    const first = await acquireConfirmedExternalAssets(
      [
        {
          url: "https://fonts.googleapis.com/css2?family=Demo",
          expectedKind: "font-stylesheet",
          varyUserAgent: "Mozilla/5.0 WOFF2",
        },
        { url: "https://cdn.example.com/a.png", expectedKind: "image" },
        { url: "https://cdn.example.com/b.png", expectedKind: "image" },
      ],
      {
        approvedOrigins: new Set([
          "https://fonts.googleapis.com",
          "https://fonts.gstatic.com",
          "https://cdn.example.com",
        ]),
        blobStore: mem.store,
        resolver,
        transport,
        nowIso: "2026-12-28T00:00:00.000Z",
      },
    );

    // 4 manifest entries (CSS2 + woff2 + a.png + b.png), only 3 R2 puts (a.png & b.png dedup!).
    expect(first.entries).toHaveLength(4);
    expect(first.r2Ops.puts).toBe(3);
    expect(first.r2Ops.skippedDedup).toBe(1);
    expect(first.entries.find((e) => e.requestUrl.includes("/a.png"))?.digest).toBe(
      calculateThemeSourceSha256(PNG_1X1),
    );

    // Re-acquiring identical content against existing entries skips ALL puts.
    const second = await acquireConfirmedExternalAssets(
      [
        { url: "https://cdn.example.com/a.png", expectedKind: "image" },
        { url: "https://cdn.example.com/b.png", expectedKind: "image" },
      ],
      {
        approvedOrigins: new Set(["https://cdn.example.com"]),
        blobStore: mem.store,
        previousEntries: first.entries,
        resolver,
        transport,
        nowIso: "2026-12-28T00:05:00.000Z",
      },
    );
    expect(second.r2Ops.puts).toBe(0);
    expect(second.r2Ops.skippedDedup).toBe(2);
    expect(second.diff.unchanged).toHaveLength(2);
    expect(second.diff.removed).toHaveLength(2);

    const diff = diffExternalAssetManifests(first.entries, second.entries);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(2);
  });
});

it("bounds font catalogs separately from stylesheets", () => {
  expect(maxBytesForExternalAssetKind("font-metadata")).toBe(3 * 1024 * 1024);
  expect(maxBytesForExternalAssetKind("font-stylesheet")).toBe(2 * 1024 * 1024);
});

it("checks negotiated WebP bytes even when a CDN retains the original MIME", () => {
  const bytes = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
  const url = new URL("https://cdn.example.com/a.png");
  expect(validateExternalAssetBytes("image", "image/png", bytes, url)).toEqual({
    mimeType: "image/webp", width: 1, height: 1,
  });
  expect(() => validateExternalAssetBytes("image", "text/html", bytes, url)).toThrow();
  expect(() => validateExternalAssetBytes("image", "image/png", bytes.slice(0, -1), url)).toThrow();
  bytes.writeUInt16LE(16383, 26);
  bytes.writeUInt16LE(16383, 28);
  expect(() => validateExternalAssetBytes("image", "image/png", bytes, url)).toThrow();
});
