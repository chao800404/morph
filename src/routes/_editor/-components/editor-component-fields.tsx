import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Code2,
  Copy,
  Plus,
  Trash2,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ComponentField } from "@/lib/storefront/ast/component-fields";
import { isOriginText } from "@/lib/storefront/ast/text-origin";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import { ContentFieldControl } from "./content-fields/content-field-control";
import {
  InspectorField,
  inspectorFieldHintClassName,
  type InternalLinkPage,
} from "./content-fields/content-field-controls";
import { UsePublishedValue } from "./editor-published-value";
import { SortableRows } from "./sortable-rows";
import {
  SourceLinkField,
  SourceMediaField,
} from "./editor-source-value-fields";
import {
  InspectorSelectContent,
  InspectorSelectItem,
  InspectorSelectTrigger,
} from "./style-inspector/inspector-select-control";
import type {
  ComponentFieldEdit,
  EditorComponentFieldsValue,
} from "./use-component-field-editing";
import {
  SourceTextPlacesContext,
  useSourceTextField,
} from "./use-source-text-drafts";

const fileOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether a field is, or has in it, a text written at one of `origins`. */
const holds = (
  field: ComponentField,
  origins: EditorComponentFieldsValue["origins"],
): boolean =>
  field.kind === "group"
    ? field.fields.some((inner) => holds(inner, origins))
    : field.kind === "list"
      ? field.rows.some((inner) => holds(inner, origins))
      : "text" in field &&
        origins.some(
          ({ path, start }) =>
            path === field.text.origin?.path &&
            start === field.text.origin.start,
        );

/** Whether one of the components is given the text written at `origin`. */
export function componentFieldsHold(
  value: EditorComponentFieldsValue | null | undefined,
  origin: EditorComponentFieldsValue["origins"][number] | null,
): boolean {
  return Boolean(
    origin &&
    value?.levels.some(({ fields }) =>
      fields.some((field) => holds(field, [origin])),
    ),
  );
}

/**
 * What the components around the selected element are given, as one form: the
 * same texts, links, pictures and lists a declared field offers, written in
 * the Theme's source where each stands.
 */
export function EditorComponentFields({
  value,
  pages,
  isShown = () => false,
}: {
  value: EditorComponentFieldsValue;
  /** The Theme's pages, offered for a link. */
  pages: readonly InternalLinkPage[];
  /** A field the element's own already are; it is not offered twice. */
  isShown?: (field: ComponentField) => boolean;
}) {
  const [chosen, setChosen] = useState<number | null>(null);
  // First the component that is given the clicked text, else the nearest.
  const clicked = value.levels.findIndex(({ fields }) =>
    fields.some((field) => holds(field, value.origins)),
  );
  const levels = value.levels
    .map((level, index) => ({
      index,
      level,
      fields: level.fields.filter((field) => !isShown(field)),
    }))
    .filter(
      ({ level, fields }) =>
        fields.length === level.fields.length ||
        fields.some(({ kind }) => kind !== "code"),
    );
  const current =
    levels.find(({ index }) => index === chosen) ??
    levels.find(({ index }) => index === clicked) ??
    levels[0];
  if (!current) return null;
  const { index: at, level, fields } = current;
  return (
    <div
      data-component-fields={level.name}
      role="group"
      aria-label={`${level.name} fields`}
      className="space-y-3 border-t pt-3"
    >
      <nav
        aria-label="Components"
        className="flex flex-wrap items-center gap-0.5"
      >
        {[...levels].reverse().map(({ level: entry, index }, place) => (
          <span
            key={`${entry.path}:${entry.line}:${index}`}
            className="flex items-center gap-0.5"
          >
            {place > 0 ? (
              <ChevronRight className="size-3 text-muted-foreground" />
            ) : null}
            <Button
              type="button"
              variant={index === at ? "secondary" : "ghost"}
              size="xs"
              aria-current={index === at ? "true" : undefined}
              title={`${entry.path}:${entry.line}`}
              onClick={() => setChosen(index)}
            >
              {entry.name}
            </Button>
          </span>
        ))}
      </nav>
      {fields.map((field) => (
        <Field
          key={`${at}:${field.id}`}
          field={field}
          value={value}
          pages={pages}
          onEdit={(id, edit) => value.onEdit(at, id, edit)}
        />
      ))}
    </div>
  );
}

/** The declared field a value's form is edited as; null for the others. */
function definitionOf(
  field: ComponentField,
): ThemeContentFieldDefinition | null {
  const { kind, label } = field;
  switch (kind) {
    case "number":
    case "boolean":
      return { type: kind, label };
    case "date":
    case "datetime":
      return { type: "date", label, time: kind === "datetime" };
    case "select":
      return {
        type: "select",
        label,
        options: field.options.map((value) => ({ value, label: value })),
      };
    default:
      return null;
  }
}

function valueOf(field: ComponentField): unknown {
  if ("text" in field) return field.text.origin!.value;
  if (!("literal" in field)) return undefined;
  return field.kind === "number"
    ? Number(field.literal.value)
    : field.literal.value === "true";
}

function Field({
  field,
  value,
  pages,
  onEdit,
}: {
  field: ComponentField;
  value: EditorComponentFieldsValue;
  pages: readonly InternalLinkPage[];
  onEdit: (id: string, edit: ComponentFieldEdit) => void;
}) {
  const clicked = "text" in field && holds(field, value.origins);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (clicked) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [clicked]);
  const inner = (fields: readonly ComponentField[]) =>
    fields.map((entry) => (
      <Field
        key={entry.id}
        field={entry}
        value={value}
        pages={pages}
        onEdit={onEdit}
      />
    ));
  if (field.kind === "group") {
    return (
      <details open={holds(field, value.origins) || undefined}>
        <summary className="cursor-pointer text-[11px] font-medium">
          {field.label}
        </summary>
        <div className="mt-2 space-y-3 border-l pl-2">
          {inner(field.fields)}
        </div>
      </details>
    );
  }
  if (field.kind === "list") {
    return (
      <SourceListField
        field={field}
        value={value}
        onEdit={(edit) => onEdit(field.id, edit)}
        renderRow={(row) => inner(row.kind === "group" ? row.fields : [row])}
      />
    );
  }
  const place = `${fileOf(field.path)}:${field.line}`;
  const picture =
    field.kind === "picture" ? value.pictureOf(field.picture) : null;
  return (
    <div
      ref={ref}
      data-component-field={field.id}
      data-clicked={clicked || undefined}
      className="space-y-1"
    >
      {field.kind === "code" ? null : field.kind === "picture" ? (
        <InspectorField label={field.label}>
          <PictureSelect
            label={field.label}
            specifier={field.picture.specifier}
            current={picture?.path ?? null}
            pictures={value.pictures}
            onChange={(path) => onEdit(field.id, { type: "picture", path })}
          />
        </InspectorField>
      ) : field.kind === "image" ? (
        <SourceMediaField
          label={field.label}
          value={field.text.origin!.value}
          onChange={(value) => onEdit(field.id, { type: "value", value })}
        />
      ) : definitionOf(field) ? (
        <ContentFieldControl
          name={field.id}
          definition={definitionOf(field)!}
          value={valueOf(field)}
          commitOnLeave
          onChange={(next) => {
            if (typeof next === "string") {
              onEdit(field.id, { type: "value", value: next });
            } else if (typeof next === "number" || typeof next === "boolean") {
              onEdit(field.id, { type: "literal", value: next });
            }
          }}
        />
      ) : field.kind !== "text" && field.kind !== "link" ? null : field.kind ===
        "link" ? (
        <SourceLinkField
          label={field.label}
          value={{ href: field.text.origin!.value }}
          pages={pages}
          onChange={({ href }) =>
            onEdit(field.id, { type: "value", value: href ?? "" })
          }
        />
      ) : (
        <SourceText
          label={field.label}
          value={field.text.origin!.value}
          origin={field.text.origin!}
          onCommit={(next) => onEdit(field.id, { type: "value", value: next })}
        />
      )}
      {"text" in field && field.text.origin ? (
        <UsePublishedValue
          path={field.text.origin.path}
          start={field.text.origin.start}
          end={field.text.origin.end}
          label={field.label}
          holds={(written) => isOriginText(written, field.text.origin!)}
        />
      ) : field.kind === "picture" ? (
        <UsePublishedValue
          path={field.picture.path}
          start={field.picture.start}
          end={field.picture.end}
          label={field.label}
          holds={(written) => written.slice(1, -1) === field.picture.specifier}
        />
      ) : "literal" in field ? (
        <UsePublishedValue
          path={field.literal.path}
          start={field.literal.start}
          end={field.literal.end}
          label={field.label}
          holds={(written) => written === field.literal.value}
        />
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <p
          className="min-w-0 truncate text-xs text-muted-foreground"
          title={`${field.path}:${field.line}`}
        >
          {field.kind === "code"
            ? `${field.label}: ${field.value === null ? "Controlled in code" : `${field.value} · Controlled in code`}`
            : picture?.shared
              ? `Written in ${place}, changes everywhere it is shown`
              : `Written in ${place}`}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Open ${place} in Code`}
          title={`Open ${place} in Code`}
          onClick={() => value.onOpen(field)}
        >
          <Code2 />
        </Button>
      </div>
    </div>
  );
}

function SourceListField({
  field,
  value,
  onEdit,
  renderRow,
}: {
  field: Extract<ComponentField, { kind: "list" }>;
  value: EditorComponentFieldsValue;
  onEdit: (edit: ComponentFieldEdit) => void;
  renderRow: (row: ComponentField) => React.ReactNode;
}) {
  const { list, rows, label } = field;
  const movable = list !== null;
  const action = (
    name: string,
    icon: React.ReactNode,
    disabled: boolean,
    edit: ComponentFieldEdit,
  ) => (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={name}
      title={name}
      disabled={disabled || !movable}
      onClick={() => onEdit(edit)}
    >
      {icon}
    </Button>
  );
  return (
    <InspectorField label={label}>
      <div
        role="group"
        aria-label={label}
        data-component-list={field.id}
        className="flex flex-col gap-2"
      >
        <SortableRows
          label={label}
          count={rows.length}
          className="space-y-2"
          disabled={!movable || list.rows.length !== rows.length}
          onMove={(index, to) => onEdit({ type: "move", index, to })}
          renderRow={(index, handle) => {
            const row = rows[index]!;
            return (
          <details
            open={holds(row, value.origins) || undefined}
            className="rounded-md border p-2"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2">
              <span
                className={`${inspectorFieldHintClassName} flex min-w-0 items-center gap-2`}
              >
                <span onClick={(event) => event.preventDefault()}>{handle}</span>
                {pictureIn(row) ? (
                  <img
                    src={pictureIn(row)!}
                    alt=""
                    className="size-6 shrink-0 rounded object-cover"
                  />
                ) : null}
                <span className="truncate">
                  {`${index + 1}${summaryOf(row)}`}
                </span>
              </span>
              <span
                className="flex shrink-0 items-center"
                onClick={(event) => event.preventDefault()}
              >
                {action("Move up", <ArrowUp />, index === 0, {
                  type: "move",
                  index,
                  to: index - 1,
                })}
                {action(
                  "Move down",
                  <ArrowDown />,
                  index === (list?.rows.length ?? 0) - 1,
                  { type: "move", index, to: index + 1 },
                )}
                {action("Duplicate", <Copy />, false, {
                  type: "duplicate",
                  index,
                })}
                {action("Remove", <Trash2 />, rows.length === 1, {
                  type: "remove",
                  index,
                })}
              </span>
            </summary>
            <div className="mt-2 space-y-3">{renderRow(row)}</div>
          </details>
            );
          }}
        />
        {movable ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="self-start"
            onClick={() => onEdit({ type: "add" })}
          >
            <Plus />
            Add
          </Button>
        ) : (
          <p className={inspectorFieldHintClassName}>
            Rows are added and moved in Code.
          </p>
        )}
      </div>
    </InspectorField>
  );
}

/** The first picture of a row that has an address of its own. */
function pictureIn(row: ComponentField): string | null {
  if (row.kind === "image") {
    const address = row.text.origin!.value;
    return /^https?:\/\//i.test(address) ? address : null;
  }
  return row.kind === "group"
    ? (row.fields.map(pictureIn).find(Boolean) ?? null)
    : null;
}

/** The first text of a row, to tell it from the others. */
function summaryOf(row: ComponentField): string {
  const first = (field: ComponentField): string | null =>
    field.kind === "text"
      ? (field.text.origin?.value ?? null)
      : field.kind === "group"
        ? (field.fields.map(first).find(Boolean) ?? null)
        : null;
  const text = first(row);
  return text ? ` · ${text}` : "";
}

function PictureSelect({
  label,
  specifier,
  current,
  pictures,
  onChange,
}: {
  label: string;
  specifier: string;
  /** The picture it names now; null when that is not one of the Theme's. */
  current: string | null;
  pictures: readonly string[];
  onChange: (path: string) => void;
}) {
  // An imported .svg is a component in some frameworks, never in turn a photo.
  const vector = /\.svg(?:\?|$)/i.test(specifier);
  const offered = pictures.filter((path) => /\.svg$/i.test(path) === vector);
  return (
    <Select
      value={current ?? ""}
      disabled={current === null}
      onValueChange={(next) => next && onChange(String(next))}
    >
      <InspectorSelectTrigger className="h-8 w-full" aria-label={label}>
        <SelectValue placeholder={fileOf(specifier)} />
      </InspectorSelectTrigger>
      <InspectorSelectContent>
        {offered.map((path) => (
          <InspectorSelectItem key={path} value={path}>
            {path.replace(/^src\//, "")}
          </InspectorSelectItem>
        ))}
      </InspectorSelectContent>
    </Select>
  );
}

function SourceText({
  label,
  value,
  origin,
  onCommit,
}: {
  label: string;
  value: string;
  origin: Readonly<{ path: string; start: number }>;
  onCommit: (value: string) => void;
}) {
  const field = useSourceTextField({
    value,
    onCommit,
    places: useContext(SourceTextPlacesContext)(origin),
  });
  // Kept while it is edited: a smaller field would move the ones below it.
  const [multiline] = useState(value.length > 40);
  const shared = {
    "aria-label": label,
    value: field.draft,
    placeholder: "Empty",
    onBlur: field.commit,
  };
  return (
    <InspectorField label={label}>
      {multiline ? (
        <Textarea
          {...shared}
          rows={3}
          className="text-xs"
          onChange={(event) => field.change(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") field.cancel();
          }}
        />
      ) : (
        <Input
          {...shared}
          className="h-7 text-xs"
          onChange={(event) => field.change(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              field.cancel();
            }
          }}
        />
      )}
    </InspectorField>
  );
}
