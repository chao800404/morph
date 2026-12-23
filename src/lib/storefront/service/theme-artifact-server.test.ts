import { describe, expect, it, vi } from "vitest";
import {
  PREVIEW_ARTIFACT_POLICY,
  isContentHashedArtifactPath,
  PRODUCTION_ARTIFACT_POLICY,
  resolveMimeFallback,
  sanitizeArtifactPath,
  serveThemeArtifact,
} from "./theme-artifact-server";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";

function file(path: string, contentType: string) {
  return { path, contentType, sizeBytes: 10, sha256: "0".repeat(64) };
}

/** Shape a TanStack Start build produces: the entry lives under `preview/`. */
const manifest = {
  artifactEntry: "preview/index.html",
  files: [
    file("preview/index.html", "text/html"),
    file("preview/assets/index-abc.js", "application/javascript"),
    file("preview/assets/index-abc.css", "text/css"),
    file("preview/assets/index-B7xk_2Qa.js", "application/javascript"),
    file("preview/favicon.ico", "image/x-icon"),
    file("runtime/server/index.js", "application/javascript"),
  ],
} as unknown as CanonicalThemeBuildManifest;

function r2() {
  return {
    get: vi.fn(async () => ({
      body: null,
      httpEtag: '"etag"',
      httpMetadata: {},
      arrayBuffer: async () => new TextEncoder().encode("x").buffer,
    })),
  } as any;
}

async function serve(artifactPath: string | undefined, bucket = r2()) {
  return {
    bucket,
    result: await serveThemeArtifact({
      request: new Request("https://example.test/"),
      artifactPrefix: "builds/b1",
      manifest,
      artifactPath,
      r2Bucket: bucket,
      policy: PREVIEW_ARTIFACT_POLICY,
    }),
  };
}

describe("entry-relative sub-resource resolution", () => {
  it("serves the entry document when the artifact root is requested", async () => {
    const { bucket, result } = await serve(undefined);
    expect(result.success).toBe(true);
    expect(bucket.get).toHaveBeenCalledWith("builds/b1/preview/index.html");
  });

  it("resolves a relative sub-resource against the entry directory", async () => {
    // The browser resolves `./assets/index-abc.js` from `preview/index.html`
    // to `assets/index-abc.js`, which is not a manifest path on its own.
    const { bucket, result } = await serve("assets/index-abc.js");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(bucket.get).toHaveBeenCalledWith(
      "builds/b1/preview/assets/index-abc.js",
    );
    expect(result.response.headers.get("Content-Type")).toContain(
      "application/javascript",
    );
  });

  it("still serves a fully qualified artifact path", async () => {
    const { bucket, result } = await serve("preview/assets/index-abc.css");
    expect(result.success).toBe(true);
    expect(bucket.get).toHaveBeenCalledWith(
      "builds/b1/preview/assets/index-abc.css",
    );
  });

  it("does not invent files: an undeclared sibling is still refused", async () => {
    const { bucket, result } = await serve("assets/not-built.js");
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.failure.kind).toBe("NOT_IN_MANIFEST");
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it("keeps path traversal refused even through the entry-relative retry", async () => {
    for (const attempt of [
      "../secret",
      "%2e%2e%2fsecret",
      "assets/../../etc",
    ]) {
      const { result } = await serve(attempt);
      expect(result.success, `path ${attempt}`).toBe(false);
      if (result.success) return;
      expect(["INVALID_PATH", "NOT_IN_MANIFEST"]).toContain(
        result.failure.kind,
      );
    }
  });
});

describe("serving policies", () => {
  it("keeps the editor preview sandboxed and uncached", async () => {
    const { result } = await serve("preview/index.html");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.response.headers.get("Cache-Control")).toBe(
      "private, no-store",
    );
    expect(result.response.headers.get("Content-Security-Policy")).toContain(
      "sandbox allow-scripts",
    );
  });

  it("serves production assets publicly and without the preview sandbox", async () => {
    const result = await serveThemeArtifact({
      request: new Request("https://shop.example.com/"),
      artifactPrefix: "builds/b1",
      manifest,
      artifactPath: "preview/assets/index-B7xk_2Qa.js",
      r2Bucket: r2(),
      policy: PRODUCTION_ARTIFACT_POLICY,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.response.headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(result.response.headers.get("Content-Security-Policy")).toBeNull();
  });

  it("asks again about a production file whose name stays when its bytes change", async () => {
    const serveIcon = (headers: Record<string, string> = {}) =>
      serveThemeArtifact({
        request: new Request("https://shop.example.com/favicon.ico", {
          headers,
        }),
        artifactPrefix: "builds/b1",
        manifest,
        artifactPath: "preview/favicon.ico",
        r2Bucket: r2(),
        policy: PRODUCTION_ARTIFACT_POLICY,
      });
    const first = await serveIcon();
    if (!first.success) throw new Error(first.failure.kind);
    expect(first.response.headers.get("Cache-Control")).toBe(
      "public, max-age=0, must-revalidate",
    );
    const again = await serveIcon({
      "If-None-Match": first.response.headers.get("etag") ?? "",
    });
    if (!again.success) throw new Error(again.failure.kind);
    expect(again.response.status).toBe(304);
    expect(again.response.headers.get("Cache-Control")).toBe(
      "public, max-age=0, must-revalidate",
    );
  });

  it.each([
    ["runtime/client/_astro/page.BPVs7gZ3.js", true],
    ["runtime/client/_astro/hero.CkQ1_Z2abc.webp", true],
    ["runtime/client/assets/index-B7xk_2Qa.js", true],
    ["runtime/client/assets/fonts/inter-Dx4kXJAl.woff2", true],
    ["runtime/client/assets/app-a-Bcdefg.css", true],
    ["runtime/client/favicon.ico", false],
    ["runtime/client/images/hero-B7xk_2Qa.png", false],
    ["runtime/client/assets/photo-20261224.jpg", false],
    ["runtime/client/assets/my-homepage.png", false],
    ["runtime/client/assets/photo-my-image.png", false],
    ["runtime/client/assets/logo.png", false],
  ])("knows whether the build named %s after its content", (path, hashed) => {
    expect(isContentHashedArtifactPath(path)).toBe(hashed);
  });
});

describe("sanitizeArtifactPath", () => {
  it("rejects every traversal shape", () => {
    for (const value of [
      "../x",
      "a/../../b",
      "%2e%2e%2fx",
      "a\\b",
      "a%00b",
      "%2fetc",
    ]) {
      expect(() => sanitizeArtifactPath(value), value).toThrow();
    }
  });

  it("isolates an SVG under both policies, whatever else it serves", async () => {
    const svgManifest = {
      artifactEntry: "preview/index.html",
      files: [
        file("preview/index.html", "text/html"),
        file("runtime/client/logo.svg", "image/svg+xml"),
      ],
    } as unknown as CanonicalThemeBuildManifest;
    for (const policy of [
      PREVIEW_ARTIFACT_POLICY,
      PRODUCTION_ARTIFACT_POLICY,
    ]) {
      const result = await serveThemeArtifact({
        request: new Request("https://example.test/"),
        artifactPrefix: "builds/b1",
        manifest: svgManifest,
        artifactPath: "runtime/client/logo.svg",
        r2Bucket: r2(),
        policy,
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.response.headers.get("Content-Type")).toBe("image/svg+xml");
      expect(result.response.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
      );
      expect(result.response.headers.get("X-Content-Type-Options")).toBe(
        "nosniff",
      );
    }
  });
});

describe("document isolation follows what a file is served as, not how its path is spelled", () => {
  // The build assigns MIME types from the lowercased extension, so each of
  // these is served as a document a browser renders when its URL is opened
  // directly, outside the editor's sandboxed frame.
  const documents = {
    artifactEntry: "preview/index.html",
    files: [
      file("preview/index.html", "text/html"),
      file("preview/extra.html", "text/html"),
      file("preview/PAGE.HTML", "text/html"),
      file("preview/Page.Htm", "text/html; charset=utf-8"),
      file("preview/shouting.html", "TEXT/HTML; Charset=UTF-8"),
      file("preview/page.xhtml", "application/xhtml+xml"),
      file("preview/feed.xml", "application/xml"),
      file("preview/odd.bin", "text/html"),
      file("preview/logo.svg", "image/svg+xml"),
      file("preview/assets/app.js", "application/javascript"),
      file("preview/data.json", "application/json"),
    ],
  } as unknown as CanonicalThemeBuildManifest;

  const open = async (
    artifactPath: string,
    policy = PREVIEW_ARTIFACT_POLICY,
    headers: Record<string, string> = {},
  ) => {
    const result = await serveThemeArtifact({
      request: new Request(`https://admin.example.test/preview-build/b/t/${artifactPath}`, { headers }),
      artifactPrefix: "builds/b1",
      manifest: documents,
      artifactPath,
      r2Bucket: r2(),
      policy,
    });
    if (!result.success) throw new Error(result.failure.message);
    return result.response;
  };

  it.each([
    "preview/index.html",
    "preview/extra.html",
    "preview/PAGE.HTML",
    "preview/Page.Htm",
    "preview/shouting.html",
    "preview/page.xhtml",
    "preview/feed.xml",
    "preview/odd.bin",
  ])("sandboxes a direct navigation to %s", async (path) => {
    const response = await open(path);
    const csp = response.headers.get("Content-Security-Policy");
    expect(csp).toBe(PREVIEW_ARTIFACT_POLICY.htmlContentSecurityPolicy);
    // An opaque origin: scripts run, but not as the CMS.
    expect(csp).toMatch(/^sandbox allow-scripts;/);
    expect(csp).not.toMatch(/allow-same-origin/);
    expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("gives a revalidated document its policy too, so a copy kept from before is corrected", async () => {
    const response = await open("preview/PAGE.HTML", PREVIEW_ARTIFACT_POLICY, {
      "if-none-match": '"etag"',
    });
    expect(response.status).toBe(304);
    expect(response.headers.get("Content-Security-Policy")).toBe(
      PREVIEW_ARTIFACT_POLICY.htmlContentSecurityPolicy,
    );
  });

  it("keeps an SVG on its own, stricter isolation", async () => {
    const response = await open("preview/logo.svg");
    expect(response.headers.get("Content-Security-Policy")).toMatch(/sandbox$/);
    expect(response.headers.get("Content-Security-Policy")).not.toMatch(/allow-scripts/);
  });

  it("leaves scripts and data as immutable assets", async () => {
    for (const path of ["preview/assets/app.js", "preview/data.json"]) {
      const response = await open(path);
      expect(response.headers.get("Content-Security-Policy")).toBeNull();
      expect(response.headers.get("Cache-Control")).toContain("immutable");
    }
  });

  it("adds no sandbox on the production plane, where the policy has none", async () => {
    const response = await open("preview/PAGE.HTML", PRODUCTION_ARTIFACT_POLICY);
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
  });
});

// Owner decision 2026-12-17: public/ documents. Markdown is served as plain
// text, never rendered; a PDF as itself; nosniff on both, as on every file.
describe("public/ documents", () => {
  it("names their types where the build or the store recorded none", () => {
    expect(resolveMimeFallback("public/README.md")).toBe("text/plain; charset=utf-8");
    expect(resolveMimeFallback("docs/Guide.MD")).toBe("text/plain; charset=utf-8");
    expect(resolveMimeFallback("catalog.pdf")).toBe("application/pdf");
    expect(resolveMimeFallback("CATALOG.PDF")).toBe("application/pdf");
  });

  it("serves them with that type and nosniff", async () => {
    const docs = {
      artifactEntry: "preview/index.html",
      files: [
        file("preview/index.html", "text/html"),
        file("preview/README.md", ""),
        file("preview/catalog.pdf", ""),
      ],
    } as unknown as CanonicalThemeBuildManifest;
    for (const [path, type] of [
      ["preview/README.md", "text/plain; charset=utf-8"],
      ["preview/catalog.pdf", "application/pdf"],
    ] as const) {
      const result = await serveThemeArtifact({
        request: new Request(`https://shop.example.test/${path}`),
        artifactPrefix: "builds/b1",
        manifest: docs,
        artifactPath: path,
        r2Bucket: r2(),
        policy: PRODUCTION_ARTIFACT_POLICY,
      });
      if (!result.success) throw new Error(result.failure.message);
      expect(result.response.headers.get("Content-Type"), path).toBe(type);
      expect(result.response.headers.get("X-Content-Type-Options"), path).toBe(
        "nosniff",
      );
    }
  });
});

it("checks referenced media against this release even on a normal preview read", async () => {
  const bucket = r2();
  const path = "runtime/client/hero.png";
  const entry = { ...file(path, "image/png"), storedBuildId: "original" };
  const read = () => serveThemeArtifact({
    request: new Request("https://example.test/hero.png"),
    artifactPrefix: "storefronts/s/themes/t/builds/current",
    manifest: { ...manifest, files: [entry] },
    artifactPath: path,
    r2Bucket: bucket,
    policy: PREVIEW_ARTIFACT_POLICY,
  });
  expect(await read()).toMatchObject({ success: false, failure: { kind: "OBJECT_MISMATCH" } });
  expect(bucket.get).toHaveBeenCalledWith("storefronts/s/themes/t/builds/original/" + path);
  entry.storedBuildId = "../other";
  expect(await read()).toMatchObject({ success: false, failure: { kind: "INVALID_MANIFEST" } });
  expect(bucket.get).toHaveBeenCalledTimes(1);
});
