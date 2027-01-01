import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { lazy, Suspense, useState, type ComponentProps } from "react";
import { InspectorColorField } from "../style-inspector/inspector-color-field";

/**
 * The controls of a formatted text, a colour, a date and a slider: one for
 * every place such a value is edited, whether a Document or the Theme's
 * source keeps it.
 */

const RichTextEditor = lazy(() => import("./rich-text-editor"));

export function RichTextControl(props: ComponentProps<typeof RichTextEditor>) {
  return (
    <Suspense fallback={<div className="min-h-16" aria-busy="true" />}>
      <RichTextEditor {...props} />
    </Suspense>
  );
}

export function ColorControl({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  onChange: (next: string) => void;
}) {
  return (
    <InspectorColorField
      label={label}
      value={value}
      disabled={disabled}
      onPreview={() => {}}
      onCommit={(next) => {
        if (next !== value) onChange(next);
      }}
      onClear={() => onChange("")}
    />
  );
}

/** The browser's own date picker; a date is reported when it is one. */
export function DateControl({
  name,
  label,
  value,
  time = false,
  disabled,
  commitOnLeave = false,
  onChange,
}: {
  name: string;
  label: string;
  value: string;
  time?: boolean;
  disabled?: boolean;
  /** A year being typed is a date at every key: wait until it is left. */
  commitOnLeave?: boolean;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setDraft(value);
  }
  return (
    <Input
      type={time ? "datetime-local" : "date"}
      value={draft}
      disabled={disabled}
      aria-label={label}
      data-content-field={name}
      className="h-7 text-xs"
      onChange={(event) => {
        const next = event.currentTarget.value;
        setDraft(next);
        if (!commitOnLeave) onChange(next);
      }}
      onBlur={() => {
        if (commitOnLeave && draft !== value) onChange(draft);
      }}
    />
  );
}

export function SliderControl({
  name,
  label,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: {
  name: string;
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const held = value ?? min;
  const [dragged, setDragged] = useState<number | null>(null);
  const now = dragged ?? held;
  return (
    <div className="flex items-center gap-2" data-content-field={name}>
      <Slider
        aria-label={label}
        value={[Math.min(max, Math.max(min, now))]}
        min={min}
        max={max}
        step={step ?? 1}
        disabled={disabled}
        onValueChange={([next]) => setDragged(next!)}
        onValueCommit={([next]) => {
          setDragged(null);
          if (next !== value) onChange(next!);
        }}
        className="min-w-0 flex-1"
      />
      <output className="w-9 shrink-0 text-right text-xs tabular-nums">
        {now}
      </output>
    </div>
  );
}
