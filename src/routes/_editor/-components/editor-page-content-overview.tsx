import { Button } from "@/components/ui/button";
import type { PageContentOverviewSection } from "@/lib/storefront/editor/page-content-overview";
import { EyeOff, Globe, Layers3, Pencil } from "lucide-react";
import { useState } from "react";
import { SHARED_LAYOUT_HINT } from "./editor-layout-labels";
import { InspectorModuleCard } from "./style-inspector/inspector-module-card";

/**
 * The right panel while nothing is selected: the page's sections and what is
 * written in them. Choosing one selects it, where the page allows a section
 * to be selected from here; editing stays with the Inspector.
 */
export function EditorPageContentOverview({
  sections,
  onSelectSection,
}: {
  sections: readonly PageContentOverviewSection[];
  /** Absent where a section can only be selected on the canvas. */
  onSelectSection?: (sectionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  return (
    <div data-editor-page-overview className="p-3">
      <p className="px-1 pb-3 text-xs leading-relaxed text-muted-foreground">
        Select an element on the canvas to edit its content and styles.
      </p>
      {sections.length > 0 ? (
        <InspectorModuleCard
          title="Page content"
          icon={<Layers3 className="size-3.5" />}
          expanded={expanded}
          onToggle={() => setExpanded((current) => !current)}
          contentClassName="p-0"
        >
          {sections.map((section) => (
            <section
              key={section.id}
              data-page-overview-section={section.id}
              className="border-b px-3 py-2.5 last:border-b-0"
            >
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="min-w-0 truncate text-xs font-medium">
                  {section.label}
                </h3>
                {section.shared ? (
                  <span
                    role="img"
                    aria-label="On every page"
                    title={SHARED_LAYOUT_HINT}
                  >
                    <Globe className="size-3.5 text-muted-foreground" />
                  </span>
                ) : null}
                {section.hidden ? (
                  <span role="img" aria-label="Hidden" title="Hidden">
                    <EyeOff className="size-3.5 text-muted-foreground" />
                  </span>
                ) : null}
                {onSelectSection ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="ml-auto size-6 shrink-0"
                    aria-label={`Edit ${section.label}`}
                    title={`Edit ${section.label}`}
                    onClick={() => onSelectSection(section.id)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                ) : null}
              </div>
              {section.values.map(({ key, text }) => (
                <p
                  key={key}
                  title={key}
                  className="mt-1 truncate text-xs text-muted-foreground"
                >
                  {text}
                </p>
              ))}
              {section.more > 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  +{section.more} more
                </p>
              ) : null}
            </section>
          ))}
        </InspectorModuleCard>
      ) : null}
    </div>
  );
}
