import { AstroIcon, TanStackIcon } from "@/components/icons/frameworks";
import {
  fieldControlVariants,
  selectedRing,
} from "@/components/ui/field-control";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type {
  ChoiceCardIcon,
  ChoiceCardsFormField,
} from "@/lib/validations/form";
import type { ComponentType } from "react";

const ICONS: Record<ChoiceCardIcon, ComponentType<{ className?: string }>> = {
  astro: AstroIcon,
  "tanstack-start": TanStackIcon,
};

export const ChoiceCardsField = ({
  field,
  value,
  onChange,
}: {
  field: ChoiceCardsFormField;
  value: string;
  onChange?: (value: string) => void;
}) => {
  const tiles = field.options.every((option) => option.icon);
  const labelId = `field-${field.name}-label`;
  return (
    <div className="space-y-3">
      {field.label ? (
        <Label id={labelId} className="text-sm font-medium">
          {field.label}
          {field.optional ? (
            <span className="font-normal text-muted-foreground">
              {" "}
              (Optional)
            </span>
          ) : null}
        </Label>
      ) : null}
      <div
        className={tiles ? "flex flex-wrap gap-3" : "space-y-3"}
        role="radiogroup"
        aria-labelledby={field.label ? labelId : undefined}
        aria-label={field.label ? undefined : field.name}
      >
        {field.options.map((option) => {
          const selected = option.value === value;
          const Icon = option.icon && ICONS[option.icon];
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={field.disabled}
              onClick={() => onChange?.(option.value)}
              className={cn(
                fieldControlVariants({ variant: "card" }),
                tiles ? "size-28 p-2" : "w-full p-4 text-left",
                "transition-[color,background-color,border-color,box-shadow,transform] active:scale-[0.995]",
                selected && "bg-primary/5 shadow-sm hover:bg-primary/10",
                selected && selectedRing,
              )}
            >
              {Icon ? (
                // A brand's name stays as it is when the page is translated.
                <span
                  translate="no"
                  className="flex flex-col items-center justify-center gap-2.5 text-center"
                >
                  <Icon
                    className={cn(
                      "size-10 text-foreground transition-[filter,opacity]",
                      !selected && "opacity-60 grayscale",
                    )}
                  />
                  <span className="text-xs font-medium text-foreground">
                    {option.label}
                  </span>
                </span>
              ) : (
                <span className="flex items-start gap-3">
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border shadow-xs",
                      selected
                        ? "border-primary bg-primary"
                        : "border-muted-foreground/50 bg-background",
                    )}
                  >
                    {selected ? (
                      <span className="size-1.5 rounded-full bg-primary-foreground" />
                    ) : null}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-foreground">
                      {option.label}
                    </span>
                    {option.description ? (
                      <span className="mt-1 block text-sm text-muted-foreground">
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};
