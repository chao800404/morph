import { Button } from "@/components/ui/button";
import { ignoreEditorShortcut } from "./editor-panel-rail";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";
import { SidebarMenuButton } from "@/components/ui/sidebar";
import type { ThemeRouteRecord } from "@/lib/storefront/compiler/theme-route-registry";
import {
  ChevronDown,
  FileCode2,
  FileText,
  Search as SearchIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

type EditorPagesSearchProps = {
  currentPath?: string;
  routes: readonly ThemeRouteRecord[];
  onPrefetchRoute?: (route: ThemeRouteRecord) => void;
  onOpenRoute?: (route: ThemeRouteRecord) => void;
};

export function EditorPagesSearch({
  routes,
  currentPath,
  onPrefetchRoute,
  onOpenRoute,
}: EditorPagesSearchProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        ignoreEditorShortcut(event) ||
        event.altKey ||
        event.key.toLocaleLowerCase() !== "k" ||
        (!event.ctrlKey && !event.metaKey)
      ) {
        return;
      }
      event.preventDefault();
      setOpen((current) => !current);
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <>
      {currentPath ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label={"Switch page " + currentPath}
          title="Switch page (Ctrl/⌘+K)"
          onClick={() => setOpen(true)}
          className="min-w-0 max-w-full"
        >
          <FileText aria-hidden="true" />
          <span className="truncate">{currentPath}</span>
          <ChevronDown
            className="size-3 text-muted-foreground"
            aria-hidden="true"
          />
        </Button>
      ) : (
        <div className="border-b border-dashed p-2">
          <SidebarMenuButton
            type="button"
            onClick={() => setOpen(true)}
            className="flex items-center justify-between"
            isActive={false}
            aria-label="Search pages"
            title="Search pages (Ctrl+K)"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <SearchIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Search</span>
            </span>
            <Kbd className="bg-transparent opacity-80">Ctrl+K</Kbd>
          </SidebarMenuButton>
        </div>
      )}

      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        title={currentPath ? "Switch page" : "Search pages"}
        description={
          currentPath
            ? "Search by route or source file"
            : "Search Theme pages by route or source file"
        }
        showCloseButton={false}
        className="top-[18%] translate-y-0 sm:max-w-2xl"
      >
        <CommandInput
          placeholder={
            currentPath
              ? "Search by route or source file…"
              : "Search pages by route or source file…"
          }
        />
        <CommandList className="max-h-[min(28rem,65vh)]">
          <CommandEmpty>
            No matching pages
          </CommandEmpty>
          <CommandGroup heading={currentPath ? "Site pages" : "Theme pages"}>
            {routes.map((route) => {
              const label = route.path === "/" ? "Home /" : route.path;
              return (
                <CommandItem
                  key={`${route.sourcePath}:${route.path}`}
                  value={`${label} ${route.path} ${route.sourcePath}`}
                  onMouseEnter={() => onPrefetchRoute?.(route)}
                  onFocus={() => onPrefetchRoute?.(route)}
                  onSelect={() => {
                    onOpenRoute?.(route);
                    setOpen(false);
                  }}
                >
                  <FileCode2 className="size-4" aria-hidden="true" />
                  <div className="min-w-0">
                    <div className="truncate">{label}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {route.sourcePath}
                    </div>
                  </div>
                </CommandItem>
              );
            })}
          </CommandGroup>
        </CommandList>
      </CommandDialog>
    </>
  );
}
