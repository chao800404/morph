import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import { normalizeThemeLinkValue } from "@/lib/storefront/theme-link";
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
          <Input
            type="number"
            value={typeof value === "number" ? String(value) : ""}
            onChange={(event) => {
              const text = event.currentTarget.value;
              const next = Number(text);
              onChange(
                text.trim() === "" || !Number.isFinite(next) ? undefined : next,
              );
            }}
            disabled={disabled}
            min={definition.min}
            max={definition.max}
            step={definition.step}
            aria-label={label}
            data-content-field={name}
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
