import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import type {
  CanonicalThemeBuildManifest,
  CanonicalThemeStaticPage,
} from "../compiler/theme-build-artifact-store.types";
import {
  normalizedPagePath,
  readRegisteredStaticPages,
} from "../compiler/theme-static-page-reader";
import { isAllowedStaticXmlAsset } from "./astro-static-release";
import {
  isDocumentContentType,
  PRODUCTION_ARTIFACT_POLICY,
  sanitizeArtifactPath,
  serveThemeArtifact,
} from "./theme-artifact-server";

/**
 * The registered page a request path names: `/about`, `/about/` and
 * `/about/index.html` are one page, as are `/` and `/index.html`.
 */
export function matchRegisteredStaticPage(
  pages: readonly CanonicalThemeStaticPage[],
  pathname: string,
): CanonicalThemeStaticPage | null {
  let path: string;
  try {
    path = sanitizeArtifactPath(pathname);
  } catch {
    return null;
  }
  if (path === "index.html") path = "";
  else if (path.endsWith("/index.html")) {
    path = path.slice(0, -"/index.html".length);
  }
  const key = path === "" ? "/" : `/${path}`;
  return pages.find((page) => normalizedPagePath(page.path) === key) ?? null;
}

/** Both public and isolated hosts have already resolved their own authority.
 * A static miss is terminal and must never reach a previous release's Worker. */
export async function serveStaticAstro(
  request: Request,
  resolved: {
    manifest: CanonicalThemeBuildManifest;
    artifactPrefix: string;
    releaseId: string;
    bucket?: R2BucketLike;
    enabled?: boolean;
    preview?: boolean;
  },
) {
  const url = new URL(request.url);
  const errorResponse = (status: number, message: string) =>
    new Response(message, {
      status,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  const { manifest } = resolved;
  const finish = (response: Response) => {
    const headers = new Headers(response.headers);
    if (resolved.preview) headers.set("X-Robots-Tag", "noindex");
    headers.set("CDN-Cache-Control", "no-store");
    headers.set("Cloudflare-CDN-Cache-Control", "no-store");
    const privateRequest =
      resolved.preview ||
      request.headers.has("authorization") ||
      request.headers.has("cookie") ||
      headers.has("set-cookie") ||
      [...request.headers.keys()].some((key) => key.startsWith("x-morph-")) ||
      url.search !== "";
    headers.set(
      "Cache-Control",
      response.status >= 400
        ? "no-store"
        : privateRequest
          ? "private, no-store"
          : "public, max-age=0, must-revalidate",
    );
    return new Response(request.method === "HEAD" ? null : response.body, {
      headers,
      status: response.status,
    });
  };
  const unavailable = () =>
    finish(errorResponse(503, "Static page unavailable."));
  if (
    !resolved.enabled ||
    manifest.runtime?.kind !== "static" ||
    manifest.runtime.workerEntry !== undefined ||
    manifest.runtime.previewEntry !== undefined ||
    manifest.runtime.clientAssetsDirectory !== "runtime/client"
  )
    return unavailable();
  try {
    const registration = readRegisteredStaticPages(manifest);
    if (
      !registration.ok ||
      !registration.pages.length ||
      !registration.pages.some(
        (page) => page.artifactPath === manifest.artifactEntry,
      )
    )
      return unavailable();
    if (request.method !== "GET" && request.method !== "HEAD") {
      const response = errorResponse(405, "Method not allowed.");
      response.headers.set("Allow", "GET, HEAD");
      return finish(response);
    }
    if (/%(?:2f|5c|25|00)/i.test(url.pathname))
      return finish(errorResponse(400, "Invalid path."));
    const page = matchRegisteredStaticPage(registration.pages, url.pathname);
    let path: string;
    if (page) path = page.artifactPath;
    else {
      // A malformed request path is the client's error, not an outage.
      try {
        path = "runtime/client/" + sanitizeArtifactPath(url.pathname);
      } catch {
        return finish(errorResponse(400, "Invalid path."));
      }
    }
    const file = manifest.files.find((entry) => entry.path === path);
    if (!file) return finish(errorResponse(404, "Not found."));
    if (
      page
        ? file.contentType?.split(";")[0]?.trim().toLowerCase() !== "text/html"
        : !file.contentType ||
          /\.html?$/i.test(path) ||
          (isDocumentContentType(file.contentType) &&
            !isAllowedStaticXmlAsset(path, file.contentType))
    )
      return unavailable();
    const result = await serveThemeArtifact({
      request,
      manifest,
      artifactPath: path,
      artifactPrefix: resolved.artifactPrefix,
      r2Bucket: resolved.bucket,
      policy: PRODUCTION_ARTIFACT_POLICY,
      etagScope: `astro:${resolved.releaseId}`,
      verifySize: true,
      verifySha256: true,
    });
    return result.success ? finish(result.response) : unavailable();
  } catch {
    return unavailable();
  }
}
