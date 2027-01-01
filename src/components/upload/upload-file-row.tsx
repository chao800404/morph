import { Button } from "@/components/ui/button";
import { fieldControlVariants } from "@/components/ui/field-control";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { CircleAlert, CircleCheck, X } from "lucide-react";
import type { ReactNode } from "react";

type Props = {
  name: string;
  /** The line under the name: its size, or what is happening to it. */
  detail: ReactNode;
  /** An icon or a thumbnail. Work, success and failure have their own. */
  icon?: ReactNode;
  status?: "idle" | "busy" | "done" | "error";
  /** Buttons before the remove button. */
  actions?: ReactNode;
  /** Without it, there is no remove button. */
  onRemove?: () => void;
  /** The lower half of the card: what there is to say or do about the file. */
  children?: ReactNode;
  className?: string;
};

/** One chosen or uploaded file, under an `UploadBox`. */
export function UploadFileRow({
  name,
  detail,
  icon,
  status = "idle",
  actions,
  onRemove,
  children,
  className,
}: Props) {
  return (
    <div
      className={cn(
        fieldControlVariants({ variant: "card" }),
        "p-0",
        className,
      )}
    >
      <div className="flex items-center gap-3 px-3 py-2">
        <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-background">
          {status === "busy" ? (
            <Spinner className="size-4" />
          ) : status === "done" ? (
            <CircleCheck
              className="size-4 text-emerald-500 dark:text-emerald-400"
              aria-hidden
            />
          ) : status === "error" ? (
            <CircleAlert className="size-4 text-destructive" aria-hidden />
          ) : (
            icon
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p
            translate="no"
            title={name}
            className="truncate text-sm font-medium"
          >
            {name}
          </p>
          <p
            role={status === "idle" ? undefined : "status"}
            className="text-xs break-words text-muted-foreground"
          >
            {detail}
          </p>
        </div>
        {actions}
        {onRemove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label={`Remove ${name}`}
            title="Remove"
            disabled={status === "busy"}
            onClick={onRemove}
          >
            <X className="size-4" />
          </Button>
        ) : null}
      </div>
      {children ? (
        <div className="space-y-3 border-t px-3 py-3">{children}</div>
      ) : null}
    </div>
  );
}
