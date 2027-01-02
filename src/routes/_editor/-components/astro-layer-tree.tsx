import { useEffect, useState, useRef } from "react";
import { ChevronDown, ChevronRight, ChevronLeft } from "lucide-react";
import type {
  PreviewEditableNode,
  PreviewSelectionRestoreTarget,
} from "@/lib/storefront/editor/preview-protocol";
import { Button } from "@/components/ui/button";
import { editableNodeIcon } from "./editor-node-icon";

export function AstroLayerTree({
  nodes,
  select,
}: {
  nodes: readonly PreviewEditableNode[];
  select: (target: PreviewSelectionRestoreTarget) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const active = nodes.find((node) => node.astroLayer?.selected);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const key = active?.id;
  useEffect(() => {
    if (!key) return;
    setCollapsed((current) => {
      const next = new Set(
        [...current].filter((id) => !key.startsWith(id + ".")),
      );
      return next.size === current.size ? current : next;
    });
  }, [key]);
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, collapsed]);
  const parents = new Set(nodes.map((n) => n.parentId));
  const hidden = new Set<string>();
  return (
    <div aria-label="Page layers" role="group">
      {nodes.map((node) => {
        if (node.parentId && hidden.has(node.parentId)) {
          hidden.add(node.id);
          return null;
        }
        const layer = node.astroLayer;
        if (!layer) return null;
        const open = !collapsed.has(node.id);
        if (!open) hidden.add(node.id);
        const children = parents.has(node.id);
        const Icon = editableNodeIcon(node, children).component;
        const Arrow = open ? ChevronDown : ChevronRight;
        const pick = (index: number) =>
          select({ ...node.target, nodeId: node.id + ":" + index });
        return (
          <div
            key={node.id}
            className="flex min-w-0 items-center rounded-md text-xs aria-selected:bg-accent"
            style={{
              paddingLeft: Math.min(8, node.id.split(".").length - 2) * 12,
            }}
          >
            {children ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 shrink-0"
                aria-label={(open ? "Collapse " : "Expand ") + node.label}
                aria-expanded={open}
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (open) next.add(node.id);
                    else next.delete(node.id);
                    return next;
                  })
                }
              >
                <Arrow className="size-3" />
              </Button>
            ) : (
              <span className="w-6 shrink-0" />
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ref={layer.selected ? selectedRef : null}
              aria-pressed={layer.selected}
              className="min-w-0 flex-1 justify-start gap-2 px-1 text-xs aria-pressed:bg-accent"
              onClick={() => pick(layer.index)}
            >
              <Icon className="size-4 shrink-0" />
              <span className="truncate">{node.label}</span>
              {layer.count > 1 ? " ×" + layer.count : null}
            </Button>
            {layer.count > 1 ? (
              <>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  aria-label={"Previous " + node.label}
                  onClick={() =>
                    pick((layer.index + layer.count - 1) % layer.count)
                  }
                >
                  <ChevronLeft />
                </Button>
                {layer.index + 1}
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  aria-label={"Next " + node.label}
                  onClick={() => pick((layer.index + 1) % layer.count)}
                >
                  <ChevronRight />
                </Button>
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
