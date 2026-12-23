import type { ComponentType } from "react";

import { Button } from "@/components/ui/button";

/**
 * A `React.lazy` load that never rejects. A rejected one is thrown while
 * rendering and takes the whole editor down with it, unsaved Design work
 * included, because one file of another mode did not arrive.
 *
 * It offers a reload, not a retry: Chromium keeps a module whose fetch failed
 * as failed for the life of the page (see editor-code-monaco-loader.ts).
 */
export async function loadOrExplain<Props>(
  load: () => Promise<ComponentType<Props>>,
): Promise<{ default: ComponentType<Props> }> {
  try {
    return { default: await load() };
  } catch (error) {
    console.error("[code editor] The Code workspace failed to load", error);
    return { default: WorkspaceUnavailable };
  }
}

function WorkspaceUnavailable() {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-3 bg-background text-center text-sm text-muted-foreground"
      role="alert"
    >
      <p>
        Code mode could not load. Check your connection, save your changes in
        Design, then reload the page.
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => window.location.reload()}
      >
        Reload page
      </Button>
    </div>
  );
}
