import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import { normalizeThemeLinkValue } from "@/lib/storefront/theme-link";
import { useState } from "react";
import { EditorMediaField } from "../editor-media-field";
import {
  InspectorSelectContent,
  InspectorSelectItem,
  InspectorSelectTrigger,
} from "../style-inspector/inspector-select-control";
import {
  InspectorField,
  InspectorLinkField,
  InspectorToggleField,
  inspectorFieldHintClassName,
} from "./content-field-controls";

const NUMBER_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** The number a text stands for; undefined while it stands for none. */
function numberOfText(text: string): number | undefined {
  const trimmed = text.trim();
  if (!NUMBER_TEXT.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const textOfNumber = (value: number | undefined) =>
  value === undefined ? "" : String(value);

/**
 * A number typed as text.
 *
 * The text is the control's own while it is being typed: "1." on the way to
 * "1.5" and "-" on the way to "-2" are not numbers yet, and an input bound
 * straight to the parsed number would rewrite them ("1") or wipe them ("").
 * Every keystroke reports the number the text stands for so far (none is
 * `undefined`), so a save never waits for the field to be left; leaving it
 * settles the text into that number. A value set from outside replaces the
 * text.
 *
 * Not `type="number"`: there the browser, not this control, decides what
 * text may stand in the field and reports an unfinished number as empty.
 * The field's `min`, `max` and `step` are judged where the value is
 * written, as every other limit of a field is.
 */
function NumberFieldInput({
  name,
  label,
  value,
  disabled,
  onChange,
}: {
  name: string;
  label: string;
  value: number | undefined;
  disabled: boolean;
  onChange: (next: number | undefined) => void;
}) {
  const [text, setText] = useState(() => textOfNumber(value));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    // Set from outside, or the echo of what was typed. Only the first
    // replaces the text. (State set while rendering; React renders again.)
    setSeen(value);
    if (numberOfText(text) !== value) setText(textOfNumber(value));
  }
  return (
    <Input
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={text}
      onChange={(event) => {
        const next = event.currentTarget.value;
        setText(next);
        onChange(numberOfText(next));
      }}
      onBlur={() => setText(textOfNumber(numberOfText(text)))}
      disabled={disabled}
      aria-label={label}
      data-content-field={name}
    />
  );
}

/**
 * One declared content field, edited by value.
 *
 * The form-shaped entry to the content field controls: given a field's
 * declaration and its value, it draws the control the Design inspector draws
 * for that type, and reports the next value. It knows nothing of a
 * selection, a preview or a source file, which is what lets the admin's
 * collection item form use it.
 *
 * The Design inspector does not go through it yet: there each type's control
 * is wired to the selected element, the canvas focus and the source binding,
 * and a repeated field to its row editor. Those are not extracted, so an
 * `array` field is shown here and cannot be edited here.
 *
 * `undefined` reported by `onChange` means the field is cleared.
 */
export function ContentFieldControl({
  name,
  definition,
  value,
  disabled = false,
  onChange,
}: {
  /** The field's key; the label when the declaration gives none. */
  name: string;
  definition: ThemeContentFieldDefinition;
  value: unknown;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}) {
  const label = definition.label ?? name;
  const hint = definition.description ? (
    <p className={inspectorFieldHintClassName}>{definition.description}</p>
  ) : null;

  switch (definition.type) {
    case "text":
    case "url":
      return (
        <InspectorField label={label}>
          <Input
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.currentTarget.value)}
            disabled={disabled}
            maxLength={definition.maxLength}
            inputMode={definition.type === "url" ? "url" : undefined}
            aria-label={label}
            data-content-field={name}
          />
          {hint}
        </InspectorField>
      );
    case "textarea":
      return (
        <InspectorField label={label}>
          <Textarea
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.currentTarget.value)}
            disabled={disabled}
            maxLength={definition.maxLength}
            rows={4}
            aria-label={label}
            data-content-field={name}
          />
          {hint}
        </InspectorField>
      );
    case "number":
      return (
        <InspectorField label={label}>
          <NumberFieldInput
            name={name}
            label={label}
            value={typeof value === "number" ? value : undefined}
            disabled={disabled}
            onChange={onChange}
          />
          {hint}
        </InspectorField>
      );
    case "boolean":
      return (
        <InspectorField label={label}>
          <div data-content-field={name}>
            <InspectorToggleField
              label={definition.description ?? label}
              checked={value === true}
              disabled={disabled}
              onCheckedChange={onChange}
            />
          </div>
        </InspectorField>
      );
    case "select": {
      const current =
        typeof value === "string" &&
        definition.options.some((option) => option.value === value)
          ? value
          : "";
      return (
        <InspectorField label={label}>
          <Select value={current} onValueChange={onChange} disabled={disabled}>
            <InspectorSelectTrigger
              className="h-8 w-full"
              aria-label={label}
              data-content-field={name}
            >
              <SelectValue placeholder="Choose" />
            </InspectorSelectTrigger>
            <InspectorSelectContent>
              {definition.options.map((option) => (
                <InspectorSelectItem key={option.value} value={option.value}>
                  {option.label}
                </InspectorSelectItem>
              ))}
            </InspectorSelectContent>
          </Select>
          {hint}
        </InspectorField>
      );
    }
    case "link":
      return (
        <div data-content-field={name}>
          <InspectorLinkField
            label={label}
            description={definition.description}
            value={normalizeThemeLinkValue(value)}
            // No element decides the destination kind here, and no route
            // list is at hand: the address is typed, inside the store or out.
            pages={[]}
            binding="anchor"
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      );
    case "image":
    case "video":
      return (
        <div data-content-field={name}>
          <EditorMediaField
            label={label}
            description={definition.description}
            mediaType={definition.type}
            value={value}
            allowExternal={definition.allowExternal}
            allowAsset={definition.allowAsset}
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      );
    case "array": {
      const rows = Array.isArray(value) ? value.length : 0;
      return (
        <InspectorField label={label}>
          <p className={inspectorFieldHintClassName} data-content-field={name}>
            {rows === 1 ? "1 row" : `${rows} rows`}. A repeated field cannot be
            edited in this form yet.
          </p>
        </InspectorField>
      );
    }
  }
}
