import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  addArrayRowAtFieldPath,
  removeArrayRowAtFieldPath,
  swapArrayItemsAtFieldPaths,
} from "@/lib/storefront/editor/reorder-array-items";
import {
  arrayRowFields,
  MAX_ARRAY_CONTENT_FIELD_ROWS,
  type ThemeArrayContentFieldDefinition,
  type ThemeContentFieldDefinition,
} from "@/lib/storefront/theme-content-capabilities";
import { normalizeThemeLinkValue } from "@/lib/storefront/theme-link";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { useInvalidFields } from "./use-invalid-fields";
import {
  ColorControl,
  DateControl,
  RichTextControl,
  SliderControl,
} from "./value-fields";
import { InspectorSegmentedSwitch } from "../style-inspector/inspector-segmented-switch";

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

/** Text a number can still be typed from: "-", "1.", "2e". */
const NUMBER_TEXT_SO_FAR = /^[+-]?\d*\.?\d*(e[+-]?\d*)?$/i;

export const NUMBER_FIELD_INVALID_MESSAGE = "Enter a number";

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
 * Text that stands for no number is kept as typed, never cleared: the field
 * says "請輸入數字" under it (once it is left, or as soon as the text can no
 * longer become a number) and reports itself invalid, so the form holding it
 * can refuse to save what would otherwise be sent as a cleared field.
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
  commitOnLeave,
  onChange,
  onValidityChange,
}: {
  name: string;
  label: string;
  value: number | undefined;
  disabled: boolean;
  commitOnLeave: boolean;
  onChange: (next: number | undefined) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const [text, setText] = useState(() => textOfNumber(value));
  const [seen, setSeen] = useState(value);
  const [left, setLeft] = useState(false);
  const invalid = text.trim() !== "" && numberOfText(text) === undefined;
  const reportValidity = useRef(onValidityChange);
  reportValidity.current = onValidityChange;
  useEffect(() => {
    if (!invalid) return;
    reportValidity.current?.(false);
    // Valid again, or gone: either way it no longer holds a save back.
    return () => reportValidity.current?.(true);
  }, [invalid]);
  const showInvalid =
    invalid && (left || !NUMBER_TEXT_SO_FAR.test(text.trim()));
  const errorId = `${name}-number-error`;
  if (seen !== value) {
    // Set from outside, or the echo of what was typed. Only the first
    // replaces the text. (State set while rendering; React renders again.)
    setSeen(value);
    if (numberOfText(text) !== value) setText(textOfNumber(value));
  }
  return (
    <>
      <Input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={text}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setText(next);
          setLeft(false);
          if (!commitOnLeave) onChange(numberOfText(next));
        }}
        onBlur={() => {
          setLeft(true);
          // Settled only when it is a number; anything else stays as typed.
          if (!invalid) setText(textOfNumber(numberOfText(text)));
          if (commitOnLeave && !invalid && numberOfText(text) !== value) {
            onChange(numberOfText(text));
          }
        }}
        disabled={disabled}
        aria-label={label}
        aria-invalid={showInvalid ? true : undefined}
        aria-describedby={showInvalid ? errorId : undefined}
        data-content-field={name}
      />
      {showInvalid ? (
        <p
          id={errorId}
          role="alert"
          className="mt-1 text-xs text-destructive"
          data-content-field-error={name}
        >
          {NUMBER_FIELD_INVALID_MESSAGE}
        </p>
      ) : null}
    </>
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
 * The Design inspector goes through it for the types that need no more than
 * their value (a formatted text, a colour, a date, a slider, buttons), with
 * `commitOnLeave`. Its other controls are wired to the selected element, the
 * canvas focus and the source binding, and a repeated field to its rows.
 *
 * `undefined` reported by `onChange` means the field is cleared.
 *
 * `onValidityChange` says when what is typed cannot be a value at all (a
 * number field holding text that is no number). `onChange` has reported
 * `undefined` for it, so a form must not save while a field is invalid.
 */
export function ContentFieldControl({
  name,
  definition,
  value,
  disabled = false,
  commitOnLeave = false,
  onChange,
  onValidityChange,
}: {
  /** Each report is written: once per edit, not at every key. */
  commitOnLeave?: boolean;
  /** The field's key; the label when the declaration gives none. */
  name: string;
  definition: ThemeContentFieldDefinition;
  value: unknown;
  disabled?: boolean;
  onChange: (next: unknown) => void;
  onValidityChange?: (valid: boolean) => void;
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
    case "richtext":
      return (
        <InspectorField label={label}>
          <RichTextControl
            name={name}
            label={label}
            value={typeof value === "string" ? value : ""}
            inline={definition.inline}
            disabled={disabled}
            commitOnLeave={commitOnLeave}
            onChange={onChange}
          />
          {hint}
        </InspectorField>
      );
    case "color":
      return (
        <InspectorField label={label}>
          <div data-content-field={name}>
            <ColorControl
              label={label}
              value={typeof value === "string" ? value : ""}
              disabled={disabled}
              onChange={onChange}
            />
          </div>
          {hint}
        </InspectorField>
      );
    case "date":
      return (
        <InspectorField label={label}>
          <DateControl
            name={name}
            label={label}
            value={typeof value === "string" ? value : ""}
            time={definition.time}
            disabled={disabled}
            commitOnLeave={commitOnLeave}
            onChange={onChange}
          />
          {hint}
        </InspectorField>
      );
    case "number":
      if (definition.display === "slider") {
        return (
          <InspectorField label={label}>
            <SliderControl
              name={name}
              label={label}
              value={typeof value === "number" ? value : undefined}
              min={definition.min!}
              max={definition.max!}
              step={definition.step}
              disabled={disabled}
              onChange={onChange}
            />
            {hint}
          </InspectorField>
        );
      }
      return (
        <InspectorField label={label}>
          <NumberFieldInput
            name={name}
            label={label}
            value={typeof value === "number" ? value : undefined}
            disabled={disabled}
            commitOnLeave={commitOnLeave}
            onChange={onChange}
            onValidityChange={onValidityChange}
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
      if (definition.display === "buttons") {
        return (
          <InspectorField label={label}>
            <div data-content-field={name}>
              <InspectorSegmentedSwitch
                value={current}
                options={definition.options.map((option) => ({
                  id: option.value,
                  label: option.label,
                }))}
                ariaLabel={label}
                disabled={disabled}
                onChange={onChange}
                className="h-auto min-h-7 w-full flex-wrap [&>button]:flex-1"
              />
            </div>
            {hint}
          </InspectorField>
        );
      }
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
    case "array":
      return (
        <RepeatedField
          name={name}
          definition={definition}
          value={value}
          disabled={disabled}
          onChange={onChange}
          onValidityChange={onValidityChange}
          commitOnLeave={commitOnLeave}
        />
      );
  }
}

/**
 * A repeated field: its rows, each with one control per field a row declares.
 *
 * Rows are added, removed and moved by the rules the canvas uses
 * (`reorder-array-items.ts`): a new row is valid at once and carries its own
 * id, and the declaration's `minRows` and `maxRows` hold.
 */
function RepeatedField({
  name,
  definition,
  value,
  disabled,
  commitOnLeave,
  onChange,
  onValidityChange,
}: {
  name: string;
  commitOnLeave: boolean;
  definition: ThemeArrayContentFieldDefinition;
  value: unknown;
  disabled: boolean;
  onChange: (next: unknown) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const label = definition.label ?? name;
  const rowFields = arrayRowFields(definition);
  const rows = Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>[])
    : [];
  const invalidFields = useInvalidFields();
  const invalid = invalidFields.any;
  const reportValidity = useRef(onValidityChange);
  reportValidity.current = onValidityChange;
  useEffect(() => {
    if (!invalid) return;
    reportValidity.current?.(false);
    return () => reportValidity.current?.(true);
  }, [invalid]);

  const change = (result: { editable: boolean; value: { rows: unknown } }) => {
    if (result.editable) onChange(result.value.rows);
  };
  const move = (from: number, to: number) =>
    change(swapArrayItemsAtFieldPaths({ rows }, `rows.${from}`, `rows.${to}`));
  const full =
    rows.length >= (definition.maxRows ?? MAX_ARRAY_CONTENT_FIELD_ROWS);
  const fewest = rows.length <= (definition.minRows ?? 0);

  return (
    <InspectorField label={label}>
      <div
        role="group"
        aria-label={label}
        className="flex flex-col gap-2"
        data-content-field={name}
      >
        {definition.description ? (
          <p className={inspectorFieldHintClassName}>
            {definition.description}
          </p>
        ) : null}
        {rows.map((row, index) => {
          const id = typeof row.id === "string" ? row.id : String(index);
          return (
            <div
              key={id}
              role="group"
              aria-label={`${label} ${index + 1}`}
              className="flex flex-col gap-3 rounded-md border p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className={inspectorFieldHintClassName}>{index + 1}</span>
                <span className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Move up"
                    title="Move up"
                    disabled={disabled || index === 0}
                    onClick={() => move(index, index - 1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Move down"
                    title="Move down"
                    disabled={disabled || index === rows.length - 1}
                    onClick={() => move(index, index + 1)}
                  >
                    <ArrowDown />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Remove"
                    title="Remove"
                    disabled={disabled || fewest}
                    onClick={() =>
                      change(
                        removeArrayRowAtFieldPath(
                          { rows },
                          `rows.${index}`,
                          definition,
                        ),
                      )
                    }
                  >
                    <Trash2 />
                  </Button>
                </span>
              </div>
              {Object.entries(rowFields ?? {}).map(([key, field]) => (
                <ContentFieldControl
                  key={key}
                  name={key}
                  definition={field}
                  value={row[key]}
                  disabled={disabled}
                  commitOnLeave={commitOnLeave}
                  onChange={(next) =>
                    onChange(
                      rows.map((other, at) => {
                        if (at !== index) return other;
                        const { [key]: _cleared, ...rest } = other;
                        return next === undefined
                          ? rest
                          : { ...other, [key]: next };
                      }),
                    )
                  }
                  onValidityChange={(valid) =>
                    invalidFields.report(`${id}.${key}`, valid)
                  }
                />
              ))}
            </div>
          );
        })}
        {rowFields ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="self-start"
            disabled={disabled || full}
            onClick={() =>
              change(addArrayRowAtFieldPath({ rows }, "rows", definition))
            }
          >
            <Plus />
            Add
          </Button>
        ) : (
          <p className={inspectorFieldHintClassName}>
            The component that renders these rows declares no fields.
          </p>
        )}
      </div>
    </InspectorField>
  );
}

/**
 * Whether a field is no more than its value to the Design inspector, which
 * then draws it with `ContentFieldControl`.
 */
export const hasPlainControl = (
  definition: ThemeContentFieldDefinition,
): boolean =>
  definition.type === "richtext" ||
  definition.type === "color" ||
  definition.type === "date" ||
  (definition.type === "number" && definition.display === "slider") ||
  (definition.type === "select" && definition.display === "buttons");
