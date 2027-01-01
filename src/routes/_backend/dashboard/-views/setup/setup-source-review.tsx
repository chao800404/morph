import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Checkbox } from "@/components/ui/checkbox";
import type { ImportIssue } from "@/lib/storefront/source-import";
import { ChevronRight, WandSparkles } from "lucide-react";
import type { ReactNode } from "react";

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

/** Closed until asked for: what only some people want to read. */
function More({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground">
        <ChevronRight
          className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden
        />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-48 space-y-2 overflow-auto pt-2 pl-[18px] text-xs text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function Paths({ title, paths }: { title: string; paths: readonly string[] }) {
  if (paths.length === 0) return null;
  return (
    <div>
      <p className="font-medium text-foreground">{title}</p>
      <ul className="break-all">
        {paths.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
    </div>
  );
}

/** The files Morph can put right when asked, and the ones only you can. */
export function ImportIssues({
  issues,
  disabled,
  onFix,
  excluded,
  onExclude,
}: {
  issues: readonly ImportIssue[];
  disabled: boolean;
  onFix: () => void;
  excluded: readonly string[];
  /** Without it, no file can be left out. */
  onExclude?: (path: string) => void;
}) {
  const fixable = issues.filter((issue) => issue.fix);
  const yours = issues.filter((issue) => !issue.fix);
  return (
    <section aria-label="Files to fix" className="space-y-3">
      {fixable.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p role="alert" className="text-sm font-medium">
                {files(fixable.length)}{" "}
                {fixable.length === 1 ? "needs" : "need"} a small fix
              </p>
              <p className="text-xs text-muted-foreground">
                Morph changes only its own copy, not your files.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              disabled={disabled}
              onClick={onFix}
            >
              <WandSparkles className="size-3.5" aria-hidden />
              {fixable.length === 1 ? "Fix it" : "Fix all"}
            </Button>
          </div>
          <More label="What changes">
            {fixable.map((issue) => (
              <div key={issue.path} className="break-words">
                <p className="font-medium break-all text-foreground">
                  {issue.path}
                </p>
                <p>{issue.message}</p>
                <p>{issue.fix}</p>
              </div>
            ))}
          </More>
        </div>
      ) : null}
      {yours.length > 0 ? (
        <div className="space-y-2">
          <div>
            <p role="alert" className="text-sm font-medium">
              {files(yours.length)} to fix in your project
            </p>
            <p className="text-xs text-muted-foreground">
              Then choose the files again.
            </p>
          </div>
          <ul className="max-h-60 space-y-2 overflow-auto text-xs break-words">
            {yours.map((issue) => (
              <li key={issue.path}>
                <p className="font-medium break-all">{issue.path}</p>
                <p className="text-muted-foreground">{issue.message}</p>
                {issue.excludable && onExclude ? (
                  <label className="mt-1 flex items-center gap-2">
                    <Checkbox
                      checked={excluded.includes(issue.path)}
                      disabled={disabled}
                      onCheckedChange={() => onExclude(issue.path)}
                    />
                    Leave this file out
                  </label>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/** What happened to files without asking, in one quiet line. */
export function ImportNotes({
  fixed,
  skipped,
}: {
  fixed: readonly string[];
  skipped: readonly string[];
}) {
  const label = [
    fixed.length > 0 && `${files(fixed.length)} fixed in Morph's copy`,
    skipped.length > 0 && `${files(skipped.length)} skipped`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!label) return null;
  return (
    <More label={label}>
      <Paths title="Fixed" paths={fixed} />
      <Paths title="Skipped" paths={skipped} />
    </More>
  );
}
