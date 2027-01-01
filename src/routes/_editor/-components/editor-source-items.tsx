import { Copy, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { InspectorField } from "./content-fields/content-field-controls";
import { SortableRows } from "./sortable-rows";
import type { EditorSourceItems } from "./use-source-items";

/** The items of the list the selection is in: moved, copied and removed. */
export function EditorSourceItemList({ value }: { value: EditorSourceItems }) {
  const { list, ready, onEdit } = value;
  const { items, current } = list;
  const copies = items.some(({ copyable }) => copyable);
  return (
    <InspectorField label="Items">
      <SortableRows
        label="Items"
        count={items.length}
        disabled={!ready}
        onMove={(index, to) => onEdit({ type: "move", index, to })}
        renderRow={(index, handle) => {
          const { label, copyable } = items[index]!;
          return (
            <div
              data-source-item={index}
              aria-current={index === current || undefined}
              className={cn(
                "flex h-8 items-center gap-1 rounded-md border pr-1 text-xs",
                index === current && "border-ring bg-primary/5",
              )}
            >
              {handle}
              <span className="min-w-0 flex-1 truncate" title={label}>
                {label}
              </span>
              {copies ? (
                <RowAction
                  label={
                    copyable
                      ? `Duplicate item ${index + 1}`
                      : "This item can only be copied in Code"
                  }
                  disabled={!ready || !copyable}
                  onClick={() => onEdit({ type: "duplicate", index })}
                >
                  <Copy />
                </RowAction>
              ) : null}
              <RowAction
                label={`Remove item ${index + 1}`}
                disabled={!ready || items.length < 2}
                onClick={() => onEdit({ type: "remove", index })}
              >
                <Trash2 />
              </RowAction>
            </div>
          );
        }}
      />
      {copies ? null : (
        <p className="text-xs text-muted-foreground">
          {list.kind === "data"
            ? "The text and picture of each item are set in code under its name. Add a new item in Code."
            : "These items can only be copied in Code."}
        </p>
      )}
    </InspectorField>
  );
}

function RowAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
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
      className="size-6 shrink-0 text-muted-foreground"
    >
      {children}
    </Button>
  );
}
