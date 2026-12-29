import { mediaRange } from "./media-range";
import { artifactStorageKey } from "../compiler/artifact-storage-key.mjs";
import {
  isSvgContentType,
  SVG_ISOLATION_HEADERS,
} from "../theme-svg-isolation";
import {
  themePublicDocumentMimeType,
  themePublicTextMimeType,
} from "../theme-public-files";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  checkStoredArtifactObject,
  discardStoredArtifactBody,
  type StoredArtifactBody,
} from "../compiler/stored-artifact-object";
import type {
  CanonicalThemeBuildManifest,
  CanonicalThemeBuildManifestFile,
} from "../compiler/theme-build-artifact-store.types";

const MIME_FALLBACKS: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
};

export function resolveMimeFallback(filename: string): string {
  const publicTextType =
    themePublicTextMimeType(filename) ?? themePublicDocumentMimeType(filename);
  if (publicTextType) return publicTextType;
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx === -1) return "application/octet-stream";
  const ext = filename.slice(dotIdx).toLowerCase();
  return MIME_FALLBACKS[ext] || "application/octet-stream";
}

/**
 * Validates and canonicalizes an untrusted artifact path.
 * Strictly prevents path traversal attempts (.., \, encoded dots/slashes, null bytes).
 *
 * This is the single sanitization boundary shared by every artifact serving
 * caller (editor preview and production storefront). Callers must never build
 * an R2 key from a raw request path.
 */
export function sanitizeArtifactPath(rawPath?: string): string {
  if (!rawPath || rawPath.trim() === "" || rawPath.trim() === "/") {
    return "";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new Error(
      "INVALID_PATH_ENCODING: Malformed URI encoding in requested path.",
    );
  }

  if (decoded.includes("\0") || rawPath.includes("%00")) {
    throw new Error(
      "PATH_TRAVERSAL_DETECTED: Null byte detected in artifact path.",
    );
  }

  if (
    decoded.includes("\\") ||
    rawPath.includes("%5c") ||
    rawPath.includes("%5C")
  ) {
    throw new Error(
      "PATH_TRAVERSAL_DETECTED: Backslashes are forbidden in artifact path.",
    );
  }

  const lowerRaw = rawPath.toLowerCase();
  if (
    lowerRaw.includes("%2e%2e") ||
    lowerRaw.includes("%252e") ||
    lowerRaw.includes("%2f")
  ) {
    throw new Error(
      "PATH_TRAVERSAL_DETECTED: Encoded traversal sequence detected.",
    );
  }

  const normalized = decoded.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = normalized.split("/");

  for (const seg of segments) {
    if (seg === ".." || seg === "." || seg.trim() === "") {
      throw new Error(
        `PATH_TRAVERSAL_DETECTED: Invalid path segment "${seg}".`,
      );
    }
  }

  return segments.join("/");
}

/**
 * Serving policy differences between the editor preview plane and the
 * production storefront plane. Resolution, manifest boundary enforcement and
 * path sanitization stay identical for both; only cache visibility, document
 * CSP and CORS exposure differ.
 */
export type ThemeArtifactServingPolicy = Readonly<{
  /** Manifest key used when the request targets the artifact root. */
  entryOverride?: string;
  /** `private` for authenticated editor preview, `public` for production edge. */
  cacheVisibility: "private" | "public";
  /** Document-level CSP for HTML responses. `null` disables the header. */
  htmlContentSecurityPolicy: string | null;
  /** `X-Frame-Options` for HTML responses. `null` disables the header. */
  htmlFrameOptions: string | null;
  /** Explicit `Access-Control-Allow-Origin`, or `null` to omit CORS headers. */
  allowOrigin: string | null;
  /** Emitted for HTML documents, which no shared cache may keep. */
  htmlCacheControl: string;
}>;

export const PREVIEW_ARTIFACT_POLICY: ThemeArtifactServingPolicy = {
  cacheVisibility: "private",
  htmlContentSecurityPolicy:
    "sandbox allow-scripts; default-src 'self' 'unsafe-inline' blob: data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' blob: https:; frame-ancestors 'self'; object-src 'none'; base-uri 'none';",
  htmlFrameOptions: "SAMEORIGIN",
  allowOrigin: null,
  htmlCacheControl: "private, no-store",
};

/**
 * Production edge policy. Storefront assets are publicly cacheable and must not
 * inherit the editor preview's opaque-origin sandbox CSP, which would stop the
 * released Theme from running as a real site.
 *
 * HTML (a registered static page) is `private, no-cache` until ISR ships: no
 * shared cache keeps a page, as with the Theme Worker's own answers
 * (storefront-production.service.ts), while the browser may still revalidate
 * it with the release-bound ETag, which Core checks after resolving the
 * active release. Hashed bundle assets are public and immutable; a file the
 * build did not name after its content is public and revalidated.
 */
export const PRODUCTION_ARTIFACT_POLICY: ThemeArtifactServingPolicy = {
  cacheVisibility: "public",
  htmlContentSecurityPolicy: null,
  htmlFrameOptions: null,
  allowOrigin: null,
  htmlCacheControl: "private, no-cache",
};

export type ThemeArtifactRequest = Readonly<{
  request: Request;
  artifactPrefix: string;
  manifest: CanonicalThemeBuildManifest;
  artifactPath?: string;
  r2Bucket?: R2BucketLike;
  policy: ThemeArtifactServingPolicy;
  /**
   * When set, the ETag is `"<etagScope>:<manifest sha256>"` instead of the
   * storage object's. A static page names its release here, so the same
   * bytes under another release are another representation and an old
   * validator never revalidates against a different release.
   */
  etagScope?: string;
  /**
   * Refuse the object unless its stored size is the manifest's `sizeBytes`
   * (OBJECT_MISMATCH). A static page's ETag names the manifest's hash, so
   * bytes that are visibly not those must not be served under it.
   */
  verifySize?: boolean;
  /**
   * Verify before returning bytes or acknowledging a cached representation.
   * By the SHA-256 the storage recorded for the object, so the file is
   * streamed, not read; an object with no such record is read and hashed.
   * A record that is not the manifest's is refused (OBJECT_MISMATCH).
   */
  verifySha256?: boolean;
}>;

export type ThemeArtifactFailure = Readonly<{
  kind:
    | "INVALID_PATH"
    | "INVALID_MANIFEST"
    | "NOT_IN_MANIFEST"
    | "OBJECT_MISSING"
    | "OBJECT_MISMATCH"
    | "STORAGE_UNAVAILABLE";
  status: number;
  message: string;
  /** Canonical path the failure refers to, so callers can compose messages. */
  canonicalPath?: string;
}>;

export type ThemeArtifactResult =
  | { success: true; response: Response }
  | { success: false; failure: ThemeArtifactFailure };

/**
 * Whether a `Content-Type` is one a browser renders as a document that can
 * run script when navigated to: HTML, XHTML, and generic XML (which a
 * browser renders with any XHTML or XSLT it carries). Case-insensitive, any
 * parameters. SVG is not listed: it has stricter isolation headers of its
 * own (theme-svg-isolation.ts), which a document policy must not replace.
 */
export function isDocumentContentType(value: string | null | undefined): boolean {
  const essence = (value ?? "").split(";")[0]!.trim().toLowerCase();
  if (isSvgContentType(essence)) return false;
  return (
    essence === "text/html" ||
    essence === "application/xhtml+xml" ||
    essence === "text/xml" ||
    essence === "application/xml" ||
    essence.endsWith("+xml")
  );
}

/** The document-only headers a policy asks for. */
function documentPolicyHeaders(
  policy: ThemeArtifactServingPolicy,
): Record<string, string> {
  return {
    ...(policy.htmlFrameOptions
      ? { "X-Frame-Options": policy.htmlFrameOptions }
      : {}),
    ...(policy.htmlContentSecurityPolicy
      ? { "Content-Security-Policy": policy.htmlContentSecurityPolicy }
      : {}),
  };
}

/**
 * Whether the build named this file after its content, so another version of
 * it has another URL: everything Astro writes under `_astro/`, and a file
 * under `assets/` with the eight-character hash Vite puts before the
 * extension. A date or a plain word of that length is an author's own name
 * from `public/`. A name this does not recognise is only asked about again.
 */
export function isContentHashedArtifactPath(path: string): boolean {
  if (/(?:^|\/)_astro\//.test(path)) return true;
  const hash = /(?:^|\/)assets\/(?:[^/]+\/)*[^/]*-([\w-]{8})\.[^/]+$/.exec(
    path,
  )?.[1];
  return (
    hash !== undefined &&
    !/^\d+$/.test(hash) &&
    !/^[A-Za-z][a-z-]*$/.test(hash)
  );
}

/**
 * A preview's URL names its build, so any file under it never changes. The
 * store's own URL does not: `/logo.png` is a new file after the next publish,
 * so a browser keeps it but asks before it uses it again, as Cloudflare's own
 * static assets do.
 */
function assetCacheControl(
  visibility: "private" | "public",
  path: string,
): string {
  return visibility === "private" || isContentHashedArtifactPath(path)
    ? `${visibility}, max-age=31536000, immutable`
    : "public, max-age=0, must-revalidate";
}

/**
 * Resolves and serves one immutable artifact object.
 *
 * Invariants shared by every caller:
 * 1. The requested path is sanitized before it can reach an R2 key.
 * 2. Only files declared in the canonical manifest can be served; R2 orphans
 *    are rejected even when the object exists.
 * 3. Hashed bundle assets are immutable; no shared cache keeps an HTML
 *    document (policy.htmlCacheControl).
 *
 * Authorization is intentionally NOT handled here. Each plane performs its own
 * authorization before delegating, so this function must only ever be reached
 * with an already-authorized artifactPrefix.
 */
export async function serveThemeArtifact(
  args: ThemeArtifactRequest,
): Promise<ThemeArtifactResult> {
  const { request, manifest, policy } = args;

  if (
    !manifest ||
    typeof manifest !== "object" ||
    !Array.isArray(manifest.files)
  ) {
    return {
      success: false,
      failure: {
        kind: "INVALID_MANIFEST",
        status: 500,
        message: "Invalid or corrupt theme build manifest",
      },
    };
  }

  let canonicalPath: string;
  try {
    canonicalPath = sanitizeArtifactPath(args.artifactPath);
  } catch (err: any) {
    return {
      success: false,
      failure: {
        kind: "INVALID_PATH",
        status: 400,
        message: err?.message || "Invalid artifact path",
      },
    };
  }

  const rawEntry =
    policy.entryOverride ||
    manifest.artifactEntry ||
    manifest.entry ||
    "index.html";
  let defaultEntry: string;
  try {
    defaultEntry = sanitizeArtifactPath(rawEntry);
  } catch {
    defaultEntry = "index.html";
  }

  if (canonicalPath === "") {
    canonicalPath = defaultEntry;
  }

  let manifestFile: CanonicalThemeBuildManifestFile | undefined =
    manifest.files.find((f) => f.path === canonicalPath);

  // Resources referenced relatively by the entry document resolve against the
  // entry's directory, not the artifact root. When the entry lives in a
  // subdirectory (`preview/index.html`), the browser asks for
  // `assets/app.js` while the artifact stores `preview/assets/app.js`.
  // The retry is still bounded by the manifest, so nothing outside the build
  // becomes reachable.
  if (!manifestFile && defaultEntry.includes("/")) {
    const entryDirectory = defaultEntry.slice(0, defaultEntry.lastIndexOf("/"));
    const scopedPath = `${entryDirectory}/${canonicalPath}`;
    const scopedFile = manifest.files.find((f) => f.path === scopedPath);
    if (scopedFile) {
      canonicalPath = scopedPath;
      manifestFile = scopedFile;
    }
  }

  if (!manifestFile) {
    return {
      success: false,
      failure: {
        kind: "NOT_IN_MANIFEST",
        status: 404,
        message: `Artifact "${canonicalPath}" is not part of build manifest`,
        canonicalPath,
      },
    };
  }

  const isEntryFile = canonicalPath === defaultEntry;

  if (!args.r2Bucket) {
    return {
      success: false,
      failure: {
        kind: "STORAGE_UNAVAILABLE",
        status: 500,
        message: "R2 storage bucket binding is not configured",
      },
    };
  }

  let fullKey: string;
  try {
    fullKey = artifactStorageKey(args.artifactPrefix, canonicalPath, manifestFile.storedBuildId);
  } catch {
    return {
      success: false,
      failure: { kind: "INVALID_MANIFEST", status: 500, message: "Invalid artifact reference" },
    };
  }
  const object = await args.r2Bucket.get(fullKey);
  if (!object) {
    return {
      success: false,
      failure: {
        kind: "OBJECT_MISSING",
        status: 404,
        message: `Artifact object "${canonicalPath}" not found in storage`,
        canonicalPath,
      },
    };
  }

  if (args.verifySize) {
    const storedSize = (object as { size?: unknown }).size;
    if (typeof storedSize !== "number" || storedSize !== manifestFile.sizeBytes) {
      await discardStoredArtifactBody(
        (object.body as ReadableStream<Uint8Array> | null | undefined) ?? null,
      );
      return {
        success: false,
        failure: {
          kind: "OBJECT_MISMATCH",
          status: 500,
          message: `Artifact object "${canonicalPath}" is not the size its manifest records`,
          canonicalPath,
        },
      };
    }
  }

  // The body is the storage's stream throughout: nothing below reads it, so
  // a 25 MiB file costs this isolate one piece of it at a time. Every return
  // that does not hand the stream to a Response lets go of it.
  let body: StoredArtifactBody | null =
    (object.body as ReadableStream<Uint8Array> | null | undefined) ?? null;
  if (args.verifySha256 || manifestFile.storedBuildId !== undefined) {
    const checked = await checkStoredArtifactObject(object, manifestFile);
    if (!checked.ok) {
      return {
        success: false,
        failure: {
          kind: "OBJECT_MISMATCH",
          status: 500,
          message: "Artifact does not match the sealed manifest.",
          canonicalPath,
        },
      };
    }
    body = checked.body;
  }

  // What the browser will be told this is. `nosniff` is always sent, so this
  // alone decides whether a direct navigation renders a document.
  const contentType =
    manifestFile?.contentType ||
    object.httpMetadata?.contentType ||
    resolveMimeFallback(canonicalPath);

  // A document by what it is served as, not only by how its path is spelled:
  // the build assigns MIME types from the lowercased extension, so `a.HTML`
  // is `text/html` too, and it must get the same sandbox, frame policy and
  // cache rule as `a.html` when its URL is opened directly.
  const isHtml =
    isEntryFile ||
    /\.html?$/i.test(canonicalPath) ||
    isDocumentContentType(contentType);

  const corsHeaders: Record<string, string> = {
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Timing-Allow-Origin": "*",
  };
  if (policy.allowOrigin) {
    corsHeaders["Access-Control-Allow-Origin"] = policy.allowOrigin;
    corsHeaders["Access-Control-Allow-Methods"] = "GET, HEAD, OPTIONS";
  }

  const etag = args.etagScope
    ? `"${args.etagScope}:${manifestFile.sha256}"`
    : object.httpEtag || (manifestFile ? `"${manifestFile.sha256}"` : undefined);

  const cacheControl = isHtml
    ? policy.htmlCacheControl
    : assetCacheControl(policy.cacheVisibility, canonicalPath);

  const ifNoneMatch = request.headers.get("if-none-match");
  if (
    ifNoneMatch &&
    etag &&
    (ifNoneMatch === etag ||
      (args.verifySha256 &&
        (ifNoneMatch.trim() === "*" ||
          ifNoneMatch
            .split(",")
            .some((tag) => tag.trim().replace(/^W\//, "") === etag))))
  ) {
    await discardStoredArtifactBody(body);
    return {
      success: true,
      response: new Response(null, {
        status: 304,
        headers: {
          etag,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
          Vary: "Origin",
          ...corsHeaders,
          // A 304 updates the stored response's headers, so a document a
          // browser kept from before it was recognised as one gets its
          // policy on revalidation.
          ...(isHtml ? documentPolicyHeaders(policy) : {}),
        },
      }),
    };
  }

  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Vary", "Origin");
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  if (etag) headers.set("ETag", etag);
  headers.set("Cache-Control", cacheControl);

  if (isSvgContentType(contentType)) {
    for (const [name, value] of Object.entries(SVG_ISOLATION_HEADERS)) {
      headers.set(name, value);
    }
  }

  if (isHtml) {
    for (const [name, value] of Object.entries(documentPolicyHeaders(policy))) {
      headers.set(name, value);
    }
  }

  // A HEAD is answered from the object's record alone.
  if (request.method === "HEAD") {
    await discardStoredArtifactBody(body);
    return {
      success: true,
      response: mediaRange(
        request,
        new Response(null, { status: 200, headers }),
        manifestFile.sizeBytes,
      ),
    };
  }

  // A stand-in bucket without a stream gives its bytes instead.
  if (!body && typeof (object as any).arrayBuffer === "function") {
    body = new Uint8Array(await (object as any).arrayBuffer());
  }

  return {
    success: true,
    response: mediaRange(
      request,
      new Response(body as BodyInit | null, { status: 200, headers }),
      manifestFile.sizeBytes,
    ),
  };
}
