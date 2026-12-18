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
  planImport,
  zipEntries,
  checkImportFramework,
  refuseLegacyManifestReplace,
} from "@/lib/storefront/source-import";
import { importThemeSource } from "@/server/storefront/source-import.serverFn";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import { THEME_BINARY_FILE_ENDPOINT } from "../-queries/theme-binary-files";

type Plan = Awaited<ReturnType<typeof planImport>> & {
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
    if (refusal) throw new AuthFailure(refusal, "無法上傳：" + what);
    throw Error("上傳失敗：" + what);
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
  if (!data?.digest) throw Error("無法確認上傳：" + path);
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
    "檢查已上傳的檔案",
  )) as { missing?: unknown } | undefined;
  if (!Array.isArray(data?.missing)) throw Error("無法檢查已上傳的檔案");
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
  async function inspect(file: File) {
    setPlan(undefined);
    setError("");
    setBusy("正在讀取 ZIP…");
    try {
      const next = await planImport(
        await zipEntries(await file.arrayBuffer()),
        setBusy,
      );
      checkImportFramework(framework, next.files);
      const result = await listStorefrontThemeFiles({
        data: { storefrontId, themeId },
      });
      if (!result.success) throw Error("無法讀取工作區");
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
      setError("無法匯入 ZIP。" + (e instanceof Error ? e.message : ""));
    } finally {
      setBusy("");
    }
  }
  async function submit() {
    if (!plan || busy || disabled) return;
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
          "計算檔案雜湊 " + (i + 1) + " / " + plan.files.length + "　" + f.path,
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
          "上傳檔案 " + (i + 1) + " / " + toUpload.length + "　" + b.path,
        );
        const staged = await sendEditorWrite(
          { storefrontId, themeId },
          "theme",
          async () => stage(b.path, await b.read()),
        );
        if (staged !== b.digest) throw Error("檔案內容在上傳時改變：" + b.path);
        missing.delete(b.digest);
      }
      setBusy("正在建立版本…");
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
      setError(e instanceof Error ? e.message : "匯入失敗，請重新檢查工作區");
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
        title="匯入網站原始碼"
        aria-label="匯入網站原始碼"
        onClick={() => setOpen(true)}
      >
        <FileArchive className="size-3.5" />
        {!compact && "匯入網站原始碼"}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) {
            setOpen(v);
            setPlan(undefined);
            setError("");
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>匯入網站原始碼</DialogTitle>
            <DialogDescription>
              請選擇適用於 {framework === "astro" ? "Astro" : "TanStack Start"}{" "}
              的
              ZIP。匯入將取代整個工作區，未包含或略過的原有檔案會移除。舊版本保留在歷史紀錄，可回復。請勿包含密鑰或帶有憑證的
              .npmrc。
            </DialogDescription>
          </DialogHeader>
          <Input
            type="file"
            aria-label="選擇 ZIP"
            accept=".zip"
            disabled={!!busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void inspect(file);
            }}
          />
          {plan && (
            <div className="space-y-2 text-sm">
              <p>
                匯入 {plan.files.length} 個檔案，共{" "}
                {plan.files
                  .reduce((sum, f) => sum + f.size, 0)
                  .toLocaleString()}{" "}
                位元組
              </p>
              {(
                [
                  ["略過", plan.skipped],
                  ["取代", plan.replaced],
                  ["移除", plan.removed],
                ] as const
              ).map(([label, items]) => (
                <details key={label}>
                  <summary className="cursor-pointer">
                    {label} {items.length} 個檔案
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
                setPlan(undefined);
                setError("");
              }}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={!plan || !!busy || disabled}
              onClick={() => void submit()}
            >
              確認取代工作區
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
