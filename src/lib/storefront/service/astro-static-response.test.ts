import { describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { serveStaticAstro } from "./astro-static-response";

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

function serve(path: string) {
  return serveStaticAstro(new Request(`https://shop.test${path}`), {
    manifest,
    artifactPrefix: "builds/build-1",
    releaseId: "release-1",
    enabled: true,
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
});
