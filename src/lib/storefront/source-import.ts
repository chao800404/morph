import {
  findNullByteLines,
  safeImportFix,
  safeTextImportFix,
  type SafeImportFix,
} from "./source-import-repair";
import type JSZip from "jszip";
import { safeThemeFilePathSchema } from "@/lib/validations/storefront-theme-file";
import { themeSyncPathExclusion } from "./local-dev/theme-sync/sync-paths";
import { THEME_SYNC_LIMITS as textLimits } from "./local-dev/theme-sync/sync-protocol";
import {
  hasAstroConfig,
  deriveThemeSourceRouterFramework,
} from "./theme-source-runtime-contract";
import {
  checkThemeBinaryPath,
  checkThemePublicFiles,
  isPagesPublicConfigPath,
  maxBinaryFileBytesForPath,
  THEME_PUBLIC_LIMITS as limits,
  THEME_SOURCE_ASSET_LIMITS,
} from "./theme-public-files";
import { checkThemePublicBytes } from "./theme-public-bytes";
import { validateLosslessUtf8SourceBytes } from "./utf8-source-validation";

const excluded =
  /^(?:node_modules|\.git|dist|\.astro|\.wrangler|__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini|\.env.*|\.dev\.vars.*|\._.*)$/i;
function unsafe(path: string) {
  return (
    path.trim() !== path ||
    !safeThemeFilePathSchema.safeParse(path).success ||
    path.split("/").some((p) => excluded.test(p))
  );
}
export function classify(path: string) {
  const exclusion = themeSyncPathExclusion(path);
  if (unsafe(path) || (exclusion && exclusion !== "binary-directory"))
    return null;
  if (checkThemeBinaryPath(path).ok) return "binary";
  // Repository documentation may include recordings and screenshots.
  // Keep them visible in the skipped list, without decoding media as source.
  if (/^docs\/(?:media|reviews)\/.*\.(?:mp4|webm|png|jpe?g|gif|webp|avif)$/i.test(path))
    return null;
  if (/^assets\/audio\/.*\.webm$/i.test(path)) return null;
  // A repository ZIP may carry README screenshots outside the two asset
  // roots. List them in the import review without inflating them as text.
  if (/^(?:\.github\/.*|[^/]+)\.(?:png|jpe?g|gif|webp|avif|ico)$/i.test(path))
    return null;
  // Allow Cloudflare Pages routing/header/redirect configs as bounded UTF-8 text.
  if (isPagesPublicConfigPath(path)) return "text";
  // A src/ SVG is text, as sync and the editor carry it (themeTextFilePathSchema).
  // A compressed SVG is neither text nor a src/ binary: the plan lists it as skipped.
  if (
    path.startsWith("public/") ||
    /^src\/.*\.(svgz|ico|png|jpe?g|webp|gif|avif|ttf|woff2?)$/i.test(path)
  )
    return null;
  return "text";
}

/** Directories a Theme holds at its root; a zip of only one of them is not a wrapper. */
const THEME_TOP_LEVEL_DIRECTORIES: ReadonlySet<string> = new Set([
  "src",
  "assets",
  "public",
  "migrations",
]);

type Entry = { path: string; read: () => Promise<Uint8Array> };
export type ImportEntry = Entry;
export type FolderImportFile = {
  webkitRelativePath?: string;
  name: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
};
type Sized = { path: string; size: number };
/** A refusal written for the author; any other error stays generic to them. */
export class SourceImportRefusal extends Error {}

const TOP_OFFENDERS = 5;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function formatSizeWithBytes(bytes: number): string {
  return `${formatBytes(bytes)} (${bytes.toLocaleString("en-US")} bytes)`;
}

function trackLargest(top: Sized[], item: Sized) {
  if (top.length >= TOP_OFFENDERS && item.size <= top[TOP_OFFENDERS - 1]!.size)
    return;
  top.push({ path: item.path, size: item.size });
  top.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  if (top.length > TOP_OFFENDERS) top.length = TOP_OFFENDERS;
}

function topDirectories(paths: Iterable<string>): string {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const parts = path.split("/");
    const dir =
      parts.length > 2
        ? `${parts[0]}/${parts[1]}`
        : parts.length === 2
          ? parts[0]!
          : "(root)";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_OFFENDERS)
    .map(([dir, n]) => `${dir} (${n.toLocaleString("en-US")})`)
    .join(", ");
}

function singleFileTooLargeRefusal(
  kind: "text" | "binary",
  path: string,
  size: number,
  limitBytes: number,
): SourceImportRefusal {
  return new SourceImportRefusal(
    `Single ${kind} file exceeds the ${formatSizeWithBytes(limitBytes)} limit: ${path} — ${formatSizeWithBytes(size)}`,
  );
}

function totalSizeTooLargeRefusal(
  kind: "text" | "binary",
  totalBytes: number,
  limitBytes: number,
  fileCount: number,
  crossingPath: string,
  crossingSize: number,
  largest: readonly Sized[],
  partialScan: boolean,
): SourceImportRefusal {
  const fileUnit = fileCount === 1 ? "file" : "files";
  const topList = largest
    .map((f) => `${f.path} (${formatSizeWithBytes(f.size)})`)
    .join(", ");
  if (partialScan) {
    return new SourceImportRefusal(
      `Total ${kind} size exceeds the ${formatSizeWithBytes(limitBytes)} limit (stopped early): ${formatSizeWithBytes(totalBytes)} scanned across ${fileCount.toLocaleString("en-US")} ${kind} ${fileUnit} so far (crossed at ${crossingPath}, ${formatSizeWithBytes(crossingSize)}). Largest scanned ${kind} files so far: ${topList}`,
    );
  }
  return new SourceImportRefusal(
    `Total ${kind} size exceeds the ${formatSizeWithBytes(limitBytes)} limit: ${formatSizeWithBytes(totalBytes)} across ${fileCount.toLocaleString("en-US")} ${kind} ${fileUnit} (crossed at ${crossingPath}, ${formatSizeWithBytes(crossingSize)}). Largest ${kind} files: ${topList}`,
  );
}

function fileCountTooLargeRefusal(
  kind: "all" | "text",
  totalCount: number,
  limitCount: number,
  crossingPath: string,
  paths: readonly string[],
): SourceImportRefusal {
  const label = kind === "text" ? "text files" : "files";
  const topDirs = topDirectories(paths);
  return new SourceImportRefusal(
    `Too many ${label}: ${totalCount.toLocaleString("en-US")} exceeds the ${limitCount.toLocaleString("en-US")} limit (crossed at ${crossingPath}). Largest directories: ${topDirs}`,
  );
}

type Planned = Sized & (Entry | { content: string });
/**
 * Refuses replacing a workspace that holds the legacy manifest: the replace
 * would delete it as a file the zip does not name, and no generic write may
 * (`rejectLegacyManifestDeletion`); only the server-owned manifest migration
 * removes it. Checked in the dry-run and again by the commit.
 */
export function refuseLegacyManifestReplace(paths: Iterable<string>) {
  for (const path of paths)
    if (themeSyncPathExclusion(path) === "legacy-manifest")
      throw new SourceImportRefusal(
        "The workspace still has the old " +
          path +
          ", which the import would delete. Migrate the Theme manifest first, then import the source",
      );
}

/**
 * Text files one import may carry. The commit is one Worker invocation: each
 * new text file is an R2 put (two calls when its blob already exists), each
 * binary one verified R2 read, all against the 10,000 subrequests a Paid
 * invocation has by default. With this cap the 5,000-file worst case stays
 * near 7,000 (source-import-scale.integration.test.ts).
 */
class OversizedZipEntryError extends SourceImportRefusal {
  constructor(
    readonly entryPath: string,
    readonly limitBytes: number,
  ) {
    super(
      `Single file exceeds the ${formatSizeWithBytes(limitBytes)} limit while unzipping: ${entryPath}`,
    );
  }
}

export const MAX_IMPORT_TEXT_FILES = 2000;
/**
 * Maximum text files kept inline in D1 `utf8` during a `large-site` commit.
 * Keeping inline text <= 2,000 ensures even a 5,000-file commit stays under
 * Cloudflare Workers Paid's 10,000 subrequest default (<= 7,010 worst case)
 * and keeps the packed D1 batch payload well below 8 MiB.
 */
export const MAX_IMPORT_INLINE_TEXT_FILES = MAX_IMPORT_TEXT_FILES;

/** Option A defaults: normal sites stay 100% inline with zero extra R2 traffic. */
export const IMPORT_MAX_LARGE_SITE_FILES = 10_000;
export const IMPORT_INLINE_SINGLE_TEXT_BYTES = textLimits.maxFileBytes; // 1 MiB
export const IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES = 6 * 1024 * 1024; // 6 MiB JSON-serialized inline text budget
export const IMPORT_MAX_REQUEST_BODY_BYTES = 7.5 * 1024 * 1024; // 7.5 MiB hard guard under 8 MiB ceiling
export const IMPORT_MAX_TEXT_BLOB_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB per externalized UTF-8 data file
export const IMPORT_MAX_TOTAL_TEXT_BYTES = 256 * 1024 * 1024; // 256 MiB total text across inline + utf8-blob

export function utf8EncodedByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Extra bytes added by `JSON.stringify` escaping inside a valid UTF-8 string
 * (excluding surrounding quotes), with zero allocations.
 */
function jsonStringExtraEscapeBytes(text: string): number {
  let extra = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 34 && code !== 92) continue;
    if (
      code === 34 || // "
      code === 92 || // \
      code === 8 || // \b
      code === 9 || // \t
      code === 10 || // \n
      code === 12 || // \f
      code === 13 // \r
    ) {
      extra += 1;
    } else if (code < 0x20) {
      // \u00XX is 6 ASCII bytes vs 1 raw byte.
      extra += 5;
    }
  }
  return extra;
}

/** Matches only characters JSON.stringify expands by more than 2x. */
const JSON_SIX_BYTE_CONTROL_CHAR = /[\x00-\x07\x0b\x0e-\x1f]/;

/** Exact UTF-8 byte length of `JSON.stringify({ path, content }) + ","`. */
function jsonInlineEntryBytes(
  pathUtf8: number,
  pathEscape: number,
  content: string,
  contentUtf8Bytes?: number,
): number {
  // {"path":"","content":""}, => 25 ASCII framing bytes.
  return (
    25 +
    pathUtf8 +
    pathEscape +
    (contentUtf8Bytes ?? utf8EncodedByteLength(content)) +
    jsonStringExtraEscapeBytes(content)
  );
}

/** Files kept inline first so AST/routes/toolchain/deps never lose fast access. */
export function isCoreEditableSourcePath(path: string): boolean {
  return (
    /\.(tsx|jsx|astro|ts|js|mjs|mts|cjs|cts|css)$/i.test(path) ||
    /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig.*\.json|wrangler\.(?:toml|json|jsonc)|cloudflare\.config\.ts|astro\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s)$/i.test(
      path,
    ) ||
    /^migrations\/.+\.sql$/i.test(path) ||
    /^src\/(?:router|routes|pages|components|layouts)\//i.test(path) ||
    /^functions\//i.test(path)
  );
}

/** Config/lockfile inputs read synchronously by toolchain selection & build planning. */
export function isBuildCriticalTextPath(path: string): boolean {
  if (isPagesPublicConfigPath(path)) return true;
  return /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig.*\.json|wrangler\.(?:toml|json|jsonc)|cloudflare\.config\.ts|astro\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|morph\.theme\.json)$/i.test(
    path,
  );
}

export type TextStoragePlan = Readonly<{
  inlinePaths: ReadonlySet<string>;
  textBlobPaths: ReadonlySet<string>;
  inlineJsonBytes: number;
  estimatedRequestBodyBytes: number;
  /** Source files containing sparse literal NUL bytes preserved verbatim in R2. */
  nulPreservedPaths?: ReadonlySet<string>;
}>;

/**
 * Splits reviewed text files between inline D1 `utf8` and R2 `utf8-blob`
 * pointers using actual JSON-serialized byte length (including escaping, paths,
 * metadata, and digest entries for binary/blob files).
 *
 * Normal sites (`<= 1 MiB` per file and `<= 4 MiB` raw text total with small
 * metadata overhead) stay 100% inline with zero extra R2 reads or writes.
 */
export function planTextStorageSplit(
  textFiles: readonly Readonly<{ path: string; size: number; content?: string }>[],
  otherDigestEntries: readonly string[] = [],
): TextStoragePlan {
  let rawSum = 0;
  let maxSingle = 0;
  for (const file of textFiles) {
    rawSum += file.size;
    if (file.size > maxSingle) maxSingle = file.size;
  }
  // Rough envelope + fast upper bound for per-digest metadata without encoding.
  const baseEnvelopeBytes = 512;
  let digestMetaUpperBytes = 0;
  for (const p of otherDigestEntries) {
    digestMetaUpperBytes += p.length * 3 + 130;
  }
  let digestMetaBytesCache: number | undefined;
  const getDigestMetaBytes = (): number => {
    if (digestMetaBytesCache !== undefined) return digestMetaBytesCache;
    let sum = 0;
    for (const p of otherDigestEntries) {
      sum += utf8EncodedByteLength(p) + jsonStringExtraEscapeBytes(p) + 130;
    }
    digestMetaBytesCache = sum;
    return sum;
  };

  // Fast path: normal sites stay 100% inline without sorting or spillover.
  if (
    textFiles.length <= MAX_IMPORT_INLINE_TEXT_FILES &&
    maxSingle <= IMPORT_INLINE_SINGLE_TEXT_BYTES &&
    rawSum <= 4 * 1024 * 1024 &&
    baseEnvelopeBytes + digestMetaUpperBytes + rawSum <=
      IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES
  ) {
    // Guaranteed safe even under worst-case 6x control-char JSON escaping, OR
    // via a sound per-file 2x upper bound (exact only for files containing a
    // 6x control character).
    const guaranteedUnder6x =
      6 * rawSum +
        textFiles.length * 256 +
        digestMetaUpperBytes +
        baseEnvelopeBytes <=
      IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES;
    let guaranteedUnderUpper = guaranteedUnder6x;
    let upperInlineBytes = 0;
    let usedUpperApprox = true;
    if (!guaranteedUnder6x) {
      usedUpperApprox = false;
      for (const file of textFiles) {
        if (
          !JSON_SIX_BYTE_CONTROL_CHAR.test(file.path) &&
          (file.content === undefined ||
            !JSON_SIX_BYTE_CONTROL_CHAR.test(file.content))
        ) {
          usedUpperApprox = true;
          upperInlineBytes += 25 + file.path.length * 6 + 2 * file.size;
        } else {
          const pathUtf8 = utf8EncodedByteLength(file.path);
          const pathEscape = jsonStringExtraEscapeBytes(file.path);
          upperInlineBytes +=
            file.content !== undefined
              ? jsonInlineEntryBytes(
                  pathUtf8,
                  pathEscape,
                  file.content,
                  file.size,
                )
              : 25 + pathUtf8 + pathEscape + 6 * file.size + 8;
        }
      }
      guaranteedUnderUpper =
        upperInlineBytes <= IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES &&
        baseEnvelopeBytes + digestMetaUpperBytes + upperInlineBytes <=
          IMPORT_MAX_REQUEST_BODY_BYTES;
    }
    if (guaranteedUnderUpper) {
      const inlinePaths = new Set<string>();
      let pathSum = 0;
      for (const file of textFiles) {
        inlinePaths.add(file.path);
        pathSum += file.path.length;
      }
      const inlineJsonBytes =
        !guaranteedUnder6x && !usedUpperApprox
          ? upperInlineBytes
          : rawSum + pathSum + textFiles.length * 32;
      return {
        inlinePaths,
        textBlobPaths: new Set<string>(),
        inlineJsonBytes,
        estimatedRequestBodyBytes:
          baseEnvelopeBytes + digestMetaUpperBytes + inlineJsonBytes,
      };
    }

    const digestMetaBytes = getDigestMetaBytes();
    let exactInlineJsonBytes = 0;
    const inlinePaths = new Set<string>();
    for (const file of textFiles) {
      inlinePaths.add(file.path);
      const pathUtf8 = utf8EncodedByteLength(file.path);
      const pathEscape = jsonStringExtraEscapeBytes(file.path);
      exactInlineJsonBytes +=
        file.content !== undefined
          ? jsonInlineEntryBytes(pathUtf8, pathEscape, file.content, file.size)
          : 25 + pathUtf8 + pathEscape + file.size + 8;
    }
    const estBody = baseEnvelopeBytes + digestMetaBytes + exactInlineJsonBytes;
    if (
      exactInlineJsonBytes <= IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES &&
      estBody <= IMPORT_MAX_REQUEST_BODY_BYTES
    ) {
      return {
        inlinePaths,
        textBlobPaths: new Set<string>(),
        inlineJsonBytes: exactInlineJsonBytes,
        estimatedRequestBodyBytes: estBody,
      };
    }
  }

  const digestMetaBytes = getDigestMetaBytes();

  const ordered = [...textFiles].sort((a, b) => {
    const aCrit = isBuildCriticalTextPath(a.path) ? 0 : isCoreEditableSourcePath(a.path) ? 1 : 2;
    const bCrit = isBuildCriticalTextPath(b.path) ? 0 : isCoreEditableSourcePath(b.path) ? 1 : 2;
    if (aCrit !== bCrit) return aCrit - bCrit;
    return a.size - b.size || a.path.localeCompare(b.path);
  });

  // Reserve worst-case digest metadata budget for potential spilled text blobs
  // before deciding how many inline entries fit in the 7.5 MiB body ceiling.
  let maxSpillMetaBytes = 0;
  for (const file of ordered) {
    maxSpillMetaBytes +=
      utf8EncodedByteLength(file.path) + jsonStringExtraEscapeBytes(file.path) + 150;
  }

  const inlinePaths = new Set<string>();
  const textBlobPaths = new Set<string>();
  let inlineJsonBytes = 0;
  let actualSpillMetaBytes = 0;

  for (const file of ordered) {
    const pathUtf8 = utf8EncodedByteLength(file.path);
    const pathEscape = jsonStringExtraEscapeBytes(file.path);
    const entryMetaBytes = pathUtf8 + pathEscape + 150;
    if (
      file.size > IMPORT_INLINE_SINGLE_TEXT_BYTES ||
      file.content === undefined ||
      inlinePaths.size >= MAX_IMPORT_INLINE_TEXT_FILES
    ) {
      textBlobPaths.add(file.path);
      actualSpillMetaBytes += entryMetaBytes;
      continue;
    }
    const entryJsonBytes = jsonInlineEntryBytes(
      pathUtf8,
      pathEscape,
      file.content,
      file.size,
    );
    const nextInline = inlineJsonBytes + entryJsonBytes;
    const remainingBudgetCheck =
      baseEnvelopeBytes +
      digestMetaBytes +
      nextInline +
      maxSpillMetaBytes;
    if (
      nextInline <= IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES &&
      remainingBudgetCheck <= IMPORT_MAX_REQUEST_BODY_BYTES
    ) {
      inlinePaths.add(file.path);
      inlineJsonBytes = nextInline;
    } else {
      textBlobPaths.add(file.path);
      actualSpillMetaBytes += entryMetaBytes;
    }
  }

  return {
    inlinePaths,
    textBlobPaths,
    inlineJsonBytes,
    estimatedRequestBodyBytes:
      baseEnvelopeBytes + digestMetaBytes + inlineJsonBytes + actualSpillMetaBytes,
  };
}

export type ReviewImportOptions = Readonly<{
  /**
   * Default `"inline-only"` keeps legacy GAP-12 refusal limits (1 MiB single,
   * 8 MiB cumulative, 2,000 text files). `"large-site"` enables Option A
   * R2 `utf8-blob` spillover up to 25 MiB/file, 256 MiB total text, and
   * 5,000 total files.
   */
  mode?: "inline-only" | "large-site";
  /** Explicit author opt-out exact normalized paths (Option B, never silent). */
  excludePaths?: ReadonlySet<string>;
  /** Explicit author opt-out directory prefixes (e.g. `"docs/reviews/"`). */
  excludePrefixes?: readonly string[];
}>;

export type ImportDirectorySummary = Readonly<{
  prefix: string;
  fileCount: number;
  textCount: number;
  binaryCount: number;
  totalBytes: number;
  textBytes: number;
  binaryBytes: number;
}>;

export function isExplicitlyExcluded(
  normalizedPath: string,
  options?: Pick<ReviewImportOptions, "excludePaths" | "excludePrefixes">,
): boolean {
  if (!options) return false;
  if (options.excludePaths?.has(normalizedPath)) return true;
  if (options.excludePrefixes?.length) {
    for (const raw of options.excludePrefixes) {
      const prefix = raw.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!prefix) continue;
      if (prefix.endsWith("/")) {
        if (normalizedPath.startsWith(prefix)) return true;
      } else if (
        normalizedPath === prefix ||
        normalizedPath.startsWith(prefix + "/")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function summarizeImportDirectoryBreakdown(
  files: readonly Readonly<{ path: string; size: number; kind?: "text" | "binary" }>[],
): ImportDirectorySummary[] {
  const map = new Map<
    string,
    { fileCount: number; textCount: number; binaryCount: number; totalBytes: number; textBytes: number; binaryBytes: number }
  >();
  for (const file of files) {
    const kind = file.kind ?? classify(file.path);
    if (!kind) continue;
    const parts = file.path.split("/");
    const prefix =
      parts.length > 2
        ? `${parts[0]}/${parts[1]}/`
        : parts.length === 2
          ? `${parts[0]}/`
          : "(root)";
    const cur = map.get(prefix) ?? {
      fileCount: 0,
      textCount: 0,
      binaryCount: 0,
      totalBytes: 0,
      textBytes: 0,
      binaryBytes: 0,
    };
    cur.fileCount += 1;
    cur.totalBytes += file.size;
    if (kind === "binary") {
      cur.binaryCount += 1;
      cur.binaryBytes += file.size;
    } else {
      cur.textCount += 1;
      cur.textBytes += file.size;
    }
    map.set(prefix, cur);
  }
  return [...map.entries()]
    .map(([prefix, v]) => ({ prefix, ...v }))
    .sort((a, b) => b.totalBytes - a.totalBytes || a.prefix.localeCompare(b.prefix));
}

export function validateImport(
  files: Sized[],
  options?: Pick<ReviewImportOptions, "mode">,
) {
  const largeSite = options?.mode === "large-site";
  const singleTextLimit = largeSite
    ? IMPORT_MAX_TEXT_BLOB_FILE_BYTES
    : textLimits.maxFileBytes;
  const totalTextLimit = largeSite
    ? IMPORT_MAX_TOTAL_TEXT_BYTES
    : textLimits.maxSaveBodyBytes;
  const maxTotalFiles = largeSite ? IMPORT_MAX_LARGE_SITE_FILES : limits.maxFiles;
  const maxTextFiles = largeSite ? IMPORT_MAX_LARGE_SITE_FILES : MAX_IMPORT_TEXT_FILES;

  if (!files.length) throw new SourceImportRefusal("No files to import");
  if (files.length > maxTotalFiles)
    throw fileCountTooLargeRefusal(
      "all",
      files.length,
      maxTotalFiles,
      files[maxTotalFiles]!.path,
      files.map((f) => f.path),
    );
  const seen = new Set<string>();
  const binaries: Sized[] = [];
  const largestTexts: Sized[] = [];
  const largestBinaries: Sized[] = [];
  let text = 0,
    textFiles = 0,
    binary = 0,
    binaryFiles = 0;
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i]!;
    const kind = classify(f.path);
    if (!kind || seen.has(f.path))
      throw new SourceImportRefusal("Invalid or repeated path: " + f.path);
    seen.add(f.path);
    if (kind === "binary") {
      // Bound each file before cumulative size so one oversized file is not
      // misreported as a total-size failure. src/ build inputs allow 64 MiB;
      // public/ static outputs stay bound to Cloudflare's 25 MiB limit.
      const fileLimit = maxBinaryFileBytesForPath(f.path);
      if (f.size > fileLimit)
        throw singleFileTooLargeRefusal(
          "binary",
          f.path,
          f.size,
          fileLimit,
        );
      binaries.push(f);
      binary += f.size;
      binaryFiles += 1;
      if (binaryFiles > limits.maxFiles) {
        const binaryPaths: string[] = [];
        for (const item of files) {
          if (classify(item.path) === "binary") binaryPaths.push(item.path);
        }
        throw fileCountTooLargeRefusal(
          "all",
          binaryPaths.length,
          limits.maxFiles,
          f.path,
          binaryPaths,
        );
      }
      trackLargest(largestBinaries, f);
      if (binary > limits.maxTotalBytes) {
        let total = binary;
        let count = binaryFiles;
        const largest = [...largestBinaries];
        for (let j = i + 1; j < files.length; j += 1) {
          const rest = files[j]!;
          if (classify(rest.path) !== "binary") continue;
          total += rest.size;
          count += 1;
          trackLargest(largest, rest);
        }
        throw totalSizeTooLargeRefusal(
          "binary",
          total,
          limits.maxTotalBytes,
          count,
          f.path,
          f.size,
          largest,
          false,
        );
      }
    } else {
      textFiles += 1;
      if (textFiles > maxTextFiles) {
        const textPaths: string[] = [];
        for (const item of files) {
          if (classify(item.path) === "text") textPaths.push(item.path);
        }
        throw fileCountTooLargeRefusal(
          "text",
          textPaths.length,
          maxTextFiles,
          f.path,
          textPaths,
        );
      }
      // D1 stores inline source; large-site mode allows R2 utf8-blob up to 25 MiB/file.
      if (f.size > singleTextLimit)
        throw singleFileTooLargeRefusal(
          "text",
          f.path,
          f.size,
          singleTextLimit,
        );
      text += f.size;
      trackLargest(largestTexts, f);
      if (text > totalTextLimit) {
        let total = text;
        let count = textFiles;
        const largest = [...largestTexts];
        for (let j = i + 1; j < files.length; j += 1) {
          const rest = files[j]!;
          if (classify(rest.path) !== "text") continue;
          total += rest.size;
          count += 1;
          trackLargest(largest, rest);
        }
        throw totalSizeTooLargeRefusal(
          "text",
          total,
          totalTextLimit,
          count,
          f.path,
          f.size,
          largest,
          false,
        );
      }
    }
  }
  const check = checkThemePublicFiles(binaries);
  if (!check.ok)
    throw new SourceImportRefusal(
      "Binary files are over the limit or have an invalid path: " +
        check.problems.map((p) => p.path || binaries.at(-1)?.path).join(", "),
    );
}

export type ImportIssue = {
  path: string;
  message: string;
  fix?: string;
  /** True when the user may explicitly opt out of importing this file (never silent). */
  excludable?: boolean;
};
export type ReadyImport = {
  files: Planned[];
  skipped: string[];
  excluded?: Sized[];
  /** Files changed in the import copy without asking. */
  fixed?: string[];
  directoryBreakdown?: ImportDirectorySummary[];
  textStoragePlan?: TextStoragePlan;
};
export type ImportProblems = {
  issues: ImportIssue[];
  skipped: string[];
  excluded?: Sized[];
  fixed?: string[];
  repair: () => Promise<ReadyImport | ImportProblems>;
};

export async function planImport(
  entries: Entry[],
  progress?: (message: string) => void,
  options?: ReviewImportOptions,
): Promise<ReadyImport> {
  const review = await reviewImport(entries, progress, options);
  if ("issues" in review)
    throw new SourceImportRefusal(
      review.issues.map((i) => i.path + " " + i.message).join("\n"),
    );
  return review;
}

// Keep the reviewed bytes for hashing and upload. Large sets use browser
// Blob storage so the entire inflated archive need not stay on the JS heap.
const MAX_IN_MEMORY_BYTES = 384 * 1024 * 1024;
function storedBinary(path: string, bytes: Uint8Array, total: number): Planned {
  if (
    total > MAX_IN_MEMORY_BYTES &&
    typeof Blob.prototype.arrayBuffer === "function"
  ) {
    const blob = new Blob([
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes),
    ]);
    return { path, size: blob.size, read: blobReader(blob) };
  }
  return { path, size: bytes.length, read: async () => bytes };
}
function storedTextBlob(path: string, bytes: Uint8Array, total: number): Planned {
  if (
    total > 32 * 1024 * 1024 &&
    typeof Blob.prototype.arrayBuffer === "function"
  ) {
    const blob = new Blob([
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes),
    ]);
    return { path, size: blob.size, read: blobReader(blob) };
  }
  return { path, size: bytes.length, read: async () => bytes };
}
function blobReader(blob: Blob) {
  return async () => new Uint8Array(await blob.arrayBuffer());
}

/** The one folder around the whole project, or "" when there is none. */
function importWrapper(entries: readonly { path: string }[]): string {
  const roots = new Set(
    entries
      .filter((e) => !e.path.startsWith("__MACOSX/") && e.path !== ".DS_Store")
      .map((e) => (e.path.includes("/") ? e.path.split("/")[0]! : "")),
  );
  const root = roots.size === 1 ? [...roots][0]! : "";
  // A wrapper can have a localized name. Never strip traversal or a local-only directory.
  // A lone src/, public/ or migrations/ is the Theme's own directory, not a
  // wrapper, unless it holds the project's package.json.
  const strip =
    root &&
    (!THEME_TOP_LEVEL_DIRECTORIES.has(root) ||
      entries.some((e) => e.path === root + "/package.json")) &&
    root !== "." &&
    root !== ".." &&
    !/[\\:\0]/.test(root) &&
    !excluded.test(root) &&
    themeSyncPathExclusion(root) !== "local-only";
  return strip ? root : "";
}

export async function reviewImport(
  entries: Entry[],
  progress?: (message: string) => void,
  options?: ReviewImportOptions,
): Promise<ReadyImport | ImportProblems> {
  function oversizedImportMessage(path: string): string {
    const fileLimit = maxBinaryFileBytesForPath(path);
    const limit = formatSizeWithBytes(fileLimit);
    return path.startsWith("src/")
      ? `Exceeds Morph's ${limit} source import limit. Cloudflare checks the built output separately. Excluding source files may invalidate build integrity checks.`
      : `Exceeds Cloudflare's ${limit} static asset limit. Optimize/resize this image, serve it from R2, or explicitly exclude it from this import if it is an unused archive file.`;
  }
  const largeSite = options?.mode === "large-site";
  const singleTextLimit = largeSite
    ? IMPORT_MAX_TEXT_BLOB_FILE_BYTES
    : textLimits.maxFileBytes;
  const totalTextLimit = largeSite
    ? IMPORT_MAX_TOTAL_TEXT_BYTES
    : textLimits.maxSaveBodyBytes;
  const maxTotalFiles = largeSite ? IMPORT_MAX_LARGE_SITE_FILES : limits.maxFiles;
  const maxTextFiles = largeSite ? IMPORT_MAX_LARGE_SITE_FILES : MAX_IMPORT_TEXT_FILES;
  const hasExplicitExclusions = Boolean(
    options?.excludePaths?.size || options?.excludePrefixes?.length,
  );
  const skipped: string[] = [];
  const excludedItems: Sized[] = [];
  const files: Planned[] = [];
  const nulPreservedPaths = new Set<string>();
  const textEntriesForPlan: Array<{ path: string; size: number; content?: string }> = [];
  const otherPathsForPlan: string[] = [];
  const root = importWrapper(entries);
  let textBytes = 0,
    textCount = 0,
    binaryBytes = 0,
    binaryCount = 0,
    count = 0;
  const seen = new Set<string>();
  const largestTexts: Sized[] = [];
  const largestBinaries: Sized[] = [];
  const issues: ImportIssue[] = [];
  const fixed: string[] = [];
  const repairs: Array<{
    kind: "binary" | "text";
    issue: ImportIssue;
    index: number;
    size: number;
    action: SafeImportFix;
  }> = [];
  const normalizeEntryPath = (rawPath: string) =>
    root && rawPath.startsWith(root + "/")
      ? rawPath.slice(root.length + 1)
      : rawPath;
  const collectUniquePaths = (filterKind: "all" | "text"): string[] => {
    const unique = new Set<string>();
    const paths: string[] = [];
    for (const candidate of entries) {
      const candidatePath = normalizeEntryPath(candidate.path);
      const candidateKind = classify(candidatePath);
      if (!candidateKind) continue;
      if (hasExplicitExclusions && isExplicitlyExcluded(candidatePath, options))
        continue;
      if (filterKind === "text" && candidateKind !== "text") continue;
      const candidateKey =
        candidateKind === "binary"
          ? candidatePath.toLowerCase()
          : candidatePath;
      if (unique.has(candidateKey)) continue;
      unique.add(candidateKey);
      paths.push(candidatePath);
    }
    return paths;
  };
  for (const [index, entry] of entries.entries()) {
    const path = normalizeEntryPath(entry.path);
    const kind = classify(path);
    if (!kind) {
      skipped.push(entry.path);
      continue;
    }
    if (hasExplicitExclusions && isExplicitlyExcluded(path, options)) {
      excludedItems.push({ path, size: 0 });
      continue;
    }
    const key = kind === "binary" ? path.toLowerCase() : path;
    if (seen.has(key)) {
      issues.push({
        path,
        message: "Repeated or conflicting path. Rename one file.",
      });
      continue;
    }
    if (count + 1 > maxTotalFiles) {
      const allPaths = collectUniquePaths("all");
      throw fileCountTooLargeRefusal(
        "all",
        allPaths.length,
        maxTotalFiles,
        path,
        allPaths,
      );
    }
    if (kind === "text" && textCount + 1 > maxTextFiles) {
      const textPaths = collectUniquePaths("text");
      throw fileCountTooLargeRefusal(
        "text",
        textPaths.length,
        maxTextFiles,
        path,
        textPaths,
      );
    }
    seen.add(key);
    count += 1;
    progress?.(
      "Checking " + (index + 1) + " / " + entries.length + " · " + path,
    );
    let bytes: Uint8Array;
    try {
      bytes = await entry.read();
    } catch (error) {
      if (largeSite && error instanceof OversizedZipEntryError) {
        issues.push({
          path,
          message: oversizedImportMessage(path),
          excludable: true,
        });
        continue;
      }
      throw error;
    }
    const size = bytes.length;
    if (kind === "binary") {
      const binaryMaxBytes = maxBinaryFileBytesForPath(path);
      if (size > binaryMaxBytes) {
        if (largeSite) {
          issues.push({
            path,
            message: oversizedImportMessage(path),
            excludable: true,
          });
          continue;
        }
        throw singleFileTooLargeRefusal(
          "binary",
          path,
          size,
          binaryMaxBytes,
        );
      }
      if (binaryCount + 1 > limits.maxFiles) {
        const binaryPaths = collectUniquePaths("all").filter(
          (candidate) => classify(candidate) === "binary",
        );
        throw fileCountTooLargeRefusal(
          "all",
          binaryPaths.length,
          limits.maxFiles,
          path,
          binaryPaths,
        );
      }
      binaryBytes += size;
      binaryCount += 1;
      trackLargest(largestBinaries, { path, size });
      if (binaryBytes > limits.maxTotalBytes)
        throw totalSizeTooLargeRefusal(
          "binary",
          binaryBytes,
          limits.maxTotalBytes,
          binaryCount,
          path,
          size,
          largestBinaries,
          true,
        );
      const check = checkThemePublicBytes(path, bytes);
      if (!check.ok) {
        const action = safeImportFix(path, bytes);
        if (action?.unasked) {
          // Only a declaration goes, so what was counted above still holds.
          files[count - 1] = storedBinary(path, action.unasked, binaryBytes);
          if (largeSite) otherPathsForPlan.push(path);
          fixed.push(path);
          continue;
        }
        const issue = { path, message: check.message, fix: action?.label };
        issues.push(issue);
        if (action)
          repairs.push({ kind: "binary", issue, index: count - 1, size, action });
        continue;
      }
      files[count - 1] = storedBinary(path, bytes, binaryBytes);
      if (largeSite) otherPathsForPlan.push(path);
    } else {
      textCount += 1;
      if (size > singleTextLimit)
        throw singleFileTooLargeRefusal(
          "text",
          path,
          size,
          singleTextLimit,
        );
      textBytes += size;
      trackLargest(largestTexts, { path, size });
      if (textBytes > totalTextLimit)
        throw totalSizeTooLargeRefusal(
          "text",
          textBytes,
          totalTextLimit,
          textCount,
          path,
          size,
          largestTexts,
          true,
        );
      let content: string;
      try {
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        issues.push({
          path,
          message:
            "A UTF-8 text file is required. Save as UTF-8 without null bytes.",
        });
        continue;
      }
      if (content.includes("\0")) {
        // Preserve legitimate UTF-8 source files with sparse literal NUL bytes
        // verbatim in R2 (`encoding = "utf8-blob"`) so upstream SHA-256 checks
        // never break. Refuse binaries or control-byte-heavy payloads.
        const losslessCheck = validateLosslessUtf8SourceBytes(bytes, path);
        if (losslessCheck.ok) {
          nulPreservedPaths.add(path);
          files[count - 1] = storedTextBlob(path, bytes, textBytes);
          textEntriesForPlan.push({ path, size });
          continue;
        }
        const lines = findNullByteLines(content);
        const action = safeTextImportFix(path, content);
        const lineText =
          lines.length <= 6
            ? lines.join(", ")
            : `${lines.slice(0, 6).join(", ")} (+${lines.length - 6} more)`;
        const issue: ImportIssue = {
          path,
          message: `Contains literal NUL byte(s) at ${lines.length === 1 ? "line" : "lines"} ${lineText}; ${losslessCheck.reason}`,
          fix: action?.label,
        };
        issues.push(issue);
        if (action) {
          repairs.push({ kind: "text", issue, index: count - 1, size, action });
        }
        continue;
      }
      // In large-site mode, files > 1 MiB stay as byte readers so large JSON
      // blobs need not stay duplicated as UTF-16 strings on the JS heap.
      if (largeSite && size > IMPORT_INLINE_SINGLE_TEXT_BYTES) {
        files[count - 1] = storedTextBlob(path, bytes, textBytes);
        textEntriesForPlan.push({ path, size });
      } else {
        files[count - 1] = { path, size, content };
        if (largeSite) textEntriesForPlan.push({ path, size, content });
      }
    }
  }
  if (!count)
    throw new SourceImportRefusal(
      "No files to import; skipped " + skipped.length + " files",
    );
  const buildReady = (): ReadyImport => {
    const ready: ReadyImport = {
      files,
      skipped,
      ...(hasExplicitExclusions ? { excluded: excludedItems } : {}),
      ...(fixed.length > 0 ? { fixed } : {}),
    };
    if (largeSite || nulPreservedPaths.size > 0) {
      const storagePlan = planTextStorageSplit(
        textEntriesForPlan,
        otherPathsForPlan,
      );
      if (nulPreservedPaths.size > 0) {
        const inlinePaths = new Set(storagePlan.inlinePaths);
        const textBlobPaths = new Set(storagePlan.textBlobPaths);
        for (const p of nulPreservedPaths) {
          inlinePaths.delete(p);
          textBlobPaths.add(p);
        }
        ready.textStoragePlan = {
          ...storagePlan,
          inlinePaths,
          textBlobPaths,
          nulPreservedPaths,
        };
      } else {
        ready.textStoragePlan = storagePlan;
      }
      if (
        largeSite &&
        (ready.textStoragePlan.textBlobPaths.size > 0 || hasExplicitExclusions)
      ) {
        const textPathSet = new Set<string>();
        for (const t of textEntriesForPlan) textPathSet.add(t.path);
        const breakdownItems: Array<{
          path: string;
          size: number;
          kind: "text" | "binary";
        }> = [];
        for (const f of files) {
          if (!f) continue;
          breakdownItems.push({
            path: f.path,
            size: f.size,
            kind: textPathSet.has(f.path) ? "text" : "binary",
          });
        }
        ready.directoryBreakdown =
          summarizeImportDirectoryBreakdown(breakdownItems);
      }
    }
    return ready;
  };
  if (!issues.length) return buildReady();
  async function repair(): Promise<ImportProblems | ReadyImport> {
    const remaining = issues.filter((i) => !i.fix);
    for (const { kind: repairKind, issue, index, size, action } of repairs) {
      const { path } = issue;
      try {
        const bytes = await action.apply();
        if (repairKind === "text") {
          const nextSize = textBytes - size + bytes.length;
          if (bytes.length > singleTextLimit || nextSize > totalTextLimit) {
            throw Error("Size limit");
          }
          const decoded = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes);
          if (decoded.includes("\0")) {
            remaining.push({
              path,
              message: "The repaired text file still contains a NUL byte.",
            });
            continue;
          }
          textBytes = nextSize;
          if (largeSite && bytes.length > IMPORT_INLINE_SINGLE_TEXT_BYTES) {
            files[index] = storedTextBlob(path, bytes, textBytes);
            textEntriesForPlan.push({ path, size: bytes.length });
          } else {
            files[index] = { path, size: bytes.length, content: decoded };
            if (largeSite) {
              textEntriesForPlan.push({
                path,
                size: bytes.length,
                content: decoded,
              });
            }
          }
          continue;
        }
        const nextSize = binaryBytes - size + bytes.length;
        const binaryMaxBytes = maxBinaryFileBytesForPath(path);
        if (
          bytes.length > binaryMaxBytes ||
          nextSize > limits.maxTotalBytes
        )
          throw Error("Size limit");
        const check = checkThemePublicBytes(path, bytes);
        if (!check.ok) {
          remaining.push({ path, message: check.message });
          continue;
        }
        binaryBytes = nextSize;
        files[index] = storedBinary(path, bytes, binaryBytes);
      } catch {
        remaining.push({
          path,
          message:
            repairKind === "text"
              ? "Could not safely repair this text file. Save as UTF-8 without null bytes and choose the ZIP again."
              : "Could not safely convert this image. Export a valid PNG under 25 MiB and choose the ZIP again.",
        });
      }
    }
    if (!remaining.length) return buildReady();
    const blocked: ImportProblems = {
      issues: remaining,
      skipped,
      ...(hasExplicitExclusions ? { excluded: excludedItems } : {}),
      repair: async () => blocked,
    };
    return blocked;
  }
  let result: Promise<ReadyImport | ImportProblems> | undefined;
  return {
    issues,
    skipped,
    ...(hasExplicitExclusions ? { excluded: excludedItems } : {}),
    ...(fixed.length > 0 ? { fixed } : {}),
    repair: () => (result ??= repair()),
  };
}

// JSZip exposes internalStream in its public API but omits it on JSZipObject's TS declaration.
// Bound inflated output even when the archive lies about its original size.
function inflate(
  file: JSZip.JSZipObject,
  path: string,
  maxBytes: number = limits.maxFileBytes,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const stream = (
      file as JSZip.JSZipObject & {
        internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
      }
    ).internalStream("uint8array");
    stream
      .on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          stream.pause();
          reject(new OversizedZipEntryError(path, maxBytes));
          return;
        }
        chunks.push(chunk);
      })
      .on("error", () =>
        reject(new SourceImportRefusal("Could not unzip: " + path)),
      )
      .on("end", () => {
        if (chunks.length === 1) {
          resolve(chunks[0]!);
          return;
        }
        const result = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          result.set(chunk, offset);
          offset += chunk.length;
        }
        resolve(result);
      })
      .resume();
  });
}
export function folderEntries(
  files: Iterable<FolderImportFile>,
): ImportEntry[] {
  const entries: ImportEntry[] = [];
  for (const file of files) {
    const raw = (file.webkitRelativePath || file.name)
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/|\/)+/, "");
    entries.push({
      path: raw,
      read: async () => new Uint8Array(await file.arrayBuffer()),
    });
  }
  return entries;
}

export async function zipEntries(data: ArrayBuffer) {
  const zip = await (await import("jszip")).default.loadAsync(data);
  return Object.values(zip.files)
    .filter((f) => !f.dir)
    .map((f) => {
      const path = f.unsafeOriginalName ?? f.name;
      // Single-pass zero-regex fast check; reviewImport/validateImport enforce
      // exact normalized maxBinaryFileBytesForPath(path) (so public/ stays 25 MiB).
      const maxBytes =
        path.startsWith("src/") ||
        path.includes("/src/") ||
        path.startsWith("assets/audio/") ||
        path.includes("/assets/audio/")
          ? THEME_SOURCE_ASSET_LIMITS.maxFileBytes
          : limits.maxFileBytes;
      return { path, read: () => inflate(f, path, maxBytes) };
    });
}

/** What an import may be; the first is what a Theme that records none is. */
export type ImportFramework = "tanstack-start" | "astro";

/**
 * The framework the files are written in. For a site that has not chosen one
 * yet; a Theme that has is checked with `checkImportFramework`.
 */
export function detectImportFramework(
  files: readonly { path: string; content?: string }[],
): ImportFramework {
  if (hasAstroConfig(files)) return "astro";
  const start = deriveThemeSourceRouterFramework(files);
  if (start) return start;
  throw new SourceImportRefusal(
    `${describeOtherProject(files)} Morph supports Astro and TanStack Start sites.`,
  );
}

/** By a dependency only that framework has; the first match names it. */
const OTHER_FRAMEWORKS: readonly (readonly [string, string])[] = [
  ["next", "Next.js"],
  ["nuxt", "Nuxt"],
  ["@sveltejs/kit", "SvelteKit"],
  ["gatsby", "Gatsby"],
  ["@remix-run/react", "Remix"],
  ["@react-router/dev", "React Router"],
  ["@solidjs/start", "SolidStart"],
  ["@tanstack/solid-start", "TanStack Start for Solid"],
  ["@angular/core", "Angular"],
  ["@builder.io/qwik", "Qwik"],
  ["vitepress", "VitePress"],
  ["@docusaurus/core", "Docusaurus"],
  ["@11ty/eleventy", "Eleventy"],
  ["react-scripts", "Create React App"],
];

/** Why files that are neither framework were refused, in one sentence. */
function describeOtherProject(
  files: readonly { path: string; content?: string }[],
): string {
  const manifest = files.find((file) => file.path === "package.json");
  let dependencies: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(manifest?.content ?? "{}") as {
      dependencies?: object;
      devDependencies?: object;
    } | null;
    dependencies = { ...parsed?.dependencies, ...parsed?.devDependencies };
  } catch {
    // Unreadable: named by its files below.
  }
  const other = OTHER_FRAMEWORKS.find(([name]) =>
    Object.hasOwn(dependencies, name),
  );
  if (other) return `This is a project in another framework: ${other[1]}.`;
  if (Object.hasOwn(dependencies, "astro")) {
    return "This Astro project has no astro.config file at its top.";
  }
  if (Object.hasOwn(dependencies, "@tanstack/react-start")) {
    return "This TanStack Start project needs src/router.tsx, src/routes/__root.tsx and @tanstack/react-router.";
  }
  const inside = files
    .map(
      ({ path }) =>
        /^(.+)\/(?:astro\.config\.(?:mjs|js|ts|mts)|src\/routes\/__root\.tsx)$/.exec(
          path,
        )?.[1],
    )
    .find((folder) => folder);
  if (inside) return `The site is in the folder ${inside}. Choose that folder.`;
  return manifest
    ? "This project is not an Astro or a TanStack Start site."
    : "These files are not a website project: there is no package.json.";
}

/**
 * Refuses files that are not a site Morph can run, from their names and
 * `package.json` alone: before each file is read, and before any other finding
 * about files that would be refused anyway.
 */
export async function checkImportProject(entries: readonly ImportEntry[]) {
  const wrapper = importWrapper(entries);
  const files = await Promise.all(
    entries
      .map((entry) => ({
        entry,
        path: wrapper ? entry.path.slice(wrapper.length + 1) : entry.path,
      }))
      .filter(({ path }) => !path.split("/").some((part) => excluded.test(part)))
      .map(async ({ entry, path }) =>
        path === "package.json"
          ? { path, content: new TextDecoder().decode(await entry.read()) }
          : { path },
      ),
  );
  detectImportFramework(files);
}

export function checkImportFramework(
  framework: string | null | undefined,
  files: readonly { path: string; content?: string }[],
) {
  const target = framework ?? "tanstack-start";
  if (hasAstroConfig(files) && target !== "astro")
    throw new SourceImportRefusal(
      "The files include astro.config. Import them into an Astro Theme",
    );
  if (deriveThemeSourceRouterFramework(files) && target !== "tanstack-start")
    throw new SourceImportRefusal(
      "The files include Start routes. Import them into a TanStack Start Theme",
    );
}
