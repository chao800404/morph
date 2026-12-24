import { describe, expect, it } from "vitest";
import { staticAssetFor } from "./build-preview-static";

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
