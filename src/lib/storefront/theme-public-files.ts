import { safeThemeFilePathSchema } from "@/lib/validations/storefront-theme-file";

import { themePublicSvgGate } from "./theme-public-svg-gate";

/**
 * The contract for files a Theme serves as they are, from `public/`.
 *
 * Vite's semantics: `public/images/hero.png` is copied into the build and
 * answered at `/images/hero.png`. A published Theme serves those files as
 * Cloudflare static assets, which answer *before* the Worker, so a file's
 * path is not only a name: it can take a URL away from a route, from the
 * platform's own endpoints, or — for `_headers` and `_redirects` — change how
 * the whole site responds. Every place a file enters `public/` (upload, copy
 * from the Media Library, project import, publish) checks it against this
 * one module, so the rules cannot drift between them.
 *
 * Holds images, fonts, documents (PDF, and Markdown served as plain text),
 * validated data text (TXT/XML/JSON/webmanifest) and the other assets below, all
 * stored as immutable bytes. SVG is refused while `themePublicSvgGate` is
 * closed: served from the store's own origin it can run script on navigation.
 * Behind the gate it is wired all the way: its bytes are checked by
 * `validateSvg` wherever they enter (`theme-public-bytes.ts`, kept apart so the
 * parser stays out of the browser bundle this module is part of) and again at
 * publish. The limits are product quotas, not platform ones, counted on raw
 * bytes.
 */

export const THEME_PUBLIC_DIRECTORY = "public/";

export const THEME_PUBLIC_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  /**
   * An SVG is parsed before it is stored, so it has a limit of its own: the
   * media library's, since both are held to the same rules.
   */
  maxSvgBytes: 2 * 1024 * 1024,
  /**
   * All binary files of a Theme together, across public/ and source assets. 1 GiB by
   * the owner's decision of 2026-12-17 (it was 300 MiB, the build output's
   * total; a site of 3D models held 320 MB). A build's copy of these files
   * in its output is not counted against the output's own total
   * (`admittedInputCopies`, compiler/theme-build-outputs.ts).
   */
  maxTotalBytes: 1024 * 1024 * 1024,
  maxFiles: 5000,
} as const;

const SVG_MIME_TYPE = "image/svg+xml";
const TEXT_FORMATS: Readonly<Record<string, string>> = {
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  json: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  // Markdown is served as the text it is, never rendered (owner decision
  // 2026-12-17): a browser shows it, and nothing in it runs.
  md: "text/plain; charset=utf-8",
};

/** Format classification only; path admission still goes through the contract. */
export function themePublicTextMimeType(path: string): string | null {
  return TEXT_FORMATS[extensionOf(path)] ?? null;
}

/**
 * Documents a site links to, by extension, with the type every path that
 * serves `public/` sends for them, always with `nosniff`: the artifact
 * server, the build's manifest, the Theme Worker's static assets (through the
 * platform's `_headers`) and the Live Preview's dev server
 * (`theme-svg-isolation.ts`). A dev server and a static host would otherwise
 * pick their own (`text/markdown`).
 */
export const THEME_PUBLIC_DOCUMENT_TYPES: Readonly<Record<string, string>> = {
  md: "text/plain; charset=utf-8",
  pdf: "application/pdf",
};

/** The served type of a public document (`THEME_PUBLIC_DOCUMENT_TYPES`), or null. */
export function themePublicDocumentMimeType(path: string): string | null {
  return THEME_PUBLIC_DOCUMENT_TYPES[extensionOf(path)] ?? null;
}

type ThemePublicFormat = Readonly<{
  mimeType: string;
  /** Whether bytes are this format, from their leading signature. */
  matches: (bytes: Uint8Array) => boolean;
}>;

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0) =>
  bytes.length >= at + signature.length &&
  signature.every((byte, index) => bytes[at + index] === byte);
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

const SCRIPT_MIME_TYPE = "text/javascript; charset=utf-8";
/** What every PDF begins with. */
export const PDF_SIGNATURE = "%PDF-";
/** The first byte that is not JSON whitespace or a UTF-8 BOM. */
function firstTextByte(bytes: Uint8Array): number | undefined {
  let index = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while ([0x20, 0x09, 0x0a, 0x0d].includes(bytes[index] ?? -1)) index += 1;
  return bytes[index];
}
function isScriptText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}
/** An MPEG audio frame header: 0xFF, then a byte whose top three bits are set. */
const isMpegFrameSync = (bytes: Uint8Array) =>
  bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
/** An ADTS (raw AAC) header: sync 0xFFF with layer bits 00, unlike MPEG audio. */
const isAdtsFrame = (bytes: Uint8Array) =>
  bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0;

const PNG: ThemePublicFormat = {
  mimeType: "image/png",
  matches: (bytes) =>
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};
const JPEG: ThemePublicFormat = {
  mimeType: "image/jpeg",
  matches: (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff]),
};

const FORMATS: Readonly<Record<string, ThemePublicFormat>> = {
  png: PNG,
  jpg: JPEG,
  jpeg: JPEG,
  gif: {
    mimeType: "image/gif",
    matches: (bytes) =>
      startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a")),
  },
  webp: {
    mimeType: "image/webp",
    matches: (bytes) =>
      startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8),
  },
  avif: {
    mimeType: "image/avif",
    matches: (bytes) =>
      startsWith(bytes, ascii("ftyp"), 4) &&
      (startsWith(bytes, ascii("avif"), 8) ||
        startsWith(bytes, ascii("avis"), 8)),
  },
  ico: {
    mimeType: "image/x-icon",
    // An icon directory, or a PNG saved under the .ico name: favicon tools
    // write the latter and browsers decode an icon by its bytes. A PNG is a
    // format this table already holds, so nothing new is admitted.
    matches: (bytes) =>
      startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) || PNG.matches(bytes),
  },
  ttf: { mimeType: "font/ttf", matches: hasTrueTypeDirectory },
  woff: {
    mimeType: "font/woff",
    matches: (bytes) => startsWith(bytes, ascii("wOFF")),
  },
  woff2: {
    mimeType: "font/woff2",
    matches: (bytes) => startsWith(bytes, ascii("wOF2")),
  },
  // Assets a page's own code fetches (3D models and textures, WebAssembly
  // and the script that loads it): data to the browser unless the Theme's
  // code, which the build already ships, asks for them. Held to their
  // signature where the format has one.
  glb: {
    mimeType: "model/gltf-binary",
    matches: (bytes) => startsWith(bytes, ascii("glTF")),
  },
  gltf: {
    mimeType: "model/gltf+json",
    matches: (bytes) => firstTextByte(bytes) === 0x7b,
  },
  wasm: {
    mimeType: "application/wasm",
    matches: (bytes) => startsWith(bytes, [0x00, 0x61, 0x73, 0x6d]),
  },
  ktx2: {
    mimeType: "image/ktx2",
    matches: (bytes) =>
      startsWith(
        bytes,
        [
          0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a,
          0x0a,
        ],
      ),
  },
  hdr: {
    mimeType: "image/vnd.radiance",
    matches: (bytes) => startsWith(bytes, ascii("#?")),
  },
  basis: {
    mimeType: "application/octet-stream",
    matches: (bytes) => startsWith(bytes, [0x73, 0x42]),
  },
  // A buffer a .gltf names: no signature exists, and it is served as bytes.
  bin: { mimeType: "application/octet-stream", matches: () => true },
  // Script text has no signature either; it must at least be text.
  js: { mimeType: SCRIPT_MIME_TYPE, matches: isScriptText },
  mjs: { mimeType: SCRIPT_MIME_TYPE, matches: isScriptText },
  // Audio a page plays (sound effects, music). Data to the browser, held to
  // the signature the container format carries.
  mp3: {
    mimeType: "audio/mpeg",
    matches: (bytes) =>
      startsWith(bytes, ascii("ID3")) || isMpegFrameSync(bytes),
  },
  wav: {
    mimeType: "audio/wav",
    matches: (bytes) =>
      startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WAVE"), 8),
  },
  webm: { mimeType: "video/webm", matches: hasWebMHeader },
  ogg: {
    mimeType: "audio/ogg",
    matches: (bytes) => startsWith(bytes, ascii("OggS")),
  },
  m4a: {
    mimeType: "audio/mp4",
    matches: (bytes) =>
      startsWith(bytes, ascii("ftyp"), 4) &&
      (startsWith(bytes, ascii("M4A "), 8) ||
        startsWith(bytes, ascii("M4B "), 8)),
  },
  aac: { mimeType: "audio/aac", matches: isAdtsFrame },
  // A document a site links to (owner decision 2026-12-17). Its header
  // starts the file; anything else under the name, an HTML page above all,
  // is refused.
  pdf: {
    mimeType: "application/pdf",
    matches: (bytes) => startsWith(bytes, ascii(PDF_SIGNATURE)),
  },
};

/**
 * The extensions `public/` accepts, as a file picker's `accept` list. The
 * same table decides on the server; a picker only saves a round trip.
 */
export const THEME_PUBLIC_ACCEPT = [
  ...Object.keys(FORMATS),
  ...Object.keys(TEXT_FORMATS),
  ...(themePublicSvgGate() === "open" ? ["svg"] : []),
]
  .map((extension) => `.${extension}`)
  .join(",");

/**
 * URL prefixes the platform answers itself: the Theme Worker's own endpoints,
 * the build's hashed client assets, library media, Cloudflare's, the store
 * catalog, and published library media. A file under one of them could never
 * be reached: the storefront answers `/api/store/` and `/_storefront-media/`
 * before it looks for a client asset, and a Live Preview sends every
 * `/api/store/` request to Morph rather than to the Theme.
 *
 * Lower case, compared against a lower-cased path. The Live Preview's
 * root-path mapping (`theme-preview-root-public.ts`) skips them too.
 */
export const THEME_PUBLIC_RESERVED_URL_PREFIXES: readonly string[] = [
  "/_morph/",
  "/__morph/",
  "/_serverfn/",
  "/_storefront-media/",
  "/api/store/",
  "/assets/",
  "/cdn-cgi/",
];

/**
 * Cloudflare Pages routing/header/redirect text config files accepted under
 * `public/` through the text-source pipeline (never binary upload).
 */
export const PAGES_PUBLIC_CONFIG_PATHS: ReadonlySet<string> = new Set([
  "public/_headers",
  "public/_redirects",
  "public/_routes.json",
]);

/** Only exact Pages control filenames are inline text. Public assets still need byte validation. */
export function requiresPublicAssetUpload(path: string): boolean {
  return isThemePublicPath(path) && !isPagesPublicConfigPath(path);
}

export function isPagesPublicConfigPath(path: string): boolean {
  return PAGES_PUBLIC_CONFIG_PATHS.has(path);
}

/**
 * Files that mean something to the static asset host or the browser rather
 * than being served as themselves.
 */
const PLATFORM_FILE_NAMES = new Set([
  "_headers",
  "_redirects",
  "_routes.json",
  "_worker.js",
  "index.html",
  "404.html",
]);

/**
 * Binary files a Theme keeps with its source, under `src/`: images and fonts
 * its code imports, which the framework's build bundles (Vite asset imports;
 * Astro's image pipeline). The same storage, quota and checks as `public/`,
 * with three differences:
 *
 * - Morph adds no CMS entry of its own that serves them, and checks no route
 *   against them. That does not make them private: once a page uses one, the
 *   framework's build decides how it is served — a hashed asset, a processed
 *   variant, or inlined into the page — so nothing secret belongs here.
 * - No SVG: an imported SVG can be inlined into a page as markup, where the
 *   isolation `public/` SVG is served with does not apply. SVG belongs in
 *   `public/`.
 * - An image's declared dimensions are bounded too
 *   (`THEME_SOURCE_IMAGE_LIMITS`): a build may decode and resize it, and the
 *   cost of that is set by its pixels, not its bytes.
 */
export const THEME_SOURCE_ASSET_DIRECTORY = "src/";

/**
 * Raw build-input ceiling for binary assets under `src/` (e.g., high-resolution
 * JPEGs/PNGs that Astro/Vite transcode or resize into build outputs).
 *
 * Kept separate from `THEME_PUBLIC_LIMITS.maxFileBytes` (25 MiB): `public/`
 * files and final deployed static outputs remain strictly bound to
 * Cloudflare's 25 MiB per-asset limit.
 */
export const THEME_SOURCE_ASSET_LIMITS = {
  maxFileBytes: 64 * 1024 * 1024,
} as const;

const SOURCE_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "ico",
  "avif",
  "woff",
  "woff2",
  "ttf",
]);

/** The extensions `src/` accepts as binary files, as a picker's `accept` list. */
export const THEME_SOURCE_ASSET_ACCEPT = [...SOURCE_ASSET_EXTENSIONS]
  .map((extension) => `.${extension}`)
  .join(",");

export const THEME_SOURCE_IMAGE_LIMITS = {
  /** About 40 megapixels: a 7680 × 5120 image fits, a decompression bomb does not. */
  maxPixels: 40_000_000,
  /**
   * WebP's own limit, the format Astro's image service writes by default.
   * Measured (docs/astro-theme-plan.md 5.2.5): at 16 384 px the full-size
   * variant could not be encoded, and the build emitted the PNG's bytes under
   * a `.webp` name.
   */
  maxDimension: 16_383,
} as const;

/** Whether a binary file at this path is a source asset rather than a public one. */
export function isThemeSourceAssetPath(path: string): boolean {
  return path.startsWith(THEME_SOURCE_ASSET_DIRECTORY) ||
    (path.startsWith("assets/audio/") && extensionOf(path) === "webm");
}

/** Whether a path is one a binary file may be stored at, by its directory. */
export function isThemeBinaryPath(path: string): boolean {
  return isThemePublicPath(path) || isThemeSourceAssetPath(path);
}

/** Whether a binary file may be kept at this source path, and as which type. */
export function maxBinaryFileBytesForPath(path: string): number {
  const normalized =
    path.includes("\\") || path.startsWith(".") || path.startsWith("/")
      ? path.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "")
      : path;
  return isThemeSourceAssetPath(normalized)
    ? THEME_SOURCE_ASSET_LIMITS.maxFileBytes
    : THEME_PUBLIC_LIMITS.maxFileBytes;
}

export function checkThemeSourceAssetPath(
  path: string,
):
  | Readonly<{ ok: true; mimeType: string }>
  | Readonly<{ ok: false; reason: ThemePublicPathRefusal }> {
  if (!isThemeSourceAssetPath(path)) {
    return { ok: false, reason: "not-binary-location" };
  }
  if (!safeThemeFilePathSchema.safeParse(path).success) {
    return { ok: false, reason: "unsafe-path" };
  }
  if (path.split("/").some((segment) => segment.startsWith("."))) {
    return { ok: false, reason: "hidden-file" };
  }
  const extension = extensionOf(path);
  if (extension === "svg" || extension === "svgz") {
    return { ok: false, reason: "source-svg-not-allowed" };
  }
  if (path.startsWith("assets/audio/") && extension === "webm")
    return { ok: true, mimeType: FORMATS.webm!.mimeType };
  if (!SOURCE_ASSET_EXTENSIONS.has(extension)) {
    return { ok: false, reason: "unsupported-source-format" };
  }
  return { ok: true, mimeType: FORMATS[extension]!.mimeType };
}

/** The path check for a binary file wherever it is kept. */
export function checkThemeBinaryPath(
  path: string,
  routePaths: readonly string[] = [],
):
  | Readonly<{ ok: true; mimeType: string }>
  | Readonly<{ ok: false; reason: ThemePublicPathRefusal }> {
  if (isThemePublicPath(path)) return checkThemePublicPath(path, routePaths);
  if (isThemeSourceAssetPath(path)) return checkThemeSourceAssetPath(path);
  return { ok: false, reason: "not-binary-location" };
}

export type ThemePublicPathRefusal =
  | "not-public"
  | "not-binary-location"
  | "source-svg-not-allowed"
  | "unsupported-source-format"
  | "unsafe-path"
  | "hidden-file"
  | "platform-file"
  | "root-script"
  | "reserved-prefix"
  | "route-collision"
  | "svg-not-allowed"
  | "unsupported-format";

/** Whether the path names an SVG, which the contract checks by parsing. */
export function isThemePublicSvgPath(path: string): boolean {
  return extensionOf(path) === "svg";
}

export type ThemePublicPathCheck =
  | Readonly<{ ok: true; urlPath: string; mimeType: string }>
  | Readonly<{ ok: false; reason: ThemePublicPathRefusal }>;

/** `public/images/hero.png` → `/images/hero.png`; null outside `public/`. */
export function themePublicUrlPath(path: string): string | null {
  if (!path.startsWith(THEME_PUBLIC_DIRECTORY)) return null;
  const rest = path.slice(THEME_PUBLIC_DIRECTORY.length);
  return rest ? `/${rest}` : null;
}

export function isThemePublicPath(path: string): boolean {
  return path.startsWith(THEME_PUBLIC_DIRECTORY);
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Extensible allowlist of typed, non-executable public web and agent discovery
 * documents permitted directly under `public/.well-known/`.
 *
 * All other hidden files and paths (e.g., `secrets.json`, `config.json`,
 * images, scripts, or nested `.well-known/` folders) remain refused as
 * `"hidden-file"`, and every admitted file still goes through MIME, JSON/UTF-8,
 * size, and route-collision checks.
 */
const ALLOWED_WELL_KNOWN_EXACT_PATHS: ReadonlySet<string> = new Set([
  "/.well-known/security.txt",
  "/.well-known/gpc.json",
  "/.well-known/assetlinks.json",
  "/.well-known/ai-plugin.json",
  "/.well-known/glama.json",
  "/.well-known/mcp.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/agent-skills/index.json",
]);

const ALLOWED_WELL_KNOWN_SKILL_RE =
  /^\/\.well-known\/agent-skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/;

export function isAllowedWellKnownPublicPath(urlPath: string): boolean {
  return (
    ALLOWED_WELL_KNOWN_EXACT_PATHS.has(urlPath) ||
    ALLOWED_WELL_KNOWN_SKILL_RE.test(urlPath)
  );
}

/**
 * Whether a file may be served from `public/`, and at which URL.
 *
 * `routePaths` are the Theme's routes as the registry names them. Only a
 * static route can be taken over: a file answering one URL a dynamic route
 * (`/$lang`, `/products/$slug`) could also serve is how Vite behaves, and
 * refusing it would refuse `favicon.ico` to every site with a `/$lang`.
 * Comparisons ignore case, since hosts and file systems disagree on it.
 */
export function checkThemePublicPath(
  path: string,
  routePaths: readonly string[] = [],
): ThemePublicPathCheck {
  const urlPath = themePublicUrlPath(path);
  if (!urlPath) return { ok: false, reason: "not-public" };
  if (!safeThemeFilePathSchema.safeParse(path).success) {
    return { ok: false, reason: "unsafe-path" };
  }
  const segments = urlPath.slice(1).split("/");
  // Discovery documents still go through normal MIME, byte and route checks.
  if (
    segments.some((segment) => segment.startsWith(".")) &&
    !isAllowedWellKnownPublicPath(urlPath)
  ) {
    return { ok: false, reason: "hidden-file" };
  }
  const lowered = urlPath.toLowerCase();
  if (PLATFORM_FILE_NAMES.has(segments[segments.length - 1]!.toLowerCase())) {
    return { ok: false, reason: "platform-file" };
  }
  if (
    THEME_PUBLIC_RESERVED_URL_PREFIXES.some(
      (prefix) => lowered.startsWith(prefix) || `${lowered}/` === prefix,
    )
  ) {
    return { ok: false, reason: "reserved-prefix" };
  }
  if (
    routePaths.some(
      (route) =>
        !route.includes("$") &&
        route.replace(/\/+$/, "").toLowerCase() === lowered,
    )
  ) {
    return { ok: false, reason: "route-collision" };
  }
  const extension = extensionOf(path);
  // A script directly under public/ is served at the site's root, where a
  // page could register it as a service worker for every URL of the store:
  // that would keep answering after a rollback. In a folder its reach ends
  // at the folder.
  if ((extension === "js" || extension === "mjs") && segments.length === 1) {
    return { ok: false, reason: "root-script" };
  }
  if (extension === "svg" || extension === "svgz") {
    if (themePublicSvgGate() === "closed") {
      return { ok: false, reason: "svg-not-allowed" };
    }
    // Compressed SVG cannot be parsed before it is stored, so it stays out.
    if (extension === "svgz")
      return { ok: false, reason: "unsupported-format" };
    return { ok: true, urlPath, mimeType: SVG_MIME_TYPE };
  }
  const format = FORMATS[extension];
  const textType = themePublicTextMimeType(path);
  if (textType) return { ok: true, urlPath, mimeType: textType };
  if (!format) return { ok: false, reason: "unsupported-format" };
  return { ok: true, urlPath, mimeType: format.mimeType };
}

// TrueType source assets need an sfnt directory with bounded table ranges.
function hasTrueTypeDirectory(bytes: Uint8Array) {
  if (bytes.length < 12) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x00010000) return false;
  const count = view.getUint16(4);
  const end = 12 + 16 * count;
  if (end > bytes.length || count > 4095) return false;
  const required = new Set(["cmap", "glyf", "head", "loca", "maxp"]);
  for (let i = 12; i < end; i += 16) {
    const offset = view.getUint32(i + 8),
      size = view.getUint32(i + 12);
    if (offset < end || offset + size > bytes.length) return false;
    if (size) required.delete(String.fromCharCode(...bytes.subarray(i, i + 4)));
  }
  return !required.size;
}

/**
 * Whether the bytes are the raster or font format the path says, which is
 * what the served MIME type is then taken from — never from what a client
 * claimed. False for SVG, which has no signature to match: its bytes are
 * judged by `checkThemePublicBytes`, which every write goes through.
 */
export function themePublicBytesMatch(path: string, bytes: Uint8Array) {
  const format = FORMATS[extensionOf(path)];
  return format !== undefined && format.matches(bytes);
}

export type ThemePublicSetProblem = Readonly<{
  path: string;
  reason:
    | ThemePublicPathRefusal
    | "file-too-large"
    | "source-file-too-large"
    | "svg-too-large"
    | "case-collision"
    | "too-many-files"
    | "total-too-large";
}>;

/**
 * Checks every binary file the Theme would hold after a change, as a whole —
 * public and source assets together, which share one quota: each path, each
 * size, the count, the total, and paths that differ only in case. The limits
 * hold for the result, so the same answer applies to an upload, an import or
 * a publish.
 */
export function checkThemePublicFiles(
  files: readonly Readonly<{ path: string; size: number }>[],
  routePaths: readonly string[] = [],
):
  | { ok: true; totalBytes: number }
  | { ok: false; problems: ThemePublicSetProblem[] } {
  const problems: ThemePublicSetProblem[] = [];
  const seen = new Map<string, string>();
  let totalBytes = 0;
  for (const file of files) {
    const check = checkThemeBinaryPath(file.path, routePaths);
    if (!check.ok) problems.push({ path: file.path, reason: check.reason });
    const maxBytes = maxBinaryFileBytesForPath(file.path);
    if (file.size > maxBytes) {
      problems.push({
        path: file.path,
        reason: isThemeSourceAssetPath(file.path)
          ? "source-file-too-large"
          : "file-too-large",
      });
    } else if (
      isThemePublicSvgPath(file.path) &&
      file.size > THEME_PUBLIC_LIMITS.maxSvgBytes
    ) {
      problems.push({ path: file.path, reason: "svg-too-large" });
    }
    const folded = file.path.toLowerCase();
    const earlier = seen.get(folded);
    if (earlier !== undefined && earlier !== file.path) {
      problems.push({ path: file.path, reason: "case-collision" });
    }
    seen.set(folded, file.path);
    totalBytes += file.size;
  }
  if (files.length > THEME_PUBLIC_LIMITS.maxFiles) {
    problems.push({ path: THEME_PUBLIC_DIRECTORY, reason: "too-many-files" });
  }
  if (totalBytes > THEME_PUBLIC_LIMITS.maxTotalBytes) {
    problems.push({ path: THEME_PUBLIC_DIRECTORY, reason: "total-too-large" });
  }
  return problems.length === 0
    ? { ok: true, totalBytes }
    : { ok: false, problems };
}

/** One line an author can act on, for each reason. */
export function describeThemePublicProblem(
  reason: ThemePublicSetProblem["reason"],
): string {
  switch (reason) {
    case "not-public":
      return "Only files under public/ are served as they are.";
    case "unsafe-path":
      return "The path has characters or segments a file name cannot use.";
    case "hidden-file":
      return "Files and folders starting with a dot are not served.";
    case "platform-file":
      return "This name is reserved by the host (index.html, _headers, _redirects, …).";
    case "root-script":
      return "A script cannot sit directly in public/; put it in a folder (public/js/…).";
    case "reserved-prefix":
      return "This URL belongs to the platform (/_morph, /__morph, /assets, /_serverFn, /cdn-cgi, /api/store, /_storefront-media).";
    case "route-collision":
      return "A page of the Theme already answers this URL.";
    case "svg-not-allowed":
      return "SVG files are not supported yet; use PNG or WebP.";
    case "unsupported-format":
      return `Only images (PNG, JPEG, WebP, GIF, AVIF, ICO${themePublicSvgGate() === "open" ? ", SVG" : ""}), fonts (WOFF, WOFF2, TTF), documents (PDF, MD), data text (TXT, XML, JSON, WEBMANIFEST), media (MP3, WAV, OGG, M4A, AAC, WebM), 3D and WebAssembly assets (GLB, GLTF, BIN, KTX2, HDR, BASIS, WASM) and scripts in a folder (JS, MJS) are supported.`;
    case "file-too-large":
      return `Files are limited to ${THEME_PUBLIC_LIMITS.maxFileBytes / 1024 / 1024} MB.`;
    case "source-file-too-large":
      return `Source binary inputs under src/ are limited to ${THEME_SOURCE_ASSET_LIMITS.maxFileBytes / 1024 / 1024} MB.`;
    case "svg-too-large":
      return `SVG files are limited to ${THEME_PUBLIC_LIMITS.maxSvgBytes / 1024 / 1024} MB.`;
    case "case-collision":
      return "Another file has the same path apart from letter case.";
    case "too-many-files":
      return `public/ and src/ hold at most ${THEME_PUBLIC_LIMITS.maxFiles} binary files together. WebM files in assets/audio/ count toward this limit.`;
    case "total-too-large":
      return `public/ and src/ hold at most ${THEME_PUBLIC_LIMITS.maxTotalBytes / 1024 / 1024} MB of binary files together. WebM files in assets/audio/ count toward this limit.`;
    case "not-binary-location":
      return "Use public/ or src/ for binary files, or assets/audio/ for WebM.";
    case "source-svg-not-allowed":
      return "SVG files are not accepted under src/; keep them in public/.";
    case "unsupported-source-format":
      return "Under src/, only PNG, JPEG, WebP, GIF, AVIF, ICO, WOFF, WOFF2 and TTF are supported.";
  }
}

// Match the bounded EBML header, DocType and Segment of a WebM file.
// A magic number alone also matches unrelated Matroska containers.
function hasWebMHeader(bytes: Uint8Array) {
  if (!startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return false;
  let offset = 4;
  function size() {
    const first = bytes[offset++];
    if (first === undefined || first < 0x40) return -1;
    if (first >= 0x80) return first === 0xff ? -1 : first & 0x7f;
    const second = bytes[offset++];
    if (second === undefined) return -1;
    const value = ((first & 0x3f) << 8) | second;
    return value === 0x3fff ? -1 : value;
  }
  const length = size();
  const end = offset + length;
  if (length < 7 || end + 5 >= bytes.length) return false;
  let webm = false;
  while (offset < end) {
    if (bytes[offset++] !== 0x42) return false;
    const id = bytes[offset++];
    const count = size();
    if (count < 1 || offset + count > end) return false;
    if (id === 0x82) {
      if (webm || count !== 4 || !startsWith(bytes, ascii("webm"), offset)) return false;
      webm = true;
    }
    offset += count;
  }
  return webm && startsWith(bytes, [0x18, 0x53, 0x80, 0x67], end);
}
