import { ArrowDown, ArrowUp, Code2, Trash2 } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type {
  AstroElement,
  AstroElementAttributeName,
  AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import type { AppliedStyleSource } from "@/lib/storefront/ast/applied-style-source";
import type { AppliedStyleRule } from "@/lib/storefront/editor/preview-style-rules";
import type { ParsedComponentMeta } from "@/lib/storefront/ast/theme-ast-transformer";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { cn } from "@/lib/utils";
import {
  InspectorCodeDefaultContext,
  InspectorField,
} from "./editor-style-inspector";

/**
 * An element of an Astro Theme's own source, selected on the canvas. Its
 * text, links, pictures and styles are the author's literals in `filePath`,
 * and each change replaces that literal alone (`astro-element-source.ts`).
 */
export type EditorAstroElement = Readonly<{
  /** Changes when another element is selected; inputs start again. */
  resetKey: string;
  filePath: string;
  selection: EditorSelectionDescriptor;
  computedStyleRevision: number;
  /** The element as the current source has it; null while that is read. */
  element: AstroElement | null;
  /** Why the source could not be read, when it could not. */
  unavailable: string | null;
  /** The file's elements as the Style panel looks one up. */
  meta: ParsedComponentMeta | null;
  /** Whether a style is a Tailwind class, or a rule in the file's CSS. */
  styleTarget: "class" | "rule";
  /** The CSS rules that style it now, the strongest first. */
  appliedStyles: readonly AppliedStyleSource[];
  onRemoveStyle: (rule: AppliedStyleRule, property: string) => void;
  onEdit: (edit: AstroElementEdit) => void;
  onPreviewStyle: (
    styles: Record<string, string>,
    targetElement: string,
  ) => void;
  onUpdateStyle: (
    filePath: string,
    targetElement: string,
    updater: (previousClasses: string) => string,
  ) => number | void;
  onOpenInCode: () => void;
}>;

/** What the fields need of an element, whichever framework's page it is on. */
export type EditorElementFieldsValue = Pick<
  EditorAstroElement,
  | "resetKey"
  | "filePath"
  | "selection"
  | "element"
  | "unavailable"
  | "onEdit"
  | "onOpenInCode"
>;

const ATTRIBUTE_FIELDS: Readonly<
  Record<string, readonly (readonly [AstroElementAttributeName, string])[]>
> = {
  a: [["href", "Link"]],
  img: [
    ["src", "Image"],
    ["alt", "Alt text"],
  ],
  video: [["src", "Video"]],
  source: [["src", "Source"]],
  iframe: [["src", "Address"]],
};

export function EditorAstroElementFields({
  value,
  pagePath = null,
  className,
}: {
  value: EditorElementFieldsValue;
  /** The page's own file. An element of any other one is a shared part. */
  pagePath?: string | null;
  className?: string;
}) {
  const { element } = value;
  const shared = pagePath !== null && value.filePath !== pagePath;
  const attributes = element
    ? (ATTRIBUTE_FIELDS[element.renders ?? element.tag] ?? [])
    : [];
  const texts = element?.texts ?? [];
  return (
    <section
      data-astro-element={value.selection.sourceLocation ?? ""}
      aria-label="Selected element"
      className={cn("space-y-3 px-3 py-3", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h3
          className="min-w-0 truncate text-xs font-medium"
          title={value.filePath}
        >
          {`<${value.selection.tagName ?? ""}>`}
        </h3>
        <div className="flex shrink-0 items-center">
          <ElementAction
            label="Move up"
            disabled={!element?.before}
            onClick={() => value.onEdit({ type: "move", direction: "up" })}
          >
            <ArrowUp />
          </ElementAction>
          <ElementAction
            label="Move down"
            disabled={!element?.after}
            onClick={() => value.onEdit({ type: "move", direction: "down" })}
          >
            <ArrowDown />
          </ElementAction>
          <ElementAction
            label="Delete element"
            disabled={!element?.removable}
            onClick={() => value.onEdit({ type: "remove" })}
          >
            <Trash2 />
          </ElementAction>
          <ElementAction label="Open in Code" onClick={value.onOpenInCode}>
            <Code2 />
          </ElementAction>
        </div>
      </div>
      {value.unavailable ? (
        <p role="status" className="text-xs text-muted-foreground">
          {value.unavailable}
        </p>
      ) : null}
      {shared ? (
        <p data-astro-element-shared className="text-xs text-muted-foreground">
          {`Part of ${value.filePath.slice(value.filePath.lastIndexOf("/") + 1)}. Changes apply wherever it is used.`}
        </p>
      ) : null}
      {element?.repeated ? (
        <p
          data-astro-element-repeated
          className="text-xs text-muted-foreground"
        >
          Part of a list. Changes apply to every item.
        </p>
      ) : null}
      {element ? (
        <InspectorCodeDefaultContext.Provider value={value.filePath}>
          <div key={value.resetKey} className="space-y-3">
            {texts.map((text, index) => (
              <LiteralField
                key={`text-${index}`}
                name={`text-${index}`}
                label={texts.length > 1 ? `Text ${index + 1}` : "Text"}
                value={text.value}
                multiline={text.value.length > 40}
                onCommit={(next) =>
                  value.onEdit({ type: "text", index, value: next })
                }
              />
            ))}
            {attributes.map(([name, label]) => {
              const attribute = element.attributes[name];
              return attribute.state === "dynamic" ? (
                <p
                  key={name}
                  data-astro-element-code-controlled={name}
                  className="text-xs text-muted-foreground"
                >
                  {label}: Controlled in code
                </p>
              ) : (
                <LiteralField
                  key={name}
                  name={name}
                  label={label}
                  value={attribute.state === "literal" ? attribute.value : ""}
                  onCommit={(next) =>
                    value.onEdit({ type: "attribute", name, value: next })
                  }
                />
              );
            })}
            {texts.length === 0 && attributes.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No text of its own. Select an element inside it, or use Styles.
              </p>
            ) : null}
          </div>
        </InspectorCodeDefaultContext.Provider>
      ) : null}
    </section>
  );
}

function ElementAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/** Written when the author leaves it: one change in the file, one Undo. */
function LiteralField({
  name,
  label,
  value,
  multiline = false,
  onCommit,
}: {
  name: string;
  label: string;
  value: string;
  multiline?: boolean;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [shown, setShown] = useState(value);
  // Undo, or an edit made in Code: the source is what the field shows.
  if (shown !== value) {
    setShown(value);
    setDraft(value);
  }
  const commit = () => {
    if (draft !== value) onCommit(draft);
  };
  const shared = {
    id,
    "aria-label": label,
    "data-astro-element-field": name,
    value: draft,
    onBlur: commit,
    className: "text-xs",
  };
  return (
    <InspectorField label={label}>
      {multiline ? (
        <Textarea
          {...shared}
          rows={3}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      ) : (
        <Input
          {...shared}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.currentTarget.blur();
            }
          }}
          className="h-7 text-xs"
        />
      )}
    </InspectorField>
  );
}
