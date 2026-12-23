import { useEffect } from "react";
import {
  FileText,
  Layers3,
  MessagesSquare,
  Settings2,
  Sparkles,
  PanelLeft,
} from "lucide-react";
import { Button } from "@/components/ui/button";

const items = [
  ["pages", "Pages", FileText, "1"],
  ["sections", "Sections", Layers3, "2"],
  ["comments", "Comments", MessagesSquare, "3"],
  ["ai", "AI assistant", Sparkles, "a"],
  ["settings", "Settings", Settings2, "4"],
] as const;
export type RailPanel = (typeof items)[number][0];
export function ignoreEditorShortcut(event: KeyboardEvent) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.shiftKey ||
    (event.target instanceof Element &&
      Boolean(
        event.target.closest(
          'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="dialog"],[role="alertdialog"],dialog,.monaco-editor',
        ),
      )) ||
    Boolean(
      document.querySelector(
        'dialog[open],[role="dialog"][data-state=open],[role="alertdialog"][data-state=open]',
      ),
    )
  );
}
export function EditorPanelRail({
  active,
  enabled,
  expanded,
  onSelect,
  onToggle,
}: {
  active: RailPanel;
  enabled: boolean;
  expanded: boolean;
  onSelect: (p: RailPanel) => void;
  onToggle: () => void;
}) {
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const ctrl = (e.metaKey || e.ctrlKey) && !e.altKey;
      const k = e.key.toLowerCase();
      if (ctrl && k === "b") {
        if (!enabled || ignoreEditorShortcut(e) || e.repeat) return;
        e.preventDefault();
        onToggle();
        return;
      }
      if (
        !enabled ||
        !e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        ignoreEditorShortcut(e) ||
        e.repeat
      )
        return;
      const item = items.find((i) => i[3] === k);
      if (item) {
        e.preventDefault();
        onSelect(item[0]);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [enabled, onSelect, onToggle]);
  return (
    <nav
      aria-label="Editor panels"
      className="flex w-12 shrink-0 flex-col items-center gap-2 border-r bg-component py-2 max-md:hidden"
      onKeyDown={(e) => {
        if (
          !["ArrowUp", "ArrowDown"].includes(e.key) ||
          e.nativeEvent.isComposing
        )
          return;
        const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
        e.preventDefault();
        buttons[
          (buttons.indexOf(e.target as HTMLButtonElement) +
            (e.key === "ArrowUp" ? -1 : 1) +
            buttons.length) %
            buttons.length
        ]?.focus();
      }}
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label={expanded ? "Collapse left panel" : "Expand left panel"}
        aria-expanded={expanded}
        title="Toggle panel (Ctrl/Cmd+B)"
        onClick={onToggle}
      >
        <PanelLeft />
      </Button>
      {items.map(([id, name, Icon, key]) => (
        <Button
          type="button"
          key={id}
          variant={expanded && active === id ? "secondary" : "ghost"}
          size="icon"
          title={name + " (Alt+" + key.toUpperCase() + ")"}
          aria-label={name}
          aria-pressed={expanded && active === id}
          className={id === "settings" ? "mt-auto" : undefined}
          onClick={() =>
            active === id && expanded ? onToggle() : onSelect(id)
          }
        >
          <Icon />
        </Button>
      ))}
    </nav>
  );
}
