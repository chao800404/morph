import { Braces, X } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { EditorAstroElement } from "./editor-astro-element-fields";
import { InspectorModuleCard } from "./style-inspector/inspector-module-card";

/**
 * The CSS that styles the selected element: what is set here, what comes from
 * another rule of the site's, and what is set but does not count, with the
 * rule that goes over it. A rule opens in Code; one that is in the way of the
 * element's own style is taken out only when the author says so.
 */
export function EditorAppliedStyles({
  value: { appliedStyles, onRemoveStyle },
  disabled = false,
  onJumpToCode,
}: {
  value: Pick<EditorAstroElement, "appliedStyles" | "onRemoveStyle">;
  disabled?: boolean;
  onJumpToCode?: (filePath: string, line?: number, column?: number) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  if (appliedStyles.length === 0) return null;
  return (
    <InspectorModuleCard
      title={`CSS rules · ${appliedStyles.length}`}
      icon={<Braces className="size-3.5" />}
      expanded={expanded}
      onToggle={() => setExpanded((open) => !open)}
    >
      <ul className="space-y-3">
        {appliedStyles.map((style, index) => {
          const file = style.path?.split("/").at(-1) ?? null;
          const place = file
            ? `${file}${style.line === null ? "" : `:${style.line}`}`
            : "Not in this site's files";
          return (
            <li
              key={index}
              data-applied-rule={style.selector}
              className="space-y-1"
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <code
                  className="min-w-0 truncate text-[11px]"
                  title={style.selector}
                >
                  {style.selector}
                </code>
                {style.own ? <Badge variant="success">Set here</Badge> : null}
              </div>
              <div className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
                {style.path && onJumpToCode ? (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto min-w-0 justify-start truncate p-0 text-[11px] text-muted-foreground"
                    title={`Open ${style.path} in Code`}
                    onClick={() =>
                      onJumpToCode(
                        style.path!,
                        style.line ?? undefined,
                        style.column ?? undefined,
                      )
                    }
                  >
                    {place}
                  </Button>
                ) : (
                  <span className="truncate">{place}</span>
                )}
                {style.rule.media ? (
                  <span className="truncate" title={style.rule.media}>
                    {style.rule.media}
                  </span>
                ) : null}
              </div>
              <ul>
                {style.declarations.map((declaration, at) => {
                  const text = `${declaration.property}: ${declaration.value}${declaration.important ? " !important" : ""}`;
                  return (
                    <li
                      key={at}
                      data-applied-property={declaration.property}
                      data-overridden={declaration.overriddenBy !== null}
                      className="flex min-h-6 min-w-0 items-center justify-between gap-1"
                    >
                      <span className="min-w-0">
                        <code
                          className={cn(
                            "block truncate text-[11px]",
                            declaration.overriddenBy !== null &&
                              "text-muted-foreground line-through",
                          )}
                          title={text}
                        >
                          {text}
                        </code>
                        {declaration.overriddenBy !== null && style.own ? (
                          <span className="block truncate text-[11px] text-muted-foreground">
                            Overridden by {declaration.overriddenBy}
                          </span>
                        ) : null}
                      </span>
                      {declaration.removable ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 shrink-0"
                          aria-label={`Remove ${declaration.property} from ${style.selector}`}
                          title={`Remove ${declaration.property} from ${style.selector}`}
                          disabled={disabled}
                          onClick={() =>
                            onRemoveStyle(style.rule, declaration.property)
                          }
                        >
                          <X className="size-3" />
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ul>
    </InspectorModuleCard>
  );
}
