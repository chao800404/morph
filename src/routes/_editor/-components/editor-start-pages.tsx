import { useState } from "react";
import type { OnMount } from "@monaco-editor/react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { buildThemeRouteRegistry } from "@/lib/storefront/compiler/theme-route-registry";
import { isStaticPageRoute } from "@/lib/storefront/compiler/theme-prerender";
import {
  startPageEdit,
  startPrerenderConfig,
} from "@/lib/storefront/theme-framework/native-start-ssg";

type Editor = Parameters<OnMount>[0];

/** Monaco owns the edit and undo stack. Save uses the ordinary Code OCC write. */
export function EditorStartPages({
  files,
  editor,
  disabled,
}: {
  files: readonly { path: string; content: string }[];
  editor: () => Editor | null;
  disabled: boolean;
}) {
  const [choices, setChoices] = useState<{ path: string; checked: boolean }[]>(
    [],
  );
  const [source, setSource] = useState("");
  function read(value: string) {
    setSource(value);
    const config = startPrerenderConfig(value);
    const routes = buildThemeRouteRegistry(files);
    const paths = new Set(config?.paths);
    if (routes.valid)
      for (const route of routes.routes)
        if (isStaticPageRoute(route)) paths.add(route.path);
    setChoices(
      config
        ? [...paths]
            .sort()
            .filter((path) => startPageEdit(value, path))
            .map((path) => ({ path, checked: config.paths.includes(path) }))
        : [],
    );
  }
  function open() {
    read(editor()?.getModel()?.getValue() ?? "");
  }
  function toggle(path: string) {
    const instance = editor();
    const model = instance?.getModel();
    const edit = startPageEdit(source, path);
    if (!edit || !instance || !model || model.getValue() !== source) {
      toast.error("The configuration changed. Reopen Static pages.");
      return;
    }
    const from = model.getPositionAt(edit.from);
    const to = model.getPositionAt(edit.to);
    instance.pushUndoStop();
    instance.executeEdits("morph.start.pages", [
      {
        range: {
          startLineNumber: from.lineNumber,
          startColumn: from.column,
          endLineNumber: to.lineNumber,
          endColumn: to.column,
        },
        text: edit.text,
      },
    ]);
    instance.pushUndoStop();
    // The next toggle in this open menu starts from the buffer this edit
    // produced; any other change to the buffer is still refused above.
    read(model.getValue());
  }
  return (
    <DropdownMenu
      onOpenChange={(visible) => {
        if (visible) open();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="form" disabled={disabled}>
          Static pages
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
        <DropdownMenuLabel>
          {choices.length
            ? "Prerender at build time · Save to apply"
            : "No editable static pages in this configuration"}
        </DropdownMenuLabel>
        {choices.map(({ path, checked }) => (
          <DropdownMenuCheckboxItem
            key={path}
            checked={checked}
            disabled={disabled}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={() => toggle(path)}
          >
            {path}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
