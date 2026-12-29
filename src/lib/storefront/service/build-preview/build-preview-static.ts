import { workerFirst } from "../../theme-framework/worker-first";
import {
  applyStaticAssetHeaders,
  matchStaticRedirect,
  parseStaticHeadersFile,
  parseStaticRedirectsFile,
  type StaticHeaderRule,
  type StaticRedirectRule,
} from "../../theme-framework/pages-routing-config";
import { isolateSvgResponse } from "../../theme-svg-isolation";
import { mediaRange } from "../media-range";
import { conditionalPreviewResponse } from "../preview-revalidation";
import { artifactStorageKey } from "../../compiler/artifact-storage-key.mjs";
import type { R2BucketLike } from "../../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  openStoredArtifact,
  type StoredArtifactBody,
} from "../../compiler/stored-artifact-object";
import {
  planBuildPreview,
  type BuildPreviewBuildRecord,
} from "./build-preview-artifact";

/**
 * A Build Preview's static files, answered from storage.
 *
 * Cloudflare answers a request that matches a deployed site's static files
 * before the site's Worker runs. A Build Preview did that inside its
 * container, so nothing was shown until every file of the build had been
 * copied there: with 308 MB of pictures, minutes of blank page. The files are
 * in storage already, so Core answers them itself, and a page that needs no
 * code needs no container at all.
 *
 * Only what is certain is answered here: a read of a path that names one of
 * the files a deployment would upload, by the rules a Theme is deployed with
 * (`html_handling` "auto-trailing-slash", no `not_found_handling`; no Theme
 * sets its own, see `wranglerDeployConfig`). Anything else — a path that is no
 * file, a spelling the platform would rewrite, a build that would not deploy,
 * a stored file that is not the manifest's — is left to the instance, which
 * answers or refuses it as before.
 */

const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** The file that answers a path, the address it moves to, or null. */
export function staticAssetFor(
  has: (servedPath: string) => boolean,
  pathname: string,
): { file: string } | { redirect: string } | null {
  let path: string;
  try {
    path = pathname.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  // Spelled as the platform spells it, or it would send the browser on.
  if (encodePath(path) !== pathname || path.includes("//")) return null;
  if (path.endsWith("/")) {
    return has(`${path}index.html`) ? { file: `${path}index.html` } : null;
  }
  if (path.endsWith(".html") || path.endsWith("/index")) return null;
  if (has(path)) return { file: path };
  if (has(`${path}.html`)) return { file: `${path}.html` };
  if (has(`${path}/index.html`)) return { redirect: `${pathname}/` };
  return null;
}

type StaticFile = Readonly<{
  key: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
}>;

/**
 * The static files of the builds asked for last, by storage. A succeeded
 * build never changes, and whether this request may see it was settled before
 * (`verifyBuildPreviewCapability`, on every request): this only saves reading
 * a list of thousands of files again for each picture on a page.
 */
const KEPT_BUILDS = 4;
type CachedStaticBuild = Readonly<{
  /** Every file of the build, for its own container. */
  stored: ReadonlyMap<string, StaticFile>;
  /** Those a request reaches before the Worker does. */
  files: ReadonlyMap<string, StaticFile>;
  headerRules: readonly StaticHeaderRule[];
  redirectRules: readonly StaticRedirectRule[];
  notFoundHandling?: "404-page";
  runWorkerFirst?: readonly string[];
}>;
const kept = new WeakMap<R2BucketLike, Map<string, CachedStaticBuild>>();

async function staticFiles(args: {
  buildId: string;
  readBuild(buildId: string): Promise<BuildPreviewBuildRecord | null>;
  r2Bucket: R2BucketLike;
}): Promise<CachedStaticBuild | null> {
  let builds = kept.get(args.r2Bucket);
  if (!builds) kept.set(args.r2Bucket, (builds = new Map()));
  const known = builds.get(args.buildId);
  if (known) return known;

  const build = await args.readBuild(args.buildId);
  if (!build || build.id !== args.buildId) return null;
  const planned = await planBuildPreview({ build, r2Bucket: args.r2Bucket });
  if (!planned.ok) return null;
  const recorded = new Map(
    planned.manifest.files.map((file) => [file.path, file]),
  );
  const stored = new Map<string, StaticFile>();
  const files = new Map<string, StaticFile>();
  for (const asset of planned.plan.assets) {
    const file = recorded.get(asset.artifactPath);
    if (!file || typeof file.sha256 !== "string") continue;
    const entry: StaticFile = {
      key: artifactStorageKey(
        planned.artifactPrefix,
        asset.artifactPath,
        file.storedBuildId,
      ),
      sizeBytes: file.sizeBytes,
      sha256: file.sha256.toLowerCase(),
      contentType: asset.contentType,
    };
    stored.set(asset.servedPath, entry);
    if (!workerFirst(planned.plan.runWorkerFirst, asset.servedPath)) {
      files.set(asset.servedPath, entry);
    }
  }
  const parsedHeaders = planned.plan.staticHeaders
    ? parseStaticHeadersFile(planned.plan.staticHeaders)
    : null;
  const parsedRedirects = planned.plan.staticRedirects
    ? parseStaticRedirectsFile(planned.plan.staticRedirects)
    : null;
  const cached: CachedStaticBuild = {
    stored,
    files,
    headerRules: parsedHeaders?.ok ? parsedHeaders.value : [],
    redirectRules: parsedRedirects?.ok ? parsedRedirects.value : [],
    ...(planned.plan.notFoundHandling ? { notFoundHandling: planned.plan.notFoundHandling } : {}),
    ...(planned.plan.runWorkerFirst ? { runWorkerFirst: planned.plan.runWorkerFirst } : {}),
  };
  if (builds.size >= KEPT_BUILDS) {
    builds.delete(builds.keys().next().value!);
  }
  builds.set(args.buildId, cached);
  return cached;
}

export type BuildPreviewStaticFile =
  | Readonly<{ ok: true; body: StoredArtifactBody }>
  | Readonly<{
      ok: false;
      reason: "NOT_IN_BUILD" | "ARTIFACT_UNREADABLE" | "ARTIFACT_INTEGRITY";
    }>;

/**
 * One static file of a build, by the path it is served at, for the build's
 * own container to lay out (`build-preview-pull.ts`).
 */
export async function openBuildPreviewStaticFile(args: {
  buildId: string;
  path: string;
  readBuild(buildId: string): Promise<BuildPreviewBuildRecord | null>;
  r2Bucket: R2BucketLike | undefined;
}): Promise<BuildPreviewStaticFile> {
  const { r2Bucket } = args;
  if (!r2Bucket) return { ok: false, reason: "ARTIFACT_UNREADABLE" };
  const file = (await staticFiles({ ...args, r2Bucket }))?.stored.get(args.path);
  if (!file) return { ok: false, reason: "NOT_IN_BUILD" };
  const opened = await openStoredArtifact(r2Bucket, file.key, file);
  if (opened.ok) return { ok: true, body: opened.body };
  return {
    ok: false,
    reason:
      opened.reason === "MISSING"
        ? "ARTIFACT_UNREADABLE"
        : "ARTIFACT_INTEGRITY",
  };
}

/** The answer from storage, or null when the instance has to give one. */
export async function answerBuildPreviewStatic(args: {
  request: Request;
  url: URL;
  buildId: string;
  readBuild(buildId: string): Promise<BuildPreviewBuildRecord | null>;
  r2Bucket: R2BucketLike | undefined;
}): Promise<Response | null> {
  const { request, url, r2Bucket } = args;
  if (!r2Bucket || (request.method !== "GET" && request.method !== "HEAD")) {
    return null;
  }
  const cached = await staticFiles({ ...args, r2Bucket });
  if (!cached) return null;
  // The Worker's own path: neither a redirect nor the 404 page comes before it.
  if (workerFirst(cached.runWorkerFirst, url.pathname)) return null;
  const { files, headerRules, redirectRules, notFoundHandling } = cached;
  const applyHeaders = (res: Response, pathname: string) =>
    headerRules.length > 0
      ? applyStaticAssetHeaders(headerRules, pathname, res, isolateSvgResponse)
      : isolateSvgResponse(res);
  const found = staticAssetFor((path) => files.has(path), url.pathname);
  if (!found) {
    const matchedRedirect =
      redirectRules.length > 0 ? matchStaticRedirect(redirectRules, url.pathname) : null;
    if (matchedRedirect && matchedRedirect.status !== 200 && matchedRedirect.status !== 404) {
      return new Response(null, {
        status: matchedRedirect.status,
        headers: { location: matchedRedirect.location },
      });
    }
    // As Cloudflare: the general 404 page answers a visit; anything else, and
    // a page asked for by its file's name, is the instance's to answer.
    const page = url.pathname.replace(/(?:\/index)?(?:\.html)?\/?$/, "");
    const isPage = [`${page}.html`, `${page}/index.html`].some((path) => files.has(path));
    const notFoundPath =
      matchedRedirect?.status === 404
        ? matchedRedirect.location
        : notFoundHandling === "404-page" &&
            !isPage &&
            request.headers.get("sec-fetch-mode") === "navigate"
          ? "/404.html"
          : null;
    if (notFoundPath) {
      const target = files.get(notFoundPath);
      if (target) {
        const opened = await openStoredArtifact(r2Bucket, target.key, target);
        if (opened.ok) {
          return applyHeaders(
            new Response(request.method === "HEAD" ? null : (opened.body as BodyInit), {
              status: 404,
              headers: { "content-type": target.contentType },
            }),
            url.pathname,
          );
        }
      }
      return new Response("Not found.", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return null;
  }
  if ("redirect" in found) {
    return new Response(null, {
      status: 307,
      headers: { location: `${found.redirect}${url.search}` },
    });
  }
  const file = files.get(found.file)!;
  const opened = await openStoredArtifact(r2Bucket, file.key, file);
  if (!opened.ok) return null;
  const response = applyHeaders(
    new Response(opened.body as BodyInit, {
      headers: {
        "content-type": file.contentType,
        etag: `"${file.sha256}"`,
        "cache-control": "public, max-age=0, must-revalidate",
      },
    }),
    url.pathname,
  );
  return mediaRange(
    request,
    conditionalPreviewResponse(request, response),
    file.sizeBytes,
  );
}
