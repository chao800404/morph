import {
  fieldControlVariants,
  selectedRing,
} from "@/components/ui/field-control";
import { cn } from "@/lib/utils";
import { Upload } from "lucide-react";
import type { InputHTMLAttributes } from "react";
import { useDropzone, type FileWithPath } from "react-dropzone";

type Props = {
  title: string;
  /** What can be dropped here, in one line. */
  hint: string;
  onFiles: (files: FileWithPath[]) => void;
  disabled?: boolean;
  /** For the file input, such as `accept`, `multiple` and `aria-label`. */
  inputProps?: InputHTMLAttributes<HTMLInputElement>;
  className?: string;
};

/**
 * A plain box to drop files on, or click to choose them. It hands over what was
 * dropped as it is, folders included: the caller says what it takes. Show what
 * was chosen under it with `UploadFileRow`.
 */
export function UploadBox({
  title,
  hint,
  onFiles,
  disabled = false,
  inputProps,
  className,
}: Props) {
  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: (files) => onFiles(files),
    disabled,
  });
  return (
    <div
      {...getRootProps({
        role: "button",
        "aria-label": title,
        "aria-disabled": disabled,
      })}
      className={cn(
        fieldControlVariants({ variant: "card" }),
        "flex cursor-pointer flex-col items-center gap-1.5 px-4 py-8 text-center hover:outline-solid hover:outline-1 hover:-outline-offset-1 hover:outline-ring",
        disabled && "pointer-events-none opacity-50",
        isDragActive && selectedRing,
        className,
      )}
    >
      <input {...getInputProps()} {...inputProps} />
      <span className="flex items-center gap-2 text-sm font-medium">
        <Upload className="size-4" aria-hidden />
        {title}
      </span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </div>
  );
}
