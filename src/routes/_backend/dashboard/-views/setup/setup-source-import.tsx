import { AstroIcon, TanStackIcon } from "@/components/icons/frameworks";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UploadBox } from "@/components/upload/upload-box";
import { UploadFileRow } from "@/components/upload/upload-file-row";
import { formatBytes } from "@/lib/utils";
import { packageRefusalNotice } from "@/lib/storefront/package-refusal-notice";
import type { ImportFramework } from "@/lib/storefront/source-import";
import { useSourceImport } from "@/routes/_editor/-components/editor-source-import";
import { ImportIssues, ImportNotes } from "./setup-source-review";
import { storefrontQueries } from "@queries/storefront.queries";
import { useQuery } from "@tanstack/react-query";
import { FileArchive, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { FileWithPath } from "react-dropzone";

export type SourceImportStatus = {
  /**
   * `ready`: files are chosen and checked, and wait for the upload.
   * `blocked`: they cannot be uploaded as they are.
   */
  state: "empty" | "ready" | "busy" | "blocked";
  name: string;
  /** What is happening to them. */
  progress: string;
};
export const NO_SOURCE: SourceImportStatus = {
  state: "empty",
  name: "",
  progress: "",
};
export type ImportedSource = {
  /** The ZIP or the folder. */
  name: string;
  fileCount: number;
  framework?: ImportFramework;
};

type Props = {
  /** Kept by the guide, which outlives this step. */
  imported: ImportedSource | null;
  onImported: (result: ImportedSource) => void;
  onStatus: (status: SourceImportStatus) => void;
  /** Set here for the guide, which uploads with its last button. */
  upload: RefObject<(() => Promise<boolean>) | null>;
};

const FRAMEWORKS = {
  astro: { name: "Astro", Icon: AstroIcon },
  "tanstack-start": { name: "TanStack Start", Icon: TanStackIcon },
} satisfies Record<ImportFramework, unknown>;

const count = (files: number) => `${files} ${files === 1 ? "file" : "files"}`;

/** Where a file was in the chosen or dropped folder, from its top. */
const place = (file: FileWithPath) =>
  (file.webkitRelativePath || file.path || file.name)
    .split("/")
    .filter((part) => part && part !== ".");

/** The one ZIP or project in what was chosen, or null for anything else. */
function chosenSource(files: FileWithPath[]) {
  const places = files.map(place);
  const loose = files.filter((_, index) => places[index]!.length === 1);
  if (loose.some((file) => /\.zip$/i.test(file.name))) {
    return files.length === 1 ? { name: files[0]!.name, zip: files[0]! } : null;
  }
  const folders = new Set(places.map((parts) => parts[0]!));
  if (loose.length === 0) {
    return folders.size === 1 ? { name: [...folders][0]! } : null;
  }
  // Everything inside a project, dropped without the folder around it.
  return loose.some((file) => file.name === "package.json")
    ? { name: "Project files" }
    : null;
}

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
  upload,
}: Props & { storefrontId: string; themeId: string }) {
  const folderInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [refused, setRefused] = useState(false);
  const source = useSourceImport({
    storefrontId,
    themeId,
    disabled: false,
    detectFramework: true,
    onImported: (result) => {
      source.reset();
      onImported({ ...result, name });
    },
  });
  const busy = source.busy !== "";
  const { plan, submit } = source;
  const blocked = !plan || Boolean(source.problems) || !source.canSubmit;
  const chosen = Boolean(plan || source.problems || source.error);
  const state = busy
    ? "busy"
    : !chosen
      ? "empty"
      : blocked
        ? "blocked"
        : "ready";
  useEffect(() => {
    onStatus({ state, name, progress: source.busy });
  }, [onStatus, state, name, source.busy]);
  useEffect(() => () => onStatus(NO_SOURCE), [onStatus]);
  useEffect(() => {
    upload.current = submit;
    return () => {
      upload.current = null;
    };
  }, [upload, submit]);

  // The lower half of the card can be below the fold of the guide's window.
  const review = useRef<HTMLDivElement>(null);
  const fixable = source.problems?.issues.some((issue) => issue.fix) ?? false;
  useEffect(() => {
    if (source.problems || source.error) {
      review.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [source.problems, source.error]);

  const inspect = (files: FileWithPath[]) => {
    if (files.length === 0) return;
    const next = chosenSource(files);
    setRefused(!next);
    if (!next) return;
    setName(next.name);
    if (next.zip) {
      void source.inspectZip(next.zip);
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
  const framework = plan?.detected && FRAMEWORKS[plan.detected];
  const refusal = plan?.packageRefusal
    ? packageRefusalNotice(plan.packageRefusal)
    : null;

  const skipped = source.problems?.skipped ?? plan?.skipped ?? [];
  const hasReview =
    !busy &&
    Boolean(
      source.error ||
      source.problems ||
      refusal ||
      source.review ||
      source.fixed.length > 0 ||
      skipped.length > 0,
    );

  return (
    <section aria-label="Your site's files" className="space-y-3">
      <p className="text-sm font-medium">
        Site files{" "}
        <span className="font-normal text-muted-foreground">(Optional)</span>
      </p>
      <UploadBox
        title="Upload site files"
        hint="Drag and drop one project folder or one ZIP here, or click to choose a ZIP."
        disabled={busy}
        onFiles={inspect}
        inputProps={{
          "aria-label": "Choose a ZIP",
          accept: ".zip",
          multiple: false,
        }}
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
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p className="flex items-center gap-3">
          Supports
          <span translate="no" className="inline-flex items-center gap-1">
            <AstroIcon className="size-3.5" /> Astro
          </span>
          <span translate="no" className="inline-flex items-center gap-1">
            <TanStackIcon className="size-3.5" /> TanStack Start
          </span>
        </p>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          disabled={busy}
          onClick={() => folderInput.current?.click()}
        >
          Choose a folder
        </Button>
      </div>
      {refused ? (
        <p role="alert" className="text-sm text-destructive">
          Add one project folder or one ZIP.
        </p>
      ) : null}
      {busy || chosen ? (
        <UploadFileRow
          name={name}
          status={busy ? "busy" : blocked && !fixable ? "error" : "idle"}
          icon={
            fixable || refusal ? (
              <TriangleAlert
                className="size-4 text-amber-600 dark:text-amber-400"
                aria-hidden
              />
            ) : framework ? (
              <framework.Icon className="size-5" />
            ) : (
              <FileArchive className="size-4" aria-hidden />
            )
          }
          detail={
            busy
              ? source.busy
              : plan
                ? [
                    framework?.name,
                    count(plan.files.length),
                    formatBytes(
                      plan.files.reduce((sum, file) => sum + file.size, 0),
                    ),
                    !blocked && "uploads when you finish",
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : fixable
                  ? "Waits for a small fix"
                  : "Cannot be uploaded yet"
          }
          onRemove={source.reset}
        >
          {hasReview ? (
            <>
              {source.error ? (
                <p role="alert" className="text-sm break-words">
                  {source.error}
                </p>
              ) : null}
              {source.problems ? (
                <ImportIssues
                  issues={source.problems.issues}
                  disabled={busy}
                  onFix={() => void source.applySafeFixes()}
                  excluded={source.excludePaths}
                  onExclude={
                    source.toggleExcludePath &&
                    ((path) => void source.toggleExcludePath?.(path))
                  }
                />
              ) : null}
              {refusal ? (
                <div role="alert" className="space-y-1">
                  <p className="text-sm font-medium">{refusal.title}</p>
                  <p className="text-xs break-words text-muted-foreground">
                    {refusal.detail} You can go on, but the site cannot be shown
                    or published until then.
                  </p>
                </div>
              ) : null}
              {source.review}
              <ImportNotes fixed={source.fixed} skipped={skipped} />
              <div ref={review} />
            </>
          ) : null}
        </UploadFileRow>
      ) : imported ? (
        <UploadFileRow
          name={imported.name}
          status="done"
          detail={`${[
            imported.framework && FRAMEWORKS[imported.framework].name,
            `${count(imported.fileCount)} uploaded`,
          ]
            .filter(Boolean)
            .join(" · ")}. Preview and publish in the site editor.`}
        />
      ) : null}
    </section>
  );
}
