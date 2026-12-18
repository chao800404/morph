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
    themeSyncPathExclusion(path) === "local-only" ||
    !safeThemeFilePathSchema.safeParse(path).success ||
    path.split("/").some((p) => excluded.test(p))
  );
}
export function classify(path: string) {
  const exclusion = themeSyncPathExclusion(path);
  if (unsafe(path) || (exclusion && exclusion !== "binary-directory"))
    return null;
  if (checkThemeBinaryPath(path).ok) return "binary";
  // A src/ SVG is text, as sync and the editor carry it (themeTextFilePathSchema).
  // A compressed SVG is neither text nor a src/ binary: the plan lists it as skipped.
  if (
    path.startsWith("public/") ||
    /^src\/.*\.(svgz|png|jpe?g|webp|gif|avif|woff2?)$/i.test(path)
  )
    return null;
  return "text";
}

/** Directories a Theme holds at its root; a zip of only one of them is not a wrapper. */
const THEME_TOP_LEVEL_DIRECTORIES: ReadonlySet<string> = new Set([
  "src",
  "public",
  "migrations",
]);

type Entry = { path: string; read: () => Promise<Uint8Array> };
type Sized = { path: string; size: number };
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
      throw Error(
        "工作區仍有舊版 " +
          path +
          "，匯入會刪除它。請先執行佈景主題資訊清單遷移，再匯入原始碼",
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
  if (!files.length) throw Error("沒有可匯入的檔案");
  if (files.length > limits.maxFiles)
    throw Error("超過 5000 個檔案：" + files[limits.maxFiles]!.path);
  const seen = new Set<string>();
  const binaries: Sized[] = [];
  let text = 0,
    textFiles = 0,
    binary = 0;
  for (const f of files) {
    const kind = classify(f.path);
    if (!kind || seen.has(f.path)) throw Error("路徑無效或重複：" + f.path);
    seen.add(f.path);
    if (kind === "binary") {
      binaries.push(f);
      binary += f.size;
      if (binary > limits.maxTotalBytes)
        throw Error("二進位檔案總量超過 1 GiB：" + f.path);
    } else {
      text += f.size;
      textFiles += 1;
      if (textFiles > MAX_IMPORT_TEXT_FILES)
        throw Error("超過 " + MAX_IMPORT_TEXT_FILES + " 個文字檔：" + f.path);
    }
    // D1 stores source inline. Bound each row and the complete text payload.
    if (
      f.size >
        (kind === "text" ? textLimits.maxFileBytes : limits.maxFileBytes) ||
      text > textLimits.maxSaveBodyBytes
    )
      throw Error("檔案或文字總量超過限制：" + f.path);
  }
  const check = checkThemePublicFiles(binaries);
  if (!check.ok)
    throw Error(
      "二進位檔案超過限制或路徑無效：" +
        check.problems.map((p) => p.path || binaries.at(-1)?.path).join("、"),
    );
}

export async function planImport(
  entries: Entry[],
  progress?: (message: string) => void,
) {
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
  let textBytes = 0;
  for (const [index, entry] of entries.entries()) {
    const path =
      strip && entry.path.startsWith(root + "/")
        ? entry.path.slice(root.length + 1)
        : entry.path;
    const kind = classify(path);
    if (!kind) {
      skipped.push(entry.path);
      continue;
    }
    progress?.("檢查 " + (index + 1) + " / " + entries.length + "　" + path);
    const bytes = await entry.read();
    const size = bytes.length;
    if (kind === "binary") {
      const check = checkThemePublicBytes(path, bytes);
      if (!check.ok)
        throw Error("檔案格式或大小不符：" + path + " " + check.message);
      files.push({ path, size, read: entry.read });
    } else {
      textBytes += size;
      if (
        textBytes > textLimits.maxSaveBodyBytes ||
        size > textLimits.maxFileBytes
      )
        throw Error("文字檔超過容量：" + path);
      try {
        const content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
        if (content.includes("\0")) throw Error();
        files.push({ path, size, content });
      } catch {
        throw Error("需要 UTF-8 文字檔：" + path);
      }
    }
    if (files.length > limits.maxFiles)
      throw Error("超過 5000 個檔案：" + path);
  }
  if (!files.length)
    throw Error("沒有可匯入的檔案，已略過 " + skipped.length + " 個檔案");
  validateImport(files);
  return { files, skipped };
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
          reject(Error("檔案超過 25 MiB：" + path));
          return;
        }
        chunks.push(chunk);
      })
      .on("error", () => reject(Error("解壓失敗：" + path)))
      .on("end", () => {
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
    throw Error("檔案包含 astro.config，請在 Astro 佈景主題匯入");
  if (deriveThemeSourceRouterFramework(files) && target !== "tanstack-start")
    throw Error("檔案包含 Start 路由，請在 TanStack Start 佈景主題匯入");
}
