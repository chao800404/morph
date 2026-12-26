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
  reviewImport,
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

async function stage(path: string, bytes: Uint8Array): Promise<string> {
  const data = (await postBinary(
    { op: "stage-import", path },
    "application/octet-stream",
    new Uint8Array(bytes),
    path,
  )) as { digest?: string } | undefined;
  if (!data?.digest) throw Error("Could not confirm the upload: " + path);
  return data.digest;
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
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<ImportProblems>();
  const [fixed, setFixed] = useState<string[]>([]);
  const reset = () => {
    setPlan(undefined);
    setError("");
    setProblems(undefined);
    setFixed([]);
  };
  async function inspect(file?: File) {
    if (busy || disabled || (!file && !problems)) return;
    if (file) reset();
    setError("");
    setBusy(file ? "Reading the ZIP…" : "Fixing files…");
    try {
      const next = file
        ? await reviewImport(
            await zipEntries(await file.arrayBuffer()),
            setBusy,
          )
        : await problems!.repair();
      if (!file && problems) {
        const unresolved = new Set(
          "issues" in next ? next.issues.map((i) => i.path) : [],
        );
        setFixed(
          problems.issues
            .filter((i) => i.fix && !unresolved.has(i.path))
            .map((i) => i.path),
        );
      }
      if ("issues" in next) {
        setProblems(next);
        return;
      }
      setProblems(undefined);
      checkImportFramework(framework, next.files);
      const result = await listStorefrontThemeFiles({
        data: { storefrontId, themeId },
      });
      if (!result.success) throw Error("Could not read the workspace");
      const current = [...result.data.files, ...result.data.binaryFiles].map(
        (f) => f.path,
      );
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
    try {
      const files: Array<
        { path: string; content: string } | { path: string; digest: string }
      > = [];
      const binaries: Array<{
        path: string;
        digest: string;
        read: () => Promise<Uint8Array>;
      }> = [];
      for (const [i, f] of plan.files.entries()) {
        if ("content" in f) {
          files.push({ path: f.path, content: f.content });
          continue;
        }
        setBusy(
          "Hashing file " +
            (i + 1) +
            " / " +
            plan.files.length +
            " · " +
            f.path,
        );
        const digest = await sha256Hex(await f.read());
        binaries.push({ path: f.path, digest, read: f.read });
        files.push({ path: f.path, digest });
      }
      // Only bytes the server does not hold yet are sent: a retry after a
      // failed commit uploads nothing it already has.
      const missing = binaries.length
        ? await sendEditorWrite({ storefrontId, themeId }, "theme", () =>
            missingDigests([...new Set(binaries.map((b) => b.digest))]),
          )
        : new Set<string>();
      const toUpload = binaries.filter((b) => missing.has(b.digest));
      for (const [i, b] of toUpload.entries()) {
        if (!missing.has(b.digest)) continue;
        setBusy(
          "Uploading file " +
            (i + 1) +
            " / " +
            toUpload.length +
            " · " +
            b.path,
        );
        const staged = await sendEditorWrite(
          { storefrontId, themeId },
          "theme",
          async () => stage(b.path, await b.read()),
        );
        if (staged !== b.digest)
          throw Error("The file changed during the upload: " + b.path);
        missing.delete(b.digest);
      }
      setBusy("Creating the version…");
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
      setPlan(undefined);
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
                    <p
                      className={issue.fix ? "font-medium" : "text-destructive"}
                    >
                      {issue.fix ??
                        "Fix in the original project and choose the ZIP again."}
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
