import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Code2,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ComponentField } from "@/lib/storefront/ast/component-fields";
import { resolvePublishedThemeMediaUrl } from "@/lib/storefront/theme-media";
import {
  InspectorField,
  inspectorFieldHintClassName,
} from "./content-fields/content-field-controls";
import { EditorMediaField } from "./editor-media-field";
import {
  InspectorSelectContent,
  InspectorSelectItem,
  InspectorSelectTrigger,
} from "./style-inspector/inspector-select-control";
import type {
  ComponentFieldEdit,
  EditorComponentFieldsValue,
} from "./use-component-field-editing";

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
}: {
  value: EditorComponentFieldsValue;
  /** The Theme's pages, offered for a link. */
  pages: readonly string[];
}) {
  const [chosen, setChosen] = useState<number | null>(null);
  // First the component that is given the clicked text, else the nearest.
  const clicked = value.levels.findIndex(({ fields }) =>
    fields.some((field) => holds(field, value.origins)),
  );
  const at = Math.min(chosen ?? Math.max(clicked, 0), value.levels.length - 1);
  const level = value.levels[at]!;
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
        {value.levels
          .map((entry, index) => ({ entry, index }))
          .reverse()
          .map(({ entry, index }, place) => (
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
      {level.fields.map((field) => (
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

function Field({
  field,
  value,
  pages,
  onEdit,
}: {
  field: ComponentField;
  value: EditorComponentFieldsValue;
  pages: readonly string[];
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
            current={value.pictureOf(field.picture)}
            pictures={value.pictures}
            onChange={(path) => onEdit(field.id, { type: "picture", path })}
          />
        </InspectorField>
      ) : field.kind === "image" ? (
        <ImageAddress
          label={field.label}
          value={field.text.origin!.value}
          onCommit={(next) => onEdit(field.id, { type: "value", value: next })}
        />
      ) : (
        <SourceText
          label={field.label}
          value={field.text.origin!.value}
          pages={field.kind === "link" ? pages : null}
          onCommit={(next) => onEdit(field.id, { type: "value", value: next })}
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <p
          className="min-w-0 truncate text-xs text-muted-foreground"
          title={`${field.path}:${field.line}`}
        >
          {field.kind === "code"
            ? `${field.label}: ${field.value === null ? "Controlled in code" : `${field.value} · Controlled in code`}`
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
        {rows.map((row, index) => (
          <details
            key={row.id}
            open={holds(row, value.origins) || undefined}
            className="rounded-md border p-2"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2">
              <span
                className={`${inspectorFieldHintClassName} min-w-0 truncate`}
              >
                {`${index + 1}${summaryOf(row)}`}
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
                {action("Remove", <Trash2 />, rows.length === 1, {
                  type: "remove",
                  index,
                })}
              </span>
            </summary>
            <div className="mt-2 space-y-3">{renderRow(row)}</div>
          </details>
        ))}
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

/** A picked picture is written at once, a typed address when it is left. */
function ImageAddress({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div
      onBlur={() => {
        if (draft !== null && draft !== value) onCommit(draft);
        setDraft(null);
      }}
    >
      <EditorMediaField
        label={label}
        mediaType="image"
        value={{ source: "external", mediaType: "image", url: draft ?? value }}
        onChange={(next) => {
          if (next.source === "asset") {
            setDraft(null);
            onCommit(resolvePublishedThemeMediaUrl(next));
          } else {
            setDraft(next.url);
          }
        }}
      />
    </div>
  );
}

/** Written when the author leaves it: one change in the file, one Undo. */
function SourceText({
  label,
  value,
  pages,
  onCommit,
}: {
  label: string;
  value: string;
  /** The Theme's pages, offered for a link. */
  pages: readonly string[] | null;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setDraft(value);
  }
  const shared = {
    "aria-label": label,
    value: draft,
    onBlur: () => {
      if (draft !== value) onCommit(draft);
    },
  };
  return (
    <InspectorField label={label}>
      {pages === null && value.length > 40 ? (
        <Textarea
          {...shared}
          rows={3}
          className="text-xs"
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      ) : (
        <Input
          {...shared}
          list={pages ? id : undefined}
          className="h-7 text-xs"
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.currentTarget.blur();
            }
          }}
        />
      )}
      {pages ? (
        <datalist id={id}>
          {pages.map((path) => (
            <option key={path} value={path} />
          ))}
        </datalist>
      ) : null}
    </InspectorField>
  );
}
