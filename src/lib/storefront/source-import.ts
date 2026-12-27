import { safeImportFix, type SafeImportFix } from "./source-import-repair";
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
  THEME_PUBLIC_LIMITS as limits,
} from "./theme-public-files";
import { checkThemePublicBytes } from "./theme-public-bytes";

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
/**
 * @internal Test/benchmark helper input shape for folder-like `FileList` items.
 * Morph's product UI currently exposes only ZIP import (`EditorSourceImport`
 * accepts `.zip` only); no product folder-import entrypoint exists.
 */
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
export const MAX_IMPORT_TEXT_FILES = 2000;

export function validateImport(files: Sized[]) {
  if (!files.length) throw new SourceImportRefusal("No files to import");
  if (files.length > limits.maxFiles)
    throw fileCountTooLargeRefusal(
      "all",
      files.length,
      limits.maxFiles,
      files[limits.maxFiles]!.path,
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
      // misreported as a total-size failure.
      if (f.size > limits.maxFileBytes)
        throw singleFileTooLargeRefusal(
          "binary",
          f.path,
          f.size,
          limits.maxFileBytes,
        );
      binaries.push(f);
      binary += f.size;
      binaryFiles += 1;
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
      if (textFiles > MAX_IMPORT_TEXT_FILES) {
        const textPaths: string[] = [];
        for (const item of files) {
          if (classify(item.path) === "text") textPaths.push(item.path);
        }
        throw fileCountTooLargeRefusal(
          "text",
          textPaths.length,
          MAX_IMPORT_TEXT_FILES,
          f.path,
          textPaths,
        );
      }
      // D1 stores source inline. Bound each row before the complete text payload.
      if (f.size > textLimits.maxFileBytes)
        throw singleFileTooLargeRefusal(
          "text",
          f.path,
          f.size,
          textLimits.maxFileBytes,
        );
      text += f.size;
      trackLargest(largestTexts, f);
      if (text > textLimits.maxSaveBodyBytes) {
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
          textLimits.maxSaveBodyBytes,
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

export type ImportIssue = { path: string; message: string; fix?: string };
export type ReadyImport = { files: Planned[]; skipped: string[] };
export type ImportProblems = {
  issues: ImportIssue[];
  skipped: string[];
  repair: () => Promise<ReadyImport | ImportProblems>;
};

export async function planImport(
  entries: Entry[],
  progress?: (message: string) => void,
): Promise<ReadyImport> {
  const review = await reviewImport(entries, progress);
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
function blobReader(blob: Blob) {
  return async () => new Uint8Array(await blob.arrayBuffer());
}

export async function reviewImport(
  entries: Entry[],
  progress?: (message: string) => void,
): Promise<ReadyImport | ImportProblems> {
  const skipped: string[] = [];
  const files: Planned[] = [];
  const roots = new Set(
    entries
      .filter((e) => !e.path.startsWith("__MACOSX/") && e.path !== ".DS_Store")
      .map((e) => (e.path.includes("/") ? e.path.split("/")[0] : "")),
  );
  const root = roots.size === 1 ? [...roots][0] : "";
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
  let textBytes = 0,
    textCount = 0,
    binaryBytes = 0,
    binaryCount = 0,
    count = 0;
  const seen = new Set<string>();
  const largestTexts: Sized[] = [];
  const largestBinaries: Sized[] = [];
  const issues: ImportIssue[] = [];
  const repairs: Array<{
    issue: ImportIssue;
    index: number;
    size: number;
    action: SafeImportFix;
  }> = [];
  const normalizeEntryPath = (rawPath: string) =>
    strip && rawPath.startsWith(root + "/")
      ? rawPath.slice(root.length + 1)
      : rawPath;
  const collectUniquePaths = (filterKind: "all" | "text"): string[] => {
    const unique = new Set<string>();
    const paths: string[] = [];
    for (const candidate of entries) {
      const candidatePath = normalizeEntryPath(candidate.path);
      const candidateKind = classify(candidatePath);
      if (!candidateKind) continue;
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
    const key = kind === "binary" ? path.toLowerCase() : path;
    if (seen.has(key)) {
      issues.push({
        path,
        message: "Repeated or conflicting path. Rename one file.",
      });
      continue;
    }
    if (count + 1 > limits.maxFiles) {
      const allPaths = collectUniquePaths("all");
      throw fileCountTooLargeRefusal(
        "all",
        allPaths.length,
        limits.maxFiles,
        path,
        allPaths,
      );
    }
    if (kind === "text" && textCount + 1 > MAX_IMPORT_TEXT_FILES) {
      const textPaths = collectUniquePaths("text");
      throw fileCountTooLargeRefusal(
        "text",
        textPaths.length,
        MAX_IMPORT_TEXT_FILES,
        path,
        textPaths,
      );
    }
    seen.add(key);
    count += 1;
    progress?.(
      "Checking " + (index + 1) + " / " + entries.length + " · " + path,
    );
    const bytes = await entry.read();
    const size = bytes.length;
    if (kind === "binary") {
      if (size > limits.maxFileBytes)
        throw singleFileTooLargeRefusal(
          "binary",
          path,
          size,
          limits.maxFileBytes,
        );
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
        const issue = { path, message: check.message, fix: action?.label };
        issues.push(issue);
        if (action) repairs.push({ issue, index: count - 1, size, action });
        continue;
      }
      files[count - 1] = storedBinary(path, bytes, binaryBytes);
    } else {
      textCount += 1;
      if (size > textLimits.maxFileBytes)
        throw singleFileTooLargeRefusal(
          "text",
          path,
          size,
          textLimits.maxFileBytes,
        );
      textBytes += size;
      trackLargest(largestTexts, { path, size });
      if (textBytes > textLimits.maxSaveBodyBytes)
        throw totalSizeTooLargeRefusal(
          "text",
          textBytes,
          textLimits.maxSaveBodyBytes,
          textCount,
          path,
          size,
          largestTexts,
          true,
        );
      try {
        const content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
        if (content.includes("\0")) throw new SourceImportRefusal();
        files[count - 1] = { path, size, content };
      } catch {
        issues.push({
          path,
          message:
            "A UTF-8 text file is required. Save as UTF-8 without null bytes.",
        });
      }
    }
  }
  if (!count)
    throw new SourceImportRefusal(
      "No files to import; skipped " + skipped.length + " files",
    );
  if (!issues.length) return { files, skipped };
  const ready = { files, skipped };
  async function repair(): Promise<ImportProblems | ReadyImport> {
    const remaining = issues.filter((i) => !i.fix);
    for (const { issue, index, size, action } of repairs) {
      const { path } = issue;
      try {
        const bytes = await action.apply();
        const nextSize = binaryBytes - size + bytes.length;
        if (
          bytes.length > limits.maxFileBytes ||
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
            "Could not safely convert this image. Export a valid PNG under 25 MiB and choose the ZIP again.",
        });
      }
    }
    if (!remaining.length) return ready;
    const blocked: ImportProblems = {
      issues: remaining,
      skipped,
      repair: async () => blocked,
    };
    return blocked;
  }
  let result: Promise<ReadyImport | ImportProblems> | undefined;
  return { issues, skipped, repair: () => (result ??= repair()) };
}

// JSZip exposes internalStream in its public API but omits it on JSZipObject's TS declaration.
// Bound inflated output even when the archive lies about its original size.
function inflate(file: JSZip.JSZipObject, path: string): Promise<Uint8Array> {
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
        if (size > limits.maxFileBytes) {
          stream.pause();
          reject(
            new SourceImportRefusal(
              `Single file exceeds the ${formatSizeWithBytes(limits.maxFileBytes)} limit while unzipping: ${path}`,
            ),
          );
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
/**
 * @internal Test/benchmark helper for folder-like `FileList` inputs.
 * Morph's product UI currently exposes only ZIP import (`EditorSourceImport`
 * accepts `.zip` only); this helper has no product caller.
 */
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
      return { path, read: () => inflate(f, path) };
    });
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
