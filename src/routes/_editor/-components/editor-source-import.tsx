import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import { AuthFailure } from "@/lib/auth/auth-failure";
import { refusalOfThemeBinaryWrite } from "@/lib/storefront/editor/editor-write-gate";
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
  reviewImport,
  type ImportDirectorySummary,
  type ImportEntry,
  type ImportProblems,
  type ReadyImport,
  zipEntries,
  checkImportFramework,
  refuseLegacyManifestReplace,
} from "@/lib/storefront/source-import";
import { importThemeSource } from "@/server/storefront/source-import.serverFn";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import { THEME_BINARY_FILE_ENDPOINT } from "../-queries/theme-binary-files";

type Plan = ReadyImport & {
  generation: number;
  removed: string[];
  replaced: string[];
};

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
    } | null;
    const refusal = refusalOfThemeBinaryWrite({
      ok: false,
      status: res.status,
      error: failure?.error,
    });
    if (refusal) throw new AuthFailure(refusal, "Cannot upload: " + what);
    throw Error("Upload failed: " + what);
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

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes.toLocaleString()} bytes`;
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
 * Which of these digests the server holds no bytes for (`op=missing`), so a
 * retry after a stale generation or a failed commit uploads only those. The
 * commit reads and checks every file's bytes again, uploaded now or not.
 */
async function missingDigests(digests: string[]): Promise<Set<string>> {
  const data = (await postBinary(
    { op: "missing" },
    "application/json",
    JSON.stringify({ digests }),
    "Checking files already uploaded",
  )) as { missing?: unknown } | undefined;
  if (!Array.isArray(data?.missing))
    throw Error("Could not check the files already uploaded");
  return new Set(data.missing as string[]);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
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
  const [rawEntries, setRawEntries] = useState<ImportEntry[]>();
  const [excludePrefixes, setExcludePrefixes] = useState<string[]>([]);
  const [excludePaths, setExcludePaths] = useState<string[]>([]);
  const [availableDirectories, setAvailableDirectories] = useState<
    ImportDirectorySummary[]
  >([]);
  const [plan, setPlan] = useState<Plan>();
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
    setError("");
    setProblems(undefined);
    setFixed([]);
  };
  async function reviewEntries(
    entries: ImportEntry[],
    prefixes: string[],
    paths: string[],
    options?: { keepDirectories?: boolean },
  ) {
    const next = await reviewImport(entries, setBusy, {
      mode: "large-site",
      ...(prefixes.length > 0 ? { excludePrefixes: prefixes } : {}),
      ...(paths.length > 0 ? { excludePaths: new Set(paths) } : {}),
    });
    if ("issues" in next) {
      setProblems(next);
      return;
    }
    setProblems(undefined);
    checkImportFramework(framework, next.files);
    if (!options?.keepDirectories && next.directoryBreakdown) {
      setAvailableDirectories(next.directoryBreakdown);
    }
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
    setPlan({
      ...next,
      generation: result.data.sourceGeneration,
      removed: current.filter((p) => !nextPaths.has(p)),
      replaced: current.filter((p) => nextPaths.has(p)),
    });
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
  async function inspect(file?: File) {
    if (busy || disabled || (!file && !problems)) return;
    if (file) reset();
    setError("");
    setBusy(file ? "Reading the ZIP…" : "Fixing files…");
    try {
      if (file) {
        const entries = await zipEntries(await file.arrayBuffer());
        setRawEntries(entries);
        await reviewEntries(entries, [], []);
        return;
      }
      const next = await problems!.repair();
      const unresolved = new Set(
        "issues" in next ? next.issues.map((i) => i.path) : [],
      );
      setFixed(
        problems!.issues
          .filter((i) => i.fix && !unresolved.has(i.path))
          .map((i) => i.path),
      );
      if ("issues" in next) {
        setProblems(next);
        return;
      }
      setProblems(undefined);
      checkImportFramework(framework, next.files);
      if (next.directoryBreakdown) {
        setAvailableDirectories(next.directoryBreakdown);
      }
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
      const paths = new Set(next.files.map((f) => f.path));
      setPlan({
        ...next,
        generation: result.data.sourceGeneration,
        removed: current.filter((p) => !paths.has(p)),
        replaced: current.filter((p) => paths.has(p)),
      });
    } catch (e) {
      setError(
        "Could not import the ZIP. " + (e instanceof Error ? e.message : ""),
      );
    } finally {
      setBusy("");
    }
  }
  async function submit() {
    if (!plan || problems || busy || disabled) return;
    setError("");
    let reachedCommit = false;
    try {
      const textBlobPaths =
        plan.textStoragePlan?.textBlobPaths ?? new Set<string>();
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
      for (const [i, f] of plan.files.entries()) {
        if ("content" in f) {
          if (textBlobPaths.has(f.path)) {
            setBusy(
              "Hashing file " +
                (i + 1) +
                " / " +
                plan.files.length +
                " · " +
                f.path,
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
          "Hashing file " +
            (i + 1) +
            " / " +
            plan.files.length +
            " · " +
            f.path,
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
      // Only bytes the server does not hold yet are sent: a retry after a
      // failed upload or commit skips digests already stored in R2.
      const missing = uploads.length
        ? await sendEditorWrite({ storefrontId, themeId }, "theme", () =>
            missingDigests([...new Set(uploads.map((b) => b.digest))]),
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
        setBusy(
          "Uploading file " +
            done +
            " / " +
            toUpload.length +
            " · " +
            b.path,
        );
        const staged = await sendEditorWrite(
          { storefrontId, themeId },
          "theme",
          async () => stageBlob(b.op, b.path, await b.read()),
        );
        if (staged !== b.digest)
          throw Error("The file changed during the upload: " + b.path);
      });
      setBusy("Creating the version…");
      reachedCommit = true;
      const result = await sendEditorWrite(
        { storefrontId, themeId },
        "theme",
        () =>
          importThemeSource({
            data: {
              storefrontId,
              themeId,
              expectedSourceGeneration: plan.generation,
              files,
            },
          }),
      );
      if (!result.success) throw Error(result.message);
      window.location.reload();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "The import failed. Check the workspace again",
      );
      setBusy("");
      // Keep the plan after an interrupted upload so the user can retry and
      // resume via op=missing; clear it after a failed commit so a stale
      // generation requires a fresh dry-run confirmation.
      if (reachedCommit) setPlan(undefined);
    }
  }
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
            reset();
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>Import site source</DialogTitle>
            <DialogDescription>
              Choose a ZIP for{" "}
              {framework === "astro" ? "Astro" : "TanStack Start"}. The import
              replaces the whole workspace: existing files that are skipped or
              not in the ZIP are removed. Earlier versions stay in the history
              and can be restored. Leave out secrets and any .npmrc with
              credentials.
            </DialogDescription>
          </DialogHeader>
          <Input
            type="file"
            aria-label="Choose a ZIP"
            accept=".zip"
            disabled={!!busy || disabled}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void inspect(file);
            }}
          />
          {problems && (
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
                          : "Fix in the original project and choose the ZIP again.")}
                    </p>
                  </li>
                ))}
              </ul>
              {problems.issues.some((i) => i.fix) && (
                <>
                  <p>Only the import copy changes. Your ZIP stays unchanged.</p>
                  <Button
                    type="button"
                    disabled={!!busy || disabled}
                    onClick={() => void inspect()}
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
          {fixed.length > 0 && (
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
              <p>
                Import {plan.files.length}{" "}
                {plan.files.length === 1 ? "file" : "files"},{" "}
                {plan.files
                  .reduce((sum, f) => sum + f.size, 0)
                  .toLocaleString()}{" "}
                bytes
              </p>
              {plan.textStoragePlan &&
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
                (plan.textStoragePlan?.textBlobPaths.size ?? 0) > 0 && (
                  <details open={excludePrefixes.length > 0}>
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
              {(
                [
                  ["Skipped", plan.skipped],
                  ["Replaced", plan.replaced],
                  ["Removed", plan.removed],
                ] as const
              ).map(([label, items]) => (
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
          {busy && (
            <p role="status" className="break-all text-sm">
              {busy}
            </p>
          )}
          {error && (
            <p role="alert" className="break-all text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => {
                setOpen(false);
                reset();
              }}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={!plan || !!problems || !!busy || disabled}
              onClick={() => void submit()}
            >
              Replace the workspace
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
