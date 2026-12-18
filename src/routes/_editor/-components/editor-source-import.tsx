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
} from "@/lib/storefront/source-import";
import { importThemeSource } from "@/server/storefront/source-import.serverFn";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import { THEME_BINARY_FILE_ENDPOINT } from "../-queries/theme-binary-files";

type Plan = Awaited<ReturnType<typeof planImport>> & {
  generation: number;
  removed: string[];
  replaced: string[];
};

async function stage(path: string, bytes: Uint8Array): Promise<string> {
  const writer = getActiveEditorWriter();
  const res = await fetch(
    THEME_BINARY_FILE_ENDPOINT +
      "?" +
      new URLSearchParams({ op: "stage-import", path }),
    {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        ...(writer ? { [EDITOR_WRITER_HEADER]: writer } : {}),
      },
      body: new Uint8Array(bytes),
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
    if (refusal) throw new AuthFailure(refusal, "無法上傳：" + path);
    throw Error("上傳失敗：" + path);
  }
  const result = (await res.json()) as { data?: { digest: string } };
  if (!result.data?.digest) throw Error("無法確認上傳：" + path);
  return result.data.digest;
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
      for (const [i, f] of plan.files.entries()) {
        setBusy(
          "準備檔案 " + (i + 1) + " / " + plan.files.length + "　" + f.path,
        );
        files.push(
          "content" in f
            ? { path: f.path, content: f.content }
            : {
                path: f.path,
                digest: await sendEditorWrite(
                  { storefrontId, themeId },
                  "theme",
                  async () => stage(f.path, await f.read()),
                ),
              },
        );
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
