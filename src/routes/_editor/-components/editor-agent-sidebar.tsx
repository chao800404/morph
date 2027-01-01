import { useState } from "react";
import {
  History,
  MoreHorizontal,
  Paperclip,
  Plus,
  SendHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";

export function EditorAgentSidebar({
  path,
  selection,
}: {
  path: string;
  selection: EditorSelectionDescriptor | null;
}) {
  const target = JSON.stringify([
    path,
    selection?.sectionId,
    selection?.nodeId,
    selection?.itemId,
    selection?.fieldPath,
    selection?.fieldKey,
    selection?.sourceLocation,
  ]);
  return (
    <aside
      aria-label="AI assistant"
      className="flex h-full min-w-0 flex-col border-r bg-component"
    >
      <header className="flex items-center border-b py-2 pr-2 pl-4">
        <h2 className="mr-auto text-sm font-medium">AI assistant</h2>
        <Button
          variant="ghost"
          size="icon"
          disabled
          aria-label="New agent session"
        >
          <Plus />
        </Button>
        <Button variant="ghost" size="icon" disabled aria-label="Agent history">
          <History />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          disabled
          aria-label="More agent actions"
        >
          <MoreHorizontal />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <p>Not connected</p>
        <p className="break-all text-sm">
          {path} › {selection?.sectionId || "Whole page"}
        </p>
        <ConfirmTarget key={target} />
      </div>
      <div className="space-y-2 p-3 pt-0">
        <div className="rounded-lg border bg-background p-2 shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
          <Textarea
            rows={2}
            disabled
            placeholder="Ask Agent to design or edit storefront..."
            className="min-h-14 resize-none border-0 bg-transparent px-1 py-1 shadow-none focus-visible:outline-none focus-visible:ring-0"
          />
          <div className="mt-1 flex items-center justify-between">
            <Button
              variant="ghost"
              size="icon"
              disabled
              aria-label="Attach file"
            >
              <Paperclip />
            </Button>
            <Button
              size="icon"
              disabled
              aria-label="Send prompt"
              rounded="full"
            >
              <SendHorizontal />
            </Button>
          </div>
        </div>
        <p className="text-center text-[11px] text-muted-foreground">
          Agent authoring will use validated draft revisions.
        </p>
      </div>
    </aside>
  );
}

function ConfirmTarget() {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={confirmed}
      onClick={() => setConfirmed(true)}
    >
      {confirmed ? "Target confirmed" : "Confirm target"}
    </Button>
  );
}
