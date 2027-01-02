import { useEffect, useState, useRef } from "react";
import { ChevronDown, ChevronRight, ChevronLeft } from "lucide-react";
import type {
  PreviewEditableNode,
  PreviewSelectionRestoreTarget,
} from "@/lib/storefront/editor/preview-protocol";
import { Button } from "@/components/ui/button";
import { editableNodeIcon } from "./editor-node-icon";

export function AstroLayerTree({
  onBranch,
  nodes,
  select,
}: {
  onBranch?: (
    node: PreviewEditableNode,
    action: "expand" | "collapse" | "more",
  ) => void;
  nodes: readonly PreviewEditableNode[];
  select: (target: PreviewSelectionRestoreTarget) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const active = nodes.find((node) => node.astroLayer?.selected);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depths = new Map<string, number>();
  for (const n of nodes)
    depths.set(n.id, n.parentId ? (depths.get(n.parentId) ?? 0) + 1 : 0);
  const ancestors: string[] = [];
  for (let id = active?.parentId; id; id = byId.get(id)?.parentId)
    ancestors.push(id);
  const key = active?.id;
  const path = ancestors.join("|");
  useEffect(() => {
    if (!key) return;
    setCollapsed((current) => {
      const next = new Set(
        [...current].filter((id) => !path.split("|").includes(id)),
      );
      return next.size === current.size ? current : next;
    });
  }, [key, path]);
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, collapsed]);
  const parents = new Set(nodes.map((n) => n.parentId));
  const hidden = new Set<string>();
  return (
    <div aria-label="Page layers" role="group">
      {nodes[0]?.astroLayer?.limited && (
        <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
          Showing 500 layers. Select an element on the canvas to reveal it here.
        </p>
      )}
      {nodes.map((node) => {
        if (node.parentId && hidden.has(node.parentId)) {
          hidden.add(node.id);
          return null;
        }
        const layer = node.astroLayer;
        if (!layer) return null;
        const open = node.branch?.open ?? !collapsed.has(node.id);
        if (!open) hidden.add(node.id);
        const children = node.branch?.children ?? parents.has(node.id);
        const Icon = editableNodeIcon(node, children).component;
        const Arrow = open ? ChevronDown : ChevronRight;
        const pick = (index: number) =>
          select({ ...node.target, nodeId: node.target.nodeId + ":" + index });
        return (
          <div key={node.id}>
            {node.branch?.omitted && (
              <p role="status">
                {node.branch.omitted} parent layers ·{" "}
                {node.branch.trail?.join(" › ")}
              </p>
            )}
            <div
              data-editor-tree-row=""
              data-editor-tree-node-selected={
                layer.selected ? "true" : undefined
              }
              className="group/tree-row flex h-8 min-w-0 cursor-pointer items-center rounded-md text-xs hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[editor-tree-node-selected=true]:bg-blue-500/20"
            >
              {Array.from(
                { length: Math.min(8, depths.get(node.id) ?? 0) },
                (_, i) => (
                  <span
                    key={i}
                    aria-hidden
                    className="ml-3 h-full shrink-0 border-l border-sidebar-border/60 pl-1.5 last-of-type:group-hover/tree-row:border-sidebar-accent-foreground/60"
                  />
                ),
              )}
              {children ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 shrink-0 text-muted-foreground/60 group-hover/tree-row:text-sidebar-accent-foreground"
                  title={(open ? "Collapse " : "Expand ") + node.label}
                  aria-label={(open ? "Collapse " : "Expand ") + node.label}
                  aria-expanded={open}
                  onClick={() =>
                    node.branch
                      ? onBranch?.(node, open ? "collapse" : "expand")
                      : setCollapsed((current) => {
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
                aria-label={
                  "Select layer " +
                  node.label +
                  (layer.count > 1 ? " ×" + layer.count : "")
                }
                title={"Select layer " + node.label}
                className="min-w-0 flex-1 justify-start gap-2 px-1 text-xs hover:bg-transparent group-hover/tree-row:text-sidebar-accent-foreground"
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
                    title={"Previous " + node.label}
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
                    title={"Next " + node.label}
                    aria-label={"Next " + node.label}
                    onClick={() => pick((layer.index + 1) % layer.count)}
                  >
                    <ChevronRight />
                  </Button>
                </>
              ) : null}
            </div>
            {node.branch?.more && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onBranch?.(node, "more")}
              >
                Show {node.branch.more} more
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}
