import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import { AuthFailure } from "@/lib/auth/auth-failure";
import {
  EditorWritePaused,
  refusalOfThemeBinaryWrite,
} from "@/lib/storefront/editor/editor-write-gate";
import { useState } from "react";
import { FileArchive } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  getActiveEditorWriter,
  EDITOR_WRITER_HEADER,
} from "@/lib/auth/editor-writer";
import {
  classify,
  folderEntries,
  reviewImport,
  type ImportDirectorySummary,
  type ImportEntry,
  type ImportProblems,
  type ReadyImport,
  zipEntries,
  checkImportFramework,
  checkImportProject,
  detectImportFramework,
  type ImportFramework,
  refuseLegacyManifestReplace,
} from "@/lib/storefront/source-import";
import {
  chooseImportTransportMode,
  D1_SAFE_MANIFEST_MAX_BYTES,
  packStagedImportBatches,
  STAGED_BATCH_MAX_FILES,
  STAGED_BATCH_STREAM_FILE_THRESHOLD_BYTES,
  type ImportTransportDecision,
  type PackableStagedImportItem,
} from "@/lib/storefront/source-import-client-plan";
import {
  checkStagedImportCommitStatus,
  importStagedThemeSource,
  importThemeSource,
  readImportTarget,
} from "@/server/storefront/source-import.serverFn";
import { setThemeFramework } from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import { hasStaticBuildTimeExternalAssetDemand } from "@/lib/storefront/external-assets/external-asset-static-plan";
import { CLOUDFLARE_SETUP_IMPORT_FLAG_PREFIX } from "./editor-cloudflare-setup-dialog";
import { EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX } from "./editor-external-assets-dialog";
import { THEME_BINARY_FILE_ENDPOINT } from "../-queries/theme-binary-files";

type Plan = ReadyImport & {
  fingerprint: string;
  generation: number;
  removed: string[];
  replaced: string[];
  transport: ImportTransportDecision;
  /** Set when the import finds out the site's framework by itself. */
  detected?: ImportFramework;
  /** Whether the Theme is still to be recorded as Astro. */
  recordAstro?: boolean;
  /** Why a preview and a build would refuse its packages. */
  packageRefusal?: string | null;
};

type StagedSessionState = {
  fingerprint: string;
  sessionId: string;
  expectedSourceGeneration: number;
  totalBatches: number;
  completedBatches: Record<string, string>; // batchId -> receiptDigest
  failedBatch?: { batchId: string; index: number; message: string };
  streamedDigests: Set<string>;
};

const MISSING_CHECK_CHUNK = 5000;

async function postBinary(
  query: Record<string, string>,
  contentType: string,
  body: BodyInit,
  what: string,
): Promise<unknown> {
  const writer = getActiveEditorWriter();
  const res = await fetch(
    THEME_BINARY_FILE_ENDPOINT + "?" + new URLSearchParams(query),
    {
      method: "POST",
      headers: {
        "content-type": contentType,
        ...(writer ? { [EDITOR_WRITER_HEADER]: writer } : {}),
      },
      body,
    },
  );
  if (!res.ok) {
    const failure = (await res.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    const refusal = refusalOfThemeBinaryWrite({
      ok: false,
      status: res.status,
      error: failure?.error,
    });
    if (refusal) throw new AuthFailure(refusal, "Cannot upload: " + what);
    throw Error(failure?.message || "Upload failed: " + what);
  }
  return ((await res.json()) as { data?: unknown }).data;
}

async function stageBlob(
  op: "stage-import" | "stage-text",
  path: string,
  bytes: Uint8Array,
): Promise<string> {
  // Always called after op=missing confirmed the server lacks this digest, so
  // checked=1 skips the redundant per-file HEAD (putImmutable still uses onlyIf).
  const data = (await postBinary(
    { op, path, checked: "1" },
    "application/octet-stream",
    new Uint8Array(bytes),
    path,
  )) as { digest?: string } | undefined;
  if (!data?.digest) throw Error("Could not confirm the upload: " + path);
  return data.digest;
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes.toLocaleString()} bytes`;
}

function planFingerprintOf(plan: ReadyImport, generation: number): string {
  const items = plan.files
    .map((f) => `${f.path}:${f.size}`)
    .sort()
    .join("|");
  return `${generation}:${plan.files.length}:${items.length}:${items.slice(0, 200)}:${items.slice(-200)}`;
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        await worker(items[index]!, index);
      }
    }),
  );
}

/**
 * Which of these digests the server holds no bytes for (`op=missing`), chunked
 * under the server's 6,000-digest request ceiling.
 */
async function missingDigests(
  scope: { storefrontId: string; themeId: string },
  digests: string[],
): Promise<Set<string>> {
  const unique = [...new Set(digests)];
  const missing = new Set<string>();
  for (let i = 0; i < unique.length; i += MISSING_CHECK_CHUNK) {
    const chunk = unique.slice(i, i + MISSING_CHECK_CHUNK);
    const data = (await sendEditorWrite(scope, "theme", () =>
      postBinary(
        { op: "missing" },
        "application/json",
        JSON.stringify({ digests: chunk }),
        "Checking files already uploaded",
      ),
    )) as { missing?: unknown } | undefined;
    if (!Array.isArray(data?.missing)) {
      throw Error("Could not check the files already uploaded");
    }
    for (const d of data.missing as string[]) missing.add(d);
  }
  return missing;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function isAuthOrPauseError(error: unknown): boolean {
  return error instanceof AuthFailure || error instanceof EditorWritePaused;
}

/** The framework the files are in, once the Theme is known to take it. */
async function detectForTheme(
  scope: { storefrontId: string; themeId: string },
  files: ReadyImport["files"],
): Promise<Pick<Plan, "detected" | "recordAstro" | "packageRefusal">> {
  const detected = detectImportFramework(files);
  const target = await readImportTarget({ data: scope });
  if (!target.success) throw Error(target.message);
  const { framework, astroAvailable, ownStartPackages } = target.data;
  // Recorded one way only, so what is recorded decides.
  if (framework !== null) checkImportFramework(framework, files);
  else if (detected === "astro" && !astroAvailable) {
    throw Error("Astro sites are not available on this deployment yet");
  }
  // Only here: it brings every lockfile reader with it. It is advice, so when
  // it cannot be given the files still go on.
  const packageRefusal = await import("@/lib/storefront/import-package-check")
    .then((check) =>
      check.importPackageRefusal(files, detected, ownStartPackages),
    )
    .catch((error: unknown) => {
      console.error("The site's packages could not be checked:", error);
      return null;
    });
  return {
    detected,
    recordAstro: detected === "astro" && framework === null,
    packageRefusal,
  };
}

/**
 * Reviews and imports a site's source: a dry run in the browser, then an
 * upload that resumes and commits once. The editor and the setup guide draw
 * their own controls around it.
 */
export function useSourceImport({
  storefrontId,
  themeId,
  disabled,
  framework,
  detectFramework = false,
  onImported = () => window.location.reload(),
}: {
  storefrontId: string;
  themeId: string;
  disabled: boolean;
  framework?: string | null;
  /** For a site with no framework yet: it becomes what the files are. */
  detectFramework?: boolean;
  onImported?: (result: {
    fileCount: number;
    framework?: ImportFramework;
  }) => void;
}) {
  const [rawEntries, setRawEntries] = useState<ImportEntry[]>();
  const [excludePrefixes, setExcludePrefixes] = useState<string[]>([]);
  const [excludePaths, setExcludePaths] = useState<string[]>([]);
  const [availableDirectories, setAvailableDirectories] = useState<
    ImportDirectorySummary[]
  >([]);
  const [plan, setPlan] = useState<Plan>();
  const [stagedSession, setStagedSession] = useState<StagedSessionState>();
  const [smallSessionId, setSmallSessionId] = useState<string>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<ImportProblems>();
  const [fixed, setFixed] = useState<string[]>([]);

  const reset = () => {
    setRawEntries(undefined);
    setExcludePrefixes([]);
    setExcludePaths([]);
    setAvailableDirectories([]);
    setPlan(undefined);
    setStagedSession(undefined);
    setSmallSessionId(undefined);
    setError("");
    setProblems(undefined);
    setFixed([]);
  };

  async function applyReadyPlan(
    next: ReadyImport,
    options?: { keepDirectories?: boolean },
  ) {
    setProblems(undefined);
    if (!detectFramework) checkImportFramework(framework, next.files);
    const found = detectFramework
      ? await detectForTheme({ storefrontId, themeId }, next.files)
      : {};
    if (!options?.keepDirectories && next.directoryBreakdown) {
      setAvailableDirectories(next.directoryBreakdown);
    }
    const transport = chooseImportTransportMode(next);
    const result = await listStorefrontThemeFiles({
      data: { storefrontId, themeId },
    });
    if (!result.success) throw Error("Could not read the workspace");
    const current = [
      ...result.data.files,
      ...result.data.binaryFiles,
      ...(result.data.textBlobFiles ?? []),
    ].map((f) => f.path);
    refuseLegacyManifestReplace(current);
    const nextPaths = new Set(next.files.map((f) => f.path));
    const nextPlan: Plan = {
      ...next,
      ...found,
      fingerprint: planFingerprintOf(next, result.data.sourceGeneration),
      generation: result.data.sourceGeneration,
      removed: current.filter((p) => !nextPaths.has(p)),
      replaced: current.filter((p) => nextPaths.has(p)),
      transport,
    };
    setPlan(nextPlan);
    setStagedSession(undefined);
    setSmallSessionId(undefined);
    if (transport.manifestExceedsLimit) {
      setError(
        `Estimated source manifest (${transport.estimatedManifestBytes.toLocaleString("en-US")} bytes) exceeds the safe D1 limit (${D1_SAFE_MANIFEST_MAX_BYTES.toLocaleString("en-US")} bytes). Exclude unused directories below before uploading; nothing has been uploaded or changed.`,
      );
    }
  }

  async function reviewEntries(
    entries: ImportEntry[],
    prefixes: string[],
    paths: string[],
    options?: { keepDirectories?: boolean },
  ) {
    if (detectFramework) await checkImportProject(entries);
    const next = await reviewImport(entries, setBusy, {
      mode: "large-site",
      ...(prefixes.length > 0 ? { excludePrefixes: prefixes } : {}),
      ...(paths.length > 0 ? { excludePaths: new Set(paths) } : {}),
    });
    setFixed(next.fixed ?? []);
    if ("issues" in next) {
      setProblems(next);
      return;
    }
    await applyReadyPlan(next, options);
  }

  async function toggleExcludePrefix(prefix: string) {
    if (!rawEntries || busy || disabled) return;
    const nextPrefixes = excludePrefixes.includes(prefix)
      ? excludePrefixes.filter((p) => p !== prefix)
      : [...excludePrefixes, prefix].sort();
    setExcludePrefixes(nextPrefixes);
    setError("");
    setBusy("Updating import preview…");
    try {
      await reviewEntries(rawEntries, nextPrefixes, excludePaths, {
        keepDirectories: true,
      });
    } catch (e) {
      setError(
        "Could not update the import preview. " +
          (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }

  async function toggleExcludePath(path: string) {
    if (!rawEntries || busy || disabled) return;
    const nextPaths = excludePaths.includes(path)
      ? excludePaths.filter((p) => p !== path)
      : [...excludePaths, path].sort();
    setExcludePaths(nextPaths);
    setError("");
    setBusy("Updating import preview…");
    try {
      await reviewEntries(rawEntries, excludePrefixes, nextPaths, {
        keepDirectories: true,
      });
    } catch (e) {
      setError(
        "Could not update the import preview. " +
          (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }

  async function inspectZip(file: File) {
    if (busy || disabled) return;
    reset();
    setError("");
    setBusy("Reading the ZIP…");
    try {
      const entries = await zipEntries(await file.arrayBuffer());
      setRawEntries(entries);
      await reviewEntries(entries, [], []);
    } catch (e) {
      setError(
        "Could not import the ZIP. " + (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }

  async function inspectFolder(fileList: File[]) {
    if (busy || disabled || fileList.length === 0) return;
    reset();
    setError("");
    setBusy("Reading the folder…");
    try {
      const entries = folderEntries(fileList);
      setRawEntries(entries);
      await reviewEntries(entries, [], []);
    } catch (e) {
      setError(
        "Could not import the folder. " + (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }

  async function applySafeFixes() {
    if (busy || disabled || !problems) return;
    setError("");
    setBusy("Fixing files…");
    try {
      const next = await problems.repair();
      const unresolved = new Set(
        "issues" in next ? next.issues.map((i) => i.path) : [],
      );
      setFixed((before) => [
        ...before,
        ...problems.issues
          .filter((i) => i.fix && !unresolved.has(i.path))
          .map((i) => i.path),
      ]);
      if ("issues" in next) {
        setProblems(next);
        return;
      }
      await applyReadyPlan(next);
    } catch (e) {
      setError(
        "Could not fix files. " + (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }

  async function verifyLostCommitOutcome(
    activePlan: Plan,
    sessionId: string,
  ): Promise<"committed" | "not-committed" | "superseded"> {
    setBusy("Checking whether the server finished the import…");
    const statusRes = await checkStagedImportCommitStatus({
      data: {
        storefrontId,
        themeId,
        expectedSourceGeneration: activePlan.generation,
        sessionId,
      },
    });
    if (!statusRes.success) {
      throw Error(
        "The commit response was lost and its status could not be verified. Check the workspace before retrying.",
      );
    }
    return statusRes.data.status;
  }

  async function finishImport(activePlan: Plan) {
    await markImportPrompts(activePlan);
    onImported({
      fileCount: activePlan.files.length,
      framework: activePlan.detected,
    });
  }

  /** What the editor asks about once it has reloaded on the imported site. */
  async function markImportPrompts(activePlan: Plan) {
    // Whether anything is to be asked is the server's to say; a project with
    // a Cloudflare config of its own is not even looked at.
    if (
      activePlan.files.some((f) => f.path === "package.json") &&
      !activePlan.files.some((f) =>
        /^(?:wrangler\.(?:jsonc?|toml)|cloudflare\.config\.ts)$/.test(f.path),
      )
    ) {
      try {
        window.sessionStorage.setItem(
          `${CLOUDFLARE_SETUP_IMPORT_FLAG_PREFIX}${themeId}`,
          "1",
        );
      } catch {
        // Non-fatal: the preview offers it too.
      }
    }
    await markExternalAssetsPromptIfNeeded(activePlan);
  }

  async function markExternalAssetsPromptIfNeeded(activePlan: Plan) {
    try {
      const decoder = new TextDecoder();
      const readText = async (
        file: Plan["files"][number],
      ): Promise<string> =>
        "content" in file
          ? file.content
          : decoder.decode(await file.read());

      const astroConfigFile = activePlan.files.find((f) =>
        /^astro\.config\.(?:mjs|js|ts|mts)$/.test(f.path),
      );
      if (astroConfigFile) {
        const configContent = await readText(astroConfigFile);
        if (
          hasStaticBuildTimeExternalAssetDemand([
            { path: astroConfigFile.path, content: configContent },
          ])
        ) {
          window.sessionStorage.setItem(
            `${EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX}${themeId}`,
            "1",
          );
          return;
        }
        // Check Astro source files for `inferSize` / `inferRemoteSize`.
        for (const file of activePlan.files) {
          if (file.path === astroConfigFile.path) continue;
          if (!/\.(?:astro|tsx|ts|jsx|js|mjs|mdx|md)$/i.test(file.path)) {
            continue;
          }
          const content = await readText(file);
          if (
            content.includes("infer") &&
            hasStaticBuildTimeExternalAssetDemand([
              { path: astroConfigFile.path, content: configContent },
              { path: file.path, content },
            ])
          ) {
            window.sessionStorage.setItem(
              `${EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX}${themeId}`,
              "1",
            );
            return;
          }
        }
        return;
      }

      const pkgFile = activePlan.files.find((f) => f.path === "package.json");
      if (!pkgFile) return;
      const pkgContent = await readText(pkgFile);
      if (!pkgContent.includes("@tanstack/react-start")) return;
      const scriptCandidates = activePlan.files.filter((f) =>
        /^scripts\/[\w-]+\.[cm]?[jt]sx?$/.test(f.path),
      );
      if (scriptCandidates.length === 0) return;
      const textFiles = [{ path: pkgFile.path, content: pkgContent }];
      for (const sc of scriptCandidates) {
        textFiles.push({ path: sc.path, content: await readText(sc) });
      }
      if (hasStaticBuildTimeExternalAssetDemand(textFiles)) {
        window.sessionStorage.setItem(
          `${EXTERNAL_ASSETS_IMPORT_FLAG_PREFIX}${themeId}`,
          "1",
        );
      }
    } catch {
      // Non-fatal: users can still open External build assets from the toolbar.
    }
  }

  async function submitSmallSite(activePlan: Plan) {
    const scope = { storefrontId, themeId };
    const textBlobPaths =
      activePlan.textStoragePlan?.textBlobPaths ?? new Set<string>();
    const files: Array<
      | { path: string; content: string }
      | { path: string; digest: string }
      | { path: string; digest: string; encoding: "utf8-blob" }
    > = [];
    const uploads: Array<{
      op: "stage-import" | "stage-text";
      path: string;
      digest: string;
      read: () => Promise<Uint8Array>;
    }> = [];
    const encoder = new TextEncoder();
    for (const [i, f] of activePlan.files.entries()) {
      if ("content" in f) {
        if (textBlobPaths.has(f.path)) {
          setBusy(
            `Hashing file ${i + 1} / ${activePlan.files.length} · ${f.path}`,
          );
          const bytes = encoder.encode(f.content);
          const digest = await sha256Hex(bytes);
          uploads.push({
            op: "stage-text",
            path: f.path,
            digest,
            read: async () => bytes,
          });
          files.push({ path: f.path, digest, encoding: "utf8-blob" });
        } else {
          files.push({ path: f.path, content: f.content });
        }
        continue;
      }
      const isTextBlob =
        textBlobPaths.has(f.path) || classify(f.path) === "text";
      setBusy(
        `Hashing file ${i + 1} / ${activePlan.files.length} · ${f.path}`,
      );
      const digest = await sha256Hex(await f.read());
      uploads.push({
        op: isTextBlob ? "stage-text" : "stage-import",
        path: f.path,
        digest,
        read: f.read,
      });
      files.push(
        isTextBlob
          ? { path: f.path, digest, encoding: "utf8-blob" }
          : { path: f.path, digest },
      );
    }

    const missing = uploads.length
      ? await missingDigests(
          scope,
          uploads.map((b) => b.digest),
        )
      : new Set<string>();
    const seen = new Set<string>();
    const toUpload = uploads.filter((b) => {
      const key = `${b.op}:${b.digest}`;
      if (!missing.has(b.digest) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let uploaded = 0;
    await runBounded(toUpload, 4, async (b) => {
      const done = ++uploaded;
      setBusy(`Uploading file ${done} / ${toUpload.length} · ${b.path}`);
      const staged = await sendEditorWrite(scope, "theme", async () =>
        stageBlob(b.op, b.path, await b.read()),
      );
      if (staged !== b.digest) {
        throw Error("The file changed during the upload: " + b.path);
      }
    });

    const sessionId = smallSessionId ?? crypto.randomUUID();
    setSmallSessionId(sessionId);
    setBusy("Creating the version…");

    let result: Awaited<ReturnType<typeof importThemeSource>>;
    try {
      result = await sendEditorWrite(scope, "theme", () =>
        importThemeSource({
          data: {
            storefrontId,
            themeId,
            expectedSourceGeneration: activePlan.generation,
            sessionId,
            files,
          },
        }),
      );
    } catch (err) {
      if (isAuthOrPauseError(err)) throw err;
      const status = await verifyLostCommitOutcome(activePlan, sessionId);
      if (status === "committed") {
        await finishImport(activePlan);
        return;
      }
      if (status === "superseded") {
        setPlan(undefined);
        setSmallSessionId(undefined);
        throw Error(
          "The commit response was lost and the workspace has since changed. Review the workspace before retrying.",
        );
      }
      throw Error(
        "The commit response was lost and the server confirmed it has not committed yet. You can safely retry.",
      );
    }

    if (!result.success) {
      setPlan(undefined);
      setSmallSessionId(undefined);
      throw Error(result.message);
    }
    await finishImport(activePlan);
  }

  async function submitStagedBatches(activePlan: Plan) {
    const scope = { storefrontId, themeId };
    const textBlobPaths =
      activePlan.textStoragePlan?.textBlobPaths ?? new Set<string>();
    const session: StagedSessionState =
      stagedSession &&
      stagedSession.fingerprint === activePlan.fingerprint &&
      stagedSession.expectedSourceGeneration === activePlan.generation
        ? {
            ...stagedSession,
            completedBatches: { ...stagedSession.completedBatches },
            streamedDigests: new Set(stagedSession.streamedDigests),
            failedBatch: undefined,
          }
        : {
            fingerprint: activePlan.fingerprint,
            sessionId: crypto.randomUUID(),
            expectedSourceGeneration: activePlan.generation,
            totalBatches: 0,
            completedBatches: {},
            streamedDigests: new Set<string>(),
          };
    setStagedSession(session);

    const encoder = new TextEncoder();
    const hashedEntries: Array<{
      kind: "utf8" | "utf8-blob" | "binary";
      path: string;
      content?: string;
      bytes?: Uint8Array;
      read?: () => Promise<Uint8Array>;
      size: number;
      digest?: string;
      streamLarge?: boolean;
    }> = [];

    const digestsToCheck: string[] = [];
    for (const [i, f] of activePlan.files.entries()) {
      if ("content" in f && !textBlobPaths.has(f.path)) {
        hashedEntries.push({
          kind: "utf8",
          path: f.path,
          content: f.content,
          size: f.size,
        });
        continue;
      }
      const isTextBlob =
        textBlobPaths.has(f.path) || classify(f.path) === "text";
      setBusy(
        `Hashing file ${i + 1} / ${activePlan.files.length} · ${f.path}`,
      );
      let bytes: Uint8Array | undefined;
      let readFn: (() => Promise<Uint8Array>) | undefined;
      if ("content" in f) {
        bytes = encoder.encode(f.content);
        readFn = async () => bytes!;
      } else {
        readFn = f.read;
      }
      const rawBytes = bytes ?? (await readFn());
      const digest = await sha256Hex(rawBytes);
      const streamLarge =
        rawBytes.byteLength > STAGED_BATCH_STREAM_FILE_THRESHOLD_BYTES;
      digestsToCheck.push(digest);
      hashedEntries.push({
        kind: isTextBlob ? "utf8-blob" : "binary",
        path: f.path,
        ...(streamLarge ? { read: readFn } : { bytes: rawBytes }),
        size: rawBytes.byteLength,
        digest,
        streamLarge,
      });
    }

    const missing = digestsToCheck.length
      ? await missingDigests(scope, digestsToCheck)
      : new Set<string>();

    // Stream any missing legal file > 2.8 MiB via raw application/octet-stream
    // so it is never base64-inflated inside a JSON stage-batch payload.
    const toStreamMap = new Map<
      string,
      { op: "stage-import" | "stage-text"; path: string; digest: string; read: () => Promise<Uint8Array> }
    >();
    for (const entry of hashedEntries) {
      if (
        entry.streamLarge &&
        entry.digest &&
        entry.read &&
        missing.has(entry.digest) &&
        !session.streamedDigests.has(entry.digest)
      ) {
        const op = entry.kind === "utf8-blob" ? "stage-text" : "stage-import";
        const key = `${op}:${entry.digest}`;
        if (!toStreamMap.has(key)) {
          toStreamMap.set(key, {
            op,
            path: entry.path,
            digest: entry.digest,
            read: entry.read,
          });
        }
      }
    }
    const toStream = [...toStreamMap.values()];
    if (toStream.length > 0) {
      let streamedDone = 0;
      await runBounded(toStream, 2, async (item) => {
        const done = ++streamedDone;
        setBusy(
          `Streaming large file ${done} / ${toStream.length} · ${item.path}`,
        );
        const stagedDigest = await sendEditorWrite(scope, "theme", async () =>
          stageBlob(item.op, item.path, await item.read()),
        );
        if (stagedDigest !== item.digest) {
          throw Error("The file changed during the upload: " + item.path);
        }
        session.streamedDigests.add(item.digest);
      });
      setStagedSession({
        ...session,
        streamedDigests: new Set(session.streamedDigests),
      });
    }

    const packable: PackableStagedImportItem[] = hashedEntries.map((entry) => {
      if (entry.kind === "utf8") {
        return {
          wire: { kind: "utf8", path: entry.path, content: entry.content! },
        };
      }
      const digest = entry.digest!;
      const alreadyOnServer =
        !missing.has(digest) || session.streamedDigests.has(digest);
      if (entry.kind === "utf8-blob") {
        if (alreadyOnServer) {
          return {
            wire: { kind: "utf8-blob", path: entry.path, digest },
            streamedBytes: entry.size,
          };
        }
        return {
          wire: {
            kind: "utf8-blob",
            path: entry.path,
            bytesBase64: uint8ToBase64(entry.bytes!),
          },
        };
      }
      if (alreadyOnServer) {
        return {
          wire: { kind: "binary", path: entry.path, digest },
          streamedBytes: entry.size,
        };
      }
      return {
        wire: {
          kind: "binary",
          path: entry.path,
          bytesBase64: uint8ToBase64(entry.bytes!),
        },
      };
    });

    const batches = packStagedImportBatches(packable, {
      storefrontId,
      themeId,
      sessionId: session.sessionId,
      expectedSourceGeneration: activePlan.generation,
    });
    session.totalBatches = batches.length;
    setStagedSession({
      ...session,
      completedBatches: { ...session.completedBatches },
      streamedDigests: new Set(session.streamedDigests),
    });

    const batchIds = batches.map((b) => b.batchId);
    for (const [index, batch] of batches.entries()) {
      if (session.completedBatches[batch.batchId]) {
        continue;
      }
      setBusy(
        `Staging batch ${index + 1} / ${batches.length} (${batch.batchId} · ${batch.items.length} files)…`,
      );
      try {
        const res = (await sendEditorWrite(scope, "theme", () =>
          postBinary(
            { op: "stage-batch" },
            "application/json",
            JSON.stringify({
              storefrontId,
              themeId,
              sessionId: session.sessionId,
              batchId: batch.batchId,
              expectedSourceGeneration: activePlan.generation,
              items: batch.items,
            }),
            `batch ${batch.batchId}`,
          ),
        )) as { receiptDigest?: string; batchId?: string } | undefined;
        if (!res?.receiptDigest) {
          throw Error(`Server did not return a receipt digest for ${batch.batchId}.`);
        }
        session.completedBatches[batch.batchId] = res.receiptDigest;
        setStagedSession({
          ...session,
          completedBatches: { ...session.completedBatches },
          streamedDigests: new Set(session.streamedDigests),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Batch staging failed.";
        const completedCount = Object.keys(session.completedBatches).length;
        session.failedBatch = {
          batchId: batch.batchId,
          index: index + 1,
          message: msg,
        };
        setStagedSession({
          ...session,
          completedBatches: { ...session.completedBatches },
          streamedDigests: new Set(session.streamedDigests),
        });
        throw Error(
          `Failed on batch ${index + 1} / ${batches.length} (${batch.batchId}): ${msg}. ${completedCount} ${completedCount === 1 ? "batch is" : "batches are"} saved and ready to resume.`,
        );
      }
    }

    setBusy("Committing staged import atomically…");
    let result: Awaited<ReturnType<typeof importStagedThemeSource>>;
    try {
      result = await sendEditorWrite(scope, "theme", () =>
        importStagedThemeSource({
          data: {
            storefrontId,
            themeId,
            expectedSourceGeneration: activePlan.generation,
            sessionId: session.sessionId,
            batchIds,
            batchDigests: session.completedBatches,
          },
        }),
      );
    } catch (err) {
      if (isAuthOrPauseError(err)) throw err;
      const status = await verifyLostCommitOutcome(
        activePlan,
        session.sessionId,
      );
      if (status === "committed") {
        await finishImport(activePlan);
        return;
      }
      if (status === "superseded") {
        setPlan(undefined);
        setStagedSession(undefined);
        throw Error(
          "The commit response was lost and the workspace has since changed. Review the workspace before retrying.",
        );
      }
      throw Error(
        `The commit response was lost and the server confirmed it has not committed yet. All ${batchIds.length} staged batches remain saved; click Resume import to retry the commit.`,
      );
    }

    if (!result.success) {
      setPlan(undefined);
      setStagedSession(undefined);
      throw Error(result.message);
    }
    await finishImport(activePlan);
  }

  /** Whether the files are now the site. When not, `error` says why. */
  async function submit(): Promise<boolean> {
    if (!plan || problems || busy || disabled) return false;
    if (plan.transport.manifestExceedsLimit) return false;
    setError("");
    try {
      if (plan.recordAstro) {
        setBusy("Recording the site as Astro…");
        const recorded = await setThemeFramework({
          data: {
            storefrontId,
            themeId,
            framework: "astro",
            expectedFramework: null,
          },
        });
        // Recorded by an earlier try whose answer was lost is as good.
        if (
          !recorded.success &&
          !("framework" in recorded && recorded.framework === "astro")
        ) {
          throw Error(recorded.message);
        }
      }
      if (plan.transport.mode === "staged-batch") {
        await submitStagedBatches(plan);
      } else {
        await submitSmallSite(plan);
      }
      return true;
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "The import failed. Check the workspace again",
      );
      return false;
    } finally {
      setBusy("");
    }
  }

  const completedBatchCount = stagedSession
    ? Object.keys(stagedSession.completedBatches).length
    : 0;
  const canResume =
    Boolean(plan) &&
    Boolean(stagedSession) &&
    stagedSession?.fingerprint === plan?.fingerprint &&
    completedBatchCount > 0;

  const guideNeedsPlan =
    Boolean(plan) &&
    (plan!.transport.manifestExceedsLimit ||
      excludePrefixes.length > 0 ||
      (plan!.excluded?.length ?? 0) > 0 ||
      canResume);

  return {
    busy,
    error,
    plan,
    problems,
    canResume,
    canSubmit:
      Boolean(plan) &&
      !problems &&
      !busy &&
      !disabled &&
      !plan?.transport.manifestExceedsLimit,
    reset,
    inspectZip,
    inspectFolder,
    submit,
    fixed,
    excludePaths,
    applySafeFixes,
    toggleExcludePath: rawEntries ? toggleExcludePath : undefined,
    // The guide shows the problems, the notes and the error in its own words.
    review: detectFramework && !guideNeedsPlan ? null : (
      <>
          {problems && !detectFramework && (
            <section className="space-y-3 text-sm" aria-label="Import issues">
              <p role="alert" className="font-medium">
                {problems.issues.length}{" "}
                {problems.issues.length === 1 ? "issue" : "issues"} found.
                Resolve all issues before replacing the workspace.
              </p>
              <ul className="max-h-60 space-y-3 overflow-auto break-words">
                {problems.issues.map((issue, index) => (
                  <li key={index}>
                    <p className="break-all font-medium">{issue.path}</p>
                    <p className="text-muted-foreground">{issue.message}</p>
                    {issue.excludable && rawEntries && (
                      <label className="mt-1 flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={excludePaths.includes(issue.path)}
                          disabled={!!busy || disabled}
                          aria-label={`Exclude ${issue.path}`}
                          onChange={() => void toggleExcludePath(issue.path)}
                        />
                        <span>Exclude this file from the import</span>
                      </label>
                    )}
                    <p
                      className={
                        issue.fix || issue.excludable
                          ? "font-medium"
                          : "text-destructive"
                      }
                    >
                      {issue.fix ??
                        (issue.excludable
                          ? "Optimize/move to R2 in your project, or check Exclude above to omit it explicitly."
                          : "Fix in the original project and choose the files again.")}
                    </p>
                  </li>
                ))}
              </ul>
              {problems.issues.some((i) => i.fix) && (
                <>
                  <p>
                    Only the import copy changes. Your original files stay
                    unchanged.
                  </p>
                  <Button
                    type="button"
                    disabled={!!busy || disabled}
                    onClick={() => void applySafeFixes()}
                  >
                    Fix all safe issues
                  </Button>
                </>
              )}
              {problems.skipped.length > 0 && (
                <details>
                  <summary>Skipped {problems.skipped.length} files</summary>
                  <ul className="max-h-36 overflow-auto break-all">
                    {problems.skipped.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}
          {fixed.length > 0 && !detectFramework && (
            <details className="text-sm" open>
              <summary>
                Fixed {fixed.length} {fixed.length === 1 ? "file" : "files"} in
                the import copy
              </summary>
              <ul className="max-h-36 overflow-auto break-all">
                {fixed.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </details>
          )}
          {plan && (
            <div className="space-y-2 text-sm">
              {!detectFramework && (
              <p>
                Import {plan.files.length}{" "}
                {plan.files.length === 1 ? "file" : "files"},{" "}
                {plan.files
                  .reduce((sum, f) => sum + f.size, 0)
                  .toLocaleString()}{" "}
                bytes
              </p>
              )}
              {!detectFramework && (
                <p className="text-xs text-muted-foreground">
                {plan.transport.mode === "staged-batch"
                  ? `Transfer mode: staged batch upload (up to ${STAGED_BATCH_MAX_FILES} files / 4.5 MiB JSON per batch). ${plan.transport.reason}`
                  : "Transfer mode: fast single-request import."}
              </p>
              )}
              {detectFramework && plan.transport.manifestExceedsLimit && (
                <p role="alert">{plan.transport.reason}</p>
              )}
              {!detectFramework &&
                plan.textStoragePlan &&
                plan.textStoragePlan.textBlobPaths.size > 0 && (
                  <p className="text-muted-foreground">
                    Large-site storage: {plan.textStoragePlan.inlinePaths.size}{" "}
                    inline text (
                    {formatBytesShort(plan.textStoragePlan.inlineJsonBytes)}{" "}
                    JSON), {plan.textStoragePlan.textBlobPaths.size} stored in
                    R2 as utf8-blob (all preserved for builds).
                  </p>
                )}
              {availableDirectories.length > 0 &&
                ((plan.textStoragePlan?.textBlobPaths.size ?? 0) > 0 ||
                  plan.transport.manifestExceedsLimit ||
                  excludePrefixes.length > 0) && (
                  <details
                    open={
                      excludePrefixes.length > 0 ||
                      plan.transport.manifestExceedsLimit
                    }
                  >
                    <summary className="cursor-pointer font-medium">
                      Optional: exclude directories before import (none excluded
                      by default)
                    </summary>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Checking a directory omits its files from this import. If
                      it existed in the workspace, it will be removed in the new
                      version.
                    </p>
                    <ul className="mt-2 max-h-40 space-y-1 overflow-auto text-xs">
                      {availableDirectories
                        .filter((dir) => dir.prefix !== "(root)")
                        .slice(0, 20)
                        .map((dir) => {
                          const checked = excludePrefixes.includes(dir.prefix);
                          return (
                            <li
                              key={dir.prefix}
                              className="flex items-center gap-2"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!!busy || disabled}
                                aria-label={`Exclude ${dir.prefix}`}
                                onChange={() =>
                                  void toggleExcludePrefix(dir.prefix)
                                }
                              />
                              <span className="font-mono break-all">
                                {dir.prefix}
                              </span>
                              <span className="text-muted-foreground">
                                ({dir.fileCount} files,{" "}
                                {formatBytesShort(dir.totalBytes)})
                              </span>
                            </li>
                          );
                        })}
                    </ul>
                  </details>
                )}
              {plan.excluded && plan.excluded.length > 0 && (
                <details open>
                  <summary className="cursor-pointer font-medium">
                    Excluded by you {plan.excluded.length}{" "}
                    {plan.excluded.length === 1 ? "file" : "files"} (
                    {formatBytesShort(
                      plan.excluded.reduce((sum, f) => sum + f.size, 0),
                    )}
                    )
                  </summary>
                  <ul className="max-h-36 overflow-auto break-all text-xs">
                    {plan.excluded.map((f) => (
                      <li key={f.path}>
                        {f.path} ({formatBytesShort(f.size)})
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {canResume && stagedSession && (
                <p role="status" className="text-xs text-muted-foreground">
                  Resumable progress: {completedBatchCount} /{" "}
                  {stagedSession.totalBatches} batches already staged on the
                  server.
                  {stagedSession.failedBatch
                    ? ` Last failure: ${stagedSession.failedBatch.batchId} (#${stagedSession.failedBatch.index}).`
                    : ""}
                </p>
              )}
              {!detectFramework && (
                [
                  ["Skipped", plan.skipped],
                  ["Replaced", plan.replaced],
                  ["Removed", plan.removed],
                ] as const
              )
                .map(([label, items]) => (
                <details
                  key={label}
                  open={label === "Skipped" && items.length > 0}
                >
                  <summary className="cursor-pointer">
                    {label} {items.length}{" "}
                    {items.length === 1 ? "file" : "files"}
                  </summary>
                  <ul className="max-h-36 overflow-auto break-all">
                    {items.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          )}
          {busy && !detectFramework && (
            <p role="status" className="break-all text-sm">
              {busy}
            </p>
          )}
          {error && !detectFramework && (
            <p role="alert" className="break-all text-sm text-destructive">
              {error}
            </p>
          )}
      </>
    ),
  };
}

export function EditorSourceImport({
  storefrontId,
  themeId,
  disabled,
  framework,
  compact,
}: {
  storefrontId: string;
  themeId: string;
  disabled: boolean;
  framework?: string | null;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { busy, canResume, canSubmit, review, ...source } = useSourceImport({
    storefrontId,
    themeId,
    disabled,
    framework,
  });

  return (
    <>
      <Button
        type="button"
        variant={compact ? "ghost" : "outline"}
        size="sm"
        className={compact ? "size-6 shrink-0 p-0" : "mt-2"}
        disabled={disabled}
        title="Import site source"
        aria-label="Import site source"
        onClick={() => setOpen(true)}
      >
        <FileArchive className="size-3.5" />
        {!compact && "Import site source"}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) {
            setOpen(v);
            source.reset();
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>Import site source</DialogTitle>
            <DialogDescription>
              Choose a ZIP or folder for{" "}
              {framework === "astro" ? "Astro" : "TanStack Start"}. The import
              replaces the whole workspace: existing files that are skipped or
              not included are removed. Earlier versions stay in the history and
              can be restored. Leave out secrets and any .npmrc with
              credentials.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <label className="block text-xs font-medium">
              ZIP archive
              <Input
                type="file"
                aria-label="Choose a ZIP"
                accept=".zip"
                disabled={!!busy || disabled}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void source.inspectZip(file);
                }}
              />
            </label>
            <label className="block text-xs font-medium">
              Project folder
              <Input
                type="file"
                aria-label="Choose a folder"
                multiple
                disabled={!!busy || disabled}
                {...({ webkitdirectory: "", directory: "" } as Record<
                  string,
                  string
                >)}
                onChange={(e) => {
                  const files = e.target.files
                    ? Array.from(e.target.files)
                    : [];
                  e.target.value = "";
                  if (files.length > 0) void source.inspectFolder(files);
                }}
              />
            </label>
          </div>
          {review}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => {
                setOpen(false);
                source.reset();
              }}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={!canSubmit}
              onClick={() => void source.submit()}
            >
              {canResume ? "Resume import" : "Replace the workspace"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
