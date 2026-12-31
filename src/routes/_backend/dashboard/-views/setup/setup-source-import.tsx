import { Button } from "@/components/ui/button";
import { fieldControlVariants } from "@/components/ui/field-control";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { ImportFramework } from "@/lib/storefront/source-import";
import { useSourceImport } from "@/routes/_editor/-components/editor-source-import";
import { storefrontQueries } from "@queries/storefront.queries";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, FileArchive, FolderOpen, Upload } from "lucide-react";
import { useEffect, useRef } from "react";
import { useDropzone, type FileWithPath } from "react-dropzone";
import { SiAstro, SiTanstack } from "react-icons/si";

/** `ready`: files are chosen and checked, and not uploaded. */
export type SourceImportStatus = "empty" | "ready" | "busy";
export type ImportedSource = { fileCount: number; framework?: ImportFramework };

type Props = {
  /** Kept by the guide, which outlives this step. */
  imported: ImportedSource | null;
  onImported: (result: ImportedSource) => void;
  onStatus: (status: SourceImportStatus) => void;
};

const NAMES: Record<ImportFramework, string> = {
  astro: "Astro",
  "tanstack-start": "TanStack Start",
};

const isZip = (file: File) => /\.zip$/i.test(file.name);

/** The new site's own code, uploaded in the guide with the editor's import. */
export default function SetupSourceImport(props: Props) {
  const storefront = useQuery(storefrontQueries.detail());
  if (storefront.isPending) return <Skeleton className="h-40 w-full" />;
  const site = storefront.data?.success ? storefront.data.data : null;
  if (!site?.activeThemeId) {
    return (
      <p role="alert" className="text-sm text-destructive">
        The site could not be read. Upload the files in the site editor after
        this setup.
      </p>
    );
  }
  return (
    <ImportBox {...props} storefrontId={site.id} themeId={site.activeThemeId} />
  );
}

function ImportBox({
  storefrontId,
  themeId,
  imported,
  onImported,
  onStatus,
}: Props & { storefrontId: string; themeId: string }) {
  const folderInput = useRef<HTMLInputElement>(null);
  const source = useSourceImport({
    storefrontId,
    themeId,
    disabled: false,
    detectFramework: true,
    onImported: (result) => {
      source.reset();
      onImported(result);
    },
  });
  const busy = source.busy !== "";
  const chosen = Boolean(source.plan || source.problems);
  const status = busy ? "busy" : chosen ? "ready" : "empty";
  useEffect(() => {
    onStatus(status);
    return () => onStatus("empty");
  }, [onStatus, status]);

  const inspect = (files: FileWithPath[]) => {
    const [first] = files;
    if (!first) return;
    if (files.length === 1 && isZip(first)) {
      void source.inspectZip(first);
      return;
    }
    void source.inspectFolder(
      // A dropped folder's files say where they were in `path`.
      files.map((file) =>
        file.webkitRelativePath || !file.path
          ? file
          : Object.defineProperty(file, "webkitRelativePath", {
              value: file.path,
            }),
      ),
    );
  };
  const drop = useDropzone({
    onDrop: inspect,
    noClick: true,
    noKeyboard: true,
    disabled: busy,
  });

  return (
    <section aria-label="Your site's files" className="space-y-3">
      <div
        {...drop.getRootProps()}
        className={cn(
          fieldControlVariants({ variant: "card" }),
          "flex flex-col items-center gap-3 border-dashed p-8 text-center",
          drop.isDragActive && "border-primary/50 bg-primary/5",
        )}
      >
        <input
          {...drop.getInputProps({ "aria-label": "Choose a ZIP" })}
          accept=".zip"
          multiple={false}
        />
        <input
          ref={folderInput}
          type="file"
          aria-label="Choose a folder"
          className="hidden"
          multiple
          {...{ webkitdirectory: "" }}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            inspect(files);
          }}
        />
        <Upload className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">
          Drop your project folder or a ZIP here
        </p>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={drop.open}
          >
            <FileArchive className="size-4" />
            ZIP
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => folderInput.current?.click()}
          >
            <FolderOpen className="size-4" />
            Folder
          </Button>
        </div>
        <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          Only
          <span className="inline-flex items-center gap-1 text-foreground">
            <SiAstro aria-hidden /> Astro
          </span>
          and
          <span className="inline-flex items-center gap-1 text-foreground">
            <SiTanstack aria-hidden /> TanStack Start
          </span>
          sites are supported for now. Leave out passwords and keys.
        </p>
      </div>
      {imported && !chosen && !busy ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <CheckCircle2 className="size-4 text-emerald-500 dark:text-emerald-400" />
          {imported.fileCount} {imported.fileCount === 1 ? "file" : "files"}{" "}
          uploaded
          {imported.framework ? ` (${NAMES[imported.framework]})` : ""}. Open
          the site editor after this setup to preview and publish.
        </p>
      ) : null}
      {source.plan?.detected ? (
        <p className="text-sm font-medium">
          {NAMES[source.plan.detected]} site found
        </p>
      ) : null}
      {source.review}
      {chosen ? (
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={source.reset}
          >
            Remove
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!source.canSubmit}
            onClick={() => void source.submit()}
          >
            {source.canResume ? "Continue the upload" : "Upload"}
          </Button>
        </div>
      ) : imported || busy ? null : (
        <p className="text-xs text-muted-foreground">
          You can also skip this and upload in the site editor later.
        </p>
      )}
    </section>
  );
}
