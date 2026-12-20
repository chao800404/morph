import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import { serveStaticAstro } from "./astro-static-response";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const byteSize = (value: string) => new TextEncoder().encode(value).byteLength;

const page = "runtime/client/index.html";
const sha = "a".repeat(64);
const manifest = {
  buildId: "build-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  sourceRevisionId: "rev-1",
  revisionNumber: 1,
  inputHash: "hash",
  compilerId: "astro-native",
  compilerVersion: "1",
  sourceEntry: "src/pages/index.astro",
  artifactEntry: page,
  runtime: {
    kind: "static",
    clientAssetsDirectory: "runtime/client",
    staticPages: [{ path: "/", artifactPath: page, sha256: sha }],
  },
  files: [{ path: page, sha256: sha, size: 1, contentType: "text/html" }],
} as unknown as CanonicalThemeBuildManifest;

function serve(
  path: string,
  options?: { manifest?: CanonicalThemeBuildManifest; bucket?: R2BucketLike },
) {
  return serveStaticAstro(new Request(`https://shop.test${path}`), {
    manifest: options?.manifest ?? manifest,
    artifactPrefix: "builds/build-1",
    releaseId: "release-1",
    enabled: true,
    bucket: options?.bucket,
  });
}

describe("serveStaticAstro request paths", () => {
  it.each(["/a//b", "/%E0%A4"])(
    "answers a malformed path %s as a client error, not an outage",
    async (path) => {
      const response = await serve(path);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    },
  );

  it("still answers an unknown well-formed path with 404", async () => {
    expect((await serve("/missing.js")).status).toBe(404);
  });

  it("serves allowed static XML files with document security headers preserved", async () => {
    const body = "<rss version=\"2.0\"><channel/></rss>";
    const xmlPath = "runtime/client/rss.xml";
    const xmlManifest = {
      ...manifest,
      files: [
        ...manifest.files,
        {
          path: xmlPath,
          sha256: sha256(body),
          sizeBytes: byteSize(body),
          contentType: "application/xml; charset=utf-8",
        },
      ],
    } as unknown as CanonicalThemeBuildManifest;
    const r2Bucket = {
      get: async (key: string) => {
        if (key !== `builds/build-1/${xmlPath}`) return null;
        const bytes = new TextEncoder().encode(body);
        return {
          size: bytes.byteLength,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          text: async () => body,
          arrayBuffer: async () => bytes.buffer,
        };
      },
    } as unknown as R2BucketLike;

    const response = await serve("/rss.xml", { manifest: xmlManifest, bucket: r2Bucket });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBe(
      "no-store",
    );
    expect(response.headers.get("content-type")).toBe(
      "application/xml; charset=utf-8",
    );
  });

  it.each([
    ["/xhtml.xml", "runtime/client/xhtml.xml", "application/xhtml+xml"],
    ["/fake.js", "runtime/client/fake.js", "application/xml"],
    ["/weird.xml", "runtime/client/weird.xml", "application/mathml+xml"],
    ["/extra.html", "runtime/client/extra.html", "text/html"],
  ])("returns 503 for disallowed static file %s (%s)", async (urlPath, filePath, contentType) => {
    const body = "<x/>";
    const customManifest = {
      ...manifest,
      files: [
        ...manifest.files,
        {
          path: filePath,
          sha256: sha256(body),
          sizeBytes: byteSize(body),
          contentType,
        },
      ],
    } as unknown as CanonicalThemeBuildManifest;
    const response = await serve(urlPath, { manifest: customManifest });
    expect(response.status).toBe(503);
  });
});
