import { Code2, Shapes } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import type { IconChoice } from "@/lib/storefront/editor/page-icons";

import { InspectorField } from "./editor-style-inspector";
import { IconChoicesContext } from "./use-icon-choices";

/** An icon or another drawing of the page, and how it can be changed. */
export type SourceIcon = Readonly<{
  /** The component's name, or the file that draws it. */
  name: string;
  /** As the page shows it; empty when it cannot be shown on its own. */
  markup: string;
  /** A larger or moving drawing: icons are no replacement for it. */
  isGraphic: boolean;
  /** Null when its place in the source names no icon of a package. */
  change: Readonly<{
    file: string;
    module: string;
    to: (name: string) => void;
  }> | null;
  onOpenInCode: () => void;
}>;

const SEARCH_DELAY_MS = 200;

/** An image: nothing in it runs, and the editor's styles do not reach it. */
function IconPicture({ markup }: { markup: string }) {
  return markup ? (
    <img
      src={`data:image/svg+xml,${encodeURIComponent(markup)}`}
      alt=""
      className="size-5 object-contain"
    />
  ) : (
    <Shapes className="size-4 text-muted-foreground" aria-hidden="true" />
  );
}

/** A grey on which an icon of a light page and of a dark one are both seen. */
const PICTURE_BOX =
  "flex size-8 shrink-0 items-center justify-center rounded border bg-neutral-400 text-black";

export function SourceIconField({ icon }: { icon: SourceIcon }) {
  const [open, setOpen] = useState(false);
  const { change, isGraphic } = icon;
  const openLabel = `Open ${isGraphic ? "graphic" : "icon"} in Code`;
  return (
    <InspectorField label={isGraphic ? "Graphic" : "Icon"}>
      <div data-source-icon={icon.name} className="flex items-center gap-2">
        <span className={PICTURE_BOX}>
          <IconPicture markup={icon.markup} />
        </span>
        <span
          className="min-w-0 flex-1 truncate text-xs"
          title={change ? `${icon.name} · ${change.module}` : icon.name}
        >
          {icon.name}
        </span>
        {change ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setOpen(true)}
          >
            Replace
          </Button>
        ) : (
          <>
            <span className="shrink-0 text-xs text-muted-foreground">
              Drawn in code
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={openLabel}
              title={openLabel}
              onClick={icon.onOpenInCode}
            >
              <Code2 />
            </Button>
          </>
        )}
      </div>
      {change && open ? (
        <IconPicker
          // The answers of one package are not those of another.
          key={`${change.file}:${change.module}:${icon.name}`}
          current={icon.name}
          change={change}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </InspectorField>
  );
}

type Found = Readonly<{
  query: string;
  choices: readonly IconChoice[] | null;
}>;

function IconPicker({
  current,
  change,
  onClose,
}: {
  current: string;
  change: NonNullable<SourceIcon["change"]>;
  onClose: () => void;
}) {
  const ask = useContext(IconChoicesContext);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const { file, module } = change;
  useEffect(() => {
    let isOver = false;
    const timer = setTimeout(
      async () => {
        const choices = await ask({ file, module, name: current, query });
        if (!isOver) setFound({ query, choices });
      },
      query ? SEARCH_DELAY_MS : 0,
    );
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [ask, file, module, current, query]);
  const isLoading = found?.query !== query;
  return (
    <CommandDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Replace icon"
      description={`Icons of ${module}`}
      showCloseButton={false}
      shouldFilter={false}
      className="top-[18%] translate-y-0 sm:max-w-xl"
    >
      <CommandInput
        placeholder="Search icons…"
        value={query}
        onValueChange={setQuery}
        loading={isLoading}
      />
      <CommandList className="max-h-[min(28rem,65vh)]">
        {isLoading ? null : (
          <CommandEmpty>
            {found?.choices
              ? "No matching icons"
              : "The icons of this package cannot be listed here. Change it in Code."}
          </CommandEmpty>
        )}
        <CommandGroup
          heading={module}
          className="[&_[cmdk-group-items]]:grid [&_[cmdk-group-items]]:grid-cols-4 [&_[cmdk-group-items]]:gap-1"
        >
          {found?.choices?.map(({ name, markup }) => (
            <CommandItem
              key={name}
              value={name}
              title={name}
              data-current={name === current || undefined}
              className="min-w-0 flex-col gap-1 data-[current=true]:ring-1 data-[current=true]:ring-ring"
              onSelect={() => {
                change.to(name);
                onClose();
              }}
            >
              <span className={PICTURE_BOX}>
                <IconPicture markup={markup} />
              </span>
              <span className="w-full truncate text-center text-xs">
                {name}
              </span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
