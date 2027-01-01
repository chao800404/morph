import { PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { GripVertical } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Rows of the Inspector whose order is changed by dragging their handle, or
 * with the arrow keys while it has focus.
 */
export function SortableRows({
  count,
  label,
  disabled = false,
  onMove,
  renderRow,
  className,
}: {
  count: number;
  label: string;
  disabled?: boolean;
  onMove: (index: number, to: number) => void;
  renderRow: (index: number, handle: ReactNode) => ReactNode;
  className?: string;
}) {
  const sensors = useMemo(
    () => [
      PointerSensor.configure({
        activationConstraints: [
          new PointerActivationConstraints.Distance({ value: 4 }),
        ],
      }),
    ],
    [],
  );
  // A row has no name of its own in the source. It is given one here, which
  // goes with it when it is moved, so what is open or has focus in it stays.
  const nextRef = useRef(count);
  const [ids, setIds] = useState(() =>
    Array.from({ length: count }, (_, id) => id),
  );
  if (ids.length !== count) {
    const more = Math.max(0, count - ids.length);
    setIds([
      ...ids.slice(0, count),
      ...Array.from({ length: more }, () => nextRef.current++),
    ]);
  }
  const move = (index: number, to: number) => {
    setIds((current) => {
      const next = [...current];
      next.splice(to, 0, ...next.splice(index, 1));
      return next;
    });
    onMove(index, to);
  };
  return (
    <DragDropProvider
      sensors={sensors}
      onDragEnd={(event) => {
        if (event.canceled) return;
        const { source } = event.operation;
        if (!source || !isSortable(source)) return;
        const { initialIndex, index } = source.sortable;
        if (initialIndex !== index) move(initialIndex, index);
      }}
    >
      <ul aria-label={label} className={cn("space-y-1", className)}>
        {ids.slice(0, count).map((id, index) => (
          <SortableRow
            key={id}
            id={id}
            index={index}
            count={count}
            disabled={disabled}
            onMove={move}
            renderRow={renderRow}
          />
        ))}
      </ul>
    </DragDropProvider>
  );
}

function SortableRow({
  id,
  index,
  count,
  disabled,
  onMove,
  renderRow,
}: {
  id: number;
  index: number;
  count: number;
  disabled: boolean;
  onMove: (index: number, to: number) => void;
  renderRow: (index: number, handle: ReactNode) => ReactNode;
}) {
  const { ref, handleRef, isDragging } = useSortable({ id, index, disabled });
  return (
    <li ref={ref} className={cn(isDragging && "opacity-60")}>
      {renderRow(
        index,
        <Button
          ref={handleRef}
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled || count < 2}
          aria-label={`Move item ${index + 1}`}
          title="Drag to move, or use the arrow keys"
          className="size-6 shrink-0 cursor-grab touch-none text-muted-foreground active:cursor-grabbing"
          onKeyDown={(event) => {
            const to =
              event.key === "ArrowUp"
                ? index - 1
                : event.key === "ArrowDown"
                  ? index + 1
                  : -1;
            if (to < 0 || to >= count) return;
            event.preventDefault();
            onMove(index, to);
          }}
        >
          <GripVertical />
        </Button>,
      )}
    </li>
  );
}
