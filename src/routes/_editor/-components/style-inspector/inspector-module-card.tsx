import { cn } from "@/lib/utils";
import { ChevronDown, ChevronUp } from "lucide-react";
import { createContext, useContext, useState } from "react";

const InspectorModuleSectionContext = createContext(false);
/** The selection the static sections show, or null outside them. */
const InspectorModuleStaticSectionsContext = createContext<string | null>(null);

/**
 * Sections that stay open, apart from one that is `unused`: that one is a
 * single line until it is opened. `selectionKey` names what is selected.
 */
export function InspectorModuleStaticSections({
  selectionKey,
  children,
}: {
  selectionKey: string;
  children: React.ReactNode;
}) {
  return (
    <InspectorModuleStaticSectionsContext.Provider value={selectionKey}>
      {children}
    </InspectorModuleStaticSectionsContext.Provider>
  );
}

type InspectorModuleCardProps = {
  title: string;
  icon: React.ReactNode;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
  groupChildren?: boolean;
  /** Nothing in this section is set; see `InspectorModuleStaticSections`. */
  unused?: boolean;
};

export function InspectorModuleCard({
  title,
  icon,
  expanded,
  onToggle,
  children,
  className,
  contentClassName,
  groupChildren = false,
  unused = false,
}: InspectorModuleCardProps) {
  const isNestedSection = useContext(InspectorModuleSectionContext);
  const selectionKey = useContext(InspectorModuleStaticSectionsContext);
  const staticSections = selectionKey !== null;
  // Folded only by a new selection or by the author: a section that is open
  // stays open when its last value is cleared, or it would close under the
  // pointer.
  const [fold, setFold] = useState({ selectionKey, folded: unused });
  let folded = fold.folded;
  if (fold.selectionKey !== selectionKey || (folded && !unused)) {
    folded = unused;
    setFold({ selectionKey, folded });
  }
  const open = staticSections ? !folded : expanded;
  const fixed = staticSections && !unused;
  const content = groupChildren ? (
    <InspectorModuleSectionContext.Provider value>
      {children}
    </InspectorModuleSectionContext.Provider>
  ) : (
    children
  );

  return (
    <section
      {...(isNestedSection
        ? { "data-inspector-section": title }
        : { "data-inspector-module": title })}
      className={cn(
        isNestedSection || staticSections
          ? "relative border-b bg-transparent last:border-b-0 focus-within:z-20"
          : "relative rounded-xl border bg-background shadow-xs focus-within:z-20",
        className,
      )}
    >
      {fixed ? (
        <div className="flex w-full items-center px-3 py-2.5 text-xs font-medium text-foreground">
          <span className="flex items-center gap-2">
            <span className="text-muted-foreground">{icon}</span>
            <span>{title}</span>
          </span>
        </div>
      ) : (
        <button
          type="button"
          onClick={
            staticSections
              ? () => setFold({ selectionKey, folded: !folded })
              : onToggle
          }
          aria-expanded={open}
          className={cn(
            "flex w-full items-center justify-between px-3 py-2.5 text-xs font-medium text-foreground hover:bg-accent/40",
            !isNestedSection && !staticSections && "rounded-t-xl",
            !isNestedSection && !staticSections && !open && "rounded-b-xl",
          )}
        >
          <span className="flex items-center gap-2">
            <span className="text-muted-foreground">{icon}</span>
            <span>{title}</span>
          </span>
          {open ? (
            <ChevronUp className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronDown className="size-3.5 text-muted-foreground" />
          )}
        </button>
      )}
      {open ? (
        <div
          className={cn(
            isNestedSection ? "px-3 pb-3 pt-2" : "border-t px-3 py-3",
            contentClassName,
          )}
        >
          {content}
        </div>
      ) : null}
    </section>
  );
}
