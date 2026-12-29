import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { planBuildPreview } from "./build-preview-artifact";
import {
  answerBuildPreviewStatic,
  openBuildPreviewStaticFile,
  staticAssetFor,
} from "./build-preview-static";

vi.mock("./build-preview-artifact", () => ({ planBuildPreview: vi.fn() }));

/**
 * The paths Cloudflare's static assets answer before a Worker runs, with the
 * settings a Theme is deployed with (`auto-trailing-slash`, no
 * `not_found_handling`). Everything else must be the instance's to answer.
 */
const FILES = new Set([
  "/index.html",
  "/about/index.html",
  "/team.html",
  "/both.html",
  "/both/index.html",
  "/img/a.webp",
  "/data",
  "/\u806f\u7d61/index.html",
  "/a b.png",
]);
const answer = (pathname: string) =>
  staticAssetFor((path) => FILES.has(path), pathname);

describe("staticAssetFor", () => {
  it.each([
    ["/", "/index.html"],
    ["/about/", "/about/index.html"],
    ["/team", "/team.html"],
    ["/both", "/both.html"],
    ["/img/a.webp", "/img/a.webp"],
    ["/data", "/data"],
    ["/%E8%81%AF%E7%B5%A1/", "/\u806f\u7d61/index.html"],
    ["/a%20b.png", "/a b.png"],
  ])("answers %s with the file %s", (pathname, file) => {
    expect(answer(pathname)).toEqual({ file });
  });

  it("sends a folder's page to its address with a slash", () => {
    expect(answer("/about")).toEqual({ redirect: "/about/" });
    expect(answer("/%E8%81%AF%E7%B5%A1")).toEqual({
      redirect: "/%E8%81%AF%E7%B5%A1/",
    });
  });

  it.each([
    "/api/contact",
    "/missing",
    "/missing/",
    // A redirect or a spelling the platform rewrites: left to the platform.
    "/about/index.html",
    "/team.html",
    "/team/",
    "/%69mg/a.webp",
    "/img%2Fa.webp",
    "/%E0%A4%A",
    "//about/",
    "//evil.example/about",
    "/IMG/a.webp",
  ])("leaves %s to the instance", (pathname) => {
    expect(answer(pathname)).toBeNull();
  });
});

/**
 * `run_worker_first: ["/content/*"]`: the site's Worker answers those paths
 * and reads the files from its own assets, so its container needs them.
 */
describe("a file the Worker answers for first", () => {
  const body = "chapter";
  const sha256 = createHash("sha256").update(body).digest("hex");
  const args = {
    buildId: "build-1",
    readBuild: async () => ({ id: "build-1" }) as never,
    r2Bucket: {
      get: async () => ({
        size: body.length,
        checksums: { sha256: Buffer.from(sha256, "hex").buffer.slice(0) },
        body: new Response(body).body,
        arrayBuffer: () => new Response(body).arrayBuffer(),
      }),
    } as never,
  };
  beforeEach(() => {
    vi.mocked(planBuildPreview).mockResolvedValue({
      ok: true,
      artifactPrefix: "builds/build-1",
      manifest: {
        files: ["content/a.json", "icon.png"].map((path) => ({
          path: `runtime/client/${path}`,
          sizeBytes: body.length,
          sha256,
        })),
      },
      plan: {
        runWorkerFirst: ["/content/*"],
        assets: ["content/a.json", "icon.png"].map((path) => ({
          servedPath: `/${path}`,
          artifactPath: `runtime/client/${path}`,
          contentType: "application/octet-stream",
        })),
      },
    } as never);
  });

  it("is given to the build's own container", async () => {
    for (const path of ["/content/a.json", "/icon.png"]) {
      expect(await openBuildPreviewStaticFile({ ...args, path })).toMatchObject({
        ok: true,
      });
    }
  });

  it("is never answered from storage in the Worker's place", async () => {
    const ask = (path: string) => {
      const url = new URL(path, "https://bp-1.example.com");
      return answerBuildPreviewStatic({ ...args, request: new Request(url), url });
    };
    expect(await ask("/content/a.json")).toBeNull();
    expect((await ask("/icon.png"))?.status).toBe(200);
  });

  it("shows the site's 404 page to a visit only, never in place of a file or a route", async () => {
    const planned = (await planBuildPreview({} as never)) as never as {
      plan: Record<string, unknown>;
      manifest: { files: object[] };
    };
    planned.manifest.files.push(
      ...["404.html", "about/index.html"].map((path) => ({
        path: `runtime/client/${path}`,
        sizeBytes: 1,
        sha256: "0".repeat(64),
      })),
    );
    Object.assign(planned.plan, {
      notFoundHandling: "404-page",
      assets: [
        ...(planned.plan.assets as object[]),
        ...["404.html", "about/index.html"].map((path) => ({
          servedPath: `/${path}`,
          artifactPath: `runtime/client/${path}`,
          contentType: "text/html",
        })),
      ],
    });
    const ask = (path: string, mode: string) => {
      const url = new URL(path, "https://bp-1.example.com");
      return answerBuildPreviewStatic({
        ...args,
        r2Bucket: { ...(args.r2Bucket as object) } as never,
        request: { method: "GET", url: url.href, headers: new Headers({ "sec-fetch-mode": mode }) } as never,
        url,
      });
    };
    expect(await ask("/about/index.html", "navigate")).toBeNull();
    expect(await ask("/api/items", "cors")).toBeNull();
    expect((await ask("/nowhere", "navigate"))?.status).toBe(404);
  });

  it("is not taken for missing by the site's 404 page or its redirects", async () => {
    const planned = (await planBuildPreview({} as never)) as never as {
      plan: Record<string, unknown>;
    };
    Object.assign(planned.plan, {
      runWorkerFirst: ["/*", "!/icon.png"],
      notFoundHandling: "404-page",
      staticRedirects: "/old /new 301\n",
    });
    const ask = (path: string) => {
      const url = new URL(path, "https://bp-1.example.com");
      return answerBuildPreviewStatic({
        ...args,
        // Kept per storage: another one, so this plan is the one read.
        r2Bucket: { ...(args.r2Bucket as object) } as never,
        request: new Request(url),
        url,
      });
    };
    for (const path of ["/", "/old", "/api/s"]) expect(await ask(path), path).toBeNull();
    expect((await ask("/icon.png"))?.status).toBe(200);
  });
});
